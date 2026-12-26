"""A database that doesn't match the code is found at startup and said plainly, never shown as something else.

Each test builds its own throwaway databases (a new name in the same Postgres server, dropped afterwards) with the real migrations,
one at the revision before the newest and one at the newest. The development database and the shared test database are not touched."""

import asyncio
import os
import secrets
import subprocess
import sys
from urllib.parse import urlsplit, urlunsplit

import asyncpg
import pytest
from conftest import BACKEND, FRONT, sign_in
from fastapi.testclient import TestClient
from sqlalchemy.exc import ProgrammingError
from sqlalchemy.ext.asyncio import AsyncSession

from alembic.config import Config
from alembic.script import ScriptDirectory
from app import startup_checks
from app.config import settings
from app.main import app


def previous_revision() -> str:
    script = ScriptDirectory.from_config(Config(str(BACKEND / "alembic.ini")))
    return script.get_revision(script.get_current_head()).down_revision


def server_url(name: str) -> str:
    return urlunsplit(urlsplit(settings.database_url)._replace(path=f"/{name}"))


async def _on_server(statement: str) -> None:
    connection = await asyncpg.connect(urlunsplit(urlsplit(settings.database_url)._replace(scheme="postgresql", path="/postgres")))
    try:
        await connection.execute(statement)
    finally:
        await connection.close()


async def _set_revision(url: str, revision: str) -> None:
    connection = await asyncpg.connect(url.replace("postgresql+asyncpg", "postgresql", 1))
    try:
        await connection.execute("update alembic_version set version_num = $1", revision)
    finally:
        await connection.close()


class Throwaway:
    """A database of its own, migrated with the real scripts by a separate `alembic` process (so the app's engine stays where it is)."""

    def __init__(self, revision: str):
        self.name = f"cv_schema_guard_{secrets.token_hex(4)}_test"
        self.url = server_url(self.name)
        asyncio.run(_on_server(f'create database "{self.name}"'))
        self.upgrade(revision)

    def upgrade(self, revision: str) -> None:
        done = subprocess.run([sys.executable, "-m", "alembic", "upgrade", revision], cwd=BACKEND, env={**os.environ, "DATABASE_URL": self.url}, capture_output=True, text=True)
        assert done.returncode == 0, done.stderr[-400:]

    def set_revision(self, revision: str) -> None:
        asyncio.run(_set_revision(self.url, revision))

    def drop(self) -> None:
        asyncio.run(_on_server(f'drop database if exists "{self.name}" with (force)'))


@pytest.fixture
def behind():
    db = Throwaway(previous_revision())
    yield db
    db.drop()


@pytest.fixture
def at_head():
    db = Throwaway("head")
    yield db
    db.drop()


@pytest.fixture
def known_state(monkeypatch):
    """The module's flag is restored after the test, whatever the test's own startup left in it."""
    monkeypatch.setattr(startup_checks, "schema_ok", True)
    monkeypatch.setattr(startup_checks, "schema_state", "ok")
    monkeypatch.setattr(startup_checks, "_checked_at", 0.0)


def production_settings(db: Throwaway):
    return settings.model_copy(update={"app_env": "production", "database_url": db.url})


def started_on(db: Throwaway, monkeypatch) -> TestClient:
    """The real app, started (its startup check included) against this database. The app's own engine isn't used by what is asked here."""
    monkeypatch.setattr(settings, "database_url", db.url)
    return TestClient(app, base_url=settings.backend_url)


def test_the_head_comes_from_the_migration_scripts():
    head = startup_checks.head_revision()
    assert head and previous_revision() != head
    assert startup_checks.compare(head, head) == "ok"
    assert startup_checks.compare(previous_revision(), head) == "behind"
    assert startup_checks.compare(None, head) == "behind"
    assert startup_checks.compare("not-a-revision-of-this-code", head) == "ahead"


def test_production_refuses_to_start_on_a_database_that_is_behind(behind, known_state):
    with pytest.raises(SystemExit) as stopped:
        asyncio.run(startup_checks.check_schema(production_settings(behind)))
    head = startup_checks.head_revision()
    assert str(stopped.value) == f"Database schema is out of date (database: {previous_revision()}, code expects: {head}). Run the migrate step before starting."


def test_production_refuses_a_database_that_is_ahead_and_one_that_is_empty(at_head, known_state):
    at_head.set_revision("a-newer-revision")
    with pytest.raises(SystemExit) as stopped:
        asyncio.run(startup_checks.check_schema(production_settings(at_head)))
    assert "database: a-newer-revision, code expects: " in str(stopped.value)
    asyncio.run(_on_server(f'create database "{at_head.name}_empty"'))
    try:
        empty = production_settings(at_head).model_copy(update={"database_url": server_url(f"{at_head.name}_empty")})
        with pytest.raises(SystemExit, match=r"database: none, code expects: "):
            asyncio.run(startup_checks.check_schema(empty))
    finally:
        asyncio.run(_on_server(f'drop database if exists "{at_head.name}_empty" with (force)'))


def test_production_starts_on_a_database_at_head(at_head, known_state):
    asyncio.run(startup_checks.check_schema(production_settings(at_head)))
    assert startup_checks.schema_ok and startup_checks.schema_state == "ok"


def test_a_database_that_cannot_be_reached_changes_nothing(known_state):
    nowhere = settings.model_copy(update={"app_env": "production", "database_url": server_url("cv_schema_guard_missing_test")})
    asyncio.run(startup_checks.check_schema(nowhere))  # the existing behaviour: it starts, and the requests and /healthz say the database is down
    assert startup_checks.schema_ok


def test_development_starts_says_so_and_answers_503_until_the_update_is_run(behind, known_state, monkeypatch, caplog):
    head = startup_checks.head_revision()
    with caplog.at_level("WARNING", logger="codevision.api"), started_on(behind, monkeypatch) as c:
        assert startup_checks.schema_ok is False
        warning = next(r.getMessage() for r in caplog.records if "Database schema is out of date" in r.getMessage())
        assert f"database: {previous_revision()}, code expects: {head}" in warning and "python -m alembic upgrade head" in warning

        me = c.get("/auth/me", headers=FRONT)
        assert me.status_code == 503
        assert me.json() == {"code": "schema_out_of_date", "detail": "The server's database needs updating. Ask the developer to run the update.", "requestId": me.headers["x-request-id"]}
        assert me.headers["access-control-allow-origin"] == settings.frontend_url  # the browser can read it
        assert c.get("/repos").status_code == 503 and c.post("/scans", json={}, headers=FRONT).status_code == 503

        assert c.get("/health/live").status_code == 200
        ready = c.get("/healthz")
        assert ready.status_code == 503 and ready.json() == {"status": "error", "database": "ok", "schema": "behind"}
        for answer in (me, ready):  # no revision, table or column name leaves the server
            assert head not in answer.text and previous_revision() not in answer.text and "last_seen_at" not in answer.text

        # Running the update is enough: no restart. (The recheck waits a couple of seconds; here that wait is skipped.)
        behind.upgrade("head")
        monkeypatch.setattr(startup_checks, "_checked_at", 0.0)
        assert c.get("/auth/me").status_code == 401  # the normal answer for no session
        assert startup_checks.schema_ok and c.get("/healthz").json() == {"status": "ok"}


def test_development_with_a_database_that_is_ahead_says_ahead(at_head, known_state, monkeypatch):
    at_head.set_revision("a-newer-revision")
    with started_on(at_head, monkeypatch) as c:
        assert c.get("/healthz").json() == {"status": "error", "database": "ok", "schema": "ahead"}
        assert c.get("/auth/me").json()["code"] == "schema_out_of_date"


def test_at_head_everything_answers_as_it_always_did(at_head, known_state, monkeypatch):
    with started_on(at_head, monkeypatch) as c:
        assert startup_checks.schema_ok is True
        assert c.get("/auth/me").status_code == 401
        assert c.get("/healthz").json() == {"status": "ok"}
        assert c.get("/health/live").json() == {"status": "ok"}


def test_a_database_error_that_gets_through_is_a_500_with_a_code_and_the_request_id(client, monkeypatch, caplog):
    sign_in(client, "guard-error")

    async def broken(self, *args, **kwargs):
        raise ProgrammingError("select ...", {}, Exception('column sessions.last_seen_at does not exist'))

    monkeypatch.setattr(AsyncSession, "execute", broken)
    with caplog.at_level("ERROR", logger="codevision.api"):
        r = client.get("/auth/me", headers=FRONT)
    assert r.status_code == 500
    assert r.json() == {"code": "database_error", "detail": "Something went wrong on our side. Try again.", "requestId": r.headers["x-request-id"]}
    assert "last_seen_at" not in r.text and "column" not in r.text
    assert r.headers["access-control-allow-origin"] == settings.frontend_url
    assert any("unhandled ProgrammingError on GET /auth/me" in rec.getMessage() for rec in caplog.records)  # the log keeps what the client doesn't get
