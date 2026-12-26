"""The local model server, as the rest of the app sees it: is it set up, does it answer, how much context has it, can it run
tools, and one request at a time.

Configured from the environment only (app/providers.py loads it; a public host is refused there). What leaves this module
for the UI is plain states: never the server's address or the model's name.

    status()   not_configured | unreachable | connected, with latency and a context tier. One GET of the model list, remembered
               CACHE seconds in this process. It never runs a completion.
    test()     the explicit "Test connection": one tiny completion, offering a tool. Reports works, works without tools or a
               plain failure reason.
    slot()     at most LLM_LOCAL_MAX_CONCURRENCY requests at once, in this process: a laptop runs one at a time."""

import asyncio
import contextlib
import logging
import threading
import time
from contextlib import asynccontextmanager

import httpx
from redis import Redis

from app import providers
from app.config import settings

log = logging.getLogger("codevision.local_model")  # never the address, the model or the key
CACHE = 15  # seconds a status is remembered
HEALTH_TIMEOUT = 2.0
TIMEOUT_DEFAULT = 300  # LLM_LOCAL_TIMEOUT_SECONDS: one request, a slow machine included
# Tiers, in tokens. "large" is what the security engine's requests need.
MEDIUM_FROM = 16_000
LARGE_FROM = 54_000
UNKNOWN_CONTEXT = 8_192  # the server doesn't say and LLM_LOCAL_CONTEXT_TOKENS isn't set: assume little, never overflow it
TOO_SMALL = "The security engine needs a larger local model context"
TOOLS_KEY = "cv:local:tools:"  # kept in Redis: the API tests the connection, a separate worker runs the scans
TOOLS_TTL = 7 * 24 * 3600
PROBE_TOOL = {"type": "function", "function": {"name": "ping", "description": "Answer the ping.", "parameters": {"type": "object", "properties": {}}}}
CONTEXT_FIELDS = ("context_length", "max_context_length", "n_ctx", "max_model_len")

_seen: tuple[float, dict] | None = None
_lock = threading.Lock()
_slots: threading.BoundedSemaphore | None = None


def provider() -> providers.Provider | None:
    return next((p for p in providers.chain().providers if p.local), None)


def _number(name: str, default: int) -> int:
    raw = providers._env().get(name, "").strip()
    return int(raw) if raw.isdigit() and int(raw) > 0 else default


def timeout() -> int:
    return _number("LLM_LOCAL_TIMEOUT_SECONDS", TIMEOUT_DEFAULT)


def max_concurrency() -> int:
    return _number("LLM_LOCAL_MAX_CONCURRENCY", 1)


def context_tokens() -> int:
    """How much the local model can hold: the override, else what its server reports, else a small assumption."""
    p = provider()
    return (p and (p.max_request_tokens or providers.reported_context(p))) or UNKNOWN_CONTEXT


def tier(tokens: int) -> str:
    return "large" if tokens >= LARGE_FROM else "medium" if tokens >= MEDIUM_FROM else "small"


def _reported(body: object, model: str) -> int | None:
    """The context length the model list gives for this model, under the names servers use for it."""
    entries = body.get("data") if isinstance(body, dict) else None
    entry = next((m for m in entries if isinstance(m, dict) and m.get("id") == model), None) if isinstance(entries, list) else None
    if entry is None:
        return None
    meta = entry.get("meta") if isinstance(entry.get("meta"), dict) else {}
    found = [v for k in (*CONTEXT_FIELDS, "n_ctx_train") for v in (entry.get(k), meta.get(k)) if isinstance(v, int) and v > 0]
    return found[0] if found else None


def status(fresh: bool = False) -> dict:
    """{"state", "latencyMs", "contextTier"}: states and counts only, safe to send to the UI. `fresh`: ask now ("Check again")."""
    global _seen
    p = provider()
    if p is None:
        return {"state": "not_configured", "latencyMs": None, "contextTier": None}
    with _lock:
        if not fresh and _seen and _seen[0] > time.monotonic():
            return _seen[1]
    started = time.monotonic()
    try:
        r = httpx.get(p.base.rstrip("/") + "/models", headers=p.headers(), timeout=HEALTH_TIMEOUT)
        body = r.json() if r.status_code == 200 else None
    except (httpx.HTTPError, ValueError):
        body = None
    if body is None:
        out = {"state": "unreachable", "latencyMs": None, "contextTier": None}
    else:
        providers.note_context(p, _reported(body, p.model))
        providers.Chain([p]).recover(p)  # it answers again: no cooldown keeps it out
        out = {"state": "connected", "latencyMs": round((time.monotonic() - started) * 1000), "contextTier": tier(context_tokens())}
    with _lock:
        _seen = (time.monotonic() + CACHE, out)
    return out


def forget() -> None:
    """Tests: nothing is remembered."""
    global _seen, _slots
    with _lock:
        _seen, _slots = None, None


# ── Whether the model can run tools ──────────────────────────────────────────


def _redis() -> Redis:
    return Redis.from_url(settings.redis_url, socket_timeout=1, socket_connect_timeout=1)


def tools_supported() -> bool | None:
    """What the last "Test connection" found: True, False, or None when it was never tested."""
    p = provider()
    if p is None:
        return None
    try:
        with _redis() as redis:
            raw = redis.get(TOOLS_KEY + p.kid)
    except Exception:  # noqa: BLE001 - Redis trouble: treat as never tested
        return None
    return None if raw is None else raw == b"1"


def _remember_tools(p: providers.Provider, supported: bool) -> None:
    with contextlib.suppress(Exception), _redis() as redis:
        redis.set(TOOLS_KEY + p.kid, "1" if supported else "0", ex=TOOLS_TTL)


REASONS = {401: "The local model server refused the key.", 403: "The local model server refused the key.", 404: "The configured model isn't loaded on the local model server."}


def test() -> dict:
    """{"result": "works" | "works_without_tools" | "failed", "reason"}. One tiny request that offers a tool; only a server that
    refuses tools outright gets a second one, without. Never says which model answered."""
    p = provider()
    if p is None:
        return {"result": "failed", "reason": "No local model is set up on this server."}
    ask = {"model": p.model, "messages": [{"role": "user", "content": "Call the ping tool."}], "max_tokens": 16, "temperature": 0, "stream": False}
    try:
        with httpx.Client(timeout=timeout()) as client:
            url = p.base.rstrip("/") + "/chat/completions"
            r = client.post(url, headers=p.headers(), json={**ask, "tools": [PROBE_TOOL]})
            offered = r.status_code == 200
            if r.status_code in (400, 422, 501):  # it won't take a tool at all: does it answer without one?
                r = client.post(url, headers=p.headers(), json=ask)
    except httpx.TimeoutException:
        return {"result": "failed", "reason": "The local model did not answer in time."}
    except httpx.HTTPError:
        return {"result": "failed", "reason": "Local model not responding. Check that it is running."}
    if r.status_code != 200:
        return {"result": "failed", "reason": REASONS.get(r.status_code, "The local model server couldn't answer the request.")}
    try:
        message = r.json()["choices"][0]["message"]
    except (ValueError, KeyError, IndexError, TypeError):
        return {"result": "failed", "reason": "The local model's answer couldn't be read."}
    called = offered and bool(message.get("tool_calls"))
    if not called and not message.get("content"):
        return {"result": "failed", "reason": "The local model's answer was empty."}
    _remember_tools(p, called)
    return {"result": "works" if called else "works_without_tools", "reason": None}


def chat_only() -> bool:
    return tools_supported() is False


# ── What the local model can take on ─────────────────────────────────────────


def too_small_for_security(access: providers.Access) -> bool:
    """Local or Hybrid, the security engine would run on the local model, and that answers with too small a context. Only a model
    that answers is judged: one that is down waits, and one never set up says so itself."""
    if providers.route(access.mode, providers.lane.get(), "read") != "local":
        return False
    now = status()
    return now["state"] == "connected" and now["contextTier"] != "large"


def needs_builtin(access: providers.Access) -> bool:
    """The review engine's container expects tool calls and room for them. A local model without both gets the built-in analysis,
    whose requests are small and whose answers are structured JSON (validated, one retry)."""
    if providers.route(access.mode, providers.lane.get(), "read") != "local" or status()["state"] != "connected":
        return False
    return chat_only() or tier(context_tokens()) == "small"


# ── One request at a time ────────────────────────────────────────────────────


def _semaphore() -> threading.BoundedSemaphore:
    global _slots
    with _lock:
        if _slots is None:
            _slots = threading.BoundedSemaphore(max_concurrency())
        return _slots


@contextlib.contextmanager
def slot(stop: threading.Event | None = None):
    """Blocks a thread until a slot is free (the gateway's request threads)."""
    held = _semaphore()
    while not held.acquire(timeout=0.25):
        if stop is not None and stop.is_set():
            break
    else:
        try:
            yield
        finally:
            held.release()
        return
    raise httpx.ReadTimeout("stopped while queueing for the local model")


@asynccontextmanager
async def aslot():
    """The same for a coroutine; polled, so a cancelled request never leaves a slot taken."""
    held = _semaphore()
    while not held.acquire(blocking=False):
        await asyncio.sleep(0.05)
    try:
        yield
    finally:
        held.release()
