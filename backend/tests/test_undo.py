"""Undo (and revert) AI fixes, and syncing a fix's pull request from GitHub.

GitHub is faked by tests/ai_helpers.FakeGitHub (stateful: pull requests, branches, merges, GraphQL, the git data API);
the database, Redis and the permission checks are real."""

import json

import pytest
from ai_helpers import FIXED, SOURCE, TOKEN, approve_fix, build_world, explain_reply, fix_reply, post, use_github, use_model
from conftest import FRONT, sign_in, sql

BRANCH_PREFIX = "codevision/fix-"


@pytest.fixture
def world(client, tmp_path):
    return build_world(client, tmp_path)


@pytest.fixture
def suggested(client, world, monkeypatch):
    use_model(monkeypatch, explain_reply(), fix_reply())
    post(client, f"/findings/{world.finding_id}/explain")
    return post(client, f"/findings/{world.finding_id}/fix").json()["fix"]


@pytest.fixture
def opened(client, world, suggested, monkeypatch):
    """A fix whose pull request (#7) is open on a codevision/fix-… branch."""
    gh = use_github(monkeypatch)
    out = approve_fix(client, suggested['id']).json()
    assert out["result"] == "pr_opened"
    return gh, suggested["id"], out["branch"]


def merged_on_github(client, world, gh, text, number=7, **kw):
    """A person merges the pull request on GitHub, then presses Refresh from GitHub: the record knows it is merged."""
    gh.merge(number, text, **kw)
    post(client, f"/repos/{world.repo_id}/fixes/refresh", {"force": True})


def undo(client, fix_id, confirm=True):
    return post(client, f"/fixes/{fix_id}/undo", {"confirm": confirm})


def row(client, fix_id) -> dict:
    return json.loads(
        client.portal.call(
            sql,
            "select row_to_json(f)::text from (select status, merged, merge_sha, closed_at is not null as closed, revert_pr_number, revert_pr_url, revert_state, branch_exists, "
            "reverted_at is not null as reverted, pr_number, base_sha from fix_suggestions where id = :i) f",
            {"i": fix_id},
        )
    )


def audit(client, user_id: str, like: str = "fix.undo%") -> list[str]:
    rows = client.portal.call(sql, "select string_agg(action, ',' order by id) from audit_log where user_id = :u and action like :l", {"u": user_id, "l": like})
    return (rows or "").split(",")


def audit_detail(client, user_id: str, action: str) -> dict:
    return json.loads(client.portal.call(sql, "select detail::text from audit_log where user_id = :u and action = :a order by id desc limit 1", {"u": user_id, "a": action}))


# ── Each state of a fix ───────────────────────────────────────────────────────


def test_an_unapproved_suggestion_is_discarded_without_touching_github(client, world, suggested, monkeypatch):
    gh = use_github(monkeypatch)
    out = undo(client, suggested["id"]).json()
    assert out["result"] == "discarded" and out["fix"]["status"] == "discarded"
    assert gh.log == []  # GitHub was not called at all
    assert row(client, suggested["id"])["status"] == "discarded"


def test_an_approved_fix_with_no_pull_request_is_discarded_too(client, world, suggested, monkeypatch):
    gh = use_github(monkeypatch)
    client.portal.call(sql, "update fix_suggestions set status = 'approved' where id = :i", {"i": suggested["id"]})
    assert undo(client, suggested["id"]).json()["result"] == "discarded" and gh.log == []


def test_a_patch_only_fix_has_nothing_to_undo(client, world, suggested, monkeypatch):
    gh = use_github(monkeypatch, push=False)  # no write access: Approve offers the patch
    assert approve_fix(client, suggested['id']).json()["result"] == "patch"
    writes_before = len(gh.writes)
    out = undo(client, suggested["id"]).json()
    assert out["result"] == "nothing_to_undo" and "patch only" in out["message"] and out["fix"]["patchOnly"] is True
    assert row(client, suggested["id"])["status"] == "suggested" and len(gh.writes) == writes_before


def test_an_open_pull_request_is_closed_and_its_branch_deleted(client, world, opened):
    gh, fix_id, branch = opened
    out = undo(client, fix_id).json()
    assert out["result"] == "closed" and out["prUrl"].endswith("/pull/7") and out["branchDeleted"] is True
    assert branch in out["message"] and "default branch (main) was not touched" in out["message"]
    assert gh.prs[0]["state"] == "closed" and branch not in gh.refs
    assert ("PATCH", "/repos/octo/tiny/pulls/7") in gh.log and ("DELETE", f"/repos/octo/tiny/git/refs/heads/{branch}") in gh.log
    # The default branch was never written, and nothing else was deleted.
    assert gh.refs["main"] == "sha-main-1" and "main" not in gh.branch_writes() and set(gh.branch_writes()) == {branch}
    s = row(client, fix_id)
    assert s["status"] == "closed" and s["closed"] and s["branch_exists"] is False


def test_undo_refuses_to_delete_any_branch_that_is_not_a_codevision_fix_branch(client, world, opened):
    gh, fix_id, _ = opened
    for other in ("main", "feature/login", "codevision/revert-abcd1234", "other/codevision/fix-1"):
        client.portal.call(sql, "update fix_suggestions set branch = :b where id = :i", {"b": other, "i": fix_id})
        before = len(gh.writes)
        r = undo(client, fix_id)
        assert r.status_code == 409 and "not a CodeVision fix branch" in r.json()["detail"]["message"], other
        assert len(gh.writes) == before and gh.prs[0]["state"] == "open"  # the pull request was left alone too
    assert row(client, fix_id)["status"] == "pr_opened"
    assert "fix.undo.refused" in audit(client, world.user_id)


def test_a_merged_fix_gets_a_revert_pull_request_through_githubs_own_revert(client, world, opened):
    gh, fix_id, _ = opened
    merged_on_github(client, world, gh, FIXED)
    out = undo(client, fix_id).json()
    assert out["result"] == "revert_opened" and out["revertPrUrl"].endswith("/pull/8")
    assert "against main" in out["message"] and "Nothing was pushed to main" in out["message"]
    assert ("POST", "/graphql") in gh.log
    revert = gh.prs[1]
    assert "reverts a CodeVision.ai fix" in revert["body"] and "must be reviewed" in revert["body"] and revert["title"].startswith("Revert:")
    # The default branch only moved through the (simulated) merge by a person.
    assert gh.refs["main"] == "sha-main-2" and "main" not in gh.branch_writes() and gh.files["app.py"] == FIXED
    s = row(client, fix_id)
    assert s["status"] == "merged" and s["merged"] is True and s["revert_pr_number"] == 8 and s["revert_state"] == "open" and not s["reverted"]  # not "reverted" until GitHub says the revert was merged


def test_without_githubs_revert_the_reverse_change_is_built_when_the_file_still_equals_the_fixed_text(client, world, opened):
    gh, fix_id, _ = opened
    gh.graphql_reply = (200, {"errors": [{"message": "Resource not accessible"}]})
    merged_on_github(client, world, gh, FIXED)
    out = undo(client, fix_id).json()
    assert out["result"] == "revert_opened"
    revert = gh.prs[1]
    assert revert["head"].startswith("codevision/revert-") and revert["base"] == "main"
    assert list(gh.blobs.values()) == [SOURCE]  # the reverse change is the original text
    assert gh.commits and next(iter(gh.commits.values()))["parents"] == ["sha-main-2"]
    assert gh.refs["main"] == "sha-main-2" and "main" not in gh.branch_writes() and revert["head"] in gh.refs
    assert "reverts a CodeVision.ai fix" in revert["body"]


def test_a_changed_file_is_never_reverted_by_guesswork(client, world, opened):
    gh, fix_id, _ = opened
    gh.graphql_reply = (200, {"errors": [{"message": "Pull request could not be reverted: merge conflict"}]})
    merged_on_github(client, world, gh, FIXED + "# someone edited this later" + chr(10))  # not the fixed text any more
    writes = len(gh.writes)
    out = undo(client, fix_id).json()
    assert out["result"] == "cannot_revert" and "changed on main since the fix was merged" in out["message"]
    assert "-    query = \"SELECT * FROM users WHERE name = ?\"" in out["reverseDiff"] and "+    query = \"SELECT * FROM users WHERE name = '\"" in out["reverseDiff"]
    assert len(gh.prs) == 1 and gh.blobs == {} and len(gh.writes) == writes  # nothing was created on GitHub
    assert row(client, fix_id)["revert_pr_number"] is None


def test_an_unlistable_file_tree_means_no_automatic_revert(client, world, opened):
    gh, fix_id, _ = opened
    gh.graphql_reply = (200, {"errors": [{"message": "unavailable"}]})
    gh.tree_truncated = True
    merged_on_github(client, world, gh, FIXED)
    assert undo(client, fix_id).json()["result"] == "cannot_revert" and len(gh.prs) == 1


# ── Idempotency and the records that stay ─────────────────────────────────────


def test_undoing_twice_closes_once(client, world, opened):
    gh, fix_id, _ = opened
    assert undo(client, fix_id).json()["result"] == "closed"
    patches = sum(1 for m, p in gh.log if m == "PATCH")
    again = undo(client, fix_id).json()
    assert again["result"] == "already_closed" and sum(1 for m, p in gh.log if m == "PATCH") == patches


def test_undoing_a_merged_fix_twice_opens_one_revert_pull_request(client, world, opened):
    gh, fix_id, _ = opened
    merged_on_github(client, world, gh, FIXED)
    first = undo(client, fix_id).json()
    second = undo(client, fix_id).json()
    assert first["result"] == "revert_opened" and second["result"] == "revert_open" and second["revertPrUrl"] == first["revertPrUrl"] and len(gh.prs) == 2


def test_a_discarded_suggestion_stays_discarded(client, world, suggested, monkeypatch):
    use_github(monkeypatch)
    undo(client, suggested["id"])
    assert undo(client, suggested["id"]).json()["result"] == "already_discarded"


def test_without_confirmation_nothing_happens(client, world, opened):
    gh, fix_id, _ = opened
    assert undo(client, fix_id, confirm=False).status_code == 400
    assert gh.prs[0]["state"] == "open" and row(client, fix_id)["status"] == "pr_opened"


def test_a_pull_request_closed_on_github_meanwhile_is_recorded_and_its_branch_cleaned_up(client, world, opened):
    gh, fix_id, branch = opened
    gh.close_on_github(7)
    out = undo(client, fix_id).json()
    assert out["result"] == "already_closed" and branch not in gh.refs
    assert ("PATCH", "/repos/octo/tiny/pulls/7") not in gh.log  # nothing to close
    assert row(client, fix_id)["status"] == "closed"


def test_a_branch_that_is_already_gone_is_not_an_error(client, world, opened):
    gh, fix_id, branch = opened
    gh.refs.pop(branch)
    out = undo(client, fix_id).json()
    assert out["result"] == "closed" and out["branchDeleted"] is False and "already deleted" in out["message"]


def test_a_pull_request_merged_while_the_dialog_was_open_is_not_closed_or_reverted_unasked(client, world, opened):
    gh, fix_id, _ = opened
    gh.merge(7, FIXED)
    out = undo(client, fix_id).json()
    assert out["result"] == "state_changed" and "was merged on GitHub in the meantime" in out["message"]
    assert row(client, fix_id)["status"] == "merged" and len(gh.prs) == 1 and ("POST", "/graphql") not in gh.log


def test_a_merged_revert_makes_the_fix_reverted_and_only_then(client, world, opened):
    gh, fix_id, _ = opened
    merged_on_github(client, world, gh, FIXED)
    undo(client, fix_id)
    assert row(client, fix_id)["status"] == "merged"
    gh.prs[1].update(state="closed", merged=True, merged_at="2026-10-02T13:00:00Z")
    assert undo(client, fix_id).json()["result"] == "already_reverted"
    s = row(client, fix_id)
    assert s["status"] == "reverted" and s["reverted"] and s["revert_state"] == "merged"


# ── GitHub says no ────────────────────────────────────────────────────────────


def test_no_write_access_keeps_the_record_and_changes_nothing(client, world, opened):
    gh, fix_id, _ = opened
    gh.fail[("PATCH", "/pulls/7")] = (403, {"message": "Resource not accessible by personal access token"}, {})
    out = undo(client, fix_id).json()
    assert out["result"] == "no_write" and "can't write" in out["message"] and "pull/7" in out["message"]
    assert row(client, fix_id)["status"] == "pr_opened" and "fix.undo.no_write" in audit(client, world.user_id)


def test_a_missing_scope_asks_to_reconnect_and_keeps_the_fix(client, world, suggested, monkeypatch):
    use_github(monkeypatch)
    gh = use_github(monkeypatch)
    client.portal.call(sql, "update fix_suggestions set status = 'pr_opened', pr_number = 7, branch = 'codevision/fix-abcd1234' where id = :i", {"i": suggested["id"]})
    client.portal.call(sql, "update users set github_scopes = 'read:user,user:email' where id = :u", {"u": world.user_id})
    out = undo(client, suggested["id"]).json()
    assert out["result"] == "reauthorize" and "Reconnect GitHub" in out["message"] and gh.log == []
    assert row(client, suggested["id"])["status"] == "pr_opened"


def test_a_rejected_token_asks_to_reconnect_and_keeps_the_fix(client, world, opened):
    gh, fix_id, _ = opened
    gh.fail[("GET", "/pulls/7")] = (401, {"message": "Bad credentials"}, {})
    out = undo(client, fix_id).json()
    assert out["result"] == "reauthorize" and "Reconnect GitHub" in out["message"] and "Your fix is kept" in out["message"]
    assert row(client, fix_id)["status"] == "pr_opened" and TOKEN not in json.dumps(out)


def test_a_rate_limit_is_explained_and_changes_nothing(client, world, opened):
    gh, fix_id, _ = opened
    gh.fail[("GET", "/pulls/7")] = (403, {"message": "API rate limit exceeded"}, {"x-ratelimit-remaining": "0", "retry-after": "120"})
    r = undo(client, fix_id)
    assert r.status_code == 429 and r.json()["detail"]["kind"] == "github-rate" and "about 2 minutes" in r.json()["detail"]["message"]
    assert row(client, fix_id)["status"] == "pr_opened"


def test_an_archived_repository_is_explained(client, world, opened):
    gh, fix_id, _ = opened
    gh.fail[("PATCH", "/pulls/7")] = (403, {"message": "Repository was archived so is read-only."}, {})
    r = undo(client, fix_id)
    assert r.status_code == 409 and r.json()["detail"]["kind"] == "archived" and "archived" in r.json()["detail"]["message"]
    assert row(client, fix_id)["status"] == "pr_opened"


def test_a_network_failure_is_explained_and_changes_nothing(client, world, opened):
    gh, fix_id, _ = opened
    gh.network_down = True
    r = undo(client, fix_id)
    assert r.status_code == 502 and r.json()["detail"]["kind"] == "network"
    assert row(client, fix_id)["status"] == "pr_opened"


def test_a_failed_branch_delete_still_records_the_closed_pull_request(client, world, opened):
    gh, fix_id, branch = opened
    gh.fail[("DELETE", f"/git/refs/heads/{branch}")] = (403, {"message": "Resource not accessible"}, {})
    out = undo(client, fix_id).json()
    assert out["result"] == "closed" and out["branchDeleted"] is False and "could not be deleted" in out["message"]
    s = row(client, fix_id)
    assert s["status"] == "closed" and s["branch_exists"] is True


# ── Who and what is recorded ──────────────────────────────────────────────────


def test_undo_is_audited_with_user_repo_fix_finding_and_request_id(client, world, opened):
    gh, fix_id, branch = opened
    r = undo(client, fix_id)
    assert r.headers["x-request-id"]
    assert audit(client, world.user_id) == ["fix.undo", "fix.undo.closed"]
    d = audit_detail(client, world.user_id, "fix.undo.closed")
    assert d["repo"] == "octo/tiny" and d["finding"] == world.finding_id and d["branch"] == branch and d["pr"] == 7
    ids = client.portal.call(sql, "select request_id from audit_log where user_id = :u and action like 'fix.undo%'", {"u": world.user_id})
    assert ids == r.headers["x-request-id"]
    assert client.portal.call(sql, "select count(*) from audit_log where action = 'fix.undo' and target_id = :i and user_id = :u", {"i": fix_id, "u": world.user_id}) == 1


def test_another_user_cannot_undo_my_fix(client, world, opened):
    gh, fix_id, _ = opened
    sign_in(client, "intruder", provider="github", gh_token=TOKEN, scopes="repo")
    assert undo(client, fix_id).status_code == 404
    assert gh.prs[0]["state"] == "open" and row(client, fix_id)["status"] == "pr_opened"
    assert client.get(f"/repos/{world.repo_id}/fixes").status_code == 404
    assert post(client, f"/repos/{world.repo_id}/fixes/refresh", {}).status_code == 404
    assert post(client, f"/repos/{world.repo_id}/fixes/undo-open", {"confirm": True}).status_code == 404


# ── Sync from GitHub ──────────────────────────────────────────────────────────


def refresh(client, world, force=True):
    return post(client, f"/repos/{world.repo_id}/fixes/refresh", {"force": force}).json()


def listed(client, world) -> dict:
    return {f["id"]: f for f in client.get(f"/repos/{world.repo_id}/fixes").json()["fixes"]}


def test_sync_records_a_merged_pull_request_with_its_merge_commit(client, world, opened):
    gh, fix_id, _ = opened
    gh.merge(7, FIXED, sha="deadbeefcafe1234")
    out = refresh(client, world)
    fix = {f["id"]: f for f in out["fixes"]}[fix_id]
    assert out["refreshed"] == 1 and out["notice"] is None
    assert fix["status"] == "merged" and fix["merged"] is True and fix["mergeSha"] == "deadbee"
    s = row(client, fix_id)
    assert s["status"] == "merged" and s["merge_sha"] == "deadbeefcafe1234" and s["closed"] is True and s["branch_exists"] is True and s["base_sha"] == "sha-main-1"


def test_sync_records_a_pull_request_closed_without_merging(client, world, opened):
    gh, fix_id, branch = opened
    gh.close_on_github(7)
    gh.refs.pop(branch)  # and its branch was deleted
    refresh(client, world)
    s = row(client, fix_id)
    assert s["status"] == "closed" and s["merged"] is False and s["closed"] and s["branch_exists"] is False


def test_sync_leaves_an_open_pull_request_open(client, world, opened):
    gh, fix_id, _ = opened
    out = refresh(client, world)
    assert {f["id"]: f for f in out["fixes"]}[fix_id]["status"] == "pr_opened" and out["refreshed"] == 1


def test_sync_reads_a_revert_pull_request_too(client, world, opened):
    gh, fix_id, _ = opened
    merged_on_github(client, world, gh, FIXED)
    undo(client, fix_id)
    refresh(client, world)
    assert row(client, fix_id)["status"] == "merged" and row(client, fix_id)["revert_state"] == "open"
    gh.prs[1].update(merged=True, state="closed", merged_at="2026-10-02T13:30:00Z")
    refresh(client, world)
    s = row(client, fix_id)
    assert s["status"] == "reverted" and s["reverted"] and s["revert_state"] == "merged"


def test_a_revert_pull_request_closed_unmerged_leaves_the_fix_merged_and_allows_another_revert(client, world, opened):
    gh, fix_id, _ = opened
    merged_on_github(client, world, gh, FIXED)
    undo(client, fix_id)
    gh.prs[1].update(state="closed", closed_at="2026-10-02T13:00:00Z")  # closed, not merged
    refresh(client, world)
    s = row(client, fix_id)
    assert s["status"] == "merged" and s["revert_state"] == "closed" and not s["reverted"]  # never "Reverted" for a closed revert
    assert undo(client, fix_id).json()["result"] == "revert_opened" and len(gh.prs) == 3

def test_sync_is_gentle_it_skips_final_fixes_and_recent_reads(client, world, opened):
    gh, fix_id, _ = opened
    first = refresh(client, world, force=False)
    reads = len(gh.log)
    again = refresh(client, world, force=False)  # read a moment ago
    assert first["refreshed"] == 1 and again["refreshed"] == 0 and again["skipped"] == 1 and len(gh.log) == reads
    assert refresh(client, world, force=True)["refreshed"] == 1  # the button forces it
    undo(client, fix_id)  # now closed: final
    reads = len(gh.log)
    done = refresh(client, world, force=True)
    assert done["refreshed"] == 0 and len(gh.log) == reads


def test_sync_failures_are_reported_and_keep_the_stored_state(client, world, opened):
    gh, fix_id, _ = opened
    gh.fail[("GET", "/pulls/7")] = (401, {"message": "Bad credentials"}, {})
    out = refresh(client, world)
    assert out["notice"]["kind"] == "reauthorize" and {f["id"]: f for f in out["fixes"]}[fix_id]["status"] == "pr_opened"
    gh.fail[("GET", "/pulls/7")] = (403, {"message": "rate limit"}, {"x-ratelimit-remaining": "0", "retry-after": "60"})
    assert refresh(client, world)["notice"]["kind"] == "rate"
    gh.fail.clear()
    gh.network_down = True
    assert refresh(client, world)["notice"]["kind"] == "network"
    assert row(client, fix_id)["status"] == "pr_opened"


def test_the_fix_list_has_what_the_panel_shows_and_the_plan_in_words(client, world, opened):
    gh, fix_id, branch = opened
    fix = listed(client, world)[fix_id]
    assert fix["status"] == "pr_opened" and fix["prNumber"] == 7 and fix["findingTitle"] == "SQL built from user input" and fix["filePath"] == "app.py"
    assert fix["undo"] == {"action": "close_pr", "plan": f"Close PR #7 and delete branch {branch}. Your default branch (main) is not touched."}
    gh.merge(7, FIXED)
    refresh(client, world)
    assert listed(client, world)[fix_id]["undo"]["action"] == "revert" and "Nothing is pushed to main" in listed(client, world)[fix_id]["undo"]["plan"]


def test_old_pull_requests_get_their_number_from_the_address(client):
    # The migration's backfill: pr_number from pr_url.
    got = client.portal.call(sql, r"select substring('https://github.com/octo/tiny/pull/42' from '/pull/([0-9]+)')::int")
    assert got == 42


# ── Undo all open fixes ───────────────────────────────────────────────────────


def second_fix(client, world, status, pr_number=None, branch=None, title="Another finding", gh=None):
    fid = client.portal.call(
        sql,
        "insert into findings (id, scan_job_id, engine, category, severity, evidence_tier, title, message, file_path, start_line, end_line, start_col, end_col, code_snippet, status, fingerprint) "
        "values (gen_random_uuid(), :j, 'review', 'bug', 'low', 'ai_suggestion', :t, 'm', 'app.py', 9, 9, 1, 5, 'x', 'open', gen_random_uuid()::text) returning id",
        {"j": world.job_id, "t": title},
    )
    return client.portal.call(
        sql,
        "insert into fix_suggestions (id, finding_id, file_path, diff, status, summary, branch, pr_number, pr_url) values (gen_random_uuid(), :f, 'app.py', '', :s, 'x', :b, :n, :u) returning id",
        {"f": fid, "s": status, "b": branch, "n": pr_number, "u": f"https://github.com/octo/tiny/pull/{pr_number}" if pr_number else None},
    )


def test_undo_all_runs_the_rules_for_open_fixes_and_says_why_it_skipped_the_merged_ones(client, world, opened):
    gh, fix_id, branch = opened
    pending = second_fix(client, world, "suggested", title="Pending suggestion")
    gh.refs["codevision/fix-feedbeef"] = "sha-main-1"
    gh.prs.append({"number": 8, "html_url": "https://github.com/octo/tiny/pull/8", "state": "open", "merged": False, "node_id": "PR_8", "head": "codevision/fix-feedbeef", "base": "main", "base_sha": "sha-main-1"})
    second_open = second_fix(client, world, "pr_opened", 8, "codevision/fix-feedbeef", title="Second open PR")
    gh.prs.append({"number": 9, "html_url": "https://github.com/octo/tiny/pull/9", "state": "closed", "merged": True, "merged_at": "2026-10-02T11:00:00Z", "node_id": "PR_9", "head": "codevision/fix-merged00", "base": "main", "base_sha": "sha-main-1"})
    merged = second_fix(client, world, "merged", 9, "codevision/fix-merged00", title="Already merged")
    out = post(client, f"/repos/{world.repo_id}/fixes/undo-open", {"confirm": True}).json()
    assert {d["fixId"] for d in out["done"]} == {fix_id, str(pending), str(second_open)}
    assert [s["fixId"] for s in out["skipped"]] == [str(merged)] and "was merged" in out["skipped"][0]["reason"] and "revert pull request" in out["skipped"][0]["reason"]
    assert gh.prs[0]["state"] == "closed" and gh.prs[1]["state"] == "closed" and gh.prs[2]["merged"] is True
    states = {f["id"]: f["status"] for f in out["fixes"]}
    assert states[fix_id] == "closed" and states[str(second_open)] == "closed" and states[str(pending)] == "discarded" and states[str(merged)] == "merged"
    assert gh.refs["main"] == "sha-main-1" and "main" not in gh.branch_writes()
    assert "fix.undo_open" in audit(client, world.user_id, "fix.undo_open") and audit(client, world.user_id).count("fix.undo") == 3


def test_undo_all_stops_when_github_access_is_gone_and_says_what_it_did_not_reach(client, world, opened):
    gh, fix_id, _ = opened
    gh.fail[("GET", "/pulls/7")] = (401, {"message": "Bad credentials"}, {})
    pending = second_fix(client, world, "suggested")
    out = post(client, f"/repos/{world.repo_id}/fixes/undo-open", {"confirm": True}).json()
    assert out["notice"]["kind"] == "reauthorize"
    assert row(client, fix_id)["status"] == "pr_opened"  # the fix with the open pull request is kept
    assert "Reconnect GitHub" in " ".join(s["reason"] for s in out["skipped"])
    assert fix_id in {s["fixId"] for s in out["skipped"]} | {d["fixId"] for d in out["done"]} or str(pending) in {d["fixId"] for d in out["done"]}


def test_undo_all_needs_confirmation(client, world, opened):
    gh, fix_id, _ = opened
    assert post(client, f"/repos/{world.repo_id}/fixes/undo-open", {}).status_code == 400
    assert gh.prs[0]["state"] == "open"


# ── A confirmed revert brings the vulnerable code back ────────────────────────


def resolve_finding(client, world):
    client.portal.call(
        sql,
        "update findings set status = 'resolved', resolved_at = now(), recheck = cast(:r as jsonb) where id = :i",
        {"r": json.dumps({"result": "resolved", "at": "2026-10-02T04:10:00+00:00", "branch": "main", "commit": "sha-mai", "checked": ["code review"]}), "i": world.finding_id},
    )


def finding_state(client, world) -> dict:
    return json.loads(client.portal.call(sql, "select row_to_json(f)::text from (select status, resolved_at is not null as resolved, reopened_at is not null as reopened, recheck from findings where id = :i) f", {"i": world.finding_id}))


def revert_merged(client, world, gh, fix_id):
    merged_on_github(client, world, gh, FIXED)
    resolve_finding(client, world)  # the re-check found the code gone
    assert undo(client, fix_id).json()["result"] == "revert_opened"
    assert finding_state(client, world)["status"] == "resolved"  # an open revert pull request changes nothing yet
    gh.prs[1].update(merged=True, state="closed", merged_at="2026-10-02T13:30:00Z")


def test_a_merged_revert_reopens_the_resolved_finding_with_the_reason(client, world, opened):
    gh, fix_id, _ = opened
    revert_merged(client, world, gh, fix_id)
    out = refresh(client, world)
    assert {f["id"]: f for f in out["fixes"]}[fix_id]["status"] == "reverted"
    s = finding_state(client, world)
    assert s["status"] == "open" and s["reopened"] and not s["resolved"]
    assert s["recheck"]["result"] == "reopened" and s["recheck"]["reason"] == "the fix was reverted" and "#8" in s["recheck"]["note"]
    data = client.get(f"/repos/{world.repo_id}/findings").json()
    f = data["findings"][0]
    assert f["status"] == "open" and f["reopenedAt"] and f["recheck"]["reason"] == "the fix was reverted"
    assert data["reopened"] == 1 and data["resolved"]["count"] == 0  # open again: neither Resolved nor hidden
    assert data["job"]["counts"]["high"] == 1  # and counted in the active totals again
    entry = audit_detail(client, world.user_id, "finding.reopened")
    assert entry["reason"] == "the fix was reverted" and entry["revert_pr"] == 8 and entry["repo"] == "octo/tiny"


def test_the_reopened_finding_reaches_the_latest_scan_when_it_belongs_to_an_older_one(client, world, opened):
    gh, fix_id, _ = opened
    revert_merged(client, world, gh, fix_id)
    newer = client.portal.call(
        sql, "insert into scan_jobs (id, repository_id, user_id, branch, commit_sha, status, engines, stages, finished_at) values (gen_random_uuid(), :r, :u, 'main', 'fff9999', 'done', '{review}', cast(:s as jsonb), now() + interval '1 minute') returning id",
        {"r": world.repo_id, "u": world.user_id, "s": json.dumps({"review": {"status": "done"}})},
    )
    refresh(client, world)
    rows = client.portal.call(sql, "select count(*) from findings where scan_job_id = :j and status = 'open' and reopened_at is not null", {"j": newer})
    assert rows == 1
    data = client.get(f"/repos/{world.repo_id}/findings").json()
    assert [x["status"] for x in data["findings"]] == ["open"] and data["findings"][0]["reopenedAt"] and data["reopened"] == 1
    explained = client.portal.call(sql, "select count(*) from ai_explanations e join findings f on f.id = e.finding_id where f.scan_job_id = :j", {"j": newer})
    assert explained == 1
    refresh(client, world)  # reading again changes nothing and carries nothing twice
    assert client.portal.call(sql, "select count(*) from findings where scan_job_id = :j", {"j": newer}) == 1


def test_undo_that_finds_the_revert_merged_reopens_it_too(client, world, opened):
    gh, fix_id, _ = opened
    revert_merged(client, world, gh, fix_id)
    assert undo(client, fix_id).json()["result"] == "already_reverted"
    assert finding_state(client, world)["status"] == "open" and finding_state(client, world)["reopened"]


def test_a_finding_that_was_never_resolved_is_not_marked_reopened_by_a_revert(client, world, opened):
    gh, fix_id, _ = opened
    merged_on_github(client, world, gh, FIXED)
    undo(client, fix_id)
    gh.prs[1].update(merged=True, state="closed", merged_at="2026-10-02T13:30:00Z")
    refresh(client, world)
    s = finding_state(client, world)
    assert row(client, fix_id)["status"] == "reverted" and s["status"] == "open" and not s["reopened"] and s["recheck"] is None
    assert "finding.reopened" not in audit(client, world.user_id, "finding.%")


def resolved_at(client, world, when: str) -> None:
    client.portal.call(sql, "update findings set status = 'resolved', reopened_at = null, resolved_at = cast(cast(:t as text) as timestamptz) where id = :i", {"t": when, "i": world.finding_id})


def test_a_revert_recorded_before_reopening_existed_reopens_its_finding_on_the_next_refresh(client, world, opened):
    gh, fix_id, _ = opened
    revert_merged(client, world, gh, fix_id)
    refresh(client, world)
    resolved_at(client, world, "2026-10-02T12:00:00Z")  # the state such a fix was left in: reverted, its finding still Resolved
    out = refresh(client, world)  # nothing left to read on GitHub, so this is the stored record alone
    assert out["refreshed"] == 0 and {f["id"]: f for f in out["fixes"]}[fix_id]["status"] == "reverted"
    s = finding_state(client, world)
    assert s["status"] == "open" and s["reopened"] and s["recheck"]["reason"] == "the fix was reverted"


def test_a_finding_resolved_again_after_the_revert_stays_resolved(client, world, opened):
    gh, fix_id, _ = opened
    revert_merged(client, world, gh, fix_id)
    refresh(client, world)
    resolved_at(client, world, "2026-10-02T14:00:00Z")  # a re-check after the revert found the code gone again
    refresh(client, world)
    assert finding_state(client, world)["status"] == "resolved"


def test_a_closed_unmerged_revert_leaves_a_resolved_finding_resolved(client, world, opened):
    gh, fix_id, _ = opened
    merged_on_github(client, world, gh, FIXED)
    resolve_finding(client, world)
    undo(client, fix_id)
    gh.prs[1].update(state="closed", closed_at="2026-10-02T13:00:00Z")  # closed, not merged
    refresh(client, world)
    assert finding_state(client, world)["status"] == "resolved" and row(client, fix_id)["status"] == "merged"
