"""Scans without a separate worker: the API runs a queued job itself when no worker has taken it.

The worker (`python -m app.worker`) is still the normal way to run scans, but if it isn't running — or it crashed, or
a dead one is still registered — a scan would otherwise sit at "Queued" forever. So the API checks the queue every
couple of seconds: a job that has waited longer than GRACE is run here, one at a time, on the API's event loop (the
pipeline's blocking work already runs in threads). An idle worker takes a job within a second, so while one is running
this never steps in; when it is busy with another scan, the next job runs here in parallel.

A job is claimed atomically (`queued` → `cloning`, see app.pipeline._run), so the worker and the API can never both run
it. Jobs this process was running when it stopped (a `--reload`, Ctrl+C) are marked failed when it next starts, like the
worker does with its own (app.worker.recover). EMBEDDED_WORKER=false turns all of this off."""

import asyncio
import contextlib
import logging
import uuid
from datetime import UTC, datetime, timedelta

from redis.asyncio import Redis
from rq import Worker
from sqlalchemy import insert, select, update

from app import events, pipeline
from app.config import settings
from app.db import SessionLocal
from app.models import ScanJob, ScanLog
from app.repos import job_out

log = logging.getLogger("codevision.runner")

POLL = 2.0  # seconds between looks at the queue
GRACE = 5.0  # how long a queued job waits for a worker before the API runs it (an idle worker takes it at once)
RUNNING = events.EMBEDDED_RUNNING  # Redis set: the jobs this API is running, so the next start can tell they were cut off
INTERRUPTED = "Interrupted by a server restart. Re-scan to try again."


def _workers() -> int:
    """Workers registered on the scan queue (dead ones count until their registration expires)."""
    try:
        return Worker.count(queue=events.queue())
    except Exception:  # noqa: BLE001 - Redis trouble: behave as if there were none
        return 0


async def _fail(job_ids: list[str], redis: Redis, message: str = INTERRUPTED) -> int:
    """Mark these jobs failed if they are still active, with a log line, published live. Returns how many."""
    ids = [uuid.UUID(j) for j in job_ids]
    if not ids:
        return 0
    async with SessionLocal() as db:
        stuck = (
            await db.execute(
                update(ScanJob)
                .where(ScanJob.id.in_(ids), ScanJob.status.in_(events.ACTIVE))
                .values(status="failed", error=message, finished_at=datetime.now(UTC))
                .returning(ScanJob)
            )
        ).scalars().all()
        lines = [
            (await db.execute(insert(ScanLog).values(scan_job_id=j.id, channel="system", level="error", message=message).returning(ScanLog))).scalar_one()
            for j in stuck
        ]
        await db.commit()
    for job, line in zip(stuck, lines):
        await events.publish(job.user_id, {"type": "job", "job": job_out(job)}, redis)
        await events.publish(job.user_id, {"type": "log", "jobId": str(job.id), "log": pipeline.log_out(line)}, redis)
    return len(stuck)


async def recover(redis: Redis) -> int:
    """At startup: the jobs an earlier API process was running were cut off when it stopped. With no worker registered,
    any job still shown as running has nobody running it, so it is marked failed too (otherwise its repository could
    never be scanned again: one active job per repository). Returns how many were marked failed."""
    ours = [m.decode() if isinstance(m, bytes) else m for m in await redis.smembers(RUNNING)]
    await redis.delete(RUNNING)
    if not await asyncio.to_thread(_workers):
        async with SessionLocal() as db:
            ours += [str(i) for i in (await db.scalars(select(ScanJob.id).where(ScanJob.status.in_(events.ACTIVE)))).all()]
    return await _fail(sorted(set(ours)), redis)


async def _next_waiting() -> uuid.UUID | None:
    async with SessionLocal() as db:
        return await db.scalar(
            select(ScanJob.id)
            .where(ScanJob.status == "queued", ScanJob.queued_at < datetime.now(UTC) - timedelta(seconds=GRACE))
            .order_by(ScanJob.queued_at)
            .limit(1)
        )


async def _run_one(job_id: uuid.UUID, redis: Redis) -> None:
    await redis.sadd(RUNNING, str(job_id))
    try:
        with contextlib.suppress(Exception):
            await asyncio.to_thread(events.drop, job_id)  # a worker that starts later must not pick it up again
        log.info("no worker took scan %s: running it in the API process", job_id)
        try:
            await asyncio.wait_for(pipeline._run(job_id), timeout=events.JOB_TIMEOUT)
        except TimeoutError:
            await _fail([str(job_id)], redis, "The scan took too long and was stopped. Re-scan to try again.")
    finally:
        await redis.srem(RUNNING, str(job_id))


async def loop() -> None:
    redis = Redis.from_url(settings.redis_url)
    try:
        try:
            if failed := await recover(redis):
                log.info("startup: %d interrupted scan(s) marked failed", failed)
        except Exception:  # noqa: BLE001
            log.exception("startup recovery of interrupted scans failed")
        while True:
            try:
                job_id = await _next_waiting()
                if job_id is not None:
                    await _run_one(job_id, redis)
                    continue
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - one bad job (or a database blip) must not stop the runner
                log.exception("embedded scan runner")
            await asyncio.sleep(POLL)
    except asyncio.CancelledError:
        # Shutting down mid-scan: that scan can't finish, so say so now instead of leaving it "running".
        with contextlib.suppress(Exception):
            running = [m.decode() if isinstance(m, bytes) else m for m in await redis.smembers(RUNNING)]
            await _fail(running, redis)
            await redis.delete(RUNNING)
        raise
    finally:
        await redis.aclose()
