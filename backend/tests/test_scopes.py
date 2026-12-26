"""GitHub permissions: sign-in asks only for what every feature needs; code scanning asks for its own permission the first
time, with the reason listed first (GET /github/permissions); a reconnect never drops a permission already granted."""

from types import SimpleNamespace

import httpx
from ai_helpers import TOKEN
from conftest import sign_in, sql

from app import auth, scopes
from app.config import settings
from app.db import SessionLocal


def asked_for(client, url: str) -> set[str]:
    r = client.get(url, follow_redirects=False)
    assert r.status_code == 302
    return set(httpx.URL(r.headers["location"]).params["scope"].split())


def test_sign_in_scopes_and_every_feature_with_its_reason(client):
    uid = sign_in(client, "perm-list", gh_token=TOKEN, scopes="read:user,user:email,repo")
    out = client.get("/github/permissions").json()
    assert out["connected"] and out["granted"] == ["read:user", "repo", "user:email"]
    by_id = {f["id"]: f for f in out["features"]}
    assert set(by_id) == set(scopes.FEATURES)
    assert all(f["why"] for f in out["features"])
    assert by_id["repositories"]["granted"] and not by_id["repositories"]["atSignIn"]
    assert by_id["public_write"]["granted"] and not by_id["public_write"]["atSignIn"]  # `repo` covers it
    assert not by_id["code_scanning"]["granted"] and not by_id["code_scanning"]["atSignIn"] and by_id["code_scanning"]["scopes"] == ["security_events"]
    assert TOKEN not in str(out)
    client.portal.call(sql, "update users set github_token_encrypted = null where id = :u", {"u": uid})
    gone = client.get("/github/permissions").json()
    assert not gone["connected"] and gone["granted"] == [] and not any(f["granted"] for f in gone["features"])


def test_sign_in_asks_for_identity_only_and_each_write_asks_for_the_least_it_needs(client, monkeypatch):
    sign_in(client, "perm-least", gh_token=TOKEN, scopes="read:user,user:email")
    monkeypatch.setattr(settings, "github_client_id", "test-client")
    assert set(scopes.BASE) == {"read:user", "user:email"}
    assert asked_for(client, "/auth/github/login") == set(scopes.BASE)
    assert asked_for(client, "/auth/github/connect?next=/home") == set(scopes.BASE)
    assert asked_for(client, "/auth/github/connect?next=/home&feature=public_write") == {*scopes.BASE, "public_repo"}
    assert asked_for(client, "/auth/github/connect?next=/home&feature=repositories") == {*scopes.BASE, "repo"}


def test_public_repo_writes_to_public_repositories_only_and_repo_writes_to_both(client):
    private, public = SimpleNamespace(is_private=True), SimpleNamespace(is_private=False)
    enc = settings.fernet.encrypt(TOKEN.encode())
    user = lambda granted: SimpleNamespace(github_scopes=granted, github_token_encrypted=enc)  # noqa: E731
    assert not scopes.can_write(user("read:user,user:email"), public) and not scopes.can_write(user("read:user,user:email"), private)
    assert scopes.can_write(user("public_repo"), public) and not scopes.can_write(user("public_repo"), private)
    assert scopes.can_write(user("repo"), public) and scopes.can_write(user("repo"), private)
    assert not scopes.can_write(SimpleNamespace(github_scopes="repo", github_token_encrypted=None), public)  # no token, no write
    assert (scopes.write_feature(public), scopes.write_feature(private)) == ("public_write", "repositories")


def test_a_plain_sign_in_never_swaps_a_wider_token_for_a_narrower_one(client):
    uid = sign_in(client, "test-repos-wide", provider="github", gh_token=TOKEN, scopes="read:user,user:email,repo")
    client.portal.call(sql, "update users set provider_user_id = 'test-repos-wide-id' where id = :u", {"u": uid})
    narrow = settings.fernet.encrypt(b"gho_narrow_token")

    async def again(scope: str) -> str:
        async with SessionLocal() as db:
            profile = {"provider_user_id": "test-repos-wide-id", "name": "W", "email": None, "email_verified": False, "avatar_url": None, "github_login": "wide2", "github_token_encrypted": narrow, "github_scopes": scope}
            user, _ = await auth.sign_in_account(db, "github", profile)
            await db.commit()
            return f"{user.github_scopes}|{user.github_login}|{settings.fernet.decrypt(user.github_token_encrypted).decode()}"

    assert client.portal.call(again, "read:user,user:email") == f"read:user,user:email,repo|wide2|{TOKEN}"  # kept; the login follows GitHub
    assert client.portal.call(again, "read:user,user:email,repo,security_events") == "read:user,user:email,repo,security_events|wide2|gho_narrow_token"  # wider: replaced


def test_a_feature_asks_for_its_own_scope_and_a_reconnect_keeps_it(client, monkeypatch):
    uid = sign_in(client, "perm-ask", gh_token=TOKEN, scopes="read:user,user:email,repo")
    monkeypatch.setattr(settings, "github_client_id", "test-client")
    assert asked_for(client, "/auth/github/connect?next=/home") == {*scopes.BASE, "repo"}  # nothing taken away
    assert asked_for(client, "/auth/github/connect?next=/home&feature=code_scanning") == {*scopes.BASE, "repo", "security_events"}
    client.portal.call(sql, "update users set github_scopes = 'read:user,user:email,repo,security_events' where id = :u", {"u": uid})
    assert asked_for(client, "/auth/github/connect?next=/home") == {*scopes.BASE, "repo", "security_events"}  # nothing taken away
    r = client.get("/auth/github/connect?next=/home&feature=everything", follow_redirects=False)
    assert "link_error=unknown_feature" in r.headers["location"]
