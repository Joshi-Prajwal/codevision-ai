"""The Usage page (GET /usage) and the detailed health check (GET /healthz/details), from stored data only.

Everything on the Usage page is the signed-in account's own: its scans (per day, duration, failure and cancel rate), its
queue right now, the findings of each repository's latest finished scan by evidence tier and severity, its fixes by status,
and the model tokens spent on its behalf per day, and its usage limits (app.limits). Tokens are counted from each answer's usage as they are spent
(app.providers spend) and written here by kind of endpoint only, cloud or local: never a provider, model or host.

/healthz/details is for a signed-in user and says whether each part answers (database, Redis, a scan worker's heartbeat,
Docker, the local model). It carries no secret, URL, host or name."""

import asyncio
import logging
import subprocess
import time
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends
from redis.asyncio import Redis
from rq import Worker
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool

from app import events, limits, local_model, providers
from app.auth import current_user
from app.config import settings
from app.db import get_db
from app.models import User

log = logging.getLogger("codevision.usage")
router = APIRouter()

DAYS = 30
# Its own connections, opened per use: flush runs in the API and in scan workers (each scan on its own event loop).
_engine = create_async_engine(settings.database_url, poolclass=NullPool)

UPSERT = text(
    "insert into model_usage (user_id, day, kind, tokens) select :u, :d, :k, :t where exists (select 1 from users where id = :u) "
    "on conflict (user_id, day, kind) do update set tokens = model_usage.tokens + excluded.tokens"
)


LEDGER = text("insert into token_ledger (user_id, lane, tokens, at, provider) select cast(:u as uuid), :l, :t, :at, :p where cast(:u as uuid) is null or exists (select 1 from users where id = cast(:u as uuid))")


async def flush() -> None:
    """Write the tokens spent since the last flush: per day (model_usage) and per lane with their time (token_ledger, the
    usage limits). Never raises: a scan or a reply must not fail over a counter."""
    pending, ledger = providers.take_pending(), providers.take_ledger()
    if not pending and not ledger:
        return
    try:
        async with _engine.begin() as conn:
            for (user_id, day, kind), tokens in pending.items():
                await conn.execute(UPSERT, {"u": user_id, "d": day, "k": kind, "t": tokens})
            for user_id, lane, at, tokens, provider in ledger:
                await conn.execute(LEDGER, {"u": user_id, "l": lane, "t": tokens, "at": at, "p": provider})
    except Exception:  # noqa: BLE001
        log.warning("model usage could not be recorded (%d entries)", len(pending) + len(ledger))  # counts only


def _rate(part: int, whole: int) -> float | None:
    return round(part / whole, 4) if whole else None


@router.get("/usage")
async def usage(user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The signed-in account's usage over the last DAYS days (scans, tokens) and right now (queue, findings, fixes)."""
    await flush()  # this process's latest counts first
    since = (datetime.now(UTC) - timedelta(days=DAYS - 1)).date()
    q = lambda sql, **p: db.execute(text(sql), {"u": user.id, "since": since, **p})  # noqa: E731
    per_day = (await q("select (queued_at at time zone 'UTC')::date d, count(*) from scan_jobs where user_id = :u and (queued_at at time zone 'UTC')::date >= :since group by 1 order by 1")).all()
    outcome = dict(
        (await q("select status, count(*) from scan_jobs where user_id = :u and (queued_at at time zone 'UTC')::date >= :since and status in ('done', 'failed', 'cancelled') group by 1")).all()
    )
    average = await db.scalar(
        text("select avg(extract(epoch from finished_at - started_at)) from scan_jobs where user_id = :u and status = 'done' and started_at is not null and finished_at is not null and (queued_at at time zone 'UTC')::date >= :since"),
        {"u": user.id, "since": since},
    )
    queue = dict((await q("select case when status = 'queued' then 'queued' else 'running' end, count(*) from scan_jobs where user_id = :u and status in ('queued', 'cloning', 'reviewing', 'security', 'validating') group by 1")).all())
    # Each repository's latest finished scan: what its screens show now. Open findings only.
    latest = "select distinct on (repository_id) id from scan_jobs where user_id = :u and status = 'done' order by repository_id, finished_at desc"
    tiers = dict((await q(f"select evidence_tier, count(*) from findings where status = 'open' and scan_job_id in ({latest}) group by 1")).all())
    severities = dict((await q(f"select severity, count(*) from findings where status = 'open' and scan_job_id in ({latest}) group by 1")).all())
    scanned = await db.scalar(text(f"select count(*) from ({latest}) x"), {"u": user.id})
    fixes = dict(
        (await q("select s.status, count(*) from fix_suggestions s join findings f on f.id = s.finding_id join scan_jobs j on j.id = f.scan_job_id where j.user_id = :u group by 1")).all()
    )
    # Findings by the Worker that produced them, over the latest finished scans (by engine run record). Kinds only.
    worker_rows = (await q(f"select coalesce(e.workers, '{{}}'::jsonb) from engine_runs e where e.scan_job_id in ({latest})")).scalars().all()
    by_worker = {"reviewer": 0, "attacker": 0, "auditor": 0}
    for row in worker_rows:
        for kind in by_worker:
            n = (row or {}).get(kind, {}).get("findings")
            if isinstance(n, int):
                by_worker[kind] += n
    tokens = (await q("select day, kind, tokens from model_usage where user_id = :u and day >= :since order by day")).all()
    first = await db.scalar(text("select min(day) from model_usage where user_id = :u"), {"u": user.id})
    by_day: dict[str, dict] = {}
    for day, kind, n in tokens:
        by_day.setdefault(day.isoformat(), {"day": day.isoformat(), "cloud": 0, "local": 0})[kind] += n
    finished = sum(outcome.values())
    return {
        "days": DAYS,
        "since": since.isoformat(),
        "scans": {
            "perDay": [{"day": d.isoformat(), "count": n} for d, n in per_day],
            "total": sum(n for _, n in per_day),
            "finished": finished,
            "done": outcome.get("done", 0),
            "failed": outcome.get("failed", 0),
            "cancelled": outcome.get("cancelled", 0),
            "failureRate": _rate(outcome.get("failed", 0), finished),
            "cancelRate": _rate(outcome.get("cancelled", 0), finished),
            "averageSeconds": round(float(average), 1) if average is not None else None,
        },
        "queue": {"queued": queue.get("queued", 0), "running": queue.get("running", 0)},
        "findings": {
            "repositories": scanned or 0,
            "byTier": {t: tiers.get(t, 0) for t in ("deterministic", "ai_suggestion", "validated")},
            "bySeverity": {s: severities.get(s, 0) for s in ("critical", "high", "medium", "low", "info")},
            "byWorker": by_worker,  # kinds only: reviewer / attacker / auditor; never a provider or model
        },
        "fixes": {"byStatus": fixes},
        "tokens": {
            "perDay": list(by_day.values()),
            "cloud": sum(d["cloud"] for d in by_day.values()),
            "local": sum(d["local"] for d in by_day.values()),
            "countedSince": first.isoformat() if first else None,
        },
        # Model keys that could answer right now, of all configured (both lanes), by kind only: never a provider or a key.
        "keys": providers.chain().keys_available(),
        # The plan and the usage limits per lane and window (app.limits).
        "limits": await limits.status(await db.connection(), user.id),
    }


@router.get("/usage/limits")
async def usage_limits(user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The usage limits alone (the status bar's notice asks often; the full page is heavier)."""
    await flush()
    return await limits.status(await db.connection(), user.id)


# ── /healthz/details ──────────────────────────────────────────────────────────

_docker_seen: tuple[float, str] | None = None
DOCKER_CHECK_TTL = 30


def _docker() -> str:
    global _docker_seen
    if _docker_seen and _docker_seen[0] > time.monotonic():
        return _docker_seen[1]
    try:
        ok = subprocess.run(["docker", "version", "--format", "{{.Server.Version}}"], capture_output=True, timeout=8).returncode == 0
        state = "ok" if ok else "unreachable"
    except FileNotFoundError:
        state = "not installed"
    except (OSError, subprocess.SubprocessError):
        state = "unreachable"
    _docker_seen = (time.monotonic() + DOCKER_CHECK_TTL, state)
    return state


def _workers() -> dict:
    workers = Worker.all(queue=events.queue())
    beats = [w.last_heartbeat for w in workers if w.last_heartbeat]
    newest = max(beats) if beats else None
    if newest is not None and newest.tzinfo is None:
        newest = newest.replace(tzinfo=UTC)
    return {
        "registered": len(workers),
        "lastHeartbeatSeconds": round((datetime.now(UTC) - newest).total_seconds()) if newest else None,
        "apiRunsScans": settings.embedded_worker,  # the API takes any scan no worker took (app/runner.py)
    }


@router.get("/healthz/details")
async def health_details(_: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Each part's state, for a signed-in user. No secret, URL, host or provider name."""
    try:
        await db.execute(text("select 1"))
        database = "ok"
    except Exception:  # noqa: BLE001
        database = "unreachable"
    redis = Redis.from_url(settings.redis_url, socket_timeout=2, socket_connect_timeout=2)
    try:
        await redis.ping()
        redis_state = "ok"
    except Exception:  # noqa: BLE001
        redis_state = "unreachable"
    finally:
        await redis.aclose()
    try:
        worker = await asyncio.to_thread(_workers) if redis_state == "ok" else {"registered": None, "lastHeartbeatSeconds": None, "apiRunsScans": settings.embedded_worker}
    except Exception:  # noqa: BLE001
        worker = {"registered": None, "lastHeartbeatSeconds": None, "apiRunsScans": settings.embedded_worker}
    local = await asyncio.to_thread(local_model.status)
    docker = await asyncio.to_thread(_docker)
    return {
        "database": database,
        "redis": redis_state,
        "worker": worker,
        "docker": docker,
        "localModel": {"connected": "available", "unreachable": "not detected"}.get(local["state"], "not configured"),
        "engine": await _engine_health(docker == "ok"),
    }


async def _engine_health(docker: bool) -> dict:
    """Each Worker's availability and the sandbox's state, for a signed-in user. Kinds only — never a provider or model.
    "not used": ANALYSIS_ENGINE=builtin, where scans only read the code. The interface words its safety claims by this state.
    A public-repository Access is used for the check (it only decides which providers are eligible, not any name)."""
    from app.engine import attacker, auditor, reviewer

    access = providers.Access(public=True)
    ctx = type("C", (), {"access": access})()
    sandbox = "not used" if settings.analysis_engine == "builtin" else "available" if docker else "not available"
    out: dict = {"killSwitch": settings.engine_kill_switch, "sandbox": sandbox}
    for worker in (reviewer.ReviewerWorker(), attacker.AttackerWorker(), auditor.AuditorWorker()):
        try:
            avail = await worker.availability(ctx)  # type: ignore[arg-type]
            out[worker.name] = "available" if avail.ok else f"unavailable: {avail.reason}"
        except Exception:  # noqa: BLE001
            out[worker.name] = "unknown"
    return out
