"""Reports, built from stored data only.

A report is a function of what the database already holds about one scan (its findings, stage records and timings, the
repository's fixes and re-checks): no model call, no GitHub call, no clone. It states what the scan covered and what it did
not: files skipped as too large, files that failed, stages that failed or stopped early. The health score is computed only
for a scan that finished (`done`) with at least one engine run, by the formula documented in docs/03-TECHNICAL.md.

`GET /repos/{id}/reports` lists a repository's reports, `POST /repos/{id}/reports` builds (or rebuilds) one for a scan,
`GET /reports/{id}` returns it and `GET /reports/{id}/pdf` renders it as a PDF (app/pdf.py)."""

import math
import re
import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app import pdf
from app.auth import current_user, same_origin
from app.db import get_db
from app.findings import resolved_summary
from app.models import Finding, FixSuggestion, Report, Repository, ScanJob, User
from app.repos import _iso
from app.revert import _repo_fixes
from app.scandata import ENGINES, SEVERITIES, TIERS, Source, job_source, latest_source
from app.schemas import Strict

router = APIRouter()
VERSION = 1
LISTED_FINDINGS = 100  # findings stored in a report (the counts are always exact)

# The health score (docs/03-TECHNICAL.md, "Health score"): risk weight per open finding, a saturating decay, critical cap.
WEIGHT = {"critical": 25, "high": 6, "medium": 2, "low": 0.5, "info": 0}
DECAY = 264
CRITICAL_CAP = 59
FILE_DECAY = 25


def _half_up(x: float) -> int:
    return int(math.floor(x + 0.5))  # the way the UI rounds (JavaScript's Math.round), not Python's banker's rounding


def weight_of(counts: dict) -> float:
    return sum(counts.get(s, 0) * WEIGHT[s] for s in SEVERITIES)


def health_score(counts: dict) -> int:
    score = _half_up(100 * math.exp(-weight_of(counts) / DECAY))
    return min(score, CRITICAL_CAP) if counts.get("critical", 0) > 0 else score


def health_band(score: int) -> tuple[str, str]:
    if score >= 80:
        return "healthy", "Healthy"
    if score >= 60:
        return "fair", "Fair"
    if score >= 40:
        return "needs-work", "Needs work"
    return "at-risk", "At risk"


def severity_counts(findings: list[dict]) -> dict:
    out = dict.fromkeys(SEVERITIES, 0)
    for f in findings:
        out[f["severity"]] += 1
    return out


def health_of(source: Source, counts: dict) -> tuple[dict | None, str | None]:
    """(the score, or None) and, when None, why. Never for a scan that failed, was cancelled, or in which no engine ran."""
    if source.status != "done":
        return None, f"No health score: the scan {'failed' if source.status == 'failed' else 'was cancelled'}, so it did not measure the code."
    if not source.ran:
        return None, "No health score: no engine produced results in this scan."
    score = health_score(counts)
    band, label = health_band(score)
    names = {"review": "code review", "security": "security engine"}
    missing = [names[e] for e in source.engines if e not in source.ran]
    partial = [names[e] for e in source.ran if (source.stages.get(e) or {}).get("status") == "partial"]
    notes = ([f"the {' and '.join(missing)} did not produce results"] if missing else []) + ([f"the {' and '.join(partial)} stopped early"] if partial else [])
    basis = f"Computed from the open findings of what was analysed; {' and '.join(notes)}." if notes else None
    return {"score": score, "band": band, "label": label, "complete": not notes, "basis": basis}, None


def _top_files(open_findings: list[dict], limit: int = 10) -> list[dict]:
    by_file: dict[str, list[dict]] = {}
    for f in open_findings:
        by_file.setdefault(f["file"], []).append(f)
    out = []
    for path, items in by_file.items():
        counts = severity_counts(items)
        w = weight_of(counts)
        out.append({"path": path, "total": len(items), "counts": counts, "risk": _half_up(100 * (1 - math.exp(-w / FILE_DECAY))), "_w": w})
    out.sort(key=lambda r: (-r["_w"], -r["total"], r["path"]))
    return [{k: v for k, v in r.items() if k != "_w"} for r in out[:limit]]


def _fix_activity(fixes: list[tuple[FixSuggestion, Finding]]) -> dict:
    counts = {"suggested": 0, "prOpened": 0, "merged": 0, "reverted": 0, "closed": 0, "discarded": 0, "revertOpen": 0}
    key = {"suggested": "suggested", "approved": "suggested", "failed": "suggested", "pr_opened": "prOpened", "merged": "merged", "reverted": "reverted", "closed": "closed", "discarded": "discarded"}
    for x, _ in fixes:
        counts[key[x.status]] += 1
        if x.status == "merged" and x.revert_state == "open":
            counts["revertOpen"] += 1
    return counts


def _not_reviewed(source: Source) -> dict:
    """What this scan did not cover, honestly: files skipped or failed (named when the scan recorded their names) and every
    stage that did not finish cleanly."""
    items, stages = [], []
    review = source.stages.get("review") or {}
    if review.get("status") in ("done", "partial", "failed", "skipped"):
        def add(kind: str, label: str, count: int | None, names: list | None) -> None:
            if count:
                items.append({"kind": kind, "label": label, "count": count, "files": list(names or [])})

        add("too_large", "Skipped: too large for one review", review.get("skipped"), review.get("skippedFiles"))
        add("failed", "Failed: the engine could not review them (even after one retry)", review.get("failed"), review.get("failedFiles"))
        add("filtered", "Left out by the engine's own rules (tests and similar)", review.get("filtered"), review.get("filteredFiles"))
        files, reviewed = review.get("files") or 0, review.get("reviewed") or 0
        stopped = files - reviewed - (review.get("failed") or 0) - (review.get("filtered") or 0)
        add("not_reached", "Not reached: the scan stopped early", stopped if review.get("status") != "failed" else 0, None)
        add("not_picked", "Not picked: over the per-scan file limit", (review.get("eligible") or 0) - files if review.get("eligible") else 0, None)
    for name, label in (("review", "Code review"), ("security", "Security engine")):
        st = source.stages.get(name)
        # "carried": an Update to latest that didn't run the security engine; its findings came from an earlier scan.
        if (name in source.engines or (st or {}).get("status") == "carried") and (not st or st.get("status") != "done"):
            stages.append({"engine": name, "label": label, "status": (st or {}).get("status", "not run"), "message": (st or {}).get("message") or ("This stage did not run." if not st else None)})
    return {"items": items, "stages": stages, "complete": not items and not stages}


def _timings(source: Source) -> dict:
    sec = lambda a, b: round((b - a).total_seconds()) if a and b else None  # noqa: E731
    return {
        "totalSec": sec(source.started_at, source.finished_at), "waitedSec": sec(source.queued_at, source.started_at),
        "stages": {n: (source.stages.get(n) or {}).get("seconds") for n in ENGINES if (source.stages.get(n) or {}).get("seconds") is not None},
    }


def build(source: Source, fixes: list[tuple[FixSuggestion, Finding]], resolved: dict, now: datetime | None = None) -> dict:
    """The report, as a plain dict (what is stored and what the PDF is drawn from). Pure: the same stored data gives the same report."""
    now = now or datetime.now(UTC)
    findings = source.findings
    open_f = source.open()
    counts = severity_counts(open_f)
    order = {s: i for i, s in enumerate(SEVERITIES)}
    listed = sorted(open_f, key=lambda f: (order[f["severity"]], f["file"], f["line"]))[:LISTED_FINDINGS]
    score, why = health_of(source, counts)
    others = {s: sum(1 for f in findings if f["status"] == s) for s in ("dismissed", "fixed", "resolved")}
    outcomes = {n: {"status": (source.stages.get(n) or {}).get("status", "not run"), "message": (source.stages.get(n) or {}).get("message")} for n in source.engines}
    report = {
        "version": VERSION, "generatedAt": _iso(now),
        "header": {
            "repo": f"{source.repo.owner}/{source.repo.name}", "url": source.repo.url, "branch": source.branch, "commit": source.commit[:7], "scannedAt": _iso(source.finished_at),
            "status": source.status, "trigger": source.trigger, "engines": {"requested": source.engines, "ran": source.ran, "outcomes": outcomes},
            "analysis": " + ".join({"review": "Code Review", "security": "Security"}[e] for e in source.ran) or ("Rules only" if (source.stages.get("rules") or {}).get("status") == "done" else "Nothing analysed"),
            "mode": (source.mode or {}).get("label"),
        },
        "health": score, "healthNote": why,
        "counts": {
            "open": len(open_f) if source.ran else None, "severity": counts if source.ran else None,
            "engine": {e: sum(1 for f in open_f if f["engine"] == e) for e in ENGINES} if source.ran else None,
            "tier": {t: sum(1 for f in open_f if f["tier"] == t) for t in TIERS} if source.ran else None,
        },
        "other": {**others, "resolved": resolved["count"], "reopened": sum(1 for f in findings if f["reopened"] and f["status"] == "open")},
        "topFiles": _top_files(open_f), "resolved": resolved, "fixes": {**_fix_activity(fixes), "items": [
            {"title": finding.title, "file": x.file_path, "status": x.status, "prNumber": x.pr_number, "prUrl": x.pr_url, "revertPrNumber": x.revert_pr_number, "at": _iso(x.reverted_at or x.closed_at or x.decided_at or x.created_at)}
            for x, finding in fixes][:50]},
        "timings": _timings(source), "notReviewed": _not_reviewed(source),
        # Ignored findings, each with the reason the developer gave (Ignore with reason).
        "ignored": [
            {"title": f["title"], "severity": f["severity"], "file": f["file"], "line": f["line"], "reason": f["dismissedReason"], "note": f.get("dismissedNote")}
            for f in sorted((f for f in findings if f["status"] == "dismissed"), key=lambda f: (order[f["severity"]], f["file"], f["line"]))
        ][:LISTED_FINDINGS],
        "findings": [{**{k: f[k] for k in ("id", "title", "severity", "engine", "tier", "file", "line", "category", "fix")}, "corroboratedBy": list(f.get("corroboratedBy") or [])} for f in listed],
        "findingsShown": len(listed),
        "rules": {k: rules_stage.get(k) for k in ("files", "findings", "rules", "corroborated")} if (rules_stage := source.stages.get("rules") or {}).get("status") == "done" else None,
    }
    if source.baseline is not None and source.ran:
        new = [f for f in open_f if f["fingerprint"] not in source.baseline]
        report["baseline"] = {**(source.baseline_info or {}), "newSinceBaseline": len(new), "severity": severity_counts(new)}
    return report


# ── Storage and the API ──────────────────────────────────────────────────────


def _out(row: Report, scan: ScanJob, repo: Repository) -> dict:
    return {"id": str(row.id), "scanId": str(scan.id), "repoId": str(repo.id), "createdAt": _iso(row.created_at), **row.summary}


def _brief(row: Report, scan: ScanJob) -> dict:
    s = row.summary
    return {
        "id": str(row.id), "scanId": str(scan.id), "generatedAt": s["generatedAt"], "scannedAt": s["header"]["scannedAt"], "commit": s["header"]["commit"], "status": s["header"]["status"],
        "health": (s["health"] or {}).get("score"), "open": s["counts"]["open"], "mode": s["header"].get("mode"),
    }


async def _own_repo(db: AsyncSession, user: User, repo_id: uuid.UUID) -> Repository:
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    return repo


async def _own_report(db: AsyncSession, user: User, report_id: uuid.UUID) -> tuple[Report, ScanJob, Repository]:
    row = (
        await db.execute(
            select(Report, ScanJob, Repository).join(ScanJob, ScanJob.id == Report.scan_job_id).join(Repository, Repository.id == ScanJob.repository_id)
            .where(Report.id == report_id, Repository.user_id == user.id)
        )
    ).first()
    if not row:
        raise HTTPException(404, "Report not found.")
    return row[0], row[1], row[2]


@router.get("/repos/{repo_id}/reports")
async def list_reports(repo_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    repo = await _own_repo(db, user, repo_id)
    rows = (
        await db.execute(
            select(Report, ScanJob).join(ScanJob, ScanJob.id == Report.scan_job_id)
            .where(ScanJob.repository_id == repo.id, Report.kind == "final").order_by(Report.created_at.desc())
        )
    ).all()
    return {"reports": [_brief(r, j) for r, j in rows]}


class GenerateIn(Strict):
    scanId: uuid.UUID | None = None


@router.post("/repos/{repo_id}/reports", dependencies=[Depends(same_origin)])
async def generate(repo_id: uuid.UUID, body: GenerateIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Build the report for a finished scan (default: the one the repository's views show) from stored data, and keep it (one per
    scan: building it again replaces it with the current state)."""
    repo = await _own_repo(db, user, repo_id)
    if body.scanId:
        job = await db.scalar(select(ScanJob).where(ScanJob.id == body.scanId, ScanJob.repository_id == repo.id))
        if not job:
            raise HTTPException(404, "Scan not found.")
        if job.status not in ("done", "failed", "cancelled"):
            raise HTTPException(409, "That scan hasn't finished yet.")
        source = await job_source(db, repo, job)
    else:
        source = await latest_source(db, repo)
        if source is None:
            raise HTTPException(409, "This repository hasn't been scanned yet, so there is nothing to report.")
    fixes = await _repo_fixes(db, repo)
    resolved = await resolved_summary(db, repo.id, source.job.id)
    report = build(source, fixes, resolved)
    stmt = insert(Report).values(scan_job_id=source.job.id, kind="final", summary=report)
    row = (await db.execute(stmt.on_conflict_do_update(index_elements=["scan_job_id", "kind"], set_={"summary": report, "created_at": datetime.now(UTC)}).returning(Report))).scalar_one()
    await db.commit()
    return _out(row, source.job, repo)


@router.get("/reports/{report_id}")
async def get_report(report_id: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    row, job, repo = await _own_report(db, user, _uuid(report_id))
    return _out(row, job, repo)


def _uuid(value: str) -> uuid.UUID:
    try:
        return uuid.UUID(value)
    except ValueError:
        raise HTTPException(404, "Report not found.") from None



@router.get("/reports/{report_id}/pdf")
async def report_pdf(report_id: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> Response:
    """The report as a PDF, drawn from the stored report (secrets masked, no proof-of-concept text)."""
    data = await get_report(report_id, user, db)
    body = pdf.render(data)
    name = re.sub(r"[^A-Za-z0-9._-]+", "-", f"codevision-report-{data['header']['repo']}-{data['header']['commit'] or 'scan'}") + ".pdf"
    return Response(body, media_type="application/pdf", headers={"Content-Disposition": f'attachment; filename="{name}"', "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"})
