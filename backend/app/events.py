"""Scan queue (RQ) and live events (Redis pub/sub), shared by the API and the worker.

Every event goes to the owning user's channel only, so a socket subscribed to
`cv:user:{id}` can never receive another user's jobs or logs."""

import json
import uuid

from redis import Redis
from redis.asyncio import Redis as AsyncRedis
from rq import Queue

from app.config import settings

QUEUE = "scans"  # tests use their own queue name
MAIL_QUEUE = "mail"  # feedback emails (app.mail): short jobs, taken before the next scan
# Longer than clone (3 min) + code review (batches, backoffs, retries) + the security stage (25 min wall clock).
JOB_TIMEOUT = 90 * 60
ACTIVE = ("cloning", "reviewing", "security", "validating")
FINISHED = ("done", "failed", "cancelled")
WAITING_LOCAL = "waiting_local"  # held, with no worker on it, until the developer retries (app.scans.resume)

# The jobs the API's own runner (app/runner.py) is running: the worker's startup recovery leaves them alone.
EMBEDDED_RUNNING = "cv:embedded:running"

# The API's async client, opened and closed by the app lifespan (it is bound to that event loop).
client: AsyncRedis | None = None


def channel(user_id: uuid.UUID | str) -> str:
    return f"cv:user:{user_id}"


def queue() -> Queue:
    return Queue(QUEUE, connection=Redis.from_url(settings.redis_url))


def mail_queue() -> Queue:
    return Queue(MAIL_QUEUE, connection=Redis.from_url(settings.redis_url))


def enqueue(job_id: uuid.UUID | str) -> None:
    queue().enqueue("app.pipeline.run_scan", str(job_id), job_id=str(job_id), job_timeout=JOB_TIMEOUT, result_ttl=0, failure_ttl=24 * 3600)


def drop(job_id: uuid.UUID | str) -> None:
    """Take a queued job off RQ. The worker also skips any job that is no longer `queued`."""
    queue().remove(str(job_id))


async def publish(user_id: uuid.UUID | str, event: dict, redis: AsyncRedis | None = None) -> None:
    await (redis or client).publish(channel(user_id), json.dumps(event, default=str))
