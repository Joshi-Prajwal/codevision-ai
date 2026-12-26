"""Sessions end when they should, the audit log only grows, scans have caps, the kill switch stops things, nothing outlives its
retention, and the approval of a commit covers its message."""

import asyncio
import hashlib
import secrets
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from ai_helpers import TOKEN, build_world, use_github
from conftest import FRONT, PUBLIC, github_mock, sign_in, sql
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from app import auth, events, github, killswitch, repos, retention
from app.config import settings
from app.db import engine

# ── Sessions ──────────────────────────────────────────────────────────────────


def fresh_session(client, uid: str, lifetime: timedelta = timedelta(hours=1), seen: timedelta = timedelta(0)) -> str:
    token = secrets.token_urlsafe(16)
    now = datetime.now(UTC)
    client.portal.call(
        sql,
        "insert into sessions (id, user_id, expires_at, last_seen_at) values (:h, :u, :until, :seen)",
        {"h": hashlib.sha256(token.encode()).hexdigest(), "u": uid, "until": now + lifetime, "seen": now - seen},
    )
    return token


def test_a_session_idle_too_long_is_refused_and_an_active_one_is_kept_alive(client):
    uid = sign_in(client, "sess-idle")
    assert client.get("/auth/me").status_code == 200
    client.cookies.set("cv_session", fresh_session(client, uid, seen=auth.SESSION_IDLE + timedelta(days=1)))
    assert client.get("/auth/me").status_code == 401
    active = fresh_session(client, uid, seen=auth.SESSION_IDLE - timedelta(days=1))
    client.cookies.set("cv_session", active)
    assert client.get("/auth/me").status_code == 200
    seen = client.portal.call(sql, "select extract(epoch from now() - last_seen_at) from sessions where id = :h", {"h": hashlib.sha256(active.encode()).hexdigest()})
    assert seen < 60  # using it moved the idle limit


def test_a_session_past_its_absolute_limit_is_refused_however_active(client):
    uid = sign_in(client, "sess-abs")
    client.cookies.set("cv_session", fresh_session(client, uid, lifetime=timedelta(seconds=-1)))
    assert client.get("/auth/me").status_code == 401


def test_signing_in_replaces_a_planted_session(client, monkeypatch):
    """Session fixation: a cookie set before sign-in is not what the browser ends up with."""
    uid = sign_in(client, "sess-fix")
    planted = client.cookies.get("cv_session")

    async def make():
        from starlette.responses import Response

        from app.db import SessionLocal

        async with SessionLocal() as db:
            response = Response()
            await auth._start_session(db, uuid.UUID(uid), response, planted)
            return response.headers["set-cookie"]

    cookie = client.portal.call(make)
    assert planted not in cookie and "httponly" in cookie.lower() and "samesite=lax" in cookie.lower() and "path=/" in cookie.lower()
    assert client.get("/auth/me").status_code == 401  # the planted one is gone
    new = cookie.split("=", 1)[1].split(";", 1)[0]
    assert len(new) >= 43  # 256 bits, url-safe
    assert client.portal.call(sql, "select count(*) from sessions where id = :h", {"h": hashlib.sha256(new.encode()).hexdigest()}) == 1
    assert client.portal.call(sql, "select count(*) from sessions where id = :h", {"h": new}) == 0  # only the hash is stored


def test_logout_ends_it_on_the_server_and_is_audited(client):
    uid = sign_in(client, "sess-out")
    token = client.cookies.get("cv_session")
    assert client.post("/auth/logout", headers=FRONT).status_code == 204
    client.cookies.set("cv_session", token)  # someone kept a copy of the cookie
    assert client.get("/auth/me").status_code == 401
    assert client.portal.call(sql, "select count(*) from audit_log where user_id = :u and action = 'auth.logout'", {"u": uid}) == 1


def test_logout_everywhere_ends_every_session(client):
    uid = sign_in(client, "sess-all")
    other = fresh_session(client, uid)
    assert client.post("/auth/logout-everywhere", headers=FRONT).status_code == 204
    client.cookies.set("cv_session", other)
    assert client.get("/auth/me").status_code == 401


def test_disconnecting_github_ends_the_other_sessions(client):
    uid = sign_in(client, "sess-gh", gh_token=TOKEN, scopes="repo")
    client.portal.call(sql, "insert into user_identities (id, user_id, provider, provider_user_id) values (gen_random_uuid(), :u, 'github', 'x1'), (gen_random_uuid(), :u, 'google', 'x2')", {"u": uid})
    me = client.cookies.get("cv_session")
    other = fresh_session(client, uid)
    assert client.delete("/auth/identities/github", headers=FRONT).status_code == 200
    assert client.get("/auth/me").status_code == 200
    client.cookies.set("cv_session", other)
    assert client.get("/auth/me").status_code == 401
    client.cookies.set("cv_session", me)
    assert client.portal.call(sql, "select github_token_encrypted is null from users where id = :u", {"u": uid}) is True


def test_a_failed_sign_in_says_nothing_and_is_audited(client, monkeypatch):
    class Refused:
        async def authorize_access_token(self, request):
            raise auth.OAuthError(description="bad_verification_code for gho_0123456789abcdef0123")

    monkeypatch.setattr(auth.oauth, "create_client", lambda name: Refused())
    before = client.portal.call(sql, "select count(*) from audit_log where action = 'auth.login.failed'")
    r = client.get("/auth/github/callback", params={"code": "abc", "state": "def"}, follow_redirects=False)
    assert r.status_code == 302 and r.headers["location"] == f"{settings.frontend_url}/login?error=github"
    assert client.portal.call(sql, "select count(*) from audit_log where action = 'auth.login.failed'") == before + 1


def test_an_error_parameter_from_the_provider_goes_nowhere(client):
    r = client.get("/auth/github/callback", params={"error": "<script>alert(1)</script>", "error_description": "x"}, follow_redirects=False)
    assert r.status_code == 302 and "script" not in r.headers["location"]


def test_a_callback_without_the_browsers_state_is_refused(client, monkeypatch):
    monkeypatch.setattr(settings, "github_client_id", "id")
    r = client.get("/auth/github/callback", params={"code": "stolen", "state": "forged"}, follow_redirects=False)
    assert r.status_code == 302 and "error=github" in r.headers["location"] and "cv_session" not in r.headers.get("set-cookie", "")


@pytest.mark.parametrize("target", ["https://evil.example", "//evil.example", "/\\evil.example", "javascript:alert(1)", "/ok\r\nSet-Cookie: x=1", "http:evil.example", "\\\\evil.example"])
def test_the_return_path_never_leaves_the_app(target):
    assert auth._local_path(target) == "/home"
    assert auth._back(auth._local_path(target)).headers["location"].startswith(settings.frontend_url + "/")


def test_an_unverified_email_never_becomes_an_account_email_or_an_admin(client, monkeypatch):
    monkeypatch.setattr(settings, "admin_emails", "boss@example.test")

    async def run():
        from app.db import SessionLocal

        async with SessionLocal() as db:
            profile = {"provider_user_id": "test-repos-unverified", "name": "Mallory", "email": "boss@example.test", "email_verified": False, "avatar_url": None}
            user, linked = await auth.sign_in_account(db, "google", profile)
            await db.commit()
            return user.email, linked, auth.is_admin(user)

    assert client.portal.call(run) == (None, None, False)


def test_no_token_is_ever_returned(client):
    uid = sign_in(client, "sess-tok", gh_token=TOKEN, scopes="repo")
    for path in ("/auth/me", "/auth/identities", "/account/export", "/github/permissions"):
        assert TOKEN not in client.get(path).text, path
    raw = client.portal.call(sql, "select github_token_encrypted from users where id = :u", {"u": uid})
    assert TOKEN.encode() not in bytes(raw)  # encrypted at rest


# ── The audit log ─────────────────────────────────────────────────────────────


def test_the_audit_log_refuses_update_and_delete(client):
    uid = sign_in(client, "audit-one")
    row = client.portal.call(sql, "insert into audit_log (user_id, action) values (:u, 'test.row') returning id", {"u": uid})
    for statement in ("update audit_log set action = 'changed' where id = :i", "delete from audit_log where id = :i"):
        with pytest.raises(DBAPIError, match="append-only"):
            client.portal.call(sql, statement, {"i": row})
    assert client.portal.call(sql, "select action from audit_log where id = :i", {"i": row}) == "test.row"

    async def purge():
        async with engine.begin() as conn:
            await conn.execute(text("select set_config('codevision.audit_maintenance', 'on', true)"))
            await conn.execute(text("delete from audit_log where id = :i"), {"i": row})

    client.portal.call(purge)
    assert client.portal.call(sql, "select count(*) from audit_log where id = :i", {"i": row}) == 0


def test_the_maintenance_permission_ends_with_its_transaction(client):
    uid = sign_in(client, "audit-two")
    row = client.portal.call(sql, "insert into audit_log (user_id, action) values (:u, 'test.row') returning id", {"u": uid})

    async def one():
        async with engine.begin() as conn:
            await conn.execute(text("select set_config('codevision.audit_maintenance', 'on', true)"))

    client.portal.call(one)
    with pytest.raises(DBAPIError, match="append-only"):
        client.portal.call(sql, "delete from audit_log where id = :i", {"i": row})
    client.portal.call(purge_row, row)


async def purge_row(row: int) -> None:
    async with engine.begin() as conn:
        await conn.execute(text("select set_config('codevision.audit_maintenance', 'on', true)"))
        await conn.execute(text("delete from audit_log where id = :i"), {"i": row})


def test_no_route_can_change_the_audit_log():
    from app.main import app

    paths = [inner.path for r in app.routes for inner in getattr(getattr(r, "original_router", None), "routes", [r]) if "audit" in inner.path]
    methods = [m for r in app.routes for inner in getattr(getattr(r, "original_router", None), "routes", [r]) if "audit" in inner.path for m in getattr(inner, "methods", [])]
    assert paths and set(methods) <= {"GET", "HEAD"}


def test_deleting_an_account_still_works_with_the_trigger(client):
    uid = sign_in(client, "audit-del")
    client.portal.call(sql, "insert into audit_log (user_id, action) values (:u, 'repo.delete')", {"u": uid})
    assert client.delete("/account", headers={**FRONT, "X-Confirm-Delete": f"delete-account:{uid}"}).status_code == 204
    actions = client.portal.call(sql, "select string_agg(action, ',') from audit_log where user_id = :u", {"u": uid})
    assert actions == "account.delete"
    assert client.portal.call(sql, "select count(*) from sessions where user_id = :u", {"u": uid}) == 0
    assert client.portal.call(sql, "select count(*) from users where id = :u", {"u": uid}) == 0


# ── Scan caps ─────────────────────────────────────────────────────────────────


def public_repo(client, monkeypatch, name: str = "tiny"):
    transport, _ = github_mock({f"/repos/octo/{name}": (200, {**PUBLIC, "name": name}, {})})
    monkeypatch.setattr(github, "transport", transport)
    return client.post("/repos", json={"owner": "octo", "name": name, "branch": "main", "source": "pasted", "engines": ["review"], "consent": True}, headers=FRONT)


def test_one_account_runs_one_scan_at_a_time(client, monkeypatch):
    monkeypatch.setattr(settings, "scans_concurrent_per_user", 1)
    sign_in(client, "cap-one")
    assert public_repo(client, monkeypatch, "first").status_code == 201
    r = public_repo(client, monkeypatch, "second")
    assert r.status_code == 429 and r.headers["retry-after"] and "already have a scan" in r.json()["detail"]


def test_scans_per_day_are_capped(client, monkeypatch):
    monkeypatch.setattr(settings, "scans_per_user_per_day", 1)
    uid = sign_in(client, "cap-day")
    assert public_repo(client, monkeypatch, "first").status_code == 201
    client.portal.call(sql, "update scan_jobs set status = 'done' where user_id = :u", {"u": uid})
    r = public_repo(client, monkeypatch, "second")
    assert r.status_code == 429 and "24 hours" in r.json()["detail"]


def test_the_server_has_a_global_cap(client, monkeypatch):
    monkeypatch.setattr(settings, "scans_global_queue", 0)
    sign_in(client, "cap-all")
    assert public_repo(client, monkeypatch).status_code == 503


def test_the_security_engine_is_off_in_production_for_accounts_not_listed(client, monkeypatch):
    uid = sign_in(client, "cap-sec")
    user = type("U", (), {"email": "someone@example.test"})()
    assert repos.security_engine_allowed(user) is True  # a developer's machine
    monkeypatch.setattr(type(settings), "production", property(lambda s: True))
    monkeypatch.setattr(settings, "security_engine_allowed_emails", "")
    monkeypatch.setattr(settings, "admin_emails", "")
    assert repos.security_engine_allowed(user) is False
    with pytest.raises(Exception, match="turned off"):
        repos.allowed_engines(["security"], user)
    assert repos.allowed_engines(["review", "security"], user) == ["review"]
    monkeypatch.setattr(settings, "security_engine_allowed_emails", "Someone@Example.test")
    assert repos.security_engine_allowed(user) is True
    assert uid


# ── The kill switch ───────────────────────────────────────────────────────────


@pytest.fixture
def admin(client, monkeypatch):
    uid = sign_in(client, "kill-admin")
    client.portal.call(sql, "update users set email = 'kill@example.test' where id = :u", {"u": uid})
    monkeypatch.setattr(settings, "admin_emails", "kill@example.test")
    yield uid
    client.portal.call(killswitch.set_engaged, False)


def test_an_admin_switch_stops_scans_and_the_assistant_at_once_and_is_audited(client, monkeypatch, admin):
    r = client.put("/admin/kill-switch", json={"engaged": True, "reason": "keys may have leaked"}, headers=FRONT)
    assert r.status_code == 200 and r.json()["engaged"] is True
    assert client.get("/admin/kill-switch").json() == {"engaged": True, "fromEnvironment": False}
    stopped = public_repo(client, monkeypatch)
    assert stopped.status_code == 503 and stopped.json()["detail"] == killswitch.STOPPED
    assert client.portal.call(sql, "select count(*) from scan_jobs where user_id = :u", {"u": admin}) == 0

    async def model_call():
        from app import llm

        with pytest.raises(llm.Unavailable):
            await llm.complete([{"role": "user", "content": "hi"}])

    client.portal.call(model_call)
    client.put("/admin/kill-switch", json={"engaged": False, "reason": "rotated"}, headers=FRONT)
    assert public_repo(client, monkeypatch).status_code == 201
    audited = client.portal.call(sql, "select string_agg(detail->>'engaged', ',' order by id) from audit_log where user_id = :u and action = 'admin.kill_switch'", {"u": admin})
    assert audited == "true,false"


def test_the_environment_switch_wins(client, monkeypatch, admin):
    monkeypatch.setattr(settings, "kill_switch", True)
    r = client.put("/admin/kill-switch", json={"engaged": False, "reason": "try"}, headers=FRONT)
    assert r.json() == {"engaged": True, "fromEnvironment": True}
    assert public_repo(client, monkeypatch).status_code == 503


def test_a_normal_user_cant_touch_the_switch(client):
    sign_in(client, "kill-user")
    assert client.put("/admin/kill-switch", json={"engaged": True, "reason": "x"}, headers=FRONT).status_code == 403


def test_a_job_queued_before_the_switch_never_starts(client, monkeypatch):
    from app import pipeline

    uid = sign_in(client, "kill-job")
    assert public_repo(client, monkeypatch).status_code == 201
    job = client.portal.call(sql, "select id from scan_jobs where user_id = :u", {"u": uid})
    monkeypatch.setattr(pipeline.killswitch, "engaged_sync", lambda: True)
    asyncio.run(pipeline._run(job))
    assert client.portal.call(sql, "select status from scan_jobs where id = :j", {"j": job}) == "failed"


# ── Retention ─────────────────────────────────────────────────────────────────


def test_retention_removes_what_has_expired_and_nothing_else(client, tmp_path, monkeypatch):
    world = build_world(client, tmp_path, who="ret-one")
    keep = build_world(client, tmp_path, who="ret-two")
    monkeypatch.setattr(settings, "clones_dir", tmp_path / "clone")
    client.portal.call(sql, "update repositories set clone_path = :p where id = :r", {"p": str(settings.clones_dir / world.repo_id), "r": world.repo_id})
    (settings.clones_dir / world.repo_id).mkdir(parents=True)
    client.portal.call(sql, "update scan_jobs set queued_at = now() - interval '400 days' where id = :j", {"j": world.job_id})
    client.portal.call(sql, "insert into scan_logs (scan_job_id, channel, level, message, ts) values (:j, 'system', 'info', 'old', now() - interval '400 days'), (:k, 'system', 'info', 'new', now())", {"j": world.job_id, "k": keep.job_id})
    client.portal.call(sql, "insert into audit_log (user_id, action, ts) values (:u, 'old.row', now() - interval '800 days')", {"u": world.user_id})
    out = client.portal.call(retention.run)
    assert out["clones"] >= 1 and out["logs"] >= 1 and out["audit"] >= 1
    assert not (settings.clones_dir / world.repo_id).exists()
    assert client.portal.call(sql, "select clone_path from repositories where id = :r", {"r": world.repo_id}) is None
    assert client.portal.call(sql, "select count(*) from scan_logs where message = 'new' and scan_job_id = :k", {"k": keep.job_id}) == 1
    assert client.portal.call(sql, "select clone_path from repositories where id = :r", {"r": keep.repo_id}) is not None
    assert client.portal.call(sql, "select count(*) from findings where id = :f", {"f": world.finding_id}) == 1  # findings stay
    assert datetime.now(UTC) - timedelta(days=1) < datetime.now(UTC)


# ── The approval covers the message ───────────────────────────────────────────


def test_a_commit_message_changed_after_the_approval_is_refused(client, monkeypatch, tmp_path):
    gh = use_github(monkeypatch)
    world = build_world(client, tmp_path, who="wc-msg")
    text_now = client.get(f"/repos/{world.repo_id}/file", params={"path": "app.py"}).json()["content"]
    assert client.put(f"/repos/{world.repo_id}/working-copy/files", json={"path": "app.py", "content": text_now + "# changed\n"}, headers=FRONT).status_code == 200
    state = client.post(f"/repos/{world.repo_id}/working-copy/stage", json={"staged": True}, headers=FRONT).json()
    wc = state["id"]
    approval = client.post("/approvals", json={"kind": "working_copy", "targetId": wc, "message": "Approved text"}, headers=FRONT)
    assert approval.status_code == 201
    r = client.post(f"/repos/{world.repo_id}/working-copy/commit", json={"approvalId": approval.json()["approvalId"], "message": "Something else entirely"}, headers=FRONT)
    assert r.status_code == 403 and gh.prs == []
    approval = client.post("/approvals", json={"kind": "working_copy", "targetId": wc, "message": "Approved text"}, headers=FRONT)
    r = client.post(f"/repos/{world.repo_id}/working-copy/commit", json={"approvalId": approval.json()["approvalId"], "message": "Approved text"}, headers=FRONT)
    assert r.status_code == 200 and r.json()["result"] == "pr_opened"


def test_events_only_go_to_the_owners_channel():
    uid = uuid.uuid4()
    assert events.channel(uid) == f"cv:user:{uid}"
