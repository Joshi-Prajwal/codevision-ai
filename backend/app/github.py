"""GitHub REST calls, with errors turned into messages the UI can show as-is.

Calls use the signed-in user's own token when they have linked GitHub (5,000 requests/hour),
otherwise GitHub's anonymous limit (60/hour per server IP). Tokens only ever go to api.github.com."""

import logging
import re
import time
from urllib.parse import urlsplit

import httpx

log = logging.getLogger("codevision.github")
API = "https://api.github.com"
# Tests swap this for httpx.MockTransport.
transport: httpx.AsyncBaseTransport | None = None

OWNER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,38}$")
NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")
HINT = "github.com/owner/repo"


class GitHubError(Exception):
    """A GitHub failure, as the ApiErrorInfo shape the frontend renders (lib/errors.ts)."""

    def __init__(self, http_status: int, title: str, message: str, request: str, status: int, status_text: str, kind: str = "server", login: str | None = None):
        super().__init__(message)
        self.http_status = http_status
        self.detail = {"kind": kind, "title": title, "message": message, "request": request, "status": status, "statusText": status_text}
        if login:
            self.detail["login"] = login


def parse_repo_url(raw: str) -> tuple[str, str]:
    """Server-side twin of frontend/src/lib/repoUrl.ts. Returns (owner, name) or raises ValueError(message)."""
    raw = raw.strip()
    if not raw:
        raise ValueError(f"Enter a GitHub URL like {HINT}.")
    if ssh := re.fullmatch(r"git@([^:]+):(.+)", raw):
        host, path, credentials = ssh[1].lower(), ssh[2], False
    else:
        if re.search(r"\s", raw):
            raise ValueError(f"URLs can't contain spaces. Use {HINT}.")
        url = urlsplit(raw if re.match(r"^[a-z][a-z0-9+.-]*://", raw, re.I) else f"https://{raw}")
        if url.scheme.lower() not in ("http", "https", "ssh", "git"):
            raise ValueError(f"Use an https:// link like {HINT}.")
        try:
            host = (url.hostname or "").lower().removeprefix("www.")
            url.port  # noqa: B018 — raises on a malformed port
        except ValueError:
            raise ValueError(f"That isn't a valid URL. Use a repository link like {HINT}.") from None
        if "." not in host:
            raise ValueError(f"Paste the full repository link: {HINT}.")
        path, credentials = url.path, bool(url.username or url.password)
    if host != "github.com":
        raise ValueError(f"Only GitHub repositories can be pasted — {host} isn't supported. Use {HINT}.")
    if credentials:
        raise ValueError(f"Remove the credentials from the link — pasted repositories must be public. Use {HINT}.")
    parts = [p for p in re.sub(r"\.git$", "", path, flags=re.I).split("/") if p]
    if not parts:
        raise ValueError(f"Add the owner and repository: {HINT}.")
    owner = parts[0]
    if not OWNER.fullmatch(owner):
        raise ValueError(f"“{owner}” isn't a valid GitHub owner. Use {HINT}.")
    if len(parts) < 2:
        raise ValueError(f"This links to an organization, not a repository. Add the repo name: {HINT}")
    name = re.sub(r"\.git$", "", parts[1], flags=re.I)
    if not NAME.fullmatch(name) or name in (".", ".."):
        raise ValueError(f"“{name}” isn't a valid repository name. Use {HINT}.")
    return owner, name


_TOKENISH = re.compile(r"\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]+")


def _github_message(r: httpx.Response) -> str:
    try:
        message = str(r.json().get("message") or "")
    except ValueError:
        message = r.text
    return _TOKENISH.sub(r"\1[redacted]", " ".join(message.split()))[:160]


def _diagnose(r: httpx.Response, request: str, login: str | None) -> None:
    """Enough to tell a revoked token (401) from a missing scope (403 with the scopes GitHub wanted) or a lost repository
    permission: status, GitHub's own message, its request id, the endpoint and the scope headers. Never the token."""
    log.warning(
        "GitHub %s on %s for @%s: %r (request id %s, token scopes %r, endpoint needs %r)",
        r.status_code, request, login or "-", _github_message(r), r.headers.get("x-github-request-id", "-"),
        r.headers.get("x-oauth-scopes"), r.headers.get("x-accepted-oauth-scopes"),
    )


def _error(r: httpx.Response, request: str, login: str | None) -> GitHubError:
    if r.status_code in (401, 403):
        _diagnose(r, request, login)
    if r.status_code in (403, 429) and (r.headers.get("x-ratelimit-remaining") == "0" or "retry-after" in r.headers):
        wait = int(r.headers.get("retry-after") or max(0, int(r.headers.get("x-ratelimit-reset", "0")) - int(time.time())))
        minutes = max(1, round(wait / 60))
        return GitHubError(429, "GitHub rate limit reached", f"GitHub is limiting requests right now. Try again in about {minutes} minute{'s' * (minutes != 1)}.", request, r.status_code, r.reason_phrase)
    if r.status_code == 401:
        who = f" for @{login}" if login else ""
        return GitHubError(
            502, "Couldn't connect to GitHub",
            f"GitHub rejected the access token{who}. It was likely revoked or expired. Reconnect to grant access again. Your repositories and scan history are kept.",
            request, 401, r.reason_phrase, kind="github-auth", login=login,
        )
    if r.status_code == 404:
        return GitHubError(404, "Not found on GitHub", "GitHub couldn't find that.", request, 404, r.reason_phrase)
    return GitHubError(502, "GitHub didn't respond as expected", f"GitHub returned {r.status_code}. Nothing was changed — try again.", request, r.status_code, r.reason_phrase)


async def get(path: str, token: str | None, login: str | None = None, params: dict | None = None, pages: int = 1) -> list | dict:
    """GET api.github.com{path}. With pages > 1, follows `Link: rel=next` and concatenates list pages."""
    headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "CodeVision"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = f"GET api.github.com{path}"
    url: str | None = API + path
    items: list = []
    async with httpx.AsyncClient(transport=transport, timeout=15, headers=headers) as client:
        for _ in range(pages):
            try:
                r = await client.get(url, params=params)
            except httpx.HTTPError:
                raise GitHubError(502, "GitHub didn't respond", "Couldn't reach GitHub. Check the connection and try again.", request, 0, "Network error") from None
            if r.status_code != 200:
                raise _error(r, request, login)
            data = r.json()
            if not isinstance(data, list):
                return data
            items += data
            url, params = r.links.get("next", {}).get("url"), None  # the next URL already carries the query
            if not url:
                break
    return items


async def get_public(path: str, token: str | None, login: str | None = None, **kw) -> list | dict:
    """GET for data any visitor may read (a public repository): with the user's token for its higher rate limit, and again
    without it when GitHub rejects the token, so a revoked token never blocks public data."""
    try:
        return await get(path, token, login, **kw)
    except GitHubError as e:
        if not token or e.detail["kind"] != "github-auth":
            raise
        return await get(path, None, login, **kw)


# ── Paste-Any-Repo preview ───────────────────────────────────
# ponytail: per-process cache; move to Redis when the API runs more than one process.
_previews: dict[str, tuple[float, dict]] = {}
PREVIEW_TTL = 600


async def repo_preview(owner: str, name: str, token: str | None) -> dict:
    """Card data for a public repository (the RepoPreview shape). Raises GitHubError with a user-facing message."""
    key = f"{owner}/{name}".lower()
    if (hit := _previews.get(key)) and hit[0] > time.monotonic():
        return hit[1]
    try:
        repo = await get_public(f"/repos/{owner}/{name}", token)
    except GitHubError as e:
        if e.http_status == 404:
            raise GitHubError(404, "Repository not found", f"GitHub has no public repository at github.com/{owner}/{name}. Check the owner and name — it may be private or deleted.", e.detail["request"], 404, "Not Found") from None
        raise
    if repo["private"]:
        raise GitHubError(403, "Private repository", "This repository is private — pasted URLs only work for public repos. Add it from My Repos instead.", f"GET api.github.com/repos/{owner}/{name}", 200, "OK")
    owner, name, branch = repo["owner"]["login"], repo["name"], repo["default_branch"]
    branches = [b["name"] for b in await get_public(f"/repos/{owner}/{name}/branches", token, params={"per_page": 100}, pages=3)]
    if not branches:
        raise GitHubError(409, "Empty repository", f"github.com/{owner}/{name} has no commits yet — there's nothing to scan.", f"GET api.github.com/repos/{owner}/{name}/branches", 200, "OK")
    commit = await get_public(f"/repos/{owner}/{name}/commits/{branch}", token)
    lic = repo.get("license") or {}
    preview = {
        "url": f"https://github.com/{owner}/{name}",
        "owner": owner,
        "name": name,
        "description": repo.get("description") or "",
        "language": repo.get("language") or "Other",
        "stars": repo["stargazers_count"],
        "forks": repo["forks_count"],
        "sizeKb": repo["size"],
        "defaultBranch": branch,
        "branches": [branch] + [b for b in branches if b != branch],
        "license": None if lic.get("spdx_id") in (None, "NOASSERTION") else lic["spdx_id"],
        "isPrivate": False,
        "latestCommit": {"sha": commit["sha"][:7], "date": commit["commit"]["committer"]["date"]},
    }
    if len(_previews) > 500:
        _previews.clear()
    _previews[key] = (time.monotonic() + PREVIEW_TTL, preview)
    return preview

