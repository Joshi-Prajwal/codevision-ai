"""The source control view: a developer's edits to one repository, kept on the server until they are approved into a pull request.

    GET    /repos/{id}/working-copy                 the changed files, each as hunks (staged or not), the message, the last PR
    PUT    /repos/{id}/working-copy/files           save one file's edited text (Ctrl+S in the editor)
    POST   /repos/{id}/working-copy/stage           stage or unstage a file, or some of its hunks
    POST   /repos/{id}/working-copy/discard         drop a file's edits, or some of its hunks (the app asks first)
    PUT    /repos/{id}/working-copy/message         the commit message
    POST   /repos/{id}/working-copy/import          take the assistant's ready change set (its accepted hunks) into the copy
    POST   /repos/{id}/working-copy/commit          the staged hunks as ONE commit on a codevision/fix-* branch and one PR

An edited file is kept as masked text (what the editor shows) and compared with the scanned copy (masked) to make its hunks.
A hunk's id is a hash of its own lines, so staging survives unrelated edits. Committing reads each file at the default
branch's head and applies the staged hunks to the REAL text by content (masked secrets on unchanged lines stay the real
values; a hunk that adds a masked placeholder is refused), writes one commit through the git data API on a codevision/fix-*
branch (never the default branch) and opens one pull request. It needs the developer's approval of exactly the staged
changes (app.approvals, kind working_copy): the digest covers every staged hunk. Committed hunks leave the copy; the rest
stays. A repository's files must be loaded (a scan) to edit them."""

import hashlib
import re
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import approvals, assist, clone, github_write, patching, scopes
from app.auth import current_user, same_origin
from app.db import get_db
from app.fixes import _audit, limit
from app.github import GitHubError
from app.models import ChangeSet, Finding, Repository, ScanJob, User, WorkingCopy
from app.repos import any_engine_ran, done_scans, token_of

router = APIRouter()
MAX_FILES = 50  # edited files one working copy may hold
PR_DIFF_CHARS = 2500  # of each file's diff in the pull request description
RelPath = Annotated[str, StringConstraints(min_length=1, max_length=400)]


# ── Hunks ─────────────────────────────────────────────────────────────────────


def hunk_id(path: str, h: patching.Hunk) -> str:
    return hashlib.sha256((path + "\x00" + "\n".join(op + t for op, t in h.lines)).encode()).hexdigest()[:12]


def hunks(path: str, original: str, content: str) -> list[patching.Hunk]:
    """The hunks that take the scanned text to the edited text (both masked)."""
    if original == content:
        return []
    return patching.parse(patching.canonical(path, original, content), path)


def _apply(original: str, chosen: list[patching.Hunk]) -> str:
    return patching.apply(original, chosen) if chosen else original


def _hunk_out(path: str, h: patching.Hunk, staged: set[str]) -> dict:
    hid = hunk_id(path, h)
    return {"id": hid, "start": h.old_start, "lines": [[op, t] for op, t in h.lines], "added": sum(op == "+" for op, _ in h.lines),
            "removed": sum(op == "-" for op, _ in h.lines), "staged": hid in staged}


# ── Loading ───────────────────────────────────────────────────────────────────


async def _own_repo(db: AsyncSession, user: User, repo_id: uuid.UUID) -> Repository:
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    return repo


def _root(repo: Repository) -> Path:
    if not repo.clone_path or not Path(repo.clone_path).is_dir():
        raise HTTPException(409, "This repository's files aren't loaded: scan it to edit them.")
    return Path(repo.clone_path)


def original_of(repo: Repository, path: str) -> str:
    """The file as scanned, masked (what the editor showed before any edit). Raises 400 / 404."""
    try:
        return clone.read_file(_root(repo), path)["content"]
    except PermissionError:
        raise HTTPException(400, "That path isn't allowed.") from None
    except (FileNotFoundError, OSError):
        raise HTTPException(404, "That file isn't in the scanned copy.") from None


async def _copy(db: AsyncSession, user: User, repo: Repository, create: bool = False, lock: bool = False) -> WorkingCopy | None:
    q = select(WorkingCopy).where(WorkingCopy.user_id == user.id, WorkingCopy.repository_id == repo.id)
    if lock:
        q = q.with_for_update()
    wc = await db.scalar(q)
    if wc is None and create:
        jobs = (await db.scalars(done_scans(repo))).all()
        shown = next((j for j in jobs if any_engine_ran(j)), None)
        wc = WorkingCopy(user_id=user.id, repository_id=repo.id, base_commit=(shown.commit_sha if shown else None), files={}, finding_ids=[])
        db.add(wc)
        await db.flush()
    return wc


def edited_text(wc: WorkingCopy | None, path: str) -> str | None:
    """The developer's edited text of this file (masked), if they edited it."""
    entry = (wc.files or {}).get(path) if wc else None
    return entry.get("content") if entry else None


async def edited_content(db: AsyncSession, user: User, repo: Repository, path: str) -> str | None:
    """For the file endpoint: the edited text the editor should show instead of the scanned one, if any."""
    return edited_text(await _copy(db, user, repo), path)


def _files_out(wc: WorkingCopy | None, repo: Repository) -> list[dict]:
    out = []
    for path, entry in sorted((wc.files or {}).items() if wc else []):
        try:
            original = original_of(repo, path)
        except HTTPException:
            continue
        staged = set(entry.get("staged") or [])
        hs = [_hunk_out(path, h, staged) for h in hunks(path, original, entry["content"])]
        if hs:
            out.append({"path": path, "hunks": hs, "added": sum(h["added"] for h in hs), "removed": sum(h["removed"] for h in hs),
                        "staged": sum(h["staged"] for h in hs), "total": len(hs)})
    return out


async def _default_message(db: AsyncSession, wc: WorkingCopy | None, files: list[dict]) -> str:
    """Prefilled from the findings the changes fix (an imported change set), else from the files."""
    if wc and wc.finding_ids:
        rows = (await db.scalars(select(Finding).where(Finding.id.in_([uuid.UUID(x) for x in wc.finding_ids])))).all()
        titles = [f.title for f in rows]
        if len(titles) == 1:
            return assist.scrub(f"Fix: {titles[0][:100]}")
        if titles:
            return assist.scrub(f"Fix {len(titles)} findings\n\n" + "\n".join(f"- {t[:120]}" for t in titles))
    paths = [f["path"] for f in files if f["staged"]] or [f["path"] for f in files]
    return "Update " + (paths[0] if len(paths) == 1 else f"{len(paths)} files") if paths else ""


async def state(db: AsyncSession, user: User, repo: Repository) -> dict:
    wc = await _copy(db, user, repo)
    files = _files_out(wc, repo) if repo.clone_path else []
    shown = next(iter((repo.clone_commits or {}).values()), None) if not repo.viewed_branch else (repo.clone_commits or {}).get(repo.viewed_branch)
    return {
        "id": str(wc.id) if wc else None, "repoId": str(repo.id), "baseCommit": (wc.base_commit or "")[:7] if wc else None, "files": files,
        # The files on screen moved to a newer commit after these edits were started: nothing was changed or dropped, and committing still
        # reads each file at the head and stops if it moved on.
        "baseChanged": bool(wc and wc.files and wc.base_commit and shown and not shown.startswith(wc.base_commit[:7])), "shownCommit": (shown or "")[:7] or None,
        "changed": len(files), "staged": sum(f["staged"] for f in files), "message": (wc.message if wc and wc.message is not None else None),
        "defaultMessage": await _default_message(db, wc, files), "findingIds": list(wc.finding_ids or []) if wc else [], "lastPr": wc.last_pr if wc else None,
    }


# ── The approval digest (app.approvals) ───────────────────────────────────────


async def digest(db: AsyncSession, user: User, target: uuid.UUID, message: str | None = None) -> str | None:
    """Exactly what the commit would contain: every staged hunk of every file, and the message (`message`, else the saved one;
    with neither, the prefilled one). None when nothing is staged."""
    wc = await db.scalar(select(WorkingCopy).where(WorkingCopy.id == target, WorkingCopy.user_id == user.id))
    if wc is None:
        return None
    repo = await db.get(Repository, wc.repository_id)
    staged = _staged_diffs(wc, repo)
    if not staged:
        return None
    text = await _commit_message(db, wc, repo, message)
    return hashlib.sha256(("working_copy\x00" + str(wc.id) + "\x00" + text + "\x00" + "\x00".join(f"{p}\x00{d}" for p, d in sorted(staged.items()))).encode()).hexdigest()


async def _commit_message(db: AsyncSession, wc: WorkingCopy, repo: Repository, message: str | None) -> str:
    return assist.scrub((message if message is not None else wc.message) or await _default_message(db, wc, _files_out(wc, repo)) or "Update files")


def _staged_diffs(wc: WorkingCopy, repo: Repository) -> dict[str, str]:
    """{path: the staged hunks as a unified diff (masked)}."""
    out = {}
    for path, entry in (wc.files or {}).items():
        try:
            original = original_of(repo, path)
        except HTTPException:
            continue
        chosen = [h for h in hunks(path, original, entry["content"]) if hunk_id(path, h) in set(entry.get("staged") or [])]
        if chosen:
            out[path] = patching.canonical(path, original, _apply(original, chosen))
    return out


# ── Endpoints ─────────────────────────────────────────────────────────────────


@router.get("/repos/{repo_id}/working-copy")
async def get_working_copy(repo_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    return await state(db, user, await _own_repo(db, user, repo_id))


class FileIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: RelPath
    content: Annotated[str, StringConstraints(max_length=clone.MAX_FILE_BYTES)]


@router.put("/repos/{repo_id}/working-copy/files", dependencies=[Depends(same_origin)])
async def save_file(repo_id: uuid.UUID, body: FileIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Save one file's edited (masked) text. Saving the scanned text back removes the file from the copy."""
    repo = await _own_repo(db, user, repo_id)
    original = original_of(repo, body.path)
    content = body.content.replace("\r\n", "\n")
    wc = await _copy(db, user, repo, create=True, lock=True)
    files = dict(wc.files or {})
    if content == original:
        files.pop(body.path, None)
    else:
        if body.path not in files and len(files) >= MAX_FILES:
            raise HTTPException(409, f"The working copy already holds {MAX_FILES} edited files. Commit or discard some first.")
        before = set((files.get(body.path) or {}).get("staged") or [])
        still = {hunk_id(body.path, h) for h in hunks(body.path, original, content)} & before  # staging survives unrelated edits
        files[body.path] = {"content": content, "staged": sorted(still)}
    wc.files = files
    await db.commit()
    return await state(db, user, repo)


class StageIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: RelPath | None = None  # none: every file
    hunks: Annotated[list[Annotated[str, StringConstraints(max_length=40)]], Field(max_length=500)] | None = None  # none: every hunk of the file(s)
    staged: bool


@router.post("/repos/{repo_id}/working-copy/stage", dependencies=[Depends(same_origin)])
async def stage(repo_id: uuid.UUID, body: StageIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    repo = await _own_repo(db, user, repo_id)
    wc = await _copy(db, user, repo, lock=True)
    if wc is None:
        raise HTTPException(404, "There are no changes to stage.")
    files = dict(wc.files or {})
    targets = [body.path] if body.path else list(files)
    for path in targets:
        if path not in files:
            raise HTTPException(404, f"{path} has no changes.")
        ids = {hunk_id(path, h) for h in hunks(path, original_of(repo, path), files[path]["content"])}
        chosen = set(body.hunks or ids)
        if unknown := chosen - ids:
            raise HTTPException(422, f"No such change in {path}: {', '.join(sorted(unknown)[:3])}.")
        current = set(files[path].get("staged") or []) & ids
        files[path] = {**files[path], "staged": sorted(current | chosen if body.staged else current - chosen)}
    wc.files = files
    await db.commit()
    return await state(db, user, repo)


class DiscardIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: RelPath
    hunks: Annotated[list[Annotated[str, StringConstraints(max_length=40)]], Field(max_length=500)] | None = None  # none: the whole file


@router.post("/repos/{repo_id}/working-copy/discard", dependencies=[Depends(same_origin)])
async def discard(repo_id: uuid.UUID, body: DiscardIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Drop a file's edits (or some hunks of it): the scanned text comes back for them. The app asks before calling this."""
    repo = await _own_repo(db, user, repo_id)
    wc = await _copy(db, user, repo, lock=True)
    files = dict(wc.files or {}) if wc else {}
    if body.path not in files:
        raise HTTPException(404, f"{body.path} has no changes.")
    original = original_of(repo, body.path)
    all_hunks = hunks(body.path, original, files[body.path]["content"])
    drop = set(body.hunks) if body.hunks else {hunk_id(body.path, h) for h in all_hunks}
    keep = [h for h in all_hunks if hunk_id(body.path, h) not in drop]
    if not keep:
        files.pop(body.path)
    else:
        staged = set(files[body.path].get("staged") or [])
        files[body.path] = {"content": _apply(original, keep), "staged": sorted(staged & {hunk_id(body.path, h) for h in keep})}
    wc.files = files
    await db.commit()
    await _audit(request, user, "working_copy.discard", wc.id, repo=f"{repo.owner}/{repo.name}", path=body.path, hunks=len(drop))
    return await state(db, user, repo)


class MessageIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    message: Annotated[str, StringConstraints(max_length=4000)]


@router.put("/repos/{repo_id}/working-copy/message", dependencies=[Depends(same_origin)])
async def set_message(repo_id: uuid.UUID, body: MessageIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    repo = await _own_repo(db, user, repo_id)
    wc = await _copy(db, user, repo, create=True, lock=True)
    wc.message = assist.scrub(body.message)
    await db.commit()
    return await state(db, user, repo)


class ImportIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    changeSetId: uuid.UUID


@router.post("/repos/{repo_id}/working-copy/import", dependencies=[Depends(same_origin)])
async def import_change_set(repo_id: uuid.UUID, body: ImportIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Take the assistant's ready change set into the working copy: its accepted hunks become edits (staged), and its findings
    prefill the commit message. The change set itself is left as it is."""
    repo = await _own_repo(db, user, repo_id)
    cs = await db.scalar(select(ChangeSet).where(ChangeSet.id == body.changeSetId, ChangeSet.user_id == user.id, ChangeSet.repository_id == repo.id))
    if cs is None or cs.status != "ready":
        raise HTTPException(409, "Only a ready change set can be taken into source control.")
    wc = await _copy(db, user, repo, create=True, lock=True)
    files = dict(wc.files or {})
    found = list(wc.finding_ids or [])
    for item in cs.items or []:
        accepted = [h for h in item["hunks"] if h["accepted"]]
        if not accepted:
            continue
        path = item["file"]
        original = original_of(repo, path)
        current = (files.get(path) or {}).get("content", original)
        try:
            after = patching.apply(current, [patching.Hunk(h["start"], [(op, t) for op, t in h["lines"]]) for h in accepted])
        except patching.DiffRejected:
            raise HTTPException(409, f"The change set's edit to {path} no longer fits your edits of that file. Discard them first, or edit it by hand.") from None
        staged = {hunk_id(path, h) for h in hunks(path, original, after)}
        files[path] = {"content": after, "staged": sorted(staged)}
        if item["findingId"] not in found:
            found.append(item["findingId"])
    if len(files) > MAX_FILES:
        raise HTTPException(409, f"That would hold more than {MAX_FILES} edited files.")
    wc.files, wc.finding_ids = files, found
    await db.commit()
    return await state(db, user, repo)


class CommitIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    approvalId: uuid.UUID | None = None
    message: Annotated[str, StringConstraints(max_length=4000)] | None = None


def _slug(text: str) -> str:
    return github_write.branch_slug(text, "changes")


@router.post("/repos/{repo_id}/working-copy/commit", dependencies=[Depends(same_origin)])
async def commit(repo_id: uuid.UUID, body: CommitIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The staged hunks as ONE commit on a new codevision/fix-* branch and one pull request into the default branch. Results:
    pr_opened, reauthorize, no_write (write access is needed), file_changed (a file moved on at the head). Needs the
    developer's approval of exactly the staged changes."""
    await limit(user, "working-copy-commit", 6)
    repo = await _own_repo(db, user, repo_id)
    wc = await _copy(db, user, repo, lock=True)  # a second commit waits here, then finds nothing staged
    if wc is None or not _staged_diffs(wc, repo):
        await db.commit()
        raise HTTPException(409, "Nothing is staged. Stage the changes to commit first.")
    full = f"{repo.owner}/{repo.name}"
    token = token_of(user)
    if not scopes.can_write(user, repo):
        await db.commit()
        return {"result": "reauthorize", "feature": scopes.write_feature(repo), "message": "Opening a pull request needs GitHub connected with permission to write to this repository. Reconnect GitHub to continue. Your changes are kept.", "workingCopy": await state(db, user, repo)}
    login = user.github_login
    staged = _staged_diffs(wc, repo)
    message = await _commit_message(db, wc, repo, body.message)
    branch = None
    try:
        info = await github_write.repo_info(repo.owner, repo.name, token, login)
        default = info.get("default_branch") or repo.default_branch
        if info.get("archived"):
            raise GitHubError(409, "Repository is archived", "This repository is archived on GitHub, so it is read-only. Nothing was created.", f"GET api.github.com/repos/{full}", 200, "OK", kind="archived")
        if not (info.get("permissions") or {}).get("push"):
            await db.commit()
            return {"result": "no_write", "message": f"You don't have write access to {full}, so CodeVision can't open a pull request there. Your changes are kept.", "workingCopy": await state(db, user, repo)}
        head = await github_write.branch_head(repo.owner, repo.name, default, token, login)
        texts: dict[str, str] = {}
        for path, diff in staged.items():
            current, _ = await github_write.file_at(repo.owner, repo.name, path, head, token, login)
            lf, eol = patching.normalize_eol(current)
            try:
                after = patching.apply(lf, patching.parse(diff, path))
            except patching.DiffRejected:
                await db.commit()
                return {"result": "file_changed", "message": f"{path} has changed on {default} since the scan, so your staged change no longer applies. Nothing was created on GitHub. Update to the latest commit and edit it again.", "workingCopy": await state(db, user, repo)}
            added, _ = patching.changed(patching.canonical(path, lf, after))
            joined = "\n".join(added)
            if patching.MASK in joined:
                raise HTTPException(422, f"A staged change in {path} adds a masked secret (•••). Put the real value back by editing that line, or leave it out.")
            if joined and (patching.masked(joined, path) != joined or token in joined):
                raise HTTPException(422, f"A staged change in {path} adds something that looks like a secret, so nothing was committed.")
            texts[path] = patching.restore_eol(after, eol)
        await approvals.consume(db, request, user, body.approvalId, "working_copy", wc.id, body.message)  # the developer's approval of exactly these changes
        for suffix in ("", "-2", "-3"):
            candidate = f"{github_write.PREFIX}{_slug(message.splitlines()[0])}-{str(wc.id)[:4]}{uuid.uuid4().hex[:2]}{suffix}"
            try:
                await github_write.commit_files(repo.owner, repo.name, candidate, default, head, texts, message, token, login)
                branch = candidate
                break
            except GitHubError as e:
                if e.detail.get("kind") != "branch-exists":
                    raise
        if branch is None:
            raise GitHubError(409, "Branch name already exists", "Branches named like this one already exist. Try again in a moment.", "POST git/refs", 422, "Unprocessable", kind="branch-exists")
        body_text = assist.scrub(_pr_body(message, staged, default))
        pr = await github_write.open_pull_request(repo.owner, repo.name, branch, default, assist.scrub(message.splitlines()[0][:110] + " (CodeVision.ai)"), body_text, token, login)
    except GitHubError as e:
        if branch:
            await github_write.delete_branch(repo.owner, repo.name, branch, repo.default_branch, token, login)
        await db.commit()
        if e.detail.get("kind") == "github-auth":
            return {"result": "reauthorize", "message": "GitHub rejected the saved connection: it was revoked or has expired. Reconnect GitHub to continue. Your changes are kept and nothing was created on GitHub.", "workingCopy": await state(db, user, repo)}
        raise
    # What was committed leaves the copy; unstaged changes stay.
    files = {}
    for path, entry in (wc.files or {}).items():
        original = original_of(repo, path)
        rest = [h for h in hunks(path, original, entry["content"]) if path not in staged or hunk_id(path, h) not in set(entry.get("staged") or [])]
        if rest:
            files[path] = {"content": _apply(original, rest), "staged": []}
    wc.files, wc.message, wc.finding_ids = files, None, []
    wc.last_pr = {"number": pr["number"], "url": pr["html_url"], "branch": branch, "files": sorted(staged), "at": datetime.now(UTC).isoformat()}
    await db.commit()
    await _audit(request, user, "working_copy.pr_opened", wc.id, repo=full, branch=branch, pr=pr["html_url"], files=len(staged))
    return {"result": "pr_opened", "prUrl": pr["html_url"], "prNumber": pr["number"], "branch": branch, "workingCopy": await state(db, user, repo)}


def _pr_body(message: str, staged: dict[str, str], default: str) -> str:
    parts = [f"### What this pull request changes\n{message}", f"{len(staged)} file{'s' * (len(staged) != 1)}, one commit, approved by the developer in CodeVision.ai's source control view."]
    for path, diff in sorted(staged.items()):
        shown = patching.hunk_text(diff)
        if len(shown) > PR_DIFF_CHARS:
            shown = shown[:PR_DIFF_CHARS].rsplit("\n", 1)[0] + "\n… (shortened: see Files changed)"
        fence = "`" * max(3, max((len(r) for r in re.findall(r"`+", shown)), default=0) + 1)
        parts.append(f"#### `{path}`\n{fence}diff\n{shown}\n{fence}")
    parts.append(f"---\nGenerated through CodeVision.ai; it **must be reviewed before merging**. Nothing was pushed to `{default}`.")
    return "\n\n".join(parts)

