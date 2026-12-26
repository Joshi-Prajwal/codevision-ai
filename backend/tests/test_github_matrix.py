"""Every GitHub workbench feature against the same troubles (a revoked token, a rate limit, a missing repository, a missing
permission, a private repository), and one sweep that no secret or token reaches GitHub, a log line or an API response.
GitHub is faked (tests/ai_helpers.FakeGitHub); nothing reaches the network."""

import base64
import gzip
import json
import logging

import pytest
from ai_helpers import TOKEN, use_github
from conftest import FRONT, sql
from test_undo import world  # noqa: F401 (fixture)

SECRET = "AKIAABCDEFGHIJKLMNOP"
PATCH = "@@ -6,2 +6,3 @@\n-    q = 1\n+    query = name\n+    key = \"" + SECRET + "\"\n     return 1"
RATE = (403, {"message": "API rate limit exceeded"}, {"x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999"})


def other_pr(gh, number=21):
    gh.others.append({"number": number, "html_url": f"https://github.com/octo/tiny/pull/{number}", "state": "open", "merged": False, "title": f"Add {SECRET}", "head": "feature/x", "base": "main", "author": "mona", "head_sha": "sha-h"})
    gh.pr_files[number] = [{"filename": "app.py", "status": "modified", "additions": 2, "deletions": 1, "patch": PATCH}]


def prepare(gh):
    other_pr(gh)
    gh.blame_ranges = [{"startingLine": 1, "endingLine": 11, "commit": {"oid": "c" * 40, "abbreviatedOid": "ccccccc", "committedDate": "2026-09-01T00:00:00Z", "message": f"Add {SECRET}", "url": "https://github.com/octo/tiny/commit/c", "author": {"name": "M", "user": {"login": "mona"}}}}]
    gh.history = ["ddd1111"]
    gh.commit_details = {"ddd1111": {"sha": "ddd1111", "html_url": "https://github.com/octo/tiny/commit/ddd1111", "author": {"login": "mona"}, "commit": {"message": f"Key {SECRET}", "committer": {"date": "2026-09-01T00:00:00Z"}}, "files": [{"filename": "app.py", "status": "added", "additions": 3, "deletions": 0, "patch": PATCH}]}}


# Each feature: (name, (METHOD, path suffix GitHub is asked on), call(client, world) -> response).
CASES = [
    ("pull requests", ("POST", "/graphql"), lambda c, w: c.get(f"/repos/{w.repo_id}/pulls")),
    ("pull request files", ("GET", "/files"), lambda c, w: c.get(f"/repos/{w.repo_id}/pulls/21/files")),
    ("blame", ("POST", "/graphql"), lambda c, w: c.get(f"/repos/{w.repo_id}/blame", params={"path": "app.py"})),
    ("line history", ("GET", "/commits"), lambda c, w: c.get(f"/repos/{w.repo_id}/line-history", params={"path": "app.py", "start": 6, "end": 6})),
    ("commit diff", ("GET", "/commits/ddd1111"), lambda c, w: c.get(f"/repos/{w.repo_id}/commits/ddd1111")),
    ("branches", ("GET", "/branches"), lambda c, w: c.get(f"/repos/{w.repo_id}/branches")),
    ("issue", ("GET", "/repos/octo/tiny"), lambda c, w: c.post(f"/findings/{w.finding_id}/issue", json={"digest": c.post(f"/findings/{w.finding_id}/issue/preview", headers=FRONT).json()["digest"]}, headers=FRONT)),
    ("review preview", ("GET", "/files"), lambda c, w: c.post(f"/repos/{w.repo_id}/pulls/21/review/preview", json={"findingIds": [w.finding_id]}, headers=FRONT)),
    ("code scanning", ("POST", "/code-scanning/sarifs"), lambda c, w: c.post(f"/repos/{w.repo_id}/code-scanning/uploads", json={"confirm": True}, headers=FRONT)),
]
IDS = [c[0] for c in CASES]


@pytest.mark.parametrize("name,where,call", CASES, ids=IDS)
def test_success(client, world, monkeypatch, name, where, call):
    gh = use_github(monkeypatch)
    prepare(gh)
    r = call(client, world)
    assert r.status_code == 200, r.text


@pytest.mark.parametrize("name,where,call", CASES, ids=IDS)
@pytest.mark.parametrize("trouble,status,kind", [
    ("revoked", 502, "github-auth"),
    ("rate", 429, "github-rate"),
    ("gone", 404, "not-found"),
    ("scope", 403, "scope"),
])
def test_trouble(client, world, monkeypatch, name, where, call, trouble, status, kind):
    gh = use_github(monkeypatch)
    prepare(gh)
    gh.fail[where] = {
        "revoked": (401, {"message": "Bad credentials"}, {}),
        "rate": RATE,
        "gone": (404, {"message": "Not Found"}, {}),
        "scope": (403, {"message": "Resource not accessible by integration"}, {"x-accepted-oauth-scopes": "repo", "x-oauth-scopes": "read:user"}),
    }[trouble]
    r = call(client, world)
    assert r.status_code == status and r.json()["detail"]["kind"] == kind, r.text
    assert TOKEN not in r.text
    if trouble == "rate":
        assert r.json()["detail"]["resetAt"]


@pytest.mark.parametrize("name,where,call", CASES, ids=IDS)
def test_a_private_repository_is_read_with_the_users_token(client, world, monkeypatch, name, where, call):
    gh = use_github(monkeypatch, private=True)
    prepare(gh)
    client.portal.call(sql, "update repositories set is_private = true where id = :r", {"r": world.repo_id})
    client.portal.call(sql, "update users set github_scopes = 'read:user,user:email,repo,security_events' where id = :u", {"u": world.user_id})
    seen: list[str | None] = []
    inner = gh.__call__

    def spy(request):
        seen.append(request.headers.get("authorization"))
        return inner(request)

    import httpx

    from app import github

    monkeypatch.setattr(github, "transport", httpx.MockTransport(spy))
    assert call(client, world).status_code == 200
    assert seen and all(h == f"Bearer {TOKEN}" for h in seen)


def test_no_secret_or_token_reaches_github_a_log_or_a_response(client, world, monkeypatch, caplog):
    gh = use_github(monkeypatch)
    prepare(gh)
    caplog.set_level(logging.DEBUG)
    client.portal.call(sql, "update findings set title = :t, message = :t where id = :f", {"t": f"Key {SECRET} committed", "f": world.finding_id})
    client.portal.call(sql, "update ai_explanations set what = :t, how_to_fix = :t where finding_id = :f", {"t": f"Rotate {SECRET}", "f": world.finding_id})
    responses = [call(client, world) for _, _, call in CASES]
    plan = client.post(f"/repos/{world.repo_id}/pulls/21/review/preview", json={"findingIds": [world.finding_id]}, headers=FRONT).json()
    responses.append(client.post(f"/repos/{world.repo_id}/pulls/21/review", json={"findingIds": [world.finding_id], "digest": plan["digest"]}, headers=FRONT))
    assert all(r.status_code == 200 for r in responses), [r.text for r in responses if r.status_code != 200]
    for r in responses:
        assert SECRET not in r.text and TOKEN not in r.text
    # What GitHub received: issue, review comments, SARIF (decoded), GraphQL variables.
    assert gh.issues and gh.reviews and gh.sarifs
    sent = json.dumps([gh.issues, gh.reviews, [w[2] for w in gh.writes], gh.graphql_log])
    assert SECRET not in sent and TOKEN not in sent
    sarif = gzip.decompress(base64.b64decode(gh.sarifs[0]["sarif"])).decode()
    assert SECRET not in sarif and TOKEN not in sarif
    assert SECRET not in caplog.text and TOKEN not in caplog.text
