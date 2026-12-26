"""Usage limits: model tokens per account over a rolling 5-hour and a rolling 7-day window, per lane.

Lanes: "scan" (code review and security: the engines, explanations, fixes, re-checks, chat about code) and "assistant" (the
chat assistant), as app.providers names them. Each window's limit is the server's (USAGE_LIMIT_<LANE>_<5H|7D>) unless an
admin set one for the account (usage_limit_overrides).

Counted from the same usage as the Usage page's chart (app.providers spend -> app.usage flush -> token_ledger): what each
answer reported, never an estimate. Enforced before every model call (app.llm, app.gateway, the review stage): `reserve`
takes the account's lane lock, refuses when a window is used up, and otherwise holds a reservation (the call's estimate)
while the call runs, so concurrent calls see each other; `release` drops it once the call's real count is written. So at
most one call starts after a window is used up, and a window can end at most one call over its limit. A reservation left
by a process that died stops counting after RESERVATION_TTL. Without an account (command-line tools) nothing is limited.
When the limits can't be read the call is refused: an outage must not make the shared provider keys unlimited."""

import asyncio
import logging
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, create_async_engine
from sqlalchemy.pool import NullPool

from app.config import settings

log = logging.getLogger("codevision.limits")
LANES = {"scan": "Code review and security", "assistant": "Assistant"}
WINDOWS = {"5h": timedelta(hours=5), "7d": timedelta(days=7)}
WINDOW_NAMES = {"5h": "5-hour", "7d": "weekly"}
RESERVATION_TTL = timedelta(minutes=30)
PLAN = "Free beta"
# Its own connections, opened per use: the gateway calls this from its request threads, each on a fresh event loop.
_engine = create_async_engine(settings.database_url, poolclass=NullPool)

ROWS = text(
    "select tokens, at from token_ledger where user_id = :u and lane = :l and at > :since and (settled or (:held and at > :fresh)) order by at"
)


class Exhausted(Exception):
    """A window of this lane is used up: the call is not made."""

    def __init__(self, lane: str, window: str, resets_at: datetime | None):
        self.lane, self.window, self.resets_at = lane, window, resets_at
        super().__init__(message(lane, window, resets_at))


class Unverifiable(Exhausted):
    """The limits can't be read right now, so the call is not made (fail closed)."""

    def __init__(self, lane: str):
        self.lane, self.window, self.resets_at = lane, "5h", None
        Exception.__init__(self, UNVERIFIABLE)


UNVERIFIABLE = "Usage can't be checked right now, so nothing was sent. Try again in a moment."


def message(lane: str, window: str, resets_at: datetime | None) -> str:
    """"You've used your 5-hour Assistant limit. It resets at 2026-10-29T14:05Z." (the UI shows the instant in local time)."""
    when = f" It resets at {resets_at:%Y-%m-%dT%H:%M}Z." if resets_at else ""
    return f"You've used your {WINDOW_NAMES[window]} {LANES[lane]} limit.{when}"


def _ceil_minute(at: datetime) -> datetime:
    return at.replace(second=0, microsecond=0) + timedelta(minutes=1) if at.second or at.microsecond else at


def defaults() -> dict[str, dict[str, int]]:
    return {lane: {w: getattr(settings, f"usage_limit_{lane}_{w}") for w in WINDOWS} for lane in LANES}


async def limits_of(conn: AsyncConnection, user_id: uuid.UUID) -> dict[str, dict[str, int]]:
    """The account's limits: the server's, with any the admin set for it."""
    out = defaults()
    row = (await conn.execute(text("select * from usage_limit_overrides where user_id = :u"), {"u": user_id})).mappings().first()
    for lane in LANES:
        for w in WINDOWS:
            if row and row[f"{lane}_{w}"] is not None:
                out[lane][w] = row[f"{lane}_{w}"]
    return out


def window(rows: list[tuple[int, datetime]], limit: int, span: timedelta, now: datetime) -> tuple[int, datetime | None]:
    """(tokens used in the window that ends now, when it resets). Rows are (tokens, when) oldest first; a row exactly `span`
    old has left the window. Used up: when enough tokens leave for it to be under the limit again. Otherwise: when the
    oldest tokens in it leave. Nothing used: None."""
    inside = [(t, at) for t, at in rows if at > now - span]
    used = sum(t for t, _ in inside)
    if not inside:
        return used, None
    if used < limit:
        return used, _ceil_minute(inside[0][1] + span)
    left = used
    for t, at in inside:
        left -= t
        if left < limit:
            return used, _ceil_minute(at + span)
    return used, None  # a limit of 0: never under it


async def _rows(conn: AsyncConnection, user_id: uuid.UUID, lane: str, now: datetime, held: bool) -> list[tuple[int, datetime]]:
    since = now - max(WINDOWS.values())
    result = await conn.execute(ROWS, {"u": user_id, "l": lane, "since": since, "held": held, "fresh": now - RESERVATION_TTL})
    return [(int(t), at) for t, at in result.all()]


def _exhausted(lane: str, limits: dict[str, int], rows: list[tuple[int, datetime]], now: datetime) -> Exhausted | None:
    """The used-up window that frees up last, if any."""
    out = None
    for w, span in WINDOWS.items():
        used, resets = window(rows, limits[w], span, now)
        if used >= limits[w] and (out is None or (resets or datetime.max.replace(tzinfo=UTC)) > (out.resets_at or datetime.max.replace(tzinfo=UTC))):
            out = Exhausted(lane, w, resets)
    return out


async def reserve(user_id: uuid.UUID | None, lane: str, tokens: int, now: datetime | None = None) -> int | None:
    """Hold `tokens` for one model call, or raise Exhausted. Returns the reservation's id (None: nothing to hold, no account).
    A database failure refuses the call (Unverifiable)."""
    if user_id is None or lane not in LANES:
        return None
    now = now or datetime.now(UTC)
    try:
        async with _engine.begin() as conn:
            await conn.execute(text("select pg_advisory_xact_lock(hashtext(:k))"), {"k": f"cv-limits:{user_id}:{lane}"})
            if refused := _exhausted(lane, (await limits_of(conn, user_id))[lane], await _rows(conn, user_id, lane, now, held=True), now):
                raise refused
            return await conn.scalar(
                text("insert into token_ledger (user_id, lane, tokens, settled, at) select :u, :l, :t, false, :at where exists (select 1 from users where id = :u) returning id"),
                {"u": user_id, "l": lane, "t": max(1, tokens), "at": now},
            )
    except Exhausted:
        raise
    except Exception:  # noqa: BLE001
        log.warning("usage limit could not be checked for a %s call: refused", lane)
        raise Unverifiable(lane) from None


async def release(reservation: int | None) -> None:
    """Drop a reservation: the call's real count is in the ledger (or the call spent nothing)."""
    if reservation is None:
        return
    try:
        async with _engine.begin() as conn:
            await conn.execute(text("delete from token_ledger where id = :i and not settled"), {"i": reservation})
    except Exception:  # noqa: BLE001
        log.warning("a usage reservation could not be released; it expires on its own")


async def blocked(user_id: uuid.UUID | None, lane: str) -> str | None:
    """Why the next call of this lane would be refused (the message), without holding anything; None when it may run."""
    if user_id is None:
        return None
    now = datetime.now(UTC)
    try:
        async with _engine.connect() as conn:
            refused = _exhausted(lane, (await limits_of(conn, user_id))[lane], await _rows(conn, user_id, lane, now, held=True), now)
    except Exception:  # noqa: BLE001
        log.warning("usage limit could not be checked for a %s call: refused", lane)
        return UNVERIFIABLE
    return str(refused) if refused else None


def reserve_sync(user_id: uuid.UUID | None, lane: str, tokens: int) -> int | None:
    """`reserve` from a thread without an event loop (the gateway's request threads)."""
    return asyncio.run(reserve(user_id, lane, tokens)) if user_id else None


def release_sync(reservation: int | None) -> None:
    if reservation is not None:
        asyncio.run(release(reservation))


async def status(conn: AsyncConnection, user_id: uuid.UUID, now: datetime | None = None) -> dict:
    """The plan and, per lane and window: the limit, the tokens used (real counts only, never a reservation), what is left,
    the percentage left and when it resets (UTC, ISO 8601; the UI shows local time)."""
    now = now or datetime.now(UTC)
    limits = await limits_of(conn, user_id)
    lanes = []
    for lane, label in LANES.items():
        rows = await _rows(conn, user_id, lane, now, held=False)
        windows = []
        for w, span in WINDOWS.items():
            used, resets = window(rows, limits[lane][w], span, now)
            limit = limits[lane][w]
            left = max(0, limit - used)
            windows.append({
                "window": w, "label": WINDOW_NAMES[w], "limit": limit, "used": used, "remaining": left,
                "percentRemaining": round(100 * left / limit, 1) if limit else 0.0,
                "resetsAt": resets.isoformat().replace("+00:00", "Z") if resets else None,
            })
        lanes.append({"lane": lane, "label": label, "windows": windows})
    return {"plan": PLAN, "lanes": lanes}
