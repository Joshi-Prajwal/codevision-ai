"""Upload a scan's open findings to GitHub code scanning as SARIF, after the developer has read what becomes visible there,
then read back GitHub's processing status (pending, complete or failed, with its errors).

The SARIF is app.exports' (every text scrubbed and masked). Code scanning needs GitHub's `security_events` permission on a
private repository (on a public one `repo` is enough): it is asked for only when this is first used, with the reason said
first (app.scopes). A repository without code scanning (a private one without GitHub Advanced Security), a missing
permission, a rate limit or a revoked token is said as such, and nothing is recorded."""

import base64
import gzip
import json
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import audit, exports, ghreads, scopes
from app.auth import current_user, same_origin
from app.db import get_db
from app.freshness import _own_repo
from app.github import GitHubError
from app.models import Repository, SarifUpload, User
from app.repos import _iso, token_of
from app.scandata import latest_source
from app.schemas import Strict

router = APIRouter()

MAX_GZIPPED = 10 * 1024 * 1024  # GitHub's limit for one upload


def _upload_out(u: SarifUpload) -> dict:
    return {
        "id": str(u.id), "status": u.status, "commit": u.commit_sha[:7], "ref": u.ref, "results": u.results, "errors": u.errors or [],
        "createdAt": _iso(u.created_at), "updatedAt": _iso(u.updated_at),
    }


def _feature(repo: Repository) -> str:
    return "code_scanning" if repo.is_private else scopes.write_feature(repo)


def _allowed(user: User, repo: Repository) -> bool:
    return scopes.has(user, "code_scanning") or (not repo.is_private and scopes.has(user, "public_write"))


async def _payload(db: AsyncSession, repo: Repository) -> tuple[dict, str, str, uuid.UUID]:
    source = await latest_source(db, repo)
    if source is None or source.job is None or not source.commit:
        raise HTTPException(409, "There is no finished scan of this repository to upload. Scan it first.")
    return exports.sarif(source, "open"), source.commit, f"refs/heads/{source.branch}", source.job.id


def _count(doc: dict) -> int:
    return sum(len(r.get("results") or []) for r in doc.get("runs") or [])


@router.get("/repos/{repo_id}/code-scanning")
async def preview(repo_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """What an upload would send and where it becomes visible, whether the connection allows it, and the last upload."""
    repo = await _own_repo(db, user, repo_id)
    doc, commit, ref, _ = await _payload(db, repo)
    last = await db.scalar(select(SarifUpload).where(SarifUpload.repository_id == repo.id, SarifUpload.user_id == user.id).order_by(SarifUpload.created_at.desc()).limit(1))
    full = f"{repo.owner}/{repo.name}"
    return {
        "repository": full, "private": repo.is_private, "commit": commit[:7], "ref": ref, "results": _count(doc),
        "visibleTo": (
            f"The open findings of this scan become code scanning alerts in {full} on GitHub (Security, then Code scanning): their "
            "titles, severities, rule names, files, lines and masked explanations. GitHub shows those alerts to everyone it lets see "
            "this repository's security alerts, and keeps them until they are fixed or dismissed there."
        ),
        "permitted": token_of(user) is not None and _allowed(user, repo), "feature": _feature(repo),
        "last": _upload_out(last) if last else None,
    }


class UploadIn(Strict):
    confirm: bool = False


@router.post("/repos/{repo_id}/code-scanning/uploads", dependencies=[Depends(same_origin)])
async def upload(repo_id: uuid.UUID, body: UploadIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    if not body.confirm:
        raise HTTPException(422, "Confirm what becomes visible on GitHub first.")
    repo = await _own_repo(db, user, repo_id)
    token = token_of(user)
    if not token or not _allowed(user, repo):
        e = GitHubError(403, "GitHub permission needed", "Uploading to code scanning needs GitHub's security events permission for this repository. Reconnect GitHub to grant it; CodeVision explains it first.", "POST api.github.com/code-scanning/sarifs", 403, "Forbidden", kind="scope" if token else "github-auth")
        e.detail["feature"] = _feature(repo)
        raise e
    doc, commit, ref, job_id = await _payload(db, repo)
    packed = gzip.compress(json.dumps(doc).encode())
    if len(packed) > MAX_GZIPPED:
        raise HTTPException(413, "This scan's SARIF is larger than GitHub accepts in one upload (10 MB compressed). Nothing was uploaded.")
    out = await ghreads.call(
        "POST", f"{ghreads.repo_path(repo)}/code-scanning/sarifs", token, user.github_login,
        {"commit_sha": commit, "ref": ref, "sarif": base64.b64encode(packed).decode(), "tool_name": "CodeVision"}, feature=_feature(repo),
    )
    row = SarifUpload(user_id=user.id, repository_id=repo.id, scan_job_id=job_id, github_id=str(out.get("id")), commit_sha=commit, ref=ref, results=_count(doc), status="pending")
    db.add(row)
    await audit.record(request, user.id, "code_scanning.upload", f"{repo.owner}/{repo.name}", commit=commit[:7], results=row.results)
    await db.commit()
    await db.refresh(row)
    return _upload_out(row)


@router.get("/repos/{repo_id}/code-scanning/uploads/{upload_id}")
async def status(repo_id: uuid.UUID, upload_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The upload as GitHub has it now (read again while it is still processing)."""
    repo = await _own_repo(db, user, repo_id)
    row = await db.scalar(select(SarifUpload).where(SarifUpload.id == upload_id, SarifUpload.repository_id == repo.id, SarifUpload.user_id == user.id))
    if not row:
        raise HTTPException(404, "Upload not found.")
    if row.status == "pending":
        got = await ghreads.call("GET", f"{ghreads.repo_path(repo)}/code-scanning/sarifs/{row.github_id}", token_of(user), user.github_login, feature=_feature(repo))
        state = str(got.get("processing_status") or "pending") if isinstance(got, dict) else "pending"
        row.status = state if state in ("pending", "complete", "failed") else "pending"
        row.errors = [str(x)[:500] for x in (got.get("errors") or [])][:20] if isinstance(got, dict) and got.get("errors") else None
        await db.commit()
        await db.refresh(row)
    return _upload_out(row)
