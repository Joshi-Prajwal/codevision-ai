"""One scan's stored results in a plain shape, for reports, exports and comparisons.

Everything here reads the database only: no model, no GitHub, no clone. A scan is a `ScanJob` with its findings, which
becomes a `Source`, so the report, the exports and the compare view all say the same thing about the same scan."""

import uuid
from dataclasses import dataclass, field
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import clone, events
from app.models import Finding, Repository, ScanJob
from app.repos import _iso, any_engine_ran, engine_ran

SEVERITIES = ("critical", "high", "medium", "low", "info")
TIERS = ("deterministic", "ai_suggestion", "validated")
ENGINES = ("review", "security")

MAX_POC_CHARS = 4000


@dataclass
class Source:
    repo: Repository
    job: ScanJob | None
    status: str  # done | failed | cancelled
    commit: str
    branch: str
    started_at: datetime | None
    finished_at: datetime | None
    queued_at: datetime | None
    trigger: str
    mode: dict | None
    engines: list[str]
    stages: dict
    findings: list[dict] = field(default_factory=list)

    baseline: set[str] | None = None  # fingerprints marked as known (app.baseline); None when the repository has no baseline
    baseline_info: dict | None = None  # {"setAt", "commit", "count"}

    @property
    def scan_id(self) -> str | None:
        return str(self.job.id) if self.job else None

    @property
    def ran(self) -> list[str]:
        """The engines that actually produced results (finished, or stopped early with findings kept)."""
        return [e for e in ENGINES if engine_ran(self.stages.get(e))]

    def open(self) -> list[dict]:
        return [f for f in self.findings if f["status"] == "open"]


def masked_poc(poc: dict | None) -> dict | None:
    """The proof of concept of a Validated finding with secrets masked again and cut to a sane length. Never more than stored."""
    if not poc:
        return None
    out = {}
    for key in ("steps", "code", "output"):
        value = poc.get(key)
        if isinstance(value, str):
            out[key] = clone.mask_secrets(value)[:MAX_POC_CHARS]
    return out or None


def finding_row(f: Finding, fix_status: str | None = None) -> dict:
    return {
        "id": str(f.id), "engine": f.engine, "category": f.category, "severity": f.severity, "tier": f.evidence_tier, "title": clone.mask_secrets(f.title), "message": clone.mask_secrets(f.message),
        "file": f.file_path, "line": f.start_line, "endLine": f.end_line, "startCol": f.start_col, "endCol": f.end_col, "status": f.status,
        "dismissedReason": f.dismissed_reason, "dismissedNote": f.dismissed_note, "resolvedAt": _iso(f.resolved_at), "reopened": bool(f.reopened_at), "fingerprint": f.fingerprint,
        "ruleId": f.rule_id, "corroboratedBy": [c["ruleId"] for c in f.corroboration or []], "cwe": f.cwe,
        "poc": masked_poc(f.poc) if f.evidence_tier == "validated" else None, "fix": fix_status,
    }


async def job_source(db: AsyncSession, repo: Repository, job: ScanJob) -> Source:
    from app.findings import baseline_info, baseline_known, latest_fixes  # noqa: PLC0415 (findings imports repos, which this module's callers import too)

    rows = (await db.scalars(select(Finding).where(Finding.scan_job_id == job.id).order_by(Finding.file_path, Finding.start_line))).all()
    fixes = await latest_fixes(db, [f.id for f in rows])
    return Source(
        repo=repo, job=job, status=job.status, commit=job.commit_sha or "", branch=job.branch, started_at=job.started_at, finished_at=job.finished_at, queued_at=job.queued_at,
        trigger=job.trigger, mode=job.scan_mode if (job.scan_mode or {}).get("label") else None, engines=list(job.engines), stages=job.stages or {},
        findings=[finding_row(f, fixes[f.id].status if f.id in fixes else None) for f in rows],
        baseline=baseline_known(repo) if repo.baseline else None, baseline_info=baseline_info(repo),
    )


async def own_repo_jobs(db: AsyncSession, repo: Repository) -> list[ScanJob]:
    """Finished scans of a repository, newest first."""
    return list((await db.scalars(select(ScanJob).where(ScanJob.repository_id == repo.id, ScanJob.status.in_(events.FINISHED)).order_by(ScanJob.finished_at.desc().nulls_last(), ScanJob.queued_at.desc()))).all())


async def latest_source(db: AsyncSession, repo: Repository) -> Source | None:
    """What the repository's views show: the newest finished scan in which an engine ran (of the branch the workspace is
    viewing, when one was picked), else the newest finished scan, which has no results to count; None before any scan has
    finished."""
    jobs = await own_repo_jobs(db, repo)
    ran = next((j for j in jobs if j.status == "done" and any_engine_ran(j) and (not repo.viewed_branch or j.branch == repo.viewed_branch)), None)
    if ran:
        return await job_source(db, repo, ran)
    return await job_source(db, repo, jobs[0]) if jobs else None


def job_by_id_query(job_id: uuid.UUID):
    return select(ScanJob, Repository).join(Repository, Repository.id == ScanJob.repository_id).where(ScanJob.id == job_id)
