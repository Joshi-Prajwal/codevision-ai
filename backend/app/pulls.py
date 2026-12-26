"""The pull requests panel: a repository's open and recently closed pull requests as GitHub has them (title, number, author,
branches, each status check by name, the review decision, whether it can merge, when it was updated), each one's changed
files and diffs, and posting CodeVision's findings as ONE review on a pull request (event COMMENT only).

Read-only towards everyone's pull requests: nothing here merges, approves, requests changes or closes one. CodeVision's own
fix pull requests (codevision/fix-* branches) are marked and linked to the fix, change set or source control commit that
opened them, so the panel can offer Undo and Refresh through the existing flows (app.revert). Titles, diffs and comments
are masked; repository text is data, never instructions."""

import hashlib
import json
import re
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import audit, clone, ghreads, github_write, scopes
from app.auth import current_user, same_origin
from app.db import get_db
from app.github import GitHubError
from app.models import AiExplanation, ChangeSet, Finding, FixSuggestion, Repository, ScanJob, User, WorkingCopy
from app.repos import token_of
from app.schemas import Strict

router = APIRouter()

OPEN_LIMIT, CLOSED_LIMIT = 30, 10
MAX_FILES_PAGES = 3  # 100 files a page
PATCH_CHARS = 20_000  # per file shown; GitHub itself omits the patch of very large files
MAX_REVIEW_COMMENTS = 50

QUERY = """
query($owner: String!, $name: String!, $states: [PullRequestState!], $first: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: $states, first: $first, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes {
        number title url state isDraft updatedAt closedAt mergedAt headRefName baseRefName mergeable reviewDecision
        author { login }
        commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: 50) { nodes {
          __typename
          ... on CheckRun { name status conclusion }
          ... on StatusContext { context state }
        } } } } } }
      }
    }
  }
}"""


async def _own_repo(db: AsyncSession, user: User, repo_id: uuid.UUID) -> Repository:
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    return repo


def _check(node: dict) -> dict:
    if node.get("__typename") == "StatusContext":
        state = (node.get("state") or "").lower()  # success | failure | error | pending | expected
        return {"name": node.get("context") or "status", "state": {"error": "failure", "expected": "pending"}.get(state, state)}
    if (node.get("status") or "").upper() != "COMPLETED":
        return {"name": node.get("name") or "check", "state": "pending"}
    conclusion = (node.get("conclusion") or "").lower()
    state = "success" if conclusion in ("success", "neutral", "skipped") else "failure" if conclusion in ("failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale") else conclusion or "pending"
    return {"name": node.get("name") or "check", "state": state}


async def _ours(db: AsyncSession, user: User, repo: Repository) -> dict[int, dict]:
    """Pull request number -> what of CodeVision's opened it (a fix, a change set, a source control commit)."""
    out: dict[int, dict] = {}
    fixes = (
        await db.execute(
            select(FixSuggestion.id, FixSuggestion.pr_number)
            .join(Finding, Finding.id == FixSuggestion.finding_id)
            .join(ScanJob, ScanJob.id == Finding.scan_job_id)
            .where(ScanJob.repository_id == repo.id, FixSuggestion.pr_number.is_not(None))
        )
    ).all()
    for fix_id, number in fixes:
        out[number] = {"kind": "fix", "fixId": str(fix_id)}
    for cs in (await db.scalars(select(ChangeSet).where(ChangeSet.repository_id == repo.id, ChangeSet.user_id == user.id, ChangeSet.pr_number.is_not(None)))).all():
        fix_id = next((i.get("fixId") for i in cs.items or [] if i.get("fixId")), None)
        out[cs.pr_number] = {"kind": "change_set", "changeSetId": str(cs.id), "fixId": fix_id}
    wc = await db.scalar(select(WorkingCopy).where(WorkingCopy.user_id == user.id, WorkingCopy.repository_id == repo.id))
    if wc and wc.last_pr and wc.last_pr.get("number"):
        out.setdefault(int(wc.last_pr["number"]), {"kind": "working_copy"})
    return out


def _pull_out(n: dict, ours: dict[int, dict]) -> dict:
    commit = ((((n.get("commits") or {}).get("nodes") or [{}])[0]) or {}).get("commit") or {}
    rollup = commit.get("statusCheckRollup") or {}
    checks = [_check(c) for c in ((rollup.get("contexts") or {}).get("nodes") or []) if isinstance(c, dict)]
    head = n.get("headRefName") or ""
    mine = ours.get(n["number"])
    if mine is None and head.startswith(github_write.PREFIX):
        mine = {"kind": "branch"}
    state = "merged" if n.get("state") == "MERGED" else (n.get("state") or "").lower()
    return {
        "number": n["number"], "title": clone.mask_secrets(n.get("title") or ""), "url": n.get("url"), "state": state, "draft": bool(n.get("isDraft")),
        "author": ((n.get("author") or {}).get("login")) or "ghost", "head": head, "base": n.get("baseRefName"), "headSha": commit.get("oid"),
        "updatedAt": n.get("updatedAt"), "closedAt": n.get("closedAt"), "mergedAt": n.get("mergedAt"),
        "checks": checks, "checksState": (rollup.get("state") or "").lower() or None,
        "review": n.get("reviewDecision"),  # APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | None
        "mergeable": n.get("mergeable"),  # MERGEABLE | CONFLICTING | UNKNOWN
        "codevision": mine,
    }


@router.get("/repos/{repo_id}/pulls")
async def list_pulls(repo_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    repo = await _own_repo(db, user, repo_id)
    token = token_of(user)
    ours = await _ours(db, user, repo)
    out = {}
    for key, states, first in (("open", ["OPEN"], OPEN_LIMIT), ("closed", ["CLOSED", "MERGED"], CLOSED_LIMIT)):
        data = await ghreads.graphql(QUERY, {"owner": repo.owner, "name": repo.name, "states": states, "first": first}, token, user.github_login, feature="repositories")
        if not data.get("repository"):
            raise GitHubError(404, "Not found on GitHub", "GitHub couldn't find this repository. It may have been renamed or deleted, or your connection can't see it.", "POST api.github.com/graphql", 200, "OK", kind="not-found")
        out[key] = [_pull_out(n, ours) for n in data["repository"]["pullRequests"]["nodes"] if isinstance(n, dict)]
    return {**out, "defaultBranch": repo.default_branch}


async def _files(repo: Repository, user: User, number: int) -> tuple[list[dict], bool]:
    items = await ghreads.call("GET", f"{ghreads.repo_path(repo)}/pulls/{number}/files", token_of(user), user.github_login, params={"per_page": 100}, pages=MAX_FILES_PAGES, feature="repositories")
    files = []
    for f in items if isinstance(items, list) else []:
        patch = f.get("patch")
        masked = clone.mask_secrets(patch, f.get("filename")) if isinstance(patch, str) else None
        files.append({
            "path": f.get("filename"), "previous": f.get("previous_filename"), "status": f.get("status"), "additions": f.get("additions", 0), "deletions": f.get("deletions", 0),
            "patch": masked[:PATCH_CHARS] if masked is not None else None, "clipped": masked is not None and len(masked) > PATCH_CHARS,
        })
    return files, len(files) >= 100 * MAX_FILES_PAGES


@router.get("/repos/{repo_id}/pulls/{number}/files")
async def pull_files(repo_id: uuid.UUID, number: int, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The pull request's changed files with their diffs (masked). A file GitHub sends no diff for (binary, or too large)
    says so instead; past 300 files the list is cut and says that too."""
    repo = await _own_repo(db, user, repo_id)
    files, cut = await _files(repo, user, number)
    return {"number": number, "files": files, "truncated": cut}


class UndoIn(Strict):
    confirm: bool = False


@router.post("/repos/{repo_id}/pulls/{number}/undo", dependencies=[Depends(same_origin)])
async def undo_pull(repo_id: uuid.UUID, number: int, body: UndoIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Undo one of CodeVision's own pull requests: a fix's or a change set's through their undo (app.revert); a source control
    commit's, while it is open, by closing it and deleting its codevision/fix-* branch. Anyone else's is refused."""
    from app import revert

    repo = await _own_repo(db, user, repo_id)
    mine = (await _ours(db, user, repo)).get(number)
    if mine and mine.get("fixId"):
        return await revert.undo(db, request, user, uuid.UUID(mine["fixId"])) if body.confirm else {"result": "confirm"}
    token, login = token_of(user), user.github_login
    pr = await github_write.get_pull(repo.owner, repo.name, number, token, login)
    head = (pr.get("head") or {}).get("ref") or ""
    if not head.startswith(github_write.PREFIX):
        raise HTTPException(409, "Only CodeVision's own pull requests (on codevision/fix-* branches) can be undone here. CodeVision won't touch this one.")
    if not body.confirm:
        return {"result": "confirm"}
    if pr.get("merged"):
        return {"result": "merged", "message": "This pull request is already merged. Use Revert on GitHub to undo it; CodeVision doesn't write to the default branch."}
    if pr.get("state") == "open":
        await github_write.close_pull(repo.owner, repo.name, number, token, login)
    deleted = await github_write.delete_fix_branch(repo.owner, repo.name, head, repo.default_branch, token, login)
    await audit.record(request, user.id, "pull.undo", f"{repo.owner}/{repo.name}#{number}", branch=head, branchDeleted=deleted)
    await db.commit()
    return {"result": "closed", "message": f"Pull request #{number} is closed{' and its branch deleted' if deleted else ''}."}


# ── Findings as one review (event COMMENT only) ──────────────────────────────

_HUNK = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@")


def added_lines(patch: str | None) -> set[int]:
    """The new-file line numbers a unified diff adds or changes (where a review comment on a changed line can go)."""
    lines: set[int] = set()
    if not patch:
        return lines
    new = 0
    for line in patch.split("\n"):
        if m := _HUNK.match(line):
            new = int(m[1])
        elif line.startswith("+"):
            lines.add(new)
            new += 1
        elif not line.startswith("-") and not line.startswith("\\"):
            new += 1
    return lines


TIERS = {"deterministic": "Deterministic", "ai_suggestion": "AI suggestion", "validated": "Validated"}  # never relabelled


async def load_findings(db: AsyncSession, user: User, repo: Repository, ids: list[uuid.UUID]) -> list[tuple[Finding, AiExplanation | None, ScanJob]]:
    """These findings of this user's repository, in the order asked, each with its latest explanation and its scan."""
    rows = (
        await db.execute(
            select(Finding, ScanJob).join(ScanJob, ScanJob.id == Finding.scan_job_id)
            .where(Finding.id.in_(ids), ScanJob.repository_id == repo.id, ScanJob.user_id == user.id)
        )
    ).all()
    found = {f.id: (f, job) for f, job in rows}
    if len(found) != len(set(ids)):
        raise HTTPException(404, "A finding wasn't found in this repository.")
    explained = {
        e.finding_id: e
        for e in (await db.scalars(select(AiExplanation).where(AiExplanation.finding_id.in_(ids)).order_by(AiExplanation.created_at))).all()
    }
    return [(found[i][0], explained.get(i), found[i][1]) for i in dict.fromkeys(ids)]


def explanation_text(f: Finding, e: AiExplanation | None) -> tuple[str, str]:
    """(the explanation, the remediation), masked: the stored explanation when there is one, else the finding's message."""
    # Each part is its own sentence: one that doesn't end like one (e.g. "...also flagged this: <title>") gets a full stop.
    parts = [x.strip() for x in ((e.what, e.why, e.impact) if e else ()) if x and x.strip()]
    what = " ".join(p if p[-1] in ".!?:;)\"'`" else p + "." for p in parts) or f.message or ""
    return clone.mask_secrets(what), clone.mask_secrets(e.how_to_fix if e and e.how_to_fix else "")


def _comment(f: Finding, e: AiExplanation | None) -> str:
    what, fix = explanation_text(f, e)
    body = [f"**CodeVision: {clone.mask_secrets(f.title)}** ({f.severity.capitalize()}, {TIERS[f.evidence_tier]})", "", what]
    if fix:
        body += ["", f"How to fix: {fix}"]
    return "\n".join(body).strip()[:4000]


class ReviewIn(Strict):
    findingIds: list[uuid.UUID] = Field(min_length=1, max_length=MAX_REVIEW_COMMENTS)
    digest: str | None = None  # the preview's: posting needs the exact comments the developer saw


async def _plan(db: AsyncSession, user: User, repo: Repository, number: int, ids: list[uuid.UUID]) -> dict:
    findings = await load_findings(db, user, repo, ids)
    pr = await github_write.get_pull(repo.owner, repo.name, number, token_of(user), user.github_login)
    if pr.get("state") != "open":
        raise HTTPException(409, "Review comments can only go on an open pull request.")
    files, _ = await _files(repo, user, number)
    changed = {f["path"]: added_lines(f["patch"]) for f in files}
    comments, skipped = [], []
    for f, e, _ in findings:
        # A finding covers its lines start..end: it is commented on the first of them the pull request changes.
        lines = range(f.start_line, max(f.end_line or f.start_line, f.start_line) + 1)
        hit = next((n for n in lines if n in changed.get(f.file_path, ())), None)
        if hit is not None:
            comments.append({"findingId": str(f.id), "path": f.file_path, "line": hit, "side": "RIGHT", "body": _comment(f, e)})
        else:
            span = f"Line {f.start_line} isn't a changed line" if len(lines) == 1 else f"Lines {f.start_line}-{lines[-1]} aren't changed lines"
            why = "Its file isn't changed in this pull request." if f.file_path not in changed else f"{span} in this pull request."
            skipped.append({"findingId": str(f.id), "title": clone.mask_secrets(f.title), "path": f.file_path, "line": f.start_line, "reason": why})
    head = (pr.get("head") or {}).get("sha")
    body = f"CodeVision found {len(comments)} issue{'s' * (len(comments) != 1)} on lines this pull request changes."
    digest = hashlib.sha256(json.dumps([number, head, body, comments], sort_keys=True).encode()).hexdigest()
    return {"number": number, "headSha": head, "event": "COMMENT", "body": body, "comments": comments, "skipped": skipped, "digest": digest}


@router.post("/repos/{repo_id}/pulls/{number}/review/preview", dependencies=[Depends(same_origin)])
async def review_preview(repo_id: uuid.UUID, number: int, body: ReviewIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Every comment exactly as it would be posted (masked), and the findings that are skipped because their line isn't
    changed in the pull request. Nothing is sent to GitHub but reads."""
    return await _plan(db, user, await _own_repo(db, user, repo_id), number, body.findingIds)


@router.post("/repos/{repo_id}/pulls/{number}/review", dependencies=[Depends(same_origin)])
async def post_review(repo_id: uuid.UUID, number: int, body: ReviewIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Post the previewed comments as ONE review with event COMMENT (never APPROVE or REQUEST_CHANGES). Refused when the
    comments or the pull request's head changed since the preview the developer confirmed."""
    repo = await _own_repo(db, user, repo_id)
    plan = await _plan(db, user, repo, number, body.findingIds)
    if not body.digest or body.digest != plan["digest"]:
        raise HTTPException(409, "The comments changed since the preview (the pull request moved on, or the findings changed). Preview them again.")
    if not plan["comments"]:
        raise HTTPException(422, "None of these findings is on a changed line of this pull request, so there is nothing to post.")
    review = {"commit_id": plan["headSha"], "event": "COMMENT", "body": plan["body"], "comments": [{k: c[k] for k in ("path", "line", "side", "body")} for c in plan["comments"]]}
    out = await ghreads.call("POST", f"{ghreads.repo_path(repo)}/pulls/{number}/reviews", token_of(user), user.github_login, review, feature=scopes.write_feature(repo))
    await audit.record(request, user.id, "pull.review.comment", f"{repo.owner}/{repo.name}#{number}", comments=len(plan["comments"]), skipped=len(plan["skipped"]))
    await db.commit()
    return {"result": "posted", "url": out.get("html_url") if isinstance(out, dict) else None, "posted": len(plan["comments"]), "skipped": plan["skipped"]}
