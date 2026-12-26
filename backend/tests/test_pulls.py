"""The pull requests panel and findings as review comments. GitHub is faked (tests/ai_helpers.FakeGitHub, GraphQL included):
the list, each pull request's files, CodeVision's own pull requests marked with Undo, read-only towards everyone else's, one
review with event COMMENT, and honest messages for a missing token, a revoked one, a rate limit and a missing repository."""

import pytest
from ai_helpers import TOKEN, use_github
from conftest import FRONT, sql
from test_undo import opened, suggested, world  # noqa: F401 (fixtures)

SECRET = "AKIAABCDEFGHIJKLMNOP"
PATCH = "@@ -6,2 +6,3 @@ def find_user(db, name):\n-    query = \"old\"\n+    query = \"SELECT * FROM users WHERE name = '\" + name + \"'\"\n+    token = \"" + SECRET + "\"\n     return db.execute(query).fetchall()"


def other_pr(number=21, **kw) -> dict:
    return {"number": number, "html_url": f"https://github.com/octo/tiny/pull/{number}", "state": "open", "merged": False, "title": "Add search", "head": "feature/search", "base": "main", "author": "mona", **kw}


def pulls(client, world):
    return client.get(f"/repos/{world.repo_id}/pulls")


def test_the_list_marks_codevisions_own_pull_request_and_shows_checks_reviews_and_mergeability(client, world, opened):
    gh, fix_id, branch = opened
    gh.others.append(other_pr(title=f"Rotate key {SECRET}", review="CHANGES_REQUESTED", mergeable="CONFLICTING", checks=[
        {"__typename": "CheckRun", "name": "lint", "status": "COMPLETED", "conclusion": "FAILURE"},
        {"__typename": "CheckRun", "name": "build", "status": "IN_PROGRESS", "conclusion": None},
        {"__typename": "StatusContext", "context": "ci/legacy", "state": "SUCCESS"},
    ]))
    gh.others.append(other_pr(22, state="closed", merged=True, merged_at="2026-10-01T09:00:00Z", title="Old change"))
    writes = len(gh.writes)
    r = pulls(client, world)
    assert r.status_code == 200, r.text
    data = r.json()
    mine = next(p for p in data["open"] if p["number"] == 7)
    assert mine["codevision"] == {"kind": "fix", "fixId": fix_id} and mine["head"] == branch
    theirs = next(p for p in data["open"] if p["number"] == 21)
    assert theirs["codevision"] is None and theirs["author"] == "mona" and theirs["head"] == "feature/search" and theirs["base"] == "main"
    assert SECRET not in r.text and "Rotate key" in theirs["title"]
    assert theirs["checks"] == [{"name": "lint", "state": "failure"}, {"name": "build", "state": "pending"}, {"name": "ci/legacy", "state": "success"}]
    assert theirs["review"] == "CHANGES_REQUESTED" and theirs["mergeable"] == "CONFLICTING" and theirs["updatedAt"]
    assert [p["number"] for p in data["closed"]] == [22] and data["closed"][0]["state"] == "merged"
    assert len(gh.writes) == writes  # read-only: listing writes nothing
    assert TOKEN not in r.text


def test_a_pull_requests_files_are_masked_and_say_when_github_sent_no_diff(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    gh.others.append(other_pr())
    gh.pr_files[21] = [
        {"filename": "app.py", "status": "modified", "additions": 2, "deletions": 1, "patch": PATCH},
        {"filename": "logo.png", "status": "added", "additions": 0, "deletions": 0},
    ]
    out = client.get(f"/repos/{world.repo_id}/pulls/21/files").json()
    assert out["files"][0]["path"] == "app.py" and SECRET not in out["files"][0]["patch"] and "SELECT" in out["files"][0]["patch"]
    assert out["files"][1]["patch"] is None and out["truncated"] is False
    missing = client.get(f"/repos/{world.repo_id}/pulls/99/files")
    assert missing.status_code == 404 and missing.json()["detail"]["kind"] == "not-found"


def test_a_large_diff_is_cut_and_says_so(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    gh.others.append(other_pr())
    gh.pr_files[21] = [{"filename": "big.py", "status": "modified", "additions": 50000, "deletions": 0, "patch": "@@ -1 +1,50000 @@\n" + "+x = 1\n" * 50000}]
    f = client.get(f"/repos/{world.repo_id}/pulls/21/files").json()["files"][0]
    assert f["clipped"] is True and len(f["patch"]) == 20_000


@pytest.mark.parametrize("trouble,status,kind", [("revoked", 502, "github-auth"), ("rate", 429, "github-rate"), ("gone", 404, "not-found"), ("scope", 403, "scope")])
def test_github_trouble_is_said_honestly(client, world, monkeypatch, trouble, status, kind):
    gh = use_github(monkeypatch)
    if trouble == "revoked":
        gh.fail[("POST", "/graphql")] = (401, {"message": "Bad credentials"}, {})
    if trouble == "rate":
        gh.fail[("POST", "/graphql")] = (403, {"message": "API rate limit exceeded"}, {"x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999"})
    if trouble == "gone":
        gh.fail[("POST", "/graphql")] = (200, {"data": {"repository": None}, "errors": [{"type": "NOT_FOUND", "message": "Could not resolve to a Repository"}]}, {})
    if trouble == "scope":
        gh.fail[("POST", "/graphql")] = (403, {"message": "Resource not accessible"}, {"x-accepted-oauth-scopes": "repo", "x-oauth-scopes": "read:user"})
    r = pulls(client, world)
    assert r.status_code == status and r.json()["detail"]["kind"] == kind, r.text
    if trouble == "rate":
        assert r.json()["detail"]["resetAt"]
        calls = len(gh.log)
        assert pulls(client, world).status_code == 429 and len(gh.log) == calls  # no request is spent on a known limit


def test_without_github_connected_it_says_so(client, world, monkeypatch):
    use_github(monkeypatch)
    client.portal.call(sql, "update users set github_token_encrypted = null where id = :u", {"u": world.user_id})
    r = pulls(client, world)
    assert r.status_code == 403 and r.json()["detail"]["kind"] == "github-auth" and "Connect GitHub" in r.json()["detail"]["message"]


def test_undo_is_only_for_codevisions_own_pull_requests(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    gh.others.append(other_pr())
    gh.refs["codevision/fix-manual-1"] = "sha-x"
    gh.others.append(other_pr(23, head="codevision/fix-manual-1", title="Fix by hand"))
    refused = client.post(f"/repos/{world.repo_id}/pulls/21/undo", json={"confirm": True}, headers=FRONT)
    assert refused.status_code == 409 and gh.writes == []
    assert client.post(f"/repos/{world.repo_id}/pulls/23/undo", json={"confirm": False}, headers=FRONT).json()["result"] == "confirm"
    out = client.post(f"/repos/{world.repo_id}/pulls/23/undo", json={"confirm": True}, headers=FRONT).json()
    assert out["result"] == "closed" and "codevision/fix-manual-1" not in gh.refs
    assert next(p for p in gh.others if p["number"] == 23)["state"] == "closed"
    assert not [w for w in gh.writes if w[1].endswith("/pulls/21") or "feature" in w[1]]  # nobody else's pull request or branch is touched


def test_undo_of_a_fix_pull_request_goes_through_the_fix_undo(client, world, opened):
    gh, fix_id, branch = opened
    out = client.post(f"/repos/{world.repo_id}/pulls/7/undo", json={"confirm": True}, headers=FRONT).json()
    assert out["result"] == "closed" and branch not in gh.refs
    assert client.get(f"/repos/{world.repo_id}/fixes").json()["fixes"][0]["status"] == "closed"


# ── Review comments ──────────────────────────────────────────────────────────


def second_finding(client, world, line: int) -> str:
    return client.portal.call(
        sql,
        "insert into findings (id, scan_job_id, engine, category, severity, evidence_tier, title, message, file_path, start_line, end_line, start_col, end_col, status) "
        "select gen_random_uuid(), scan_job_id, engine, category, severity, evidence_tier, 'Other issue', message, file_path, :line, :line, start_col, end_col, status "
        "from findings where id = :f returning id",
        {"f": world.finding_id, "line": line},
    )


def review_world(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    gh.others.append(other_pr(head_sha="sha-head-1"))
    gh.pr_files[21] = [{"filename": "app.py", "status": "modified", "additions": 2, "deletions": 1, "patch": PATCH}]
    client.portal.call(sql, "update findings set title = :t where id = :f", {"t": f"SQL built from input near {SECRET}", "f": world.finding_id})
    return gh


def test_review_comments_preview_then_post_as_one_comment_review(client, world, monkeypatch):
    gh = review_world(client, world, monkeypatch)
    off_line = str(second_finding(client, world, 9))
    ids = [world.finding_id, off_line]
    preview = client.post(f"/repos/{world.repo_id}/pulls/21/review/preview", json={"findingIds": ids}, headers=FRONT)
    assert preview.status_code == 200, preview.text
    plan = preview.json()
    assert plan["event"] == "COMMENT" and [c["line"] for c in plan["comments"]] == [6]
    assert [s["findingId"] for s in plan["skipped"]] == [off_line] and "isn't a changed line" in plan["skipped"][0]["reason"]
    assert SECRET not in preview.text and gh.reviews == []
    # Without the preview's digest nothing is posted.
    assert client.post(f"/repos/{world.repo_id}/pulls/21/review", json={"findingIds": ids}, headers=FRONT).status_code == 409 and gh.reviews == []
    out = client.post(f"/repos/{world.repo_id}/pulls/21/review", json={"findingIds": ids, "digest": plan["digest"]}, headers=FRONT)
    assert out.status_code == 200, out.text
    assert out.json()["posted"] == 1 and len(out.json()["skipped"]) == 1
    (review,) = gh.reviews
    assert review["event"] == "COMMENT" and review["commit_id"] == "sha-head-1" and review["comments"][0]["side"] == "RIGHT"
    assert SECRET not in str(review) and any(t in review["comments"][0]["body"] for t in ("Deterministic", "AI suggestion", "Validated"))


def test_a_review_is_refused_when_the_pull_request_moved_on(client, world, monkeypatch):
    gh = review_world(client, world, monkeypatch)
    plan = client.post(f"/repos/{world.repo_id}/pulls/21/review/preview", json={"findingIds": [world.finding_id]}, headers=FRONT).json()
    gh.others[0]["head_sha"] = "sha-head-2"
    r = client.post(f"/repos/{world.repo_id}/pulls/21/review", json={"findingIds": [world.finding_id], "digest": plan["digest"]}, headers=FRONT)
    assert r.status_code == 409 and gh.reviews == []


def test_a_review_with_nothing_on_a_changed_line_posts_nothing(client, world, monkeypatch):
    gh = review_world(client, world, monkeypatch)
    off_line = str(second_finding(client, world, 9))
    plan = client.post(f"/repos/{world.repo_id}/pulls/21/review/preview", json={"findingIds": [off_line]}, headers=FRONT).json()
    assert plan["comments"] == [] and len(plan["skipped"]) == 1
    r = client.post(f"/repos/{world.repo_id}/pulls/21/review", json={"findingIds": [off_line], "digest": plan["digest"]}, headers=FRONT)
    assert r.status_code == 422 and gh.reviews == []


def test_added_lines_follow_the_hunk_headers():
    from app.pulls import added_lines

    assert added_lines(PATCH) == {6, 7}
    assert added_lines("@@ -1,2 +10,3 @@\n a\n+b\n c\n\\ No newline at end of file") == {11}
    assert added_lines(None) == set()


def test_a_finding_spanning_lines_is_commented_on_the_line_the_pull_request_changes(client, world, monkeypatch):
    # Seen live: "Debug mode" spans `if __name__ ...` (39) and `app.run(debug=True)` (40); the fix changes 40 only.
    gh = use_github(monkeypatch)
    gh.others.append(other_pr(head_sha="sha-head-1"))
    gh.pr_files[21] = [{"filename": "app.py", "status": "modified", "additions": 1, "deletions": 1, "patch": "@@ -9 +9 @@\n-x = 1\n+x = 2"}]
    client.portal.call(sql, "update findings set start_line = 8, end_line = 9 where id = :f", {"f": world.finding_id})
    outside = str(second_finding(client, world, 3))
    client.portal.call(sql, "update findings set end_line = 4 where id = :f", {"f": outside})
    plan = client.post(f"/repos/{world.repo_id}/pulls/21/review/preview", json={"findingIds": [world.finding_id, outside]}, headers=FRONT).json()
    assert [(c["findingId"], c["line"]) for c in plan["comments"]] == [(world.finding_id, 9)]
    assert plan["skipped"][0]["findingId"] == outside and plan["skipped"][0]["reason"] == "Lines 3-4 aren't changed lines in this pull request."


def test_explanation_parts_read_as_sentences():
    # Seen live: "...also flagged this: Hard-coded secret key An attacker who..." in an issue and a review comment.
    from types import SimpleNamespace

    from app.pulls import explanation_text

    e = SimpleNamespace(what="Code review also flagged this: Hard-coded secret key", why="An attacker can forge sessions.", impact="", how_to_fix="Load it from the environment")
    what, fix = explanation_text(SimpleNamespace(message="m"), e)
    assert what == "Code review also flagged this: Hard-coded secret key. An attacker can forge sessions."
    assert fix == "Load it from the environment"
    assert explanation_text(SimpleNamespace(message="Only the message"), None)[0] == "Only the message"
