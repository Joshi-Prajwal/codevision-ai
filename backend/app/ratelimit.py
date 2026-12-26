"""The central rate limiter: a sliding window in Redis, one budget per kind of request.

`hit` counts one request and says how long to wait when the budget is spent; `Middleware` applies the budgets to every HTTP
route, per session and per address, and answers 429 with Retry-After. An address alone can't be bypassed by sending a new
cookie each time, and a session alone can't be spread over addresses, so both are counted.

The address is the peer's, unless the peer is a proxy listed in TRUSTED_PROXIES: only then X-Forwarded-For is read, from the
right, and the first address that isn't a trusted proxy counts. A client can't spoof it by sending the header itself.

When Redis can't be reached, what costs money, writes or signs in is refused (503), and only plain reads go on (logged)."""

import asyncio
import hashlib
import ipaddress
import logging
import re
import secrets
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass

from fastapi import HTTPException
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from app import events
from app.config import settings

log = logging.getLogger("codevision.ratelimit")
BUSY = "That's a lot of requests in a short time. Wait a moment and try again."
DOWN = "This can't be done right now. Try again in a moment."
clock = time.time  # (tests pin it)
CHECK_SECONDS = 5  # a limiter that hangs counts as a limiter that is down. Longer than a first connection takes (socket_connect_timeout)


@dataclass(frozen=True)
class Budget:
    per_session: int  # requests per window, per signed-in session (0: only the address counts)
    per_address: int
    window: int = 60  # seconds
    protected: bool = True  # refused when Redis is unavailable


BUDGETS = {
    "auth": Budget(0, 20),  # sign-in, connect and OAuth callbacks
    "scan": Budget(6, 30),  # starting, resuming or updating a scan
    "assistant": Budget(20, 60),  # every request that asks a model
    "search": Budget(30, 120),  # each search starts a process
    "sync": Budget(12, 60),  # asks GitHub and re-clones
    "export": Budget(10, 40),  # exports, reports and PDFs
    "feedback": Budget(10, 30),
    "preview": Budget(30, 120),  # previews call GitHub
    "write": Budget(120, 600),
    "read": Budget(600, 1800, protected=False),
}

_ID = r"[0-9a-fA-F-]{36}"
_RULES: list[tuple[re.Pattern, set[str], str]] = [
    (re.compile(r"^/auth/(?:github|google)/(?:login|connect|callback)$"), {"GET"}, "auth"),
    (re.compile(rf"^/(?:scans|repos|scans/{_ID}/resume|repos/{_ID}/rescan|repos/{_ID}/update)$"), {"POST"}, "scan"),
    (re.compile(rf"^/agent/sessions/{_ID}/messages$"), {"POST"}, "assistant"),
    (re.compile(rf"^/(?:findings/{_ID}/(?:explain|fix|chat|recheck)|repos/{_ID}/chat|fixes/{_ID}/regenerate)$"), {"POST"}, "assistant"),
    (re.compile(rf"^/repos/{_ID}/search$"), {"POST"}, "search"),
    (re.compile(rf"^/repos/{_ID}/(?:sync|head/check|fixes/refresh)$"), {"POST"}, "sync"),
    (re.compile(rf"^/(?:account/export|scans/{_ID}/export|repos/{_ID}/export|reports/{_ID}/pdf)$"), {"GET"}, "export"),
    (re.compile(rf"^/repos/{_ID}/reports$"), {"POST"}, "export"),
    (re.compile(r"^/feedback$"), {"POST"}, "feedback"),
    (re.compile(r"^/repos/preview$"), {"POST"}, "preview"),
]
EXEMPT = {"/healthz", "/health/live"}  # what a load balancer calls: no cookie, no budget


def bucket_of(method: str, path: str) -> str:
    for pattern, methods, name in _RULES:
        if method in methods and pattern.match(path):
            return name
    return "read" if method in ("GET", "HEAD", "OPTIONS") else "write"


async def hit(redis, key: str, limit: int, window: int, now: Callable[[], float] = time.time) -> int | None:
    """Count one request against `limit` per `window` seconds. None: allowed. Otherwise the seconds to wait."""
    at = now()
    member = f"{at}:{secrets.token_hex(4)}"
    async with redis.pipeline(transaction=True) as pipe:
        pipe.zremrangebyscore(key, 0, at - window)
        pipe.zadd(key, {member: at})
        pipe.zcard(key)
        pipe.zrange(key, 0, 0, withscores=True)
        pipe.expire(key, window + 1)
        _, _, count, oldest, _ = await pipe.execute()
    if count <= limit:
        return None
    await redis.zrem(key, member)  # a refused request doesn't push the window on
    return max(1, int(oldest[0][1] + window - at) + 1) if oldest else window


def _networks() -> list:
    return [ipaddress.ip_network(part.strip(), strict=False) for part in settings.trusted_proxies.split(",") if part.strip()]


def _trusted(address: str, networks: list) -> bool:
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return False
    return any(ip in net for net in networks)


def client_address(peer: str | None, forwarded: str | None) -> str:
    """The address a request is counted against. X-Forwarded-For counts only when the peer is a configured proxy."""
    peer = peer or "unknown"
    networks = _networks()
    if not forwarded or not _trusted(peer, networks):
        return peer
    for candidate in reversed([p.strip() for p in forwarded.split(",") if p.strip()]):
        if not _trusted(candidate, networks):
            try:
                return str(ipaddress.ip_address(candidate))
            except ValueError:
                return peer  # garbage in the header: the proxy itself is what is known
    return peer


def address_of(scope: Scope) -> str:
    forwarded = next((v.decode("latin-1") for k, v in scope.get("headers", []) if k == b"x-forwarded-for"), None)
    client = scope.get("client")
    return client_address(client[0] if client else None, forwarded)


def session_key(cookie_header: str | None) -> str | None:
    """A hash of the session cookie (never the cookie itself): valid or not, it names who is being counted."""
    if not cookie_header:
        return None
    match = re.search(r"(?:^|;\s*)(?:__Host-)?cv_session=([^;]+)", cookie_header)
    return hashlib.sha256(match[1].encode()).hexdigest()[:32] if match else None


async def check(redis, name: str, session: str | None, address: str, now: Callable[[], float] = time.time) -> int | None:
    """The seconds to wait when either budget of this kind of request is spent."""
    budget = BUDGETS[name]
    scale = settings.rate_limit_scale
    if session and budget.per_session:
        wait = await hit(redis, f"cv:rl:{name}:s:{session}", max(1, int(budget.per_session * scale)), budget.window, now)
        if wait:
            return wait
    return await hit(redis, f"cv:rl:{name}:a:{address}", max(1, int(budget.per_address * scale)), budget.window, now)


class Middleware:
    """Applies the budgets to every HTTP request before any route runs."""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not settings.rate_limit_enabled or scope["path"] in EXEMPT:
            return await self.app(scope, receive, send)
        name = bucket_of(scope["method"], scope["path"])
        cookie = next((v.decode("latin-1") for k, v in scope.get("headers", []) if k == b"cookie"), None)
        try:
            if events.client is None:
                raise ConnectionError("no Redis client")
            wait = await asyncio.wait_for(check(events.client, name, session_key(cookie), address_of(scope)), CHECK_SECONDS)
        except Exception as e:  # noqa: BLE001 - any failure of the limiter is "can't tell": fail closed where it matters
            log.warning("rate limiter unavailable for a %s request (%s)", name, type(e).__name__)
            if BUDGETS[name].protected:
                return await JSONResponse({"detail": DOWN}, status_code=503, headers={"Retry-After": "30"})(scope, receive, send)
            wait = None
        if wait:
            log.warning("rate limit reached: %s", name)
            return await JSONResponse({"detail": BUSY}, status_code=429, headers={"Retry-After": str(wait)})(scope, receive, send)
        await self.app(scope, receive, send)


async def limit(user_id: uuid.UUID, bucket: str, per_minute: int) -> None:
    """A per-account budget for one kind of request (costly single routes, on top of the middleware's). Always on: RATE_LIMIT_ENABLED
    is only about the middleware. Fails closed."""
    try:
        if events.client is None:
            raise ConnectionError("no Redis client")
        wait = await asyncio.wait_for(hit(events.client, f"cv:rl:user:{bucket}:{user_id}", per_minute, 60, clock), CHECK_SECONDS)
    except Exception:  # noqa: BLE001
        log.warning("rate limiter unavailable for %s", bucket)
        raise HTTPException(503, DOWN, headers={"Retry-After": "30"}) from None
    if wait:
        raise HTTPException(429, BUSY, headers={"Retry-After": str(wait)})


# ── Live connections ──────────────────────────────────────────────────────────

MAX_SOCKETS_PER_USER = 8
MAX_SOCKETS_PER_ADDRESS = 24
SOCKET_LEASE = 150  # seconds: a socket's slot lapses by itself if its process dies; a live one renews it


async def socket_slot(redis, user_id: uuid.UUID, address: str, now: Callable[[], float] = time.time) -> str | None:
    """A slot for one more live socket, or None when this account or address has its maximum."""
    slot = secrets.token_hex(8)
    at = now()
    for key, cap in ((f"cv:ws:u:{user_id}", MAX_SOCKETS_PER_USER), (f"cv:ws:a:{address}", MAX_SOCKETS_PER_ADDRESS)):
        await redis.zremrangebyscore(key, 0, at)
        if await redis.zcard(key) >= cap:
            await release_slot(redis, user_id, address, slot)
            return None
        await redis.zadd(key, {slot: at + SOCKET_LEASE})
        await redis.expire(key, SOCKET_LEASE * 2)
    return slot


async def renew_slot(redis, user_id: uuid.UUID, address: str, slot: str, now: Callable[[], float] = time.time) -> None:
    at = now()
    for key in (f"cv:ws:u:{user_id}", f"cv:ws:a:{address}"):
        await redis.zadd(key, {slot: at + SOCKET_LEASE})
        await redis.expire(key, SOCKET_LEASE * 2)


async def release_slot(redis, user_id: uuid.UUID, address: str, slot: str) -> None:
    await redis.zrem(f"cv:ws:u:{user_id}", slot)
    await redis.zrem(f"cv:ws:a:{address}", slot)
