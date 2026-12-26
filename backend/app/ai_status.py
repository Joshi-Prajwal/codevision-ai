"""Can the assistant answer about this repository right now, and if not, until when? And the local model's state.

    GET /repos/{id}/ai-status       {mode, state, until, message}
    GET /api/local-model/status     {state, latencyMs, contextTier}  one health call, remembered 15 s (?fresh=true asks now)
    POST /api/local-model/test      {result, reason}  one tiny completion, and whether the model can run tools

`mode` is the repository's privacy mode (cloud, hybrid or local). `state` is "available" (a key can answer now),
"resting" (every eligible key is cooling down: `until` is the instant the first one is back, in UTC, which the UI shows in the
viewer's time zone) or "unavailable" (nothing eligible is set up, or every key was rejected: `message` says why in plain words).
Read-only, from the server's own bookkeeping: no model is called. No provider, model or host is ever named."""

import asyncio
import uuid

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import allowance, fixes, local_model, providers
from app.auth import current_user, same_origin
from app.db import get_db
from app.models import Repository, User

router = APIRouter()


@router.get("/api/local-model/status")
async def local_model_status(fresh: bool = False, user: User = Depends(current_user)) -> dict:
    await fixes.limit(user, "local-model-status", 30)
    return await asyncio.to_thread(local_model.status, fresh)


@router.post("/api/local-model/test", dependencies=[Depends(same_origin)])
async def local_model_test(user: User = Depends(current_user)) -> dict:
    await fixes.limit(user, "local-model-test", 3)
    return await asyncio.to_thread(local_model.test)


@router.get("/repos/{repo_id}/ai-status")
async def ai_status(repo_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    access = providers.Access.of(repo)
    chain = providers.chain(native=True)
    if not chain.configured("review", access):
        return {"mode": access.mode, "state": "unavailable", "until": None, "message": providers.unavailable("review", access, "assistant")}
    await allowance.sync()
    if out := providers.Chain(providers.load("assistant"), native=True).used_up("review", access):
        return {"mode": access.mode, "state": "unavailable", "until": None, "message": out}
    if chain.local_only("review", access) and all(chain.cooling(p) for p in chain.eligible("review", access)):
        return {"mode": access.mode, "state": "unavailable", "until": None, "message": f"{providers.LOCAL_DOWN}."}
    if (when := chain.resume_at("review", access)) is not None:
        return {"mode": access.mode, "state": "resting", "until": when.strftime("%Y-%m-%dT%H:%MZ"), "message": "Every model endpoint is resting."}
    if not any(chain.available(p) for p in chain.eligible("review", access)):
        return {"mode": access.mode, "state": "unavailable", "until": None, "message": "No model endpoint can answer right now."}
    return {"mode": access.mode, "state": "available", "until": None, "message": ""}
