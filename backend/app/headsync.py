"""Moving the files the workbench shows to the branch head, with no scan and no model.

    POST /repos/{id}/sync         read the head; when the clone is behind it, replace the clone with the head (a shallow clone), record the
                                  commit it is at, and say which files changed (from GitHub's compare)
    POST /repos/{id}/head/check   ask GitHub about the head now (`burst`: and again at 2, 4 and 8 seconds); the answer is also pushed as a
                                  `head` event (app.headwatch)

Findings stay the latest scan's: they are marked "from an earlier commit" where their file changed since (app.findings), and nothing is
marked Resolved here: only a re-check does that. While a scan of the repository runs nothing is moved (the scan writes the same folder):
the answer is `busy`, and the scan's own end brings the screen to its commit. Never a rebase of anything the developer wrote: their working
copy is untouched, and Source Control says its base changed (app.workingcopy). A GitHub failure is answered as a state, never an error."""

import asyncio
import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func, literal_column, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app import clone, events, freshness, headwatch
from app.auth import current_user, same_origin
from app.db import get_db
from app.fixes import limit
from app.github import GitHubError
from app.models import Repository, ScanJob, User
from app.repos import clone_dir, token_of
from app.schemas import Strict

router = APIRouter()
CHANGES_SHOWN = 300  # GitHub's compare lists at most this many files
_locks: dict[uuid.UUID, asyncio.Lock] = {}


def shown_commit(repo: Repository, job: ScanJob) -> str | None:
    """The commit the files on screen are at: the clone's, else the scan's."""
    return (repo.clone_commits or {}).get(job.branch) or job.commit_sha


async def _changes(repo: Repository, user: User, base: str, head: str) -> tuple[list[dict] | None, bool]:
    """([{"path", "status", "from"}], truncated) from GitHub's compare; (None, False) when GitHub could not say (every open file is then
    read again, which is always correct, only slower)."""
    try:
        _, body, _ = await freshness._get(f"/repos/{repo.owner}/{repo.name}/compare/{base}...{head}", token_of(user), user.github_login)
    except (freshness._Limited, GitHubError):
        return None, False
    files = (body or {}).get("files") or [] if isinstance(body, dict) else []
    out = [{"path": f["filename"], "status": f.get("status"), "from": f.get("previous_filename")} for f in files[:CHANGES_SHOWN] if f.get("filename")]
    return out, len(files) >= CHANGES_SHOWN


@router.post("/repos/{repo_id}/sync", dependencies=[Depends(same_origin)])
async def sync(repo_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    repo = await freshness._own_repo(db, user, repo_id)
    job = await freshness.shown_scan(db, repo)
    if job is None or not repo.clone_path:
        raise HTTPException(409, "This repository hasn't been scanned yet, so there are no files to move.")
    if await db.scalar(select(ScanJob.id).where(ScanJob.repository_id == repo.id, ScanJob.status.not_in(events.FINISHED)).limit(1)):
        return {"state": "busy", "message": "A scan of this repository is running. The screen follows it when it finishes."}
    branch = job.branch
    lock = _locks.setdefault(repo.id, asyncio.Lock())
    async with lock:
        await db.refresh(repo)  # a sync that held the lock first may have moved the clone since this request read it
        try:
            head = await freshness.branch_head(user, repo, branch)
        except freshness._Limited as e:
            freshness._limited[user.id] = e.until
            return {"state": "rate_limited", "retryAt": datetime.fromtimestamp(e.until, UTC).isoformat().replace("+00:00", "Z")}
        except GitHubError as e:
            if e.detail.get("kind") == "github-auth":
                return {"state": "reconnect", "message": "GitHub rejected the saved connection. Reconnect GitHub to follow new commits."}
            return {"state": "offline", "message": e.detail.get("message", "GitHub couldn't be reached.")}
        shown = shown_commit(repo, job)
        if shown and head.startswith(shown[:7]):
            return {"state": "current", "sha": head[:7], "changes": []}
        changes, truncated = await _changes(repo, user, shown, head) if shown else (None, False)
        dest = clone_dir(repo, branch)
        try:
            sha = (await asyncio.to_thread(clone.checkout, repo.owner, repo.name, branch, dest, token_of(user) if repo.is_private else None))[0]
        except clone.CloneError as e:
            return {"state": "failed", "message": str(e)}
        merged = func.coalesce(Repository.clone_commits, literal_column("'{}'::jsonb")).op("||")(func.jsonb_build_object(branch, sha))
        await db.execute(update(Repository).where(Repository.id == repo.id).values(clone_commits=merged, clone_path=str(dest)))
        await db.commit()
        await events.publish(user.id, headwatch.event(repo.id, branch, remote=head, displayed=sha))
        return {"state": "synced", "sha": sha[:7], "previous": shown[:7] if shown else None, "changes": changes, "truncated": truncated}


class CheckIn(Strict):
    burst: bool = False


@router.post("/repos/{repo_id}/head/check", dependencies=[Depends(same_origin)])
async def head_check(repo_id: uuid.UUID, body: CheckIn | None = None, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    await limit(user, "head-check", 60)
    repo = await freshness._own_repo(db, user, repo_id)
    job = await freshness.shown_scan(db, repo)
    branch = job.branch if job else repo.default_branch
    out = await headwatch.check_now(user.id, repo.id, branch)
    if body and body.burst:
        headwatch.burst(user.id, repo.id, branch)
    return out or headwatch.event(repo.id, branch, state="offline")
