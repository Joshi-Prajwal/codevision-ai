"""GitHub reads and the few non-branch writes of the GitHub workbench (pull requests panel, blame, branches, issues, review
comments, code scanning uploads), with every failure turned into an honest message the UI shows as-is.

All calls go to api.github.com with the signed-in user's own token (never logged). Each failure is a GitHubError with a
`kind` the UI keys on: `github-rate` (with `resetAt`), `github-auth` (revoked token: reconnect), `scope` (the token lacks a
permission: reconnect, and `feature` names which), `not-found`, `disabled` (e.g. issues turned off), `conflict`,
`no-permission`, `network`. Answers that never change (a commit's blame or diff) are cached per commit in this process."""

import time
from datetime import UTC, datetime
from urllib.parse import quote

import httpx

from app import github
from app.github import GitHubError
from app.models import Repository, User

# ponytail: per-process caches keyed by immutable commit shas; move to Redis when the API runs more than one process.
_cache: dict[tuple, object] = {}
_CACHE_MAX = 2000
_limited: dict[str, float] = {}  # token hash prefix -> epoch seconds GitHub said to wait until


def repo_path(repo: Repository) -> str:
    return f"/repos/{quote(repo.owner)}/{quote(repo.name)}"


def granted(user: User) -> set[str]:
    return {s for s in (user.github_scopes or "").replace(" ", "").split(",") if s}


def _key(token: str | None) -> str:
    return (token or "anonymous")[-8:]


def _reset_text(until: float) -> str:
    return datetime.fromtimestamp(until, UTC).isoformat()


def _rate(request: str, until: float, status: int, reason: str) -> GitHubError:
    minutes = max(1, round((until - time.time()) / 60))
    e = GitHubError(429, "GitHub rate limit reached", f"GitHub is limiting requests right now, so this can't be shown. Try again in about {minutes} minute{'s' * (minutes != 1)}.", request, status, reason, kind="github-rate")
    e.detail["resetAt"] = _reset_text(until)
    return e


def _failure(r: httpx.Response, request: str, login: str | None, feature: str | None) -> GitHubError:
    try:
        text = str(r.json().get("message", ""))
    except Exception:  # noqa: BLE001
        text = ""
    lower = text.lower()
    if r.status_code in (403, 429) and (r.headers.get("x-ratelimit-remaining") == "0" or "retry-after" in r.headers or "rate limit" in lower):
        wait = r.headers.get("retry-after")
        until = time.time() + int(wait) if wait and wait.isdigit() else float(r.headers.get("x-ratelimit-reset") or time.time() + 60)
        return _rate(request, until, r.status_code, r.reason_phrase)
    if r.status_code == 401:
        return github._error(r, request, login)
    if r.status_code == 410 or "disabled" in lower:
        return GitHubError(409, "Turned off on GitHub", "This feature is turned off for the repository on GitHub (for example, issues are disabled). Nothing was created.", request, r.status_code, r.reason_phrase, kind="disabled")
    if r.status_code == 403:
        needs = r.headers.get("x-accepted-oauth-scopes", "")
        has = r.headers.get("x-oauth-scopes", "")
        github._diagnose(r, request, login)
        if needs and not set(needs.replace(" ", "").split(",")) & set(has.replace(" ", "").split(",")):
            e = GitHubError(403, "GitHub permission needed", "Your GitHub connection doesn't include the permission this needs. Reconnect GitHub to grant it; CodeVision explains it first.", request, 403, r.reason_phrase, kind="scope")
            e.detail["feature"] = feature
            return e
        if "advanced security" in lower or "code scanning" in lower:
            return GitHubError(403, "Code scanning isn't available", "GitHub says code scanning isn't enabled for this repository (private repositories need GitHub Advanced Security). Nothing was uploaded.", request, 403, r.reason_phrase, kind="disabled")
        return GitHubError(403, "Not permitted on GitHub", "GitHub says this account isn't allowed to do this in the repository. Nothing was changed.", request, 403, r.reason_phrase, kind="no-permission")
    if r.status_code == 404:
        return GitHubError(404, "Not found on GitHub", "GitHub couldn't find it. It may have been renamed or deleted, or it's private and your connection can't see it.", request, 404, r.reason_phrase, kind="not-found")
    if r.status_code in (409, 422):
        return GitHubError(409, "GitHub refused it", f"GitHub refused the request: {github._github_message(r) or 'conflict'}. Nothing was changed.", request, r.status_code, r.reason_phrase, kind="conflict")
    return GitHubError(502, "GitHub didn't respond as expected", f"GitHub returned {r.status_code}. Nothing was changed. Try again.", request, r.status_code, r.reason_phrase)


async def call(method: str, path: str, token: str | None, login: str | None, body: dict | None = None, params: dict | None = None, pages: int = 1, feature: str | None = None) -> dict | list:
    """One REST call (GET lists follow `Link: rel=next` up to `pages`). Refuses at once while GitHub's rate limit for this
    token is known to be spent, instead of spending another request on a refusal."""
    request = f"{method} api.github.com{path}"
    if (until := _limited.get(_key(token), 0)) > time.time():
        raise _rate(request, until, 403, "rate limited")
    headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "CodeVision"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    url: str | None = github.API + path
    items: list = []
    async with httpx.AsyncClient(transport=github.transport, timeout=20, headers=headers) as client:
        for _ in range(pages):
            try:
                r = await client.request(method, url, json=body, params=params)
            except httpx.HTTPError:
                raise GitHubError(502, "GitHub didn't respond", "Couldn't reach GitHub. Check the connection and try again. Nothing was changed.", request, 0, "Network error", kind="network") from None
            if r.status_code >= 400:
                e = _failure(r, request, login, feature)
                if e.detail["kind"] == "github-rate":
                    _limited[_key(token)] = datetime.fromisoformat(e.detail["resetAt"]).timestamp()
                raise e
            data = r.json() if r.content else {}
            if not isinstance(data, list):
                return data
            items += data
            url, params = r.links.get("next", {}).get("url"), None
            if not url:
                break
    return items


async def graphql(query: str, variables: dict, token: str | None, login: str | None, feature: str | None = None) -> dict:
    """A GraphQL query (needs a token: GitHub has no anonymous GraphQL). Rate limits and errors become GitHubErrors."""
    request = "POST api.github.com/graphql"
    if not token:
        raise GitHubError(403, "Connect GitHub", "This needs GitHub connected. Connect GitHub in Settings to see it.", request, 401, "No token", kind="github-auth")
    data = await call("POST", "/graphql", token, login, {"query": query, "variables": variables}, feature=feature)
    errors = data.get("errors") if isinstance(data, dict) else None
    if errors:
        types = {str(e.get("type", "")) for e in errors if isinstance(e, dict)}
        if "RATE_LIMITED" in types:
            until = time.time() + 60
            _limited[_key(token)] = until
            raise _rate(request, until, 200, "RATE_LIMITED")
        if "NOT_FOUND" in types:
            raise GitHubError(404, "Not found on GitHub", "GitHub couldn't find it. It may have been renamed or deleted, or your connection can't see it.", request, 200, "NOT_FOUND", kind="not-found")
        if "INSUFFICIENT_SCOPES" in types or "FORBIDDEN" in types:
            e = GitHubError(403, "GitHub permission needed", "Your GitHub connection doesn't include the permission this needs. Reconnect GitHub to grant it.", request, 200, "FORBIDDEN", kind="scope")
            e.detail["feature"] = feature
            raise e
        raise GitHubError(502, "GitHub couldn't answer", "GitHub couldn't answer this right now (it can time out on very large files or histories). Try again later.", request, 200, "GraphQL error", kind="unavailable")
    return (data or {}).get("data") or {}


def cached(key: tuple) -> object | None:
    return _cache.get(key)


def remember(key: tuple, value: object) -> object:
    if len(_cache) >= _CACHE_MAX:
        _cache.pop(next(iter(_cache)))
    _cache[key] = value
    return value
