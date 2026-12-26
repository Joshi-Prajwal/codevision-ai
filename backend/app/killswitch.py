"""One switch that stops new scans and every model call at once.

Set by the environment (KILL_SWITCH=true: needs a restart to clear) or by an admin (PUT /admin/kill-switch: a Redis key, read
on every check, so it takes effect immediately in the API and in every worker). Running scans stop at their next model
call. When the key can't be read the answer is "stopped": an outage never turns the switch off."""

import asyncio
import logging

from fastapi import HTTPException
from redis import Redis

from app import events
from app.config import settings

log = logging.getLogger("codevision.killswitch")
KEY = "cv:kill-switch"
STOPPED = "New scans and assistant replies are paused on this server right now. Nothing was started. Try again later."


async def engaged() -> bool:
    """Safe from any event loop: the worker's scans run on loops of their own, where the API's Redis client can't be used."""
    if settings.kill_switch:
        return True
    return await asyncio.to_thread(engaged_sync)


def engaged_sync() -> bool:
    """From a thread or process without the API's event loop (the worker, the gateway)."""
    if settings.kill_switch:
        return True
    try:
        client = Redis.from_url(settings.redis_url, socket_timeout=2, socket_connect_timeout=2)
        try:
            return bool(client.exists(KEY))
        finally:
            client.close()
    except Exception:  # noqa: BLE001
        log.warning("kill switch could not be read: treated as engaged")
        return True


async def require_off() -> None:
    if await engaged():
        raise HTTPException(503, STOPPED, headers={"Retry-After": "300"})


async def set_engaged(on: bool) -> None:
    if on:
        await events.client.set(KEY, "1")
    else:
        await events.client.delete(KEY)
