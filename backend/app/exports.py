"""Export a scan's findings as SARIF 2.1.0, CSV or JSON, from stored data only.

Every row carries the engine, evidence tier, severity, file and lines, and its status (open, dismissed with the reason,
marked fixed, or resolved by a re-check). A Validated finding carries its proof of concept, masked and length-limited;
every text goes through `assist.scrub` (keys, tokens, configured model and host names, secrets). CSV cells that a
spreadsheet could read as a formula are prefixed with an apostrophe.

SARIF fields used: `$schema`, `version`, `runs[]` (one per engine that produced results) with `tool.driver` (`name`, `rules[]`
with `id`, `name`, `shortDescription`, `defaultConfiguration.level`, `properties`), `invocations[]`, `versionControlProvenance[]`
and `results[]` (`ruleId`, `ruleIndex`, `level`, `message`, `locations[].physicalLocation` with `artifactLocation` and `region`,
`partialFingerprints`, `suppressions` for findings that are not open, and `properties`)."""

import csv
import io
import re
import uuid
from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import assist, rules
from app.auth import current_user
from app.db import get_db
from app.models import Repository, ScanJob, User
from app.repos import _iso
from app.report import severity_counts
from app.scandata import ENGINES, SEVERITIES, TIERS, Source, job_source, latest_source

router = APIRouter()
SARIF_SCHEMA = "https://json.schemastore.org/sarif-2.1.0.json"
TOOL = {"review": "CodeVision.ai Code Review", "security": "CodeVision.ai Security", "rules": "CodeVision.ai Rules"}
LEVEL = {"critical": "error", "high": "error", "medium": "warning", "low": "note", "info": "note"}
SECURITY_SEVERITY = {"critical": "9.5", "high": "8.0", "medium": "5.0", "low": "2.0", "info": "0.5"}  # GitHub code scanning's 0-10 scale
TIER_NAME = {"deterministic": "Deterministic", "ai_suggestion": "AI suggestion", "validated": "Validated"}
CSV_COLUMNS = [
    "id", "engine", "evidence_tier", "severity", "category", "rule_id", "cwe", "title", "message", "file", "start_line", "end_line",
    "status", "dismissed_reason", "dismissed_note", "resolved_at", "reopened", "fix_status", "fingerprint", "proof_of_concept", "corroborated_by",
]


def _t(value) -> str:
    return assist.scrub("" if value is None else str(value))


def status_of(f: dict) -> str:
    return f["status"]  # open | dismissed | fixed | resolved


def _poc_text(poc: dict | None) -> str:
    if not poc:
        return ""
    return _t("\n".join(f"{k}: {poc[k]}" for k in ("steps", "code", "output") if poc.get(k)))


def _poc_clean(poc: dict | None) -> dict | None:
    return {k: _t(v) for k, v in poc.items()} if poc else None


def _rows(source: Source, which: str) -> list[dict]:
    rows = [f for f in source.findings if which == "all" or f["status"] == "open"]
    order = {s: i for i, s in enumerate(SEVERITIES)}
    return sorted(rows, key=lambda f: (order[f["severity"]], f["file"], f["line"], f["title"]))


# ── SARIF 2.1.0 ──────────────────────────────────────────────────────────────


def _from_pack(f: dict) -> bool:
    return f["tier"] == "deterministic" and f.get("ruleId") in rules.BY_ID


def _rule_id(f: dict) -> str:
    return _t(f["ruleId"]) if f.get("ruleId") else f"codevision/{f['engine']}/{f['category'] or 'finding'}"


def _result(f: dict, rule_index: int, baseline: set[str] | None = None) -> dict:
    result_baseline = None
    region = {"startLine": max(1, f["line"]), "endLine": max(f["line"], f["endLine"], 1)}
    if f["startCol"] >= 1 and f["endCol"] > f["startCol"]:
        region |= {"startColumn": f["startCol"], "endColumn": f["endCol"]}
    props = {
        "engine": f["engine"], "evidenceTier": TIER_NAME[f["tier"]], "severity": f["severity"], "status": status_of(f), "category": f["category"], "securitySeverity": SECURITY_SEVERITY[f["severity"]],
    }
    for key, value in (("cwe", f["cwe"]), ("dismissedReason", f["dismissedReason"]), ("dismissedNote", f.get("dismissedNote")), ("resolvedAt", f["resolvedAt"]), ("fixStatus", f["fix"])):
        if value:
            props[key] = _t(value)
    if f["reopened"]:
        props["reopened"] = True
    if f.get("corroboratedBy"):
        props["corroboratedBy"] = list(f["corroboratedBy"])  # rule ids that matched the same finding (it keeps its own tier)
    if baseline is not None and f["status"] == "open":
        result_baseline = "unchanged" if f["fingerprint"] in baseline else "new"
    if f["tier"] == "validated" and f["poc"]:
        props["proofOfConcept"] = _poc_clean(f["poc"])
    result = {
        "ruleId": _rule_id(f), "ruleIndex": rule_index, "level": LEVEL[f["severity"]], "message": {"text": _t(f["title"]) + (f"\n{_t(f['message'])}" if f["message"] and f["message"] != f["title"] else "")},
        "locations": [{"physicalLocation": {"artifactLocation": {"uri": f["file"], "uriBaseId": "%SRCROOT%"}, "region": region}}],
        "properties": props,
    }
    if result_baseline:
        result["baselineState"] = result_baseline
    if f["fingerprint"]:
        result["partialFingerprints"] = {"codevision/v1": f["fingerprint"]}
    if f["status"] != "open":
        note = f": {_t(f['dismissedNote'])}" if f.get("dismissedNote") else ""
        why = {"dismissed": f"Dismissed ({(f['dismissedReason'] or 'no reason').replace('_', ' ')}){note}", "fixed": f"Marked fixed{note}", "resolved": "Resolved: a re-check no longer found it"}[f["status"]]
        result["suppressions"] = [{"kind": "external", "status": "accepted", "justification": why}]
    return result


def sarif(source: Source, which: str = "all") -> dict:
    rows = _rows(source, which)
    runs = []
    # An engine that didn't produce results has no run (absence is not "clean"). The rule pack's findings are a run of their own,
    # whichever engine they are tagged with, so a Security-tagged rule finding in a review-only scan is exported like it is counted.
    groups = [(e, [f for f in rows if f["engine"] == e and not _from_pack(f)]) for e in ENGINES if e in source.ran]
    if source.ran and (pack := [f for f in rows if _from_pack(f)]):
        groups.append(("rules", pack))
    for engine, mine in groups:
        rules: list[dict] = []
        index: dict[str, int] = {}
        results = []
        for f in mine:
            rid = _rule_id(f)
            if rid not in index:
                index[rid] = len(rules)
                rules.append({
                    "id": rid, "name": _t(f["category"] or "finding"), "shortDescription": {"text": _t(f["title"])[:200] if f.get("ruleId") else _t(f["category"] or "finding").replace("-", " ").capitalize()},
                    "defaultConfiguration": {"level": LEVEL[f["severity"]]}, "properties": {"tags": [f["engine"], f["category"] or "finding"], "security-severity": SECURITY_SEVERITY[f["severity"]]},
                })
            results.append(_result(f, index[rid], source.baseline))
        stage = source.stages.get(engine) or {}
        complete = stage.get("status") == "done"
        run = {
            "tool": {"driver": {"name": TOOL[engine], "rules": rules}},
            "invocations": [{"executionSuccessful": complete, **({} if complete else {"toolExecutionNotifications": [{"level": "warning", "message": {"text": _t(stage.get("message") or "The engine stopped early: the results are partial.")}}]})}],
            "versionControlProvenance": [{"repositoryUri": source.repo.url, "revisionId": source.commit, "branch": source.branch}],
            "results": results,
        }
        runs.append(run)
    return {
        "$schema": SARIF_SCHEMA, "version": "2.1.0", "runs": runs,
        "properties": {"codevision": {"scanId": source.scan_id, "repository": f"{source.repo.owner}/{source.repo.name}", "commit": source.commit, "status": source.status, "enginesRan": source.ran, "note": None if source.ran else "No engine produced results in this scan: an empty export is not a clean result."}},
    }


# ── CSV and JSON ─────────────────────────────────────────────────────────────


def _cell(value) -> str | int:
    if isinstance(value, int | float) and not isinstance(value, bool):
        return value
    text = "" if value is None else str(value)
    return "'" + text if re.match(r"^[=+\-@\t\r]", text) else text


def to_csv(source: Source, which: str = "all") -> str:
    out = io.StringIO()
    w = csv.writer(out, lineterminator="\r\n")
    w.writerow(CSV_COLUMNS)
    for f in _rows(source, which):
        w.writerow([_cell(v) for v in (
            f["id"], f["engine"], TIER_NAME[f["tier"]], f["severity"], _t(f["category"]), _t(f["ruleId"]), _t(f["cwe"]), _t(f["title"]), _t(f["message"]), f["file"], f["line"], f["endLine"],
            status_of(f), f["dismissedReason"] or "", _t(f.get("dismissedNote")) or "", f["resolvedAt"] or "", "yes" if f["reopened"] else "", f["fix"] or "", f["fingerprint"] or "", _poc_text(f["poc"] if f["tier"] == "validated" else None),
            "; ".join(f.get("corroboratedBy") or []),
        )])
    return out.getvalue()


def to_json(source: Source, which: str = "all") -> dict:
    rows = _rows(source, which)
    open_rows = [f for f in source.findings if f["status"] == "open"]
    return {
        "exportedAt": _iso(datetime.now(UTC)),
        "scan": {
            "id": source.scan_id, "repository": f"{source.repo.owner}/{source.repo.name}", "branch": source.branch, "commit": source.commit, "status": source.status, "trigger": source.trigger,
            "startedAt": _iso(source.started_at), "finishedAt": _iso(source.finished_at), "mode": (source.mode or {}).get("label"),
            "engines": {"requested": source.engines, "ran": source.ran, "outcomes": {n: (source.stages.get(n) or {}).get("status", "not run") for n in source.engines}},
        },
        "counts": {
            "open": len(open_rows) if source.ran else None, "severity": severity_counts(open_rows) if source.ran else None,
            "engine": {e: sum(1 for f in open_rows if f["engine"] == e) for e in ENGINES} if source.ran else None, "tier": {t: sum(1 for f in open_rows if f["tier"] == t) for t in TIERS} if source.ran else None,
            "exported": len(rows),
        },
        "findings": [
            {
                "id": f["id"], "engine": f["engine"], "evidenceTier": TIER_NAME[f["tier"]], "severity": f["severity"], "category": _t(f["category"]), "ruleId": f["ruleId"], "corroboratedBy": list(f.get("corroboratedBy") or []), "cwe": f["cwe"],
                "title": _t(f["title"]), "message": _t(f["message"]), "file": f["file"], "startLine": f["line"], "endLine": f["endLine"], "status": status_of(f), "dismissedReason": f["dismissedReason"], "dismissedNote": f.get("dismissedNote"),
                "resolvedAt": f["resolvedAt"], "reopened": f["reopened"], "fixStatus": f["fix"], "fingerprint": f["fingerprint"], **({"sinceBaseline": f["fingerprint"] not in source.baseline} if source.baseline is not None and f["status"] == "open" else {}), **({"proofOfConcept": _poc_clean(f["poc"])} if f["tier"] == "validated" and f["poc"] else {}),
            }
            for f in rows
        ],
    }


# ── Endpoints ────────────────────────────────────────────────────────────────

Format = Literal["sarif", "csv", "json"]
MEDIA = {"sarif": "application/sarif+json", "csv": "text/csv; charset=utf-8", "json": "application/json"}
EXT = {"sarif": "sarif", "csv": "csv", "json": "json"}


def render(source: Source, fmt: str, which: str) -> Response:
    import json  # noqa: PLC0415

    if fmt == "csv":
        body = to_csv(source, which)
    else:
        body = json.dumps(sarif(source, which) if fmt == "sarif" else to_json(source, which), indent=2, ensure_ascii=False)
    name = re.sub(r"[^A-Za-z0-9._-]+", "-", f"codevision-{source.repo.owner}-{source.repo.name}-{source.commit[:7] or 'scan'}-findings") + f".{EXT[fmt]}"
    return Response(body.encode("utf-8"), media_type=MEDIA[fmt], headers={"Content-Disposition": f'attachment; filename="{name}"', "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"})


@router.get("/scans/{scan_id}/export")
async def export_scan(scan_id: uuid.UUID, format: Format = "sarif", status: Literal["all", "open"] = Query(default="all"), user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> Response:
    """One scan's findings (every status by default) as SARIF 2.1.0, CSV or JSON."""
    row = (await db.execute(select(ScanJob, Repository).join(Repository, Repository.id == ScanJob.repository_id).where(ScanJob.id == scan_id, Repository.user_id == user.id))).first()
    if not row:
        raise HTTPException(404, "Scan not found.")
    job, repo = row
    if job.status not in ("done", "failed", "cancelled"):
        raise HTTPException(409, "That scan hasn't finished yet.")
    return render(await job_source(db, repo, job), format, status)


@router.get("/repos/{repo_id}/export")
async def export_latest(repo_id: uuid.UUID, format: Format = "sarif", status: Literal["all", "open"] = Query(default="all"), user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> Response:
    """The findings the repository's views show (its newest scan with results)."""
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    source = await latest_source(db, repo)
    if source is None:
        raise HTTPException(409, "This repository hasn't been scanned yet, so there is nothing to export.")
    return render(source, format, status)
