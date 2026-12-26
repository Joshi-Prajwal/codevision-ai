"""Explain a finding, suggest a fix, and turn an approved fix into a branch and pull request.

Everything here acts for one signed-in user on findings of their own repositories. Model calls go through the
provider chain (app/llm.py); what comes back is validated (app/assist.py, app/patching.py) before it is stored or
shown, and when no model can answer the response says so ("unavailable") instead of making something up.

Approving a fix is the only thing that writes to GitHub: it re-checks the diff against the default branch's latest
commit, creates a `codevision/fix-…` branch, commits the one file to it as the user, and opens a pull request into
the default branch. The default branch itself is never written to (github_write._branch). Approving twice opens
one pull request: the fix row is locked while GitHub is called, and an opened one is simply returned again. Nothing is
opened without the developer's approval record for this fix and this diff (app.approvals), used once."""

import asyncio
import logging
import re
import uuid
from datetime import UTC, datetime
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response
from pydantic import Field
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app import approvals, assist, clone, events, github_write, llm, patching, providers, ratelimit, rules, scopes
from app.auth import current_user, same_origin
from app.db import SessionLocal, get_db
from app.findings import finding_out, fix_out, latest_fixes
from app.github import GitHubError
from app.models import AiExplanation, AuditLog, Finding, FixSuggestion, Repository, ScanJob, User
from app.repos import _iso, any_engine_ran, done_scans, token_of
from app.schemas import Strict

log = logging.getLogger("codevision.fixes")
router = APIRouter()

UNAVAILABLE = "AI is unavailable right now. Nothing was changed. Try again in a few minutes."
PR_DIFF_CHARS = 6000  # of the diff shown in a pull request description
REAUTHORIZE = "GitHub no longer accepts the connection saved{who}: it was revoked or has expired. Reconnect GitHub to continue. Your fix is kept and nothing was created on GitHub."
def _unavailable(repo: Repository, e: llm.Unavailable | None = None, step: str = "read") -> dict:
    """No model answered. When the account's usage limit is used up, or the repository's privacy mode leaves no provider at
    all, say that instead of "try again"."""
    if e is not None and (limit := llm.unavailable_message(e)):
        return {"state": "unavailable", "message": f"{limit} Nothing was changed."}
    access = providers.for_step(providers.Access.of(repo), step)
    chain = providers.chain(native=True)
    if (access.mode != "cloud" or not access.public) and not chain.configured("review", access):
        return {"state": "unavailable", "message": f"{providers.unavailable('review', access, 'assistant')}. Nothing was changed."}
    if until := chain.unavailable_until("review", access):  # every key is resting: say when the first one is back
        return {"state": "unavailable", "message": f"{until}. Nothing was changed."}
    return {"state": "unavailable", "message": UNAVAILABLE}


STALE = "The code changed since this scan, so the finding no longer matches the file. Re-scan the repository, then try again."


async def _audit(request: Request, user: User, action: str, target: uuid.UUID, **detail) -> None:
    """Record an approve, reject, regenerate, patch or pull request: who, which repository and finding, when (the row's
    timestamp) and the request id. Its own session, so it never ends the caller's transaction (and its lock)."""
    entry = {
        "user_id": user.id, "action": action, "target_id": str(target), "request_id": getattr(request.state, "request_id", None),
        "origin": request.headers.get("origin"), "detail": {**detail, "user_agent": (request.headers.get("user-agent") or "")[:200]},
    }
    async with SessionLocal() as audit_db:
        audit_db.add(AuditLog(**entry))
        await audit_db.commit()
    log.warning("audit %s user=%s target=%s request=%s %s", action, user.id, target, entry["request_id"], detail)


# ── Rate limits ───────────────────────────────────────────────────────────────


async def limit(user: User, bucket: str, per_minute: int) -> None:
    """A budget per user and kind of request (free model tiers are small: no bursts). app.ratelimit: fails closed."""
    await ratelimit.limit(user.id, bucket, per_minute)


# ── Loading ───────────────────────────────────────────────────────────────────


async def _own_finding(db: AsyncSession, user: User, finding_id: uuid.UUID) -> tuple[Finding, ScanJob, Repository]:
    row = (
        await db.execute(
            select(Finding, ScanJob, Repository)
            .join(ScanJob, ScanJob.id == Finding.scan_job_id)
            .join(Repository, Repository.id == ScanJob.repository_id)
            .where(Finding.id == finding_id, Repository.user_id == user.id)
        )
    ).first()
    if not row:
        raise HTTPException(404, "Finding not found.")
    return row[0], row[1], row[2]


async def _own_fix(db: AsyncSession, user: User, fix_id: uuid.UUID, lock: bool = False) -> tuple[FixSuggestion, Finding, ScanJob, Repository]:
    query = (
        select(FixSuggestion, Finding, ScanJob, Repository)
        .join(Finding, Finding.id == FixSuggestion.finding_id)
        .join(ScanJob, ScanJob.id == Finding.scan_job_id)
        .join(Repository, Repository.id == ScanJob.repository_id)
        .where(FixSuggestion.id == fix_id, Repository.user_id == user.id)
    )
    if lock:
        query = query.with_for_update(of=FixSuggestion)
    row = (await db.execute(query)).first()
    if not row:
        raise HTTPException(404, "Fix not found.")
    return row[0], row[1], row[2], row[3]


def _source_text(repo: Repository, path: str) -> str | None:
    """The file as scanned (real text, LF endings), from the repository's clone. None if it isn't there."""
    if not repo.clone_path:
        return None
    try:
        text = clone.read_raw(Path(repo.clone_path), path)
    except (FileNotFoundError, PermissionError, OSError):
        return None
    return patching.normalize_eol(text)[0]


async def _subject(db: AsyncSession, finding: Finding, repo: Repository) -> assist.Subject | None:
    text = _source_text(repo, finding.file_path)
    if text is None:
        return None
    lines = assist.locate(text, finding.file_path, finding.code_snippet, finding.start_line, finding.end_line)
    if lines is None:
        return None
    e = await db.scalar(select(AiExplanation).where(AiExplanation.finding_id == finding.id))
    known = {"problem": e.what, "why it matters": e.why, "how to fix": e.how_to_fix} if e else None
    root = Path(repo.clone_path)  # _source_text found the file, so the clone is there
    related, files = await asyncio.to_thread(lambda: (rules.build_configs(root), [f["path"] for f in clone.tree(root)]))
    return assist.Subject(
        finding.engine, finding.title, finding.message, finding.severity, finding.category, finding.cwe, finding.file_path, lines[0], lines[1], text, known,
        public=providers.Access.of(repo), related=related, files=files, rule_id=finding.rule_id,
        corroborated=[c["ruleId"] for c in finding.corroboration or [] if isinstance(c, dict) and c.get("ruleId")],
    )


def _extra_secrets(user: User) -> list[str]:
    return [t for t in [token_of(user)] if t]


def _full_name(repo: Repository) -> str:
    return f"{repo.owner}/{repo.name}"


# ── Explanation ───────────────────────────────────────────────────────────────


class RegenerateIn(Strict):
    regenerate: bool = False


async def _explanation_row(db: AsyncSession, finding_id: uuid.UUID) -> AiExplanation | None:
    return await db.scalar(select(AiExplanation).where(AiExplanation.finding_id == finding_id).order_by(AiExplanation.created_at))


@router.post("/findings/{finding_id}/explain", dependencies=[Depends(same_origin)])
async def explain(finding_id: uuid.UUID, body: RegenerateIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The assistant's explanation: Problem, Why it matters, attacker view (security findings), How to fix. Cached by the
    finding's fingerprint and the file's content hash; written again only when asked."""
    finding, job, repo = await _own_finding(db, user, finding_id)
    subject = await _subject(db, finding, repo)
    if subject is None:
        return {"state": "stale", "message": STALE}
    chash = patching.content_hash(subject.text)
    row = await _explanation_row(db, finding.id)
    if not body.regenerate:
        if row and row.source == "assistant" and row.fingerprint == finding.fingerprint and row.content_hash == chash:
            return {"state": "ready", "cached": True, "finding": finding_out(finding, row, repo.id)}
        twin = await db.scalar(
            select(AiExplanation)
            .join(Finding, Finding.id == AiExplanation.finding_id)
            .join(ScanJob, ScanJob.id == Finding.scan_job_id)
            .where(ScanJob.repository_id == repo.id, AiExplanation.source == "assistant", AiExplanation.fingerprint == finding.fingerprint, AiExplanation.content_hash == chash)
            .order_by(AiExplanation.updated_at.desc())
            .limit(1)
        ) if finding.fingerprint else None
        if twin is not None:
            row = await _store_explanation(db, finding, row, assist.Explained(twin.what, twin.why, twin.attacker_view or "", twin.how_to_fix), chash)
            return {"state": "ready", "cached": True, "finding": finding_out(finding, row, repo.id)}
    await limit(user, "ai", 12)
    try:
        out = await assist.explain(subject, _extra_secrets(user))
    except llm.Unavailable as e:
        return _unavailable(repo, e)
    if out is None:
        return {"state": "failed", "message": "The model's answer couldn't be used, so nothing was saved. Try again."}
    row = await _store_explanation(db, finding, row, out, chash)
    return {"state": "ready", "cached": False, "finding": finding_out(finding, row, repo.id)}


async def _store_explanation(db: AsyncSession, finding: Finding, row: AiExplanation | None, out: assist.Explained, chash: str) -> AiExplanation:
    values = dict(what=out.what, why=out.why, impact="", how_to_fix=out.how_to_fix, attacker_view=out.attacker_view or None, source="assistant", fingerprint=finding.fingerprint, content_hash=chash)
    if row is None:
        row = AiExplanation(finding_id=finding.id, **values)
        db.add(row)
    else:
        for k, v in values.items():
            setattr(row, k, v)
        row.updated_at = datetime.now(UTC)
    await db.commit()
    return row


# ── Fix suggestions ───────────────────────────────────────────────────────────


async def _generate(db: AsyncSession, user: User, finding: Finding, job: ScanJob, repo: Repository, regenerate: bool) -> dict:
    subject = await _subject(db, finding, repo)
    if subject is None:
        return {"state": "stale", "message": STALE}
    chash = patching.content_hash(subject.text)
    earlier = (await db.scalars(select(FixSuggestion).where(FixSuggestion.finding_id == finding.id).order_by(FixSuggestion.created_at.desc()))).all()
    if not regenerate:
        for x in earlier:
            if x.content_hash == chash and (x.status in ("suggested", "pr_opened", "approved", "merged", "no_fix") or (x.status == "failed" and x.diff)):
                return {"state": "no_fix" if x.status == "no_fix" else "ready", "cached": True, "fix": fix_out(x, full=True)}
    await limit(user, "ai", 12)
    broader = None
    try:
        s = await assist.suggest(subject, rejected_before=any(x.status == "rejected" for x in earlier), extra=_extra_secrets(user))
        failure = None
    except llm.Unavailable as e:
        return _unavailable(repo, e, "fix")
    except assist.NoFix as e:
        failure = e
    except assist.Broader as b:
        broader, failure = b, None
    if broader:
        # No local edit can fix it: say so with a plan, and offer no diff to approve.
        await db.execute(update(FixSuggestion).where(FixSuggestion.finding_id == finding.id, FixSuggestion.status.in_(("suggested", "failed", "rejected", "no_fix"))).values(status="superseded"))
        row = FixSuggestion(
            finding_id=finding.id, file_path=finding.file_path, diff="", status="no_fix", summary="Needs a broader change", content_hash=chash, base_commit=job.commit_sha,
            error=broader.reason, validation={"checks": [], "flags": [], "attempts": 0 if broader.source == "rules" else 1, "rationale": "", "broader": broader.out()},
        )
        db.add(row)
        await db.commit()
        return {"state": "no_fix", "cached": False, "fix": fix_out(row, full=True)}
    for r in (failure.rejections if failure else s.rejections):
        log.warning("fix attempt %s rejected for finding %s: %s", r["attempt"], finding.id, r["reason"])
    # What it replaces: suggestions nobody acted on. A pull request that was opened stays as the record it is.
    await db.execute(update(FixSuggestion).where(FixSuggestion.finding_id == finding.id, FixSuggestion.status.in_(("suggested", "failed", "rejected", "no_fix"))).values(status="superseded"))
    if failure:
        row = FixSuggestion(
            finding_id=finding.id, file_path=finding.file_path, diff="", status="no_fix", summary="No automatic fix", content_hash=chash, base_commit=job.commit_sha,
            error=f"CodeVision couldn't produce a change that passes its safety checks: {failure}", validation={"checks": [], "flags": [], "attempts": failure.attempts, "rationale": "", "rejections": failure.rejections},
        )
    else:
        c = s.checked
        notes = [f"Check before merging: {f}" for f in c.flags]
        row = FixSuggestion(
            finding_id=finding.id, file_path=finding.file_path, diff=c.diff, status="suggested", summary=s.summary, confidence=s.confidence, content_hash=chash,
            base_commit=job.commit_sha,
            validation={"checks": c.checks, "flags": c.flags, "attempts": s.attempts, "rationale": s.rationale, "notes": notes, "rejections": s.rejections, **({"ruleCheck": s.rule_check} if s.rule_check else {})},
        )
    db.add(row)
    await db.commit()
    return {"state": "no_fix" if failure else "ready", "cached": False, "fix": fix_out(row, full=True)}


@router.post("/findings/{finding_id}/fix", dependencies=[Depends(same_origin)])
async def suggest_fix(finding_id: uuid.UUID, body: RegenerateIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    finding, job, repo = await _own_finding(db, user, finding_id)
    result = await _generate(db, user, finding, job, repo, body.regenerate)
    if result["state"] in ("ready", "no_fix") and not result.get("cached"):
        await _audit(request, user, "fix.suggest" if not body.regenerate else "fix.regenerate", finding.id, repo=_full_name(repo), fix=result["fix"]["id"], outcome=result["state"])
    return result


@router.get("/fixes/{fix_id}")
async def get_fix(fix_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Everything the fix review screen shows: the fix, its finding, and the file before and after (secrets masked)."""
    return await _review(db, *await _own_fix(db, user, fix_id))


@router.get("/findings/{finding_id}/fix")
async def current_fix(finding_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The finding's current fix suggestion (the newest that hasn't been replaced), as the fix review screen shows it."""
    finding, job, repo = await _own_finding(db, user, finding_id)
    fix = (await latest_fixes(db, [finding.id])).get(finding.id)
    if fix is None:
        raise HTTPException(404, "There is no fix suggestion for this finding yet.")
    return await _review(db, fix, finding, job, repo)


async def _review(db: AsyncSession, fix: FixSuggestion, finding: Finding, job: ScanJob, repo: Repository) -> dict:
    e = await _explanation_row(db, finding.id)
    text = _source_text(repo, fix.file_path)
    original = patching.masked(text, fix.file_path) if text is not None else ""
    suggested, stale = original, text is None or patching.content_hash(text) != fix.content_hash
    if text is not None and fix.diff:
        try:
            suggested = patching.masked(patching.apply(text, patching.parse(fix.diff, fix.file_path)), fix.file_path)
        except patching.DiffRejected:
            stale = True
    return {
        "fix": fix_out(fix, full=True), "finding": finding_out(finding, e, repo.id, fix), "original": original, "suggested": suggested, "stale": stale,
        "repo": _full_name(repo), "defaultBranch": repo.default_branch, "branch": fix.branch or f"{github_write.PREFIX}{str(fix.id)[:8]}",
        "commit": (job.commit_sha or "")[:7],
    }


@router.post("/fixes/{fix_id}/regenerate", dependencies=[Depends(same_origin)])
async def regenerate(fix_id: uuid.UUID, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Ask for a new suggestion for the same finding ("Review again"); the old one is superseded."""
    fix, finding, job, repo = await _own_fix(db, user, fix_id)
    result = await _generate(db, user, finding, job, repo, True)
    await _audit(request, user, "fix.regenerate", fix.id, repo=_full_name(repo), finding=str(finding.id), outcome=result["state"])
    return result


@router.post("/fixes/{fix_id}/reject", dependencies=[Depends(same_origin)])
async def reject(fix_id: uuid.UUID, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    fix, finding, _, repo = await _own_fix(db, user, fix_id, lock=True)
    if fix.status in ("suggested", "failed"):
        fix.status, fix.decided_by, fix.decided_at = "rejected", user.id, datetime.now(UTC)
        await db.commit()
        await _audit(request, user, "fix.reject", fix.id, repo=_full_name(repo), finding=str(finding.id))
    elif fix.status != "rejected":
        await db.commit()  # nothing changed: this just ends the transaction and releases the lock
        raise HTTPException(409, "This fix can't be rejected any more.")
    return fix_out(fix, full=True)


@router.get("/fixes/{fix_id}/patch")
async def get_patch(fix_id: uuid.UUID, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> Response:
    """The fix as a plain unified diff, to apply by hand (`git apply`). Secrets are masked in it."""
    fix, finding, _, repo = await _own_fix(db, user, fix_id)
    if not fix.diff or fix.status in ("no_fix", "superseded"):
        raise HTTPException(404, "There is no patch for this fix.")
    await _audit(request, user, "fix.patch", fix.id, repo=_full_name(repo), finding=str(finding.id))
    return Response(fix.diff, media_type="text/x-diff", headers={"Content-Disposition": f'attachment; filename="codevision-fix-{str(fix.id)[:8]}.patch"', "X-Content-Type-Options": "nosniff"})


# ── Approve: branch + pull request ───────────────────────────────────────────


class ApproveIn(Strict):
    confirm: bool = False
    approvalId: uuid.UUID | None = None  # the developer's approval of this fix (POST /approvals): required to open a pull request


def pr_body(finding: Finding, e: AiExplanation | None, fix: FixSuggestion, repo: Repository, default_branch: str, added: int, removed: int) -> str:
    where = f"`{finding.file_path}`, " + (f"line {finding.start_line}" if finding.start_line == finding.end_line else f"lines {finding.start_line}-{finding.end_line}")
    tier = {"validated": "Validated (proof of concept ran in the sandbox)", "deterministic": "Deterministic", "ai_suggestion": "AI suggestion: verify before relying on it"}[finding.evidence_tier]
    parts = [
        f"### Finding\n**{finding.title}**  \nSeverity: **{finding.severity}** · Engine: {'Security' if finding.engine == 'security' else 'Code Review'} · Evidence: {tier}  \nWhere: {where}",
    ]
    if e:
        parts.append(f"### Problem\n{e.what}\n\n### Why it matters\n{e.why}")
        if e.attacker_view:
            parts.append(f"### Attacker view\n{e.attacker_view}")
    v = fix.validation or {}
    # How it is fixed comes from the validated change itself (its summary and the stored diff), never from the earlier
    # explanation, so the text always matches what the pull request changes.
    hunks = patching.hunk_text(fix.diff)
    shown = hunks if len(hunks) <= PR_DIFF_CHARS else hunks[:PR_DIFF_CHARS].rsplit("\n", 1)[0] + "\n… (shortened: see Files changed)"
    fence = "`" * max(3, max((len(run) for run in re.findall(r"`+", shown)), default=0) + 1)
    parts.append(
        f"### How it is fixed\n{fix.summary}\n\n{v.get('rationale', '')}".strip()
        + f"\n\n{fence}diff\n{shown}\n{fence}\n\nDiff summary: `{finding.file_path}` · +{added} −{removed} lines."
    )
    if v.get("flags"):
        parts.append("### Check before merging\n" + "\n".join(f"- {f}" for f in v["flags"]))
    parts.append(
        f"---\nThis pull request was generated by CodeVision.ai and **must be reviewed before merging**. It changes one file on its own branch; nothing was pushed to `{default_branch}`. "
        "Confidence: " + (fix.confidence or "unknown") + "."
    )
    return assist.scrub("\n\n".join(parts))


def _opened(fix: FixSuggestion, again: bool = False) -> dict:
    return {"result": "pr_opened", "alreadyOpened": again, "prUrl": fix.pr_url, "prNumber": fix.pr_number, "branch": fix.branch, "fix": fix_out(fix, full=True)}


def _patch_result(fix: FixSuggestion, reason: str) -> dict:
    return {"result": "patch", "reason": reason, "patchUrl": f"/fixes/{fix.id}/patch", "fix": fix_out(fix, full=True)}


@router.post("/fixes/{fix_id}/approve", dependencies=[Depends(same_origin)])
async def approve(fix_id: uuid.UUID, body: ApproveIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Open the fix as a pull request. Results: `pr_opened`, `patch` (no write access: a download instead), `reauthorize`
    (GitHub isn't connected, or without the access this needs) or `file_changed` (the file moved on; regenerate)."""
    if not body.confirm:
        raise HTTPException(400, "Approving a fix has to be confirmed in the app.")
    fix, finding, _, repo = await _own_fix(db, user, fix_id, lock=True)  # a second approve waits here, then sees pr_opened
    full = _full_name(repo)
    if fix.status == "pr_opened":
        await db.commit()  # nothing changed: this just ends the transaction and releases the lock
        return _opened(fix, again=True)
    if fix.status not in ("suggested", "failed") or not fix.diff:
        await db.commit()  # nothing changed: this just ends the transaction and releases the lock
        raise HTTPException(409, "This fix can't be approved: it was rejected, replaced, or has no automatic change.")
    await _audit(request, user, "fix.approve", fix.id, repo=full, finding=str(finding.id))

    token = token_of(user)
    if not scopes.can_write(user, repo):
        await db.commit()  # nothing changed: this just ends the transaction and releases the lock
        await _audit(request, user, "fix.approve.reauthorize", fix.id, repo=full, reason="github not connected" if not token else "scope missing")
        return {"result": "reauthorize", "feature": scopes.write_feature(repo), "message": "Opening a pull request needs GitHub connected with permission to write to this repository. Reconnect GitHub to continue.", "fix": fix_out(fix, full=True)}

    login = user.github_login
    try:
        info = await github_write.repo_info(repo.owner, repo.name, token, login)
        default = info.get("default_branch") or repo.default_branch
        if info.get("archived"):
            raise GitHubError(409, "Repository is archived", "This repository is archived on GitHub, so it is read-only. No branch or pull request was created.", f"GET api.github.com/repos/{full}", 200, "OK", kind="archived")
        if not (info.get("permissions") or {}).get("push"):
            fix.validation = {**(fix.validation or {}), "patchOnly": True}  # offered as a patch: nothing to undo on GitHub
            await db.commit()
            await _audit(request, user, "fix.patch.offered", fix.id, repo=full, reason="no write access")
            return _patch_result(fix, f"You don't have write access to {full}, so CodeVision can't open a pull request there. Download the patch and apply it with `git apply`, or propose it to the maintainers.")
        head = await github_write.branch_head(repo.owner, repo.name, default, token, login)
        current, blob = await github_write.file_at(repo.owner, repo.name, fix.file_path, head, token, login)
        lf, eol = patching.normalize_eol(current)
        try:
            new_lf = patching.apply_stored(fix.diff, fix.file_path, lf)
        except patching.DiffRejected:
            fix.error = f"The file changed on {default} since this fix was suggested."
            await db.commit()
            await _audit(request, user, "fix.approve.file_changed", fix.id, repo=full, head=head[:7])
            return {"result": "file_changed", "message": f"{fix.file_path} has changed on {default} since this fix was suggested, so it no longer applies. Nothing was created on GitHub. Regenerate the fix against the current code.", "fix": fix_out(fix, full=True)}
        added, _ = patching.changed(patching.canonical(fix.file_path, lf, new_lf))
        joined = "\n".join(added)
        if joined and (patching.masked(joined, fix.file_path) != joined or token in joined):
            raise GitHubError(409, "Fix rejected", "The change adds something that looks like a secret, so it was not committed.", "check", 200, "OK", kind="conflict")
        await approvals.consume(db, request, user, body.approvalId, "fix", fix.id)  # no pull request without the developer's approval of this one

        branch = None
        for suffix in ("", "-2", "-3"):
            candidate = f"{github_write.PREFIX}{str(fix.id)[:8]}{suffix}"
            try:
                await github_write.create_branch(repo.owner, repo.name, candidate, default, head, token, login)
                branch = candidate
                break
            except GitHubError as e:
                if e.detail.get("kind") != "branch-exists":
                    raise
        if branch is None:
            raise GitHubError(409, "Branch name already exists", "Branches named like this one already exist in the repository. Delete the old CodeVision fix branches, or try again later.", "POST git/refs", 422, "Unprocessable", kind="branch-exists")
        try:
            expl = await _explanation_row(db, finding.id)
            added_n, removed_n = len(patching.changed(fix.diff)[0]), len(patching.changed(fix.diff)[1])
            message = f"Fix: {finding.title[:100]}\n\nSuggested by CodeVision.ai for a {finding.severity} finding in {finding.file_path}. Review before merging."
            await github_write.commit_file(repo.owner, repo.name, fix.file_path, branch, default, patching.restore_eol(new_lf, eol), blob, assist.scrub(message), token, login)
            pr = await github_write.open_pull_request(repo.owner, repo.name, branch, default, assist.scrub(f"Fix: {finding.title[:110]} (CodeVision.ai)"), pr_body(finding, expl, fix, repo, default, added_n, removed_n), token, login)
        except GitHubError:
            await github_write.delete_branch(repo.owner, repo.name, branch, default, token, login)  # no pull request came of it: don't leave the branch
            raise
    except GitHubError as e:
        if e.detail.get("kind") == "github-auth":  # the saved token was revoked or expired: nothing is wrong with the fix, so it stays as it was
            await db.commit()  # nothing changed: this just ends the transaction and releases the lock
            await _audit(request, user, "fix.approve.reauthorize", fix.id, repo=full, reason="token rejected", status=e.detail.get("status"))
            return {"result": "reauthorize", "message": REAUTHORIZE.format(who=f" for @{login}" if login else ""), "fix": fix_out(fix, full=True)}
        fix.status, fix.error = "failed", e.detail.get("message", "GitHub refused the request.")
        await db.commit()
        await _audit(request, user, "fix.approve.failed", fix.id, repo=full, kind=e.detail.get("kind"), status=e.detail.get("status"))
        raise
    fix.status, fix.branch, fix.pr_url, fix.pr_number, fix.base_sha = "pr_opened", branch, pr["html_url"], pr["number"], head
    fix.merged, fix.merge_sha, fix.closed_at, fix.branch_exists = False, None, None, True
    if (fix.validation or {}).get("patchOnly"):
        fix.validation = {k: v for k, v in fix.validation.items() if k != "patchOnly"}
    fix.decided_by, fix.decided_at, fix.error, fix.applied_ref = user.id, datetime.now(UTC), None, pr["html_url"]
    await db.commit()
    await _audit(request, user, "fix.pr_opened", fix.id, repo=full, finding=str(finding.id), branch=branch, pr=pr["html_url"], base=default)
    return _opened(fix)


# ── Chat about one finding ────────────────────────────────────────────────────


class ChatTurn(Strict):
    role: str = Field(pattern="^(user|assistant)$")
    text: str = Field(max_length=2000)


class ChatIn(Strict):
    message: str = Field(min_length=1, max_length=1000)
    history: list[ChatTurn] = Field(default_factory=list, max_length=12)


@router.post("/findings/{finding_id}/chat", dependencies=[Depends(same_origin)])
async def chat(finding_id: uuid.UUID, body: ChatIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """An answer about this finding only: grounded on it, its explanation and the code around it."""
    finding, _, repo = await _own_finding(db, user, finding_id)
    subject = await _subject(db, finding, repo)
    if subject is None:
        return {"state": "stale", "message": STALE}
    await limit(user, "chat", 10)
    try:
        reply = await assist.answer(subject, body.message, [t.model_dump() for t in body.history], _extra_secrets(user))
    except llm.Unavailable as e:
        return _unavailable(repo, e)
    return {"state": "ready", "reply": reply, "sources": f"{finding.file_path}:{subject.start}-{subject.end}", "at": _iso(datetime.now(UTC))}


# ── Chat about a file or the whole repository ─────────────────────────────────


class RepoChatIn(ChatIn):
    path: str | None = Field(default=None, max_length=1000)  # the file the question is about; none = the repository


@router.post("/repos/{repo_id}/chat", dependencies=[Depends(same_origin)])
async def repo_chat(repo_id: uuid.UUID, body: RepoChatIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """An answer about one file of the repository's clone, or about the repository as a whole, grounded on that file (or
    its list of files) and the open findings of its latest scan. Nothing is edited."""
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    if not repo.clone_path or not Path(repo.clone_path).is_dir():
        return {"state": "stale", "message": "This repository's files aren't loaded yet. Scan it, then ask again."}
    root = Path(repo.clone_path)
    text = None
    if body.path:
        try:
            text = clone.read_file(root, body.path)["content"]  # secrets masked
        except (PermissionError, FileNotFoundError, OSError):
            return {"state": "stale", "message": f"{body.path} isn't in the scanned copy of this repository. Re-scan it, then ask again."}
    jobs = (await db.scalars(done_scans(repo))).all()
    ran = next((j for j in jobs if any_engine_ran(j)), None)
    rows = []
    if ran:
        query = select(Finding).where(Finding.scan_job_id == ran.id, Finding.status == "open")
        if body.path:
            query = query.where(Finding.file_path == body.path)
        rows = (await db.scalars(query)).all()
    order = {s: i for i, s in enumerate(("critical", "high", "medium", "low", "info"))}
    findings = [
        {"severity": f.severity, "path": f.file_path, "line": f.start_line, "title": f.title, "engine": "security" if f.engine == "security" else "code review"}
        for f in sorted(rows, key=lambda f: (order.get(f.severity, 9), f.file_path, f.start_line))
    ]
    files = [] if body.path else [f["path"] for f in await asyncio.to_thread(clone.tree, root)]
    await limit(user, "chat", 10)
    try:
        reply = await assist.answer_repo(
            f"{repo.owner}/{repo.name}", body.message, [t.model_dump() for t in body.history], findings, files, providers.Access.of(repo),
            path=body.path, text=text, extra=_extra_secrets(user),
        )
    except llm.Unavailable as e:
        return _unavailable(repo, e)
    return {"state": "ready", "reply": reply, "sources": body.path or f"{repo.owner}/{repo.name}", "at": _iso(datetime.now(UTC))}
