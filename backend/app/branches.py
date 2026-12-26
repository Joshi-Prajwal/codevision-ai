"""The branch switcher: a repository's branches as GitHub has them (the default branch first; CodeVision's fix branches
marked so the UI can group them), which of them have a finished scan here, and switching the workspace to one. A branch
with a scan shows that scan's files and findings at once (each branch keeps its own clone); one without offers a scan.
Nothing here writes to GitHub."""

import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import audit, clone, ghreads, github_write
from app.auth import current_user, same_origin
from app.db import get_db
from app.freshness import _own_repo
from app.models import Repository, ScanJob, User, WorkingCopy
from app.repos import _iso, any_engine_ran, clone_dir, token_of
from app.schemas import Strict

router = APIRouter()

MAX_PAGES = 3  # 300 branches


async def _scans_by_branch(db: AsyncSession, repo: Repository) -> dict[str, ScanJob]:
    """Each branch's latest finished scan in which an engine ran."""
    jobs = (await db.scalars(select(ScanJob).where(ScanJob.repository_id == repo.id, ScanJob.status == "done").order_by(ScanJob.finished_at.desc()))).all()
    out: dict[str, ScanJob] = {}
    for j in jobs:
        if j.commit_sha and any_engine_ran(j):
            out.setdefault(j.branch, j)
    return out


def _viewing(repo: Repository, scans: dict[str, ScanJob]) -> str:
    if repo.viewed_branch:
        return repo.viewed_branch
    latest = max(scans.values(), key=lambda j: j.finished_at, default=None)
    return latest.branch if latest else repo.default_branch


@router.get("/repos/{repo_id}/branches")
async def list_branches(repo_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    repo = await _own_repo(db, user, repo_id)
    scans = await _scans_by_branch(db, repo)
    items = await ghreads.call("GET", f"{ghreads.repo_path(repo)}/branches", token_of(user), user.github_login, params={"per_page": 100}, pages=MAX_PAGES, feature="repositories")
    viewing = _viewing(repo, scans)
    rows = []
    for b in items if isinstance(items, list) else []:
        name = b.get("name") or ""
        job = scans.get(name)
        rows.append({
            "name": name, "sha": ((b.get("commit") or {}).get("sha") or "")[:7], "protected": bool(b.get("protected")),
            "default": name == repo.default_branch, "fix": name.startswith(github_write.PREFIX), "viewing": name == viewing,
            "scanned": {"jobId": str(job.id), "commit": (job.commit_sha or "")[:7], "finishedAt": _iso(job.finished_at)} if job else None,
        })
    rows.sort(key=lambda r: (not r["default"], r["fix"], r["name"].lower()))
    return {"defaultBranch": repo.default_branch, "viewing": viewing, "branches": rows, "truncated": len(rows) >= 100 * MAX_PAGES}


class ViewIn(Strict):
    branch: str = Field(min_length=1, max_length=255)


@router.post("/repos/{repo_id}/view-branch", dependencies=[Depends(same_origin)])
async def view_branch(repo_id: uuid.UUID, body: ViewIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Show this branch's latest scan (its files and findings). Without one, nothing changes and the answer says so, so the
    UI can offer "Scan this branch"."""
    if not clone.BRANCH.fullmatch(body.branch):
        raise HTTPException(422, "That isn't a valid branch name.")
    repo = await _own_repo(db, user, repo_id)
    wc = await db.scalar(select(WorkingCopy).where(WorkingCopy.user_id == user.id, WorkingCopy.repository_id == repo.id))
    if wc and wc.files and body.branch != (repo.viewed_branch or body.branch):
        raise HTTPException(409, "You have changes in Source Control on this branch. Commit them to a pull request or discard them before switching branches.")
    job = (await _scans_by_branch(db, repo)).get(body.branch)
    if job is None:
        return {"result": "not_scanned", "branch": body.branch, "message": f"{body.branch} hasn't been scanned here yet. Scan it to see its files and findings."}
    dest: Path = clone_dir(repo, body.branch)
    if not dest.is_dir():
        return {"result": "not_scanned", "branch": body.branch, "message": f"{body.branch} was scanned before, but its files aren't kept any more. Scan it again to see them."}
    repo.viewed_branch, repo.clone_path = body.branch, str(dest)
    await audit.record(request, user.id, "repo.view_branch", f"{repo.owner}/{repo.name}", branch=body.branch)
    await db.commit()
    return {"result": "viewing", "branch": body.branch, "commit": (job.commit_sha or "")[:7], "scanId": str(job.id)}
