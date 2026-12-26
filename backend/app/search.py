"""Search across the repository (the workspace's Ctrl+Shift+F): text or a regular expression, match case, whole word,
include and exclude globs, over the scanned copy the workspace shows (its branch and commit are in the answer), with the
secrets in it masked first, so a result can never show one.

Limits, each said in the answer when it applies: at most MAX_RESULTS matches, files over MAX_FILE_BYTES skipped,
binary and vendored or minified files skipped, and a deadline. Python's regular expressions backtrack, so a pattern like
(a+)+$ can take exponentially long: the search runs in a separate process that is killed at the deadline, and the
answer says so honestly instead of hanging the server. Repository text is data: it is only matched, never run."""

import re
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from pydantic import Field
from sqlalchemy.ext.asyncio import AsyncSession

from app import clone
from app.search_worker import MAX_FILE_BYTES, MAX_RESULTS, search_with_deadline
from app.auth import current_user, same_origin
from app.db import get_db
from app.models import User
from app.schemas import Strict

router = APIRouter()

DEADLINE_SECONDS = 5.0
VENDORED = re.compile(r"(^|/)(node_modules|vendor|third_party|bower_components|dist|build|\.venv|venv)/|\.min\.(js|css|mjs)$|\.map$", re.I)


class SearchIn(Strict):
    query: str = Field(min_length=1, max_length=500)
    regex: bool = False
    matchCase: bool = False
    wholeWord: bool = False
    include: str = Field("", max_length=500)
    exclude: str = Field("", max_length=500)


def glob_regex(glob: str) -> re.Pattern:
    """A VS Code style glob: `*` within a folder, `**` across folders, `?` one character; a glob with no `/` matches the
    file name in any folder (`*.py`), and a folder name matches everything under it (`tests`)."""
    g = glob.strip().strip("/")
    if "/" not in g:
        g = f"**/{g}"
    out, i = "", 0
    while i < len(g):
        if g.startswith("**/", i):
            out, i = out + "(?:.*/)?", i + 3
        elif g.startswith("**", i):
            out, i = out + ".*", i + 2
        elif g[i] == "*":
            out, i = out + "[^/]*", i + 1
        elif g[i] == "?":
            out, i = out + "[^/]", i + 1
        else:
            out, i = out + re.escape(g[i]), i + 1
    return re.compile(f"^{out}(?:/.*)?$")


def globs(text: str) -> list[re.Pattern]:
    parts = [p for p in (x.strip() for x in text.split(",")) if p]
    if len(parts) > 20:
        raise HTTPException(422, "Use at most 20 globs in each of include and exclude.")
    return [glob_regex(p) for p in parts]


def compile_query(body: SearchIn) -> re.Pattern:
    source = body.query if body.regex else re.escape(body.query)
    if body.wholeWord:
        source = rf"\b(?:{source})\b"
    try:
        return re.compile(source, 0 if body.matchCase else re.IGNORECASE)
    except re.error as e:
        raise HTTPException(422, f"That isn't a valid regular expression: {e.msg}" + (f" (at character {e.pos + 1})" if e.pos is not None else "") + ".") from None


@router.post("/repos/{repo_id}/search", dependencies=[Depends(same_origin)])
async def search_repo(repo_id: uuid.UUID, body: SearchIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Matches in the scanned copy the workspace shows, grouped by file, with the branch and commit searched."""
    import asyncio

    from app.freshness import _own_repo, shown_scan
    from app.repos import _clone_root

    rx = compile_query(body)
    include, exclude = globs(body.include), globs(body.exclude)
    root = await _clone_root(repo_id, user, db)
    repo = await _own_repo(db, user, repo_id)
    scan = await shown_scan(db, repo)
    every = [f["path"] for f in await asyncio.to_thread(clone.tree, root)]
    vendored = {p for p in every if VENDORED.search(p)}
    paths = [p for p in every if p not in vendored and (not include or any(g.match(p) for g in include)) and not any(g.match(p) for g in exclude)]
    started = time.monotonic()
    result = await asyncio.to_thread(search_with_deadline, str(root), paths, rx.pattern, rx.flags, DEADLINE_SECONDS)
    if result is None:
        raise HTTPException(
            422,
            f"The search took longer than {DEADLINE_SECONDS:g} seconds and was stopped. "
            + ("A regular expression with nested repeats, like (a+)+, can take exponentially long: simplify it, or narrow the files with include." if body.regex else "Narrow the files with include or exclude."),
        )
    return {
        **result,
        "skipped": {**result["skipped"], "vendored": len(vendored)},
        "searched": len(paths),
        "branch": scan.branch if scan else repo.viewed_branch or repo.default_branch,
        "commit": (scan.commit_sha or "")[:7] if scan else "",
        "limits": {"maxResults": MAX_RESULTS, "maxFileBytes": MAX_FILE_BYTES, "deadlineSeconds": DEADLINE_SECONDS},
        "elapsedMs": round((time.monotonic() - started) * 1000),
    }
