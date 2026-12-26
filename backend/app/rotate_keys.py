"""Re-encrypts every stored GitHub token with the current FERNET_KEY: python -m app.rotate_keys

During a rotation FERNET_KEY is the new key and FERNET_OLD_KEYS holds the previous one (docs/security/key-rotation.md). Prints
counts only, never a token. A token no configured key can read is left as it is and counted: its owner reconnects GitHub."""

import asyncio

from cryptography.fernet import InvalidToken
from sqlalchemy import select

from app.config import settings
from app.db import SessionLocal
from app.models import User


async def run() -> dict:
    out = {"rotated": 0, "unreadable": 0}
    async with SessionLocal() as db:
        for user in (await db.scalars(select(User).where(User.github_token_encrypted.is_not(None)))).all():
            try:
                user.github_token_encrypted = settings.fernet.rotate(bytes(user.github_token_encrypted))
                out["rotated"] += 1
            except InvalidToken:
                out["unreadable"] += 1
        await db.commit()
    return out


if __name__ == "__main__":
    print(asyncio.run(run()))
