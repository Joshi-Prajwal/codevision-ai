"""A provider's token allowance, divided between the assistant lane and the scan lane (LLM_<NAME>_TOKEN_ALLOWANCE and its shares).

Counted from the token ledger, which every process writes to (real usage only), and read back before each cloud call, so the
lane stops hold across the API and the workers. Each lane has its own hard stop (`Chain.lane_left`): a lane that runs out takes
nothing from the other unless borrowing is on. A call already running when a lane reaches its stop finishes, so the stop line sits
below the share. The guard only ever refuses work: it never raises another limit. Provider names stay in this process; the admin
panel hears lanes, percentages and "Cloud provider 1"."""

import logging

from sqlalchemy import text

from app import limits, providers
from app.config import settings

log = logging.getLogger("codevision.allowance")
SECURITY_REQUEST_TOKENS = 54_000  # what one request of the security engine takes, about
TOTALS = text("select provider, lane, sum(tokens) from token_ledger where provider is not null and settled group by 1, 2")
_warned: set[tuple[str, str]] = set()


def _budgeted() -> list[providers.Provider]:
    """One slot per provider that has an allowance, in either lane."""
    if not any(name.endswith("_TOKEN_ALLOWANCE") for name in providers._env()):
        return []  # the usual case, asked before every call
    seen: dict[str, providers.Provider] = {}
    for p in [*providers.load("scan"), *providers.load("assistant")]:
        if p.allowance is not None:
            seen.setdefault(p.provider, p)
    return list(seen.values())


async def sync() -> None:
    """Read the ledger's totals into the provider chain. A database failure keeps the last totals (logged): the counter must not
    break a reply, and the process's own spending still counts."""
    budgeted = _budgeted()
    if not budgeted:
        return
    try:
        async with limits._engine.connect() as conn:
            rows = {(provider, lane): int(tokens) for provider, lane, tokens in await conn.execute(TOTALS)}
    except Exception:  # noqa: BLE001
        log.warning("the token allowance could not be read")
        return
    providers.set_lane_used(rows)
    for p in budgeted:
        for lane in limits.LANES:
            share = p.allowance.share(lane)
            if share and rows.get((p.provider, lane), 0) * 100 >= share * p.allowance.warn and (p.provider, lane) not in _warned:
                _warned.add((p.provider, lane))
                log.warning("provider %s: the %s lane passed its warning line", p.provider, lane)  # server log only


def scan_estimate(engines: list[str]) -> int:
    """The most a scan with these engines should cost, in tokens. The security engine's is the largest."""
    out = settings.review_token_budget if "review" in engines else 0
    if "security" in engines:
        out += settings.security_max_turns * SECURITY_REQUEST_TOKENS
    if settings.engine_auditor_enabled:
        out += settings.engine_auditor_token_budget
    return out


async def refuse_scan(access: providers.Access, engines: list[str]) -> str | None:
    """Why this scan must not start: the scan lane has less left than the scan's estimate, on every provider that may serve it."""
    await sync()
    chain = providers.Chain(providers.load("scan"), native=True)
    eligible = [p for role in ("review", "security") for p in chain.eligible(role, access)]
    if not eligible or not all(p.allowance is not None for p in eligible):
        return None
    if all(chain.lane_left(p, "scan") < scan_estimate(engines) for p in eligible):
        return providers.LANE_OUT["scan"]
    return None


def _state(p: providers.Provider, chain: providers.Chain) -> str:
    slots = [s for s in chain.providers if s.provider == p.provider]
    if all(chain.dead(s) for s in slots):
        return "key_rejected"
    health = providers.health_of(p.provider)
    if chain.cooling_reason(slots[0]) == "quota":
        return "quota"
    if chain.cooling_reason(slots[0]) == "model":
        return "needs_configuration"
    if all(chain.cooling(s) for s in slots):
        return "resting"
    return "ok" if health["lastSuccess"] else "not_used_yet"


async def status() -> dict:
    """For the admin panel: each lane's used and remaining tokens and percentages, and each cloud provider's health, unnamed."""
    await sync()
    chain = providers.Chain([p for p in [*providers.load("scan"), *providers.load("assistant")] if not p.local], native=True)
    budgeted = _budgeted()
    lanes = []
    for lane, label in limits.LANES.items():
        share = sum(p.allowance.share(lane) for p in budgeted)
        used = sum(providers.lane_used(p.provider, lane) for p in budgeted)
        line = sum(p.allowance.line(lane) for p in budgeted)
        warn = sum(p.allowance.share(lane) * p.allowance.warn // 100 for p in budgeted)
        lanes.append({
            "lane": lane, "label": label, "share": share, "used": used, "remaining": max(0, share - used),
            "percentUsed": round(100 * used / share, 1) if share else 0.0,
            "percentRemaining": round(100 * max(0, share - used) / share, 1) if share else 0.0,
            "state": "stopped" if used >= line else "warning" if used >= warn else "ok",
        })
    health = []
    seen: list[str] = []
    for p in chain.providers:
        if p.provider in seen:
            continue
        seen.append(p.provider)
        h = providers.health_of(p.provider)
        when = h["lastSuccess"]
        health.append({
            "label": f"Cloud provider {len(seen)}", "state": _state(p, chain), "latencyMs": h["latencyMs"], "errors": h["errors"],
            "lastSuccess": when.isoformat().replace("+00:00", "Z") if when else None,
            "promptTokens": h["promptTokens"], "cachedTokens": h["cachedTokens"],
        })
    return {"configured": bool(budgeted), "lanes": lanes, "providers": health}
