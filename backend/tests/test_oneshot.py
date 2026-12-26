"""The assistant's one-shot fix: one plan, one checked multi-file change set, per-hunk review, ONE approval in every mode,
then one branch, one commit per finding and one pull request; undo removes the whole pull request. The model and GitHub are
faked (a scripted endpoint and tests/ai_helpers.FakeGitHub): nothing here reaches a real model or GitHub."""

import json
import logging

import httpx
import pytest
from ai_helpers import KEY, SOURCE, TOKEN, approve_set, build_world, use_github
from conftest import FRONT, sql
from test_agent import FIX_PROMPT, PROVIDER_ENV, act, actions, final, kinds, say, set_mode, start, state

from app import llm, providers
from app.agent import changeset

PLAN_MARK = "planning ONE change set"
UTIL = '''import subprocess


def run(cmd):
    return subprocess.call(cmd, shell=True)


def helper():
    return 2
'''
UTIL_SNIPPET = "    return subprocess.call(cmd, shell=True)"
UTIL_EDITS = [{"old": "    return subprocess.call(cmd, shell=True)", "new": "    return subprocess.call(cmd.split(), shell=False)"}]
APP_EDITS = [{"old": '''    query = "SELECT * FROM users WHERE name = '" + name + "'"
    return db.execute(query).fetchall()''', "new": '''    query = "SELECT * FROM users WHERE name = ?"
    return db.execute(query, (name,)).fetchall()'''}]
OTHER_SNIPPET = "def other():"


def fix_for(edits: list, summary: str = "A small fix.") -> str:
    return json.dumps({"edits": edits, "summary": summary, "explanation": "It removes the problem at the flagged line.", "confidence": "high"})


class OneShot:
    """A fake model endpoint: the assistant's steps in order, the planner's answer, and one fix answer per file (a string,
    or a list of answers given in turn; an int is that HTTP status). Every request is kept with its host."""

    def __init__(self, *steps, plan=None, fixes: dict | None = None, usage: int = 100, plan_status: int | None = None):
        self.steps, self.plan, self.fixes, self.usage, self.plan_status = list(steps), plan, fixes or {}, usage, plan_status
        self.requests: list[dict] = []
        self.agent_calls = 0
        self.fix_calls: dict[str, int] = {}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        self.requests.append({"host": request.url.host, "body": body, "text": request.content.decode()})
        system, user = body["messages"][0]["content"], body["messages"][1]["content"] if len(body["messages"]) > 1 else ""
        if PLAN_MARK in system:
            if self.plan_status:
                return httpx.Response(self.plan_status, json={"error": {"message": "busy"}}, headers={"retry-after": "120"})
            content = self.plan(body["messages"]) if callable(self.plan) else json.dumps(self.plan or {"fix": [], "skip": [], "summary": "Fix them."})
        elif FIX_PROMPT in system:
            path = next(p for p in self.fixes if f"in the file {p} only" in user)
            answers = self.fixes[path] if isinstance(self.fixes[path], list) else [self.fixes[path]]
            n = self.fix_calls.get(path, 0)
            self.fix_calls[path] = n + 1
            content = answers[min(n, len(answers) - 1)]
            if isinstance(content, int):
                return httpx.Response(content, json={"error": {"message": "failed"}})
        else:
            step = self.steps[min(self.agent_calls, len(self.steps) - 1)]
            self.agent_calls += 1
            content = json.dumps(step(body["messages"]) if callable(step) else step)
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}], "usage": {"prompt_tokens": self.usage - 20, "completion_tokens": 20}})

    def text(self) -> str:
        return "\n".join(r["text"] for r in self.requests)


def use(monkeypatch, *steps, env: dict | None = None, **kw) -> OneShot:
    model = OneShot(*steps, **kw)
    monkeypatch.setattr(providers, "_env", lambda: env or PROVIDER_ENV)
    monkeypatch.setattr(llm, "transport", httpx.MockTransport(model))
    providers.reset()
    return model


def two_files(client, tmp_path, who: str, private: bool = False):
    """build_world (a SQL injection in app.py) plus util.py with a shell injection, and a third finding in app.py."""
    world = build_world(client, tmp_path, who=who, private=private)
    (world.root / "util.py").write_text(UTIL, newline="")
    ids = {}
    for key, path, line, snippet, sev, title in (("util", "util.py", 5, UTIL_SNIPPET, "critical", "Shell command built from input"), ("other", "app.py", 10, OTHER_SNIPPET, "high", "Missing docstring")):
        ids[key] = str(client.portal.call(
            sql,
            "insert into findings (id, scan_job_id, engine, category, severity, evidence_tier, title, message, file_path, start_line, end_line, start_col, end_col, code_snippet, status, fingerprint) "
            "values (gen_random_uuid(), :j, 'review', 'bug', :sev, 'ai_suggestion', :t, 'm', :p, :l, :l, 1, 40, :s, 'open', 'fp-' || gen_random_uuid()) returning id",
            {"j": world.job_id, "sev": sev, "t": title, "p": path, "l": line, "s": snippet},
        ))
    return world, ids


def change_set(events: list[dict]) -> dict:
    return next(e["changeSet"] for e in reversed(events) if e["type"] == "changeset")


def build_ready(client, monkeypatch, tmp_path, who: str, mode: str = "assisted", prepare=None, **kw):
    world, ids = two_files(client, tmp_path, who)
    if prepare:
        prepare(world)
    plan = {"summary": "Fix the two injections.", "fix": [ids["util"], world.finding_id], "skip": [{"id": ids["other"], "reason": "out_of_scope", "why": "Not a security problem."}]}
    model = use(monkeypatch, act("fix_findings", min_severity="high"), final("Two edits are ready for your review."), plan=plan,
                fixes={"app.py": fix_for(APP_EDITS, "Use a parameterised query."), "util.py": fix_for(UTIL_EDITS, "Pass the command as a list.")}, **kw)
    gh = use_github(monkeypatch)
    gh.files["util.py"] = UTIL
    sid = start(client, world)["id"]
    if mode != "manual":
        assert set_mode(client, sid, mode).status_code == 200
    events = say(client, sid, "fix everything high and above")
    return world, ids, model, gh, sid, events


# ── Building the change set ───────────────────────────────────────────────────


def test_one_message_plans_edits_and_checks_one_change_set_without_touching_github(client, monkeypatch, tmp_path):
    world, ids, model, gh, sid, events = build_ready(client, monkeypatch, tmp_path, "one-assisted")
    phases = [e["phase"] for e in events if e["type"] == "progress"]
    assert phases[0] == "reading" and "planning" in phases and phases.count("editing") == 2 and phases[-1] == "checking"
    cs = change_set(events)
    assert cs["status"] == "ready" and cs["files"] == ["app.py", "util.py"]
    assert [i["file"] for i in cs["items"]] == ["util.py", "app.py"]  # in the planner's order
    assert cs["plan"]["skip"][0]["title"] == "Missing docstring" and cs["plan"]["skip"][0]["why"] == "Not a security problem."
    assert all(h["accepted"] for i in cs["items"] for h in i["hunks"])
    util, app = cs["items"]
    assert util["verification"] == {"state": "rule", "text": "Rule py-shell-true no longer matches the patched copy."}  # the rule re-run on the scratch copy
    assert app["verification"]["state"] == "unverified" and "tests can't run" in app["verification"]["text"]  # honest: no rule speaks for it, no test runner
    assert gh.writes == []  # nothing reached GitHub before the approval
    assert events[-2]["type"] == "message" and "ready for your review" in events[-2]["text"]
    assert [a["tool"] for a in actions(client, sid)] == ["fix_findings"] and actions(client, sid)[0]["auto"] is True
    statuses = client.portal.call(sql, "select string_agg(status, ',' order by file_path) from fix_suggestions where validation->>'changeSet' = :c", {"c": cs["id"]})
    assert statuses == "suggested,suggested"


def test_manual_asks_before_the_plan_then_the_build_streams_in_the_next_turn(client, monkeypatch, tmp_path):
    world, ids, model, gh, sid, events = build_ready(client, monkeypatch, tmp_path, "one-manual", mode="manual")
    assert state(events) == "waiting" and not any(e["type"] == "progress" for e in events)
    assert not any(PLAN_MARK in r["body"]["messages"][0]["content"] for r in model.requests)  # Manual asks before the plan
    action = actions(client, sid)[0]
    assert action["tool"] == "fix_findings" and "approve it once before anything reaches GitHub" in action["card"]["text"]
    approved = client.post(f"/agent/actions/{action['id']}/approve", headers=FRONT).json()
    assert approved["action"]["status"] == "approved"  # not run inside the click: it runs in the turn that carries on
    events = say(client, sid)
    assert "progress" in kinds(events) and change_set(events)["status"] == "ready"
    assert gh.writes == []


def test_full_auto_still_needs_the_one_approval_then_one_branch_one_commit_per_finding_one_pr(client, monkeypatch, tmp_path):
    world, ids, model, gh, sid, events = build_ready(client, monkeypatch, tmp_path, "one-full", mode="full")
    cs = change_set(events)
    assert gh.writes == []  # Full auto plans and builds by itself, and still opens nothing
    assert client.post(f"/agent/change-sets/{cs['id']}/approve", json={}, headers=FRONT).status_code == 400  # the click must confirm
    out = approve_set(client, cs['id']).json()
    assert out["result"] == "pr_opened" and out["commits"] == 2
    branch = out["branch"]
    assert branch.startswith("codevision/fix-high-and-above-")
    created = [w for w in gh.writes if w[1].endswith("/git/refs")]
    assert len(created) == 1 and created[0][2]["sha"] == "sha-main-1"  # one branch, from the default branch's head
    assert [c["path"] for c in gh.commit_log] == ["util.py", "app.py"] and {c["branch"] for c in gh.commit_log} == {branch}
    assert gh.commit_log[0]["message"].startswith("Fix: Shell command built from input")
    assert "shell=False" in gh.commit_log[0]["text"] and "name = ?" in gh.commit_log[1]["text"]
    assert len(gh.prs) == 1 and gh.prs[0]["base"] == "main" and gh.prs[0]["head"] == branch
    body = gh.prs[0]["body"]
    for text in ("Shell command built from input", "SQL built from user input", "Verification: Not verified, because", "Missing docstring", "must be reviewed before merging"):
        assert text in body
    assert set(gh.branch_writes()) == {branch}  # the default branch is never written
    assert client.get(f"/agent/sessions/{sid}").json()["session"]["prsOpened"] == 1
    again = approve_set(client, cs['id']).json()
    assert again["result"] == "pr_opened" and again["alreadyOpened"] and len(gh.prs) == 1  # approving twice opens one


def test_a_rejected_hunk_stays_out_of_the_pull_request(client, monkeypatch, tmp_path):
    world, ids, model, gh, sid, events = build_ready(client, monkeypatch, tmp_path, "one-hunks")
    cs = change_set(events)
    util_hunk = cs["items"][0]["hunks"][0]["id"]
    assert client.patch(f"/agent/change-sets/{cs['id']}/decisions", json={"hunks": {"nope": False}}, headers=FRONT).status_code == 422
    decided = client.patch(f"/agent/change-sets/{cs['id']}/decisions", json={"hunks": {util_hunk: False}}, headers=FRONT).json()
    assert decided["accepted"] == decided["hunks"] - 1
    out = approve_set(client, cs['id']).json()
    assert out["result"] == "pr_opened" and out["commits"] == 1 and [c["path"] for c in gh.commit_log] == ["app.py"]
    assert "Shell command built from input" not in gh.prs[0]["body"].split("### Not in this pull request")[0]
    rows = json.loads(client.portal.call(sql, "select json_object_agg(file_path, status)::text from fix_suggestions where validation->>'changeSet' = :c", {"c": cs["id"]}))
    assert rows == {"app.py": "pr_opened", "util.py": "rejected"}
    every = {h["id"]: False for i in cs["items"] for h in i["hunks"]}
    # once used, a change set can't be changed or approved again with nothing in it
    assert client.patch(f"/agent/change-sets/{cs['id']}/decisions", json={"hunks": every}, headers=FRONT).status_code == 409


def test_an_edit_that_fails_its_checks_is_dropped_with_the_reason_after_one_retry(client, monkeypatch, tmp_path):
    world, ids = two_files(client, tmp_path, "one-drop")
    bad = fix_for([{"old": "this text is not in the file", "new": "x"}])
    model = use(monkeypatch, act("fix_findings", min_severity="critical"), final("Done."), plan={"fix": [], "skip": [], "summary": ""}, fixes={"util.py": [bad, bad, fix_for(UTIL_EDITS)]})
    use_github(monkeypatch)
    sid = start(client, world)["id"]
    set_mode(client, sid, "assisted")
    cs = change_set(say(client, sid, "fix the critical one"))
    assert cs["status"] == "empty" and cs["items"] == []
    assert cs["dropped"][0]["title"] == "Shell command built from input" and "after one retry" in cs["dropped"][0]["reason"]
    assert model.fix_calls == {"util.py": 2}  # one retry, never a loop


def test_undo_removes_the_whole_pull_request_and_closes_every_fix(client, monkeypatch, tmp_path):
    world, ids, model, gh, sid, events = build_ready(client, monkeypatch, tmp_path, "one-undo")
    cs = change_set(events)
    out = approve_set(client, cs['id']).json()
    fix_id = client.portal.call(sql, "select id::text from fix_suggestions where validation->>'changeSet' = :c limit 1", {"c": cs["id"]})
    # Undo from the fixes list on one of its fixes removes the whole pull request too.
    undone = client.post(f"/fixes/{fix_id}/undo", json={"confirm": True}, headers=FRONT).json()
    assert undone["result"] == "closed" and gh.prs[0]["state"] == "closed" and out["branch"] not in gh.refs
    assert client.portal.call(sql, "select string_agg(distinct status, ',') from fix_suggestions where validation->>'changeSet' = :c", {"c": cs["id"]}) == "closed"
    again = client.post(f"/agent/change-sets/{cs['id']}/undo", json={"confirm": True}, headers=FRONT).json()
    assert again["result"] == "already_closed"
    assert "main" in gh.refs  # never touched


def test_undo_after_a_merge_opens_one_revert_pull_request(client, monkeypatch, tmp_path):
    world, ids, model, gh, sid, events = build_ready(client, monkeypatch, tmp_path, "one-revert")
    cs = change_set(events)
    out = approve_set(client, cs['id']).json()
    gh.merge(out["prNumber"], gh.files["@" + out["branch"]])
    undone = client.post(f"/agent/change-sets/{cs['id']}/undo", json={"confirm": True}, headers=FRONT).json()
    assert undone["result"] == "revert_opened" and len(gh.prs) == 2
    assert client.post(f"/agent/change-sets/{cs['id']}/undo", json={"confirm": True}, headers=FRONT).json()["result"] == "revert_open"


def test_a_file_that_moved_on_github_stops_the_approval_before_anything_is_written(client, monkeypatch, tmp_path):
    world, ids, model, gh, sid, events = build_ready(client, monkeypatch, tmp_path, "one-moved")
    gh.files["app.py"] = "def find_user(db, name):\n    return db.users.get(name)\n"
    out = approve_set(client, change_set(events)['id']).json()
    assert out["result"] == "file_changed" and gh.writes == []


def test_the_pr_cap_still_applies(client, monkeypatch, tmp_path):
    world, ids, model, gh, sid, events = build_ready(client, monkeypatch, tmp_path, "one-cap")
    client.portal.call(sql, "update agent_sessions set prs_opened = pr_cap where id = :s", {"s": sid})
    out = approve_set(client, change_set(events)['id']).json()
    assert out["result"] == "pr_cap" and gh.writes == []


# ── Limits ────────────────────────────────────────────────────────────────────


def test_stop_ends_the_build_and_nothing_reaches_github(client, monkeypatch, tmp_path):
    world, ids = two_files(client, tmp_path, "one-stop")
    calls = {"n": 0}
    real = changeset._stopped

    async def stop_after_plan(ctx):
        calls["n"] += 1
        return calls["n"] > 1 or await real(ctx)

    monkeypatch.setattr(changeset, "_stopped", stop_after_plan)
    use(monkeypatch, act("fix_findings", min_severity="high"), final("x"), plan={"fix": [], "skip": [], "summary": ""}, fixes={"app.py": fix_for(APP_EDITS), "util.py": fix_for(UTIL_EDITS)})
    gh = use_github(monkeypatch)
    sid = start(client, world)["id"]
    set_mode(client, sid, "assisted")
    events = say(client, sid, "fix everything")
    assert state(events) == "stopped" and change_set(events)["status"] == "stopped"
    assert {x["why"] for x in change_set(events)["plan"]["leftover"]} == {"not reached: Stopped. Nothing else will run, and nothing reached GitHub."}
    assert gh.writes == []


def test_the_token_budget_stops_the_build_and_lists_what_is_left(client, monkeypatch, tmp_path):
    world, ids = two_files(client, tmp_path, "one-budget")
    use(monkeypatch, act("fix_findings", min_severity="high"), final("x"), plan={"fix": [], "skip": [], "summary": ""}, fixes={"app.py": fix_for(APP_EDITS), "util.py": fix_for(UTIL_EDITS)}, usage=500)
    use_github(monkeypatch)
    sid = start(client, world)["id"]
    set_mode(client, sid, "assisted")
    client.portal.call(sql, "update agent_sessions set token_budget = 1200 where id = :s", {"s": sid})
    events = say(client, sid, "fix everything")
    cs = change_set(events)
    assert state(events) == "budget" and len(cs["items"]) == 1 and len(cs["plan"]["leftover"]) >= 1  # one edit fit, the rest is listed
    assert cs["status"] == "ready"  # what was built can still be reviewed and approved


def test_every_key_resting_says_until_when_and_never_loops(client, monkeypatch, tmp_path):
    world, ids = two_files(client, tmp_path, "one-unavailable")
    model = use(monkeypatch, act("fix_findings", min_severity="high"), final("x"), plan_status=429)
    use_github(monkeypatch)
    sid = start(client, world)["id"]
    set_mode(client, sid, "assisted")
    events = say(client, sid, "fix everything")
    assert state(events) == "unavailable"
    message = next(e["message"] for e in reversed(events) if e["type"] == "state")
    assert message.startswith("AI unavailable until ") and message.endswith("(first key available again)")
    assert sum(PLAN_MARK in r["body"]["messages"][0]["content"] for r in model.requests) == 1  # one try, no loop


def test_at_most_max_files_per_change_set_and_the_rest_is_left_for_a_second_run(client, monkeypatch, tmp_path):
    monkeypatch.setattr(changeset, "MAX_FILES", 1)
    world, ids, model, gh, sid, events = build_ready(client, monkeypatch, tmp_path, "one-max")
    cs = change_set(events)
    assert cs["files"] == ["util.py"] and cs["plan"]["leftover"][0]["title"] == "SQL built from user input"
    assert "run it again" in cs["plan"]["leftover"][0]["why"]


# ── Models and privacy ────────────────────────────────────────────────────────


def test_the_most_capable_provider_plans_and_edits(client, monkeypatch, tmp_path):
    env = {
        "LLM_PROVIDERS": "small,strong", "LLM_SMALL_API_KEY": KEY, "LLM_SMALL_API_BASE": "https://small.example/v1", "LLM_SMALL_MODEL": "s",
        "LLM_STRONG_API_KEY": KEY + "2", "LLM_STRONG_API_BASE": "https://strong.example/v1", "LLM_STRONG_MODEL": "l", "LLM_STRONG_CAPABILITY": "5",
    }
    world, ids, model, gh, sid, events = build_ready(client, monkeypatch, tmp_path, "one-capable", env=env)
    hosts = {("plan" if PLAN_MARK in r["body"]["messages"][0]["content"] else "fix" if FIX_PROMPT in r["body"]["messages"][0]["content"] else "step"): r["host"] for r in model.requests}
    assert hosts == {"step": "small.example", "plan": "strong.example", "fix": "strong.example"}


def test_local_mode_never_reaches_a_cloud_host(client, monkeypatch, tmp_path):
    world, ids = two_files(client, tmp_path, "one-local")
    model = use(monkeypatch, act("fix_findings"), final("x"))
    use_github(monkeypatch)
    client.portal.call(sql, "update repositories set privacy_mode = 'local' where id = :r", {"r": world.repo_id})
    r = client.post("/agent/sessions", json={"repoId": world.repo_id}, headers=FRONT)
    events = say(client, r.json()["id"], "fix everything")
    assert state(events) == "unavailable" and model.requests == []


def test_a_private_repository_never_goes_to_a_public_only_provider(client, monkeypatch, tmp_path):
    world, ids = two_files(client, tmp_path, "one-private", private=True)
    client.portal.call(sql, "update repositories set mode_confirmed = true where id = :r", {"r": world.repo_id})
    model = use(monkeypatch, act("fix_findings"), final("x"), env={**PROVIDER_ENV, "LLM_ALPHA_PUBLIC_ONLY": "true"})
    use_github(monkeypatch, private=True)
    events = say(client, start(client, world)["id"], "fix everything")
    assert state(events) == "unavailable" and model.requests == []


def test_no_secret_in_the_plan_the_diff_the_pull_request_or_the_logs(client, monkeypatch, tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    secret = "AKIAABCDEFGHIJKLMNOP"
    # The scanned file holds a secret: it never reaches the model, the change set, the pull request or the logs.
    leaky = SOURCE.replace("import sqlite3", f'import sqlite3\nAWS = "{secret}"')
    world, ids, model, gh, sid, events = build_ready(client, monkeypatch, tmp_path, "one-secrets", prepare=lambda w: (w.root / "app.py").write_text(leaky, newline=""))
    cs = change_set(events)
    out = approve_set(client, cs['id']).json()
    seen = model.text() + json.dumps(events) + json.dumps(cs) + json.dumps(out) + "".join(p["body"] for p in gh.prs) + caplog.text
    assert secret not in seen and KEY not in seen and TOKEN not in seen and "model-alpha-1" not in json.dumps(cs) + json.dumps(out)


@pytest.mark.parametrize("args", [{"min_severity": "critical"}, {"path": "util.py"}, {"query": "shell command"}])
def test_the_scope_selects_findings_by_severity_file_or_words(client, tmp_path, args):
    world, ids = two_files(client, tmp_path, f"one-scope-{len(json.dumps(args))}")
    from app.db import SessionLocal
    from app.models import Repository

    async def pick():
        async with SessionLocal() as db:
            repo = await db.get(Repository, __import__("uuid").UUID(world.repo_id))
            return [f.title for f in await changeset.candidates(db, repo, args)]

    assert client.portal.call(pick) == ["Shell command built from input"]


def test_the_summary_never_claims_an_edit_that_was_dropped(client, monkeypatch, tmp_path):
    # Seen live: the plan's summary said "load the secret key from the environment and disable debug mode", but the secret-key
    # edit failed its checks; the card still showed the plan's sentence above a change set that only disabled debug mode.
    world, ids = two_files(client, tmp_path, "one-honest")
    bad = fix_for([{"old": "this text is not in the file", "new": "x"}])
    plan = {"summary": "Fix the two injections.", "fix": [ids["util"], world.finding_id], "skip": []}
    use(monkeypatch, act("fix_findings", min_severity="high"), final("Done."), plan=plan, fixes={"app.py": fix_for(APP_EDITS, "Use a parameterised query."), "util.py": [bad, bad]})
    use_github(monkeypatch)
    sid = start(client, world)["id"]
    set_mode(client, sid, "assisted")
    cs = change_set(say(client, sid, "fix everything high and above"))
    assert cs["status"] == "ready" and len(cs["items"]) == 1 and cs["dropped"]
    summary = cs["plan"]["summary"]
    assert "two injections" not in summary
    assert cs["items"][0]["title"] in summary and all(d["title"] in summary for d in cs["dropped"])
    assert f"1 of {1 + len(cs['dropped'])}" in summary
