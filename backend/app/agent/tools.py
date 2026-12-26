"""The assistant's tools: an allow-list, each with a strict argument schema, scoped to the session's repository and its
scanned copy, and each implemented by calling what the app already has (never a second copy of it).

Read-only (always automatic): list_findings, get_finding, read_file, search_repo, get_report_summary, list_fixes.
Gated by the approval mode: recheck_finding and propose_fix (tokens only), open_pull_request (app.fixes.approve: a
codevision/fix-* branch and its pull request) and undo_fix (app.revert.undo, never automatic).

Everything a tool returns is masked and size-capped before the model, the log or the browser sees it, and it is data: a
tool result can't add a tool, widen an argument or change an approval rule."""

import asyncio
import re
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Literal

from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import assist, clone, fixes, recheck, revert
from app.agent import policy
from app.findings import repo_findings
from app.github import GitHubError
from app.models import AgentSession, Finding, FixSuggestion, Report, Repository, ScanJob, User

LINE_CAP = 200  # lines read_file returns at most
SEARCH_FILES = 2000  # files search_repo looks through at most
SEARCH_BYTES = 8_000_000
RESULT_CHARS = 6000  # of a tool result, as the model and the log see it
SEVERITIES = ("critical", "high", "medium", "low", "info")

Id = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)]
RelPath = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=400)]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ListFindings(Strict):
    min_severity: Literal["critical", "high", "medium", "low", "info"] | None = None
    engine: Literal["review", "security"] | None = None
    status: Literal["open", "resolved", "dismissed", "all"] = "open"
    path: RelPath | None = None
    limit: Annotated[int, Field(ge=1, le=50)] = 25


class FindingArg(Strict):
    id: Id


class ReadFile(Strict):
    path: RelPath
    start: Annotated[int, Field(ge=1, le=1_000_000)] = 1
    end: Annotated[int, Field(ge=1, le=1_000_000)] | None = None


class SearchRepo(Strict):
    pattern: Annotated[str, StringConstraints(min_length=2, max_length=120)]
    max: Annotated[int, Field(ge=1, le=50)] = 20


class NoArgs(Strict):
    pass


class FindingIdArg(Strict):
    finding_id: Id


class FixIdArg(Strict):
    fix_id: Id


class FixFindings(Strict):
    min_severity: Literal["critical", "high", "medium", "low", "info"] | None = None
    path: RelPath | None = None
    finding_ids: Annotated[list[Id], Field(max_length=50)] | None = None
    query: Annotated[str, StringConstraints(strip_whitespace=True, min_length=2, max_length=120)] | None = None


SCHEMAS: dict[str, type[Strict]] = {
    "list_findings": ListFindings, "get_finding": FindingArg, "read_file": ReadFile, "search_repo": SearchRepo,
    "get_report_summary": NoArgs, "list_fixes": NoArgs, "recheck_finding": FindingArg, "propose_fix": FindingIdArg,
    "open_pull_request": FixIdArg, "undo_fix": FixIdArg, "fix_findings": FixFindings,
}
assert set(SCHEMAS) == set(policy.TOOLS)

# For the system prompt: name, arguments, what it does.
DESCRIPTIONS = {
    "list_findings": ('{"min_severity"?: "critical|high|medium|low|info", "engine"?: "review|security", "status"?: "open|resolved|dismissed|all", "path"?: str, "limit"?: 1-50}', "the latest scan's findings, most severe first"),
    "get_finding": ('{"id": str}', "one finding with its explanation and current fix"),
    "read_file": ('{"path": str, "start"?: int, "end"?: int}', f"lines of a file of the scanned copy (at most {LINE_CAP}), secrets masked"),
    "search_repo": ('{"pattern": str, "max"?: 1-50}', "lines containing this text (not a regex), case-insensitive"),
    "get_report_summary": ("{}", "counts by severity, engine and evidence tier, and how each engine's stage ended"),
    "list_fixes": ("{}", "this repository's fixes and their pull requests"),
    "recheck_finding": ('{"id": str}', "re-check one finding against the default branch's latest code"),
    "propose_fix": ('{"finding_id": str}', "a validated one-file fix for a finding, shown as a diff (nothing touches GitHub)"),
    "open_pull_request": ('{"fix_id": str}', "open a pull request for a proposed fix, on its own codevision/fix-* branch"),
    "undo_fix": ('{"fix_id": str}', "undo a fix: discard it, close its pull request, or open a revert pull request"),
    "fix_findings": (
        '{"min_severity"?: "critical|high|medium|low|info", "path"?: str (a file or folder), "finding_ids"?: [str], "query"?: str (words the findings must mention)}',
        "plan and build ONE checked multi-file change set fixing the findings in scope; the developer reviews it and approves it once before anything reaches GitHub",
    ),
}


class ToolError(Exception):
    """A tool call that can't run as asked (bad arguments, outside this repository): said to the model, nothing happens."""


@dataclass
class Ctx:
    db: AsyncSession
    request: Request
    user: User
    session: AgentSession
    repo: Repository
    emit: Callable[[dict], None] | None = None  # progress events of a long tool (the one-shot fix), streamed to the browser
    request_text: str | None = None  # the developer's message this turn answers (the one-shot fix's planner sees it)
    approval_id: uuid.UUID | None = None  # set only by the developer's click on a pull-request card (app.agent.router.approve)


def validate(tool: str, args: object) -> dict:
    """The arguments, checked against the tool's schema. Raises ToolError (an unknown tool or bad arguments)."""
    if tool not in SCHEMAS:
        raise ToolError(f"{tool!r} is not one of the assistant's tools")
    if not isinstance(args, dict):
        raise ToolError("arguments must be a JSON object")
    try:
        return SCHEMAS[tool].model_validate(args).model_dump(exclude_none=True)
    except ValidationError as e:
        first = e.errors()[0]
        raise ToolError(f"invalid arguments for {tool}: {'.'.join(str(x) for x in first['loc']) or 'arguments'} {first['msg']}") from None


def _uuid(value: str, what: str) -> uuid.UUID:
    try:
        return uuid.UUID(value)
    except ValueError:
        raise ToolError(f"{value!r} is not a {what} id") from None


def clean(value):
    """Masked and scrubbed, all the way down (strings in dicts and lists): what the model, the log and the browser see."""
    if isinstance(value, str):
        return assist.scrub(value)
    if isinstance(value, dict):
        return {k: clean(v) for k, v in value.items()}
    if isinstance(value, list):
        return [clean(v) for v in value]
    return value


def cap(text: str, limit: int = RESULT_CHARS) -> str:
    return text if len(text) <= limit else text[: limit - 30].rstrip() + "\n… (shortened)"


async def _scan(ctx: Ctx) -> dict:
    return await repo_findings(ctx.repo.id, ctx.user, ctx.db)


def _brief(f: dict) -> dict:
    return {"id": f["id"], "title": f["title"], "severity": f["severity"], "engine": f["engine"], "evidence": f["evidence"], "file": f["filePath"], "line": f["line"], "status": f["status"], **({"fix": f["fix"]["status"]} if f.get("fix") else {})}


async def _finding_in_repo(ctx: Ctx, finding_id: str) -> tuple[Finding, ScanJob]:
    fid = _uuid(finding_id, "finding")
    row = (await ctx.db.execute(select(Finding, ScanJob).join(ScanJob, ScanJob.id == Finding.scan_job_id).where(Finding.id == fid, ScanJob.repository_id == ctx.repo.id, ScanJob.user_id == ctx.user.id))).first()
    if not row:
        raise ToolError("no such finding in this repository")
    return row[0], row[1]


async def fix_in_repo(ctx: Ctx, fix_id: str) -> tuple[FixSuggestion, Finding]:
    xid = _uuid(fix_id, "fix")
    row = (
        await ctx.db.execute(
            select(FixSuggestion, Finding).join(Finding, Finding.id == FixSuggestion.finding_id).join(ScanJob, ScanJob.id == Finding.scan_job_id)
            .where(FixSuggestion.id == xid, ScanJob.repository_id == ctx.repo.id, ScanJob.user_id == ctx.user.id)
        )
    ).first()
    if not row:
        raise ToolError("no such fix in this repository")
    return row[0], row[1]


def _root(ctx: Ctx) -> Path:
    if not ctx.repo.clone_path or not Path(ctx.repo.clone_path).is_dir():
        raise ToolError("this repository's files aren't loaded: it needs a scan first")
    return Path(ctx.repo.clone_path)


# ── Read-only ─────────────────────────────────────────────────────────────────


async def list_findings(ctx: Ctx, a: dict) -> dict:
    data = await _scan(ctx)
    rows = data.get("findings") or []
    if a.get("status", "open") != "all":
        rows = [f for f in rows if f["status"] == a.get("status", "open")]
    if a.get("min_severity"):
        rows = [f for f in rows if SEVERITIES.index(f["severity"]) <= SEVERITIES.index(a["min_severity"])]
    if a.get("engine"):
        rows = [f for f in rows if f["engine"] == a["engine"]]
    if a.get("path"):
        rows = [f for f in rows if f["filePath"] == a["path"]]
    rows.sort(key=lambda f: (SEVERITIES.index(f["severity"]), f["filePath"], f["line"]))
    return {"total": len(rows), "findings": [_brief(f) for f in rows[: a.get("limit", 25)]]}


async def get_finding(ctx: Ctx, a: dict) -> dict:
    await _finding_in_repo(ctx, a["id"])
    f = next((x for x in (await _scan(ctx)).get("findings") or [] if x["id"] == a["id"]), None)
    if f is None:
        raise ToolError("that finding is not in the latest scan")
    e = f.get("explanation") or {}
    return {**_brief(f), "category": f["category"], "message": f["message"], "code": f.get("anchor", ""),
            "explanation": {k: e[k] for k in ("what", "why", "howToFix", "attackerView") if e.get(k)}, **({"cwe": f["cwe"]} if f.get("cwe") else {})}


async def read_file(ctx: Ctx, a: dict) -> dict:
    root = _root(ctx)
    try:
        text = await asyncio.to_thread(lambda: clone.read_file(root, a["path"])["content"])  # inside the clone, no symlinks, masked
    except PermissionError:
        raise ToolError("that path is outside this repository's scanned copy, or too large") from None
    except (FileNotFoundError, OSError):
        raise ToolError("no such file in the scanned copy") from None
    lines = text.split("\n")
    start = a.get("start", 1)
    end = min(a.get("end") or start + LINE_CAP - 1, start + LINE_CAP - 1, len(lines))
    if start > len(lines):
        raise ToolError(f"the file has {len(lines)} lines")
    return {"path": a["path"], "start": start, "end": end, "lines": len(lines), "text": "\n".join(f"{n}| {lines[n - 1]}" for n in range(start, end + 1))}


async def search_repo(ctx: Ctx, a: dict) -> dict:
    root = _root(ctx)
    needle = a["pattern"].lower()

    def run() -> tuple[list[str], bool]:
        hits, size, seen = [], 0, 0
        for f in clone.tree(root):
            seen += 1
            if seen > SEARCH_FILES or size > SEARCH_BYTES:
                return hits, True
            try:
                text = clone.read_file(root, f["path"])["content"]
            except (PermissionError, FileNotFoundError, OSError):
                continue
            size += len(text)
            for n, line in enumerate(text.split("\n"), 1):
                if needle in line.lower():
                    hits.append(f"{f['path']}:{n}: {line.strip()[:160]}")
                    if len(hits) >= a.get("max", 20):
                        return hits, True
        return hits, False

    hits, more = await asyncio.to_thread(run)
    return {"pattern": a["pattern"], "matches": hits, "more": more}


async def get_report_summary(ctx: Ctx, a: dict) -> dict:
    data = await _scan(ctx)
    rows = [f for f in data.get("findings") or [] if f["status"] == "open"]
    count = lambda key, values: {v: sum(1 for f in rows if f[key] == v) for v in values}  # noqa: E731
    report = await ctx.db.scalar(select(Report).join(ScanJob, ScanJob.id == Report.scan_job_id).where(ScanJob.repository_id == ctx.repo.id).order_by(Report.created_at.desc()).limit(1))
    stage = lambda s: {k: s.get(k) for k in ("status", "message", "reviewed", "findings") if s and s.get(k) is not None} if s else None  # noqa: E731
    return {
        "repository": f"{ctx.repo.owner}/{ctx.repo.name}", "scan": (data.get("meta") or {}).get("commit"), "open": len(rows),
        "bySeverity": count("severity", SEVERITIES), "byEngine": count("engine", ("review", "security")), "byEvidence": count("evidence", ("deterministic", "ai", "validated")),
        "review": stage(data.get("review")), "security": stage(data.get("security")), **({"storedReport": str(report.id)} if report else {}),
    }


async def list_fixes(ctx: Ctx, a: dict) -> dict:
    data = await revert.list_fixes(ctx.repo.id, ctx.user, ctx.db)
    return {"fixes": [{k: x.get(k) for k in ("id", "findingId", "findingTitle", "severity", "filePath", "status", "branch", "prUrl", "prNumber", "merged")} for x in data["fixes"]][:30]}


# ── Gated: the existing flows ─────────────────────────────────────────────────


async def recheck_finding(ctx: Ctx, a: dict) -> dict:
    finding, _ = await _finding_in_repo(ctx, a["id"])
    try:
        out = await recheck.recheck(finding.id, ctx.request, ctx.user, ctx.db)
    except GitHubError as e:
        return {"ok": False, "state": "unavailable", "message": e.detail.get("message", "GitHub couldn't be read.")}
    except HTTPException as e:
        return {"ok": False, "state": "refused", "message": str(e.detail)}
    return {"ok": out.get("state") != "unavailable", "state": out.get("state"), "message": out.get("message")}


async def propose_fix(ctx: Ctx, a: dict) -> dict:
    finding, _ = await _finding_in_repo(ctx, a["finding_id"])
    try:
        out = await fixes.suggest_fix(finding.id, fixes.RegenerateIn(), ctx.request, ctx.user, ctx.db)
    except HTTPException as e:
        return {"ok": False, "state": "refused", "message": str(e.detail)}
    if out["state"] != "ready":
        fix = out.get("fix") or {}
        return {"ok": False, "state": out["state"], "message": out.get("message") or fix.get("error") or "No fix passed CodeVision's checks."}
    fix = out["fix"]
    return {
        "ok": True, "state": "ready", "fixId": fix["id"], "file": fix["filePath"], "summary": fix["summary"], "confidence": fix["confidence"],
        "checks": [{"label": c.get("label"), "passed": c.get("passed")} for c in fix.get("checks", [])], "flags": fix.get("flags", []),
        "diff": cap(fix.get("diff") or "", 4000), "cached": out.get("cached", False),
    }


async def open_pull_request(ctx: Ctx, a: dict) -> dict:
    fix, _ = await fix_in_repo(ctx, a["fix_id"])
    try:
        out = await fixes.approve(fix.id, fixes.ApproveIn(confirm=True, approvalId=ctx.approval_id), ctx.request, ctx.user, ctx.db)
    except GitHubError as e:
        kind = e.detail.get("kind")
        return {"ok": False, "result": "rate_limited" if kind in ("github-rate", "rate-limit") or e.http_status == 429 else "failed", "message": e.detail.get("message", "GitHub refused the request.")}
    except HTTPException as e:
        return {"ok": False, "result": "needs_approval" if e.status_code == 403 else "refused", "message": str(e.detail)}
    if out["result"] == "pr_opened":
        return {"ok": True, "result": "pr_opened", "prUrl": out["prUrl"], "prNumber": out["prNumber"], "branch": out["branch"], "alreadyOpened": out.get("alreadyOpened", False), "fixId": str(fix.id)}
    return {"ok": False, "result": out["result"], "message": out.get("message") or out.get("reason") or "No pull request was opened."}


async def undo_fix(ctx: Ctx, a: dict) -> dict:
    fix, _ = await fix_in_repo(ctx, a["fix_id"])
    try:
        out = await revert.undo(ctx.db, ctx.request, ctx.user, fix.id)
    except GitHubError as e:
        return {"ok": False, "result": "failed", "message": e.detail.get("message", "GitHub refused the request.")}
    except HTTPException as e:
        return {"ok": False, "result": "refused", "message": str(e.detail)}
    ok = out["result"] in ("discarded", "closed", "revert_opened", "revert_open", "already_closed", "already_discarded", "already_reverted", "nothing_to_undo")
    row = out.get("fix") or {}
    return {"ok": ok, "result": out["result"], "message": out.get("message"), **({"revertPrUrl": row["revertPrUrl"]} if row.get("revertPrUrl") else {})}


async def fix_findings(ctx: Ctx, a: dict) -> dict:
    from app.agent import changeset  # (it imports the fix flow, which imports this module's neighbours)

    return await changeset.build(ctx, a, ctx.emit)


HANDLERS = {
    "list_findings": list_findings, "get_finding": get_finding, "read_file": read_file, "search_repo": search_repo,
    "get_report_summary": get_report_summary, "list_fixes": list_fixes, "recheck_finding": recheck_finding,
    "propose_fix": propose_fix, "open_pull_request": open_pull_request, "undo_fix": undo_fix, "fix_findings": fix_findings,
}
assert set(HANDLERS) == set(policy.TOOLS)


async def run(ctx: Ctx, tool: str, args: dict) -> dict:
    """Run an allowed tool with validated arguments. Returns the (masked) result; ToolError for a refusal."""
    return clean(await HANDLERS[tool](ctx, args))


# ── What the approval card says ───────────────────────────────────────────────


async def describe(ctx: Ctx, tool: str, args: dict) -> dict:
    """The exact text of what will happen, and for a pull request its diff, branch and base. Raises ToolError when the
    finding or fix isn't in this repository."""
    if tool == "recheck_finding":
        f, _ = await _finding_in_repo(ctx, args["id"])
        return {"text": f"Re-check \"{f.title}\" ({f.file_path}:{f.start_line}): read the file at the default branch's latest commit and review it again. Uses model tokens; nothing is written to GitHub."}
    if tool == "propose_fix":
        f, _ = await _finding_in_repo(ctx, args["finding_id"])
        return {"text": f"Ask CodeVision's analysis engine for a fix for \"{f.title}\" ({f.file_path}:{f.start_line}). The change is checked and shown as a diff; uses model tokens; nothing is written to GitHub."}
    if tool == "open_pull_request":
        fix, f = await fix_in_repo(ctx, args["fix_id"])
        branch = fix.branch or f"{policy.FIX_BRANCH_PREFIX}{str(fix.id)[:8]}"
        return {
            "text": f"Open a pull request for the fix to \"{f.title}\" in {fix.file_path}: create the branch {branch} from {ctx.repo.default_branch}, commit this one file to it as you, and open a pull request into {ctx.repo.default_branch}. Your default branch is not touched; the change lands only if someone merges the pull request.",
            "branch": branch, "base": ctx.repo.default_branch, "diff": cap(fix.diff or "", 6000), "confidence": fix.confidence,
        }
    if tool == "fix_findings":
        from app.agent import changeset

        found = await changeset.candidates(ctx.db, ctx.repo, args)
        files = len({f.file_path for f in found})
        return {"text": f"Plan and build one change set for {changeset.scope_text(args)}: {len(found)} open finding{'s' * (len(found) != 1)} in {files} file{'s' * (files != 1)} "
                        f"(at most {changeset.MAX_FILES} files). Every edit is checked; you then review it and approve it once before anything reaches GitHub. Uses model tokens."}
    if tool == "undo_fix":
        fix, f = await fix_in_repo(ctx, args["fix_id"])
        return {"text": f"Undo the fix to \"{f.title}\": {revert.plan_of(fix, ctx.repo)['plan']}"}
    return {"text": f"{tool} {args}"}


async def fix_facts(ctx: Ctx, fix_id: str) -> policy.FixFacts | None:
    try:
        fix, _ = await fix_in_repo(ctx, fix_id)
    except ToolError:
        return None
    v = fix.validation or {}
    passed = bool(v.get("checks")) and all(c.get("passed") for c in v["checks"]) and not v.get("flags") and bool(fix.diff)
    return policy.FixFacts(status=fix.status, confidence=fix.confidence, checks_passed=passed)


def finding_scope_ok(finding_id: str | None) -> bool:
    return finding_id is None or bool(re.fullmatch(r"[0-9a-fA-F-]{36}", finding_id))
