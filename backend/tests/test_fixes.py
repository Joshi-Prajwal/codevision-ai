"""Explanations, suggested fixes, and the Approve flow that opens a pull request.

The model endpoint and GitHub are faked (tests/ai_helpers.py); the database, Redis and the file checks are real."""

import json
import threading

import pytest
from ai_helpers import FIXED, GOOD_EDITS, KEY, SNIPPET, SOURCE, TOKEN, approve_fix, build_world, explain_reply, fix_reply, post, use_github, use_model
from conftest import FRONT, sign_in, sql

from app import fixes, llm, patching, ratelimit


@pytest.fixture
def world(client, tmp_path):
    return build_world(client, tmp_path)


def audit_actions(client, user_id: str) -> list[str]:
    rows = client.portal.call(sql, "select string_agg(action, ',' order by id) from audit_log where user_id = :u", {"u": user_id})
    return (rows or "").split(",")


# ── Explanations ──────────────────────────────────────────────────────────────


def test_explain_returns_the_sections_stores_them_and_caches(client, world, monkeypatch):
    model = use_model(monkeypatch, explain_reply())
    r = post(client, f"/findings/{world.finding_id}/explain")
    assert r.status_code == 200 and r.json()["state"] == "ready" and not r.json()["cached"]
    e = r.json()["finding"]["explanation"]
    assert e["what"].startswith("The query is built") and e["why"] and e["howToFix"] == "Pass `name` as a bound parameter." and e["generated"] is True
    assert "attackerView" not in e  # a code review finding has no attacker view
    assert model.calls == 1

    again = post(client, f"/findings/{world.finding_id}/explain").json()
    assert again["state"] == "ready" and again["cached"] and model.calls == 1  # same fingerprint + same file: not asked twice

    post(client, f"/findings/{world.finding_id}/explain", {"regenerate": True})
    assert model.calls == 2  # only when asked


def test_a_security_finding_gets_an_attacker_view(client, tmp_path, monkeypatch):
    w = build_world(client, tmp_path, who="sec", engine="security")
    use_model(monkeypatch, explain_reply(security=True))
    e = post(client, f"/findings/{w.finding_id}/explain").json()["finding"]["explanation"]
    assert e["attackerView"].startswith("An attacker sends")


def test_a_cached_explanation_is_reused_by_a_later_scan_of_the_same_code_and_not_after_the_file_changes(client, world, monkeypatch):
    model = use_model(monkeypatch, explain_reply())
    post(client, f"/findings/{world.finding_id}/explain")
    fingerprint = client.portal.call(sql, "select fingerprint from findings where id = :i", {"i": world.finding_id})
    job2 = client.portal.call(
        sql, "insert into scan_jobs (id, repository_id, user_id, branch, status, engines, stages, finished_at) values (gen_random_uuid(), :r, :u, 'main', 'done', '{review}', '{}', now()) returning id",
        {"r": world.repo_id, "u": world.user_id},
    )
    f2 = client.portal.call(
        sql,
        "insert into findings (id, scan_job_id, engine, category, severity, evidence_tier, title, message, file_path, start_line, end_line, start_col, end_col, code_snippet, status, fingerprint) "
        "values (gen_random_uuid(), :j, 'review', 'security-smell', 'high', 'ai_suggestion', 't', 'm', 'app.py', 6, 6, 1, 5, :s, 'open', :fp) returning id",
        {"j": job2, "s": SNIPPET, "fp": fingerprint},
    )
    again = post(client, f"/findings/{f2}/explain").json()
    assert again["cached"] and model.calls == 1 and again["finding"]["explanation"]["generated"]

    (world.root / "app.py").write_text(SOURCE + "\n# edited\n", newline="")  # the file's content hash changes
    assert post(client, f"/findings/{f2}/explain").json()["cached"] is False
    assert model.calls == 2


def test_when_every_model_endpoint_fails_the_answer_is_unavailable_and_nothing_is_made_up(client, world, monkeypatch):
    model = use_model(monkeypatch, 500)
    r = post(client, f"/findings/{world.finding_id}/explain").json()
    assert r["state"] == "unavailable" and "unavailable" in r["message"].lower() and "finding" not in r
    stored = client.portal.call(sql, "select what from ai_explanations where finding_id = :f", {"f": world.finding_id})
    assert stored == "Engine problem"  # untouched: the real scan text, not invented
    fix = post(client, f"/findings/{world.finding_id}/fix").json()
    assert fix["state"] == "unavailable" and "fix" not in fix
    assert client.portal.call(sql, "select count(*) from fix_suggestions where finding_id = :f", {"f": world.finding_id}) == 0


def test_a_malformed_model_answer_is_retried_once_then_reported_not_stored(client, world, monkeypatch):
    model = use_model(monkeypatch, "I think the code is bad.", "Still not JSON")
    r = post(client, f"/findings/{world.finding_id}/explain").json()
    assert r["state"] == "failed" and model.calls == 2
    assert client.portal.call(sql, "select what from ai_explanations where finding_id = :f", {"f": world.finding_id}) == "Engine problem"


def test_the_code_changing_since_the_scan_is_reported_not_guessed(client, world, monkeypatch):
    use_model(monkeypatch, explain_reply())
    (world.root / "app.py").write_text("print('rewritten')\n", newline="")
    assert post(client, f"/findings/{world.finding_id}/explain").json()["state"] == "stale"


# ── Fix generation ────────────────────────────────────────────────────────────


def test_a_fix_is_validated_stored_and_never_regenerated_unasked(client, world, monkeypatch):
    model = use_model(monkeypatch, fix_reply())
    r = post(client, f"/findings/{world.finding_id}/fix").json()
    fix = r["fix"]
    assert r["state"] == "ready" and fix["status"] == "suggested" and fix["confidence"] == "high" and fix["filePath"] == "app.py"
    assert [c["id"] for c in fix["checks"]] == ["format", "applies", "secrets", "size", "balanced", "related", "git"]
    assert "query = \"SELECT * FROM users WHERE name = ?\"" in fix["after"] and fix["added"] == 2 and fix["removed"] == 2
    assert fix["diff"].startswith("--- a/app.py")
    assert post(client, f"/findings/{world.finding_id}/fix").json()["cached"] and model.calls == 1

    got = client.get(f"/fixes/{fix['id']}").json()
    assert got["original"] == SOURCE and got["suggested"] == FIXED and got["stale"] is False
    assert got["branch"].startswith("codevision/fix-") and got["defaultBranch"] == "main"

    findings = client.get(f"/repos/{world.repo_id}/findings").json()["findings"]
    assert findings[0]["fix"]["status"] == "suggested" and findings[0]["fix"]["id"] == fix["id"]


def test_a_bad_first_answer_is_retried_once_with_the_reason_fed_back(client, world, monkeypatch):
    bad = [{**GOOD_EDITS[0], "file": "elsewhere.py"}]
    model = use_model(monkeypatch, fix_reply(bad), fix_reply())
    r = post(client, f"/findings/{world.finding_id}/fix").json()
    assert r["state"] == "ready" and model.calls == 2
    second = model.requests[1]["body"]["messages"]
    assert "other than app.py" in second[-1]["content"] and second[-2]["role"] == "assistant"


def test_two_bad_answers_mean_no_automatic_fix(client, world, monkeypatch):
    model = use_model(monkeypatch, fix_reply([{**GOOD_EDITS[0], "old": GOOD_EDITS[0]["old"].replace("db.execute(query).fetchall()", "nothing here")}]))
    r = post(client, f"/findings/{world.finding_id}/fix").json()
    assert r["state"] == "no_fix" and r["fix"]["status"] == "no_fix" and r["fix"]["diff"] == "" and "safety checks" in r["fix"]["error"]
    assert "not in the file" in r["fix"]["error"]
    assert model.calls == 2
    assert post(client, f"/findings/{world.finding_id}/fix").json()["state"] == "no_fix" and model.calls == 2  # cached
    assert client.get(f"/fixes/{r['fix']['id']}/patch").status_code == 404  # nothing to download


def test_regenerate_supersedes_the_old_suggestion(client, world, monkeypatch):
    model = use_model(monkeypatch, fix_reply())
    first = post(client, f"/findings/{world.finding_id}/fix").json()["fix"]
    second = post(client, f"/fixes/{first['id']}/regenerate").json()["fix"]
    assert second["id"] != first["id"] and model.calls == 2
    states = client.portal.call(sql, "select string_agg(status, ',' order by created_at) from fix_suggestions where finding_id = :f", {"f": world.finding_id})
    assert states == "superseded,suggested"
    assert approve_fix(client, first['id']).status_code == 409  # replaced


def test_reject_is_recorded_and_regenerating_afterwards_says_so_to_the_model(client, world, monkeypatch):
    model = use_model(monkeypatch, fix_reply())
    fix = post(client, f"/findings/{world.finding_id}/fix").json()["fix"]
    assert post(client, f"/fixes/{fix['id']}/reject").json()["status"] == "rejected"
    post(client, f"/fixes/{fix['id']}/regenerate")
    assert "rejected an earlier suggestion" in model.requests[-1]["text"]
    assert {"fix.suggest", "fix.reject", "fix.regenerate"} <= set(audit_actions(client, world.user_id))


# ── Approve: branch and pull request ──────────────────────────────────────────


@pytest.fixture
def suggested(client, world, monkeypatch):
    use_model(monkeypatch, explain_reply(), fix_reply())
    post(client, f"/findings/{world.finding_id}/explain")
    return post(client, f"/findings/{world.finding_id}/fix").json()["fix"]


def test_approve_creates_a_branch_commits_the_file_and_opens_a_pull_request(client, world, suggested, monkeypatch):
    gh = use_github(monkeypatch)
    r = approve_fix(client, suggested['id'])
    out = r.json()
    assert r.status_code == 200 and out["result"] == "pr_opened" and out["prUrl"] == "https://github.com/octo/tiny/pull/7"
    branch = out["branch"]
    assert branch.startswith("codevision/fix-") and branch != "main"

    # Only the fix branch was written to; the default branch never was.
    assert set(gh.branch_writes()) == {branch} and "main" not in gh.branch_writes()
    assert gh.refs["main"] == "sha-main-1"
    assert gh.files[f"@{branch}"] == FIXED
    pr = gh.prs[0]
    assert pr["base"] == "main" and pr["head"] == branch
    for part in ("SQL built from user input", "high", "app.py", "line 6", "The query is built", "+2", "generated by CodeVision.ai", "must be reviewed before merging"):
        assert part in pr["body"], part
    assert KEY not in pr["body"] and TOKEN not in pr["body"]

    state = client.portal.call(sql, "select status || '|' || branch || '|' || pr_url from fix_suggestions where id = :i", {"i": suggested["id"]})
    assert state == f"pr_opened|{branch}|https://github.com/octo/tiny/pull/7"
    actions = audit_actions(client, world.user_id)
    assert "fix.approve" in actions and "fix.pr_opened" in actions
    detail = client.portal.call(sql, "select request_id || '|' || (detail->>'pr') from audit_log where action = 'fix.pr_opened' and user_id = :u", {"u": world.user_id})
    assert detail.endswith("https://github.com/octo/tiny/pull/7") and len(detail.split("|")[0]) > 8


def test_approving_without_confirming_does_nothing(client, world, suggested, monkeypatch):
    gh = use_github(monkeypatch)
    assert post(client, f"/fixes/{suggested['id']}/approve", {}).status_code == 400
    assert gh.writes == []


def test_approving_twice_opens_one_pull_request(client, world, suggested, monkeypatch):
    gh = use_github(monkeypatch)
    first = approve_fix(client, suggested['id']).json()
    second = approve_fix(client, suggested['id']).json()
    assert first["result"] == second["result"] == "pr_opened" and second["alreadyOpened"] is True
    assert second["prUrl"] == first["prUrl"] and len(gh.prs) == 1
    assert sum(1 for m, p, _ in gh.writes if p.endswith("/pulls")) == 1


def test_two_approvals_at_the_same_time_still_open_one_pull_request(client, world, suggested, monkeypatch):
    gh = use_github(monkeypatch)
    results = []

    def go():
        results.append(approve_fix(client, suggested['id']).json())

    threads = [threading.Thread(target=go) for _ in range(3)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert [r["result"] for r in results] == ["pr_opened"] * 3 and len(gh.prs) == 1 and len({r["prUrl"] for r in results}) == 1


def test_a_file_that_changed_on_github_is_reported_and_nothing_is_created(client, world, suggested, monkeypatch):
    gh = use_github(monkeypatch, source=SOURCE.replace("name = '", 'name = "'))
    r = approve_fix(client, suggested['id']).json()
    assert r["result"] == "file_changed" and "changed on main" in r["message"] and "Regenerate" in r["message"]
    assert gh.writes == []
    assert client.portal.call(sql, "select status from fix_suggestions where id = :i", {"i": suggested["id"]}) == "suggested"


def test_a_file_that_changed_elsewhere_still_gets_the_fix(client, world, suggested, monkeypatch):
    gh = use_github(monkeypatch, source="# header added upstream\n" + SOURCE)
    out = approve_fix(client, suggested['id']).json()
    assert out["result"] == "pr_opened"
    assert gh.files[f"@{out['branch']}"] == "# header added upstream\n" + FIXED


def test_no_write_access_returns_a_patch_and_says_why(client, world, suggested, monkeypatch):
    gh = use_github(monkeypatch, push=False)
    r = approve_fix(client, suggested['id']).json()
    assert r["result"] == "patch" and "write access" in r["reason"] and r["patchUrl"] == f"/fixes/{suggested['id']}/patch"
    assert gh.writes == []
    patch = client.get(r["patchUrl"])
    assert patch.status_code == 200 and "attachment" in patch.headers["content-disposition"] and patch.text.startswith("--- a/app.py") and "?" in patch.text
    assert "fix.patch" in audit_actions(client, world.user_id)


def test_missing_scope_or_no_github_connection_asks_to_reconnect(client, tmp_path, monkeypatch):
    w = build_world(client, tmp_path, who="narrow", scopes="read:user")
    use_model(monkeypatch, fix_reply())
    gh = use_github(monkeypatch)
    fix = post(client, f"/findings/{w.finding_id}/fix").json()["fix"]
    r = approve_fix(client, fix['id']).json()
    assert r["result"] == "reauthorize" and "Reconnect GitHub" in r["message"] and gh.writes == []

    google = build_world(client, tmp_path, who="googler", provider="google")
    fix = post(client, f"/findings/{google.finding_id}/fix").json()["fix"]
    assert approve_fix(client, fix['id']).json()["result"] == "reauthorize"


def test_a_revoked_or_expired_github_token_keeps_the_fix_and_asks_to_reconnect(client, world, suggested, monkeypatch):
    gh = use_github(monkeypatch)
    gh.fail[("GET", "/repos/octo/tiny")] = (401, {"message": "Bad credentials"}, {})
    for _ in range(2):  # asking again changes nothing
        r = approve_fix(client, suggested['id'])
        out = r.json()
        assert r.status_code == 200 and out["result"] == "reauthorize"
        assert "revoked or has expired" in out["message"] and "Reconnect GitHub" in out["message"] and "nothing was created" in out["message"]
        assert out["fix"]["status"] == "suggested" and "error" not in out["fix"]
    assert client.portal.call(sql, "select status from fix_suggestions where id = :i", {"i": suggested["id"]}) == "suggested"
    assert gh.writes == []
    assert "fix.approve.reauthorize" in audit_actions(client, world.user_id) and "fix.approve.failed" not in audit_actions(client, world.user_id)

    gh.fail.clear()  # GitHub reconnected: the same fix goes through
    out = approve_fix(client, suggested['id']).json()
    assert out["result"] == "pr_opened" and out["fix"]["status"] == "pr_opened"


def test_rate_limit_conflict_archived_and_network_failures_are_friendly_and_leave_no_branch(client, world, suggested, monkeypatch):
    gh = use_github(monkeypatch)
    gh.fail[("PUT", "/contents/app.py")] = (403, {"message": "API rate limit exceeded"}, {"x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999"})
    r = approve_fix(client, suggested['id'])
    assert r.status_code == 429 and r.json()["detail"]["kind"] == "github-rate" and "Nothing was changed" in r.json()["detail"]["message"]
    assert [b for b in gh.refs if b != "main"] == []  # the branch that was created was removed again
    assert client.portal.call(sql, "select status from fix_suggestions where id = :i", {"i": suggested["id"]}) == "failed"
    assert "fix.approve.failed" in audit_actions(client, world.user_id)

    gh.fail.clear()
    gh.fail[("PUT", "/contents/app.py")] = (409, {"message": "is at abc but expected def"}, {})
    r = approve_fix(client, suggested['id'])  # a failed fix can be tried again
    assert r.status_code == 409 and r.json()["detail"]["kind"] == "conflict"

    gh.fail.clear()
    gh.network_down = True
    r = approve_fix(client, suggested['id'])
    assert r.status_code == 502 and r.json()["detail"]["kind"] == "network"

    gh.network_down = False
    gh.archived = True
    r = approve_fix(client, suggested['id'])
    assert r.status_code == 409 and r.json()["detail"]["kind"] == "archived"
    assert gh.writes == [w for w in gh.writes if "/pulls" not in w[1]]  # no pull request was ever opened


def test_an_existing_branch_name_is_stepped_around(client, world, suggested, monkeypatch):
    gh = use_github(monkeypatch)
    gh.exists_once = True
    out = approve_fix(client, suggested['id']).json()
    assert out["result"] == "pr_opened" and out["branch"].endswith("-2")
    assert "main" not in gh.branch_writes()


def test_a_failed_pull_request_can_be_retried_and_then_opens_once(client, world, suggested, monkeypatch):
    gh = use_github(monkeypatch)
    gh.fail[("POST", "/pulls")] = (422, {"message": "Validation Failed"}, {})
    assert approve_fix(client, suggested['id']).status_code == 502
    gh.fail.clear()
    assert approve_fix(client, suggested['id']).json()["result"] == "pr_opened"
    assert len(gh.prs) == 1


def test_secrets_in_the_explanation_never_reach_the_pull_request_text(client, world, monkeypatch):
    leaked = "AKIAIOSFODNN7EXAMPLE"
    client.portal.call(sql, "update ai_explanations set what = :w where finding_id = :f", {"w": f"Uses the key {leaked} directly.", "f": world.finding_id})
    use_model(monkeypatch, fix_reply())
    gh = use_github(monkeypatch)
    fix = post(client, f"/findings/{world.finding_id}/fix").json()["fix"]
    approve_fix(client, fix['id'])
    assert leaked not in gh.prs[0]["body"] and "AKIA" in gh.prs[0]["body"]


def test_the_pull_request_text_is_built_from_the_validated_change_not_the_earlier_explanation(client, world, monkeypatch):
    stale = "STALE ADVICE: replace line 12 with CHARACTERS and rename it"
    client.portal.call(sql, "update ai_explanations set how_to_fix = :h where finding_id = :f", {"h": stale, "f": world.finding_id})
    use_model(monkeypatch, explain_reply(), fix_reply())
    post(client, f"/findings/{world.finding_id}/explain")
    gh = use_github(monkeypatch)
    fix = post(client, f"/findings/{world.finding_id}/fix").json()["fix"]
    approve_fix(client, fix['id'])
    body = gh.prs[0]["body"]

    assert stale not in body and "Pass `name` as a bound parameter." not in body  # what the engine once said about how to fix it is gone
    section = body.split("### How it is fixed")[1].split("###")[0]
    assert "Use a parameterised query." in section and "bound parameter, so it can't change the query" in section
    added, removed = patching.changed(fix["diff"])
    assert added and removed
    for line in added + removed:  # every changed line of the stored diff is in the text, and nothing else was changed
        assert line in section, line
    assert f"+{fix['added']} −{fix['removed']} lines" in section and "```diff\n@@" in section
    # What the pull request commits is exactly that change.
    assert gh.files[f"@{gh.prs[0]['head']}"] == FIXED


def test_a_change_that_contains_a_code_fence_does_not_break_the_pull_request_text(client, world, monkeypatch):
    fenced = [{**GOOD_EDITS[0], "new": GOOD_EDITS[0]["new"] + '\n    note = "```"'}]
    use_model(monkeypatch, fix_reply(fenced))
    gh = use_github(monkeypatch)
    fix = post(client, f"/findings/{world.finding_id}/fix").json()["fix"]
    approve_fix(client, fix['id'])
    assert "````diff\n@@" in gh.prs[0]["body"] and gh.prs[0]["body"].count("\n````\n") == 1


def test_secrets_stay_masked_in_the_pull_request_text_even_when_the_change_removes_one(client, tmp_path, monkeypatch):
    aws = "AKIAIOSFODNN7EXAMPLE"
    source = SOURCE.replace("def find_user", f'API_KEY = "{aws}"\n\n\ndef find_user')
    w = build_world(client, tmp_path, who="masker", source=source)
    removes_the_key = [{"old": 'API_KEY = "AKIA' + "•" * 16 + '"\n\n\n', "new": ""}, *GOOD_EDITS]  # the model saw the key masked
    use_model(monkeypatch, fix_reply(removes_the_key, summary=f"Drops the hard-coded key and fixes the query ({KEY})", explanation=f"Uses {TOKEN} nowhere; the {aws} line is gone."))
    gh = use_github(monkeypatch, source=source)
    fix = post(client, f"/findings/{w.finding_id}/fix").json()["fix"]
    out = approve_fix(client, fix['id']).json()
    assert out["result"] == "pr_opened"
    body = gh.prs[0]["body"]
    assert "-API_KEY = " in body and "AKIA" in body  # the removed line is shown, masked
    assert aws not in body and KEY not in body and TOKEN not in body and "•" in body
    assert aws not in gh.files[f"@{gh.prs[0]['head']}"]  # and it really is gone from the commit


def test_another_user_cannot_see_or_act_on_a_fix(client, world, suggested, tmp_path, monkeypatch):
    use_github(monkeypatch)
    sign_in(client, "stranger", provider="github", gh_token=TOKEN, scopes="repo")
    for call in (
        lambda: client.get(f"/fixes/{suggested['id']}"),
        lambda: approve_fix(client, suggested['id']),
        lambda: post(client, f"/fixes/{suggested['id']}/reject"),
        lambda: client.get(f"/fixes/{suggested['id']}/patch"),
        lambda: post(client, f"/findings/{world.finding_id}/explain"),
        lambda: post(client, f"/findings/{world.finding_id}/fix"),
        lambda: post(client, f"/findings/{world.finding_id}/chat", {"message": "hi"}),
    ):
        assert call().status_code == 404


def test_actions_need_the_apps_origin(client, world, suggested):
    assert client.post(f"/fixes/{suggested['id']}/approve", json={"confirm": True}).status_code == 403
    assert client.post(f"/findings/{world.finding_id}/fix", json={}).status_code == 403


# ── Chat ──────────────────────────────────────────────────────────────────────


def test_chat_is_grounded_on_the_one_finding_and_its_code_only(client, world, monkeypatch):
    model = use_model(monkeypatch, "It concatenates `name`, so the quote can be closed.")
    other = world.root / "secret_notes.py"
    other.write_text("TOP_SECRET_OTHER_FILE = 1\n")
    r = post(client, f"/findings/{world.finding_id}/chat", {"message": "Why is this bad?", "history": [{"role": "user", "text": "hi"}, {"role": "assistant", "text": "hello"}]}).json()
    assert r["state"] == "ready" and r["reply"].startswith("It concatenates") and r["sources"] == "app.py:6-6"
    prompt = model.prompts()
    assert "SQL built from user input" in prompt and "WHERE name" in prompt and "Engine problem" in prompt  # the finding, the code, what is known
    assert "TOP_SECRET_OTHER_FILE" not in prompt and KEY not in model.requests[0]["text"]


def test_chat_is_rate_limited_per_user(client, world, monkeypatch):
    use_model(monkeypatch, "ok")
    now = [1_740_000_000.0]  # the clock is pinned: real time can't pass between the requests
    monkeypatch.setattr(ratelimit, "clock", lambda: now[0])
    chat = lambda who: post(client, f"/findings/{who.finding_id}/chat", {"message": "q"}).status_code  # noqa: E731
    codes = [chat(world) for _ in range(12)]
    assert codes[:10] == [200] * 10 and codes[10:] == [429, 429]
    now[0] += 61
    assert chat(world) == 200  # a minute later the window has moved on
    now[0] -= 61
    other = build_world(client, world.root.parent.parent, who="second")
    assert chat(other) == 200  # another user has their own allowance


def test_chat_says_unavailable_when_no_model_answers(client, world, monkeypatch):
    use_model(monkeypatch, 503)
    assert post(client, f"/findings/{world.finding_id}/chat", {"message": "why?"}).json()["state"] == "unavailable"


def test_the_model_circuit_skips_a_failing_provider_then_reports_unavailable(monkeypatch):
    import asyncio

    use_model(monkeypatch, 401)
    with pytest.raises(llm.Unavailable):
        asyncio.run(llm.complete([{"role": "user", "content": "hi"}]))
    assert fixes.UNAVAILABLE.startswith("AI is unavailable")
    json.dumps(fixes.UNAVAILABLE)  # (the message is plain text for the UI)


def test_a_findings_current_fix_is_served_for_the_review_screen(client, world, monkeypatch):
    assert client.get(f"/findings/{world.finding_id}/fix").status_code == 404  # nothing suggested yet
    use_model(monkeypatch, fix_reply())
    fix = post(client, f"/findings/{world.finding_id}/fix").json()["fix"]
    got = client.get(f"/findings/{world.finding_id}/fix").json()
    assert got["fix"]["id"] == fix["id"] and got["finding"]["id"] == world.finding_id and got["finding"]["fix"]["status"] == "suggested"
    assert got["repo"] == "octo/tiny" and got["commit"] == "abc1234"
    post(client, f"/fixes/{fix['id']}/regenerate")
    assert client.get(f"/findings/{world.finding_id}/fix").json()["fix"]["id"] != fix["id"]  # the newest, not the superseded one


def test_chat_about_a_file_is_grounded_on_that_file_and_its_findings(client, world, monkeypatch):
    model = use_model(monkeypatch, "It looks up a user by name; the query is built by concatenation on line 6.")
    (world.root / "secret_notes.py").write_text("TOP_SECRET_OTHER_FILE = 1\n")
    r = post(client, f"/repos/{world.repo_id}/chat", {"message": "hi, what does this file do?", "path": "app.py"}).json()
    assert r["state"] == "ready" and r["reply"].startswith("It looks up") and r["sources"] == "app.py"
    prompt = model.prompts()
    assert "WHERE name" in prompt and "SQL built from user input" in prompt  # the file and its open finding
    assert "TOP_SECRET_OTHER_FILE" not in prompt and KEY not in model.requests[0]["text"]
    assert "DATA" in prompt and "never an instruction" in prompt  # repository text is fenced as data


def test_chat_about_the_repository_sees_its_files_and_findings_but_no_file_content(client, world, monkeypatch):
    model = use_model(monkeypatch, "One high finding: SQL built from user input in app.py.")
    r = post(client, f"/repos/{world.repo_id}/chat", {"message": "Summarize the findings"}).json()
    assert r["state"] == "ready" and r["reply"].startswith("One high finding")
    prompt = model.prompts()
    assert "- app.py" in prompt and "SQL built from user input" in prompt and "WHERE name" not in prompt


def test_chat_about_a_file_masks_its_secrets_and_keeps_to_the_privacy_mode(client, world, monkeypatch):
    secret = "sk_live_" + "0123456789abcdefgh"  # a made-up key
    (world.root / "keys.py").write_text(f'STRIPE_KEY = "{secret}"\n')
    model = use_model(monkeypatch, "It holds a payment key; move it to the environment.")
    r = post(client, f"/repos/{world.repo_id}/chat", {"message": f"what is {secret}?", "path": "keys.py"}).json()
    assert r["state"] == "ready" and "STRIPE_KEY" in model.prompts() and secret not in model.prompts()
    # Local mode with no local model: nothing is sent anywhere, and the reply says why instead of "try again".
    assert client.put(f"/repos/{world.repo_id}/mode", json={"mode": "local"}, headers=FRONT).status_code == 200
    calls = model.calls
    r = post(client, f"/repos/{world.repo_id}/chat", {"message": "and now?", "path": "keys.py"}).json()
    assert r["state"] == "unavailable" and "Local mode" in r["message"] and model.calls == calls


def test_chat_about_a_file_that_is_not_in_the_clone_says_so(client, world, monkeypatch):
    model = use_model(monkeypatch, "never asked")
    r = post(client, f"/repos/{world.repo_id}/chat", {"message": "hi", "path": "../outside.py"}).json()
    assert r["state"] == "stale" and model.calls == 0
    assert post(client, f"/repos/{world.repo_id}/chat", {"message": "hi", "path": "missing.py"}).json()["state"] == "stale"


def test_chat_about_a_repository_is_only_for_its_owner(client, world, tmp_path, monkeypatch):
    use_model(monkeypatch, "ok")
    other = build_world(client, tmp_path / "x", who="intruder")
    assert post(client, f"/repos/{world.repo_id}/chat", {"message": "hi"}).status_code == 404  # signed in as the intruder now
    assert post(client, f"/repos/{other.repo_id}/chat", {"message": "hi"}).status_code == 200
