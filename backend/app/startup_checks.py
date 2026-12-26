"""In production the app refuses to start on anything left over from development (fail closed): no default or weak secret,
no missing sign-in configuration, nothing but https. Each problem is one line naming the setting, never its value."""

import logging
import time
from pathlib import Path
from urllib.parse import urlsplit

from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.script import ScriptDirectory
from alembic.util import CommandError
from cryptography.fernet import Fernet
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

from app.config import Settings

WEAK = ("change-me", "changeme", "secret", "password", "codevision", "example", "placeholder", "test", "dev")
DEV_DB_PASSWORDS = {"codevision", "postgres", "password", ""}


def problems(s: Settings) -> list[str]:
    """What is wrong with these settings for production. Empty outside production."""
    if not s.production:
        return []
    out = []
    secret = s.session_secret or ""
    if len(secret) < 32 or len(set(secret)) < 12 or any(secret.lower().startswith(w) for w in WEAK):
        out.append("SESSION_SECRET is missing, short or a placeholder (32 random characters or more)")
    try:
        Fernet(s.fernet_key)
    except (ValueError, TypeError):
        out.append("FERNET_KEY isn't a valid Fernet key")
    if s.fernet_key and s.fernet_key == s.session_secret:
        out.append("FERNET_KEY and SESSION_SECRET must be different")
    for name, url in (("FRONTEND_URL", s.frontend_url), ("BACKEND_URL", s.backend_url)):
        if urlsplit(url).scheme != "https":
            out.append(f"{name} must be https")
    if urlsplit(s.database_url).password in DEV_DB_PASSWORDS or urlsplit(s.database_url).password is None:
        out.append("DATABASE_URL has no password, or a development one")
    if urlsplit(s.redis_url).password is None:
        out.append("REDIS_URL has no password")
    if not (s.github_client_id and s.github_client_secret) and not (s.google_client_id and s.google_client_secret):
        out.append("No sign-in provider is configured (GITHUB_CLIENT_ID/SECRET or GOOGLE_CLIENT_ID/SECRET)")
    if s.smtp_host and not s.smtp_password:
        out.append("SMTP_HOST is set without SMTP_PASSWORD")
    return out


def enforce(s: Settings) -> None:
    if found := problems(s):
        raise SystemExit("Refusing to start in production:\n  - " + "\n  - ".join(found))


# ── The database schema ───────────────────────────────────────────────────────
# The code expects the database at the head of backend/alembic/versions. A database that is behind (code pulled, update not run)
# or ahead (older code on a newer database) makes queries fail in ways that look like anything else, so it is checked here.
# Production refuses to start; development starts, says so loudly, and answers 503 `schema_out_of_date` until the update is run.
# The revision ids go to the server log only: nothing that leaves the server names a revision, table or column.

log = logging.getLogger("codevision.api")
BACKEND = Path(__file__).resolve().parents[1]
RECHECK_SECONDS = 2.0
UPDATE_COMMAND = "python -m alembic upgrade head"

schema_ok = True  # False only while the database is known to be behind or ahead (development; production never starts that way)
schema_state = "ok"  # "ok", "behind" or "ahead"
_checked_at = 0.0


def head_revision() -> str:
    """The newest revision in the migration scripts (read from the files, not a number kept here)."""
    return ScriptDirectory.from_config(Config(str(BACKEND / "alembic.ini"))).get_current_head()


def compare(current: str | None, head: str) -> str:
    """ok / behind / ahead for the database's revision against the code's head. A revision these scripts don't know is ahead."""
    if current == head:
        return "ok"
    if current is None:
        return "behind"
    try:
        ScriptDirectory.from_config(Config(str(BACKEND / "alembic.ini"))).get_revision(current)
    except CommandError:
        return "ahead"
    return "behind"


async def check_schema(s: Settings) -> None:
    """Sets schema_ok / schema_state. Production: raises SystemExit when the database is behind or ahead. A database that can't
    be reached changes nothing here (the requests and /healthz say so)."""
    global schema_ok, schema_state, _checked_at
    _checked_at = time.monotonic()
    head = head_revision()
    engine = create_async_engine(s.database_url, poolclass=NullPool)  # its own, closed again: the worker calls this in a loop of its own
    try:
        async with engine.connect() as connection:
            current = await connection.run_sync(lambda sync: MigrationContext.configure(sync).get_current_revision())
    except Exception as e:  # noqa: BLE001 - any failure to ask is "can't tell", not "out of date"
        log.warning("database schema not checked: the database can't be reached (%s)", type(e).__name__)
        return
    finally:
        await engine.dispose()
    state = compare(current, head)
    if state == "ok":
        if not schema_ok:
            log.info("database schema is up to date again")
        schema_ok, schema_state = True, "ok"
        return
    sentence = f"Database schema is out of date (database: {current or 'none'}, code expects: {head})."
    if s.production:
        raise SystemExit(f"{sentence} Run the migrate step before starting.")
    if schema_ok:  # said once when it starts being wrong, not on every recheck
        log.warning("%s Run `%s` in the backend folder (dev.ps1 does it for you). Until then every request but /health* answers 503.", sentence, UPDATE_COMMAND)
    schema_ok, schema_state = False, state


async def recheck_schema(s: Settings) -> None:
    """While the schema is wrong, look again every few seconds, so running the update fixes it without a restart."""
    if not schema_ok and time.monotonic() - _checked_at >= RECHECK_SECONDS:
        await check_schema(s)
