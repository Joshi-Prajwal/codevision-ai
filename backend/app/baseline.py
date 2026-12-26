"""Baseline: mark a repository's current open findings as known, so the views and the report can show only what is new since.

A baseline is a set of fingerprints (the same code and kind of issue, wherever it moves), kept on the repository. Setting it
changes no finding and hides nothing by itself: findings simply carry `sinceBaseline` (false for a known one), and the
report and the SARIF export say which results are new. It is reversible (DELETE) and every change is written to `audit_log`."""

import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import current_user, same_origin
from app.db import get_db
from app.findings import baseline_info as info
from app.fixes import _audit, _full_name
from app.models import Finding, Repository, ScanJob, User
from app.repos import _iso, any_engine_ran, done_scans

router = APIRouter()


async def _own(db: AsyncSession, user: User, repo_id: uuid.UUID) -> Repository:
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    return repo


@router.post("/repos/{repo_id}/baseline", dependencies=[Depends(same_origin)])
async def set_baseline(repo_id: uuid.UUID, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Make the open findings of the repository's latest scan with results its baseline (replacing an earlier one)."""
    repo = await _own(db, user, repo_id)
    jobs = (await db.scalars(done_scans(repo))).all()
    job = next((j for j in jobs if any_engine_ran(j)), None)
    if job is None:
        raise HTTPException(409, "There are no scan results to mark as a baseline yet.")
    prints = sorted({fp for fp in await db.scalars(select(Finding.fingerprint).where(Finding.scan_job_id == job.id, Finding.status == "open", Finding.fingerprint.is_not(None)))})
    replaced = repo.baseline is not None
    repo.baseline = {"fingerprints": prints, "at": _iso(datetime.now(UTC)), "scanId": str(job.id), "commit": (job.commit_sha or "")[:7], "count": len(prints)}
    await db.commit()
    await _audit(request, user, "baseline.set", repo.id, repo=_full_name(repo), scan=str(job.id), findings=len(prints), replaced=replaced)
    return {"baseline": info(repo)}


@router.delete("/repos/{repo_id}/baseline", dependencies=[Depends(same_origin)])
async def clear_baseline(repo_id: uuid.UUID, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Remove the baseline: every finding counts as new again. Idempotent."""
    repo = await _own(db, user, repo_id)
    had = repo.baseline is not None
    repo.baseline = None
    await db.commit()
    await _audit(request, user, "baseline.clear", repo.id, repo=_full_name(repo), had_baseline=had)
    return {"baseline": None}
