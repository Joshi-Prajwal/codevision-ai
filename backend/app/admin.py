"""The admin panel's API (/admin): feedback, users and the audit log, for accounts whose verified email is in ADMIN_EMAILS.

Every endpoint checks it on the server (403 otherwise, whatever the UI shows). Every change an admin makes (a report's status,
a note, a reply, an account's limits) and every report an admin opens is written to the audit log. Nothing here shows a secret:
reports are stored masked, the audit log never holds one, and no token, key or session is ever read. Lists are paginated."""

import asyncio
import base64
import uuid
from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import Field
from sqlalchemy import func, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app import allowance, audit, killswitch, limits, mail
from app.auth import current_user, is_admin, same_origin
from app.config import settings
from app.db import get_db
from app.feedback import mask
from app.models import AuditLog, Feedback, FeedbackAttachment, FeedbackNote, UsageLimitOverride, User, UserIdentity
from app.schemas import Strict

router = APIRouter(prefix="/admin")
PER_PAGE = 25


async def admin_user(request: Request, user: User = Depends(current_user)) -> User:
    if not is_admin(user):
        await audit.record(request, user.id, "admin.denied", None, path=request.url.path, method=request.method)
        raise HTTPException(403, "Admins only")
    return user


def _iso(at: datetime | None) -> str | None:
    return at.isoformat().replace("+00:00", "Z") if at else None


def _page(page: int, total: int) -> dict:
    return {"page": page, "perPage": PER_PAGE, "total": total, "pages": max(1, -(-total // PER_PAGE))}


# ── Kill switch ───────────────────────────────────────────────────────────────


class KillSwitchIn(Strict):
    engaged: bool
    reason: str = Field(min_length=1, max_length=500)


@router.get("/kill-switch")
async def kill_switch(_: User = Depends(admin_user)) -> dict:
    return {"engaged": await killswitch.engaged(), "fromEnvironment": settings.kill_switch}


@router.put("/kill-switch", dependencies=[Depends(same_origin)])
async def set_kill_switch(body: KillSwitchIn, request: Request, admin: User = Depends(admin_user)) -> dict:
    """Stops new scans and every model call at once, or lets them run again. KILL_SWITCH=true in the environment always wins."""
    await killswitch.set_engaged(body.engaged)
    await audit.record(request, admin.id, "admin.kill_switch", None, engaged=body.engaged, reason=mask(body.reason.strip()))
    return {"engaged": await killswitch.engaged(), "fromEnvironment": settings.kill_switch}


# ── Feedback ──────────────────────────────────────────────────────────────────


@router.get("/cloud")
async def cloud_status(_: User = Depends(admin_user)) -> dict:
    """Each lane's share of the cloud allowance and each cloud provider's health: lanes, percentages and states, never a name."""
    return await allowance.status()


@router.get("/feedback")
async def list_feedback(
    type: str | None = Query(None, max_length=20), status: str | None = Query(None, max_length=20), q: str | None = Query(None, max_length=200), page: int = Query(1, ge=1),
    _: User = Depends(admin_user), db: AsyncSession = Depends(get_db),
) -> dict:
    where = []
    if type:
        where.append(Feedback.type == type)
    if status:
        where.append(Feedback.status == status)
    if q and q.strip():
        like = f"%{q.strip().replace('%', '').replace('_', '')}%"
        where.append(or_(Feedback.description.ilike(like), Feedback.email.ilike(like), Feedback.steps.ilike(like)))
    total = await db.scalar(select(func.count()).select_from(Feedback).where(*where)) or 0
    shots = select(func.count()).select_from(FeedbackAttachment).where(FeedbackAttachment.feedback_id == Feedback.id).scalar_subquery()
    notes = select(func.count()).select_from(FeedbackNote).where(FeedbackNote.feedback_id == Feedback.id).scalar_subquery()
    rows = (await db.execute(select(Feedback, shots, notes).where(*where).order_by(Feedback.created_at.desc()).offset((page - 1) * PER_PAGE).limit(PER_PAGE))).all()
    return {
        "items": [
            {"id": str(f.id), "type": f.type, "status": f.status, "excerpt": f.description[:160], "email": f.email, "createdAt": _iso(f.created_at), "attachments": a, "notes": n}
            for f, a, n in rows
        ],
        **_page(page, total),
    }


async def _feedback(db: AsyncSession, feedback_id: uuid.UUID) -> Feedback:
    fb = await db.get(Feedback, feedback_id)
    if fb is None:
        raise HTTPException(404, "No such report")
    return fb


async def _detail(db: AsyncSession, fb: Feedback) -> dict:
    shots = (await db.scalars(select(FeedbackAttachment).where(FeedbackAttachment.feedback_id == fb.id).order_by(FeedbackAttachment.created_at))).all()
    notes = (await db.execute(select(FeedbackNote, User.name).outerjoin(User, User.id == FeedbackNote.author_id).where(FeedbackNote.feedback_id == fb.id).order_by(FeedbackNote.created_at))).all()
    sender = await db.get(User, fb.user_id)
    return {
        "id": str(fb.id), "type": fb.type, "status": fb.status, "description": fb.description, "steps": fb.steps, "diagnostics": fb.diagnostics,
        "email": fb.email, "emailStatus": fb.email_status, "createdAt": _iso(fb.created_at), "updatedAt": _iso(fb.updated_at),
        "user": {"id": str(fb.user_id), "name": sender.name if sender else None},
        "attachments": [
            {"id": str(a.id), "contentType": a.content_type, "size": a.size, "width": a.width, "height": a.height, "dataUrl": f"data:{a.content_type};base64,{base64.b64encode(a.data).decode()}"}
            for a in shots
        ],
        "notes": [{"id": str(n.id), "kind": n.kind, "text": n.text, "author": name, "createdAt": _iso(n.created_at)} for n, name in notes],
        "canReply": settings.smtp_configured and bool(fb.email),
        "emailEnabled": settings.smtp_configured,
    }


@router.get("/feedback/{feedback_id}")
async def feedback_detail(feedback_id: uuid.UUID, request: Request, admin: User = Depends(admin_user), db: AsyncSession = Depends(get_db)) -> dict:
    fb = await _feedback(db, feedback_id)
    await audit.record(request, admin.id, "admin.feedback.view", fb.id)
    return await _detail(db, fb)


class StatusIn(Strict):
    status: Literal["new", "in_review", "planned", "done", "closed"]


@router.patch("/feedback/{feedback_id}", dependencies=[Depends(same_origin)])
async def set_status(feedback_id: uuid.UUID, body: StatusIn, request: Request, admin: User = Depends(admin_user), db: AsyncSession = Depends(get_db)) -> dict:
    fb = await _feedback(db, feedback_id)
    before = fb.status
    fb.status, fb.updated_at = body.status, func.now()
    await db.commit()
    await db.refresh(fb)
    await audit.record(request, admin.id, "admin.feedback.status", fb.id, before=before, after=body.status)
    return await _detail(db, fb)


class NoteIn(Strict):
    text: str = Field(min_length=1, max_length=4000)


@router.post("/feedback/{feedback_id}/notes", dependencies=[Depends(same_origin)], status_code=201)
async def add_note(feedback_id: uuid.UUID, body: NoteIn, request: Request, admin: User = Depends(admin_user), db: AsyncSession = Depends(get_db)) -> dict:
    fb = await _feedback(db, feedback_id)
    if not body.text.strip():
        raise HTTPException(422, "Write the note first")
    note = FeedbackNote(feedback_id=fb.id, author_id=admin.id, kind="note", text=mask(body.text.strip()))
    db.add(note)
    fb.updated_at = func.now()
    await db.commit()
    await db.refresh(fb)
    await audit.record(request, admin.id, "admin.feedback.note", fb.id, note=str(note.id))
    return await _detail(db, fb)


def _reply(fb: Feedback, body: str) -> dict:
    kind = mail.TYPE_NAMES.get(fb.type, "feedback").lower()
    return {"to": fb.email, "subject": f"Re: your {kind}", "body": f"{mask(body.strip())}\n\n— CodeVision.ai\n\nYou wrote:\n{fb.description[:600]}\n"}


@router.post("/feedback/{feedback_id}/reply/preview", dependencies=[Depends(same_origin)])
async def reply_preview(feedback_id: uuid.UUID, body: NoteIn, _: User = Depends(admin_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Exactly what Send reply would email (nothing is sent)."""
    fb = await _feedback(db, feedback_id)
    return {**_reply(fb, body.text), "canSend": settings.smtp_configured and bool(fb.email)}


@router.post("/feedback/{feedback_id}/reply", dependencies=[Depends(same_origin)])
async def send_reply(feedback_id: uuid.UUID, body: NoteIn, request: Request, admin: User = Depends(admin_user), db: AsyncSession = Depends(get_db)) -> dict:
    fb = await _feedback(db, feedback_id)
    if not settings.smtp_configured:
        raise HTTPException(409, "Email isn't set up on this server, so no reply can be sent.")
    if not fb.email:
        raise HTTPException(409, "This report has no email address to reply to.")
    message = _reply(fb, body.text)
    try:
        await asyncio.to_thread(mail.send, message["to"], message["subject"], message["body"])
    except mail.MailError as e:
        await audit.record(request, admin.id, "admin.feedback.reply.failed", fb.id)
        raise HTTPException(502, f"{e}. Nothing was sent; try again.") from None
    db.add(FeedbackNote(feedback_id=fb.id, author_id=admin.id, kind="reply", text=mask(body.text.strip())))
    fb.updated_at = func.now()
    await db.commit()
    await db.refresh(fb)
    await audit.record(request, admin.id, "admin.feedback.reply", fb.id)
    return await _detail(db, fb)


# ── Users ─────────────────────────────────────────────────────────────────────


LAST_ACTIVE = text(
    "select greatest(u.last_login_at, (select max(queued_at) from scan_jobs where user_id = u.id), (select max(at) from token_ledger where user_id = u.id)) "
    "from users u where u.id = :u"
)


async def _user_out(db: AsyncSession, u: User) -> dict:
    methods = sorted({u.provider, *(await db.scalars(select(UserIdentity.provider).where(UserIdentity.user_id == u.id))).all()})
    override = await db.get(UsageLimitOverride, u.id)
    return {
        "id": str(u.id), "name": u.name, "email": u.email, "signInMethods": methods, "githubLogin": u.github_login,
        "createdAt": _iso(u.created_at), "lastActive": _iso(await db.scalar(LAST_ACTIVE, {"u": u.id})), "admin": is_admin(u),
        "usage": await limits.status(await db.connection(), u.id),
        "override": None if override is None else {
            **{f"{lane}_{w}": getattr(override, f"{lane}_{w}") for lane in limits.LANES for w in limits.WINDOWS},
            "reason": override.reason, "updatedAt": _iso(override.updated_at),
        },
    }


@router.get("/users")
async def list_users(request: Request, q: str | None = Query(None, max_length=200), page: int = Query(1, ge=1), admin: User = Depends(admin_user), db: AsyncSession = Depends(get_db)) -> dict:
    await audit.record(request, admin.id, "admin.users.view", None, page=page, searched=bool(q))
    where = []
    if q and q.strip():
        like = f"%{q.strip().replace('%', '').replace('_', '')}%"
        where.append(or_(User.name.ilike(like), User.email.ilike(like), User.github_login.ilike(like)))
    total = await db.scalar(select(func.count()).select_from(User).where(*where)) or 0
    users = (await db.scalars(select(User).where(*where).order_by(User.created_at.desc()).offset((page - 1) * PER_PAGE).limit(PER_PAGE))).all()
    return {"items": [await _user_out(db, u) for u in users], "defaults": limits.defaults(), **_page(page, total)}


class LimitsIn(Strict):
    """Tokens per window; a blank one keeps the server default. All blank removes the override."""

    scan_5h: int | None = Field(None, ge=0, le=10**10)
    scan_7d: int | None = Field(None, ge=0, le=10**10)
    assistant_5h: int | None = Field(None, ge=0, le=10**10)
    assistant_7d: int | None = Field(None, ge=0, le=10**10)
    reason: str = Field(min_length=1, max_length=500)


@router.put("/users/{user_id}/limits", dependencies=[Depends(same_origin)])
async def set_limits(user_id: uuid.UUID, body: LimitsIn, request: Request, admin: User = Depends(admin_user), db: AsyncSession = Depends(get_db)) -> dict:
    target = await db.get(User, user_id)
    if target is None:
        raise HTTPException(404, "No such account")
    if not body.reason.strip():
        raise HTTPException(422, "Give a reason for the change")
    values = body.model_dump(exclude={"reason"})
    row = await db.get(UsageLimitOverride, user_id)
    if all(v is None for v in values.values()):
        if row is not None:
            await db.delete(row)
    else:
        row = row or UsageLimitOverride(user_id=user_id, reason="")
        for k, v in values.items():
            setattr(row, k, v)
        row.reason, row.set_by, row.updated_at = mask(body.reason.strip()), admin.id, func.now()
        db.add(row)
    await db.commit()
    await audit.record(request, admin.id, "admin.limits.set", user_id, **values, reason=mask(body.reason.strip()))
    return await _user_out(db, target)


# ── Audit log ─────────────────────────────────────────────────────────────────


@router.get("/audit")
async def audit_log(
    request: Request, action: str | None = Query(None, max_length=100), user: uuid.UUID | None = None, target: str | None = Query(None, max_length=100),
    page: int = Query(1, ge=1), admin: User = Depends(admin_user), db: AsyncSession = Depends(get_db),
) -> dict:
    """The audit log, newest first (read-only). `action` matches a prefix (e.g. "admin." or "repo.delete")."""
    await audit.record(request, admin.id, "admin.audit.view", None, page=page)
    where = []
    if action:
        where.append(AuditLog.action.startswith(action.strip(), autoescape=True))
    if user:
        where.append(AuditLog.user_id == user)
    if target:
        where.append(AuditLog.target_id == target.strip())
    total = await db.scalar(select(func.count()).select_from(AuditLog).where(*where)) or 0
    rows = (await db.scalars(select(AuditLog).where(*where).order_by(AuditLog.ts.desc(), AuditLog.id.desc()).offset((page - 1) * PER_PAGE).limit(PER_PAGE))).all()
    return {
        "items": [
            {"id": r.id, "at": _iso(r.ts), "userId": str(r.user_id) if r.user_id else None, "action": r.action, "targetId": r.target_id, "requestId": r.request_id, "origin": r.origin, "detail": r.detail}
            for r in rows
        ],
        **_page(page, total),
    }
