"""The signed-in user's settings, stored per user so they follow the account to every device. Every key and value is
checked against the settings registry (app.settings_registry, generated from frontend/src/lib/settings/registry.ts):
an unknown key or an invalid value refuses the whole change with the reason for each key. `null` resets a key to its
default (it is removed from what is saved)."""

from fastapi import APIRouter, Body, Depends, HTTPException, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app import audit
from app import settings_registry as reg
from app.auth import current_user, same_origin
from app.db import get_db
from app.models import User

router = APIRouter()


@router.get("/settings")
async def get_settings(user: User = Depends(current_user)) -> dict:
    """What the user saved, in registry keys; keys never saved are absent, so the frontend keeps the defaults for them."""
    return reg.migrate_flat(user.settings or {})


@router.put("/settings", dependencies=[Depends(same_origin)])
async def put_settings(request: Request, patch: dict = Body(...), user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Apply a patch of settings: a value sets a key, null resets it. Refused (422) as a whole if any key is unknown or
    any value invalid, with each reason, so nothing is half-saved or silently dropped."""
    patch = reg.migrate_flat(patch)
    if wrong := reg.problems(patch):
        raise HTTPException(422, "; ".join(f"{p['key']} {p['reason']}" for p in wrong))
    saved = reg.migrate_flat(user.settings or {})
    for key, v in patch.items():
        if v is None:
            saved.pop(key, None)
        else:
            saved[key] = v
    user.settings = saved
    await db.commit()
    await audit.record(request, user.id, "settings.change", user.id, keys=sorted(patch))  # which ones, never their values
    return saved
