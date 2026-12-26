"""One audit_log row for an action that links, removes or destroys something: who, what, the request id and origin."""

import logging
import uuid

from fastapi import Request

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from app.db import SessionLocal
from app.models import AuditLog

log = logging.getLogger("codevision.audit")


async def allow_maintenance(db: AsyncSession | AsyncConnection) -> None:
    """For the rest of this transaction the append-only trigger lets this job change audit_log (migration 0035)."""
    await db.execute(text("select set_config('codevision.audit_maintenance', 'on', true)"))


async def record(request: Request | None, user_id: uuid.UUID | None, action: str, target: object = None, **detail) -> None:
    """Written in its own session, so it is kept even when the caller's transaction is rolled back (and never ends it).
    `detail` must never carry a token or a secret."""
    entry = {
        "user_id": user_id,
        "action": action,
        "target_id": None if target is None else str(target),
        "request_id": getattr(request.state, "request_id", None) if request else None,
        "origin": request.headers.get("origin") if request else None,
        "detail": {**detail, **({"user_agent": (request.headers.get("user-agent") or "")[:200]} if request else {})},
    }
    async with SessionLocal() as db:
        db.add(AuditLog(**entry))
        await db.commit()
    log.warning("audit %s user=%s target=%s request=%s %s", action, user_id, target, entry["request_id"], detail)
