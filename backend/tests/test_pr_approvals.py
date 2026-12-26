"""Every pull request needs the developer's approval of that one pull request, in every mode: the API refuses to open one
without an approval record for exactly that fix or change set, and a forged, replayed, expired, someone else's, other-target
or changed-content approval is refused. The model and GitHub are faked; nothing reaches a real model or GitHub."""

import uuid

import pytest
from ai_helpers import TOKEN, approve_fix, approve_set, build_world, post, use_github, use_model, fix_reply
from conftest import FRONT, sign_in, sql
from test_agent import act, final, last_result, proposed, say, set_mode, start, use_agent, world  # noqa: F401 - world is a fixture
from test_oneshot import build_ready, change_set

from app.agent import tools


def suggested_fix(client, monkeypatch, tmp_path, who: str):
    use_model(monkeypatch, fix_reply())
    gh = use_github(monkeypatch)
    world = build_world(client, tmp_path, who=who)
    fix = post(client, f"/findings/{world.finding_id}/fix").json()["fix"]
    return world, gh, fix


def grant(client, kind: str, target: str):
    r = client.post("/approvals", json={"kind": kind, "targetId": target}, headers=FRONT)
    assert r.status_code == 201, r.text
    return r.json()["approvalId"]


def open_with(client, fix_id: str, approval: str | None):
    return client.post(f"/fixes/{fix_id}/approve", json={"confirm": True, **({"approvalId": approval} if approval else {})}, headers=FRONT)


def refusals(client, user_id: str) -> list[str]:
    rows = client.portal.call(sql, "select coalesce(string_agg(detail->>'reason', ',' order by id), '') from audit_log where user_id = :u and action = 'pr.approval.refused'", {"u": user_id})
    return [r for r in rows.split(",") if r]


def test_no_approval_record_no_pull_request(client, monkeypatch, tmp_path):
    world, gh, fix = suggested_fix(client, monkeypatch, tmp_path, "appr-none")
    r = open_with(client, fix["id"], None)
    assert r.status_code == 403 and "needs your approval" in r.json()["detail"]
    assert gh.prs == [] and gh.branch_writes() == []
    assert open_with(client, fix["id"], str(uuid.uuid4())).status_code == 403  # forged: no such record
    assert refusals(client, world.user_id) == ["missing", "unknown"]
    assert approve_fix(client, fix["id"]).json()["result"] == "pr_opened" and len(gh.prs) == 1


def test_an_approval_is_used_once_and_only_for_its_own_fix(client, monkeypatch, tmp_path):
    world, gh, fix = suggested_fix(client, monkeypatch, tmp_path, "appr-once")
    approval = grant(client, "fix", fix["id"])
    gh.fail[("POST", "/git/refs")] = (500, {"message": "boom"}, {})  # the approval is used, then GitHub fails
    assert open_with(client, fix["id"], approval).status_code == 502
    del gh.fail[("POST", "/git/refs")]
    assert open_with(client, fix["id"], approval).status_code == 403  # replayed
    # Another fix of the same user: an approval for the first one can't open it.
    other = client.portal.call(
        sql,
        "insert into findings (id, scan_job_id, engine, category, severity, evidence_tier, title, message, file_path, start_line, end_line, start_col, end_col, code_snippet, status, fingerprint) "
        "select gen_random_uuid(), scan_job_id, engine, category, severity, evidence_tier, title || ' (2)', message, file_path, start_line, end_line, start_col, end_col, code_snippet, status, fingerprint || '-2' "
        "from findings where id = :f returning id", {"f": world.finding_id},
    )
    second = post(client, f"/findings/{other}/fix").json()["fix"]
    assert open_with(client, second["id"], grant(client, "fix", fix["id"])).status_code == 403
    assert refusals(client, world.user_id) == ["already used", "other target"]
    assert gh.prs == []


def test_an_expired_or_someone_elses_approval_is_refused(client, monkeypatch, tmp_path):
    world, gh, fix = suggested_fix(client, monkeypatch, tmp_path, "appr-expired")
    approval = grant(client, "fix", fix["id"])
    client.portal.call(sql, "update pr_approvals set expires_at = now() - interval '1 second' where id = :a", {"a": approval})
    assert open_with(client, fix["id"], approval).status_code == 403
    mine = grant(client, "fix", fix["id"])
    sign_in(client, "appr-intruder", provider="github", gh_token=TOKEN, scopes="repo")  # someone else's session
    assert client.post("/approvals", json={"kind": "fix", "targetId": fix["id"]}, headers=FRONT).status_code == 404  # not theirs to approve
    assert open_with(client, fix["id"], mine).status_code == 404  # and not theirs to open
    assert gh.prs == [] and refusals(client, world.user_id) == ["expired"]


def test_a_change_set_approval_covers_exactly_the_approved_hunks(client, monkeypatch, tmp_path):
    world, ids, model, gh, sid, events = build_ready(client, monkeypatch, tmp_path, "appr-set")
    cs = change_set(events)
    assert client.post(f"/agent/change-sets/{cs['id']}/approve", json={"confirm": True}, headers=FRONT).status_code == 403  # no record
    approval = grant(client, "change_set", cs["id"])
    hunk = cs["items"][0]["hunks"][0]["id"]
    client.patch(f"/agent/change-sets/{cs['id']}/decisions", json={"hunks": {hunk: False}}, headers=FRONT)  # changed after the approval
    r = client.post(f"/agent/change-sets/{cs['id']}/approve", json={"confirm": True, "approvalId": approval}, headers=FRONT)
    assert r.status_code == 403 and gh.prs == [] and gh.writes == []
    assert refusals(client, world.user_id) == ["missing", "content changed"]
    # A fix's approval can't open a change set either.
    fix_id = cs["items"][1]["fixId"]
    assert client.post(f"/agent/change-sets/{cs['id']}/approve", json={"confirm": True, "approvalId": grant(client, "fix", fix_id)}, headers=FRONT).status_code == 403
    assert approve_set(client, cs["id"]).json()["result"] == "pr_opened" and len(gh.prs) == 1


@pytest.mark.parametrize("mode", ["manual", "assisted", "full"])
def test_no_mode_opens_a_pull_request_without_the_developers_click(client, world, monkeypatch, mode):
    fake = use_github(monkeypatch)
    use_model(monkeypatch, fix_reply())
    fix_id = post(client, f"/findings/{world.finding_id}/fix").json()["fix"]["id"]
    use_agent(monkeypatch, act("open_pull_request", fix_id=fix_id), final("Prepared."))
    sid = start(client, world)["id"]
    if mode != "manual":
        assert set_mode(client, sid, mode).status_code == 200
    card = proposed(say(client, sid, "open the pull request"))
    assert card["tool"] == "open_pull_request" and card["status"] == "proposed" and fake.prs == [] and fake.writes == []
    # Rejecting it opens nothing; approving it (the developer's click) opens exactly this one.
    assert client.post(f"/agent/actions/{card['id']}/reject", headers=FRONT).json()["action"]["status"] == "rejected"
    assert fake.prs == []
    use_agent(monkeypatch, act("open_pull_request", fix_id=fix_id), final("Prepared."))
    card = proposed(say(client, sid, "open it after all"))
    assert client.post(f"/agent/actions/{card['id']}/approve", headers=FRONT).json()["action"]["result"]["result"] == "pr_opened"
    assert len(fake.prs) == 1


def test_the_open_pull_request_tool_itself_refuses_without_an_approval(client, world, monkeypatch):
    """Defence in depth: even if the loop ran the tool without a card, the approve flow refuses without the click's record."""
    fake = use_github(monkeypatch)
    use_model(monkeypatch, fix_reply())
    fix = post(client, f"/findings/{world.finding_id}/fix").json()["fix"]
    sid = start(client, world)["id"]

    async def run():
        from app.db import SessionLocal
        from app.models import AgentSession, Repository, User

        async with SessionLocal() as db:
            s = await db.get(AgentSession, uuid.UUID(sid))
            ctx = tools.Ctx(db, type("R", (), {"state": type("S", (), {"request_id": None})(), "headers": {}})(), await db.get(User, uuid.UUID(world.user_id)), s, await db.get(Repository, uuid.UUID(world.repo_id)))
            return await tools.run(ctx, "open_pull_request", {"fix_id": fix["id"]})

    out = client.portal.call(run)
    assert out["ok"] is False and out["result"] == "needs_approval" and fake.prs == []
