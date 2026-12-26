"""Watching a branch head, so the workbench can follow GitHub without anyone pressing Refresh.

A browser tells the API over its /ws/queue socket which repository and branch it shows and whether the tab is visible. While at least one
visible tab shows a branch, ONE task per (user, repository, branch) asks GitHub for the head every few seconds, with the ETag the last
answer gave: an unchanged branch is GitHub's free 304 and costs no rate limit. When the head moves, or the state changes (rate limited,
GitHub needs reconnecting, offline), one `head` event goes to the user's channel and every tab hears it. A hidden tab stops counting; when
no visible tab is left the task ends, and a tab that comes back is checked once, immediately.

Kind to GitHub: below 10 % of the rate limit left the pace drops to a quarter; at 0 nothing is asked until the reset time (Retry-After is
honoured too); a failure doubles the wait, up to 16 times the pace. Jittered, so tabs and users do not line up. The token never leaves
app.freshness: an event carries commit ids (7 characters), a branch, a state and a time, nothing else.

State is in this process; with more than one API process each would poll (move it to Redis then)."""

import asyncio
import contextlib
import logging
import random
import time
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime

from app import events, freshness
from app.config import settings
from app.db import SessionLocal
from app.github import GitHubError
from app.models import Repository, User

log = logging.getLogger("codevision.headwatch")  # never a token, a URL or a branch's content
Key = tuple[uuid.UUID, uuid.UUID, str]  # (user, repository, branch)
LOW = 0.10  # the share of the rate limit left under which the pace drops
SLOW_BY = 4
MAX_BACKOFF = 4  # 2 ** 4 = 16 times the pace
BURST = (2.0, 2.0, 4.0)  # after a CodeVision action: checks at 2, 4 and 8 seconds (the first, at 1 second, is the action's own)


def poll_seconds() -> float:
    return min(30.0, max(2.0, settings.head_poll_seconds))


def next_delay(base: float, remaining: int | None, limit: int | None, retry_at: float | None, now: float, jitter: float, failures: int = 0) -> float:
    """Seconds to the next check: the reset time when GitHub said to wait, else the pace (slower when the limit is nearly used, and
    after failures), spread by `jitter` (a fraction, -0.2 to 0.2)."""
    if retry_at is not None and retry_at > now:
        return retry_at - now + 1.0
    delay = base * (2 ** min(failures, MAX_BACKOFF))
    if remaining is not None and limit and remaining < LOW * limit:
        delay *= SLOW_BY
    return max(1.0, delay * (1 + jitter))


def event(repo_id: uuid.UUID, branch: str, *, remote: str | None = None, displayed: str | None = None, state: str = "ok", retry_at: float | None = None, changed: bool = False) -> dict:
    """The one `head` event the browser hears. `state`: ok | rate_limited | reconnect | offline."""
    return {
        "type": "head", "repoId": str(repo_id), "branch": branch, "remote": remote[:7] if remote else None, "displayed": displayed[:7] if displayed else None,
        "state": state, "retryAt": datetime.fromtimestamp(retry_at, UTC).isoformat().replace("+00:00", "Z") if retry_at else None, "changed": changed,
    }


@dataclass
class Last:
    """What was last known and said about one (user, repository, branch)."""

    sha: str | None = None
    state: str | None = None
    remaining: int | None = None
    limit: int | None = None
    retry_at: float | None = None
    failures: int = 0


_last: dict[Key, Last] = {}


async def check(key: Key) -> dict | None:
    """Ask GitHub about this branch now. Returns the event, and publishes it when the head moved or the state changed (or this is the
    first answer). None when the repository or the user is gone."""
    user_id, repo_id, branch = key
    last = _last.setdefault(key, Last())
    async with SessionLocal() as db:
        user, repo = await db.get(User, user_id), await db.get(Repository, repo_id)
        if user is None or repo is None or repo.user_id != user.id:
            return None
        head, state, retry_at, meta = None, "ok", None, {}
        if (until := freshness._limited.get(user.id, 0)) > time.time():
            state, retry_at = "rate_limited", until
        else:
            try:
                head = await freshness.branch_head(user, repo, branch, meta)
                last.failures = 0
                if meta.get("remaining") == 0 and meta.get("reset"):  # the last request that was allowed: nothing more until the reset
                    state, retry_at = "rate_limited", float(meta["reset"])
                    freshness._limited[user.id] = retry_at
            except freshness._Limited as e:
                freshness._limited[user.id] = e.until
                state, retry_at = "rate_limited", e.until
            except GitHubError as e:
                state = "reconnect" if e.detail.get("kind") == "github-auth" else "offline"
                last.failures += 1
    last.remaining, last.limit, last.retry_at = meta.get("remaining", last.remaining), meta.get("limit", last.limit), retry_at
    changed = bool(head and last.sha and head != last.sha)
    out = event(repo_id, branch, remote=head or last.sha, state=state, retry_at=retry_at, changed=changed)
    if changed or state != last.state or last.state is None:
        await events.publish(user_id, out)
    if head:
        last.sha = head
    last.state = state
    return out


async def check_now(user_id: uuid.UUID, repo_id: uuid.UUID, branch: str) -> dict | None:
    return await check((user_id, repo_id, branch))


# ── Which tabs want which branch ─────────────────────────────────────────────


@dataclass(eq=False)
class Sock:
    user_id: uuid.UUID
    key: Key | None = None
    visible: bool = True


@dataclass
class Watch:
    task: asyncio.Task | None = None
    socks: set = field(default_factory=set)


_watches: dict[Key, Watch] = {}
_bursts: dict[Key, asyncio.Task] = {}


async def _run(key: Key) -> None:
    last = _last.setdefault(key, Last())
    while True:
        try:
            await check(key)
        except Exception as e:  # noqa: BLE001 - a poll that failed never ends the watch
            log.warning("head check failed: %s", type(e).__name__)
            last.failures += 1
        await asyncio.sleep(next_delay(poll_seconds(), last.remaining, last.limit, last.retry_at, time.time(), random.uniform(-0.2, 0.2), last.failures))


def _reconcile(key: Key) -> None:
    """Start the one task for this key when a visible tab wants it, and end it when none does."""
    watch = _watches.setdefault(key, Watch())
    visible = [s for s in watch.socks if s.visible]
    if visible and watch.task is None:
        watch.task = asyncio.get_running_loop().create_task(_run(key))
    elif not visible and watch.task is not None:
        watch.task.cancel()
        watch.task = None
    if not watch.socks and watch.task is None:
        _watches.pop(key, None)
        _last.pop(key, None)


def watch(sock: Sock, repo_id: uuid.UUID, branch: str, visible: bool) -> None:
    """This tab shows `branch` of the repository (and whether it is visible)."""
    old = sock.key
    sock.key, sock.visible = (sock.user_id, repo_id, branch), visible
    if old and old != sock.key and old in _watches:
        _watches[old].socks.discard(sock)
        _reconcile(old)
    _watches.setdefault(sock.key, Watch()).socks.add(sock)
    _reconcile(sock.key)


def set_visible(sock: Sock, visible: bool) -> None:
    """The tab was hidden or shown. Shown: one check at once, never a burst."""
    was, sock.visible = sock.visible, visible
    if sock.key is None:
        return
    _reconcile(sock.key)
    if visible and not was:
        task = asyncio.get_running_loop().create_task(check(sock.key))
        task.add_done_callback(lambda t: t.cancelled() or t.exception())


def drop(sock: Sock) -> None:
    """The socket closed."""
    if sock.key and sock.key in _watches:
        _watches[sock.key].socks.discard(sock)
        _reconcile(sock.key)
    sock.key = None


def burst(user_id: uuid.UUID, repo_id: uuid.UUID, branch: str) -> None:
    """After a CodeVision action that can change GitHub: checks at 2, 4 and 8 seconds, then the normal pace. One burst per branch at a time."""
    key = (user_id, repo_id, branch)
    if (old := _bursts.get(key)) and not old.done():
        return

    async def go() -> None:
        for wait in BURST:
            await asyncio.sleep(wait)
            await check(key)

    _bursts[key] = asyncio.get_running_loop().create_task(go())
    _bursts[key].add_done_callback(lambda t: (t.cancelled() or t.exception(), _bursts.pop(key, None)))


async def stop_all() -> None:
    """Shutdown: end every task."""
    tasks = [w.task for w in _watches.values() if w.task] + list(_bursts.values())
    for t in tasks:
        t.cancel()
    for t in tasks:
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await t
    _watches.clear()
    _bursts.clear()
    _last.clear()
