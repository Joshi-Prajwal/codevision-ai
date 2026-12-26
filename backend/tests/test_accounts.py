"""One account per person: provider sign-ins link to an account only on a verified email, Connect adds a sign-in method,
Disconnect never removes the last one, and merge_accounts moves everything in one transaction (dry run first)."""

from urllib.parse import parse_qs, urlparse

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool

from app import auth, merge_accounts
from app.config import settings
from app.db import SessionLocal, engine, get_db
from app.main import app

FRONT = settings.frontend_url
H = {"origin": FRONT}
GH = {"id": 990101, "login": "acct-octo", "name": "Acct Octo", "email": None, "avatar_url": None}
MINE = "select id from users where provider_user_id in ('990101', 'acct-google-sub', 'acct-google-2') or provider_user_id like 'acct-%'"


async def purge():
    async with engine.begin() as conn:
        await conn.execute(text("select set_config('codevision.audit_maintenance', 'on', true)"))  # the log is append-only
        await conn.execute(text(f"delete from audit_log where user_id in ({MINE})"))
        await conn.execute(text(f"delete from users where id in ({MINE})"))


async def sql(query: str, params: dict | None = None):
    async with engine.begin() as conn:
        result = await conn.execute(text(query), params)
        return result.scalar() if result.returns_rows else None


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(settings, "github_client_id", "test-client")
    monkeypatch.setattr(settings, "google_client_id", "test-client")

    async def metadata():
        return {
            "authorization_endpoint": "https://accounts.google.com/o/oauth2/v2/auth",
            "token_endpoint": "https://oauth2.googleapis.com/token",
            "jwks_uri": "https://www.googleapis.com/oauth2/v3/certs",
        }

    monkeypatch.setattr(auth.oauth.google, "load_server_metadata", metadata)
    with TestClient(app, base_url=settings.backend_url) as c:
        c.portal.call(purge)
        yield c
        c.portal.call(purge)


def fake_github(monkeypatch, user: dict, emails: list[dict]):
    async def fetch_access_token(**params):
        return {"access_token": "gho_acct_secret_value", "token_type": "bearer", "scope": "read:user,repo,user:email"}

    async def get(url, token):
        return httpx.Response(200, json=user if url == "user" else emails, request=httpx.Request("GET", url))

    monkeypatch.setattr(auth.oauth.github, "fetch_access_token", fetch_access_token)
    monkeypatch.setattr(auth.oauth.github, "get", get)


def fake_google(monkeypatch, claims: dict):
    async def fetch_access_token(**params):
        return {"access_token": "ya29", "id_token": "jwt"}

    async def parse_id_token(token, nonce, **kw):
        return claims

    monkeypatch.setattr(auth.oauth.google, "fetch_access_token", fetch_access_token)
    monkeypatch.setattr(auth.oauth.google, "parse_id_token", parse_id_token)


def sign_in(c: TestClient, provider: str) -> str:
    r = c.get(f"/auth/{provider}/login", follow_redirects=False)
    state = parse_qs(urlparse(r.headers["location"]).query)["state"][0]
    r = c.get(f"/auth/{provider}/callback?code=c&state={state}", follow_redirects=False)
    assert r.headers["location"] == f"{FRONT}/auth/callback?provider={provider}", r.headers["location"]
    return c.get("/auth/me").json()["id"]


def connect(c: TestClient, provider: str) -> str:
    r = c.get(f"/auth/{provider}/connect?next=/settings", follow_redirects=False)
    state = parse_qs(urlparse(r.headers["location"]).query)["state"][0]
    return c.get(f"/auth/{provider}/callback?code=c&state={state}", follow_redirects=False).headers["location"]


GOOGLE = {"sub": "acct-google-sub", "name": "G Person", "email": "person@example.com", "email_verified": True}


def test_github_sign_in_links_to_the_account_with_the_same_verified_email(client, monkeypatch):
    fake_google(monkeypatch, GOOGLE)
    first = sign_in(client, "google")
    fake_github(monkeypatch, GH, [{"email": "person@example.com", "primary": True, "verified": True}])
    client.cookies.clear()
    second = sign_in(client, "github")
    assert second == first  # one account, two ways in
    methods = client.get("/auth/identities").json()
    assert sorted(m["provider"] for m in methods["methods"]) == ["github", "google"]
    assert methods["githubToken"] and "gho_" not in str(methods)
    me = client.get("/auth/me").json()
    assert me["github_connected"] and me["provider"] == "google"  # the account keeps the method it was created with
    assert client.portal.call(sql, "select count(*) from audit_log where user_id = :u and action = 'account.link'", {"u": first}) == 1
    assert client.portal.call(sql, "select count(*) from users where provider_user_id in ('990101', 'acct-google-sub')") == 1


def test_an_unverified_email_never_links(client, monkeypatch):
    fake_google(monkeypatch, GOOGLE)
    first = sign_in(client, "google")
    # GitHub shows the address on the profile, but GitHub does not list it as verified.
    fake_github(monkeypatch, {**GH, "email": "person@example.com"}, [{"email": "other@example.com", "primary": True, "verified": True}])
    client.cookies.clear()
    assert sign_in(client, "github") != first
    # Google with email_verified false: a third, separate account.
    fake_google(monkeypatch, {**GOOGLE, "sub": "acct-google-2", "email_verified": False})
    client.cookies.clear()
    third = sign_in(client, "google")
    assert third != first
    assert client.get("/auth/me").json()["email"] is None  # unverified emails are not stored on the account


def test_connect_and_disconnect_keep_one_way_in(client, monkeypatch):
    fake_google(monkeypatch, GOOGLE)
    uid = sign_in(client, "google")
    # The only sign-in method can't be removed.
    r = client.delete("/auth/identities/google", headers=H)
    assert r.status_code == 409 and "only way to sign in" in r.json()["detail"]
    assert client.delete("/auth/identities/google").status_code == 403  # CSRF guard
    # Connect GitHub (different email): it becomes a second sign-in method of this account.
    fake_github(monkeypatch, GH, [{"email": "gh@example.com", "primary": True, "verified": True}])
    assert connect(client, "github") == f"{FRONT}/settings?linked=github"
    assert len(client.get("/auth/identities").json()["methods"]) == 2
    # Now Google can go; then GitHub is the last one and stays.
    assert [m["provider"] for m in client.delete("/auth/identities/google", headers=H).json()["methods"]] == ["github"]
    assert client.delete("/auth/identities/github", headers=H).status_code == 409
    assert client.get("/auth/me").json()["github_connected"]  # refused: nothing changed, the token stays
    actions = client.portal.call(sql, "select string_agg(action, ',' order by id) from audit_log where user_id = :u", {"u": uid})
    assert actions == "auth.login,account.unlink.refused,account.link,account.unlink,account.unlink.refused"  # sign-ins are audited too


def test_disconnect_github_deletes_its_token_and_connect_refuses_another_accounts_github(client, monkeypatch):
    fake_github(monkeypatch, GH, [{"email": "gh@example.com", "primary": True, "verified": True}])
    owner = sign_in(client, "github")
    client.cookies.clear()
    fake_google(monkeypatch, GOOGLE)
    other = sign_in(client, "google")
    assert other != owner
    # This GitHub account already signs in to another CodeVision account: it is not moved, and no token is stored here.
    assert connect(client, "github") == f"{FRONT}/settings?link_error=in_use"
    assert not client.get("/auth/me").json()["github_connected"]
    # The owner connects Google too, then disconnects GitHub: the sign-in method and the token both go.
    client.cookies.clear()
    fake_google(monkeypatch, {**GOOGLE, "sub": "acct-google-2", "email": "gh@example.com"})
    assert sign_in(client, "google") == owner  # verified email → linked
    client.delete("/auth/identities/github", headers=H)
    assert client.portal.call(sql, "select github_token_encrypted is null and github_login is null from users where id = :u", {"u": owner})


def test_sign_in_while_the_database_is_down_returns_to_the_login_page(client, monkeypatch):
    """Docker stopped: Google answered, but the account can't be read. The user gets the login page's error, not a raw 500."""
    dead = create_async_engine("postgresql+asyncpg://nobody:nothing@127.0.0.1:1/none", poolclass=NullPool)

    async def no_database():
        async with AsyncSession(dead) as db:
            yield db

    fake_google(monkeypatch, GOOGLE)
    app.dependency_overrides[get_db] = no_database
    try:
        r = client.get("/auth/google/login", follow_redirects=False)
        state = parse_qs(urlparse(r.headers["location"]).query)["state"][0]
        r = client.get(f"/auth/google/callback?code=c&state={state}", follow_redirects=False)
    finally:
        app.dependency_overrides.pop(get_db)
    assert r.status_code == 302 and r.headers["location"] == f"{FRONT}/login?error=google"
    assert "cv_session" not in client.cookies
    # Back up: the same browser signs in normally.
    assert sign_in(client, "google")


def test_an_abandoned_connect_never_takes_over_a_later_sign_in(client, monkeypatch):
    """Connect GitHub was started and never finished (the callback failed, the tab was closed); the browser then signed out.
    A plain GitHub sign-in afterwards signs in: it is not treated as the abandoned Connect ("signed_out")."""
    fake_google(monkeypatch, GOOGLE)
    sign_in(client, "google")
    fake_github(monkeypatch, GH, [{"email": "gh@example.com", "primary": True, "verified": True}])
    assert client.get("/auth/github/connect?next=/settings", follow_redirects=False).status_code == 302  # never comes back
    client.post("/auth/logout", headers=H)
    assert "cv_oauth" in client.cookies  # the abandoned Connect is still in the OAuth cookie
    user = sign_in(client, "github")
    assert [m["provider"] for m in client.get("/auth/identities").json()["methods"]] == ["github"]  # its own account, nothing linked
    assert user


# ── merge_accounts ────────────────────────────────────────────────────────────


async def _seed(kind: str) -> tuple:
    """Two accounts; the second owns one repository with a scan, a finding, a fix, a report and an audit row."""
    async with engine.begin() as conn:
        async def one(q, **p):
            r = await conn.execute(text(q), p)
            return r.scalar() if r.returns_rows else None

        keep = await one("insert into users (id, name, provider, provider_user_id, settings, github_token_encrypted, github_login) values (gen_random_uuid(), 'K', 'github', 'acct-keep', '{\"theme\": \"dark\"}', :tok, 'acct-k') returning id", tok=settings.fernet.encrypt(b"gho_keep_token_value"))
        merge = await one("insert into users (id, name, provider, provider_user_id, settings, github_token_encrypted, github_login) values (gen_random_uuid(), 'M', 'google', 'acct-merge', '{\"theme\": \"light\", \"rulePack\": false}', :tok, 'acct-k') returning id", tok=settings.fernet.encrypt(b"gho_merge_token_value"))
        await one("insert into user_identities (id, user_id, provider, provider_user_id) values (gen_random_uuid(), :u, 'google', 'acct-merge')", u=merge)
        repo = await one("insert into repositories (id, user_id, source, provider, owner, name, url, default_branch, is_private) values (gen_random_uuid(), :u, 'pasted', 'github', 'o', 'r', 'https://github.com/o/r', 'main', false) returning id", u=merge)
        if kind == "conflict":
            await one("insert into repositories (id, user_id, source, provider, owner, name, url, default_branch, is_private) values (gen_random_uuid(), :u, 'pasted', 'github', 'o', 'r', 'https://github.com/o/r', 'main', false) returning id", u=keep)
        job = await one("insert into scan_jobs (id, repository_id, user_id, branch, status, engines) values (gen_random_uuid(), :r, :u, 'main', 'done', '{review}') returning id", r=repo, u=merge)
        finding = await one("insert into findings (id, scan_job_id, engine, category, severity, evidence_tier, title, message, file_path, start_line, end_line, start_col, end_col, status) values (gen_random_uuid(), :j, 'review', 'bug', 'low', 'ai_suggestion', 't', 'm', 'a.py', 1, 1, 1, 2, 'open') returning id", j=job)
        await one("insert into fix_suggestions (id, finding_id, file_path, diff, status, decided_by) values (gen_random_uuid(), :f, 'a.py', '', 'rejected', :u) returning id", f=finding, u=merge)
        await one("insert into reports (id, scan_job_id, kind, summary) values (gen_random_uuid(), :j, 'final', '{}') returning id", j=job)
        await one("insert into audit_log (user_id, action) values (:u, 'repo.delete') returning id", u=merge)
        await one("insert into sessions (id, user_id, expires_at) values ('acct-session', :u, now() + interval '1 hour') returning id", u=merge)
    return keep, merge, repo


async def _run(fn, *args):
    async with SessionLocal() as db:
        return await fn(db, *args)


def test_merge_dry_run_changes_nothing_and_apply_moves_everything(client):
    keep, merge, repo = client.portal.call(_seed, "ok")
    try:
        p = client.portal.call(_run, merge_accounts.plan, keep, merge)
        text_ = merge_accounts.report(p, applied=False)
        assert "dry run" in text_ and "gho_" not in text_ and "token_value" not in text_
        assert p.moves["repositories"] == 1 and p.moves["scan_jobs"] == 1 and p.moves["user_identities"] == 1
        assert p.contained == {"findings": 1, "fixes": 1, "reports": 1, "scan log lines": 0}
        assert p.moves["fix decisions"] == 1 and p.moves["audit rows"] == 1 and p.settings_keys == ["analysis.rulePack"] and p.sessions == 1
        assert not p.conflicts
        # The dry run left everything where it was.
        assert client.portal.call(sql, "select user_id from repositories where id = :r", {"r": repo}) == merge

        client.portal.call(_run, merge_accounts.apply, keep, merge)
        assert client.portal.call(sql, "select user_id from repositories where id = :r", {"r": repo}) == keep
        assert client.portal.call(sql, "select count(*) from scan_jobs where user_id = :u", {"u": keep}) == 1
        assert client.portal.call(sql, "select count(*) from users where id = :u", {"u": merge}) == 0
        assert client.portal.call(sql, "select count(*) from sessions where id = 'acct-session'") == 0
        assert client.portal.call(sql, "select count(*) from user_identities where user_id = :u", {"u": keep}) == 1
        assert client.portal.call(sql, "select decided_by from fix_suggestions where file_path = 'a.py' and status = 'rejected' and decided_by = :u", {"u": keep}) == keep
        assert client.portal.call(sql, "select settings->>'workbench.colorTheme' || ',' || (settings->>'analysis.rulePack') from users where id = :u", {"u": keep}) == "dark,false"
        assert settings.fernet.decrypt(client.portal.call(sql, "select github_token_encrypted from users where id = :u", {"u": keep})) == b"gho_keep_token_value"
        assert client.portal.call(sql, "select count(*) from audit_log where user_id = :u and action = 'account.merge'", {"u": keep}) == 1
        assert client.portal.call(sql, "select count(*) from audit_log where user_id = :u and action = 'repo.delete'", {"u": keep}) == 1
    finally:
        client.portal.call(purge)


def test_merge_refuses_when_both_accounts_have_the_same_repository(client):
    keep, merge, repo = client.portal.call(_seed, "conflict")
    try:
        p = client.portal.call(_run, merge_accounts.plan, keep, merge)
        assert p.conflicts == ["https://github.com/o/r"] and "Refused" in merge_accounts.report(p, applied=False)
        with pytest.raises(merge_accounts.Refused):
            client.portal.call(_run, merge_accounts.apply, keep, merge)
        assert client.portal.call(sql, "select user_id from repositories where id = :r", {"r": repo}) == merge  # nothing moved
        assert client.portal.call(sql, "select count(*) from users where id = :u", {"u": merge}) == 1
        with pytest.raises(merge_accounts.Refused):
            client.portal.call(_run, merge_accounts.plan, keep, keep)
    finally:
        client.portal.call(purge)
