"""Re-check a finding against the default branch as it is now.

After a fix is merged (or any time) the question is: is this finding still in the code? The answer must come from the code,
not from a status flag. So the file is read from GitHub at the default branch's head (read-only, through the API) into a
scratch workspace (never the clone, so the editor and the other findings keep the text they were scanned on), and:

* the Code Review engine is run on that one file, and its findings are compared to this one by fingerprint;
* a deterministic check looks for the flagged code itself in the new text.

Still reported, or the flagged code is still there: "Still present" (with the line it is on now). Neither: Resolved, with
the re-check time. If the engine can't answer (not configured, Docker down, rate limit, a file it skipped) the answer is
"unavailable" and nothing is changed. The security engine analyses whole repositories and is not re-run here: a security
finding is re-checked by the code review of its file and by the flagged code, and the result says so."""

import asyncio
import base64
import logging
import queue
import threading
import uuid
from datetime import UTC, datetime
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import clone, pipeline, providers, review, verify
from app.auth import current_user, same_origin
from app.config import settings
from app.db import get_db
from app.findings import finding_out
from app.fixes import _audit, _explanation_row, _full_name, _own_finding, limit
from app.github import GitHubError, get
from app.models import Finding, FixSuggestion, User
from app.repos import _iso, token_of

log = logging.getLogger("codevision.recheck")
router = APIRouter()

NOT_CONFIGURED = "The code review engine isn't set up on this server, so this finding can't be re-checked. Nothing was changed."
BUSY = "The review engine couldn't check this file right now ({why}). Nothing was changed: try again in a few minutes."


class _Quiet:
    """The few things pipeline._run_batch asks of a scan's `Run`, without a scan: nothing is logged or stored."""

    async def engine(self, root: Path, paths: list[str], out_dir: Path, name: str, budget: int, provider: providers.Provider) -> review.Batch:
        return await asyncio.to_thread(review.run_batch, root, paths, out_dir, name, budget, threading.Event(), queue.Queue(), provider)

    async def log(self, *_args, **_kwargs) -> None:
        return None

    async def sleep(self, seconds: float) -> None:
        await asyncio.sleep(seconds)


def _norm(text: str) -> str:
    return " ".join(text.split())


def locate(text: str, anchor: str) -> int | None:
    """The 1-based line the flagged code starts on in `text`, or None when it isn't there (whitespace-insensitive per line)."""
    wanted = [line.strip() for line in anchor.split("\n") if line.strip()]
    if not wanted:
        return None
    lines = [line.strip() for line in text.split("\n")]
    for i in range(len(lines)):
        if lines[i] != wanted[0]:
            continue
        j, k = i, 0
        while k < len(wanted) and j < len(lines):
            if not lines[j]:
                j += 1
                continue
            if lines[j] != wanted[k]:
                break
            j, k = j + 1, k + 1
        if k == len(wanted):
            return i + 1
    return None


def _safe_relative(path: str) -> str:
    if not path or "\0" in path or "\\" in path or path.startswith("/") or ":" in path or ".." in path.split("/"):
        raise HTTPException(400, "That path isn't allowed.")
    return path


async def _read_default_head(repo_owner: str, repo_name: str, path: str, token: str | None, login: str | None) -> tuple[str, str, str | None]:
    """(default branch, its head commit, the file's text there or None when the file is gone). Read-only. Raises GitHubError;
    HTTPException 422 for a file that is not ordinary text."""
    info = await get(f"/repos/{repo_owner}/{repo_name}", token, login)
    branch = info["default_branch"]  # type: ignore[index,call-overload]
    ref = await get(f"/repos/{repo_owner}/{repo_name}/git/ref/heads/{branch}", token, login)
    sha = ref["object"]["sha"]  # type: ignore[index,call-overload]
    try:
        data = await get(f"/repos/{repo_owner}/{repo_name}/contents/{path}", token, login, params={"ref": sha})
    except GitHubError as e:
        if e.http_status == 404:
            return branch, sha, None
        raise
    if not isinstance(data, dict) or data.get("type") != "file" or data.get("encoding") != "base64" or data.get("size", 0) > clone.MAX_FILE_BYTES:
        raise HTTPException(422, "GitHub doesn't return this file as ordinary text (it may be too large), so it can't be re-checked.")
    return branch, sha, base64.b64decode(data["content"]).decode("utf-8", errors="replace")


async def _review_file(root: Path, path: str, public: "bool | providers.Access", job_key: str) -> tuple[list[dict] | None, str | None]:
    """(the engine's findings for this one file, None) or (None, why it couldn't run)."""
    chain = providers.chain()
    if not chain.configured("review", public):
        access = providers.access_of(public)
        return None, NOT_CONFIGURED if access.mode == "cloud" else f"{providers.unavailable('review', access)}, so this finding can't be re-checked. Nothing was changed."
    out_dir = settings.clones_dir.parent / "engine-out" / f"recheck-{job_key}"
    quiet = _Quiet()
    try:
        await asyncio.to_thread(review.ensure_runtime, [p.host for p in chain.eligible("review", True)])
        await pipeline._preflight(quiet, chain, public)  # noqa: SLF001
        batch, problem = await pipeline._run_batch(quiet, chain, root, [path], out_dir, f"cv-review-rc-{job_key[:8]}", settings.review_token_budget, public)  # noqa: SLF001
        if problem:
            return None, BUSY.format(why=pipeline.SKIPPED_BECAUSE.get(problem, "the engine couldn't review it"))
        if review.failed_files(batch, [path]) or review.filtered_files(batch, [path]):
            return None, BUSY.format(why="the engine skipped or errored on this file")
        return await asyncio.to_thread(review.parse, batch.result or {}, root), None
    except review.ReviewError as e:
        return None, f"{e} Nothing was changed."
    finally:
        await asyncio.to_thread(clone.rmtree, out_dir)


def _out(state: str, message: str, finding: Finding, explanation, repo_id: uuid.UUID, fix: FixSuggestion | None = None, **extra) -> dict:
    return {"state": state, "message": message, "finding": finding_out(finding, explanation, repo_id, fix), **extra}


@router.post("/findings/{finding_id}/recheck", dependencies=[Depends(same_origin)])
async def recheck(finding_id: uuid.UUID, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Re-check this finding against the default branch's latest code. `resolved`, `present`, or `unavailable` (the engine
    couldn't answer: nothing is changed). A Resolved finding is only ever the result of this re-check."""
    finding, job, repo = await _own_finding(db, user, finding_id)
    explanation = await _explanation_row(db, finding.id)
    fix = await db.scalar(select(FixSuggestion).where(FixSuggestion.finding_id == finding.id, FixSuggestion.status != "superseded").order_by(FixSuggestion.created_at.desc()).limit(1))
    full = _full_name(repo)
    if finding.status == "resolved":
        return _out("resolved", "This finding was already confirmed Resolved by a re-check.", finding, explanation, repo.id, fix)
    if finding.status != "open":
        raise HTTPException(409, "Only an open finding can be re-checked.")
    _safe_relative(finding.file_path)
    await limit(user, "recheck", 6)
    token, login = token_of(user), user.github_login
    audit = {"repo": full, "file": finding.file_path, "fix": str(fix.id) if fix else None}

    # A finding a rule speaks for is decided by the rules when they can (no model, no container): still matching is
    # Present; a Deterministic finding whose rule no longer matches and whose code is gone is Resolved.
    try:
        checked = await verify.by_rules(finding, repo, user, token, "recheck")
    except GitHubError as e:
        await _audit(request, user, "finding.recheck", finding.id, **audit, state="unavailable", why=e.detail.get("kind"))
        raise
    if checked:
        await db.commit()
        await _audit(request, user, "finding.recheck", finding.id, **audit, state=checked["result"], commit=checked["commit"], by="rules")
        return _out(checked["result"], checked["note"], finding, explanation, repo.id, fix, recheck=finding.recheck)

    try:
        branch, sha, text = await _read_default_head(repo.owner, repo.name, finding.file_path, token, login)
    except GitHubError as e:
        await _audit(request, user, "finding.recheck", finding.id, **audit, state="unavailable", why=e.detail.get("kind"))
        raise
    except HTTPException as e:
        await _audit(request, user, "finding.recheck", finding.id, **audit, state="unavailable", why="unsupported file")
        return _out("unavailable", str(e.detail), finding, explanation, repo.id, fix)

    now = datetime.now(UTC)
    base = {"at": _iso(now), "branch": branch, "commit": sha[:7], "checked": ["code review", "the flagged code"]}
    if finding.engine == "security":
        base["note"] = "The security engine analyses whole repositories and wasn't re-run: this finding was re-checked by the code review of its file and by the flagged code itself."

    if text is None:  # the file no longer exists at the head: the flagged code is gone with it
        finding.status, finding.resolved_at = "resolved", now
        finding.recheck = {**base, "result": "resolved", "note": f"{finding.file_path} no longer exists on {branch}."}
        await db.commit()
        await _audit(request, user, "finding.recheck", finding.id, **audit, state="resolved", commit=sha[:7], why="file removed")
        return _out("resolved", f"Resolved: {finding.file_path} no longer exists on {branch} (commit {sha[:7]}).", finding, explanation, repo.id, fix, recheck=finding.recheck)

    present_at = locate(clone.mask_secrets(text, finding.file_path), finding.code_snippet or "")
    scratch = settings.clones_dir.parent / "recheck" / uuid.uuid4().hex
    target = scratch / finding.file_path
    drafts: list[dict] | None
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(clone.mask_secrets(text, finding.file_path), encoding="utf-8", newline="")  # secrets never reach the engine
        drafts, why = await _review_file(scratch, finding.file_path, providers.Access.of(repo), scratch.name)
    finally:
        await asyncio.to_thread(clone.rmtree, scratch)
    if drafts is None:
        await _audit(request, user, "finding.recheck", finding.id, **audit, state="unavailable", commit=sha[:7])
        return _out("unavailable", why or NOT_CONFIGURED, finding, explanation, repo.id, fix)

    again = next((d for d in drafts if d["fingerprint"] == finding.fingerprint), None)
    if again or present_at:
        line = again["start_line"] if again else present_at
        how = "The review engine reported it again" if again else "The review engine did not report it again, but the flagged code is unchanged"
        finding.recheck = {**base, "result": "present", "line": line, "note": f"{how}: it is on line {line} of {branch} (commit {sha[:7]})."}
        await db.commit()
        await _audit(request, user, "finding.recheck", finding.id, **audit, state="present", commit=sha[:7], line=line)
        return _out("present", f"Still present on {branch} (commit {sha[:7]}), now at line {line}.", finding, explanation, repo.id, fix, recheck=finding.recheck)

    finding.status, finding.resolved_at = "resolved", now
    finding.recheck = {**base, "result": "resolved"}
    await db.commit()
    await _audit(request, user, "finding.recheck", finding.id, **audit, state="resolved", commit=sha[:7])
    return _out("resolved", f"Resolved: the flagged code is gone from {branch} (commit {sha[:7]}) and the review engine no longer reports it.", finding, explanation, repo.id, fix, recheck=finding.recheck)
