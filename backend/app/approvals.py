"""Every pull request needs the developer's approval, in every mode (Manual, Assisted auto, Full auto) and from every place
(the fix review screen, the assistant's cards, a one-shot change set, the source control view).

    POST /approvals {kind, targetId}   the developer's click: an approval record for exactly what would be opened now

A record names one user, one target (a fix, a change set or a working copy) and a digest of exactly what the pull request
would contain, computed here from the stored content (never from the request). It expires after APPROVAL_SECONDS and is
used once. Every path that opens a pull request calls `consume` first, before anything is written to GitHub: a missing,
forged, expired, already-used, someone else's, other-target or changed-content approval is refused (403) and audited.

The assistant has no tool that reaches `grant`: its pull-request cards are approved through the developer's own click
(app.agent.router.approve), which grants and consumes the record for that one fix."""

import hashlib
import uuid
from datetime import UTC, datetime, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import current_user, same_origin
from app.db import get_db
from app.models import ChangeSet, Finding, FixSuggestion, PrApproval, Repository, ScanJob, User

router = APIRouter()
APPROVAL_SECONDS = 15 * 60
Kind = Literal["fix", "change_set", "working_copy"]
REFUSED = "Opening this pull request needs your approval of exactly this change. Nothing was written to GitHub. Review it and approve it again."


def _hash(*parts: str) -> str:
    return hashlib.sha256("\x00".join(parts).encode()).hexdigest()


async def _fix_digest(db: AsyncSession, user: User, target: uuid.UUID) -> str | None:
    fix = await db.scalar(
        select(FixSuggestion).join(Finding, Finding.id == FixSuggestion.finding_id).join(ScanJob, ScanJob.id == Finding.scan_job_id)
        .join(Repository, Repository.id == ScanJob.repository_id).where(FixSuggestion.id == target, Repository.user_id == user.id)
    )
    return _hash("fix", str(fix.id), fix.file_path, fix.diff or "") if fix is not None and fix.diff else None


async def _change_set_digest(db: AsyncSession, user: User, target: uuid.UUID) -> str | None:
    from app.agent import changeset  # (the agent imports the fix flow; imported here only when needed)

    cs = await db.scalar(select(ChangeSet).where(ChangeSet.id == target, ChangeSet.user_id == user.id))
    patch = changeset.combined_patch(cs) if cs is not None else ""
    return _hash("change_set", str(cs.id), patch) if patch else None


async def _working_copy_digest(db: AsyncSession, user: User, target: uuid.UUID, message: str | None = None) -> str | None:
    from app import workingcopy

    return await workingcopy.digest(db, user, target, message)


DIGESTS = {"fix": _fix_digest, "change_set": _change_set_digest, "working_copy": _working_copy_digest}


async def digest_of(db: AsyncSession, user: User, kind: str, target: uuid.UUID, message: str | None = None) -> str | None:
    """What the pull request for this target would contain now, as a digest; None when there is nothing to open. `message`: the
    commit message a working copy would use instead of its saved one."""
    if kind == "working_copy":
        return await _working_copy_digest(db, user, target, message)
    return await DIGESTS[kind](db, user, target)


async def grant(db: AsyncSession, request: Request, user: User, kind: str, target: uuid.UUID, via: str, message: str | None = None) -> PrApproval:
    """Record the developer's approval of what this target would open now. Only ever called from a developer's click."""
    from app.fixes import _audit

    digest = await digest_of(db, user, kind, target, message)
    if digest is None:
        raise HTTPException(404, "There is nothing to approve: it has no change, or it isn't yours.")
    now = datetime.now(UTC)
    row = PrApproval(user_id=user.id, kind=kind, target_id=target, digest=digest, via=via, created_at=now, expires_at=now + timedelta(seconds=APPROVAL_SECONDS))
    db.add(row)
    await db.commit()
    await _audit(request, user, "pr.approval.granted", target, kind=kind, approval=str(row.id), via=via)
    return row


async def consume(db: AsyncSession, request: Request, user: User, approval_id: uuid.UUID | None, kind: str, target: uuid.UUID, message: str | None = None) -> None:
    """Use the developer's approval for this exact target and content, once. Raises 403 (and audits it) when there is no such
    unused, unexpired approval of this user for this target with this content. On success nothing is committed: the use is
    written with the caller's own commit, inside the caller's lock on the target (so two requests can't both open it)."""
    from app.fixes import _audit

    reason = "missing"
    if approval_id is not None:
        digest = await digest_of(db, user, kind, target, message)
        used = (
            await db.execute(
                update(PrApproval)
                .where(PrApproval.id == approval_id, PrApproval.user_id == user.id, PrApproval.kind == kind, PrApproval.target_id == target,
                       PrApproval.digest == (digest or "-"), PrApproval.used_at.is_(None), PrApproval.expires_at > datetime.now(UTC))
                .values(used_at=datetime.now(UTC)).returning(PrApproval.id)
            )
        ).first()
        if used:
            await _audit(request, user, "pr.approval.used", target, kind=kind, approval=str(approval_id))
            return
        row = await db.get(PrApproval, approval_id)
        reason = (
            "unknown" if row is None or row.user_id != user.id else "other target" if (row.kind, row.target_id) != (kind, target)
            else "already used" if row.used_at else "expired" if row.expires_at <= datetime.now(UTC) else "content changed"
        )
    await _audit(request, user, "pr.approval.refused", target, kind=kind, reason=reason, approval=str(approval_id) if approval_id else None)
    await db.rollback()  # nothing else of the caller's transaction stays (and its lock is released)
    raise HTTPException(403, REFUSED)


class ApprovalIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Kind
    targetId: uuid.UUID
    message: str | None = Field(default=None, max_length=4000)  # working copy only: the commit message being approved


@router.post("/approvals", dependencies=[Depends(same_origin)], status_code=201)
async def approve(body: ApprovalIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The developer approves one pull request (the click in the app). The digest is computed here, from what is stored."""
    from app.fixes import limit

    await limit(user, "pr-approval", 20)
    row = await grant(db, request, user, body.kind, body.targetId, {"fix": "review", "working_copy": "source_control"}.get(body.kind, body.kind), body.message)
    return {"approvalId": str(row.id), "expiresAt": row.expires_at.isoformat()}
