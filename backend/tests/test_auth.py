"""Sign-in round trips against the real app and database; only the providers' HTTP answers are
faked. Needs a migrated database (DATABASE_URL). Run: .venv/Scripts/python -m pytest"""

from urllib.parse import parse_qs, urlparse

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

from app import auth
from app.config import settings
from app.db import engine
from app.main import app

FRONT = settings.frontend_url
GH_USER = {"id": 990001, "login": "test-octo", "name": None, "email": None, "avatar_url": "https://avatars.example/o.png"}


def json_response(url: str, body) -> httpx.Response:
    return httpx.Response(200, json=body, request=httpx.Request("GET", url))


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(settings, "github_client_id", "test-client")
    monkeypatch.setattr(settings, "google_client_id", "test-client")
    purge = "delete from users where provider_user_id in ('990001', 'test-google-sub')"
    with TestClient(app, base_url=settings.backend_url) as c:
        c.portal.call(sql, purge)
        yield c
        c.portal.call(sql, purge)


async def sql(query: str):
    async with engine.begin() as conn:
        result = await conn.execute(text(query))
        return result.scalar() if result.returns_rows else None


def begin_login(c: TestClient, provider: str) -> dict:
    r = c.get(f"/auth/{provider}/login", follow_redirects=False)
    assert r.status_code == 302
    q = parse_qs(urlparse(r.headers["location"]).query)
    assert q["code_challenge_method"] == ["S256"] and q["code_challenge"]  # PKCE
    assert q["redirect_uri"] == [f"{settings.backend_url}/auth/{provider}/callback"]
    return q


def test_github_round_trip(client, monkeypatch):
    q = begin_login(client, "github")
    assert q["scope"] == ["read:user user:email"]  # profile and verified email: repositories are asked for when needed

    # Forged/unknown state is refused (CSRF), before any token exchange.
    r = client.get("/auth/github/callback?code=x&state=forged", follow_redirects=False)
    assert r.headers["location"] == f"{FRONT}/login?error=github"

    async def fetch_access_token(**params):
        assert params["code"] == "good-code" and params["code_verifier"]
        return {"access_token": "gho_secret", "token_type": "bearer", "scope": "read:user,repo,user:email"}

    async def get(url, token):
        return json_response(url, GH_USER if url == "user" else [
            {"email": "other@example.com", "primary": False, "verified": True},
            {"email": "octo@example.com", "primary": True, "verified": True},
        ])

    monkeypatch.setattr(auth.oauth.github, "fetch_access_token", fetch_access_token)
    monkeypatch.setattr(auth.oauth.github, "get", get)

    q = begin_login(client, "github")
    r = client.get(f"/auth/github/callback?code=good-code&state={q['state'][0]}", follow_redirects=False)
    assert r.headers["location"] == f"{FRONT}/auth/callback?provider=github"
    cookie = r.headers["set-cookie"]
    assert "cv_session=" in cookie and "HttpOnly" in cookie and "SameSite=lax" in cookie

    me = client.get("/auth/me").json()
    assert me["name"] == "test-octo" and me["email"] == "octo@example.com"
    assert me["github_login"] == "test-octo" and me["github_connected"] and not me["onboarded"]
    assert me["github_private_access"]  # GitHub granted `repo`
    assert "gho_secret" not in str(me) and "token" not in str(me)

    # Token is stored encrypted, and decrypts back.
    enc = client.portal.call(sql, "select github_token_encrypted from users where provider_user_id='990001'")
    assert b"gho_secret" not in enc and settings.fernet.decrypt(enc) == b"gho_secret"

    assert client.post("/auth/me/onboarded").status_code == 403  # no Origin → CSRF guard
    assert client.post("/auth/me/onboarded", headers={"origin": FRONT}).json()["onboarded"]

    # Signing in again updates the profile but keeps onboarding done.
    monkeypatch.setitem(GH_USER, "name", "Octo Cat")
    q = begin_login(client, "github")
    client.get(f"/auth/github/callback?code=good-code&state={q['state'][0]}", follow_redirects=False)
    me = client.get("/auth/me").json()
    assert me["name"] == "Octo Cat" and me["onboarded"]

    token = client.cookies.get("cv_session")
    assert client.post("/auth/logout", headers={"origin": FRONT}).status_code == 204
    assert client.get("/auth/me").status_code == 401
    client.cookies.set("cv_session", token)  # a replayed cookie is dead server-side
    assert client.get("/auth/me").status_code == 401


def test_google_round_trip(client, monkeypatch):
    async def metadata():
        return {
            "authorization_endpoint": "https://accounts.google.com/o/oauth2/v2/auth",
            "token_endpoint": "https://oauth2.googleapis.com/token",
            "jwks_uri": "https://www.googleapis.com/oauth2/v3/certs",
        }

    monkeypatch.setattr(auth.oauth.google, "load_server_metadata", metadata)
    q = begin_login(client, "google")
    assert q["scope"] == ["openid email profile"] and q["nonce"]

    async def fetch_access_token(**params):
        assert params["code_verifier"]
        return {"access_token": "ya29", "id_token": "jwt"}

    async def parse_id_token(token, nonce, **kw):
        assert nonce == q["nonce"][0]
        return {"sub": "test-google-sub", "name": "G User", "email": "g@example.com", "email_verified": True, "picture": "https://lh3.example/p"}

    monkeypatch.setattr(auth.oauth.google, "fetch_access_token", fetch_access_token)
    monkeypatch.setattr(auth.oauth.google, "parse_id_token", parse_id_token)

    r = client.get(f"/auth/google/callback?code=c&state={q['state'][0]}", follow_redirects=False)
    assert r.headers["location"] == f"{FRONT}/auth/callback?provider=google"
    me = client.get("/auth/me").json()
    assert me["provider"] == "google" and me["name"] == "G User" and me["avatar_url"] == "https://lh3.example/p"
    assert not me["github_connected"] and me["github_login"] is None


def test_denied_and_health(client):
    r = client.get("/auth/github/callback?error=access_denied&state=x", follow_redirects=False)
    assert r.headers["location"] == f"{FRONT}/login?error=github"
    assert client.get("/auth/me").status_code == 401
    assert client.get("/auth/twitter/login").status_code == 422
    assert client.get("/healthz").json() == {"status": "ok"}
    pre = client.options("/auth/me", headers={"origin": FRONT, "access-control-request-method": "GET"})
    assert pre.headers["access-control-allow-origin"] == FRONT and pre.headers["access-control-allow-credentials"] == "true"
    evil = client.options("/auth/me", headers={"origin": "https://evil.example", "access-control-request-method": "GET"})
    assert "access-control-allow-origin" not in evil.headers
