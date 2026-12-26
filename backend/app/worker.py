"""The scan worker: `python -m app.worker` (from backend/). One process, one job at a time.

RQ's default worker forks per job, which Windows can't do, so this is RQ's in-process
SimpleWorker with thread-timer timeouts. On startup it repairs what a crash or restart left:
jobs caught mid-run are marked failed, and queued jobs that Redis lost are queued again."""

import asyncio
import contextlib
import logging
import os
import socket
import subprocess
import threading
import uuid
from datetime import UTC, datetime

from redis import Redis
from redis.asyncio import Redis as AsyncRedis
from rq import SimpleWorker
from rq.timeouts import TimerDeathPenalty
from rq.worker_registration import clean_worker_registry
from sqlalchemy import insert, select, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app import events, redact, review, security, startup_checks
from app.config import settings
from app.models import ScanJob, ScanLog
from app.pipeline import log_out
from app.repos import job_out

log = logging.getLogger("codevision.worker")
INTERRUPTED = "Interrupted by a worker restart. Re-scan to try again."


class Worker(SimpleWorker):
    death_penalty_class = TimerDeathPenalty

    def _install_signal_handlers(self):
        # Only install signal handlers in the main thread (thread-safe for embedded worker)
        if threading.current_thread() is threading.main_thread():
            super()._install_signal_handlers()


def _is_pid_alive(pid: int) -> bool:
    """Check whether a process with this PID is currently running."""
    if pid <= 0:
        return False
    if pid == os.getpid():
        return True
    try:
        if os.name == "nt":
            import ctypes
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            STILL_ACTIVE = 259
            ERROR_ACCESS_DENIED = 5
            h = ctypes.windll.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not h:
                err = ctypes.windll.kernel32.GetLastError()
                return err == ERROR_ACCESS_DENIED
            exit_code = ctypes.c_ulong()
            ctypes.windll.kernel32.GetExitCodeProcess(h, ctypes.byref(exit_code))
            ctypes.windll.kernel32.CloseHandle(h)
            return exit_code.value == STILL_ACTIVE
        else:
            os.kill(pid, 0)
            return True
    except Exception:
        return False


def busy_elsewhere() -> list[uuid.UUID]:
    """The scans registered workers are running right now (an RQ job's id is its scan's id)."""
    ids = []
    for w in Worker.all(queue=events.queue()):
        with contextlib.suppress(ValueError, TypeError):
            ids.append(uuid.UUID(w.get_current_job_id()))
    return ids


async def recover(user_id: uuid.UUID | None = None) -> tuple[int, int]:
    """Returns (jobs marked failed, jobs re-queued). `user_id` scopes it to one user (tests)."""
    mine = [ScanJob.user_id == user_id] if user_id else []
    engine = create_async_engine(settings.database_url, poolclass=NullPool)
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    redis = AsyncRedis.from_url(settings.redis_url)
    try:
        # Scans the API is running itself (app/runner.py) are not this worker's to repair: the API repairs its own.
        api_running = [uuid.UUID(m.decode() if isinstance(m, bytes) else m) for m in await redis.smembers(events.EMBEDDED_RUNNING)]
        # Nor are the scans another live worker is running (the API's embedded worker thread, a second worker process).
        # Dead workers on this machine were unregistered first (clean_stale_workers), so their scans are repaired.
        running = api_running + busy_elsewhere()
        if running:
            mine.append(ScanJob.id.not_in(running))
        async with sessions() as db:
            stuck = (
                await db.execute(
                    update(ScanJob)
                    .where(ScanJob.status.in_(events.ACTIVE), *mine)
                    .values(status="failed", error=INTERRUPTED, finished_at=datetime.now(UTC))
                    .returning(ScanJob)
                )
            ).scalars().all()
            lines = [
                (await db.execute(insert(ScanLog).values(scan_job_id=j.id, channel="system", level="error", message=INTERRUPTED).returning(ScanLog))).scalar_one()
                for j in stuck
            ]
            queued = (await db.scalars(select(ScanJob).where(ScanJob.status == "queued", *mine).order_by(ScanJob.queued_at))).all()
            await db.commit()
        for job, line in zip(stuck, lines):
            await events.publish(job.user_id, {"type": "job", "job": job_out(job)}, redis)
            await events.publish(job.user_id, {"type": "log", "jobId": str(job.id), "log": log_out(line)}, redis)
        in_redis = set(events.queue().job_ids)
        lost = [j for j in queued if str(j.id) not in in_redis]
        for job in lost:
            events.enqueue(job.id)
        return len(stuck), len(lost)
    finally:
        await redis.aclose()
        await engine.dispose()


def clean_stale_workers(connection: Redis) -> int:
    """Drop worker registrations left behind by a worker that was killed instead of stopped."""
    try:
        ghosts = [
            w for w in Worker.all(connection=connection)
            if w.hostname == socket.gethostname() and not _is_pid_alive(w.pid)
        ]
        for w in ghosts:
            w.register_death()
        clean_worker_registry(events.queue())  # registry entries whose key already expired
        return len(ghosts)
    except Exception:
        log.exception("error while cleaning stale workers")
        return 0


def clean_stale_engine_leftovers() -> tuple[int, int]:
    """What a killed worker leaves from a scan: scratch folders, sandbox containers, and the engine's job gates and
    networks. Returns (folders removed, containers removed). Docker not being up is fine: nothing to remove."""
    from app.engine import sandbox

    folders = security.purge_stale_scratch()
    try:
        containers = security.purge_stale_sandboxes() + review.purge_stale_containers() + sandbox.sweep()[0]
    except (OSError, subprocess.SubprocessError):
        containers = 0
    return folders, containers


_embedded_thread: threading.Thread | None = None
_embedded_worker: Worker | None = None


def start_embedded_worker() -> None:
    """Starts the scan worker in a background daemon thread for seamless dev execution without a 3rd terminal."""
    global _embedded_thread
    if _embedded_thread is not None and _embedded_thread.is_alive():
        return

    def _worker_target():
        global _embedded_worker
        try:
            connection = Redis.from_url(settings.redis_url)
            ghosts = clean_stale_workers(connection)
            folders, containers = clean_stale_engine_leftovers()
            log.info("embedded scan worker: startup cleaned %d folders, %d containers, %d stale worker(s)", folders, containers, ghosts)
            failed, requeued = asyncio.run(recover())
            log.info("embedded scan worker: %d interrupted job(s) marked failed, %d lost job(s) re-queued", failed, requeued)

            worker = Worker([events.mail_queue(), events.queue()], connection=connection)  # feedback email first: short jobs
            _embedded_worker = worker
            worker.work(with_scheduler=False)
        except Exception:
            log.exception("embedded scan worker encountered an unexpected error")

    _embedded_thread = threading.Thread(target=_worker_target, name="codevision-embedded-worker", daemon=True)
    _embedded_thread.start()
    log.info("embedded scan worker thread started successfully")


def stop_embedded_worker() -> None:
    """Stops the embedded scan worker if running."""
    global _embedded_worker, _embedded_thread
    if _embedded_worker is not None:
        try:
            _embedded_worker.request_stop()
        except Exception:
            pass
    _embedded_worker = None
    _embedded_thread = None


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    redact.install()
    startup_checks.enforce(settings)
    asyncio.run(startup_checks.check_schema(settings))
    connection = Redis.from_url(settings.redis_url)
    ghosts = clean_stale_workers(connection)
    folders, containers = clean_stale_engine_leftovers()
    log.info("startup: %d stale scratch folder(s) and %d sandbox container(s) removed", folders, containers)
    failed, requeued = asyncio.run(recover())
    log.info("startup: %d stale worker entr%s removed, %d interrupted job(s) marked failed, %d lost job(s) re-queued", ghosts, "y" if ghosts == 1 else "ies", failed, requeued)
    Worker([events.mail_queue(), events.queue()], connection=connection).work(with_scheduler=False)  # feedback email first: short jobs


if __name__ == "__main__":
    main()
