"""The user's own account: Terms acceptance (with its version), "Export my data" and "Delete my account and data".

Export is the signed-in user's rows only, as JSON: never a token, secrets masked again. Delete removes the account's rows
(cascading to repositories, scans, findings, fixes, reports, logs, sign-in methods, consents and sessions), its clones,
engine scratch folders and cached answers, and the stored GitHub token, keeping one minimal audit row. Nothing on GitHub
is touched: branches and pull requests CodeVision opened stay where they are."""

import asyncio
import json
import logging
import uuid
from datetime import UTC, date, datetime
from decimal import Decimal

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import Field
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app import assist, audit, clone, events, repos, security
from app.auth import SESSION_COOKIE, current_user, same_origin
from app.config import settings
from app.db import get_db
from app.schemas import Strict
from app.models import (
    AgentAction, AgentMessage, AgentPlan, AgentSession, AiExplanation, ChangeSet, AuditLog, Consent, Finding, FixSuggestion, FindingIssue, Feedback, ModelUsage, PrApproval, TokenLedger, UsageLimitOverride, Report, SarifUpload, Repository, ScanJob, ScanLog, User, UserIdentity, WorkingCopy,
)

log = logging.getLogger("codevision.account")
router = APIRouter()

# Bump when the Terms of Service change: everyone is asked to accept the new version at their next visit.
TERMS_VERSION = "1.1"


async def accepted_terms(db: AsyncSession, user: User) -> str | None:
    return await db.scalar(
        select(Consent.subject).where(Consent.user_id == user.id, Consent.kind == "terms").order_by(Consent.created_at.desc()).limit(1)
    )


class TermsIn(Strict):
    version: str = Field(max_length=20)


@router.post("/auth/me/terms", dependencies=[Depends(same_origin)])
async def accept_terms(body: TermsIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Records that the user accepted this version of the Terms (first sign-in, and each new version)."""
    if body.version != TERMS_VERSION:
        raise HTTPException(409, "These Terms have been updated. Reload the page to read the current version.")
    if await accepted_terms(db, user) != TERMS_VERSION:
        db.add(Consent(user_id=user.id, kind="terms", subject=TERMS_VERSION))
        await db.commit()
        await audit.record(request, user.id, "terms.accept", user.id, version=TERMS_VERSION)
    return {"current": TERMS_VERSION, "accepted": TERMS_VERSION}


async def record_scan_permission(db: AsyncSession, request: Request, user: User, full_name: str) -> None:
    """"I own this code or have permission to scan it", ticked when the repository was added: who, which repository, when."""
    db.add(Consent(user_id=user.id, kind="scan_permission", subject=full_name))
    await audit.record(request, user.id, "repo.consent", full_name, repo=full_name)


# ── Export my data ────────────────────────────────────────────────────────────

NEVER = {"github_token_encrypted"}  # columns that never leave the server


def _plain(value):
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, (uuid.UUID, Decimal)):
        return str(value)
    if isinstance(value, bytes):
        return None
    if isinstance(value, str):
        return assist.scrub(value)  # secrets masked, no key or configured name
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    return value


def _row(obj, skip: set[str] = frozenset()) -> dict:
    return {c.key: _plain(getattr(obj, c.key)) for c in obj.__table__.columns if c.key not in NEVER | skip}


async def export_data(db: AsyncSession, user: User) -> dict:
    """Everything stored about this user, and only about this user."""
    my_repos = (await db.scalars(select(Repository).where(Repository.user_id == user.id).order_by(Repository.created_at))).all()
    jobs = (await db.scalars(select(ScanJob).where(ScanJob.user_id == user.id).order_by(ScanJob.queued_at))).all()
    job_ids = [j.id for j in jobs]
    findings = (await db.scalars(select(Finding).where(Finding.scan_job_id.in_(job_ids)).order_by(Finding.created_at))).all() if job_ids else []
    finding_ids = [f.id for f in findings]
    by_finding = lambda model: select(model).where(model.finding_id.in_(finding_ids))  # noqa: E731
    return {
        "exportedAt": datetime.now(UTC).isoformat(),
        "note": "Your CodeVision.ai data. Access tokens are never exported and secrets found in code are masked.",
        "account": {
            **_row(user, {"settings"}),
            "githubConnected": user.github_token_encrypted is not None,
            "settings": _plain(user.settings or {}),
        },
        "signInMethods": [_row(i) for i in (await db.scalars(select(UserIdentity).where(UserIdentity.user_id == user.id))).all()],
        "consents": [_row(c) for c in (await db.scalars(select(Consent).where(Consent.user_id == user.id).order_by(Consent.created_at))).all()],
        "repositories": [_row(r) for r in my_repos],
        "scans": [_row(j) for j in jobs],
        "scanLogs": [_row(x) for x in (await db.scalars(select(ScanLog).where(ScanLog.scan_job_id.in_(job_ids)).order_by(ScanLog.id))).all()] if job_ids else [],
        "findings": [_row(f) for f in findings],
        "explanations": [_row(e) for e in (await db.scalars(by_finding(AiExplanation))).all()] if finding_ids else [],
        "fixes": [_row(x, {"validation"}) for x in (await db.scalars(by_finding(FixSuggestion))).all()] if finding_ids else [],
        "reports": [_row(x) for x in (await db.scalars(select(Report).where(Report.scan_job_id.in_(job_ids)))).all()] if job_ids else [],
        "auditLog": [_row(a) for a in (await db.scalars(select(AuditLog).where(AuditLog.user_id == user.id).order_by(AuditLog.id))).all()],
        "assistantSessions": [_row(x) for x in (await db.scalars(select(AgentSession).where(AgentSession.user_id == user.id).order_by(AgentSession.created_at))).all()],
        "assistantMessages": [_row(x) for x in (await db.scalars(select(AgentMessage).join(AgentSession, AgentSession.id == AgentMessage.session_id).where(AgentSession.user_id == user.id).order_by(AgentMessage.created_at))).all()],
        "assistantActions": [_row(x) for x in (await db.scalars(select(AgentAction).join(AgentSession, AgentSession.id == AgentAction.session_id).where(AgentSession.user_id == user.id).order_by(AgentAction.created_at))).all()],
        "assistantPlans": [_row(x) for x in (await db.scalars(select(AgentPlan).join(AgentSession, AgentSession.id == AgentPlan.session_id).where(AgentSession.user_id == user.id).order_by(AgentPlan.created_at))).all()],
        "assistantChangeSets": [_row(x) for x in (await db.scalars(select(ChangeSet).where(ChangeSet.user_id == user.id).order_by(ChangeSet.created_at))).all()],
        "workingCopies": [_row(x) for x in (await db.scalars(select(WorkingCopy).where(WorkingCopy.user_id == user.id).order_by(WorkingCopy.created_at))).all()],
        "githubIssues": [_row(x) for x in (await db.scalars(select(FindingIssue).where(FindingIssue.user_id == user.id).order_by(FindingIssue.created_at))).all()],
        "codeScanningUploads": [_row(x) for x in (await db.scalars(select(SarifUpload).where(SarifUpload.user_id == user.id).order_by(SarifUpload.created_at))).all()],
        "pullRequestApprovals": [_row(x) for x in (await db.scalars(select(PrApproval).where(PrApproval.user_id == user.id).order_by(PrApproval.created_at))).all()],
        "modelUsage": [_row(m) for m in (await db.scalars(select(ModelUsage).where(ModelUsage.user_id == user.id).order_by(ModelUsage.day))).all()],
        "tokenLedger": [_row(m, {"provider"}) for m in (await db.scalars(select(TokenLedger).where(TokenLedger.user_id == user.id).order_by(TokenLedger.at))).all()],
        # Feedback this account sent: the stored (masked) text and diagnostics; the screenshots themselves are not included.
        "feedback": [_row(m) for m in (await db.scalars(select(Feedback).where(Feedback.user_id == user.id).order_by(Feedback.created_at))).all()],
        "usageLimits": [_row(m) for m in (await db.scalars(select(UsageLimitOverride).where(UsageLimitOverride.user_id == user.id))).all()],
    }


@router.get("/account/export")
async def export(request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> Response:
    data = await export_data(db, user)
    await audit.record(request, user.id, "account.export", user.id, repositories=len(data["repositories"]), scans=len(data["scans"]))
    return Response(
        json.dumps(data, indent=2, ensure_ascii=False),
        media_type="application/json",
        headers={"Content-Disposition": f'attachment; filename="codevision-my-data-{datetime.now(UTC):%Y%m%d}.json"', "Cache-Control": "no-store"},
    )


# ── Delete my account and data ────────────────────────────────────────────────


def confirmation_for(user: User) -> str:
    """What the delete dialog sends once the user has confirmed (X-Confirm-Delete); nothing else deletes an account."""
    return f"delete-account:{user.id}"


@router.delete("/account", status_code=204, dependencies=[Depends(same_origin)])
async def delete_account(
    request: Request,
    response: Response,
    confirm: str | None = Header(default=None, alias="X-Confirm-Delete"),
    user: User = Depends(current_user),
    db: AsyncSession = Depends(get_db),
) -> None:
    if confirm != confirmation_for(user):
        await audit.record(request, user.id, "account.delete.refused", user.id, reason="missing or wrong confirmation")
        raise HTTPException(400, "Deleting your account has to be confirmed in the app.")
    my_repos = (await db.scalars(select(Repository.id).where(Repository.user_id == user.id))).all()
    jobs = (await db.scalars(select(ScanJob.id).where(ScanJob.user_id == user.id))).all()
    # Running scans stop at their next write (their rows are about to go); queued ones leave the queue.
    await db.execute(update(ScanJob).where(ScanJob.user_id == user.id, ScanJob.status.not_in(events.FINISHED)).values(status="cancelled", finished_at=datetime.now(UTC)))
    for job_id in jobs:
        events.drop(job_id)
    # Only a minimal record stays: that this account was deleted, when, and how much went. No email, no names.
    await audit.allow_maintenance(db)
    await db.execute(delete(AuditLog).where(AuditLog.user_id == user.id))
    await db.delete(user)  # cascades: sign-in methods, sessions, consents, repositories → scans → findings, fixes, reports, logs
    await db.commit()
    await asyncio.to_thread(_remove_files, list(my_repos), list(jobs))
    repos.forget_github_status(user.id)
    await audit.record(None, user.id, "account.delete", user.id, repositories=len(my_repos), scans=len(jobs))
    response.delete_cookie(SESSION_COOKIE, path="/", httponly=True, samesite="lax", secure=settings.secure_cookies)


def _remove_files(repo_ids: list, job_ids: list) -> None:
    """Clones, the review engine's outputs and the security engine's scratch copies of this user's repositories and scans."""
    out = settings.clones_dir.parent / "engine-out"
    for rid in repo_ids:
        repos.remove_clones(rid)
    for jid in job_ids:
        clone.rmtree(out / str(jid))
        clone.rmtree(out / f"{jid}-src")  # the review engine's masked copy (normally gone when its stage ends)
        clone.rmtree(security.scratch_dir(jid))
