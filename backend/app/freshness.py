"""Is the scan the workspace shows still what GitHub has? And the one-click way to catch up.

    GET  /repos/{id}/freshness      the scanned commit, the branch's head on GitHub, how far ahead it is and which CodeVision
                                    fix pull requests the new commits include (read-only; ETag-cached, rate-limit aware)
    POST /repos/{id}/update         "Update to latest": an incremental scan of the head (only changed files are reviewed again,
                                    findings carried over by fingerprint, the rules re-check what changed)
    GET  /repos/{id}/latest-file    one file at the head next to the same file as scanned (read-only, secrets masked)

GitHub is asked with the user's own token, server-side only (never for a pasted repository's clone). The branch head is read
with `If-None-Match`, so an unchanged branch costs GitHub's cheap 304. A rate limit, a rejected token or a network failure is
answered as a state the UI says honestly ("rate_limited", "reconnect", "unavailable"); nothing here writes anywhere, and
nothing is marked Resolved here: only a re-check does that."""

import asyncio
import base64
import hashlib
import re
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import quote

import httpx
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import clone, events, github
from app.auth import current_user, same_origin
from app.db import get_db
from app.github import GitHubError
from app.models import FixSuggestion, Finding, Repository, ScanJob, User
from app.repos import _iso, any_engine_ran, done_scans, job_out, queue_scan, token_of

router = APIRouter()
CHANGED_SHOWN = 50  # changed file names returned at most
# ponytail: per-process caches; move to Redis when the API runs more than one process.
_heads: dict[tuple, tuple[str, str]] = {}  # (user, repo, branch, token hash) -> (etag, head sha)
_compares: dict[tuple, dict] = {}  # (repo, base sha, head sha) -> what the comparison found (commits never change)
_limited: dict[uuid.UUID, float] = {}  # user -> epoch seconds GitHub said to wait until


def _now() -> datetime:
    return datetime.now(UTC)


async def _own_repo(db: AsyncSession, user: User, repo_id: uuid.UUID) -> Repository:
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    return repo


async def shown_scan(db: AsyncSession, repo: Repository) -> ScanJob | None:
    """The scan the workspace shows: the latest finished one in which an engine ran (as app.findings.repo_findings)."""
    jobs = (await db.scalars(done_scans(repo))).all()
    return next((j for j in jobs if any_engine_ran(j) and j.commit_sha), None)


def _token(user: User, repo: Repository) -> str | None:
    """The user's own token (server-side only, to api.github.com): needed for a private repository, and a higher rate limit
    for a public one. A public repository is read anonymously when there is none."""
    return token_of(user)


class _Limited(Exception):
    def __init__(self, until: float):
        self.until = until


async def _get(path: str, token: str | None, login: str | None, etag: str | None = None, meta: dict | None = None) -> tuple[int, dict | list | None, str | None]:
    """GET api.github.com{path}: (status, body or None for 304, ETag). Raises _Limited for a rate limit and GitHubError for
    the rest (a rejected token is kind "github-auth"). `meta`, when given, receives GitHub's rate-limit numbers
    ("remaining", "limit", "reset" as integers) from whatever answer came, a 304 included."""
    headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "CodeVision"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if etag:
        headers["If-None-Match"] = etag
    try:
        async with httpx.AsyncClient(transport=github.transport, timeout=15, headers=headers) as client:
            r = await client.get(github.API + path)
    except httpx.HTTPError:
        raise GitHubError(502, "GitHub didn't respond", "Couldn't reach GitHub. Check the connection and try again.", f"GET api.github.com{path}", 0, "Network error", kind="network") from None
    if meta is not None:
        for name, header in (("remaining", "x-ratelimit-remaining"), ("limit", "x-ratelimit-limit"), ("reset", "x-ratelimit-reset")):
            if (value := r.headers.get(header, "")).isdigit():
                meta[name] = int(value)
    if r.status_code == 304:
        return 304, None, etag
    if r.status_code in (403, 429) and (r.headers.get("x-ratelimit-remaining") == "0" or "retry-after" in r.headers):
        wait = r.headers.get("retry-after")
        raise _Limited(time.time() + int(wait) if wait and wait.isdigit() else float(r.headers.get("x-ratelimit-reset") or time.time() + 60))
    if r.status_code != 200:
        raise github._error(r, f"GET api.github.com{path}", login)
    return 200, r.json(), r.headers.get("etag")


async def branch_head(user: User, repo: Repository, branch: str, meta: dict | None = None) -> str:
    """The full sha of the branch's head. Asked with the ETag the last answer gave, so an unchanged branch is GitHub's free 304. Raises
    _Limited (a rate limit) and GitHubError (a rejected or missing token is kind "github-auth"; anything else says what happened)."""
    token = _token(user, repo)
    if repo.is_private and not token:
        raise GitHubError(401, "GitHub isn't connected", "Connect GitHub to check this private repository.", "GET branch", 401, "No token", kind="github-auth")
    key = (user.id, repo.id, branch, hashlib.sha256((token or "").encode()).hexdigest()[:16])
    etag, head = _heads.get(key, (None, None))
    status, data, new_etag = await _get(f"/repos/{quote(repo.owner)}/{quote(repo.name)}/branches/{quote(branch, safe='')}", token, user.github_login, etag if head else None, meta)
    if status == 200:
        head = ((data or {}).get("commit") or {}).get("sha")  # type: ignore[union-attr]
        if not head:
            raise GitHubError(502, "GitHub didn't say where the branch is", "GitHub didn't say where the branch is now.", "GET branch", 200, "No sha")
        _heads[key] = (new_etag or "", head)
    return head  # type: ignore[return-value]


def _fix_prs(rows: list[tuple[int | None, str | None, str | None]], commits: list[dict]) -> list[dict]:
    """The CodeVision fix pull requests the new commits include: a merge commit we recorded, or a commit message naming one
    of our pull requests (GitHub's "Merge pull request #n" and squash "(#n)")."""
    shas = {c.get("sha") for c in commits}
    named = {int(n) for c in commits for n in re.findall(r"#(\d+)\b", ((c.get("commit") or {}).get("message") or ""))}
    out, seen = [], set()
    for number, url, merge_sha in rows:
        if number and number not in seen and (number in named or (merge_sha and merge_sha in shas)):
            seen.add(number)
            out.append({"number": number, "url": url})
    return sorted(out, key=lambda x: x["number"])


async def freshness(db: AsyncSession, repo: Repository, user: User) -> dict:
    """What the workspace header shows (see the module docstring). Never raises for GitHub trouble: it says it."""
    job = await shown_scan(db, repo)
    if job is None:
        return {"state": "unscanned", "checkedAt": _iso(_now())}
    branch, scanned = job.branch, job.commit_sha
    base = {"branch": branch, "scanned": scanned[:7], "scanId": str(job.id), "checkedAt": _iso(_now())}
    if (until := _limited.get(user.id)) and until > time.time():
        return {**base, "state": "rate_limited", "retryAt": _iso(datetime.fromtimestamp(until, UTC)), "message": "GitHub is limiting requests right now."}
    token = _token(user, repo)
    if repo.is_private and not token:
        return {**base, "state": "reconnect", "message": "Connect GitHub to check this private repository for new commits."}
    login = user.github_login
    key = (user.id, repo.id, branch, hashlib.sha256((token or "").encode()).hexdigest()[:16])
    owner, name = quote(repo.owner), quote(repo.name)
    try:
        etag, head = _heads.get(key, (None, None))
        try:
            status, data, new_etag = await _get(f"/repos/{owner}/{name}/branches/{quote(branch, safe='')}", token, login, etag if head else None)
        except GitHubError as e:
            if e.detail.get("kind") != "github-auth" or repo.is_private or not token:
                raise
            # A public repository can still be read without the rejected token; say the token needs reconnecting too.
            status, data, new_etag = await _get(f"/repos/{owner}/{name}/branches/{quote(branch, safe='')}", None, login)
            base["reconnect"] = True
        if status == 200:
            head = ((data or {}).get("commit") or {}).get("sha")  # type: ignore[union-attr]
            if not head:
                return {**base, "state": "unavailable", "message": "GitHub didn't say where the branch is now."}
            _heads[key] = (new_etag or "", head)
        if head == scanned:
            return {**base, "state": "current", "head": head[:7], "ahead": 0}
        ckey = (repo.id, scanned, head)
        found = _compares.get(ckey)
        if found is None:
            _, cmp, _ = await _get(f"/repos/{owner}/{name}/compare/{quote(scanned)}...{quote(head)}", token if not base.get("reconnect") else None, login)
            cmp = cmp if isinstance(cmp, dict) else {}
            commits = cmp.get("commits") or []
            rows = (
                await db.execute(
                    select(FixSuggestion.pr_number, FixSuggestion.pr_url, FixSuggestion.merge_sha)
                    .join(Finding, Finding.id == FixSuggestion.finding_id).join(ScanJob, ScanJob.id == Finding.scan_job_id)
                    .where(ScanJob.repository_id == repo.id, FixSuggestion.pr_number.is_not(None))
                )
            ).all()
            found = {
                "ahead": int(cmp.get("ahead_by") or 0), "behind": int(cmp.get("behind_by") or 0), "status": cmp.get("status") or "ahead",
                "fixPrs": _fix_prs([tuple(r) for r in rows], commits),
                "changedFiles": [f.get("filename") for f in (cmp.get("files") or []) if f.get("filename")][:CHANGED_SHOWN],
            }
            if len(_compares) > 500:
                _compares.clear()
            _compares[ckey] = found
        state = "diverged" if found["status"] == "diverged" else "behind" if found["ahead"] or found["status"] == "ahead" else "current"
        return {**base, **found, "state": state, "head": head[:7]}
    except _Limited as e:
        _limited[user.id] = e.until
        return {**base, "state": "rate_limited", "retryAt": _iso(datetime.fromtimestamp(e.until, UTC)), "message": "GitHub is limiting requests right now."}
    except GitHubError as e:
        if e.detail.get("kind") == "github-auth":
            who = f" for @{login}" if login else ""
            return {**base, "state": "reconnect", "message": f"GitHub rejected the saved connection{who}: it was revoked or has expired. Reconnect GitHub to check for new commits."}
        return {**base, "state": "unavailable", "message": e.detail.get("message", "GitHub couldn't be read right now.")}


@router.get("/repos/{repo_id}/freshness")
async def get_freshness(repo_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    return await freshness(db, await _own_repo(db, user, repo_id), user)


async def queue_update(db: AsyncSession, repo: Repository, user: User, trigger: str = "update") -> ScanJob:
    """An incremental scan of the shown scan's branch head. Only the code review runs (on the files that changed); the
    security findings of the scan it builds on are carried over (app.pipeline: unchanged files as they were, changed files
    re-checked by the rules). The rules run over every file as always."""
    job = await shown_scan(db, repo)
    return await queue_scan(db, repo, user, job.branch if job else repo.default_branch, ["review"], trigger=trigger)


@router.post("/repos/{repo_id}/update", status_code=201, dependencies=[Depends(same_origin)])
async def update_to_latest(repo_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    repo = await _own_repo(db, user, repo_id)
    busy = await db.scalar(select(ScanJob).where(ScanJob.repository_id == repo.id, ScanJob.status.not_in(events.FINISHED)).order_by(ScanJob.queued_at.desc()).limit(1))
    if busy is not None:
        return job_out(busy)  # already catching up (or scanning): follow that one
    return job_out(await queue_update(db, repo, user))


def _scanned_text(repo: Repository, path: str) -> str | None:
    if not repo.clone_path or not Path(repo.clone_path).is_dir():
        return None
    try:
        return clone.read_file(Path(repo.clone_path), path)["content"]
    except (FileNotFoundError, PermissionError, OSError):
        return None


@router.get("/repos/{repo_id}/latest-file")
async def latest_file(repo_id: uuid.UUID, path: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The file at the branch head next to the file as scanned, both read-only and masked. `latest` is None when the file is
    gone at the head; `scanned` is None when it wasn't in the scan."""
    if not path or "\0" in path or "\\" in path or path.startswith("/") or ":" in path or ".." in path.split("/"):
        raise HTTPException(400, "That path isn't allowed.")
    repo = await _own_repo(db, user, repo_id)
    job = await shown_scan(db, repo)
    branch = job.branch if job else repo.default_branch
    token = _token(user, repo)
    try:
        ref = await github.get(f"/repos/{quote(repo.owner)}/{quote(repo.name)}/git/ref/heads/{quote(branch, safe='/')}", token, user.github_login)
        head = ref["object"]["sha"]  # type: ignore[index,call-overload]
        try:
            data = await github.get(f"/repos/{quote(repo.owner)}/{quote(repo.name)}/contents/{quote(path, safe='/')}", token, user.github_login, params={"ref": head})
        except GitHubError as e:
            if e.http_status != 404:
                raise
            data = None
    except GitHubError as e:
        if e.detail.get("kind") == "github-auth":
            raise HTTPException(401, "GitHub rejected the saved connection: it was revoked or has expired. Reconnect GitHub to read the latest file.") from None
        raise
    latest = None
    if isinstance(data, dict):
        if data.get("type") != "file" or data.get("encoding") != "base64" or data.get("size", 0) > clone.MAX_FILE_BYTES:
            raise HTTPException(422, "GitHub doesn't return this file as ordinary text (it may be too large).")
        latest = clone.mask_secrets(base64.b64decode(data["content"]).decode("utf-8", errors="replace"), path)
    scanned = await asyncio.to_thread(_scanned_text, repo, path)
    return {"path": path, "branch": branch, "head": head[:7], "scanned": scanned, "scannedCommit": (job.commit_sha or "")[:7] if job else None, "latest": latest}
