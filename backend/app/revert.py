"""Undo AI fixes, and keep each fix's status honest by reading its pull request from GitHub.

A fix lives on GitHub as a branch and a pull request; this module reads what became of them (`sync_fix`) and undoes a fix
(`undo`) according to where it stands:

* suggested / approved with no pull request: the suggestion is discarded. Nothing was created on GitHub, so nothing is touched.
* pull request open: it is closed and its `codevision/fix-…` branch deleted. Any other branch is refused. The default branch
  is never touched.
* pull request merged: a revert pull request is opened against the branch it was merged into. GitHub's own revert is
  preferred; without it the reverse change is built through the git data API on a `codevision/revert-…` branch, and only when the
  file still equals the fixed text. Otherwise nothing is guessed: the reverse diff is returned for manual use. Nothing is pushed
  to the default branch; the revert takes effect only when a person merges that pull request.
* patch only (no write access): nothing was done on GitHub, so there is nothing to undo.

A status is only ever what GitHub confirmed: "closed" after GitHub says the pull request is closed, "reverted" only once GitHub
says the revert pull request was merged. Undo is idempotent, needs the caller's confirmation, and is written to `audit_log`."""

import logging
import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import inspect as sa_inspect, select
from sqlalchemy.ext.asyncio import AsyncSession

from app import assist, freshness, github_write, patching, scopes, settings_registry, verify
from app.auth import current_user, same_origin
from app.db import get_db
from app.fixes import REAUTHORIZE, _audit, _full_name, _own_fix
from app.github import GitHubError
from app.models import AiExplanation, Finding, FixSuggestion, Repository, ScanJob, User
from app.repos import _iso, any_engine_ran, done_scans, job_out, token_of
from app.schemas import Strict

log = logging.getLogger("codevision.revert")
router = APIRouter()

LISTED = ("suggested", "approved", "pr_opened", "merged", "closed", "reverted", "discarded")
PENDING = ("suggested", "approved", "failed")  # a suggestion nobody turned into a pull request
SYNC_EVERY = 60  # seconds: a fix read from GitHub less than this long ago is not read again (unless forced)
SYNC_MAX = 25  # fixes read per refresh
REVERT_NOTE = "This pull request reverts a CodeVision.ai fix and must be reviewed before it is merged."


def _now() -> datetime:
    return datetime.now(UTC)


def _when(text: str | None) -> datetime | None:
    return datetime.fromisoformat(text.replace("Z", "+00:00")) if text else None


def _scopes_ok(user: User, repo: Repository) -> bool:
    return scopes.can_write(user, repo)


def _patch_only(fix: FixSuggestion) -> bool:
    return bool((fix.validation or {}).get("patchOnly")) and fix.status in PENDING


# ── What a fix looks like in the Revert panel ────────────────────────────────


def plan_of(fix: FixSuggestion, repo: Repository) -> dict:
    """What Undo would do to this fix, in words (the confirmation dialog shows `plan` verbatim), and whether it can be done."""
    default, n = repo.default_branch, fix.pr_number
    if fix.status == "pr_opened":
        return {"action": "close_pr", "plan": f"Close PR #{n} and delete branch {fix.branch}. Your default branch ({default}) is not touched."}
    if fix.status == "merged":
        if fix.revert_pr_number and fix.revert_state in (None, "open"):
            return {"action": "none", "plan": f"A revert pull request (#{fix.revert_pr_number}) is already open. Review it on GitHub: merge it to revert, or close it to keep the fix."}
        return {"action": "revert", "plan": f"Open a pull request that reverts PR #{n} on {default}. Nothing is pushed to {default}: the revert only takes effect when you review and merge it."}
    if fix.status in PENDING:
        if _patch_only(fix):
            return {"action": "none", "plan": "This fix was offered as a patch only (you don't have write access), so nothing was changed on GitHub and there is nothing to undo."}
        return {"action": "discard", "plan": "Discard this suggestion. Nothing was created on GitHub, so nothing changes there."}
    done = {"closed": "This pull request is already closed.", "discarded": "This suggestion was already discarded.", "reverted": "GitHub confirmed the revert was merged. There is nothing left to undo."}
    return {"action": "none", "plan": done.get(fix.status, "There is nothing to undo.")}


def fix_row(fix: FixSuggestion, finding: Finding, repo: Repository) -> dict:
    plan = plan_of(fix, repo)
    at = fix.reverted_at or fix.closed_at or fix.decided_at or fix.created_at
    return {
        "id": str(fix.id), "findingId": str(finding.id), "findingTitle": finding.title, "severity": finding.severity, "filePath": fix.file_path,
        "status": fix.status, "patchOnly": _patch_only(fix), "summary": fix.summary,
        "branch": fix.branch, "branchExists": fix.branch_exists, "prUrl": fix.pr_url, "prNumber": fix.pr_number,
        "merged": fix.merged, "mergeSha": (fix.merge_sha or "")[:7] or None,
        "revertPrUrl": fix.revert_pr_url, "revertPrNumber": fix.revert_pr_number, "revertState": fix.revert_state,
        "at": _iso(at), "createdAt": _iso(fix.created_at), "closedAt": _iso(fix.closed_at), "revertedAt": _iso(fix.reverted_at), "syncedAt": _iso(fix.synced_at),
        "undo": plan, "final": not needs_sync(fix),
    }


def needs_sync(fix: FixSuggestion) -> bool:
    """Only a pull request that could still change is read again; a closed, discarded or reverted fix is final."""
    if fix.status == "pr_opened" and fix.pr_number:
        return True
    return fix.status == "merged" and bool(fix.revert_pr_number) and fix.revert_state in (None, "open")


async def _repo_fixes(db: AsyncSession, repo: Repository, statuses=LISTED) -> list[tuple[FixSuggestion, Finding]]:
    rows = (
        await db.execute(
            select(FixSuggestion, Finding)
            .join(Finding, Finding.id == FixSuggestion.finding_id)
            .join(ScanJob, ScanJob.id == Finding.scan_job_id)
            .where(ScanJob.repository_id == repo.id, FixSuggestion.status.in_(statuses))
            .order_by(FixSuggestion.created_at.desc())
        )
    ).all()
    return [(x, f) for x, f in rows]


async def _own_repo(db: AsyncSession, user: User, repo_id: uuid.UUID) -> Repository:
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    return repo


@router.get("/repos/{repo_id}/fixes")
async def list_fixes(repo_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Every fix of this repository that is more than a replaced or rejected suggestion, as stored (no call to GitHub)."""
    repo = await _own_repo(db, user, repo_id)
    return {"fixes": [fix_row(x, f, repo) for x, f in await _repo_fixes(db, repo)], "defaultBranch": repo.default_branch}


# ── Reading the pull request from GitHub ─────────────────────────────────────


async def sync_fix(fix: FixSuggestion, repo: Repository, user: User) -> bool:
    """Read this fix's pull request (and its revert pull request, if any) from GitHub and update the record. True if anything
    changed. Raises GitHubError before changing anything. The caller commits."""
    token, login = token_of(user), user.github_login
    assert token
    before = (fix.status, fix.merged, fix.revert_state, fix.branch_exists, fix.reverted_at)
    status, merged, merge_sha, closed_at, exists = fix.status, fix.merged, fix.merge_sha, fix.closed_at, fix.branch_exists
    revert_state, reverted_at = fix.revert_state, fix.reverted_at
    if status == "pr_opened" and fix.pr_number:
        pr = await github_write.get_pull(repo.owner, repo.name, fix.pr_number, token, login)
        if pr.get("merged") or pr.get("merged_at"):
            status, merged, merge_sha, closed_at = "merged", True, pr.get("merge_commit_sha"), _when(pr.get("closed_at") or pr.get("merged_at"))
        elif pr.get("state") == "closed":
            status, closed_at = "closed", _when(pr.get("closed_at")) or _now()
        if (status != "pr_opened" or exists is None) and fix.branch:
            exists = await github_write.branch_exists(repo.owner, repo.name, fix.branch, token, login)
    if status == "merged" and fix.revert_pr_number:
        rev = await github_write.get_pull(repo.owner, repo.name, fix.revert_pr_number, token, login)
        if rev.get("merged") or rev.get("merged_at"):
            status, revert_state, reverted_at = "reverted", "merged", _when(rev.get("merged_at")) or _now()
        elif rev.get("state") == "closed":
            revert_state = "closed"
        else:
            revert_state = "open"
    fix.status, fix.merged, fix.merge_sha, fix.closed_at, fix.branch_exists = status, merged, merge_sha, closed_at, exists
    fix.revert_state, fix.reverted_at, fix.synced_at = revert_state, reverted_at, _now()
    return before != (fix.status, fix.merged, fix.revert_state, fix.branch_exists, fix.reverted_at)


REVERT_REASON = "the fix was reverted"


async def reopen_after_revert(db: AsyncSession, request: Request, user: User, fix: FixSuggestion, finding: Finding, repo: Repository) -> bool:
    """GitHub confirmed the revert pull request was merged, so the vulnerable code is back: a finding a re-check had confirmed
    Resolved is Open again, marked Reopened with the reason. It is also carried into the repository's latest scan with results
    when that scan doesn't list it (the findings views show one scan), so it is seen and counted. The caller commits."""
    if finding.status != "resolved":
        return False
    now = _now()
    note = f"The fix was reverted (revert pull request #{fix.revert_pr_number} was merged), so the vulnerable code is back."
    finding.status, finding.resolved_at, finding.reopened_at = "open", None, now
    finding.recheck = {**(finding.recheck or {}), "result": "reopened", "at": _iso(now), "reason": REVERT_REASON, "note": note}
    jobs = (await db.scalars(done_scans(repo))).all()
    latest = next((j for j in jobs if any_engine_ran(j)), None)
    carried = False
    if latest and latest.id != finding.scan_job_id and finding.fingerprint:
        there = await db.scalar(select(Finding.id).where(Finding.scan_job_id == latest.id, Finding.fingerprint == finding.fingerprint).limit(1))
        if there is None:
            skip = {"id", "scan_job_id", "created_at", "updated_at"}
            copy = Finding(**{c.key: getattr(finding, c.key) for c in sa_inspect(Finding).mapper.column_attrs if c.key not in skip}, scan_job_id=latest.id)
            db.add(copy)
            await db.flush()
            e = await db.scalar(select(AiExplanation).where(AiExplanation.finding_id == finding.id).limit(1))
            if e:
                db.add(AiExplanation(finding_id=copy.id, what=e.what, why=e.why, impact=e.impact, how_to_fix=e.how_to_fix, attacker_view=e.attacker_view, source=e.source, fingerprint=e.fingerprint, content_hash=e.content_hash, engine_version=e.engine_version))
            carried = True
    await _audit(request, user, "finding.reopened", finding.id, repo=_full_name(repo), fix=str(fix.id), reason=REVERT_REASON, revert_pr=fix.revert_pr_number, carried_to_latest_scan=carried)
    return True


def _notice(e: GitHubError, user: User) -> dict:
    kind = e.detail.get("kind")
    if kind == "github-auth":
        return {"kind": "reauthorize", "message": REAUTHORIZE.format(who=f" for @{user.github_login}" if user.github_login else "")}
    return {"kind": {"github-rate": "rate", "network": "network"}.get(kind, "error"), "message": e.detail.get("message", "GitHub didn't answer as expected.")}


class RefreshIn(Strict):
    force: bool = False


@router.post("/repos/{repo_id}/fixes/refresh", dependencies=[Depends(same_origin)])
async def refresh(repo_id: uuid.UUID, body: RefreshIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Read the pull requests of this repository's fixes from GitHub. Fixes that are already final are skipped, and so is one
    read in the last minute unless `force` (the Refresh button). Stops at the first GitHub failure and says why: the stored
    records stay as they were."""
    repo = await _own_repo(db, user, repo_id)
    rows = await _repo_fixes(db, repo)
    notice, refreshed, skipped, merged_now = None, 0, 0, 0
    if not any(needs_sync(x) for x, _ in rows):
        pass
    elif not _scopes_ok(user, repo):
        notice = {"kind": "reauthorize", "feature": scopes.write_feature(repo), "message": "Connect GitHub with permission to write to this repository to read the state of these pull requests. Your fixes are kept as they are."}
    else:
        now = _now()
        for fix, finding in rows:
            if not needs_sync(fix):
                continue
            if not body.force and fix.synced_at and (now - fix.synced_at).total_seconds() < SYNC_EVERY:
                skipped += 1
                continue
            if refreshed >= SYNC_MAX:
                skipped += 1
                continue
            try:
                was = fix.status
                await sync_fix(fix, repo, user)
                if was != "reverted" and fix.status == "reverted":
                    await reopen_after_revert(db, request, user, fix, finding, repo)
                merged_now += was != "merged" and fix.status == "merged"
                if was != "merged" and fix.status == "merged" and finding.status == "open":
                    # Merged just now: re-check at once when the rules can decide; otherwise it shows "Merged, not verified yet".
                    if checked := await verify.by_rules(finding, repo, user, token_of(user), "merge"):
                        await _audit(request, user, "finding.recheck", finding.id, repo=_full_name(repo), fix=str(fix.id), state=checked["result"], commit=checked["commit"], by="merge")
                await db.commit()
                refreshed += 1
            except GitHubError as e:
                await db.commit()  # nothing was changed for this fix: this just ends the transaction
                notice = _notice(e, user)
                break
    # A revert GitHub confirmed earlier, recorded before reopening existed: its finding, Resolved before that revert, is open again.
    # One resolved after the revert (a later re-check found the code gone again) stays Resolved.
    healed = False
    for fix, finding in rows:
        if fix.status == "reverted" and fix.reverted_at and finding.status == "resolved" and (finding.resolved_at is None or finding.resolved_at <= fix.reverted_at):
            healed = await reopen_after_revert(db, request, user, fix, finding, repo) or healed
    if healed:
        await db.commit()
    update = await _update_after_merge(db, repo, user) if merged_now else None
    return {"fixes": [fix_row(x, f, repo) for x, f in await _repo_fixes(db, repo)], "refreshed": refreshed, "skipped": skipped, "notice": notice, "at": _iso(_now()), "update": update}


async def _update_after_merge(db: AsyncSession, repo: Repository, user: User) -> dict | None:
    """A CodeVision fix was just seen merged: start "Update to latest" (an incremental scan of the head) unless the user turned
    that off (Settings → Analysis) or a scan of this repository is already queued or running. The scan's progress streams like
    any other; nothing is marked Resolved by this, only by the re-checks it runs."""
    if settings_registry.value(user, "git.autoUpdateAfterMerge") is False:
        return {"started": False, "reason": "off"}
    try:
        job = await freshness.queue_update(db, repo, user, trigger="update")
    except HTTPException as e:
        return {"started": False, "reason": str(e.detail)}
    return {"started": True, "job": job_out(job)}


# ── Undo ─────────────────────────────────────────────────────────────────────


class UndoIn(Strict):
    confirm: bool = False


def _rows(fix: FixSuggestion, finding: Finding, repo: Repository) -> dict:
    return fix_row(fix, finding, repo)


def _result(result: str, fix: FixSuggestion, finding: Finding, repo: Repository, message: str, **extra) -> dict:
    return {"result": result, "message": message, "fix": _rows(fix, finding, repo), **extra}


def _reverse_diff(fix: FixSuggestion, fixed: str, original: str) -> str:
    """The unified diff that takes the fixed text back to the original: for a person to apply when CodeVision can't."""
    return patching.masked(patching.canonical(fix.file_path, fixed, original), fix.file_path)


def _revert_texts(fix: FixSuggestion, finding: Finding, repo: Repository) -> tuple[str, str]:
    """(title, body) of a revert pull request. States that it reverts a CodeVision.ai fix and must be reviewed."""
    where = f"PR #{fix.pr_number}" if fix.pr_number else "the fix"
    title = f"Revert: {finding.title[:100]} (CodeVision.ai fix)"
    body = (
        f"### Revert of a CodeVision.ai fix\n{REVERT_NOTE}\n\n"
        f"It reverts {where} ({fix.pr_url or 'merged earlier'}), which fixed **{finding.title}** in `{fix.file_path}`.\n\n"
        f"Nothing was pushed to `{repo.default_branch}`: this change takes effect only when you merge this pull request."
    )
    return assist.scrub(title), assist.scrub(body)


async def _revert_pull_request(fix: FixSuggestion, finding: Finding, repo: Repository, user: User, pr: dict) -> tuple[dict | None, dict | None]:
    """Open the revert pull request. Returns (opened {number, url, branch?}, None) or (None, a `cannot_revert` result to return).
    GitHub's own revert is tried first; without it the reverse change is built through the git data API, but only when the file
    at the head of the branch the fix was merged into still equals the fixed text. Raises GitHubError for everything else."""
    token, login = token_of(user), user.github_login
    assert token
    title, body = _revert_texts(fix, finding, repo)
    target = (pr.get("base") or {}).get("ref") or repo.default_branch
    node_id = pr.get("node_id")
    if node_id:
        try:
            node = await github_write.graphql_revert(node_id, title, body, token, login)
            return {"number": node.get("number"), "url": node["url"], "branch": node.get("headRefName"), "via": "github"}, None
        except GitHubError as e:
            if e.detail.get("kind") not in ("graphql-unavailable", "revert-conflict"):
                raise
    # The fallback: only when nothing changed in this file since the fix was merged.
    head = await github_write.branch_head(repo.owner, repo.name, target, token, login)
    base_sha = fix.base_sha or (pr.get("base") or {}).get("sha")
    if not base_sha:
        return None, {"reason": "The commit this fix was made against isn't known."}
    current, _ = await github_write.file_at(repo.owner, repo.name, fix.file_path, head, token, login)
    original, _ = await github_write.file_at(repo.owner, repo.name, fix.file_path, base_sha, token, login)
    cur_lf, eol = patching.normalize_eol(current)
    orig_lf, _ = patching.normalize_eol(original)
    try:
        fixed_lf = patching.apply_stored(fix.diff, fix.file_path, orig_lf)
    except patching.DiffRejected:
        return None, {"reason": f"{fix.file_path} is not what this fix was made against.", "reverse": None}
    if cur_lf != fixed_lf:
        return None, {"reason": f"{fix.file_path} changed on {target} since the fix was merged.", "reverse": _reverse_diff(fix, fixed_lf, orig_lf)}
    tree = await github_write.commit_tree_sha(repo.owner, repo.name, head, token, login)
    mode = await github_write.file_mode(repo.owner, repo.name, tree, fix.file_path, token, login)
    if not mode:
        return None, {"reason": f"{fix.file_path} could not be located in {target}'s file tree.", "reverse": _reverse_diff(fix, fixed_lf, orig_lf)}
    branch = f"{github_write.REVERT_PREFIX}{str(fix.id)[:8]}"
    message = f"Revert: {finding.title[:100]}\n\n{REVERT_NOTE}"
    await github_write.create_revert_branch(repo.owner, repo.name, branch, target, patching.restore_eol(orig_lf, eol), fix.file_path, mode, head, tree, assist.scrub(message), token, login)
    try:
        opened = await github_write.open_revert_pull_request(repo.owner, repo.name, branch, target, title, body, token, login)
    except GitHubError:
        await github_write.delete_revert_branch(repo.owner, repo.name, branch, target, token, login)
        raise
    return {"number": opened["number"], "url": opened["html_url"], "branch": branch, "via": "commit"}, None


async def undo(db: AsyncSession, request: Request, user: User, fix_id: uuid.UUID) -> dict:
    """Undo one fix (see the module docstring). The caller has the user's confirmation. Returns a result the UI shows as it is;
    GitHub failures that leave the record untouched are raised as GitHubError (friendly messages)."""
    fix, finding, _, repo = await _own_fix(db, user, fix_id, lock=True)  # a second undo waits here, then sees the outcome
    if (set_id := (fix.validation or {}).get("changeSet")) and fix.status in ("pr_opened", "merged"):
        # One pull request holds the whole change set: undoing one of its fixes removes that pull request (or reverts it).
        from app.agent import changeset

        await db.commit()
        outcome = await changeset.undo(db, request, user, uuid.UUID(set_id))
        await db.refresh(fix)
        return _result(outcome["result"], fix, finding, repo, outcome["message"], **({"revertPrUrl": outcome["revertPrUrl"]} if outcome.get("revertPrUrl") else {}))
    full = _full_name(repo)
    audit = {"repo": full, "finding": str(finding.id)}

    async def finish(result: dict, action: str, **detail) -> dict:
        await db.commit()
        await _audit(request, user, f"fix.undo.{action}", fix.id, **audit, result=result["result"], **detail)
        return result

    plan = plan_of(fix, repo)
    if fix.status in ("closed", "discarded", "reverted") or plan["action"] == "none" and fix.status not in ("merged",):
        done = {"closed": "already_closed", "discarded": "already_discarded", "reverted": "already_reverted"}.get(fix.status, "nothing_to_undo")
        return await finish(_result(done, fix, finding, repo, plan["plan"]), "noop")
    if fix.status not in ("suggested", "approved", "failed", "pr_opened", "merged"):
        await db.commit()
        raise HTTPException(409, "This fix can't be undone: it was rejected or replaced.")
    await _audit(request, user, "fix.undo", fix.id, **audit, will=plan["action"], status=fix.status, pr=fix.pr_number, branch=fix.branch)

    # 1) A suggestion with no pull request: GitHub is not involved at all.
    if fix.status in PENDING:
        fix.status, fix.closed_at, fix.decided_by, fix.decided_at = "discarded", _now(), user.id, _now()
        return await finish(_result("discarded", fix, finding, repo, "The suggestion was discarded. Nothing was created on GitHub, so nothing was changed there."), "discard")

    # 2) From here on GitHub is read and written as the user.
    token, login = token_of(user), user.github_login
    if not _scopes_ok(user, repo):
        await db.commit()
        await _audit(request, user, "fix.undo.reauthorize", fix.id, **audit, reason="github not connected" if not token else "scope missing")
        return _result("reauthorize", fix, finding, repo, "Undoing this needs GitHub connected with permission to write to this repository. Reconnect GitHub to continue. Your fix is kept as it is.", feature=scopes.write_feature(repo))
    try:
        result = await _undo_on_github(db, request, user, fix, finding, repo, audit)
    except GitHubError as e:
        kind = e.detail.get("kind")
        await db.commit()  # whatever was read before the failure is kept; nothing was written to GitHub
        if kind == "github-auth":
            await _audit(request, user, "fix.undo.reauthorize", fix.id, **audit, reason="token rejected", status=e.detail.get("status"))
            return _result("reauthorize", fix, finding, repo, REAUTHORIZE.format(who=f" for @{login}" if login else ""))
        if kind == "no-write":
            await _audit(request, user, "fix.undo.no_write", fix.id, **audit)
            where = f" Close PR #{fix.pr_number} yourself on GitHub: {fix.pr_url}" if fix.status == "pr_opened" and fix.pr_url else ""
            return _result("no_write", fix, finding, repo, f"GitHub says this account can't write to {full} any more, so nothing was changed.{where}")
        await _audit(request, user, "fix.undo.failed", fix.id, **audit, kind=kind, status=e.detail.get("status"))
        raise
    return result


async def _undo_on_github(db: AsyncSession, request: Request, user: User, fix: FixSuggestion, finding: Finding, repo: Repository, audit: dict) -> dict:
    token, login = token_of(user), user.github_login
    assert token
    full = _full_name(repo)
    if not fix.pr_number:
        raise GitHubError(409, "No pull request", "This fix has no pull request recorded.", "undo", 200, "OK", kind="conflict")
    pr = await github_write.get_pull(repo.owner, repo.name, fix.pr_number, token, login)
    merged = bool(pr.get("merged") or pr.get("merged_at"))

    if fix.status == "pr_opened":
        if merged:
            await sync_fix(fix, repo, user)  # the pull request was merged meanwhile: closing it is no longer what was asked
            await db.commit()
            await _audit(request, user, "fix.undo.state_changed", fix.id, **audit, now="merged")
            return _result("state_changed", fix, finding, repo, f"PR #{fix.pr_number} was merged on GitHub in the meantime, so it can't be closed. Nothing was changed. Undo again to open a pull request that reverts it.")
        branch = fix.branch or ""
        if not branch.startswith(github_write.PREFIX) or branch == repo.default_branch:
            # A record that points at someone else's branch is never acted on.
            await _audit(request, user, "fix.undo.refused", fix.id, **audit, reason="not a codevision fix branch", branch=branch)
            raise GitHubError(409, "Not a CodeVision branch", f"This fix's branch ({branch or 'none'}) is not a CodeVision fix branch (codevision/fix-…), so it won't be deleted and the pull request was left as it is.", "undo", 200, "OK", kind="conflict")
        already = pr.get("state") == "closed"
        if not already:
            closed = await github_write.close_pull(repo.owner, repo.name, fix.pr_number, token, login)
            if closed.get("state") != "closed":
                raise GitHubError(502, "GitHub didn't close it", f"GitHub did not confirm that PR #{fix.pr_number} was closed. Nothing was recorded. Try again.", "PATCH pulls", 200, "OK")
        fix.status, fix.closed_at = "closed", _now()
        deleted, problem = False, None
        try:
            deleted = await github_write.delete_fix_branch(repo.owner, repo.name, branch, repo.default_branch, token, login)
        except GitHubError as e:
            problem = e.detail.get("message")
        fix.branch_exists = bool(problem)  # still there only when deleting it failed
        fix.synced_at = _now()
        gone = "was already deleted" if not deleted and not problem else "was deleted"
        text = (
            f"PR #{fix.pr_number} was closed and branch {branch} {gone}. Your default branch ({repo.default_branch}) was not touched."
            if not problem
            else f"PR #{fix.pr_number} was closed, but branch {branch} could not be deleted ({problem}) — delete it on GitHub. Your default branch ({repo.default_branch}) was not touched."
        )
        result = "already_closed" if already else "closed"
        await db.commit()
        await _audit(request, user, "fix.undo.closed", fix.id, **audit, result=result, pr=fix.pr_number, branch=branch, branch_deleted=deleted)
        return _result(result, fix, finding, repo, text, prUrl=fix.pr_url, branchDeleted=deleted)

    # Merged: a revert pull request.
    await sync_fix(fix, repo, user)
    if fix.status == "reverted":
        await reopen_after_revert(db, request, user, fix, finding, repo)
        await db.commit()
        return _result("already_reverted", fix, finding, repo, "GitHub confirmed the revert was merged. There is nothing left to undo.")
    if fix.revert_pr_number and fix.revert_state in (None, "open"):
        await db.commit()
        return _result("revert_open", fix, finding, repo, f"A revert pull request (#{fix.revert_pr_number}) is already open. Review and merge it on GitHub to revert the fix.", revertPrUrl=fix.revert_pr_url)
    opened, cannot = await _revert_pull_request(fix, finding, repo, user, pr)
    if cannot:
        await db.commit()
        await _audit(request, user, "fix.undo.cannot_revert", fix.id, **audit, reason=cannot["reason"])
        return _result("cannot_revert", fix, finding, repo, f"Cannot revert automatically: {cannot['reason']} Nothing was changed on GitHub." + (" The reverse change is below, to apply by hand." if cannot.get("reverse") else ""), reverseDiff=cannot.get("reverse"))
    fix.revert_pr_url, fix.revert_pr_number, fix.revert_state, fix.synced_at = opened["url"], opened["number"], "open", _now()
    await db.commit()
    await _audit(request, user, "fix.undo.revert_opened", fix.id, **audit, revert_pr=opened["number"], via=opened["via"], base=repo.default_branch)
    return _result("revert_opened", fix, finding, repo, f"Revert pull request #{opened['number']} was opened against {repo.default_branch}. Nothing was pushed to {repo.default_branch}: review and merge it on GitHub to revert the fix.", revertPrUrl=opened["url"])


@router.post("/fixes/{fix_id}/undo", dependencies=[Depends(same_origin)])
async def undo_fix(fix_id: uuid.UUID, body: UndoIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    if not body.confirm:
        raise HTTPException(400, "Undoing a fix has to be confirmed in the app.")
    return await undo(db, request, user, fix_id)


@router.post("/repos/{repo_id}/fixes/undo-open", dependencies=[Depends(same_origin)])
async def undo_open(repo_id: uuid.UUID, body: UndoIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Undo every fix whose pull request is still open or whose suggestion is still pending. Merged fixes are skipped, with the
    reason: reverting a merged change is a pull request of its own, which you start on that fix. Stops at the first failure that
    would repeat for every fix (GitHub access, rate limit, network) and says which fixes it did not reach."""
    if not body.confirm:
        raise HTTPException(400, "Undoing fixes has to be confirmed in the app.")
    repo = await _own_repo(db, user, repo_id)
    rows = await _repo_fixes(db, repo, ("suggested", "approved", "failed", "pr_opened", "merged"))
    done, skipped, stopped = [], [], None
    await _audit(request, user, "fix.undo_open", repo.id, repo=_full_name(repo), fixes=len(rows))
    for fix, finding in rows:
        base = {"fixId": str(fix.id), "findingTitle": finding.title, "prNumber": fix.pr_number}
        if stopped:
            skipped.append({**base, "reason": "Not attempted: the run stopped earlier (see below)."})
            continue
        if fix.status == "merged":
            skipped.append({**base, "reason": f"PR #{fix.pr_number} was merged. Undo it on its own: that opens a revert pull request you review."})
            continue
        if _patch_only(fix):
            skipped.append({**base, "reason": "Offered as a patch only: nothing was changed on GitHub."})
            continue
        await db.commit()  # a fresh transaction (and no lock held) per fix
        try:
            result = await undo(db, request, user, fix.id)
        except GitHubError as e:
            stopped = _notice(e, user)
            await db.commit()
            skipped.append({**base, "reason": stopped["message"]})
            continue
        if result["result"] in ("reauthorize", "no_write"):
            stopped = {"kind": result["result"], "message": result["message"]}
            skipped.append({**base, "reason": result["message"]})
        elif result["result"] == "state_changed":
            skipped.append({**base, "reason": result["message"]})
        else:
            done.append({**base, "result": result["result"], "message": result["message"]})
    fresh = await _repo_fixes(db, repo)
    return {"done": done, "skipped": skipped, "notice": stopped, "fixes": [fix_row(x, f, repo) for x, f in fresh]}
