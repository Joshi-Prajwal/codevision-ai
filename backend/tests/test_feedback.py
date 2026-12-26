"""Feedback and bug reports (app.feedback, app.mail): validation and size limits, secret masking on every text field and in the
diagnostics, screenshots re-encoded without metadata, a rate limit per account, an audit entry, and email through a fake SMTP
server only when SMTP is set up (none without it)."""

import base64
import io
import uuid

import pytest
from conftest import FRONT, sign_in, sql
from fake_smtp import FakeSMTP
from PIL import Image
from PIL.PngImagePlugin import PngInfo

from app import events, feedback, mail
from app.config import settings

GH_TOKEN = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"
JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"


def _png(meta: bool = True, size=(32, 20)) -> bytes:
    info = PngInfo()
    if meta:
        info.add_text("Author", "Someone at 51.5N 0.1W")
    out = io.BytesIO()
    Image.new("RGB", size, (200, 30, 30)).save(out, "PNG", pnginfo=info)
    return out.getvalue()


def _jpeg_with_exif() -> bytes:
    exif = Image.Exif()
    exif[0x010E] = "taken at home"  # ImageDescription
    exif[0x0110] = "Phone X"  # Model
    out = io.BytesIO()
    Image.new("RGB", (40, 30), (10, 120, 200)).save(out, "JPEG", exif=exif.tobytes())
    return out.getvalue()


def _b64(raw: bytes, mime: str = "image/png") -> str:
    return f"data:{mime};base64," + base64.b64encode(raw).decode()


def _send(client, **body):
    return client.post("/feedback", json={"type": "bug", "description": "The page went blank.", **body}, headers=FRONT)


def _user(client, who: str, email: str | None = None) -> uuid.UUID:
    uid = uuid.UUID(sign_in(client, who))
    if email:
        client.portal.call(sql, "update users set email = :e where id = :u", {"e": email, "u": uid})
    return uid


@pytest.fixture
def smtp(monkeypatch):
    fake = FakeSMTP()
    for name, value in {"smtp_host": "127.0.0.1", "smtp_port": fake.port, "smtp_user": "mailer", "smtp_password": "fake-password", "smtp_from": "CodeVision <cv@example.test>", "feedback_admin_email": "admin@example.test"}.items():
        monkeypatch.setattr(settings, name, value)
    events.mail_queue().empty()
    yield fake
    events.mail_queue().empty()
    fake.close()


# ── Validation and limits ─────────────────────────────────────────────────────


def test_a_description_is_required_and_every_field_has_a_limit(client):
    _user(client, "fb-validate")
    assert _send(client, description="   ").status_code == 422
    assert _send(client, type="praise").status_code == 422
    assert _send(client, description="x" * (feedback.MAX_TEXT + 1)).status_code == 422
    assert _send(client, attachments=[{"data": _b64(_png())}] * 3).status_code == 422  # at most two
    assert _send(client, diagnostics={"errors": ["e"] * 21}).status_code == 422
    assert client.post("/feedback", json={"type": "bug", "description": "x"}).status_code == 403  # no Origin: refused (CSRF)
    client.cookies.clear()
    assert _send(client).status_code == 401


def test_a_report_is_stored_with_its_type_steps_and_the_accounts_email(client):
    uid = _user(client, "fb-store", "maya@example.test")
    r = _send(client, steps="1. Open Settings\n2. Click Usage")
    assert r.status_code == 201 and r.json()["status"] == "new" and r.json()["email"] == "not_configured"
    row = client.portal.call(sql, "select type || '|' || status || '|' || steps || '|' || email from feedback where user_id = :u", {"u": uid})
    assert row == "bug|new|1. Open Settings\n2. Click Usage|maya@example.test"
    # Steps belong to bug reports only.
    _send(client, type="feature", description="Dark mode for the PDF.", steps="ignored")
    assert client.portal.call(sql, "select count(*) from feedback where user_id = :u and type = 'feature' and steps is null", {"u": uid}) == 1


def test_every_text_field_and_the_diagnostics_are_masked(client):
    uid = _user(client, "fb-mask")
    r = _send(
        client,
        description=f"It failed with token {GH_TOKEN} and Authorization: Bearer abcdefghijklmnop1234",
        steps=f"Pasted my cookie: cv_session=topsecretvalue123 then {JWT}",
        diagnostics={
            "appVersion": "1.4.0", "browser": "Chrome 140", "page": "/auth/callback?code=oauth-code-123&state=s#frag",
            "time": "2026-10-29T10:00:00Z", "errors": [f"GET /repos failed: password=hunter2 {GH_TOKEN}"],
            "requestIds": ["7F3A:21C0:4B9E", "not a request id; drop me", "a" * 65], "cookies": "cv_session=leak",
        },
    )
    assert r.status_code == 201
    text = client.portal.call(sql, "select description || ' ' || steps || ' ' || diagnostics::text from feedback where user_id = :u", {"u": uid})
    for secret in (GH_TOKEN, "abcdefghijklmnop1234", "topsecretvalue123", JWT, "hunter2", "oauth-code-123", "cv_session=leak"):
        assert secret not in text
    diag = client.portal.call(sql, "select diagnostics::text from feedback where user_id = :u", {"u": uid})
    assert '"page": "/auth/callback"' in diag and '"requestIds": ["7F3A:21C0:4B9E"]' in diag and "cookies" not in diag


# ── Screenshots ───────────────────────────────────────────────────────────────


def test_screenshots_are_re_encoded_without_their_metadata(client):
    uid = _user(client, "fb-images")
    png, jpeg = _png(), _jpeg_with_exif()
    assert Image.open(io.BytesIO(png)).info.get("Author") and Image.open(io.BytesIO(jpeg)).getexif()
    assert _send(client, attachments=[{"name": "a.png", "data": _b64(png)}, {"name": "b.jpg", "data": _b64(jpeg, "image/jpeg")}]).status_code == 201

    async def stored():
        from app.db import engine
        from sqlalchemy import text

        async with engine.connect() as conn:
            return (await conn.execute(text("select a.content_type, a.data, a.width, a.height, a.size from feedback_attachments a join feedback f on f.id = a.feedback_id where f.user_id = :u order by a.content_type desc"), {"u": uid})).all()

    rows = client.portal.call(stored)
    assert [(r[0], r[2], r[3]) for r in rows] == [("image/png", 32, 20), ("image/jpeg", 40, 30)]
    again_png, again_jpeg = (Image.open(io.BytesIO(bytes(r[1]))) for r in rows)
    assert "Author" not in again_png.info and not again_png.text
    assert not again_jpeg.getexif() and b"taken at home" not in bytes(rows[1][1]) and rows[0][4] == len(bytes(rows[0][1]))


def test_only_real_png_jpeg_or_webp_under_5_mb_is_accepted(client):
    _user(client, "fb-image-kinds")
    gif = io.BytesIO()
    Image.new("RGB", (4, 4)).save(gif, "GIF")
    r = _send(client, attachments=[{"name": "x.png", "data": _b64(gif.getvalue())}])
    assert r.status_code == 422 and "PNG, JPEG or WebP" in r.json()["detail"]
    assert _send(client, attachments=[{"name": "x.png", "data": _b64(b"<?php echo 'not an image'; ?>")}]).status_code == 422
    assert _send(client, attachments=[{"data": "not base64 at all!!"}]).status_code == 422
    big = _b64(b"\x89PNG" + b"0" * (feedback.MAX_IMAGE_BYTES + 10))
    r = _send(client, attachments=[{"data": big}])
    assert r.status_code == 422 and "5 MB" in r.json()["detail"]
    webp = io.BytesIO()
    Image.new("RGB", (8, 8)).save(webp, "WEBP")
    assert _send(client, attachments=[{"data": _b64(webp.getvalue(), "image/webp")}]).status_code == 201


def test_an_image_too_large_in_pixels_is_refused_before_it_is_decoded(client, monkeypatch):
    _user(client, "fb-pixels")
    monkeypatch.setattr(feedback, "MAX_PIXELS", 100)
    r = _send(client, attachments=[{"data": _b64(_png(size=(20, 20)))}])
    assert r.status_code == 422 and "too large in pixels" in r.json()["detail"]


# ── Rate limit and audit ──────────────────────────────────────────────────────


def test_at_most_five_reports_an_hour_per_account(client):
    _user(client, "fb-rate")
    for _ in range(feedback.PER_HOUR):
        assert _send(client).status_code == 201
    r = _send(client)
    assert r.status_code == 429 and r.json()["detail"].startswith("You've sent 5 reports in the last hour. You can send another at ")
    _user(client, "fb-rate-other")  # someone else is not limited by it
    assert _send(client).status_code == 201


def test_each_report_is_audited_with_ids_and_counts_only(client):
    uid = _user(client, "fb-audit")
    fid = _send(client, description=f"secret {GH_TOKEN}", attachments=[{"data": _b64(_png())}], diagnostics={"page": "/home"}).json()["id"]
    detail = client.portal.call(sql, "select detail::text from audit_log where action = 'feedback.create' and target_id = :t and user_id = :u", {"t": fid, "u": uid})
    assert '"attachments": 1' in detail and '"diagnostics": true' in detail and '"type": "bug"' in detail
    assert "secret" not in detail and GH_TOKEN not in detail


# ── Email ─────────────────────────────────────────────────────────────────────


def test_without_smtp_nothing_is_queued_or_sent_and_the_form_is_told(client, monkeypatch):
    monkeypatch.setattr(settings, "smtp_host", "")
    fake = FakeSMTP()
    try:
        _user(client, "fb-no-smtp", "no-smtp@example.test")
        events.mail_queue().empty()
        assert client.get("/feedback/info").json()["emailEnabled"] is False
        r = _send(client)
        assert r.json()["email"] == "not_configured" and events.mail_queue().count == 0 and fake.messages == []
        assert mail.deliver_feedback(r.json()["id"]) == "not_configured"
    finally:
        fake.close()


def test_with_smtp_the_admin_and_the_sender_get_an_email_from_the_worker(client, smtp):
    _user(client, "fb-smtp", "maya@example.test")
    info = client.get("/feedback/info").json()
    assert info["emailEnabled"] is True and info["email"] == "maya@example.test" and info["admin"] is False
    r = _send(client, description=f"Export failed {GH_TOKEN}\nBcc: someone@else.test", attachments=[{"data": _b64(_png())}], diagnostics={"page": "/history"})
    fid = r.json()["id"]
    assert r.json()["email"] == "queued" and events.mail_queue().job_ids  # waits for the worker
    assert smtp.messages == []
    assert mail.deliver_feedback(fid, sleep=lambda s: None) == "sent"
    assert [m["To"] for m in smtp.messages] == ["admin@example.test", "maya@example.test"] and smtp.logins == 2
    admin, confirm = (m.get_payload(decode=True).decode() for m in smtp.messages)
    assert f"/admin?feedback={fid}" in admin and "Export failed" in admin and GH_TOKEN not in admin
    # The description's line break can't add a header: the subject is one (folded) header, and there is no Bcc.
    assert smtp.messages[0]["Subject"].startswith("New bug report: Export failed") and smtp.messages[0]["Bcc"] is None and smtp.recipients[0] == ["admin@example.test"]
    assert "Thanks for your bug report" in confirm and smtp.recipients[1] == ["maya@example.test"]
    assert all(not m.is_multipart() for m in smtp.messages)  # no screenshot, no diagnostics: the masked text only
    assert "/history" not in admin
    assert client.portal.call(sql, "select email_status from feedback where id = :i", {"i": uuid.UUID(fid)}) == "sent"


def test_a_failed_send_is_retried_and_one_that_keeps_failing_is_marked_failed(client, smtp):
    _user(client, "fb-retry", "retry@example.test")
    fid = _send(client).json()["id"]
    waits = []
    smtp.fail_next = 2
    assert mail.deliver_feedback(fid, sleep=waits.append) == "sent" and waits == [5, 30]
    smtp.messages.clear()
    smtp.fail_next = 100
    assert mail.deliver_feedback(fid, sleep=lambda s: None) == "failed" and smtp.messages == []
    assert client.portal.call(sql, "select email_status from feedback where id = :i", {"i": uuid.UUID(fid)}) == "failed"
