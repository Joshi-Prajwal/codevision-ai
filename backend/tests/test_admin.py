"""The admin panel's API (app.admin): only accounts in ADMIN_EMAILS may use any of it (403 otherwise, 401 signed out), every
change and every opened report is audited, notes and replies are masked, a reply is previewed and then sent through a fake
SMTP server, per-account limit overrides take effect on the usage limits, and every list is paginated."""

import base64
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from conftest import FRONT, sign_in, sql
from fake_smtp import FakeSMTP
from test_feedback import GH_TOKEN, _b64, _png

from app import admin, limits
from app.config import settings

BOSS = "boss@example.test"


def _account(client, who: str, email: str | None = None) -> uuid.UUID:
    uid = uuid.UUID(sign_in(client, who))
    if email:
        client.portal.call(sql, "update users set email = :e where id = :u", {"e": email, "u": uid})
    return uid


@pytest.fixture
def admins(monkeypatch):
    monkeypatch.setattr(settings, "admin_emails", f"other@example.test, {BOSS.upper()}")


def _report(client, uid, **cols) -> uuid.UUID:
    values = {"type": "bug", "status": "new", "description": "Blank page", "email": "maya@example.test", **cols}
    return client.portal.call(
        sql,
        "insert into feedback (id, user_id, type, status, description, email, created_at) values (gen_random_uuid(), :u, :type, :status, :description, :email, coalesce(cast(:at as timestamptz), now())) returning id",
        {"u": uid, "at": cols.get("at"), **values},
    )


ENDPOINTS = [
    ("get", "/admin/feedback", None),
    ("get", "/admin/feedback/{id}", None),
    ("patch", "/admin/feedback/{id}", {"status": "done"}),
    ("post", "/admin/feedback/{id}/notes", {"text": "x"}),
    ("post", "/admin/feedback/{id}/reply/preview", {"text": "x"}),
    ("post", "/admin/feedback/{id}/reply", {"text": "x"}),
    ("get", "/admin/users", None),
    ("put", "/admin/users/{user}/limits", {"scan_5h": 1, "reason": "x"}),
    ("get", "/admin/audit", None),
]


def _call(client, method, path, body):
    return getattr(client, method)(path, headers=FRONT, **({"json": body} if body is not None else {}))


def test_every_admin_endpoint_refuses_anyone_not_in_the_allowlist(client, admins):
    sender = _account(client, "adm-sender", "maya@example.test")
    fid = _report(client, sender)
    # Signed in, but not an admin: 403 everywhere, and nothing changed.
    _account(client, "adm-nobody", "nobody@example.test")
    assert client.get("/auth/me").json()["admin"] is False
    for method, path, body in ENDPOINTS:
        r = _call(client, method, path.format(id=fid, user=sender), body)
        assert r.status_code == 403, (method, path, r.status_code)
    assert client.portal.call(sql, "select status from feedback where id = :i", {"i": fid}) == "new"
    assert client.portal.call(sql, "select count(*) from usage_limit_overrides where user_id = :u", {"u": sender}) == 0
    # An account without a verified email can't be an admin by any name.
    _account(client, "adm-no-email")
    assert all(_call(client, m, p.format(id=fid, user=sender), b).status_code == 403 for m, p, b in ENDPOINTS)
    client.cookies.clear()
    assert all(_call(client, m, p.format(id=fid, user=sender), b).status_code == 401 for m, p, b in ENDPOINTS)


def test_the_allowlist_is_matched_on_the_verified_email_case_insensitively(client, admins, monkeypatch):
    _account(client, "adm-boss", BOSS)
    assert client.get("/auth/me").json()["admin"] is True
    assert client.get("/admin/feedback").status_code == 200
    monkeypatch.setattr(settings, "admin_emails", "")
    assert client.get("/admin/feedback").status_code == 403 and client.get("/auth/me").json()["admin"] is False


def test_feedback_list_filters_searches_and_pages(client, admins):
    sender = _account(client, "adm-list-sender", "list@example.test")
    old = datetime.now(UTC) - timedelta(days=1)
    for i in range(admin.PER_PAGE + 2):
        _report(client, sender, description=f"Report {i}", at=old + timedelta(minutes=i))
    _report(client, sender, type="feature", status="planned", description="Please add dark PDFs")
    _account(client, "adm-list-boss", BOSS)
    first = client.get("/admin/feedback").json()
    assert first["perPage"] == admin.PER_PAGE and first["total"] >= admin.PER_PAGE + 3 and len(first["items"]) == admin.PER_PAGE
    assert first["items"][0]["excerpt"] == "Please add dark PDFs"  # newest first
    later = client.get("/admin/feedback", params={"page": 2, "q": "Report "}).json()
    assert later["total"] == admin.PER_PAGE + 2 and len(later["items"]) == 2 and later["pages"] == 2
    planned = client.get("/admin/feedback", params={"type": "feature", "status": "planned", "q": "dark pdf"}).json()
    assert [i["excerpt"] for i in planned["items"]] == ["Please add dark PDFs"]
    assert client.get("/admin/feedback", params={"q": "%"}).status_code == 200  # a wildcard is just text


def test_opening_a_report_shows_everything_and_is_audited(client, admins):
    sender = _account(client, "adm-detail-sender", "detail@example.test")
    client.cookies.clear()
    sign = _account(client, "adm-detail-sender2", "detail2@example.test")
    fid = client.post("/feedback", json={"type": "bug", "description": "Broken", "steps": "1. Click", "attachments": [{"data": _b64(_png())}], "diagnostics": {"page": "/home"}}, headers=FRONT).json()["id"]
    boss = _account(client, "adm-detail-boss", BOSS)
    d = client.get(f"/admin/feedback/{fid}").json()
    assert (d["description"], d["steps"], d["diagnostics"]["page"], d["email"], d["user"]["id"]) == ("Broken", "1. Click", "/home", "detail2@example.test", str(sign))
    assert d["attachments"][0]["contentType"] == "image/png" and base64.b64decode(d["attachments"][0]["dataUrl"].split(",", 1)[1])[:4] == b"\x89PNG"
    assert d["emailEnabled"] is False and d["canReply"] is False
    assert client.portal.call(sql, "select count(*) from audit_log where action = 'admin.feedback.view' and user_id = :u and target_id = :t", {"u": boss, "t": fid}) == 1
    assert client.get(f"/admin/feedback/{uuid.uuid4()}").status_code == 404
    assert sender


def test_status_changes_and_notes_are_saved_masked_and_audited(client, admins):
    sender = _account(client, "adm-status-sender", "s@example.test")
    fid = _report(client, sender)
    boss = _account(client, "adm-status-boss", BOSS)
    r = client.patch(f"/admin/feedback/{fid}", json={"status": "in_review"}, headers=FRONT)
    assert r.status_code == 200 and r.json()["status"] == "in_review"
    assert client.patch(f"/admin/feedback/{fid}", json={"status": "archived"}, headers=FRONT).status_code == 422
    assert client.patch(f"/admin/feedback/{fid}", json={"status": "done"}).status_code == 403  # no Origin: refused
    r = client.post(f"/admin/feedback/{fid}/notes", json={"text": f"Repro'd with {GH_TOKEN}"}, headers=FRONT)
    assert r.status_code == 201 and r.json()["notes"][0]["kind"] == "note" and GH_TOKEN not in r.json()["notes"][0]["text"]
    assert r.json()["notes"][0]["author"] == "adm-status-boss"
    assert client.post(f"/admin/feedback/{fid}/notes", json={"text": "   "}, headers=FRONT).status_code == 422
    actions = client.portal.call(sql, "select string_agg(action || ':' || coalesce(detail->>'before', '') || '>' || coalesce(detail->>'after', ''), ',' order by id) from audit_log where user_id = :u and target_id = :t", {"u": boss, "t": str(fid)})
    assert actions == "admin.feedback.status:new>in_review,admin.feedback.note:>"


def test_a_reply_is_previewed_then_sent_by_email_and_kept(client, admins, monkeypatch):
    sender = _account(client, "adm-reply-sender", "reply@example.test")
    fid = _report(client, sender, description="My export failed", email="reply@example.test")
    boss = _account(client, "adm-reply-boss", BOSS)
    # Without SMTP: the preview says it can't be sent, and sending refuses honestly.
    p = client.post(f"/admin/feedback/{fid}/reply/preview", json={"text": "Fixed in 1.5."}, headers=FRONT).json()
    assert p["to"] == "reply@example.test" and p["subject"] == "Re: your bug report" and "Fixed in 1.5." in p["body"] and p["canSend"] is False
    r = client.post(f"/admin/feedback/{fid}/reply", json={"text": "Fixed in 1.5."}, headers=FRONT)
    assert r.status_code == 409 and "Email isn't set up" in r.json()["detail"]

    fake = FakeSMTP()
    try:
        for name, value in {"smtp_host": "127.0.0.1", "smtp_port": fake.port, "smtp_from": "cv@example.test"}.items():
            monkeypatch.setattr(settings, name, value)
        assert client.post(f"/admin/feedback/{fid}/reply/preview", json={"text": "x"}, headers=FRONT).json()["canSend"] is True
        assert fake.messages == []  # a preview sends nothing
        r = client.post(f"/admin/feedback/{fid}/reply", json={"text": f"Fixed in 1.5. {GH_TOKEN}"}, headers=FRONT)
        assert r.status_code == 200 and r.json()["notes"][-1]["kind"] == "reply"
        assert [m["To"] for m in fake.messages] == ["reply@example.test"] and fake.messages[0]["Subject"] == "Re: your bug report"
        sent = fake.messages[0].get_payload(decode=True).decode()
        assert "Fixed in 1.5." in sent and "My export failed" in sent and GH_TOKEN not in sent
        fake.fail_next = 10
        r = client.post(f"/admin/feedback/{fid}/reply", json={"text": "again"}, headers=FRONT)
        assert r.status_code == 502 and "Nothing was sent" in r.json()["detail"]
    finally:
        fake.close()
    actions = client.portal.call(sql, "select string_agg(action, ',' order by id) from audit_log where user_id = :u and target_id = :t", {"u": boss, "t": str(fid)})
    assert actions == "admin.feedback.reply,admin.feedback.reply.failed"


def test_users_list_sign_in_methods_usage_and_overrides_that_take_effect(client, admins):
    target = _account(client, "adm-user-target", "target@example.test")
    client.portal.call(sql, "insert into user_identities (id, user_id, provider, provider_user_id, email, email_verified) values (gen_random_uuid(), :u, 'github', 'gh-adm-1', 'target@example.test', true)", {"u": target})
    client.portal.call(sql, "insert into token_ledger (user_id, lane, tokens, at) values (:u, 'scan', 5000, now() - interval '1 hour')", {"u": target})
    boss = _account(client, "adm-user-boss", BOSS)
    users = client.get("/admin/users", params={"q": "adm-user-target"}).json()
    assert users["total"] == 1 and users["defaults"] == limits.defaults()
    u = users["items"][0]
    assert u["signInMethods"] == ["github", "google"] and u["email"] == "target@example.test" and u["override"] is None and u["lastActive"]
    scan5 = u["usage"]["lanes"][0]["windows"][0]
    assert scan5["used"] == 5000 and scan5["limit"] == settings.usage_limit_scan_5h
    assert "token" not in str(u).lower().replace("tokens", "")  # never a GitHub token or a session

    assert client.put(f"/admin/users/{target}/limits", json={"scan_5h": 5000, "reason": " "}, headers=FRONT).status_code == 422
    r = client.put(f"/admin/users/{target}/limits", json={"scan_5h": 5000, "reason": "Abuse report #12"}, headers=FRONT)
    assert r.status_code == 200 and r.json()["override"]["scan_5h"] == 5000 and r.json()["override"]["reason"] == "Abuse report #12"
    assert r.json()["usage"]["lanes"][0]["windows"][0]["percentRemaining"] == 0.0
    with pytest.raises(limits.Exhausted):  # the override takes effect on the next model call
        client.portal.call(limits.reserve, target, "scan", 10)
    r = client.put(f"/admin/users/{target}/limits", json={"reason": "Back to the default"}, headers=FRONT)
    assert r.json()["override"] is None and client.portal.call(limits.reserve, target, "scan", 10) is not None
    detail = client.portal.call(sql, "select string_agg(detail->>'scan_5h' || '|' || (detail->>'reason'), ',' order by id) from audit_log where action = 'admin.limits.set' and user_id = :u and detail->>'scan_5h' is not null", {"u": boss})
    assert detail == "5000|Abuse report #12"
    assert client.put(f"/admin/users/{uuid.uuid4()}/limits", json={"reason": "x"}, headers=FRONT).status_code == 404


def test_the_audit_log_is_filtered_and_paged_read_only(client, admins):
    sender = _account(client, "adm-audit-sender", "a@example.test")
    fid = _report(client, sender)
    boss = _account(client, "adm-audit-boss", BOSS)
    for status in ("in_review", "planned", "done"):
        client.patch(f"/admin/feedback/{fid}", json={"status": status}, headers=FRONT)
    log = client.get("/admin/audit", params={"action": "admin.feedback.status", "user": str(boss)}).json()
    assert [i["detail"]["after"] for i in log["items"]] == ["done", "planned", "in_review"] and log["total"] == 3
    assert all(i["targetId"] == str(fid) and i["requestId"] for i in log["items"])
    assert client.get("/admin/audit", params={"action": "admin.%"}).json()["total"] == 0  # a prefix, not a pattern
    assert client.get("/admin/audit", params={"target": str(fid)}).json()["total"] == 3
    assert client.post("/admin/audit", headers=FRONT).status_code == 405 and client.delete("/admin/audit", headers=FRONT).status_code == 405
