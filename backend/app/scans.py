"""Scan jobs: enqueue, cancel, re-scan, remove a repository, and the live WebSocket streams.

Sockets authenticate with the session cookie and must come from FRONTEND_URL (a cookie is
sent on cross-site WebSocket handshakes too). Each socket listens only to its user's
channel, so nobody ever receives another user's jobs or logs."""

import asyncio
import contextlib
import json
import logging
import uuid
from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from pydantic import Field
from sqlalchemy import delete, insert, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app import clone, events, headwatch, killswitch, local_model, providers, ratelimit
from app.auth import _session_user, current_user, same_origin
from app.config import settings
from app.db import SessionLocal, get_db
from app.models import AuditLog, EngineRun, Finding, Repository, ScanJob, ScanLog, User
from app.pipeline import log_out
from app.repos import Mode, job_out, queue_scan, remove_clones, repo_out, set_mode, severity_counts
from app.schemas import Strict

log = logging.getLogger("codevision.scans")
router = APIRouter()
MAX_LOG_LINES = 2000  # per snapshot
MAX_SOCKET_MESSAGE = 1024  # characters: what a browser sends here is one small JSON object
MAX_SOCKET_MESSAGES = 120  # per renewal period; a client past it is closed
SOCKET_RENEW_SECONDS = 60  # how often an open socket renews its slot and checks its session is still live


async def _owned_repo(db: AsyncSession, repo_id: uuid.UUID, user: User) -> Repository:
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    return repo


async def _last_job(db: AsyncSession, repo: Repository) -> ScanJob | None:
    return await db.scalar(select(ScanJob).where(ScanJob.repository_id == repo.id).order_by(ScanJob.queued_at.desc()).limit(1))


class ScanIn(Strict):
    repoId: uuid.UUID
    branch: str | None = Field(default=None, max_length=200)
    engines: list[Literal["review", "security"]] | None = Field(default=None, min_length=1)
    full: bool = False  # a full code review even when an incremental one would do
    mode: Mode | None = None  # the privacy mode for this and later scans (required once for an older private repository)
    cloudFallback: bool = False


@router.post("/scans", status_code=201, dependencies=[Depends(same_origin)])
async def start_scan(body: ScanIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    repo = await _owned_repo(db, body.repoId, user)
    last = await _last_job(db, repo)
    branch = body.branch or (last.branch if last else repo.default_branch)
    if not clone.BRANCH.fullmatch(branch):
        raise HTTPException(422, "That isn't a valid branch name.")
    engines = body.engines or (last.engines if last else ["review", "security"])
    set_mode(repo, body.mode, body.cloudFallback)
    return job_out(await queue_scan(db, repo, user, branch, engines, trigger="manual", full=body.full))


class RescanIn(Strict):
    full: bool = False
    engines: list[Literal["review", "security"]] | None = Field(default=None, min_length=1)  # default: the last scan's choice
    mode: Mode | None = None
    cloudFallback: bool = False


@router.post("/repos/{repo_id}/rescan", status_code=201, dependencies=[Depends(same_origin)])
async def rescan(repo_id: uuid.UUID, body: RescanIn | None = None, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """A fresh job on the branch's latest commit: every scan re-clones, so it always starts from HEAD. The code review of a
    repository that has a completed earlier scan covers only the files changed since it (`full: true` reviews everything)."""
    repo = await _owned_repo(db, repo_id, user)
    last = await _last_job(db, repo)
    engines = (body and body.engines) or (last.engines if last else ["review", "security"])
    if body:
        set_mode(repo, body.mode, body.cloudFallback)
    return job_out(await queue_scan(db, repo, user, last.branch if last else repo.default_branch, engines, trigger="rescan", full=bool(body and body.full)))


@router.get("/scans/{job_id}/engine")
async def engine_run(job_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The CodeVision Engine run for one scan: each analysis's state and the coverage map (what was examined and what was
    not, with reasons). Counters and kinds only — never a provider, model or host. Empty when the engine did not run."""
    job = await db.scalar(select(ScanJob).where(ScanJob.id == job_id, ScanJob.user_id == user.id))
    if not job:
        raise HTTPException(404, "Scan not found.")
    run = await db.scalar(select(EngineRun).where(EngineRun.scan_job_id == job_id))
    if run is None:
        return {"workers": {}, "coverage": None}
    return {"workers": run.workers or {}, "coverage": run.coverage}


@router.post("/scans/{job_id}/cancel", dependencies=[Depends(same_origin)])
async def cancel(job_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    job = await db.scalar(select(ScanJob).where(ScanJob.id == job_id, ScanJob.user_id == user.id))
    if not job:
        raise HTTPException(404, "Scan not found.")
    if job.status in events.FINISHED:
        return job_out(job)
    # The worker's next conditional write fails and it stops (killing git mid-clone).
    job = (
        await db.execute(
            update(ScanJob)
            .where(ScanJob.id == job.id, ScanJob.status.not_in(events.FINISHED))
            .values(status="cancelled", finished_at=datetime.now(UTC))
            .returning(ScanJob)
        )
    ).scalar_one_or_none() or job
    line = (await db.execute(insert(ScanLog).values(scan_job_id=job.id, channel="system", level="warn", message="cancelled by you").returning(ScanLog))).scalar_one()
    await db.commit()
    events.drop(job.id)
    await events.publish(user.id, {"type": "job", "job": job_out(job)})
    await events.publish(user.id, {"type": "log", "jobId": str(job.id), "log": log_out(line)})
    return job_out(job)


class ResumeIn(Strict):
    cloud: bool = False  # Hybrid only: run this one scan in Cloud


@router.post("/scans/{job_id}/resume", dependencies=[Depends(same_origin)])
async def resume(job_id: uuid.UUID, request: Request, body: ResumeIn | None = None, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """A scan waiting for the local model starts again from the top: Retry, once the model answers, or Run in Cloud, which only the
    developer can choose, for this scan, and which is recorded. What part of a run had stored goes first, so nothing counts twice."""
    job = await db.scalar(select(ScanJob).where(ScanJob.id == job_id, ScanJob.user_id == user.id))
    if not job:
        raise HTTPException(404, "Scan not found.")
    if job.status != events.WAITING_LOCAL:
        raise HTTPException(409, "This scan isn't waiting for the local model.")
    await killswitch.require_off()
    repo = await db.get(Repository, job.repository_id)
    mode = providers.Access.of(repo).mode
    values: dict = {"status": "queued", "progress": 0, "error": None}
    if body and body.cloud:
        if mode != "hybrid":
            raise HTTPException(409, "Only a Hybrid scan can run in Cloud. Local mode never reaches the cloud.")
        await _audit(db, request, user, "scan.run_in_cloud", job.id, repo=f"{repo.owner}/{repo.name}")
        values["cloud_override_at"] = datetime.now(UTC)
    elif mode != "cloud" and (await asyncio.to_thread(local_model.status, True))["state"] != "connected":
        raise HTTPException(409, "Local model not responding. Check that it is running.")
    await db.execute(delete(Finding).where(Finding.scan_job_id == job.id))
    job = (await db.execute(update(ScanJob).where(ScanJob.id == job.id, ScanJob.status == events.WAITING_LOCAL).values(**values).returning(ScanJob))).scalar_one_or_none()
    if job is None:  # cancelled in the same moment
        await db.rollback()
        raise HTTPException(409, "This scan isn't waiting for the local model.")
    await db.commit()
    events.enqueue(job.id)
    await events.publish(user.id, {"type": "job", "job": job_out(job)})
    return job_out(job)


async def _audit(db: AsyncSession, request: Request, user: User, action: str, target: uuid.UUID, **detail) -> None:
    """Record a destructive action (or a refused attempt) before it happens, and log it."""
    entry = {
        "user_id": user.id,
        "action": action,
        "target_id": str(target),
        "request_id": getattr(request.state, "request_id", None),
        "origin": request.headers.get("origin"),
        "detail": {**detail, "user_agent": (request.headers.get("user-agent") or "")[:200]},
    }
    db.add(AuditLog(**entry))
    await db.commit()
    log.warning("audit %s user=%s target=%s request=%s origin=%s %s", action, user.id, target, entry["request_id"], entry["origin"], detail)


@router.delete("/repos/{repo_id}", status_code=204, dependencies=[Depends(same_origin)])
async def remove_repo(
    repo_id: uuid.UUID,
    request: Request,
    confirm: str | None = Header(default=None, alias="X-Confirm-Delete"),
    user: User = Depends(current_user),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Owner only; idempotent. Only the Remove dialog can do this: it sends the repository's name (what the
    user was shown) in X-Confirm-Delete, and a request without it is refused. Every delete — and every
    refused attempt — is written to the audit log. Rows go by cascade (jobs → logs, findings, explanations,
    fixes, reports)."""
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if repo:
        full_name = f"{repo.owner}/{repo.name}"
        if (confirm or "").lower() != full_name.lower():  # GitHub names are case-insensitive
            await _audit(db, request, user, "repo.delete.refused", repo.id, repo=full_name, reason="missing or wrong confirmation")
            raise HTTPException(400, "Removing a repository has to be confirmed in the app.")
        await _audit(db, request, user, "repo.delete", repo.id, repo=full_name)
        waiting = (await db.scalars(select(ScanJob.id).where(ScanJob.repository_id == repo.id, ScanJob.status == "queued"))).all()
        await db.delete(repo)  # a running job stops at its next write: its row is gone
        await db.commit()
        for job_id in waiting:
            events.drop(job_id)
        await asyncio.to_thread(remove_clones, repo_id)
        await events.publish(user.id, {"type": "removed", "repoId": str(repo_id)})
    return Response(status_code=204)


# ── Live streams ─────────────────────────────────────────────


async def _socket_user(ws: WebSocket) -> User | None:
    if ws.headers.get("origin") != settings.frontend_url:
        return None
    async with SessionLocal() as db:
        return await _session_user(ws, db)


async def _admit(ws: WebSocket, user: User) -> tuple[str, str] | None:
    """(slot, address) for one more live socket, or None when this account or address has its maximum, or a budget is spent."""
    address = ratelimit.address_of(ws.scope)
    try:
        if settings.rate_limit_enabled and await ratelimit.hit(events.client, f"cv:rl:ws:{address}", 60, 60):
            return None
        slot = await ratelimit.socket_slot(events.client, user.id, address)
    except Exception:  # noqa: BLE001 - no Redis, no live stream either way: refused, never unlimited
        log.warning("a live socket could not be admitted")
        return None
    return (slot, address) if slot else None


async def _stream(ws: WebSocket, user: User, snapshot, wanted, on_message=None) -> None:
    """Subscribe first (so nothing is missed), send the snapshot, then forward wanted events
    until the client goes away. The client reconnects and gets a fresh snapshot. `on_message`: what the client may send (the queue
    socket only: which branch it shows, and whether the tab is visible)."""
    admitted = await _admit(ws, user)
    if admitted is None:
        await ws.close(code=1013)  # try again later
        return
    slot, address = admitted
    pubsub = events.client.pubsub()
    await pubsub.subscribe(events.channel(user.id))
    await ws.accept()
    received = 0

    async def forward():
        async for message in pubsub.listen():
            if message["type"] == "message":
                event = json.loads(message["data"])
                if wanted(event):
                    await ws.send_json(event)

    async def until_closed():
        nonlocal received
        with contextlib.suppress(WebSocketDisconnect):
            while True:
                text = await ws.receive_text()  # also how the close is noticed
                received += 1
                if received > MAX_SOCKET_MESSAGES:
                    await ws.close(code=1008)
                    return
                if on_message is not None and len(text) <= MAX_SOCKET_MESSAGE:
                    await on_message(text)

    async def still_allowed():
        """Signing out, deleting the account or the session's limits end an open socket too."""
        nonlocal received
        while True:
            await asyncio.sleep(SOCKET_RENEW_SECONDS)
            received = 0
            async with SessionLocal() as db:
                if not await _session_user(ws, db):
                    await ws.close(code=1008)
                    return
            await ratelimit.renew_slot(events.client, user.id, address, slot)

    try:
        await ws.send_json(await snapshot())
        tasks = [asyncio.create_task(forward()), asyncio.create_task(until_closed()), asyncio.create_task(still_allowed())]
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for t in pending:
            t.cancel()
        for t in done:
            if (e := t.exception()) and not isinstance(e, WebSocketDisconnect):
                log.warning("live stream ended: %r", e)
    except WebSocketDisconnect:
        pass
    finally:
        await pubsub.unsubscribe()
        await pubsub.aclose()
        with contextlib.suppress(Exception):
            await ratelimit.release_slot(events.client, user.id, address, slot)


@router.websocket("/ws/queue")
async def queue_socket(ws: WebSocket):
    """Every job update, new job and removed repository for the signed-in user."""
    user = await _socket_user(ws)
    if not user:
        await ws.close(code=1008)
        return

    async def snapshot():
        async with SessionLocal() as db:
            repos = (await db.scalars(select(Repository).where(Repository.user_id == user.id).order_by(Repository.created_at))).all()
            jobs = (await db.scalars(select(ScanJob).where(ScanJob.user_id == user.id).order_by(ScanJob.queued_at))).all()
            counts = await severity_counts(db, [j.id for j in jobs])
        return {"type": "snapshot", "repos": [repo_out(r, jobs) for r in repos], "queue": [job_out(j, counts.get(j.id)) for j in jobs]}

    sock = headwatch.Sock(user.id)

    async def on_message(text: str) -> None:
        """{"type": "watch", "repoId", "branch", "visible"} | {"type": "visible", "visible"} | {"type": "unwatch"}. Anything else is ignored."""
        try:
            m = json.loads(text)
            kind = m.get("type") if isinstance(m, dict) else None
            if kind == "watch" and isinstance(m.get("branch"), str) and clone.BRANCH.fullmatch(m["branch"]):
                repo_id = uuid.UUID(str(m.get("repoId")))
                async with SessionLocal() as db:  # only a repository this user owns
                    if await db.scalar(select(Repository.id).where(Repository.id == repo_id, Repository.user_id == user.id)):
                        headwatch.watch(sock, repo_id, m["branch"], bool(m.get("visible", True)))
            elif kind == "visible":
                headwatch.set_visible(sock, bool(m.get("visible")))
            elif kind == "unwatch":
                headwatch.drop(sock)
        except (ValueError, TypeError):
            return

    try:
        await _stream(ws, user, snapshot, lambda e: e["type"] in ("job", "removed", "head"), on_message)
    finally:
        headwatch.drop(sock)


@router.websocket("/ws/scans/{job_id}")
async def scan_socket(ws: WebSocket, job_id: uuid.UUID):
    """One job: its status, progress and log lines (all lines so far, then live)."""
    user = await _socket_user(ws)
    async with SessionLocal() as db:
        owned = user and await db.scalar(select(ScanJob.id).where(ScanJob.id == job_id, ScanJob.user_id == user.id))
    if not owned:  # someone else's job looks exactly like a missing one
        await ws.close(code=1008)
        return

    async def snapshot():
        async with SessionLocal() as db:
            job = await db.get(ScanJob, job_id)
            lines = (await db.scalars(select(ScanLog).where(ScanLog.scan_job_id == job_id).order_by(ScanLog.id).limit(MAX_LOG_LINES))).all()
        return {"type": "snapshot", "job": job_out(job) if job else None, "logs": [log_out(line) for line in lines]}

    def wanted(e: dict) -> bool:
        return (e["type"] == "job" and e["job"]["id"] == str(job_id)) or (e["type"] == "log" and e["jobId"] == str(job_id))

    await _stream(ws, user, snapshot, wanted)
