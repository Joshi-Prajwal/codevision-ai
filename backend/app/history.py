"""Scan history from the database, and comparing two scans of a repository.

`GET /history` lists a user's finished scans (status, engines, counts, duration, commit, what started it) with filters.
Counts are what each scan reported when it finished (stored on the scan), so a later dismissal or re-check does not rewrite
history; the repository's current numbers are in its overview. `GET /repos/{id}/compare` sets two scans side by side by
fingerprint: New, Fixed, Unchanged, Reopened."""

import uuid
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app import events
from app.auth import current_user
from app.db import get_db
from app.models import Finding, FixSuggestion, Repository, ScanJob, User
from app.report import health_band, health_score
from app.repos import _iso, analysis_label, any_engine_ran, engine_ran, severity_counts

router = APIRouter()


def _seconds(job: ScanJob) -> int | None:
    """How long the scan ran. None for one that never started (cancelled while queued): its wait is not a run time."""
    start = job.started_at
    return max(0, round((job.finished_at - start).total_seconds())) if job.finished_at and start else None


def _why_empty(job: ScanJob) -> str | None:
    """Why a scan that finished produced no results (never shown as clean)."""
    if job.status == "failed":
        return job.error or "The scan failed."
    if job.status == "cancelled":
        return "The scan was cancelled."
    if job.status == "done" and not any_engine_ran(job):
        parts = [f"{ {'review': 'Code review', 'security': 'Security engine'}[n] }: {(job.stages or {}).get(n, {}).get('message') or (job.stages or {}).get(n, {}).get('status') or 'did not run'}" for n in job.engines]
        rules = (job.stages or {}).get("rules") or {}
        only = f"Rules only: the deterministic rules ran and found {rules.get('findings', 0)}, but no engine did. " if rules.get("status") == "done" else ""
        return only + "No engine produced results. " + "; ".join(parts)
    return None


@router.get("/history")
async def history(
    repo_id: uuid.UUID | None = Query(default=None, alias="repoId"),
    status: Literal["done", "failed", "cancelled"] | None = None,
    engine: Literal["review", "security"] | None = None,
    trigger: Literal["add", "manual", "rescan", "update"] | None = None,
    limit: int = Query(default=200, ge=1, le=500),
    user: User = Depends(current_user),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """The user's finished scans, newest first. A scan in which no engine ran has no counts and no health score."""
    repos = {r.id: r for r in (await db.scalars(select(Repository).where(Repository.user_id == user.id))).all()}
    query = select(ScanJob).where(ScanJob.user_id == user.id, ScanJob.status.in_(events.FINISHED), ScanJob.repository_id.in_(list(repos)))
    if repo_id:
        query = query.where(ScanJob.repository_id == repo_id)
    if status:
        query = query.where(ScanJob.status == status)
    if engine:
        query = query.where(ScanJob.engines.contains([engine]))
    if trigger:
        query = query.where(ScanJob.trigger == trigger)
    jobs = (await db.scalars(query.order_by(ScanJob.finished_at.desc().nulls_last(), ScanJob.queued_at.desc()).limit(limit))).all()
    ids = [j.id for j in jobs]
    now_open = await severity_counts(db, ids)
    resolved = dict((await db.execute(select(Finding.scan_job_id, func.count()).where(Finding.scan_job_id.in_(ids), Finding.status == "resolved").group_by(Finding.scan_job_id))).all()) if ids else {}
    fixes: dict[uuid.UUID, dict] = {}
    if ids:
        for job_id, fix_status, n in (await db.execute(select(Finding.scan_job_id, FixSuggestion.status, func.count()).join(FixSuggestion, FixSuggestion.finding_id == Finding.id).where(Finding.scan_job_id.in_(ids)).group_by(Finding.scan_job_id, FixSuggestion.status))).all():
            fixes.setdefault(job_id, {})[fix_status] = n
    entries = []
    for j in jobs:
        ran = j.status == "done" and any_engine_ran(j)
        counts = ((j.summary or {}).get("counts") or now_open.get(j.id)) if ran else None
        score = health_score(counts) if counts is not None else None
        entries.append({
            "id": str(j.id), "repoId": str(j.repository_id), "repo": f"{repos[j.repository_id].owner}/{repos[j.repository_id].name}", "branch": j.branch, "commit": (j.commit_sha or "")[:7],
            "status": j.status, "trigger": j.trigger, "engines": j.engines, "outcomes": {n: (j.stages or {}).get(n, {}).get("status", "not run") for n in j.engines},
            "ranEngines": [n for n in j.engines if engine_ran((j.stages or {}).get(n))], "mode": (j.scan_mode or {}).get("label"), "analysis": analysis_label(j),
            "startedAt": _iso(j.started_at or j.queued_at), "finishedAt": _iso(j.finished_at), "durationSec": _seconds(j),
            "counts": counts, "total": sum(counts.values()) if counts is not None else None, "openNow": now_open.get(j.id),
            "health": {"score": score, "label": health_band(score)[1]} if score is not None else None,
            "resolved": resolved.get(j.id, 0), "fixes": fixes.get(j.id, {}), "error": _why_empty(j),
        })
    return {"entries": entries, "repos": [{"id": str(r.id), "fullName": f"{r.owner}/{r.name}"} for r in repos.values()]}


# ── Compare ──────────────────────────────────────────────────────────────────


def _key(f: Finding) -> str:
    return f.fingerprint or f"{f.file_path}|{f.category}|{' '.join((f.code_snippet or f.title).split())}"


def _brief(f: Finding) -> dict:
    return {"id": str(f.id), "title": f.title, "severity": f.severity, "engine": f.engine, "tier": f.evidence_tier, "file": f.file_path, "line": f.start_line, "status": f.status}


def compare_findings(base: list[Finding], head: list[Finding]) -> dict[str, list[Finding]]:
    """New / Fixed / Unchanged / Reopened between two scans' findings (already limited to the engines that ran in both).
    New: open in `head`, never seen in `base`. Fixed: open in `base`, gone from `head` (a finding `head` carries as dismissed
    is a decision, not a fix). Unchanged: open in both. Reopened: open in `head` after being Resolved by a re-check."""
    base_all = {_key(f): f for f in base}
    base_open = {k: f for k, f in base_all.items() if f.status == "open"}
    base_resolved = {k for k, f in base_all.items() if f.status == "resolved"}
    head_all = {_key(f): f for f in head}
    head_open = {k: f for k, f in head_all.items() if f.status == "open"}
    out: dict[str, list[Finding]] = {"new": [], "fixed": [], "unchanged": [], "reopened": []}
    for k, f in head_open.items():
        if f.reopened_at or k in base_resolved:
            out["reopened"].append(f)
        elif k in base_open:
            out["unchanged"].append(f)
        elif k not in base_all:
            out["new"].append(f)
    for k, f in base_open.items():
        h = head_all.get(k)
        if h is None or h.status == "resolved":
            out["fixed"].append(f)
    return out


@router.get("/repos/{repo_id}/compare")
async def compare(repo_id: uuid.UUID, base: uuid.UUID, head: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Two scans of one repository by fingerprint. Only engines that produced results in both are compared, and the answer says which."""
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    jobs = {j.id: j for j in (await db.scalars(select(ScanJob).where(ScanJob.id.in_([base, head]), ScanJob.repository_id == repo.id))).all()}
    if base not in jobs or head not in jobs:
        raise HTTPException(404, "Scan not found.")
    a, b = jobs[base], jobs[head]
    for job in (a, b):
        if job.status != "done" or not any_engine_ran(job):
            raise HTTPException(409, f"The scan of {(job.commit_sha or '')[:7] or 'that commit'} has no results to compare: no engine finished in it.")
    common = [e for e in ("review", "security") if engine_ran((a.stages or {}).get(e)) and engine_ran((b.stages or {}).get(e))]
    if not common:
        raise HTTPException(409, "No engine produced results in both scans, so they can't be compared.")

    async def findings(job: ScanJob) -> list[Finding]:
        return list((await db.scalars(select(Finding).where(Finding.scan_job_id == job.id, Finding.engine.in_(common)))).all())

    result = compare_findings(await findings(a), await findings(b))
    names = {"review": "code review", "security": "security engine"}
    ran_a, ran_b = {e for e in names if engine_ran((a.stages or {}).get(e))}, {e for e in names if engine_ran((b.stages or {}).get(e))}
    note = f"Compared on the {' and '.join(names[e] for e in common)} only: the other engine produced results in just one of the two scans." if ran_a != ran_b else None
    side = lambda j: {"id": str(j.id), "commit": (j.commit_sha or "")[:7], "branch": j.branch, "finishedAt": _iso(j.finished_at), "mode": (j.scan_mode or {}).get("label")}  # noqa: E731
    return {
        "base": side(a), "head": side(b), "compared": common, "note": note,
        "counts": {k: len(v) for k, v in result.items()}, **{k: [_brief(f) for f in sorted(v, key=lambda f: (["critical", "high", "medium", "low", "info"].index(f.severity), f.file_path, f.start_line))] for k, v in result.items()},
    }
