"""Build the coverage map and the engine run record for one scan, and the JobContext a Worker needs.

The production pipeline (app.pipeline) runs the reviewer and attacker through their stage functions and the auditor
through app.pipeline.auditor_stage; this module turns what those stages did into one honest coverage map (every file and
line range, by Worker, with exclusions and what was not reached) and one ``engine_runs`` row (each Worker's state and
timings). Coverage is never overstated: a Worker's examined lines come from what it actually reviewed."""

from __future__ import annotations

import uuid
from pathlib import Path

from sqlalchemy import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app import providers
from app.engine import attacker, reviewer
from app.engine.protocol import Coverage, JobContext, merge_coverage
from app.engine.threat_model import from_repo_or_stored
from app.models import EngineRun


def context(job, repo, root: Path, access: providers.Access, threat_model: str | None, stop=None, changed=None) -> JobContext:
    tm = from_repo_or_stored(root, threat_model)
    return JobContext(
        job_id=job.id,
        repository_id=repo.id,
        root=root,
        access=access,
        branch=job.branch,
        commit_sha=job.commit_sha,
        threat_model=tm.raw,
        changed_files=changed,
        _stop=stop,
    )


def coverage_for_scan(root: Path, stages: dict, auditor_cov: Coverage | None) -> Coverage:
    """One coverage map over the Workers that ran. The reviewer's examined lines are the files it reviewed; the
    attacker's are the files it was handed; the auditor's are what it opened. A stage that was skipped or failed
    contributes its planned files as "not covered"."""
    parts: list[Coverage] = []
    review_stage = stages.get("review") or {}
    if review_stage.get("status") in ("done", "partial"):
        cov = reviewer._plan_review(root)
        reviewer._narrow_examined(cov, review_stage.get("reviewedFiles") or [])
        parts.append(cov)
    sec = stages.get("security") or {}
    if sec.get("status") in ("done", "partial"):
        parts.append(attacker._plan_security(root))
    if auditor_cov is not None:
        parts.append(auditor_cov)
    return merge_coverage(parts) if parts else Coverage()


async def persist(db: AsyncSession, scan_job_id: uuid.UUID, states: dict, coverage: Coverage) -> None:
    """Write (or replace) the engine run record for this scan. Counters and kinds only — never a provider or model."""
    await db.execute(
        insert(EngineRun).values(id=uuid.uuid4(), scan_job_id=scan_job_id, workers=states, coverage=coverage.summary())
    )
