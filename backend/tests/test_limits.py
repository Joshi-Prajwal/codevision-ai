"""Usage limits (app.limits): rolling 5-hour and 7-day windows per lane, counted from real usage, enforced before every model
call (no endpoint is asked once a window is used up), concurrent calls that can't overshoot by more than one call, an admin's
override, and GET /usage with honest values for an empty account."""

import asyncio
import queue
import threading
import uuid
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from ai_helpers import build_world, explain_reply, post, use_model
from conftest import sign_in, sql

from app import limits, llm, providers, usage
from app.config import settings
from app.gateway import Gateway
from app.providers import Chain, Provider

NOW = datetime(2026, 10, 29, 12, 0, tzinfo=UTC)
H5, D7 = limits.WINDOWS["5h"], limits.WINDOWS["7d"]


# ── Window maths ──────────────────────────────────────────────────────────────


def test_a_row_exactly_five_hours_old_has_left_the_window_and_one_a_second_younger_has_not():
    assert limits.window([(100, NOW - H5)], 1000, H5, NOW) == (0, None)
    used, resets = limits.window([(100, NOW - H5 + timedelta(seconds=1))], 1000, H5, NOW)
    assert used == 100 and resets == NOW + timedelta(minutes=1)  # the instant it leaves, rounded up to the minute


def test_the_weekly_window_has_the_same_boundary_at_exactly_seven_days():
    rows = [(5, NOW - D7), (7, NOW - D7 + timedelta(minutes=1)), (11, NOW - timedelta(hours=6))]
    assert limits.window(rows, 1000, D7, NOW)[0] == 18
    assert limits.window(rows, 1000, H5, NOW)[0] == 0  # 6 hours ago is outside the 5-hour window


def test_a_used_up_window_resets_when_enough_tokens_leave_it_to_be_under_the_limit():
    t1, t2, t3 = NOW - timedelta(hours=4), NOW - timedelta(hours=3), NOW - timedelta(minutes=30)
    used, resets = limits.window([(60, t1), (50, t2), (30, t3)], 50, H5, NOW)
    assert used == 140
    assert resets == t2 + H5  # after t1's 60 leave: 80, still over 50; after t2's 50 leave: 30, under
    used, resets = limits.window([(40, t1), (30, t2)], 100, H5, NOW)
    assert used == 70 and resets == t1 + H5  # not used up: when the oldest tokens leave


# ── Enforcement (database) ────────────────────────────────────────────────────


def _ledger(client, uid, lane, tokens, at, settled=True):
    client.portal.call(sql, "insert into token_ledger (user_id, lane, tokens, settled, at) values (:u, :l, :t, :s, :at)", {"u": uid, "l": lane, "t": tokens, "s": settled, "at": at})


def _override(client, uid, **lanes):
    cols = ", ".join(lanes)
    client.portal.call(sql, f"insert into usage_limit_overrides (user_id, reason, {cols}) values (:u, 'test', {', '.join(':' + c for c in lanes)})", {"u": uid, **lanes})


def test_lanes_are_counted_and_limited_separately(client):
    uid = uuid.UUID(sign_in(client, "limits-lanes"))
    _override(client, uid, scan_5h=1000, assistant_5h=1000)
    _ledger(client, uid, "scan", 1000, NOW - timedelta(hours=1))
    with pytest.raises(limits.Exhausted) as e:
        client.portal.call(limits.reserve, uid, "scan", 10, NOW)
    assert e.value.lane == "scan" and e.value.window == "5h"
    assert str(e.value) == "You've used your 5-hour Code review and security limit. It resets at 2026-10-29T16:00Z."
    assert client.portal.call(limits.reserve, uid, "assistant", 10, NOW) is not None  # the other lane is untouched


def test_the_weekly_limit_is_reported_when_both_windows_are_used_up(client):
    uid = uuid.UUID(sign_in(client, "limits-weekly"))
    _override(client, uid, assistant_5h=100, assistant_7d=100)
    _ledger(client, uid, "assistant", 100, NOW - timedelta(hours=1))
    with pytest.raises(limits.Exhausted) as e:
        client.portal.call(limits.reserve, uid, "assistant", 10, NOW)
    assert e.value.window == "7d" and str(e.value).startswith("You've used your weekly Assistant limit.")


def test_concurrent_calls_cannot_overshoot_by_more_than_one_call(client):
    uid = uuid.UUID(sign_in(client, "limits-race"))
    _override(client, uid, assistant_5h=1000)
    _ledger(client, uid, "assistant", 999, NOW - timedelta(minutes=10))

    async def race():
        return await asyncio.gather(*(limits.reserve(uid, "assistant", 500, NOW) for _ in range(12)), return_exceptions=True)

    results = client.portal.call(race)
    held = [r for r in results if isinstance(r, int)]
    refused = [r for r in results if isinstance(r, limits.Exhausted)]
    assert len(held) == 1 and len(refused) == 11  # the account's lane lock serialises them: only the first may start
    client.portal.call(limits.release, held[0])
    assert client.portal.call(sql, "select count(*) from token_ledger where user_id = :u and not settled", {"u": uid}) == 0


def test_a_reservation_left_by_a_dead_process_stops_counting(client):
    uid = uuid.UUID(sign_in(client, "limits-stale"))
    _override(client, uid, scan_5h=100)
    _ledger(client, uid, "scan", 100, NOW - limits.RESERVATION_TTL - timedelta(minutes=1), settled=False)
    assert client.portal.call(limits.reserve, uid, "scan", 10, NOW) is not None
    _ledger(client, uid, "scan", 100, NOW - timedelta(minutes=1), settled=False)  # a call running now does count
    with pytest.raises(limits.Exhausted):
        client.portal.call(limits.reserve, uid, "scan", 10, NOW)


def test_an_admin_override_takes_effect_and_removing_it_restores_the_default(client):
    uid = uuid.UUID(sign_in(client, "limits-override"))
    _ledger(client, uid, "scan", 5000, NOW - timedelta(hours=1))
    assert client.portal.call(limits.reserve, uid, "scan", 10, NOW) is not None  # under the server default
    _override(client, uid, scan_5h=5000)
    with pytest.raises(limits.Exhausted):
        client.portal.call(limits.reserve, uid, "scan", 10, NOW)
    client.portal.call(sql, "delete from usage_limit_overrides where user_id = :u", {"u": uid})
    assert client.portal.call(limits.reserve, uid, "scan", 10, NOW) is not None


def test_no_endpoint_is_asked_once_the_limit_is_used_up_and_the_answer_says_when_it_resets(client, tmp_path, monkeypatch):
    w = build_world(client, tmp_path, who="limits-explain")
    model = use_model(monkeypatch, explain_reply())
    _override(client, w.user_id, scan_5h=100)
    _ledger(client, w.user_id, "scan", 100, datetime.now(UTC) - timedelta(minutes=5))
    data = post(client, f"/findings/{w.finding_id}/explain").json()
    assert data["state"] == "unavailable" and model.calls == 0
    assert data["message"].startswith("You've used your 5-hour Code review and security limit. It resets at ") and data["message"].endswith("Z. Nothing was changed.")


def test_real_tokens_are_written_to_the_ledger_and_the_reservation_is_released(client, tmp_path, monkeypatch):
    w = build_world(client, tmp_path, who="limits-count")
    use_model(monkeypatch, explain_reply())
    assert post(client, f"/findings/{w.finding_id}/explain").json()["state"] == "ready"
    rows = client.portal.call(sql, "select count(*) from token_ledger where user_id = :u and lane = 'scan' and settled and tokens > 0", {"u": w.user_id})
    assert rows == 1
    assert client.portal.call(sql, "select count(*) from token_ledger where user_id = :u and not settled", {"u": w.user_id}) == 0
    assert client.portal.call(sql, "select sum(tokens) from model_usage where user_id = :u", {"u": w.user_id}) == client.portal.call(
        sql, "select sum(tokens) from token_ledger where user_id = :u", {"u": w.user_id}
    )  # the same real count as the Usage page's chart


def test_the_assistant_lane_raises_limit_reached_from_llm(client, monkeypatch):
    uid = uuid.UUID(sign_in(client, "limits-llm"))
    model = use_model(monkeypatch, "hello")
    _override(client, uid, assistant_5h=10)
    _ledger(client, uid, "assistant", 10, datetime.now(UTC) - timedelta(minutes=1))

    async def ask():
        owner, lane = providers.owner.set(uid), providers.lane.set("assistant")
        try:
            return await llm.complete([{"role": "user", "content": "hi"}], public=True)
        finally:
            providers.owner.reset(owner)
            providers.lane.reset(lane)

    with pytest.raises(llm.LimitReached) as e:
        client.portal.call(ask)
    assert model.calls == 0 and e.value.message.startswith("You've used your 5-hour Assistant limit.")


def test_the_gateway_refuses_a_request_over_the_limit_without_asking_an_endpoint(client):
    uid = uuid.UUID(sign_in(client, "limits-gateway"))
    _override(client, uid, scan_5h=10)
    _ledger(client, uid, "scan", 10, datetime.now(UTC) - timedelta(minutes=1))
    asked = []
    provider = Provider("alpha", "https://llm.example/v1", "k-limits-0000", "m")
    transport = httpx.MockTransport(lambda r: asked.append(r) or httpx.Response(200, json={"choices": []}))
    token = providers.owner.set(uid)
    try:
        with Gateway(queue.Queue(), threading.Event(), chain=Chain([provider]), interval=0, transport=transport, public=True) as gw:
            r = httpx.post(gw.base + "/chat/completions", json={"model": "x", "messages": []}, headers={"Authorization": f"Bearer {gw.token}"}, timeout=10)
    finally:
        providers.owner.reset(token)
    assert r.status_code == 503 and "Code review and security limit" in r.text and not asked
    assert gw.problem == "usage_limit" and gw.limit_message.startswith("You've used your 5-hour")


def test_the_gateway_counts_an_unbudgeted_providers_tokens_for_the_account(client):
    uid = uuid.UUID(sign_in(client, "limits-gateway-count"))
    provider = Provider("alpha", "https://llm.example/v1", "k-limits-0001", "m")
    reply = {"choices": [{"message": {"content": "ok"}}], "usage": {"prompt_tokens": 40, "completion_tokens": 2}}
    transport = httpx.MockTransport(lambda r: httpx.Response(200, json=reply))
    token = providers.owner.set(uid)
    try:
        with Gateway(queue.Queue(), threading.Event(), chain=Chain([provider]), interval=0, transport=transport, public=True) as gw:
            r = httpx.post(gw.base + "/chat/completions", json={"model": "x", "messages": []}, headers={"Authorization": f"Bearer {gw.token}"}, timeout=10)
    finally:
        providers.owner.reset(token)
    assert r.status_code == 200 and r.json()["choices"][0]["message"]["content"] == "ok"
    assert client.portal.call(sql, "select sum(tokens) from token_ledger where user_id = :u and lane = 'scan'", {"u": uid}) == 42
    assert client.portal.call(sql, "select count(*) from token_ledger where user_id = :u and not settled", {"u": uid}) == 0


# ── GET /usage ────────────────────────────────────────────────────────────────


def test_an_empty_account_has_its_whole_limits_left_and_no_reset_time(client):
    sign_in(client, "limits-empty")
    data = client.get("/usage").json()["limits"]
    assert data["plan"] == "Free beta" and [lane["lane"] for lane in data["lanes"]] == ["scan", "assistant"]
    for lane in data["lanes"]:
        assert [w["window"] for w in lane["windows"]] == ["5h", "7d"]
        for w in lane["windows"]:
            assert w["used"] == 0 and w["remaining"] == w["limit"] and w["percentRemaining"] == 100.0 and w["resetsAt"] is None
    assert client.get("/usage/limits").json() == data
    client.cookies.clear()
    assert client.get("/usage/limits").status_code == 401


def test_usage_reports_used_remaining_percentage_and_reset_in_utc_per_lane(client):
    uid = uuid.UUID(sign_in(client, "limits-report"))
    _override(client, uid, assistant_5h=1000, assistant_7d=10_000)
    at = datetime.now(UTC).replace(microsecond=0) - timedelta(hours=1)
    _ledger(client, uid, "assistant", 900, at)
    _ledger(client, uid, "assistant", 5000, at - timedelta(minutes=1), settled=False)  # a reservation is never shown as used
    lanes = {lane["lane"]: lane for lane in client.get("/usage/limits").json()["lanes"]}
    five, week = lanes["assistant"]["windows"]
    assert (five["limit"], five["used"], five["remaining"], five["percentRemaining"]) == (1000, 900, 100, 10.0)
    assert (week["limit"], week["used"], week["percentRemaining"]) == (10_000, 900, 91.0)
    expected = limits._ceil_minute(at + H5)
    assert five["resetsAt"] == expected.isoformat().replace("+00:00", "Z")
    assert lanes["scan"]["windows"][0]["used"] == 0 and lanes["assistant"]["label"] == "Assistant"
    assert lanes["scan"]["label"] == "Code review and security"


def test_the_defaults_come_from_the_server_settings(client, monkeypatch):
    sign_in(client, "limits-defaults")
    monkeypatch.setattr(settings, "usage_limit_scan_5h", 1234)
    lanes = {lane["lane"]: lane for lane in client.get("/usage/limits").json()["lanes"]}
    assert lanes["scan"]["windows"][0]["limit"] == 1234
