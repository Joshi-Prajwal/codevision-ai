"""Key pools and lanes: several keys per provider (failover or round robin), cooldowns, rejected keys, Retry-After, silent
endpoints, the honest "unavailable until" message, the assistant's own lane and the scans' reserve, privacy with pools, and
that no key (or any part of one) ever leaves the process. Every model endpoint is a fake server on 127.0.0.1 (or a mock
transport); the keys are made up."""

import asyncio
import json
import logging
import re
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest
from ai_helpers import build_world, explain_reply, fix_reply, post
from conftest import FRONT, sql

from app import check_providers, llm, providers
from app.providers import Access, Chain

K1, K2, K3 = (f"fk{i}_{secrets.token_hex(12)}" for i in (1, 2, 3))
KEYS = (K1, K2, K3)


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class Server:
    """A real OpenAI-compatible endpoint on this machine. `keys`: what each key gets: "ok" (`answer`), an HTTP status, a
    (status, Retry-After) pair, or "silent" (no answer before the client gives up). Unknown keys get 401. Every request's
    key is recorded, in order."""

    def __init__(self, keys: dict[str, object], answer=None):
        self.keys, self.hits = keys, []
        self.answer = answer or (lambda body: "fine")
        server = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                self._send(200, {"data": [{"id": "m"}]})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
                key = (self.headers.get("Authorization") or "").removeprefix("Bearer ")
                server.hits.append(key)
                what = server.keys.get(key, 401)
                if what == "silent":
                    time.sleep(6)
                    what = "ok"
                if what == "ok":
                    content = server.answer(body)
                    return self._send(200, {"choices": [{"message": {"content": content if isinstance(content, str) else json.dumps(content)}}], "usage": {"prompt_tokens": 40, "completion_tokens": 10}})
                status, after = what if isinstance(what, tuple) else (what, None)
                self._send(status, {"error": {"message": "failed"}}, {"Retry-After": after} if after else {})

            def _send(self, status, data, headers=None):
                out = json.dumps(data).encode()
                try:
                    self.send_response(status)
                    for k, v in (headers or {}).items():
                        self.send_header(k, v)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(out)))
                    self.end_headers()
                    self.wfile.write(out)
                except OSError:
                    pass  # the client gave up waiting

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.server.daemon_threads = True
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}/v1"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def slots(self) -> list[int]:
        """The hits as key positions (1, 2, 3)."""
        return [KEYS.index(k) + 1 for k in self.hits]


@pytest.fixture
def servers():
    made = []

    def make(keys, answer=None):
        made.append(Server(keys, answer))
        return made[-1]

    yield make
    for s in made:
        s.server.shutdown()


def pool_env(base: str, keys=KEYS, name: str = "alpha", **extra) -> dict[str, str]:
    up = name.upper()
    return {"LLM_PROVIDERS": name, f"LLM_{up}_KEYS": ",".join(keys), f"LLM_{up}_API_BASE": base, f"LLM_{up}_MODEL": "m", **extra}


def use_env(monkeypatch, env: dict[str, str]) -> None:
    monkeypatch.setattr(providers, "_env", lambda: env)
    monkeypatch.setattr(llm, "transport", None)  # real HTTP to the local servers
    providers.reset()


def ask(public=True, timeout: float = 5) -> str:
    return asyncio.run(llm.complete([{"role": "user", "content": "hi"}], public=public, timeout=timeout))


@pytest.fixture(autouse=True)
def clean_state():
    providers.reset()
    yield
    providers.reset()


# ── Pools: configuration ──────────────────────────────────────


def test_a_pool_is_one_slot_per_key_and_a_single_key_is_a_pool_of_one(monkeypatch):
    use_env(monkeypatch, {**pool_env("https://a.test/v1"), "LLM_BETA_API_KEY": K1, "LLM_BETA_API_BASE": "https://b.test/v1", "LLM_BETA_MODEL": "m", "LLM_PROVIDERS": "alpha,beta"})
    loaded = providers.load()
    assert [(p.provider, p.slot, p.slots) for p in loaded] == [("alpha", 1, 3), ("alpha", 2, 3), ("alpha", 3, 3), ("beta", 1, 1)]
    assert [p.label for p in loaded] == ["alpha key 1", "alpha key 2", "alpha key 3", "beta"]
    assert all(k not in repr(loaded) for k in KEYS)


def test_duplicate_keys_and_empty_entries_are_warned_about_once_by_position(monkeypatch, caplog):
    use_env(monkeypatch, {"LLM_PROVIDERS": "alpha", "LLM_ALPHA_API_KEY": K1, "LLM_ALPHA_KEYS": f"{K2}, ,{K1},", "LLM_ALPHA_API_BASE": "https://a.test/v1", "LLM_ALPHA_MODEL": "m"})
    with caplog.at_level(logging.WARNING, logger="codevision.providers"):
        for _ in range(3):
            loaded = providers.load()
    assert [p.key for p in loaded] == [K1, K2]
    warnings = [r.getMessage() for r in caplog.records]
    assert sum("empty entries (positions 2, 4)" in w for w in warnings) == 1
    assert sum("key 3 repeats key 1" in w for w in warnings) == 1
    assert not any(k in w or k[:8] in w for k in KEYS for w in warnings)


# ── Pools: failover, cooldowns, rejected keys, Retry-After, silent endpoints ──


def test_key_1_rate_limited_then_key_2_answers(monkeypatch, servers):
    s = servers({K1: 429, K2: "ok", K3: "ok"})
    use_env(monkeypatch, pool_env(s.base))
    assert ask() == "fine"
    assert s.slots() == [1, 2]
    assert ask() == "fine" and s.slots() == [1, 2, 2]  # key 1 sits out its cooldown


def test_key_1_recovers_after_its_cooldown(monkeypatch, servers):
    s = servers({K1: "ok", K2: "ok", K3: "ok"})
    use_env(monkeypatch, pool_env(s.base, LLM_COOLDOWN_SECONDS="60"))
    clock = Clock()
    monkeypatch.setattr(providers, "chain", lambda native=False: Chain(None, clock, native=native))
    first = providers.chain().pick("review", public=True)
    providers.chain().cool(first, "rate_limit")
    ask()
    clock.now += 59
    ask()
    clock.now += 2  # the cooldown is over
    ask()
    assert s.slots() == [2, 2, 1]


def test_a_rejected_key_is_skipped_for_good(monkeypatch, servers, caplog):
    s = servers({K1: 401, K2: "ok", K3: "ok"})
    use_env(monkeypatch, pool_env(s.base))
    clock = Clock()
    monkeypatch.setattr(providers, "chain", lambda native=False: Chain(None, clock, native=native))
    with caplog.at_level(logging.WARNING):
        ask()
        clock.now += 10 * 24 * 3600  # long after any cooldown
        ask()
    assert s.slots() == [1, 2, 2]
    assert any("alpha key 1 rejected" in r.getMessage() for r in caplog.records)


def test_retry_after_is_honoured(monkeypatch, servers):
    s = servers({K1: (429, "7"), K2: "ok"})
    use_env(monkeypatch, pool_env(s.base, keys=(K1, K2)))
    clock = Clock()
    monkeypatch.setattr(providers, "chain", lambda native=False: Chain(None, clock, native=native))
    ask()
    s.keys[K1] = "ok"
    clock.now += 6
    ask()
    clock.now += 2
    ask()
    assert s.slots() == [1, 2, 2, 1]
    assert providers.retry_after(httpx.Headers({"Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT"})) == 0.0  # a date in the past
    assert providers.retry_after(httpx.Headers({})) is None


def test_a_silent_endpoint_is_skipped_after_the_timeout(monkeypatch, servers):
    s = servers({K1: "silent", K2: "ok"})
    use_env(monkeypatch, pool_env(s.base, keys=(K1, K2)))
    started = time.monotonic()
    assert ask(timeout=0.5) == "fine"
    assert time.monotonic() - started < 4 and s.slots() == [1, 2]
    assert Chain().cooling(Chain().providers[0])


def test_failover_keeps_the_first_healthy_key_round_robin_rotates(monkeypatch, servers):
    s = servers({K1: "ok", K2: "ok", K3: "ok"})
    use_env(monkeypatch, pool_env(s.base))
    for _ in range(4):
        ask()
    assert s.slots() == [1, 1, 1, 1]
    s.hits.clear()
    use_env(monkeypatch, pool_env(s.base, LLM_ALPHA_STRATEGY="round_robin"))
    for _ in range(4):
        ask()
    assert s.slots() == [1, 2, 3, 1]


def test_round_robin_skips_a_cooling_key(monkeypatch, servers):
    s = servers({K1: "ok", K2: 503, K3: "ok"})
    use_env(monkeypatch, pool_env(s.base, LLM_ALPHA_STRATEGY="round-robin"))
    for _ in range(3):
        ask()
    assert s.slots() == [1, 2, 3, 1]  # key 2 failed once, then sits out


def test_per_key_budget_and_daily_counters(monkeypatch, servers):
    s = servers({K1: "ok", K2: "ok"})
    use_env(monkeypatch, pool_env(s.base, keys=(K1, K2), LLM_ALPHA_KEY_TOKEN_BUDGET="1000"))
    chain = Chain()
    chain.spend(chain.providers[0], 990)  # key 1 nearly spent: a request needs more than is left
    ask()
    assert s.slots() == [2]
    assert chain.today(chain.providers[0]) == (990, 1) and chain.today(chain.providers[1]) == (50, 1)


def test_every_key_exhausted_says_when_the_first_is_back(monkeypatch, servers):
    s = servers({K1: 429, K2: (429, "120"), K3: 401})
    use_env(monkeypatch, pool_env(s.base))
    with pytest.raises(llm.Unavailable):
        ask()
    message = Chain().unavailable_until("review", True)
    assert re.fullmatch(r"AI unavailable until \d{4}-\d\d-\d\dT\d\d:\d\dZ \(first key available again\)", message)
    assert Chain().keys_available()["cloud"] == {"available": 0, "total": 3}
    providers.reset()
    assert Chain().unavailable_until("review", True) is None  # a key can answer now


def test_the_time_ai_is_back_is_an_iso_utc_instant_rounded_up_even_across_midnight(monkeypatch):
    """The message carries the instant in UTC (the UI shows it in the viewer's zone): 23:59:30 plus two minutes is the next day."""
    from datetime import datetime as real

    class Frozen(real):
        @classmethod
        def now(cls, tz=None):
            return real(2026, 10, 8, 23, 59, 30, tzinfo=tz)

    use_env(monkeypatch, pool_env("https://a.test/v1", keys=(K1,)))
    clock = Clock()
    chain = Chain(None, clock)
    chain.cool(chain.providers[0], "rate_limit", 120)
    monkeypatch.setattr(providers, "datetime", Frozen)
    assert chain.unavailable_until("review", True) == "AI unavailable until 2026-10-09T00:02Z (first key available again)"


def test_every_key_rejected_is_not_an_until(monkeypatch, servers):
    s = servers({K1: 401, K2: 403})
    use_env(monkeypatch, pool_env(s.base, keys=(K1, K2)))
    with pytest.raises(llm.Unavailable):
        ask()
    assert Chain().unavailable_until("review", True) is None  # none will come back by itself


# ── Lanes ──────────────────────────────────────────────────────


def test_the_assistant_lane_uses_its_own_providers_and_keys(monkeypatch, servers):
    scan, agent = servers({K1: "ok"}), servers({K2: "ok", K3: "ok"})
    env = {
        **pool_env(scan.base, keys=(K1,)),
        "AGENT_PROVIDERS": "beta", "LLM_BETA_API_KEY": K2, "LLM_BETA_API_BASE": agent.base, "LLM_BETA_MODEL": "m",
    }
    use_env(monkeypatch, env)
    ask()
    token = providers.lane.set("assistant")
    try:
        ask()
    finally:
        providers.lane.reset(token)
    assert scan.slots() == [1] and agent.slots() == [2]
    # AGENT_<NAME>_KEYS: the assistant's own keys for a provider scans use too.
    use_env(monkeypatch, {**pool_env(scan.base, keys=(K1,)), "AGENT_ALPHA_KEYS": K3})
    scan.keys[K3] = "ok"
    scan.hits.clear()
    token = providers.lane.set("assistant")
    try:
        ask()
    finally:
        providers.lane.reset(token)
    ask()
    assert scan.slots() == [3, 1]


def test_without_agent_providers_the_assistant_falls_back_to_the_scan_providers(monkeypatch):
    use_env(monkeypatch, pool_env("https://a.test/v1"))
    assistant = providers.load("assistant")
    assert [p.key for p in assistant] == list(KEYS) and all(p.shared and p.lane == "assistant" for p in assistant)


def test_the_assistant_can_never_starve_scans_on_a_shared_key(monkeypatch):
    use_env(monkeypatch, pool_env("https://a.test/v1", keys=(K1,), LLM_ALPHA_TOKEN_BUDGET="10000", AGENT_SCAN_RESERVE="0.3"))
    scan, assistant = Chain(providers.load("scan")), Chain(providers.load("assistant"))
    assert assistant.budget_left(assistant.providers[0]) == 7000
    assistant.spend(assistant.providers[0], 7000)
    assert assistant.pick("review", 100, public=True) is None  # the assistant stops at the reserve
    assert scan.pick("review", 2000, public=True) is not None  # scans still have theirs


def test_the_assistant_lane_has_its_own_daily_budget(monkeypatch):
    use_env(monkeypatch, pool_env("https://a.test/v1", keys=(K1,), AGENT_LANE_TOKEN_BUDGET="5000"))
    scan, assistant = Chain(providers.load("scan")), Chain(providers.load("assistant"))
    assistant.spend(assistant.providers[0], 5000)
    assert assistant.pick("review", 10, public=True) is None
    assert scan.pick("review", 10, public=True) is not None


def test_a_cooldown_on_a_shared_key_holds_in_both_lanes(monkeypatch):
    use_env(monkeypatch, pool_env("https://a.test/v1", keys=(K1, K2)))
    scan, assistant = Chain(providers.load("scan")), Chain(providers.load("assistant"))
    scan.cool(scan.providers[0], "rate_limit", 600)
    assert assistant.pick("review", public=True).slot == 2


# ── Privacy holds with pools ───────────────────────────────────


def test_local_mode_with_cloud_pools_contacts_no_cloud_host(monkeypatch, servers):
    local = servers({"": "ok"})
    reached = []

    class OnlyLocal(httpx.AsyncBaseTransport):
        def __init__(self):
            self.real = httpx.AsyncHTTPTransport()

        async def handle_async_request(self, request):
            reached.append(request.url.host)
            if request.url.host != "127.0.0.1":
                pytest.fail(f"Local mode reached a cloud host: {request.url.host}")
            return await self.real.handle_async_request(request)

    env = {**pool_env("https://cloud.example/v1"), "AGENT_PROVIDERS": "alpha", "AGENT_ALPHA_KEYS": f"{K2},{K3}", "LLM_LOCAL_MODEL": "lm", "LLM_LOCAL_API_BASE": local.base}
    use_env(monkeypatch, env)
    monkeypatch.setattr(llm, "transport", OnlyLocal())
    for lane_name in ("scan", "assistant"):
        token = providers.lane.set(lane_name)
        try:
            assert ask(public=Access(public=True, mode="local")) == "fine"
        finally:
            providers.lane.reset(token)
    assert set(reached) == {"127.0.0.1"} and local.hits == ["", ""]


def test_a_public_only_pool_is_never_used_for_a_private_repository(monkeypatch, servers):
    s = servers({K1: "ok", K2: "ok", K3: "ok"})
    use_env(monkeypatch, pool_env(s.base, LLM_ALPHA_PUBLIC_ONLY="true"))
    with pytest.raises(llm.Unavailable):
        ask(public=False)
    for mode in ("cloud", "hybrid"):
        assert Chain().eligible("review", Access(public=False, mode=mode, fallback=True)) == []
    assert s.hits == []
    assert ask(public=True) == "fine"  # public repositories may use it


def test_hybrid_cloud_steps_with_a_pool_stay_private_ok_only(monkeypatch):
    env = {
        **pool_env("https://a.test/v1"), "LLM_PROVIDERS": "alpha,beta",
        "LLM_BETA_KEYS": f"{K1},{K2}", "LLM_BETA_API_BASE": "https://b.test/v1", "LLM_BETA_MODEL": "m", "LLM_BETA_PRIVATE_OK": "true",
    }
    use_env(monkeypatch, env)
    eligible = Chain().eligible("review", providers.for_step(Access(public=False, mode="hybrid", fallback=True), "fix"))
    assert {p.provider for p in eligible} == {"beta"} and len(eligible) == 2


# ── Honest states everywhere ───────────────────────────────────


def cool_everything():
    chain = Chain()
    for name in ("scan", "assistant"):
        for p in providers.load(name):
            chain.cool(p, "rate_limit", providers.COOLDOWN_CAP)


UNTIL = re.compile(r"AI unavailable until \d{4}-\d\d-\d\dT\d\d:\d\dZ \(first key available again\)")


def test_explanations_fixes_and_the_assistant_say_when_ai_is_back(client, tmp_path, monkeypatch, servers):
    from test_agent import say, start, state

    s = servers({K1: "ok", K2: "ok", K3: "ok"}, answer=lambda body: explain_reply())
    use_env(monkeypatch, pool_env(s.base))
    world = build_world(client, tmp_path)
    cool_everything()
    explained = post(client, f"/findings/{world.finding_id}/explain").json()
    assert explained["state"] == "unavailable" and UNTIL.search(explained["message"])
    fix = post(client, f"/findings/{world.finding_id}/fix").json()
    assert fix["state"] == "unavailable" and UNTIL.search(fix["message"])
    chat = post(client, f"/findings/{world.finding_id}/chat", {"message": "why?"}).json()
    assert chat["state"] == "unavailable"
    sid = start(client, world)["id"]
    events = say(client, sid, "hi")
    assert state(events) == "unavailable" and any(UNTIL.search(e.get("message", "")) for e in events)
    assert s.hits == []  # nothing was asked of a resting key
    assert client.get("/usage").json()["keys"]["cloud"] == {"available": 0, "total": 3}


# ── Nothing leaks a key ────────────────────────────────────────


def fragments(key: str) -> set[str]:
    """Every 8-character piece of a key's random part."""
    secret = key.split("_", 1)[1]
    return {secret[i:i + 8] for i in range(len(secret) - 7)}


def test_no_key_or_key_fragment_leaks_anywhere(client, tmp_path, monkeypatch, servers, caplog, capsys):
    from test_agent import act, final, say, start

    def answer(body):
        text = body["messages"][0]["content"]
        if "helping a developer understand and fix one finding" in text:
            return fix_reply()
        if "CodeVision's assistant" in text:
            return final("Done.") if any(m["content"].startswith("Result of ") for m in body["messages"]) else act("list_findings")
        return explain_reply()

    s = servers({K1: 401, K2: (429, "30"), K3: "ok"}, answer=answer)
    use_env(monkeypatch, {**pool_env(s.base), "AGENT_PROVIDERS": "alpha"})
    world = build_world(client, tmp_path)
    seen: list[str] = []
    with caplog.at_level(logging.DEBUG):
        seen.append(client.post(f"/findings/{world.finding_id}/explain", headers=FRONT).text)
        seen.append(client.post(f"/findings/{world.finding_id}/fix", headers=FRONT).text)
        sid = start(client, world)["id"]
        seen.append(json.dumps(say(client, sid, "what should I look at?")))
        seen.append(client.get(f"/agent/sessions/{sid}").text)
        seen.append(client.get("/agent/tools").text)
        seen.append(client.get("/usage").text)
        seen.append(client.get("/healthz/details").text)
        seen.append(client.get("/account/export").text)
        cool_everything()
        seen.append(client.post(f"/findings/{world.finding_id}/explain", headers=FRONT).text)  # the error message
        seen.append(json.dumps(say(client, sid, "again")))
        check_providers.main([])
        check_providers.main(["--lane", "assistant"])
    seen.append(capsys.readouterr().out)
    seen += [r.getMessage() for r in caplog.records]
    seen.append(client.portal.call(sql, "select coalesce(string_agg(args::text || coalesce(result::text, '') || coalesce(summary, ''), ' '), '') from agent_actions where session_id = :s", {"s": sid}))
    seen.append(client.portal.call(sql, "select coalesce(string_agg(content, ' '), '') from agent_messages where session_id = :s", {"s": sid}))
    everything = "\n".join(seen)
    assert set(s.slots()) >= {1, 2, 3}  # every key was really used
    assert "keys: 3 configured" in everything and "rejected (key 1)" in everything  # positions are reported
    for key in KEYS:
        assert key not in everything
        assert not any(f in everything for f in fragments(key)), "a piece of a key leaked"
