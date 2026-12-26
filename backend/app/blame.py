"""Blame and line history for the file the workspace shows, at the scanned commit (never a moving branch head, so what is
shown matches the code on screen): who last changed each line, when, and the commit message (masked), with a link; and,
for a selected range of lines, the commits that changed those lines, each opening its diff.

Everything comes from GitHub with the user's token (app.ghreads: honest messages for a rate limit, a revoked token, a
missing repository or a history GitHub can't compute). Answers are cached per commit, since a commit never changes."""

import base64
import re
import uuid

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app import clone, ghreads
from app.auth import current_user
from app.db import get_db
from app.freshness import _own_repo, shown_scan
from app.models import Repository, User
from app.pulls import PATCH_CHARS
from app.repos import token_of

router = APIRouter()

HISTORY_LIMIT = 15  # commits whose diffs are read for one line history
MESSAGE_CHARS = 2000
SHA = re.compile(r"^[0-9a-f]{7,40}$")

BLAME = """
query($owner: String!, $name: String!, $sha: GitObjectID!, $path: String!) {
  repository(owner: $owner, name: $name) {
    object(oid: $sha) {
      ... on Commit {
        blame(path: $path) {
          ranges { startingLine endingLine commit { oid abbreviatedOid committedDate message url author { name user { login } } } }
        }
      }
    }
  }
}"""


def _commit_out(c: dict, full_name: str) -> dict:
    sha = c.get("oid") or c.get("sha") or ""
    author = c.get("author") or {}
    login = (author.get("user") or {}).get("login") if isinstance(author.get("user"), dict) else None
    return {
        "sha": sha, "short": (c.get("abbreviatedOid") or sha[:7]), "author": login or author.get("name") or "unknown",
        "date": c.get("committedDate") or c.get("date"), "message": clone.mask_secrets(c.get("message") or "")[:MESSAGE_CHARS],
        "url": c.get("url") if str(c.get("url", "")).startswith("https://github.com/") else f"https://github.com/{full_name}/commit/{sha}",
    }


async def _scanned(db: AsyncSession, repo: Repository) -> str:
    job = await shown_scan(db, repo)
    if not job or not job.commit_sha:
        raise HTTPException(409, "This repository hasn't been scanned yet, so there is no commit to show the history of.")
    return (repo.clone_commits or {}).get(job.branch) or job.commit_sha  # the commit the files on screen are at


def _path(path: str) -> str:
    if not path or path.startswith("/") or ".." in path.split("/") or "\\" in path:
        raise HTTPException(400, "That path isn't allowed.")
    return path


@router.get("/repos/{repo_id}/blame")
async def blame(repo_id: uuid.UUID, path: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Who last changed each line of `path` at the scanned commit: ranges of lines, each with its commit."""
    repo = await _own_repo(db, user, repo_id)
    sha, path = await _scanned(db, repo), _path(path)
    full = f"{repo.owner}/{repo.name}"
    key = ("blame", full, sha, path)
    if (hit := ghreads.cached(key)) is not None:
        return hit  # type: ignore[return-value]
    data = await ghreads.graphql(BLAME, {"owner": repo.owner, "name": repo.name, "sha": sha, "path": path}, token_of(user), user.github_login, feature="repositories")
    obj = (data.get("repository") or {}).get("object") or {}
    ranges = ((obj.get("blame") or {}).get("ranges")) if isinstance(obj, dict) else None
    if ranges is None:
        return {"commit": sha, "path": path, "available": False, "message": "GitHub has no blame for this file at the scanned commit (it may be new, renamed, or binary).", "ranges": []}
    out = {
        "commit": sha, "path": path, "available": True,
        "ranges": [{"start": r["startingLine"], "end": r["endingLine"], "commit": _commit_out(r.get("commit") or {}, full)} for r in ranges],
    }
    return ghreads.remember(key, out)  # type: ignore[return-value]


async def _commit_detail(repo: Repository, user: User, sha: str) -> dict:
    full = f"{repo.owner}/{repo.name}"
    key = ("commit", full, sha)
    if (hit := ghreads.cached(key)) is not None:
        return hit  # type: ignore[return-value]
    c = await ghreads.call("GET", f"{ghreads.repo_path(repo)}/commits/{sha}", token_of(user), user.github_login, feature="repositories")
    files = []
    for f in (c.get("files") or []) if isinstance(c, dict) else []:
        patch = f.get("patch")
        masked = clone.mask_secrets(patch, f.get("filename")) if isinstance(patch, str) else None
        files.append({
            "path": f.get("filename"), "previous": f.get("previous_filename"), "status": f.get("status"), "additions": f.get("additions", 0), "deletions": f.get("deletions", 0),
            "patch": masked[:PATCH_CHARS] if masked is not None else None, "clipped": masked is not None and len(masked) > PATCH_CHARS,
        })
    commit = (c.get("commit") or {}) if isinstance(c, dict) else {}
    out = {
        **_commit_out({"oid": c.get("sha"), "message": commit.get("message"), "date": (commit.get("committer") or {}).get("date"), "author": {"name": (commit.get("author") or {}).get("name"), "user": c.get("author")}, "url": c.get("html_url")}, full),
        "files": files,
    }
    return ghreads.remember(key, out)  # type: ignore[return-value]


_HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", re.M)


def hunks_of(patch: str | None) -> list[tuple[int, int, int, int]]:
    """(old start, old length, new start, new length) of each hunk of a unified diff."""
    return [(int(m[1]), int(m[2] if m[2] is not None else 1), int(m[3]), int(m[4] if m[4] is not None else 1)) for m in _HUNK.finditer(patch or "")]


def touches(hunks: list[tuple[int, int, int, int]], start: int, end: int) -> bool:
    """Does a commit's diff change any of the lines start..end (numbered as after the commit)?"""
    return any(ns <= end and start < ns + max(nl, 1) for _, _, ns, nl in hunks)


def before(hunks: list[tuple[int, int, int, int]], start: int, end: int) -> tuple[int, int]:
    """The same lines numbered as before the commit: shifted past the hunks above them; a line inside a hunk maps to that
    hunk's old lines (its first for `start`, its last for `end`)."""

    def back(x: int, last: bool) -> int:
        shift = 0
        for os, ol, ns, nl in hunks:
            if x < ns:
                break
            if x < ns + max(nl, 1):
                return max(1, os + (ol - 1 if last and ol else 0))
            shift = (os + ol) - (ns + nl)
        return max(1, x + shift)

    return back(start, False), max(back(start, False), back(end, True))


@router.get("/repos/{repo_id}/line-history")
async def line_history(repo_id: uuid.UUID, path: str, start: int, end: int, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The commits that changed lines start..end of `path`, newest first, from the scanned commit back. The range is
    followed through each commit's diff (lines added or removed above it renumber it), and the walk stops where the file
    was created or renamed, or after the most recent commits GitHub lists (`limited` says so)."""
    repo = await _own_repo(db, user, repo_id)
    sha, path = await _scanned(db, repo), _path(path)
    if start < 1 or end < start or end - start > 2000:
        raise HTTPException(422, "Pick a range of lines (at most 2,000).")
    listed = await ghreads.call("GET", f"{ghreads.repo_path(repo)}/commits", token_of(user), user.github_login, params={"sha": sha, "path": path, "per_page": 30}, feature="repositories")
    commits, lo, hi, limited, ended = [], start, end, False, None
    for item in listed if isinstance(listed, list) else []:
        detail = await _commit_detail(repo, user, item["sha"])
        f = next((x for x in detail["files"] if x["path"] == path), None)
        if f is None:
            continue
        hs = hunks_of(f["patch"])
        if f["patch"] is None or touches(hs, lo, hi) or f["status"] == "added":
            commits.append({k: detail[k] for k in ("sha", "short", "author", "date", "message", "url")})
        if f["status"] in ("added", "renamed"):
            ended = "created" if f["status"] == "added" else "renamed"
            break
        if f["patch"] is None:
            ended = "no-diff"
            break
        lo, hi = before(hs, lo, hi)
        if len(commits) >= HISTORY_LIMIT:
            limited = True
            break
    else:
        limited = isinstance(listed, list) and len(listed) >= 30
    return {"commit": sha, "path": path, "start": start, "end": end, "commits": commits, "limited": limited, "ended": ended}


@router.get("/repos/{repo_id}/commits/{sha}")
async def commit_diff(repo_id: uuid.UUID, sha: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """One commit: who, when, the message (masked), a link, and its changed files with masked diffs."""
    if not SHA.fullmatch(sha):
        raise HTTPException(422, "That isn't a commit id.")
    repo = await _own_repo(db, user, repo_id)
    return await _commit_detail(repo, user, sha)


@router.get("/repos/{repo_id}/file-at")
async def file_at(repo_id: uuid.UUID, path: str, ref: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """`path` as it was at `ref` (a commit SHA or a branch), masked and read-only: the left side of Compare with... a commit."""
    repo = await _own_repo(db, user, repo_id)
    path = _path(path)
    if not (SHA.match(ref) or clone.BRANCH.match(ref)):
        raise HTTPException(422, "That isn't a commit SHA or a branch name.")
    full = f"{repo.owner}/{repo.name}"
    key = ("file-at", full, ref, path)
    if SHA.match(ref) and len(ref) == 40 and (hit := ghreads.cached(key)) is not None:
        return hit  # type: ignore[return-value]
    try:
        data = await ghreads.call("GET", f"/repos/{full}/contents/{path}", token_of(user), user.github_login, params={"ref": ref}, feature="repositories")
    except ghreads.GitHubError as e:
        if e.http_status == 404:
            raise HTTPException(404, f"{path} isn't in {full} at {ref}.") from None
        raise
    if not isinstance(data, dict) or data.get("type") != "file" or data.get("encoding") != "base64" or data.get("size", 0) > clone.MAX_FILE_BYTES:
        raise HTTPException(422, "GitHub doesn't return this file as ordinary text at that commit (it may be a folder, binary or too large).")
    out = {"path": path, "ref": ref, "content": clone.mask_secrets(base64.b64decode(data["content"]).decode("utf-8", errors="replace"), path)}
    return ghreads.remember(key, out) if SHA.match(ref) and len(ref) == 40 else out  # type: ignore[return-value]
