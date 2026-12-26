"""Findings of a repository's latest reviewed scan, and dismissing one.

Shapes follow frontend/src/lib/types.ts (Finding, ScanMeta). Evidence tiers map 1:1:
deterministic → "deterministic", ai_suggestion → "ai", validated → "validated" (Rule 4)."""

import asyncio
import uuid
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import clone, events, patching
from app.auth import current_user, same_origin
from app.db import get_db
from app.models import AiExplanation, Finding, FixSuggestion, Repository, ScanJob, User
from app.repos import _iso, any_engine_ran, done_scans, job_out, severity_counts
from app.schemas import Strict

router = APIRouter()
EVIDENCE = {"deterministic": "deterministic", "ai_suggestion": "ai", "validated": "validated"}
LANGUAGE_NAMES = {"typescript": "TypeScript", "javascript": "JavaScript", "csharp": "C#", "cpp": "C++", "html": "HTML", "css": "CSS", "scss": "SCSS", "sql": "SQL", "json": "JSON", "yaml": "YAML", "hcl": "HCL", "php": "PHP"}


def baseline_known(repo: Repository) -> set[str]:
    """The fingerprints marked as known by the repository's baseline (empty when it has none)."""
    return set((repo.baseline or {}).get("fingerprints") or [])


def baseline_info(repo: Repository) -> dict | None:
    b = repo.baseline
    return {"setAt": b["at"], "commit": b.get("commit"), "count": b["count"]} if b else None


def _validation(f: Finding) -> dict | None:
    """The proof of concept for a Validated finding (masked): only when the security engine's sandbox ran it."""
    if f.evidence_tier != "validated" or not f.poc:
        return None
    output = f.poc.get("output")
    commands = "\n".join(f"$ {line}" for line in (f.poc.get("code") or "").splitlines() if line.strip())  # shown as commands, then what it printed
    artifact = commands + (f"\n{output}" if output else "")
    return {
        "kind": "poc", "status": "passed", "artifact": artifact.strip(),
        "steps": [{"id": "poc", "label": "The proof of concept ran in the engine's sandbox without error", "status": "passed", "log": f.poc.get("steps") or None}],
    }


def fix_out(x: FixSuggestion, full: bool = False) -> dict:
    """A fix suggestion for the UI. The diff is masked (it is stored that way); `full` adds it to the payload."""
    before, after = patching.before_after(x.diff) if x.diff else ("", "")
    v = x.validation or {}
    added, removed = patching.changed(x.diff) if x.diff else ([], [])
    return {
        "id": str(x.id), "findingId": str(x.finding_id), "filePath": x.file_path, "status": x.status, "summary": x.summary,
        "rationale": v.get("rationale", ""), "confidence": x.confidence, "checks": v.get("checks", []), "flags": v.get("flags", []),
        "before": before, "after": after, "added": len(added), "removed": len(removed),
        **({"branch": x.branch} if x.branch else {}), **({"prUrl": x.pr_url} if x.pr_url else {}), **({"prNumber": x.pr_number} if x.pr_number else {}),
        **({"error": x.error} if x.error else {}), "createdAt": _iso(x.created_at),
        **({"merged": True} if x.merged else {}), **({"closedAt": _iso(x.closed_at)} if x.closed_at else {}),
        **({"revertPrUrl": x.revert_pr_url, "revertPrNumber": x.revert_pr_number, "revertState": x.revert_state} if x.revert_pr_number else {}),
        **({"broader": v["broader"]} if v.get("broader") else {}),
        **({"ruleCheck": v["ruleCheck"]} if v.get("ruleCheck") else {}),
        **({"diff": x.diff} if full else {}),
    }


def after_merge(f: Finding, fix: FixSuggestion | None, prior: FixSuggestion | None = None, commit: str | None = None) -> dict | None:
    """What is known about an Open finding once a fix for it was merged. "present": a re-check after the merge, or a later
    scan, still finds it (`by` says which). "unverified": merged, and nothing has re-checked it since. A finding is
    Resolved only by a re-check, never by a merge."""
    if f.status != "open":
        return None
    if fix is not None and fix.merged:
        pr = {"prNumber": fix.pr_number, "prUrl": fix.pr_url}
        rc = f.recheck or {}
        merged_at = _iso(fix.closed_at) if fix.closed_at else ""
        if rc.get("result") == "present" and str(rc.get("at") or "") >= merged_at:
            return {"state": "present", "by": rc.get("by") or "recheck", "note": rc.get("note"), **pr}
        return {"state": "unverified", **pr}
    if prior is not None and prior.merged:
        note = f"The fix in pull request #{prior.pr_number} was merged, and the re-scan{f' of commit {commit}' if commit else ''} still reports this finding."
        return {"state": "present", "by": "rescan", "note": note, "prNumber": prior.pr_number, "prUrl": prior.pr_url}
    return None


def finding_out(f: Finding, e: AiExplanation | None, repo_id: uuid.UUID, fix: FixSuggestion | None = None, prior: FixSuggestion | None = None, commit: str | None = None) -> dict:
    validation = _validation(f)
    merge = after_merge(f, fix, prior, commit)
    return {
        "id": str(f.id),
        "repoId": str(repo_id),
        "engine": f.engine,
        "category": f.category,
        "severity": f.severity,
        "evidence": EVIDENCE[f.evidence_tier],
        "status": f.status,
        "title": f.title,
        "message": f.message,
        "filePath": f.file_path,
        "anchor": f.code_snippet or "",
        "line": f.start_line,
        **({"ruleId": f.rule_id} if f.rule_id else {}),
        **({"corroboratedBy": f.corroboration} if f.corroboration else {}),
        **({"cwe": f.cwe} if f.cwe else {}),
        **({"cvss": f.raw["cvss"]} if f.raw and isinstance(f.raw.get("cvss"), (int, float)) else {}),
        **({"analysis": "built-in"} if f.raw and f.raw.get("analysis") == "built-in" else {}),  # app.direct, not an engine's container
        **({"carried": f.raw["carried"]} if f.raw and isinstance(f.raw.get("carried"), dict) else {}),  # "Update to latest" carried it over
        **({"poc": f.poc} if f.poc else {}),
        **({"validation": validation} if validation else {}),
        "explanation": {
            "what": e.what if e else "",
            "why": e.why if e else "",
            "impact": e.impact if e else "",
            "howToFix": e.how_to_fix if e else "",
            **({"attackerView": e.attacker_view} if e and e.attacker_view else {}),
            "generated": bool(e and e.source == "assistant"),
        },
        **({"fix": fix_out(fix)} if fix else {}),
        **({"resolvedAt": _iso(f.resolved_at or f.dismissed_at)} if (f.resolved_at or f.dismissed_at) else {}),
        **({"dismissal": {"reason": f.dismissed_reason, "note": f.dismissed_note}} if f.status in ("dismissed", "fixed") and f.dismissed_reason else {}),
        **({"recheck": f.recheck} if f.recheck else {}),
        **({"reopenedAt": _iso(f.reopened_at)} if f.reopened_at else {}),
        **({"afterMerge": merge} if merge else {}),
    }


def _languages(root: Path) -> tuple[int, list[dict]]:
    """(files, lines of code by language, largest first) of the clone."""
    loc: Counter = Counter()
    files = clone.tree(root)
    for f in files:
        if f["language"] in ("plaintext", "markdown"):
            continue
        with open(root / f["path"], "rb") as fh:
            loc[LANGUAGE_NAMES.get(f["language"], f["language"].capitalize())] += sum(1 for _ in fh)
    return len(files), [{"name": name, "loc": n} for name, n in loc.most_common(6)]


def _ran(job: ScanJob, name: str) -> dict | None:
    stage = (job.stages or {}).get(name)
    return stage if stage and stage["status"] in ("done", "partial") else None


async def changed_since(repo: Repository, user: User, scanned: str, shown: str) -> set[str] | None:
    """The files that changed between the scanned commit and the commit on screen, from GitHub's compare (cached per pair of commits). None:
    GitHub could not say, or the list is cut short, so every finding is treated as possibly moved: honest, never "unchanged" by guess."""
    from app import freshness, headsync

    key = (repo.id, scanned, shown)
    if (hit := freshness._compares.get(("files",) + key)) is not None:
        return hit.get("files")
    changes, truncated = await headsync._changes(repo, user, scanned, shown)
    files = None if changes is None or truncated else {c["path"] for c in changes} | {c["from"] for c in changes if c.get("from")}
    freshness._compares[("files",) + key] = {"files": files}
    return files


@router.get("/repos/{repo_id}/findings")
async def repo_findings(repo_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The latest scan where at least one engine ran, with its findings from both engines (every status: the
    UI filters), and each engine's stage outcome."""
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    jobs = (await db.scalars(done_scans(repo))).all()
    ran = next((j for j in jobs if any_engine_ran(j)), None)
    latest = jobs[0] if jobs else None
    if not ran:
        stages = (latest.stages or {}) if latest else {}
        return {"job": job_out(latest) if latest else None, "review": stages.get("review"), "security": stages.get("security"), "meta": None, "findings": []}
    rows = (
        await db.execute(
            select(Finding, AiExplanation)
            .outerjoin(AiExplanation, AiExplanation.finding_id == Finding.id)
            .where(Finding.scan_job_id == ran.id)
            .order_by(Finding.file_path, Finding.start_line)
        )
    ).all()
    files, languages = (0, [])
    if repo.clone_path and Path(repo.clone_path).is_dir():
        files, languages = await asyncio.to_thread(_languages, Path(repo.clone_path))
    review, security = (ran.stages or {}).get("review"), (ran.stages or {}).get("security")
    shown = (repo.clone_commits or {}).get(ran.branch)  # the commit the files on screen are at, when a sync moved them past the scan
    meta = {
        "repoId": str(repo.id),
        "branch": ran.branch,
        "commit": (ran.commit_sha or "")[:7],
        "displayedCommit": (shown or ran.commit_sha or "")[:7],
        "finishedAt": _iso(ran.finished_at),
        "durationSec": round((ran.finished_at - ran.started_at).total_seconds()) if ran.started_at and ran.finished_at else 0,
        "filesScanned": max((review or {}).get("reviewed") or 0, (security or {}).get("files") or 0) or files,
        "languages": languages,
    }
    counts = await severity_counts(db, [ran.id])
    fixes = await latest_fixes(db, [f.id for f, _ in rows])
    prior = await merged_before(db, repo.id, ran.id, {f.fingerprint for f, _ in rows if f.fingerprint and f.id not in fixes})
    commit = (ran.commit_sha or "")[:7] or None
    moved = await changed_since(repo, user, ran.commit_sha, shown) if shown and ran.commit_sha and not shown.startswith(ran.commit_sha[:7]) else None
    known_prints = baseline_known(repo) if repo.baseline else None
    from app.issues import issues_by_key

    opened = await issues_by_key(db, repo.id)
    return {
        "job": job_out(ran, counts.get(ran.id)), "review": review, "security": security, "meta": meta,
        "findings": [
            {
                **finding_out(f, e, repo.id, fixes.get(f.id), prior.get(f.fingerprint or "") if f.id not in fixes else None, commit),
                **({"sinceBaseline": f.fingerprint not in known_prints} if known_prints is not None else {}),
                **({"fromEarlierCommit": moved is None or f.file_path in moved} if shown and ran.commit_sha and not shown.startswith(ran.commit_sha[:7]) else {}),
                **({"issue": opened[k]} if (k := f.fingerprint or f"finding:{f.id}") in opened else {}),
            }
            for f, e in rows
        ],
        "baseline": baseline_info(repo), "resolved": await resolved_summary(db, repo.id, ran.id), "reopened": sum(1 for f, _ in rows if f.reopened_at and f.status == "open"),
    }


async def resolved_summary(db: AsyncSession, repo_id: uuid.UUID, latest_job_id: uuid.UUID | None) -> dict:
    """Findings a re-check confirmed Resolved, across the repository's scans, one per fingerprint, newest first. One that the
    latest scan reports open again is not resolved any more (it was reopened), so it is not counted."""
    rows = (
        await db.scalars(
            select(Finding).join(ScanJob, ScanJob.id == Finding.scan_job_id)
            .where(ScanJob.repository_id == repo_id, Finding.status == "resolved").order_by(Finding.resolved_at.desc())
        )
    ).all()
    back = set(await db.scalars(select(Finding.fingerprint).where(Finding.scan_job_id == latest_job_id, Finding.status == "open"))) if latest_job_id else set()
    seen: set[str] = set()
    items = []
    for f in rows:
        key = f.fingerprint or str(f.id)
        if key in seen or f.fingerprint in back:
            continue
        seen.add(key)
        items.append({"id": str(f.id), "title": f.title, "severity": f.severity, "engine": f.engine, "filePath": f.file_path, "resolvedAt": _iso(f.resolved_at)})
    return {"count": len(items), "items": items[:50]}


async def merged_before(db: AsyncSession, repo_id: uuid.UUID, job_id: uuid.UUID, fingerprints: set[str]) -> dict[str, FixSuggestion]:
    """For findings of this scan without a fix of their own: a merged fix of the same finding (same fingerprint) in an
    earlier scan of the repository. That the scan reports it again means the merge didn't remove it."""
    if not fingerprints:
        return {}
    rows = (
        await db.execute(
            select(Finding.fingerprint, FixSuggestion)
            .join(FixSuggestion, FixSuggestion.finding_id == Finding.id)
            .join(ScanJob, ScanJob.id == Finding.scan_job_id)
            .where(ScanJob.repository_id == repo_id, ScanJob.id != job_id, Finding.fingerprint.in_(fingerprints), FixSuggestion.merged.is_(True))
            .order_by(FixSuggestion.created_at)
        )
    ).all()
    return {fp: x for fp, x in rows}  # oldest first, so the newest merge wins


async def latest_fixes(db: AsyncSession, finding_ids: list[uuid.UUID]) -> dict[uuid.UUID, FixSuggestion]:
    """Each finding's current fix suggestion: the newest one that hasn't been superseded."""
    if not finding_ids:
        return {}
    rows = (await db.scalars(select(FixSuggestion).where(FixSuggestion.finding_id.in_(finding_ids), FixSuggestion.status != "superseded").order_by(FixSuggestion.created_at))).all()
    return {x.finding_id: x for x in rows}  # oldest first, so the newest wins


class DismissIn(Strict):
    reason: Literal["fixed", "ignore", "false_positive"] = "ignore"
    note: str | None = Field(None, max_length=500)  # why, in the developer's words (Ignore with reason)


@router.post("/findings/{finding_id}/dismiss", dependencies=[Depends(same_origin)])
async def dismiss(finding_id: uuid.UUID, body: DismissIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Hide a finding from counts and the editor. Its fingerprint keeps it hidden on re-scans of the same code."""
    row = (
        await db.execute(
            select(Finding, ScanJob)
            .join(ScanJob, ScanJob.id == Finding.scan_job_id)
            .where(Finding.id == finding_id, ScanJob.user_id == user.id)
        )
    ).first()
    if not row:
        raise HTTPException(404, "Finding not found.")
    finding, job = row
    finding.status = "fixed" if body.reason == "fixed" else "dismissed"
    finding.dismissed_reason = body.reason
    finding.dismissed_at = datetime.now(UTC)
    note = " ".join((body.note or "").split())
    finding.dismissed_note = clone.mask_secrets(note) if note else None
    await db.commit()
    explanation = await db.scalar(select(AiExplanation).where(AiExplanation.finding_id == finding.id))
    counts = await severity_counts(db, [job.id])
    await events.publish(user.id, {"type": "job", "job": job_out(job, counts.get(job.id))})
    return finding_out(finding, explanation, job.repository_id)
