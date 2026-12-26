"""Opening a fix as a pull request through the GitHub REST API, as the signed-in user (their own token).

No `git push`, no shell: a branch is created from the default branch's latest commit, the one changed file is
committed to it with the contents API (author and committer are the token's user), and a pull request is opened
into the default branch. Nothing here ever writes to the default branch: every write goes through `_branch`,
which refuses any branch that isn't a `codevision/fix-…` one. Failures become GitHubError messages the UI shows."""

import base64
import re
import time
from urllib.parse import quote

import httpx

from app import github
from app.github import GitHubError

PREFIX = "codevision/fix-"
BRANCH_WORDS = 28  # characters of words a fix branch name takes from its title


def branch_slug(text: str, fallback: str, limit: int = BRANCH_WORDS) -> str:
    """Lower-case words of `text` joined by hyphens, as many whole words as fit in `limit` characters: a word is never cut
    in the middle (a first word longer than the limit gives `fallback`)."""
    out = ""
    for word in re.findall(r"[a-z0-9]+", text.lower()):
        candidate = f"{out}-{word}" if out else word
        if len(candidate) > limit:
            break
        out = candidate
    return out or fallback


REVERT_PREFIX = "codevision/revert-"  # branches CodeVision makes when it reverts a merged fix without GitHub's own revert
MAX_FILE_BYTES = 1_000_000  # the contents API's limit


def _branch(name: str, default_branch: str) -> str:
    """The only gate for writes: a branch CodeVision created for a fix, and never the default branch."""
    if not name.startswith(PREFIX) or name == default_branch or ".." in name or " " in name:
        raise ValueError("refusing to write to a branch that is not a CodeVision fix branch")
    return name


def _writable(path: str) -> str:
    """CodeVision doesn't ask for GitHub's `workflow` permission, so it never writes a GitHub Actions workflow: said before
    anything is sent, instead of GitHub refusing halfway."""
    if path.lstrip("/").startswith(".github/workflows/"):
        raise GitHubError(422, "Workflow files are left to you", f"{path} is a GitHub Actions workflow. CodeVision doesn't ask for the permission to change workflows, so it doesn't write them: make this change yourself. Nothing was written.", "github workflow check", 422, "Refused", kind="workflow")
    return path


def _revert_branch(name: str, default_branch: str) -> str:
    """The gate for the one other branch CodeVision creates: a `codevision/revert-…` branch, never the default branch."""
    if not name.startswith(REVERT_PREFIX) or name == default_branch or ".." in name or " " in name:
        raise ValueError("refusing to write to a branch that is not a CodeVision revert branch")
    return name


def _headers(token: str) -> dict:
    return {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "CodeVision", "Authorization": f"Bearer {token}"}


def _failure(r: httpx.Response, request: str, login: str | None) -> GitHubError:
    text = ""
    try:
        text = str(r.json().get("message", ""))
    except Exception:  # noqa: BLE001
        pass
    lower = text.lower()
    if r.status_code in (403, 429) and (r.headers.get("x-ratelimit-remaining") == "0" or "retry-after" in r.headers or "rate limit" in lower):
        wait = int(r.headers.get("retry-after") or max(0, int(r.headers.get("x-ratelimit-reset", "0")) - int(time.time())))
        minutes = max(1, round(wait / 60))
        return GitHubError(429, "GitHub rate limit reached", f"GitHub is limiting requests right now. Nothing was changed on GitHub. Try again in about {minutes} minute{'s' * (minutes != 1)}.", request, r.status_code, r.reason_phrase, kind="github-rate")
    if r.status_code == 401:
        return github._error(r, request, login)
    if "archived" in lower:
        return GitHubError(409, "Repository is archived", "This repository is archived on GitHub, so it is read-only. No branch or pull request was created.", request, r.status_code, r.reason_phrase, kind="archived")
    if r.status_code == 403:
        return GitHubError(403, "No permission to write", "GitHub says this account can't write to the repository (or the access it granted CodeVision isn't enough). Nothing was changed. Download the patch instead, or reconnect GitHub.", request, r.status_code, r.reason_phrase, kind="no-write")
    if r.status_code == 404:
        return GitHubError(404, "Not found on GitHub", "GitHub couldn't find the repository, branch or file. It may have been renamed, deleted or made private. Nothing was changed.", request, 404, r.reason_phrase)
    if r.status_code == 409:
        return GitHubError(409, "Conflict on GitHub", "The branch changed while the pull request was being prepared. Nothing was merged. Try again.", request, 409, r.reason_phrase, kind="conflict")
    if r.status_code == 422 and "name already exists" in lower:
        return GitHubError(409, "Repository name taken", "A repository with that name already exists in this account.", request, 422, r.reason_phrase, kind="repo-exists")
    if r.status_code == 422 and "reference already exists" in lower:
        return GitHubError(409, "Branch name already exists", "A branch with that name already exists in the repository.", request, 422, r.reason_phrase, kind="branch-exists")
    if r.status_code == 422 and "reference does not exist" in lower:
        return GitHubError(404, "Not found on GitHub", "GitHub couldn't find that branch. It may already be deleted.", request, 422, r.reason_phrase, kind="ref-missing")
    if r.status_code == 422 and "pull request already exists" in lower:
        return GitHubError(409, "A pull request already exists", "GitHub already has an open pull request for this branch.", request, 422, r.reason_phrase, kind="pr-exists")
    if r.status_code == 422 and "no commits between" in lower:
        return GitHubError(409, "Nothing to propose", "The branch has no changes compared with the default branch.", request, 422, r.reason_phrase, kind="conflict")
    return GitHubError(502, "GitHub didn't respond as expected", f"GitHub returned {r.status_code}. Nothing was merged — try again.", request, r.status_code, r.reason_phrase)


async def _call(method: str, path: str, token: str, login: str | None, body: dict | None = None, params: dict | None = None) -> dict | list:
    request = f"{method} api.github.com{path}"
    try:
        async with httpx.AsyncClient(transport=github.transport, timeout=20, headers=_headers(token)) as client:
            r = await client.request(method, github.API + path, json=body, params=params)
    except httpx.HTTPError:
        raise GitHubError(502, "GitHub didn't respond", "Couldn't reach GitHub. Check the connection and try again. Nothing was changed.", request, 0, "Network error", kind="network") from None
    if r.status_code >= 400:
        raise _failure(r, request, login)
    return r.json() if r.content else {}


def _repo(owner: str, name: str) -> str:
    return f"/repos/{quote(owner)}/{quote(name)}"


async def repo_info(owner: str, name: str, token: str, login: str | None) -> dict:
    return await _call("GET", _repo(owner, name), token, login)  # type: ignore[return-value]


async def branch_head(owner: str, name: str, branch: str, token: str, login: str | None) -> str:
    ref = await _call("GET", f"{_repo(owner, name)}/git/ref/heads/{quote(branch, safe='/')}", token, login)
    return ref["object"]["sha"]  # type: ignore[index,call-overload]


async def file_at(owner: str, name: str, path: str, ref: str, token: str, login: str | None) -> tuple[str, str]:
    """(file text, blob sha) at `ref`. Raises GitHubError if it can't be read as UTF-8 text."""
    data = await _call("GET", f"{_repo(owner, name)}/contents/{quote(path, safe='/')}", token, login, params={"ref": ref})
    if not isinstance(data, dict) or data.get("type") != "file" or data.get("encoding") != "base64" or data.get("size", 0) > MAX_FILE_BYTES:
        raise GitHubError(409, "File can't be changed automatically", "GitHub doesn't return this file as ordinary text (it may be too large). Download the patch instead.", f"GET api.github.com{_repo(owner, name)}/contents", 200, "OK", kind="conflict")
    try:
        return base64.b64decode(data["content"]).decode(), data["sha"]
    except UnicodeDecodeError:
        raise GitHubError(409, "File can't be changed automatically", "This file isn't UTF-8 text. Download the patch instead.", f"GET api.github.com{_repo(owner, name)}/contents", 200, "OK", kind="conflict") from None


async def create_branch(owner: str, name: str, branch: str, default_branch: str, sha: str, token: str, login: str | None) -> None:
    await _call("POST", f"{_repo(owner, name)}/git/refs", token, login, {"ref": f"refs/heads/{_branch(branch, default_branch)}", "sha": sha})


async def commit_file(owner: str, name: str, path: str, branch: str, default_branch: str, text: str, blob_sha: str, message: str, token: str, login: str | None) -> dict:
    """One commit writing `text` to `path` on a fix branch. Returns GitHub's answer (`content.sha` is the file's new blob, for
    the next commit to the same file)."""
    return await _call(
        "PUT", f"{_repo(owner, name)}/contents/{quote(_writable(path), safe='/')}", token, login,
        {"message": message, "content": base64.b64encode(text.encode()).decode(), "sha": blob_sha, "branch": _branch(branch, default_branch)},
    )


async def open_pull_request(owner: str, name: str, branch: str, default_branch: str, title: str, body: str, token: str, login: str | None) -> dict:
    return await _call("POST", f"{_repo(owner, name)}/pulls", token, login, {"title": title, "head": _branch(branch, default_branch), "base": default_branch, "body": body, "maintainer_can_modify": True})  # type: ignore[return-value]


async def delete_branch(owner: str, name: str, branch: str, default_branch: str, token: str, login: str | None) -> None:
    """Best effort: remove a fix branch that was created but never got its pull request."""
    try:
        await _call("DELETE", f"{_repo(owner, name)}/git/refs/heads/{quote(_branch(branch, default_branch), safe='/')}", token, login)
    except GitHubError:
        pass


# ── Reading and undoing a fix's pull request ─────────────────────────────────


async def get_pull(owner: str, name: str, number: int, token: str, login: str | None) -> dict:
    """The pull request as GitHub has it now: state, merged, merge_commit_sha, head/base, node_id."""
    return await _call("GET", f"{_repo(owner, name)}/pulls/{int(number)}", token, login)  # type: ignore[return-value]


async def close_pull(owner: str, name: str, number: int, token: str, login: str | None) -> dict:
    """Close (not merge) a pull request. The caller checks the answer: GitHub's own `state` is what counts."""
    return await _call("PATCH", f"{_repo(owner, name)}/pulls/{int(number)}", token, login, {"state": "closed"})  # type: ignore[return-value]


async def branch_exists(owner: str, name: str, branch: str, token: str, login: str | None) -> bool:
    try:
        await _call("GET", f"{_repo(owner, name)}/git/ref/heads/{quote(branch, safe='/')}", token, login)
    except GitHubError as e:
        if e.http_status == 404:
            return False
        raise
    return True


async def delete_fix_branch(owner: str, name: str, branch: str, default_branch: str, token: str, login: str | None) -> bool:
    """Delete a `codevision/fix-…` branch. True if it was deleted, False if it was already gone. Any branch that does not
    start with the fix prefix (or is the default branch) is refused with ValueError, before GitHub is called."""
    try:
        await _call("DELETE", f"{_repo(owner, name)}/git/refs/heads/{quote(_branch(branch, default_branch), safe='/')}", token, login)
    except GitHubError as e:
        if e.http_status == 404:
            return False
        raise
    return True


REVERT_MUTATION = """
mutation($id: ID!, $title: String, $body: String) {
  revertPullRequest(input: {pullRequestId: $id, title: $title, body: $body}) {
    revertPullRequest { number url headRefName }
  }
}
"""


async def graphql_revert(node_id: str, title: str, body: str, token: str, login: str | None) -> dict:
    """GitHub's own revert of a merged pull request (a new pull request that undoes it). Raises GitHubError with kind
    `revert-conflict` when GitHub says it can't be reverted cleanly, `graphql-unavailable` when the mutation isn't available
    to this token or server; transport and rate-limit failures keep their usual kinds."""
    request = "POST api.github.com/graphql"
    data = await _call("POST", "/graphql", token, login, {"query": REVERT_MUTATION, "variables": {"id": node_id, "title": title, "body": body}})
    errors = data.get("errors") if isinstance(data, dict) else None  # type: ignore[union-attr]
    if errors:
        text = " ".join(str(e.get("message", "")) for e in errors if isinstance(e, dict))
        kind = "revert-conflict" if "conflict" in text.lower() else "graphql-unavailable"
        raise GitHubError(409 if kind == "revert-conflict" else 502, "GitHub could not revert the pull request", "GitHub's own revert is not available for this pull request.", request, 200, "OK", kind=kind)
    node = (((data or {}).get("data") or {}).get("revertPullRequest") or {}).get("revertPullRequest")  # type: ignore[union-attr]
    if not isinstance(node, dict) or not node.get("url"):
        raise GitHubError(502, "GitHub could not revert the pull request", "GitHub's own revert did not return a pull request.", request, 200, "OK", kind="graphql-unavailable")
    return node


async def commit_tree_sha(owner: str, name: str, commit_sha: str, token: str, login: str | None) -> str:
    data = await _call("GET", f"{_repo(owner, name)}/git/commits/{quote(commit_sha, safe='')}", token, login)
    return data["tree"]["sha"]  # type: ignore[index,call-overload]


async def file_mode(owner: str, name: str, tree_sha: str, path: str, token: str, login: str | None) -> str | None:
    """The git mode of `path` in a tree (e.g. 100644), or None when it isn't there or the tree listing was cut short."""
    data = await _call("GET", f"{_repo(owner, name)}/git/trees/{quote(tree_sha, safe='')}", token, login, params={"recursive": "1"})
    if not isinstance(data, dict) or data.get("truncated"):
        return None
    for entry in data.get("tree") or []:
        if entry.get("path") == path and entry.get("type") == "blob":
            return entry.get("mode")
    return None


async def create_revert_branch(owner: str, name: str, branch: str, default_branch: str, text: str, path: str, mode: str, head_sha: str, tree_sha: str, message: str, token: str, login: str | None) -> None:
    """Make `branch` (a codevision/revert-… name) hold one commit on top of `head_sha` that writes `text` to `path`, through
    the git data API: blob → tree → commit → ref. The default branch is never written."""
    _revert_branch(branch, default_branch)
    _writable(path)
    blob = await _call("POST", f"{_repo(owner, name)}/git/blobs", token, login, {"content": base64.b64encode(text.encode()).decode(), "encoding": "base64"})
    tree = await _call("POST", f"{_repo(owner, name)}/git/trees", token, login, {"base_tree": tree_sha, "tree": [{"path": path, "mode": mode, "type": "blob", "sha": blob["sha"]}]})  # type: ignore[index,call-overload]
    commit = await _call("POST", f"{_repo(owner, name)}/git/commits", token, login, {"message": message, "tree": tree["sha"], "parents": [head_sha]})  # type: ignore[index,call-overload]
    await _call("POST", f"{_repo(owner, name)}/git/refs", token, login, {"ref": f"refs/heads/{branch}", "sha": commit["sha"]})  # type: ignore[index,call-overload]


async def open_revert_pull_request(owner: str, name: str, branch: str, default_branch: str, title: str, body: str, token: str, login: str | None) -> dict:
    return await _call("POST", f"{_repo(owner, name)}/pulls", token, login, {"title": title, "head": _revert_branch(branch, default_branch), "base": default_branch, "body": body, "maintainer_can_modify": True})  # type: ignore[return-value]


async def delete_revert_branch(owner: str, name: str, branch: str, default_branch: str, token: str, login: str | None) -> None:
    """Best effort: remove a revert branch that was created but never got its pull request."""
    try:
        await _call("DELETE", f"{_repo(owner, name)}/git/refs/heads/{quote(_revert_branch(branch, default_branch), safe='/')}", token, login)
    except GitHubError:
        pass


# ── One commit with several files (the source control view) ─────────────────


async def commit_files(owner: str, name: str, branch: str, default_branch: str, head_sha: str, files: dict[str, str], message: str, token: str, login: str | None) -> str:
    """Create `branch` (a codevision/fix-* name, never the default branch) holding ONE commit on top of `head_sha` that writes
    every file in `files` ({path: text}), through the git data API: a blob per file, one tree on the head's tree, one commit,
    then the ref. Existing files keep their mode. Returns the commit sha. Nothing is written to the default branch."""
    _branch(branch, default_branch)
    for path in files:
        _writable(path)
    tree_sha = await commit_tree_sha(owner, name, head_sha, token, login)
    listing = await _call("GET", f"{_repo(owner, name)}/git/trees/{quote(tree_sha, safe='')}", token, login, params={"recursive": "1"})
    modes = {e.get("path"): e.get("mode") for e in (listing.get("tree") or []) if isinstance(e, dict) and e.get("type") == "blob"} if isinstance(listing, dict) else {}
    entries = []
    for path, text in files.items():
        blob = await _call("POST", f"{_repo(owner, name)}/git/blobs", token, login, {"content": base64.b64encode(text.encode()).decode(), "encoding": "base64"})
        entries.append({"path": path, "mode": modes.get(path) or "100644", "type": "blob", "sha": blob["sha"]})  # type: ignore[index,call-overload]
    tree = await _call("POST", f"{_repo(owner, name)}/git/trees", token, login, {"base_tree": tree_sha, "tree": entries})
    commit = await _call("POST", f"{_repo(owner, name)}/git/commits", token, login, {"message": message, "tree": tree["sha"], "parents": [head_sha]})  # type: ignore[index,call-overload]
    await _call("POST", f"{_repo(owner, name)}/git/refs", token, login, {"ref": f"refs/heads/{branch}", "sha": commit["sha"]})  # type: ignore[index,call-overload]
    return commit["sha"]  # type: ignore[index,call-overload]
