"""Email for feedback, over SMTP (SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD, SMTP_FROM; FEEDBACK_ADMIN_EMAIL receives the
notifications). Without SMTP_HOST and SMTP_FROM nothing is sent: feedback is stored and shown in the admin panel only.

New feedback is sent from the worker (`deliver_feedback`, on the mail queue): a notification to the admin and a short
confirmation to the person who sent it, retried with backoff, and the outcome is written on the feedback row. An admin's reply
is sent from the API at once (`send`), so the admin sees whether it went. Emails carry the masked text only: never a
screenshot, the diagnostics, a token or repository code. The password is never logged."""

import asyncio
import logging
import smtplib
import ssl
import time
import uuid
from email.message import EmailMessage

from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

from app.config import settings

log = logging.getLogger("codevision.mail")
RETRY_WAITS = (5, 30, 120)  # seconds before each retry of a failed send
TYPE_NAMES = {"bug": "Bug report", "feature": "Feature request", "account": "Account and sign-in", "general": "General feedback"}
TIMEOUT = 20


class MailError(Exception):
    """The email couldn't be sent (said in plain words, never with a password or server reply that might echo one)."""


def _one_line(s: str, limit: int = 120) -> str:
    """A header value: one line (no header injection), trimmed."""
    return " ".join(s.split())[:limit]


def send(to: str, subject: str, body: str) -> None:
    """One plain-text email. Port 465: implicit TLS; otherwise STARTTLS when the server offers it. Raises MailError."""
    if not settings.smtp_configured:
        raise MailError("Email isn't set up on this server")
    msg = EmailMessage()
    msg["From"], msg["To"], msg["Subject"] = settings.smtp_from, _one_line(to, 320), _one_line(subject)
    msg.set_content(body)
    try:
        if settings.smtp_port == 465:
            server = smtplib.SMTP_SSL(settings.smtp_host, settings.smtp_port, timeout=TIMEOUT, context=ssl.create_default_context())
        else:
            server = smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=TIMEOUT)
        with server:
            server.ehlo()
            if settings.smtp_port != 465:
                if server.has_extn("starttls"):
                    server.starttls(context=ssl.create_default_context())
                    server.ehlo()
                elif settings.smtp_host not in ("localhost", "127.0.0.1"):  # a server that doesn't offer TLS, or someone stripping it
                    raise smtplib.SMTPException("no STARTTLS")
            if settings.smtp_user:
                server.login(settings.smtp_user, settings.smtp_password)
            server.send_message(msg)
    except (smtplib.SMTPException, OSError) as e:
        log.warning("email to the %s address could not be sent: %s", "admin" if to == settings.feedback_admin_email else "user", type(e).__name__)
        raise MailError("The email server didn't accept the message") from None


def notification(fb: dict) -> tuple[str, str]:
    kind = TYPE_NAMES.get(fb["type"], "Feedback")
    body = (
        f"{kind} from {fb['email'] or 'an account without an email'}.\n\n{fb['description']}\n\n"
        + (f"Steps to reproduce:\n{fb['steps']}\n\n" if fb.get("steps") else "")
        + f"Open it in the admin panel: {settings.frontend_url}/admin?feedback={fb['id']}\n"
    )
    return f"New {kind.lower()}: {_one_line(fb['description'], 60)}", body


def confirmation(fb: dict) -> tuple[str, str]:
    kind = TYPE_NAMES.get(fb["type"], "feedback").lower()
    return (
        f"We received your {kind}",
        f"Thanks for your {kind}. We read every report; if we need more from you, we'll reply to this address.\n\n"
        f"What you sent:\n{fb['description'][:1000]}\n\nCodeVision.ai\n",
    )


_engine = create_async_engine(settings.database_url, poolclass=NullPool)


async def _load(feedback_id: str) -> dict | None:
    async with _engine.connect() as conn:
        row = (await conn.execute(text("select id, type, description, steps, email from feedback where id = :i"), {"i": uuid.UUID(feedback_id)})).mappings().first()
    return dict(row) if row else None


async def _mark(feedback_id: str, status: str) -> None:
    async with _engine.begin() as conn:
        await conn.execute(text("update feedback set email_status = :s where id = :i"), {"s": status, "i": uuid.UUID(feedback_id)})


def _with_retries(to: str, subject: str, body: str, sleep=time.sleep) -> None:
    for attempt, wait in enumerate((*RETRY_WAITS, None)):
        try:
            return send(to, subject, body)
        except MailError:
            if wait is None:
                raise
            log.info("email send failed (attempt %d); retrying in %ds", attempt + 1, wait)
            sleep(wait)


def deliver_feedback(feedback_id: str, sleep=time.sleep) -> str:
    """The mail queue's job for new feedback: the admin's notification and the sender's confirmation. Returns the status
    written on the row: sent | failed | not_configured."""
    fb = asyncio.run(_load(feedback_id))
    if fb is None:
        return "failed"
    if not settings.smtp_configured:
        asyncio.run(_mark(feedback_id, "not_configured"))
        return "not_configured"
    status = "sent"
    for to, (subject, body) in ((settings.feedback_admin_email, notification(fb)), (fb["email"], confirmation(fb))):
        if not to:
            continue
        try:
            _with_retries(to, subject, body, sleep)
        except MailError:
            status = "failed"
    asyncio.run(_mark(feedback_id, status))
    return status
