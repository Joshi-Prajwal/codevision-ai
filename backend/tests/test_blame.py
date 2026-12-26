"""Blame and line history at the scanned commit. GitHub is faked: blame through GraphQL (cached per commit), a line range
followed back through each commit's hunks, a commit's diff, masked messages, and honest answers when GitHub can't."""

import pytest
from ai_helpers import TOKEN, use_github
from test_undo import world  # noqa: F401 (fixture)

from app.blame import before, hunks_of, touches

SECRET = "AKIAABCDEFGHIJKLMNOP"
SCANNED = "abc1234def5678"


def commit(sha: str, message: str, status: str = "modified", patch: str | None = "@@ -1 +1 @@\n-a\n+b", login: str = "mona") -> dict:
    return {
        "sha": sha, "html_url": f"https://github.com/octo/tiny/commit/{sha}", "author": {"login": login},
        "commit": {"message": message, "author": {"name": "Mona"}, "committer": {"date": "2026-09-30T10:00:00Z"}},
        "files": [{"filename": "app.py", "status": status, "additions": 1, "deletions": 1, **({"patch": patch} if patch is not None else {})}],
    }


def test_blame_shows_who_when_and_a_masked_message_and_is_cached_per_commit(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    gh.blame_ranges = [
        {"startingLine": 1, "endingLine": 5, "commit": {"oid": "c1" * 20, "abbreviatedOid": "c1c1c1c", "committedDate": "2026-09-01T08:00:00Z", "message": "Start", "url": "https://github.com/octo/tiny/commit/c1", "author": {"name": "Mona", "user": {"login": "mona"}}}},
        {"startingLine": 6, "endingLine": 11, "commit": {"oid": "c2" * 20, "abbreviatedOid": "c2c2c2c", "committedDate": "2026-09-02T08:00:00Z", "message": f"Use key {SECRET}", "url": "https://github.com/octo/tiny/commit/c2", "author": {"name": "Hubot", "user": None}}},
    ]
    r = client.get(f"/repos/{world.repo_id}/blame", params={"path": "app.py"})
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["commit"] == SCANNED and out["available"] and [x["start"] for x in out["ranges"]] == [1, 6]
    assert out["ranges"][0]["commit"]["author"] == "mona" and out["ranges"][1]["commit"]["author"] == "Hubot"
    assert SECRET not in r.text and TOKEN not in r.text and out["ranges"][1]["commit"]["url"].startswith("https://github.com/")
    assert gh.graphql_log[-1]["variables"]["sha"] == SCANNED  # the scanned commit, not the branch head
    asked = len(gh.graphql_log)
    assert client.get(f"/repos/{world.repo_id}/blame", params={"path": "app.py"}).json() == out and len(gh.graphql_log) == asked


def test_blame_says_honestly_when_github_has_none_or_cant_answer(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    gh.blame_ranges = None
    out = client.get(f"/repos/{world.repo_id}/blame", params={"path": "app.py"}).json()
    assert out["available"] is False and "no blame" in out["message"]
    gh.blame_ranges = []
    gh.fail[("POST", "/graphql")] = (403, {"message": "API rate limit exceeded"}, {"x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999"})
    r = client.get(f"/repos/{world.repo_id}/blame", params={"path": "other.py"})
    assert r.status_code == 429 and r.json()["detail"]["kind"] == "github-rate"
    assert client.get(f"/repos/{world.repo_id}/blame", params={"path": "../secrets"}).status_code == 400


def test_line_history_follows_the_lines_back_through_each_commit(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    gh.history = ["ccc3333", "ccc2222", "ccc1111", "ccc0000"]
    gh.commit_details = {
        "ccc3333": commit("ccc3333", "Add a header", patch="@@ -1,2 +1,4 @@\n+# one\n+# two\n import os\n import sqlite3"),  # moves line 6 to 4
        "ccc2222": commit("ccc2222", f"Build the query, key {SECRET}", patch="@@ -4 +4 @@\n-    q = 1\n+    query = name"),  # changes it
        "ccc1111": commit("ccc1111", "Create app.py", status="added", patch="@@ -0,0 +1,5 @@\n+a\n+b\n+c\n+d\n+e"),
        "ccc0000": commit("ccc0000", "Never read"),
    }
    r = client.get(f"/repos/{world.repo_id}/line-history", params={"path": "app.py", "start": 6, "end": 6})
    assert r.status_code == 200, r.text
    out = r.json()
    assert [c["sha"] for c in out["commits"]] == ["ccc2222", "ccc1111"] and out["ended"] == "created" and not out["limited"]
    assert SECRET not in r.text and out["commits"][0]["author"] == "mona"
    assert ("GET", "/repos/octo/tiny/commits/ccc0000") not in gh.log
    diff = client.get(f"/repos/{world.repo_id}/commits/ccc2222").json()
    assert diff["files"][0]["path"] == "app.py" and "query = name" in diff["files"][0]["patch"] and SECRET not in diff["message"]
    reads = len(gh.log)
    client.get(f"/repos/{world.repo_id}/commits/ccc2222")
    assert len(gh.log) == reads  # a commit is read from GitHub once


def test_commit_and_range_input_is_checked(client, world, monkeypatch):
    use_github(monkeypatch)
    assert client.get(f"/repos/{world.repo_id}/commits/not-a-sha").status_code == 422
    missing = client.get(f"/repos/{world.repo_id}/commits/{'d' * 40}")
    assert missing.status_code == 404 and missing.json()["detail"]["kind"] == "not-found"
    assert client.get(f"/repos/{world.repo_id}/line-history", params={"path": "app.py", "start": 9, "end": 3}).status_code == 422


@pytest.mark.parametrize("hunks,start,end,touched,mapped", [
    ([(1, 2, 1, 4)], 6, 6, False, (4, 4)),  # two lines added above: renumbered
    ([(4, 1, 4, 1)], 4, 4, True, (4, 4)),  # changed in place
    ([(10, 3, 10, 0)], 5, 7, False, (5, 7)),  # a change below: untouched
    ([(3, 1, 3, 3)], 4, 4, True, (3, 3)),  # inside a hunk: its old line
])
def test_ranges_map_through_hunks(hunks, start, end, touched, mapped):
    assert touches(hunks, start, end) is touched
    assert before(hunks, start, end) == mapped


def test_hunk_headers_without_lengths():
    assert hunks_of("@@ -3 +3,2 @@\n-x\n+y\n+z") == [(3, 1, 3, 2)]
