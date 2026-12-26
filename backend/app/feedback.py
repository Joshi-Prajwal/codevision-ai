"""Feedback and bug reports (Settings -> Send feedback).

POST /feedback stores one report for the signed-in account: its type, a description (required), steps to reproduce, up to two
screenshots and, when the person ticks it, diagnostic information. Every text field is masked (secrets, bearer tokens, JWTs)
before it is stored; the diagnostics are a fixed set of fields (app version, browser, page path, time, recent client error
messages, recent request ids), masked, so no token, key, cookie or repository code can ride along. Screenshots must really be
PNG, JPEG or WebP (read by Pillow, not trusted from the name or type), at most 5 MB each, and are re-encoded by the server,
which drops their metadata (EXIF, location, comments). At most PER_HOUR reports per account per hour. Each report is written to
the audit log (ids and counts only). With SMTP set up the worker emails the admin and a confirmation to the sender (app.mail);
without it the report is only stored and shown in the admin panel."""

import base64
import binascii
import io
import logging
import re
import uuid
from datetime import UTC, datetime, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from PIL import Image, ImageOps, UnidentifiedImageError
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import audit, clone, events
from app.auth import current_user, is_admin, same_origin
from app.config import settings
from app.db import get_db
from app.models import Feedback, FeedbackAttachment, User
from app.schemas import Strict

log = logging.getLogger("codevision.feedback")
router = APIRouter()

PER_HOUR = 5
MAX_TEXT = 5000
MAX_IMAGES = 2
MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_PIXELS = 40_000_000  # a screenshot is far smaller; a bigger image is refused before it is decoded (decompression bombs)
FORMATS = {"PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp"}
TYPES = ("bug", "feature", "account", "general")

# Beyond clone.mask_secrets (keys and KEY=value): bearer tokens, JWTs and cookie or session values someone pasted.
_EXTRA = re.compile(
    r"(?i)(\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}"
    r"|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"
    r"|(\b(?:cookie|set-cookie|cv_session|session|token|authorization|password|secret)\s*[:=]\s*)(?:bearer\s+)?[^\s;,]+"
)
_REQUEST_ID = re.compile(r"^[A-Za-z0-9:_-]{1,64}$")


def mask(value: str) -> str:
    def hide(m: re.Match) -> str:
        prefix = m.group(1) or m.group(2) or ""
        return prefix + "•" * 8

    return _EXTRA.sub(hide, clone.mask_secrets(value))


class Diagnostics(BaseModel):
    """What "Attach diagnostic information" sends: exactly these fields, each capped. Anything else is dropped, not refused:
    a report must not fail because a browser added a field."""

    appVersion: str | None = Field(None, max_length=64)
    browser: str | None = Field(None, max_length=300)
    page: str | None = Field(None, max_length=300)
    time: str | None = Field(None, max_length=64)
    timeZone: str | None = Field(None, max_length=64)
    errors: list[str] = Field(default_factory=list, max_length=20)
    requestIds: list[str] = Field(default_factory=list, max_length=20)

    def cleaned(self) -> dict:
        page = (self.page or "").split("?")[0].split("#")[0]  # the path only: a query string can carry a code or a token
        return {
            "appVersion": mask(self.appVersion or ""),
            "browser": mask(self.browser or ""),
            "page": mask(page),
            "time": mask(self.time or ""),
            "timeZone": mask(self.timeZone or ""),
            "errors": [mask(e[:500]) for e in self.errors],
            "requestIds": [r for r in self.requestIds if _REQUEST_ID.match(r)],
        }


class Attachment(Strict):
    name: str = Field("screenshot", max_length=200)
    data: str  # base64, or a data: URL


class FeedbackIn(Strict):
    type: Literal["bug", "feature", "account", "general"]
    description: str = Field(max_length=MAX_TEXT)
    steps: str | None = Field(None, max_length=MAX_TEXT)
    diagnostics: Diagnostics | None = None
    attachments: list[Attachment] = Field(default_factory=list, max_length=MAX_IMAGES)

    @field_validator("description")
    @classmethod
    def _required(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("Describe the problem or idea")
        return v.strip()


def reencode(raw: bytes) -> tuple[bytes, str, int, int]:
    """(the image re-encoded without metadata, its type, width, height). Raises ValueError with a plain reason."""
    if len(raw) > MAX_IMAGE_BYTES:
        raise ValueError("A screenshot can be at most 5 MB")
    try:
        with Image.open(io.BytesIO(raw)) as probe:
            fmt = probe.format
            w, h = probe.size
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError):
        raise ValueError("A screenshot must be a PNG, JPEG or WebP image") from None
    if fmt not in FORMATS:
        raise ValueError("A screenshot must be a PNG, JPEG or WebP image")
    if w * h > MAX_PIXELS:
        raise ValueError("That screenshot is too large in pixels")
    try:
        with Image.open(io.BytesIO(raw)) as img:
            img.load()
            img = ImageOps.exif_transpose(img)  # keep how it looked, then drop the EXIF that said so
            if fmt == "JPEG" and img.mode not in ("RGB", "L"):
                img = img.convert("RGB")
            out = io.BytesIO()
            if fmt == "PNG":
                img.save(out, "PNG", optimize=True)  # no pnginfo: text chunks are dropped
            elif fmt == "JPEG":
                img.save(out, "JPEG", quality=90)  # no exif=, no icc_profile=: metadata is dropped
            else:
                img.save(out, "WEBP", quality=90)
            return out.getvalue(), FORMATS[fmt], img.width, img.height
    except (OSError, ValueError, Image.DecompressionBombError):
        raise ValueError("That screenshot couldn't be read") from None


def _decode(data: str) -> bytes:
    payload = data.split(",", 1)[1] if data.startswith("data:") else data
    if len(payload) > (MAX_IMAGE_BYTES * 4) // 3 + 8:
        raise ValueError("A screenshot can be at most 5 MB")
    try:
        return base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError):
        raise ValueError("A screenshot couldn't be read") from None


def _iso(at: datetime) -> str:
    return at.astimezone(UTC).strftime("%Y-%m-%dT%H:%MZ")


@router.get("/feedback/info")
async def info(user: User = Depends(current_user)) -> dict:
    """What the form needs: who it is sent as (read-only), whether email is set up, and the limits."""
    return {
        "email": user.email,
        "emailEnabled": settings.smtp_configured,
        "admin": is_admin(user),
        "perHour": PER_HOUR,
        "maxImages": MAX_IMAGES,
        "maxImageBytes": MAX_IMAGE_BYTES,
    }


@router.post("/feedback", dependencies=[Depends(same_origin)], status_code=201)
async def create(body: FeedbackIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    hour_ago = datetime.now(UTC) - timedelta(hours=1)
    recent = (await db.scalars(select(Feedback.created_at).where(Feedback.user_id == user.id, Feedback.created_at > hour_ago).order_by(Feedback.created_at))).all()
    if len(recent) >= PER_HOUR:
        again = recent[len(recent) - PER_HOUR] + timedelta(hours=1, minutes=1)
        raise HTTPException(429, f"You've sent {PER_HOUR} reports in the last hour. You can send another at {_iso(again)}.")
    images = []
    for a in body.attachments:
        try:
            images.append(reencode(_decode(a.data)))
        except ValueError as e:
            raise HTTPException(422, str(e)) from None
    email_status = "queued" if settings.smtp_configured else "not_configured"
    fb = Feedback(
        id=uuid.uuid4(), user_id=user.id, type=body.type, description=mask(body.description),
        steps=mask(body.steps.strip()) if body.type == "bug" and body.steps and body.steps.strip() else None,
        diagnostics=body.diagnostics.cleaned() if body.diagnostics else None, email=user.email, email_status=email_status,
    )
    db.add(fb)
    await db.flush()
    for data, content_type, w, h in images:
        db.add(FeedbackAttachment(feedback_id=fb.id, content_type=content_type, data=data, size=len(data), width=w, height=h))
    await db.commit()
    await audit.record(request, user.id, "feedback.create", fb.id, type=body.type, attachments=len(images), diagnostics=body.diagnostics is not None, email=email_status)
    if settings.smtp_configured:
        try:
            events.mail_queue().enqueue("app.mail.deliver_feedback", str(fb.id), job_timeout=15 * 60, result_ttl=0, failure_ttl=24 * 3600)
        except Exception:  # noqa: BLE001
            log.warning("feedback email could not be queued")
            fb.email_status = email_status = "failed"
            await db.commit()
    return {"id": str(fb.id), "status": fb.status or "new", "email": email_status}
