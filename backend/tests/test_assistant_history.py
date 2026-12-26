"""The assistant's History and effort (app.agent.router, app.agent.loop): conversations per repository with search, rename
(masked), reopen (a closed one opens again in Manual), delete (refused while running or once it opened a pull request), only
your own; and Fast / Balanced / Thorough mapped to the token budget and step cap, never above the server's ceilings."""

import uuid

import pytest
from conftest import FRONT, sql
from test_agent import as_user, start, world  # noqa: F401 - the fixture is used by name

from app.agent import loop
from app.config import settings

GH_TOKEN = "ghp_" + "Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2"


def _say(client, sid: str, text: str, minutes_ago: int = 0) -> None:
    client.portal.call(
        sql,
        "insert into agent_messages (id, session_id, role, content, created_at) values (gen_random_uuid(), :s, 'user', :t, now() - make_interval(mins => :m))",
        {"s": uuid.UUID(sid), "t": text, "m": minutes_ago},
    )


def _history(client, world, q: str | None = None) -> list[dict]:
    r = client.get("/agent/sessions", params={"repoId": world.repo_id, **({"q": q} if q else {})})
    assert r.status_code == 200, r.text
    return r.json()["sessions"]


def test_effort_sets_the_budget_and_the_step_cap_never_above_the_ceilings(client, world, monkeypatch):
    monkeypatch.setattr(settings, "agent_token_budget", 30_000)
    monkeypatch.setattr(settings, "agent_max_steps", 6)
    monkeypatch.setattr(settings, "agent_max_steps_full_auto", 20)
    budgets = {}
    for effort in ("fast", "balanced", "thorough"):
        r = client.post("/agent/sessions", json={"repoId": world.repo_id, "effort": effort}, headers=FRONT)
        assert r.status_code == 201 and r.json()["effort"] == effort
        budgets[effort] = r.json()["tokenBudget"]
    assert budgets == {"fast": 15_000, "balanced": 30_000, "thorough": 30_000}  # Thorough is the ceiling, not more
    assert client.post("/agent/sessions", json={"repoId": world.repo_id, "effort": "max"}, headers=FRONT).status_code == 422
    assert (loop.steps_for("fast", "manual"), loop.steps_for("balanced", "manual"), loop.steps_for("thorough", "manual")) == (3, 6, 20)
    assert (loop.steps_for("fast", "full"), loop.steps_for("balanced", "full"), loop.steps_for("thorough", "full")) == (10, 20, 20)


def test_a_users_lower_budget_is_kept_for_balanced_and_halved_for_fast(client, world, monkeypatch):
    monkeypatch.setattr(settings, "agent_token_budget", 30_000)
    client.put("/settings", json={"assistant.tokenBudget": 12_000}, headers=FRONT)
    assert start(client, world)["tokenBudget"] == 12_000
    assert client.post("/agent/sessions", json={"repoId": world.repo_id, "effort": "fast"}, headers=FRONT).json()["tokenBudget"] == 6_000


def test_history_lists_conversations_with_a_message_newest_first_and_searches(client, world):
    first = start(client, world)["id"]
    _say(client, first, "Explain the SQL injection in app.py", minutes_ago=30)
    second = start(client, world)["id"]
    _say(client, second, "Fix everything high and above")
    empty = start(client, world)["id"]  # never used: not in History
    rows = _history(client, world)
    assert [r["id"] for r in rows][:2] == [second, first] and empty not in [r["id"] for r in rows]
    assert rows[0]["title"] == "Fix everything high and above" and rows[0]["named"] is False and rows[0]["effort"] == "balanced"
    assert [r["id"] for r in _history(client, world, "sql inject")] == [first]
    assert _history(client, world, "%") == []  # a wildcard is just text


def test_rename_is_masked_and_a_blank_name_goes_back_to_the_first_message(client, world):
    sid = start(client, world)["id"]
    _say(client, sid, "What does auth.py do?")
    r = client.patch(f"/agent/sessions/{sid}", json={"title": f"  Auth review {GH_TOKEN} "}, headers=FRONT)
    assert r.status_code == 200 and r.json()["named"] is True and GH_TOKEN not in r.json()["title"] and r.json()["title"].startswith("Auth review")
    assert [x["title"] for x in _history(client, world, "auth review")] == [r.json()["title"]]
    back = client.patch(f"/agent/sessions/{sid}", json={"title": ""}, headers=FRONT).json()
    assert back["named"] is False and back["title"] == "What does auth.py do?"
    assert client.patch(f"/agent/sessions/{sid}", json={"title": "x" * 121}, headers=FRONT).status_code == 422
    assert client.patch(f"/agent/sessions/{sid}", json={"title": "x"}).status_code == 403  # no Origin


def test_reopening_a_closed_conversation_restores_it_in_manual(client, world):
    sid = start(client, world)["id"]
    _say(client, sid, "Review the open file")
    client.portal.call(sql, "update agent_sessions set status = 'closed', approval_mode = 'full' where id = :s", {"s": uuid.UUID(sid)})
    r = client.post(f"/agent/sessions/{sid}/reopen", headers=FRONT)
    assert r.status_code == 200
    out = r.json()
    assert out["session"]["status"] == "idle" and out["session"]["approvalMode"] == "manual"
    assert [m["text"] for m in out["messages"]] == ["Review the open file"]


def test_reopening_keeps_the_open_session_cap(client, world, monkeypatch):
    monkeypatch.setattr(settings, "agent_max_open_sessions", 2)
    old = start(client, world)["id"]
    client.portal.call(sql, "update agent_sessions set status = 'closed' where id = :s", {"s": uuid.UUID(old)})
    a, b = start(client, world)["id"], start(client, world)["id"]
    client.post(f"/agent/sessions/{old}/reopen", headers=FRONT)
    open_count = client.portal.call(sql, "select count(*) from agent_sessions where id in (:a, :b, :o) and status != 'closed'", {"a": uuid.UUID(a), "b": uuid.UUID(b), "o": uuid.UUID(old)})
    assert open_count == 2


def test_delete_removes_a_conversation_but_not_a_running_one_or_one_with_a_pull_request(client, world):
    sid = start(client, world)["id"]
    _say(client, sid, "hello")
    client.portal.call(sql, "update agent_sessions set status = 'running' where id = :s", {"s": uuid.UUID(sid)})
    r = client.delete(f"/agent/sessions/{sid}", headers=FRONT)
    assert r.status_code == 409 and "Stop it first" in r.json()["detail"]
    client.portal.call(sql, "update agent_sessions set status = 'idle' where id = :s", {"s": uuid.UUID(sid)})
    assert client.delete(f"/agent/sessions/{sid}", headers=FRONT).status_code == 204
    assert client.portal.call(sql, "select count(*) from agent_messages where session_id = :s", {"s": uuid.UUID(sid)}) == 0
    assert client.get(f"/agent/sessions/{sid}").status_code == 404

    kept = start(client, world)["id"]
    client.portal.call(
        sql,
        "insert into agent_actions (id, session_id, tool, args, status, approval_required) values (gen_random_uuid(), :s, 'open_pull_request', '{}', 'done', true)",
        {"s": uuid.UUID(kept)},
    )
    r = client.delete(f"/agent/sessions/{kept}", headers=FRONT)
    assert r.status_code == 409 and "opened a pull request" in r.json()["detail"]
    assert client.portal.call(sql, "select count(*) from audit_log where action = 'agent.session.delete' and target_id = :t", {"t": sid}) == 1


def test_nobody_else_sees_renames_reopens_or_deletes_your_conversations(client, world):
    sid = start(client, world)["id"]
    _say(client, sid, "mine")
    other = client.portal.call(sql, "insert into users (id, name, provider, provider_user_id, onboarded) values (gen_random_uuid(), 'other', 'google', :p, true) returning id", {"p": f"hist-other-{uuid.uuid4()}"})
    as_user(client, str(other))
    assert client.get("/agent/sessions", params={"repoId": world.repo_id}).json()["sessions"] == []
    assert client.patch(f"/agent/sessions/{sid}", json={"title": "x"}, headers=FRONT).status_code == 404
    assert client.post(f"/agent/sessions/{sid}/reopen", headers=FRONT).status_code in (403, 404)
    assert client.delete(f"/agent/sessions/{sid}", headers=FRONT).status_code == 404


@pytest.mark.parametrize("effort", ["fast", "balanced", "thorough"])
def test_effort_never_names_a_model(client, world, effort):
    r = client.post("/agent/sessions", json={"repoId": world.repo_id, "effort": effort}, headers=FRONT).json()
    assert "model" not in {k.lower() for k in r}
