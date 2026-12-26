"""Incremental Code Review: review only what changed since the last completed scan, and carry the rest over unchanged.

When a repository has an earlier scan whose code review finished, a new scan asks git which files changed between that scan's
commit and the new one (`git diff --name-only`, run inside the clone before its `.git` is removed: see clone.checkout), reviews
only those files, and copies the earlier findings of every unchanged reviewed file into the new scan as they were. The earlier
scan is found through `scan_cache`, keyed by repository, commit and a hash of the review engine's version and settings, so a
changed engine, setting or file list can never be served from an older answer.

It falls back to a full review, and says why, when: the earlier scan's code review didn't finish or kept no per-file record; the
engine or its settings changed; the earlier commit can't be fetched; or a full scan was asked for. The security engine is
a whole-repository analysis and always runs in full."""

import hashlib
import json
import uuid
from dataclasses import dataclass, field

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from pathlib import Path

from app import clone, review, rules, verify
from app.config import settings
from app.models import AiExplanation, Finding, Repository, ScanCache, ScanJob


def settings_hash() -> str:
    """Identifies the review engine and everything that decides what it reviews. A different value means earlier results can't be reused."""
    spec = {"engine": review.VERSION, "maxFiles": settings.review_max_files, "maxBytes": review.MAX_REVIEW_BYTES, "languages": sorted(review.REVIEWABLE), "schema": 1}
    return hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()[:32]


@dataclass
class Plan:
    """What to do about the code review of this scan: `base` is the earlier scan to build on, or None for a full review (and `reason` why)."""

    base: ScanJob | None = None
    reviewed: set[str] = field(default_factory=set)  # the files the earlier scan really reviewed
    reason: str | None = None
    asked_full: bool = False


async def plan(sessions: async_sessionmaker, job: ScanJob, repo: Repository) -> Plan:
    if (job.scan_mode or {}).get("requested") == "full":
        return Plan(asked_full=True)
    async with sessions() as db:
        prev = await db.scalar(
            select(ScanJob).where(ScanJob.repository_id == repo.id, ScanJob.id != job.id, ScanJob.status == "done", ScanJob.commit_sha.is_not(None)).order_by(ScanJob.finished_at.desc()).limit(1)
        )
        if prev is None:
            return Plan()  # the first scan: nothing to build on, and nothing to explain
        stage = (prev.stages or {}).get("review") or {}
        if stage.get("status") != "done":
            return Plan(reason="the earlier scan's code review didn't finish")
        if not isinstance(stage.get("reviewedFiles"), list):
            return Plan(reason="the earlier scan kept no record of which files it reviewed")
        cached = await db.scalar(select(ScanCache.scan_job_id).where(ScanCache.repo_url == repo.url, ScanCache.commit_sha == prev.commit_sha, ScanCache.engine_versions_hash == settings_hash()))
        if cached != prev.id:
            return Plan(reason="the review engine or its settings changed since the earlier scan")
        return Plan(base=prev, reviewed=set(stage["reviewedFiles"]))


def split(selected: list[str], plan_: Plan, changed: list[str] | None) -> tuple[list[str], list[str]] | None:
    """(files to review now, files whose findings are reused) among the files selected for review, or None for a full review.
    A file is reviewed again when it changed, or when the earlier scan didn't review it."""
    if plan_.base is None or changed is None:
        return None
    moved = set(changed)
    todo = [p for p in selected if p in moved or p not in plan_.reviewed]
    kept = [p for p in selected if p not in todo]
    return todo, kept


def label(n_changed: int, n_reused: int) -> str:
    return f"Incremental: {n_changed} changed file{'s' * (n_changed != 1)}, {n_reused} reused"


async def reused_drafts(db: AsyncSession, base: ScanJob, paths: list[str]) -> list[dict]:
    """The earlier scan's code review findings in `paths`, as drafts for the new scan, unchanged (same lines, text and fingerprint).
    A finding a re-check resolved is not carried: its code is gone. Nor are the rule pack's: it runs over every file on every scan."""
    if not paths:
        return []
    rows = (
        await db.execute(
            select(Finding, AiExplanation).outerjoin(AiExplanation, AiExplanation.finding_id == Finding.id)
            .where(Finding.scan_job_id == base.id, Finding.engine == "review", Finding.file_path.in_(paths), Finding.status != "resolved", Finding.rule_id.is_(None))
        )
    ).all()
    return [_draft(f, e) for f, e in rows]


async def remember(sessions: async_sessionmaker, repo: Repository, commit: str, job_id: uuid.UUID) -> None:
    """Record that this scan's code review finished for this commit with these settings: the next scan may build on it."""
    async with sessions() as db:
        stmt = insert(ScanCache).values(repo_url=repo.url, commit_sha=commit, engine_versions_hash=settings_hash(), scan_job_id=job_id)
        await db.execute(stmt.on_conflict_do_update(index_elements=["repo_url", "commit_sha", "engine_versions_hash"], set_={"scan_job_id": job_id}))
        await db.commit()


def _draft(f: Finding, e: AiExplanation | None, raw: dict | None = None) -> dict:
    return {
        "engine": f.engine, "category": f.category, "rule_id": f.rule_id, "cwe": f.cwe, "owasp": f.owasp, "severity": f.severity, "evidence_tier": f.evidence_tier, "title": f.title,
        "message": f.message, "file_path": f.file_path, "start_line": f.start_line, "end_line": f.end_line, "start_col": f.start_col, "end_col": f.end_col,
        "code_snippet": f.code_snippet, "fingerprint": f.fingerprint, "raw": f.raw if raw is None else raw,
        "explanation": {"what": e.what if e else "", "why": e.why if e else "", "impact": e.impact if e else "", "how_to_fix": e.how_to_fix if e else ""},
    }


async def carried_security(db: AsyncSession, base: ScanJob, changed: set[str] | None, root: Path) -> tuple[list[dict], dict[str, int]]:
    """"Update to latest" reviews only what changed and doesn't run the whole-repository security engine again, so the
    security findings of the scan it builds on are carried over by fingerprint, as drafts for the new scan:

    * a finding in a file that didn't change: as it was;
    * one in a changed file (or every file, when `changed` is None: the commits couldn't be compared): re-checked by the
      rules on the new clone (app.verify) when a rule corroborated it. A rule still matching: carried, re-checked. Otherwise
      carried and marked as not re-checked (`raw.carried.note`), so the UI says so instead of pretending it was looked at
      again. Nothing is marked Resolved here: a carried finding has no rule of its own, so only a re-check can resolve it.

    The rule pack's own findings are never carried (it runs over every file anyway)."""
    rows = (
        await db.execute(
            select(Finding, AiExplanation).outerjoin(AiExplanation, AiExplanation.finding_id == Finding.id)
            .where(Finding.scan_job_id == base.id, Finding.engine == "security", Finding.status != "resolved", Finding.rule_id.is_(None))
        )
    ).all()
    configs = rules.build_configs(root) if rows and root.is_dir() else {}
    since = (base.commit_sha or "")[:7]
    counts = {"kept": 0, "present": 0, "unverified": 0}
    drafts = []
    for f, e in rows:
        raw = {**(f.raw or {}), "carried": {"from": since}}
        if changed is None or f.file_path in changed:
            try:
                text = clone.read_raw(root, f.file_path)
            except (OSError, PermissionError):
                text = None
            witness = verify.witness_rules(f)
            verdict = verify.judge(f, witness, {**configs, **({f.file_path: text} if text is not None else {})}) if witness else None
            if verdict is None:
                raw["carried"]["note"] = f"{f.file_path} changed since the scan of {since}, and the security engine didn't run on this update: re-check it, or run a full scan, to confirm."
                counts["unverified"] += 1
            else:
                counts["present"] += 1
        else:
            counts["kept"] += 1
        drafts.append(_draft(f, e, raw))
    return drafts, counts
