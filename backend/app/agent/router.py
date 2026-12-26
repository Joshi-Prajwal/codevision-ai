"""The assistant's HTTP API, mounted under /agent. A signed-in user reaches only their own sessions, repositories and actions.

    POST  /agent/sessions                      start a session on one of your repositories (Manual, the repository's mode or stricter)
    GET   /agent/sessions?repoId=&q=           History: your conversations about a repository (search, newest first)
    GET   /agent/sessions/{id}                 the session, its messages, tool calls and plan
    PATCH /agent/sessions/{id}                 rename a conversation
    POST  /agent/sessions/{id}/reopen          open a conversation from History (a closed one opens again in Manual)
    DELETE /agent/sessions/{id}                delete a conversation (refused while it runs or when it opened a pull request)
    POST  /agent/sessions/{id}/messages        a message (or {"continue": true} after an approval): server-sent events
    PATCH /agent/sessions/{id}/approval-mode   Manual / Assisted auto / Full auto (raising it needs the exact confirmation text)
    GET   /agent/tools                         the tools, approval modes with their confirmation text, modes and limits
    POST  /agent/actions/{id}/approve|reject   decide a waiting tool call (idempotent: a second approve opens nothing new)
    POST  /agent/sessions/{id}/stop            stop now: nothing else runs, waiting calls are rejected
    GET   /agent/change-sets/{id}              a one-shot fix's change set: its plan, edits (as hunks), drops and verification
    PATCH /agent/change-sets/{id}/decisions    accept or reject hunks ({"hunks": {id: true|false}})
    POST  /agent/change-sets/{id}/approve      the ONE approval (every mode): one branch, one commit per finding, one pull request
    POST  /agent/change-sets/{id}/undo         remove the whole pull request (or open one revert pull request once merged)
    GET   /agent/change-sets/{id}/patch        the accepted changes as one patch, to apply by hand"""

import asyncio
import json
import uuid
from datetime import UTC, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app import approvals, fixes, killswitch, local_model, providers, settings_registry
from app.agent import changeset, loop, policy, tools
from app.auth import current_user, same_origin
from app.config import settings
from app.db import SessionLocal, get_db
from app.models import AgentAction, AgentMessage, AgentPlan, AgentSession, ChangeSet, Finding, Repository, ScanJob, User

router = APIRouter(prefix="/agent")
OFF = "The assistant is turned off."


def _require_enabled(user: User) -> None:
    if not settings.agent_beta_enabled:
        raise HTTPException(403, f"{OFF} It isn't available on this server.")
    if not loop.enabled(user):
        raise HTTPException(403, f"{OFF} Turn it on in Settings → Analysis.")


async def _own_session(db: AsyncSession, user: User, session_id: uuid.UUID, lock: bool = False) -> tuple[AgentSession, Repository]:
    q = select(AgentSession, Repository).join(Repository, Repository.id == AgentSession.repository_id).where(AgentSession.id == session_id, AgentSession.user_id == user.id, Repository.user_id == user.id)
    if lock:
        q = q.with_for_update(of=AgentSession)
    row = (await db.execute(q)).first()
    if not row:
        raise HTTPException(404, "Session not found.")
    return row[0], row[1]


# ── Sessions ──────────────────────────────────────────────────────────────────


class SessionIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    repoId: uuid.UUID
    findingId: uuid.UUID | None = None
    mode: Literal["cloud", "hybrid", "local"] | None = None
    effort: Literal["fast", "balanced", "thorough"] = "balanced"


@router.post("/sessions", dependencies=[Depends(same_origin)], status_code=201)
async def create_session(body: SessionIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """A new session: always Manual. Its mode is the repository's privacy mode or a stricter one, never looser."""
    _require_enabled(user)
    await fixes.limit(user, "agent-session", 10)
    repo = await db.scalar(select(Repository).where(Repository.id == body.repoId, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    if body.findingId and not await db.scalar(select(Finding.id).join(ScanJob, ScanJob.id == Finding.scan_job_id).where(Finding.id == body.findingId, ScanJob.repository_id == repo.id)):
        raise HTTPException(404, "Finding not found in this repository.")
    base = providers.Access.of(repo).mode
    mode = body.mode or base
    if providers.STRICTNESS[mode] < providers.STRICTNESS[base]:
        raise HTTPException(422, f"This repository is set to {base.title()}: a session can use {base.title()} or a stricter mode, never a looser one.")
    # At most AGENT_MAX_OPEN_SESSIONS open sessions: starting another closes the oldest.
    open_ids = (await db.scalars(select(AgentSession.id).where(AgentSession.user_id == user.id, AgentSession.status != "closed").order_by(AgentSession.updated_at.desc()))).all()
    if len(open_ids) >= settings.agent_max_open_sessions:
        await db.execute(update(AgentSession).where(AgentSession.id.in_(open_ids[settings.agent_max_open_sessions - 1:])).values(status="closed", stop_requested=True))
    # The user's budgets (Settings → Assistant), never above the server's ceilings; every session still starts in Manual.
    # (a user who never set them gets the server's defaults; the token budget can never exceed the server's, nor the PR cap 10)
    saved = settings_registry.migrate_flat(user.settings or {})
    budget = min(settings.agent_token_budget, int(saved.get("assistant.tokenBudget", settings.agent_token_budget)))
    # Effort: Fast halves the budget, Thorough may use the server's whole budget (its ceiling), Balanced the user's.
    budget = {"fast": max(1000, budget // 2), "thorough": settings.agent_token_budget}.get(body.effort, budget)
    cap = max(1, min(10, int(saved.get("assistant.prCap", settings.agent_pr_cap))))
    s = AgentSession(user_id=user.id, repository_id=repo.id, finding_id=body.findingId, mode=mode, effort=body.effort, approval_mode="manual", token_budget=budget, pr_cap=cap)
    db.add(s)
    await db.commit()
    await fixes._audit(request, user, "agent.session.create", s.id, repo=f"{repo.owner}/{repo.name}", mode=mode)
    return loop.session_out(s, loop.auto_allowed(user))


@router.get("/sessions/{session_id}")
async def get_session(session_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    s, _ = await _own_session(db, user, session_id)
    msgs = (await db.scalars(select(AgentMessage).where(AgentMessage.session_id == s.id).order_by(AgentMessage.created_at))).all()
    acts = (await db.scalars(select(AgentAction).where(AgentAction.session_id == s.id).order_by(AgentAction.created_at))).all()
    plan = await db.scalar(select(AgentPlan).where(AgentPlan.session_id == s.id).order_by(AgentPlan.created_at.desc()).limit(1))
    sets = (await db.scalars(select(ChangeSet).where(ChangeSet.session_id == s.id).order_by(ChangeSet.created_at))).all()
    return {
        "session": loop.session_out(s, loop.auto_allowed(user)),
        "messages": [{"id": str(m.id), "role": m.role, "text": m.content, "at": m.created_at.isoformat()} for m in msgs],
        "actions": [loop.action_out(a) for a in acts],
        "plan": {"id": str(plan.id), "steps": plan.steps} if plan else None,
        "changeSets": [changeset.out(c) for c in sets],
    }


# ── History ───────────────────────────────────────────────────────────────────

_FIRST = select(AgentMessage.content).where(AgentMessage.session_id == AgentSession.id, AgentMessage.role == "user").order_by(AgentMessage.created_at).limit(1).correlate(AgentSession).scalar_subquery()


def _history_row(s: AgentSession, first: str | None) -> dict:
    return {
        "id": str(s.id), "title": s.title or (first or "New conversation")[:80], "named": s.title is not None, "mode": s.mode, "effort": s.effort or "balanced",
        "status": s.status, "createdAt": s.created_at.isoformat() if s.created_at else None, "updatedAt": s.updated_at.isoformat() if s.updated_at else None,
    }


@router.get("/sessions")
async def list_sessions(repoId: uuid.UUID, q: Annotated[str, StringConstraints(max_length=200)] | None = None, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """This user's conversations about one repository, newest first (at most 100), with a search over titles and first messages.
    Conversations without a single message are left out: they are only a started session."""
    query = select(AgentSession, _FIRST.label("first")).where(AgentSession.user_id == user.id, AgentSession.repository_id == repoId)
    if q and q.strip():
        query = query.where(func.coalesce(AgentSession.title, _FIRST, "").icontains(q.strip(), autoescape=True))  # % and _ are text
    rows = (await db.execute(query.order_by(AgentSession.updated_at.desc()).limit(100))).all()
    return {"sessions": [_history_row(s, first) for s, first in rows if first is not None or s.title is not None]}


class RenameIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Annotated[str, StringConstraints(strip_whitespace=True, max_length=120)] | None = None


@router.patch("/sessions/{session_id}", dependencies=[Depends(same_origin)])
async def rename_session(session_id: uuid.UUID, body: RenameIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Rename a conversation (a blank title goes back to its first message)."""
    s, _ = await _own_session(db, user, session_id)
    s.title = loop.mask_text(body.title) if body.title else None
    await db.commit()
    await db.refresh(s)
    first = await db.scalar(select(AgentMessage.content).where(AgentMessage.session_id == s.id, AgentMessage.role == "user").order_by(AgentMessage.created_at).limit(1))
    return _history_row(s, first)


@router.post("/sessions/{session_id}/reopen", dependencies=[Depends(same_origin)])
async def reopen_session(session_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Open a conversation from History. A closed one is opened again in Manual (the oldest open one closes beyond the cap)."""
    _require_enabled(user)
    s, _ = await _own_session(db, user, session_id, lock=True)
    if s.status == "closed":
        others = (await db.scalars(select(AgentSession.id).where(AgentSession.user_id == user.id, AgentSession.status != "closed", AgentSession.id != s.id).order_by(AgentSession.updated_at.desc()))).all()
        if len(others) >= settings.agent_max_open_sessions:
            await db.execute(update(AgentSession).where(AgentSession.id.in_(others[settings.agent_max_open_sessions - 1:])).values(status="closed", stop_requested=True))
        s.status, s.approval_mode, s.stop_requested = "idle", "manual", False
    await db.commit()
    await db.refresh(user)  # (the commit expired it; get_session reads its settings)
    return await get_session(session_id, user, db)


@router.delete("/sessions/{session_id}", dependencies=[Depends(same_origin)], status_code=204)
async def delete_session(session_id: uuid.UUID, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> Response:
    """Delete a conversation and everything in it. Refused while it runs, and for one that opened a pull request: that one is
    kept so the pull request can still be undone from it."""
    s, repo = await _own_session(db, user, session_id, lock=True)
    if s.status == "running":
        raise HTTPException(409, "The assistant is still working in this conversation. Stop it first.")
    opened = await db.scalar(select(ChangeSet.id).where(ChangeSet.session_id == s.id, ChangeSet.pr_number.is_not(None)).limit(1)) or await db.scalar(
        select(AgentAction.id).where(AgentAction.session_id == s.id, AgentAction.tool == "open_pull_request", AgentAction.status == "done").limit(1)
    )
    if opened:
        raise HTTPException(409, "This conversation opened a pull request, so it is kept: you can still undo the pull request from it.")
    await db.delete(s)
    await db.commit()
    await fixes._audit(request, user, "agent.session.delete", session_id, repo=f"{repo.owner}/{repo.name}")
    return Response(status_code=204)


class ModeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    approvalMode: Literal["manual", "assisted", "full"]
    confirmation: Annotated[str, StringConstraints(max_length=2000)] | None = None
    prCap: Annotated[int, Field(ge=1, le=10)] | None = None


@router.patch("/sessions/{session_id}/approval-mode", dependencies=[Depends(same_origin)])
async def set_approval_mode(session_id: uuid.UUID, body: ModeIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The only way the approval mode changes: Manual any time; Assisted or Full auto only when auto modes are allowed (server
    and user setting) and the request carries the exact confirmation text the dialog showed. Audit-logged."""
    _require_enabled(user)
    s, repo = await _own_session(db, user, session_id, lock=True)
    if body.approvalMode != "manual":
        if not loop.auto_allowed(user):
            await db.commit()
            raise HTTPException(409, "Auto modes are turned off" + (" on this server." if not settings.agent_auto_approve_enabled else " in your Settings."))
        if body.confirmation != policy.confirmation_text(body.approvalMode):
            await db.commit()
            await fixes._audit(request, user, "agent.approval_mode.refused", s.id, repo=f"{repo.owner}/{repo.name}", wanted=body.approvalMode)
            raise HTTPException(400, "Turning on an auto mode has to be confirmed in the app.")
    before = s.approval_mode
    s.approval_mode = body.approvalMode
    if body.prCap is not None:
        s.pr_cap = body.prCap
    await db.commit()
    await fixes._audit(request, user, "agent.approval_mode", s.id, repo=f"{repo.owner}/{repo.name}", before=before, after=s.approval_mode, prCap=s.pr_cap, at=datetime.now(UTC).isoformat())
    return loop.session_out(s, loop.auto_allowed(user))


@router.get("/tools")
async def list_tools(user: User = Depends(current_user)) -> dict:
    local = (await asyncio.to_thread(local_model.status))["state"]
    chain = providers.Chain(providers.load("assistant"), native=True)  # what the assistant's lane can use
    side = {"connected": "available", "unreachable": "not detected"}.get(local, "needs local model")
    return {
        "enabled": loop.enabled(user), "serverEnabled": settings.agent_beta_enabled, "autoAllowed": loop.auto_allowed(user),
        "tools": [{"name": n, "args": a, "does": d, "kind": "read" if n in policy.READ_ONLY else "write" if n in policy.WRITES else "costly"} for n, (a, d) in tools.DESCRIPTIONS.items()],
        "approvalModes": [{"id": m, "confirmation": policy.confirmation_text(m)} for m in policy.MODES],
        "ceilings": list(policy.CEILINGS),
        # Hybrid and Local need a local model server: without one configured they say so ("needs local model"), never "not detected".
        "modes": {"cloud": "available" if chain.configured("review", providers.Access(public=True)) else "not configured",
                  "hybrid": side, "local": side},
        "chatOnly": local_model.chat_only(),
        "limits": {"steps": settings.agent_max_steps, "stepsFullAuto": settings.agent_max_steps_full_auto, "tokenBudget": settings.agent_token_budget,
                   "prCap": settings.agent_pr_cap, "prCapMax": 10, "timeoutSeconds": settings.agent_turn_timeout_seconds},
    }


# ── Messages (server-sent events) ─────────────────────────────────────────────


class MessageIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    message: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)] | None = None
    carryOn: bool = Field(default=False, alias="continue")
    findingId: uuid.UUID | None = None
    path: Annotated[str, StringConstraints(max_length=400)] | None = None


def _sse(event: dict) -> str:
    return f"data: {json.dumps(event, ensure_ascii=False, default=str)}\n\n"


@router.post("/sessions/{session_id}/messages", dependencies=[Depends(same_origin)])
async def send_message(session_id: uuid.UUID, body: MessageIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> StreamingResponse:
    _require_enabled(user)
    if body.message is None and not body.carryOn:
        raise HTTPException(422, "Send a message, or continue after an approval.")
    s, repo = await _own_session(db, user, session_id)
    if s.status == "closed":
        raise HTTPException(409, "This session is closed. Start a new one.")
    await fixes.limit(user, "agent", 10)
    await killswitch.require_off()
    # One turn at a time per session, claimed in one statement.
    claimed = (await db.execute(update(AgentSession).where(AgentSession.id == s.id, AgentSession.status != "running").values(status="running", stop_requested=False if body.message else AgentSession.stop_requested).returning(AgentSession.id))).first()
    await db.commit()
    if not claimed:
        raise HTTPException(409, "The assistant is still working on the last message. Wait for it, or press Stop.")
    extra = {"findingId": str(body.findingId) if body.findingId else (str(s.finding_id) if s.finding_id else None), "path": body.path}

    async def stream():
        async with SessionLocal() as own:
            session, repo_row = await _own_session(own, user, session_id)
            ctx = tools.Ctx(own, request, user, session, repo_row)
            try:
                async for event in loop.run_turn(ctx, body.message, extra):
                    yield _sse(event)
            except Exception:  # noqa: BLE001 - never leave the client without an ending
                loop.log_failure(session_id)
                yield _sse({"type": "state", "state": "error", "message": "Something went wrong in the assistant. Nothing else will run; try again."})
            yield _sse({"type": "done", "session": loop.session_out(session, loop.auto_allowed(user))})

    return StreamingResponse(stream(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ── Approvals and Stop ────────────────────────────────────────────────────────


async def _own_action(db: AsyncSession, user: User, action_id: uuid.UUID) -> tuple[AgentAction, AgentSession, Repository]:
    row = (
        await db.execute(
            select(AgentAction, AgentSession, Repository).join(AgentSession, AgentSession.id == AgentAction.session_id).join(Repository, Repository.id == AgentSession.repository_id)
            .where(AgentAction.id == action_id, AgentSession.user_id == user.id).with_for_update(of=AgentAction)
        )
    ).first()
    if not row:
        raise HTTPException(404, "Action not found.")
    return row[0], row[1], row[2]


@router.post("/actions/{action_id}/approve", dependencies=[Depends(same_origin)])
async def approve(action_id: uuid.UUID, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Run a waiting tool call with the developer's approval. Idempotent: an action already decided is returned as it is."""
    _require_enabled(user)
    action, s, repo = await _own_action(db, user, action_id)  # a second approve waits here, then sees it decided
    if action.status != "proposed":
        await db.commit()
        return {"action": loop.action_out(action), "session": loop.session_out(s, loop.auto_allowed(user))}
    if s.stop_requested or s.status == "closed":
        action.status, action.decided_at = "rejected", loop.now()
        action.result = {**(action.result or {}), "note": "The session was stopped"}
        await db.commit()
        return {"action": loop.action_out(action), "session": loop.session_out(s, loop.auto_allowed(user))}
    action.status, action.approved_by, action.decided_at = "approved", user.id, loop.now()
    await db.commit()
    if action.tool == "fix_findings":
        # The one-shot fix runs in the turn that carries on ({"continue": true}), so its progress streams to the browser.
        await fixes._audit(request, user, "agent.action.approve", s.id, repo=f"{repo.owner}/{repo.name}", tool=action.tool, action_id=str(action.id))
        if s.status == "waiting":
            s.status = "idle"
            await db.commit()
        return {"action": loop.action_out(action), "session": loop.session_out(s, loop.auto_allowed(user))}
    ctx = tools.Ctx(db, request, user, s, repo)
    if action.tool == "open_pull_request":
        # This click is the developer's approval of this one pull request: an approval record for exactly this fix's diff,
        # used once by the approve flow. Nothing in the conversation can make one.
        try:
            fix_id = uuid.UUID(str(action.args.get("fix_id")))
            ctx.approval_id = (await approvals.grant(db, request, user, "fix", fix_id, "assistant")).id
        except (ValueError, HTTPException):
            ctx.approval_id = None  # the approve flow then refuses it, and the card says why
    floor, owner, lane = providers.mode_floor.set(s.mode), providers.owner.set(user.id), providers.lane.set("assistant")
    try:
        await fixes._audit(request, user, "agent.action.approve", s.id, repo=f"{repo.owner}/{repo.name}", tool=action.tool, action_id=str(action.id))
        await loop.execute(ctx, action, "manual")
    finally:
        providers.mode_floor.reset(floor)
        providers.owner.reset(owner)
        providers.lane.reset(lane)
    if s.status == "waiting":
        s.status = "idle"
    await db.commit()
    return {"action": loop.action_out(action), "session": loop.session_out(s, loop.auto_allowed(user))}


@router.post("/actions/{action_id}/reject", dependencies=[Depends(same_origin)])
async def reject(action_id: uuid.UUID, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    action, s, repo = await _own_action(db, user, action_id)
    if action.status == "proposed":
        action.status, action.approved_by, action.decided_at = "rejected", user.id, loop.now()
        action.result = {**(action.result or {}), "note": "Rejected by the developer"}
        if s.status == "waiting":
            s.status = "idle"
        await db.commit()
        await fixes._audit(request, user, "agent.action.reject", s.id, repo=f"{repo.owner}/{repo.name}", tool=action.tool, action_id=str(action.id))
    else:
        await db.commit()
    return {"action": loop.action_out(action), "session": loop.session_out(s, loop.auto_allowed(user))}


@router.post("/sessions/{session_id}/stop", dependencies=[Depends(same_origin)])
async def stop(session_id: uuid.UUID, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Stop now: the running turn halts before its next step or tool, and every waiting tool call is rejected."""
    s, repo = await _own_session(db, user, session_id)
    await db.execute(update(AgentSession).where(AgentSession.id == s.id).values(stop_requested=True, status="stopped"))
    waiting = (await db.scalars(select(AgentAction).where(AgentAction.session_id == s.id, (AgentAction.status == "proposed") | ((AgentAction.status == "approved") & (AgentAction.tool == "fix_findings"))).with_for_update())).all()
    for a in waiting:
        a.status, a.decided_at, a.result = "rejected", loop.now(), {**(a.result or {}), "note": "Stopped"}
    await db.commit()
    await fixes._audit(request, user, "agent.stop", s.id, repo=f"{repo.owner}/{repo.name}", rejected=len(waiting))
    await db.refresh(s)
    return {"session": loop.session_out(s, loop.auto_allowed(user)), "rejected": len(waiting)}


# ── Change sets (the one-shot fix) ────────────────────────────────────────────


@router.get("/change-sets/{set_id}")
async def get_change_set(set_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    cs, _, _ = await changeset.own(db, user, set_id)
    return changeset.out(cs)


class DecisionsIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    hunks: Annotated[dict[Annotated[str, StringConstraints(max_length=40)], bool], Field(max_length=500)]


@router.patch("/change-sets/{set_id}/decisions", dependencies=[Depends(same_origin)])
async def decide_change_set(set_id: uuid.UUID, body: DecisionsIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    cs, _, _ = await changeset.own(db, user, set_id, lock=True)
    try:
        changeset.decide(cs, body.hunks)
    except HTTPException:
        await db.commit()
        raise
    await db.commit()
    return changeset.out(cs)


class ConfirmIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    confirm: bool = False
    approvalId: uuid.UUID | None = None  # the developer's approval of exactly this change set (POST /approvals)


@router.post("/change-sets/{set_id}/approve", dependencies=[Depends(same_origin)])
async def approve_change_set(set_id: uuid.UUID, body: ConfirmIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The one approval, in every approval mode: nothing in the conversation can call this, only the developer's click."""
    _require_enabled(user)
    if not body.confirm:
        raise HTTPException(400, "Approving a change set has to be confirmed in the app.")
    await fixes.limit(user, "agent-approve", 10)
    return await changeset.approve(db, request, user, set_id, body.approvalId)


@router.post("/change-sets/{set_id}/undo", dependencies=[Depends(same_origin)])
async def undo_change_set(set_id: uuid.UUID, body: ConfirmIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    if not body.confirm:
        raise HTTPException(400, "Undoing a change set has to be confirmed in the app.")
    return await changeset.undo(db, request, user, set_id)  # a GitHub failure is answered by the app's GitHubError handler


@router.get("/change-sets/{set_id}/patch")
async def change_set_patch(set_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> Response:
    cs, _, _ = await changeset.own(db, user, set_id)
    text = changeset.combined_patch(cs)
    if not text:
        raise HTTPException(404, "There is no accepted change to download.")
    return Response(text, media_type="text/x-diff", headers={"Content-Disposition": f'attachment; filename="codevision-change-set-{str(cs.id)[:8]}.patch"', "X-Content-Type-Options": "nosniff"})
