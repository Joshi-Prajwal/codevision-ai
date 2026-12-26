"""The saved GitHub token's health: Settings asks GitHub once (cached a minute) and says Reconnect when GitHub rejects the
token; a rejected call is logged with what tells revoked from missing-scope (never the token); a new sign-in replaces the
stored token, and a second sign-in leaves the first browser's session working; a public repository stays readable with a
dead token; and a session that has expired server-side is refused."""

import logging

import httpx
from conftest import FRONT, PUBLIC, sign_in, sql
from test_auth import GH_USER, begin_login, json_response

from app import auth, github, repos
from app.config import settings

TOKEN = "gho_health_test_token_0123456789abcdef"


def gh(status_by_auth: dict[bool, int], calls: list):
    """GitHub that answers by whether a token was sent; records (path, had_token)."""
    def handler(request: httpx.Request) -> httpx.Response:
        has = "authorization" in request.headers
        calls.append((request.url.path, has))
        status = status_by_auth[has]
        if status == 401:
            return httpx.Response(401, json={"message": "Bad credentials"}, headers={"x-github-request-id": "ABCD:1234"})
        body = {"login": "healthy"} if request.url.path == "/user" else PUBLIC
        return httpx.Response(status, json=body, headers={"x-oauth-scopes": "read:user, repo, user:email"})
    return httpx.MockTransport(handler)


def test_settings_says_connected_only_while_github_accepts_the_token(client, monkeypatch):
    repos._health.clear()
    sign_in(client, "healthy", provider="github", gh_token=TOKEN, scopes="read:user,repo,user:email")
    calls: list = []
    monkeypatch.setattr(github, "transport", gh({True: 200, False: 200}, calls))
    out = client.get("/github/status").json()
    assert out["state"] == "connected" and out["login"] == "healthy" and out["checkedAt"]
    assert client.get("/github/status").json()["state"] == "connected" and len(calls) == 1  # cached: one GitHub call

    repos._health.clear()
    monkeypatch.setattr(github, "transport", gh({True: 401, False: 200}, calls))
    out = client.get("/github/status").json()
    assert out["state"] == "reconnect" and "rejected the access token" in out["message"] and TOKEN not in str(out)


def test_a_new_token_is_checked_again_at_once(client, monkeypatch):
    repos._health.clear()
    uid = sign_in(client, "renewed", provider="github", gh_token=TOKEN, scopes="read:user,repo,user:email")
    calls: list = []
    monkeypatch.setattr(github, "transport", gh({True: 401, False: 200}, calls))
    assert client.get("/github/status").json()["state"] == "reconnect"
    from app.config import settings

    client.portal.call(sql, "update users set github_token_encrypted = :e where id = cast(:u as uuid)", {"e": settings.fernet.encrypt(b"gho_reconnected_token_9876543210abcdef"), "u": uid})
    monkeypatch.setattr(github, "transport", gh({True: 200, False: 200}, calls))
    assert client.get("/github/status").json()["state"] == "connected"  # not the cached "reconnect" of the old token


def test_rate_limit_or_network_trouble_is_unknown_not_connected(client, monkeypatch):
    repos._health.clear()
    sign_in(client, "limited", provider="github", gh_token=TOKEN, scopes="repo")

    def down(request):
        raise httpx.ConnectError("no route")

    monkeypatch.setattr(github, "transport", httpx.MockTransport(down))
    assert client.get("/github/status").json()["state"] == "unknown"


def test_no_token_is_not_connected_and_no_call_is_made(client, monkeypatch):
    sign_in(client, "google-only")
    calls: list = []
    monkeypatch.setattr(github, "transport", gh({True: 200, False: 200}, calls))
    assert client.get("/github/status").json()["state"] == "not_connected" and calls == []


def test_a_rejected_token_is_logged_with_what_tells_the_cause_and_never_the_token(client, monkeypatch, caplog):
    repos._health.clear()
    sign_in(client, "logged", provider="github", gh_token=TOKEN, scopes="read:user,repo,user:email")
    monkeypatch.setattr(github, "transport", gh({True: 401, False: 200}, []))
    with caplog.at_level(logging.WARNING, logger="codevision.github"):
        client.get("/github/status")
    line = " ".join(r.getMessage() for r in caplog.records if r.name == "codevision.github")
    assert "GitHub 401 on GET api.github.com/user for @logged" in line and "Bad credentials" in line and "ABCD:1234" in line
    assert TOKEN not in line and TOKEN[4:] not in line


def test_a_public_repository_preview_works_with_a_revoked_token(client, monkeypatch):
    github._previews.clear()
    sign_in(client, "previewer", provider="github", gh_token=TOKEN, scopes="repo")
    calls: list = []

    def handler(request: httpx.Request) -> httpx.Response:
        has = "authorization" in request.headers
        calls.append(has)
        if has:
            return httpx.Response(401, json={"message": "Bad credentials"})
        path = request.url.path
        if path.endswith("/branches"):
            return httpx.Response(200, json=[{"name": "main"}])
        if "/commits/" in path:
            return httpx.Response(200, json={"sha": "abc1234def", "commit": {"committer": {"date": "2026-01-01T00:00:00Z"}}})
        return httpx.Response(200, json=PUBLIC)

    monkeypatch.setattr(github, "transport", httpx.MockTransport(handler))
    r = client.post("/repos/preview", json={"url": "https://github.com/octo/tiny"}, headers=FRONT)
    assert r.status_code == 200, r.text
    assert True in calls and False in calls  # tried with the token, then read the public data without it


def test_signing_in_again_replaces_the_stored_token_and_keeps_the_other_browser_signed_in(client, monkeypatch):
    tokens = iter(["gho_first_sign_in_token", "gho_second_sign_in_token"])

    async def fetch_access_token(**params):
        return {"access_token": next(tokens), "token_type": "bearer", "scope": "read:user,repo,user:email"}

    async def get(url, token):
        return json_response(url, GH_USER if url == "user" else [{"email": "octo@example.com", "primary": True, "verified": True}])

    # A fake OAuth app, as in test_auth: the sign-in must not depend on the developer's own GitHub app settings.
    monkeypatch.setattr(settings, "github_client_id", "test-client-id")
    monkeypatch.setattr(auth.oauth.github, "fetch_access_token", fetch_access_token)
    monkeypatch.setattr(auth.oauth.github, "get", get)
    q = begin_login(client, "github")
    client.get(f"/auth/github/callback?code=c1&state={q['state'][0]}", follow_redirects=False)
    first_browser = client.cookies.get("cv_session")
    client.cookies.clear()
    q = begin_login(client, "github")  # a second browser signs in to the same account
    client.get(f"/auth/github/callback?code=c2&state={q['state'][0]}", follow_redirects=False)
    enc = client.portal.call(sql, "select github_token_encrypted from users where provider = 'github' and provider_user_id = '990001'")
    assert settings.fernet.decrypt(enc) == b"gho_second_sign_in_token"  # the newest token replaced the old one in place
    assert client.portal.call(sql, "select count(*) from users where provider = 'github' and provider_user_id = '990001'") == 1
    assert client.get("/auth/me").status_code == 200
    client.cookies.set("cv_session", first_browser)
    assert client.get("/auth/me").status_code == 200  # our side never ends the first browser's session


def test_a_session_that_expired_server_side_is_refused(client):
    uid = sign_in(client, "expiring")
    assert client.get("/auth/me").status_code == 200 and client.get("/repos").status_code == 200
    client.portal.call(sql, "update sessions set expires_at = now() - interval '1 second' where user_id = cast(:u as uuid)", {"u": uid})
    for path in ("/auth/me", "/repos", "/history", "/settings", "/github/status"):
        assert client.get(path).status_code == 401, path
    assert client.post("/repos/preview", json={"url": "https://github.com/octo/tiny"}, headers=FRONT).status_code == 401


def test_a_public_repository_can_be_added_with_a_revoked_token(client, monkeypatch):
    sign_in(client, "adder", provider="github", gh_token=TOKEN, scopes="repo")
    monkeypatch.setattr(github, "transport", gh({True: 401, False: 200}, []))
    r = client.post("/repos", json={"owner": "octo", "name": "tiny", "branch": "main", "consent": True, "source": "pasted", "engines": ["review"]}, headers=FRONT)
    assert r.status_code == 201, r.text
    own = client.post("/repos", json={"owner": "octo", "name": "tiny", "branch": "main", "consent": True, "source": "own", "engines": ["review"]}, headers=FRONT)
    assert own.status_code == 502 and own.json()["detail"]["kind"] == "github-auth"  # your own (maybe private) repo needs the token
