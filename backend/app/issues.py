"""Issues from findings: a GitHub issue for one finding, previewed first, prefilled with the masked explanation, a permalink
to the file and lines at the scanned commit, the severity, the evidence tier (as stored, never relabelled) and how to fix
it. The developer's click on the preview opens it; the same finding fingerprint in this repository links the issue already
opened instead of opening a duplicate. Issues turned off on GitHub, or a connection without the permission, are said as
such. Repository text in the issue is data; secrets are masked."""

import hashlib
import json
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app import audit, clone, ghreads, scopes
from app.auth import current_user, same_origin
from app.db import get_db
from app.github import GitHubError
from app.models import Finding, FindingIssue, Repository, ScanJob, User
from app.pulls import TIERS, explanation_text, load_findings
from app.repos import token_of
from app.schemas import Strict

router = APIRouter()

TITLE_CHARS = 200
MARKER = "<!-- codevision-fingerprint: {} -->"


def key_of(f: Finding) -> str:
    return f.fingerprint or f"finding:{f.id}"


async def _finding(db: AsyncSession, user: User, finding_id: uuid.UUID) -> tuple[Finding, Repository]:
    row = (
        await db.execute(
            select(Finding, Repository).join(ScanJob, ScanJob.id == Finding.scan_job_id).join(Repository, Repository.id == ScanJob.repository_id)
            .where(Finding.id == finding_id, Repository.user_id == user.id)
        )
    ).first()
    if not row:
        raise HTTPException(404, "Finding not found.")
    return row[0], row[1]


async def existing(db: AsyncSession, repo: Repository, f: Finding) -> FindingIssue | None:
    return await db.scalar(select(FindingIssue).where(FindingIssue.repository_id == repo.id, FindingIssue.fingerprint == key_of(f)))


async def issues_by_key(db: AsyncSession, repo_id: uuid.UUID) -> dict[str, dict]:
    """Fingerprint -> the issue opened for it (the findings list shows the link)."""
    rows = (await db.scalars(select(FindingIssue).where(FindingIssue.repository_id == repo_id))).all()
    return {r.fingerprint: {"number": r.number, "url": r.url} for r in rows}


async def _draft(db: AsyncSession, user: User, f: Finding, repo: Repository) -> dict:
    (_, e, job), = await load_findings(db, user, repo, [f.id])
    what, fix = explanation_text(f, e)
    commit = job.commit_sha or repo.default_branch
    lines = f"L{f.start_line}" + (f"-L{f.end_line}" if f.end_line and f.end_line != f.start_line else "")
    permalink = f"https://github.com/{repo.owner}/{repo.name}/blob/{commit}/{f.file_path}#{lines}"
    title = clone.mask_secrets(f"[CodeVision] {f.severity.capitalize()}: {f.title}")[:TITLE_CHARS]
    body = "\n".join([
        f"**{clone.mask_secrets(f.title)}**",
        "",
        f"- Severity: {f.severity.capitalize()}",
        f"- Evidence: {TIERS[f.evidence_tier]}",
        f"- Where: [{f.file_path}#{lines}]({permalink}) at commit `{commit[:7]}`",
        *([f"- Rule: `{f.rule_id}`"] if f.rule_id else []),
        *([f"- {f.cwe}"] if f.cwe else []),
        "",
        "### What and why",
        what or "(no explanation stored)",
        *(["", "### How to fix", fix] if fix else []),
        "",
        "_Opened from CodeVision. The explanation is the finding's own text, with any secret masked._",
        "",
        MARKER.format(hashlib.sha256(key_of(f).encode()).hexdigest()[:16]),
    ])
    digest = hashlib.sha256(json.dumps([title, body]).encode()).hexdigest()
    return {"title": title, "body": body, "permalink": permalink, "digest": digest}


@router.post("/findings/{finding_id}/issue/preview", dependencies=[Depends(same_origin)])
async def preview(finding_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The issue exactly as it would be opened, or the issue already opened for this finding."""
    f, repo = await _finding(db, user, finding_id)
    if found := await existing(db, repo, f):
        return {"existing": {"number": found.number, "url": found.url}}
    return {"existing": None, **await _draft(db, user, f, repo)}


class CreateIn(Strict):
    digest: str


@router.post("/findings/{finding_id}/issue", dependencies=[Depends(same_origin)])
async def create(finding_id: uuid.UUID, body: CreateIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Open the previewed issue. Refused when its text changed since the preview; links the existing issue when this
    finding already has one."""
    f, repo = await _finding(db, user, finding_id)
    if found := await existing(db, repo, f):
        return {"result": "exists", "number": found.number, "url": found.url}
    draft = await _draft(db, user, f, repo)
    if body.digest != draft["digest"]:
        raise HTTPException(409, "The issue's text changed since the preview. Preview it again.")
    token = token_of(user)
    if not scopes.can_write(user, repo):
        e = GitHubError(403, "GitHub permission needed", "Opening an issue needs GitHub connected with permission to write to repositories. Reconnect GitHub to grant it.", "POST api.github.com/issues", 403, "Forbidden", kind="scope" if token else "github-auth")
        e.detail["feature"] = scopes.write_feature(repo)
        raise e
    info = await ghreads.call("GET", ghreads.repo_path(repo), token, user.github_login, feature=scopes.write_feature(repo))
    if isinstance(info, dict) and info.get("has_issues") is False:
        raise GitHubError(409, "Issues are turned off", f"Issues are turned off for {repo.owner}/{repo.name} on GitHub, so CodeVision can't open one. Turn them on in the repository's settings, or copy the text instead.", "GET api.github.com/repos", 200, "OK", kind="disabled")
    out = await ghreads.call("POST", f"{ghreads.repo_path(repo)}/issues", token, user.github_login, {"title": draft["title"], "body": draft["body"]}, feature="repositories")
    row = FindingIssue(user_id=user.id, repository_id=repo.id, fingerprint=key_of(f), number=int(out["number"]), url=str(out["html_url"]))
    db.add(row)
    try:
        await db.flush()
    except IntegrityError:  # opened at the same moment from another tab: keep the first, say so
        await db.rollback()
        found = await existing(db, repo, f)
        return {"result": "exists", "number": found.number, "url": found.url} if found else {"result": "created", "number": row.number, "url": row.url}
    await audit.record(request, user.id, "finding.issue", f"{repo.owner}/{repo.name}#{row.number}", finding=str(f.id))
    await db.commit()
    return {"result": "created", "number": row.number, "url": row.url}
