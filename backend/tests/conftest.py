"""Shared test helpers. Tests never touch the development data: they run against their own
Postgres database (`<DATABASE_URL's database>_test`, created and migrated here) and their own Redis
database, on their own RQ queue, so neither the dev data nor a running worker is ever involved."""

import asyncio
import hashlib
import json
import os
import secrets
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import asyncpg
from alembic import command
from alembic.config import Config
from dotenv import dotenv_values

BACKEND = Path(__file__).resolve().parents[1]
TEST_REDIS_DB = 15


def _use_test_infrastructure() -> None:
    """Point DATABASE_URL / REDIS_URL at test-only databases. Must run before `app` is imported,
    because the app reads its settings (and opens its engine) at import time."""
    dev = {**dotenv_values(BACKEND / ".env.local"), **os.environ}
    parts = urlsplit(dev["DATABASE_URL"])
    name = parts.path.lstrip("/")
    test_name = name if name.endswith("_test") else f"{name}_test"
    os.environ["DATABASE_URL"] = urlunsplit(parts._replace(path=f"/{test_name}"))
    redis = urlsplit(dev.get("REDIS_URL") or "redis://localhost:6379/0")
    os.environ["REDIS_URL"] = urlunsplit(redis._replace(path=f"/{TEST_REDIS_DB}"))

    async def create() -> None:
        admin = await asyncpg.connect(urlunsplit(parts._replace(scheme="postgresql", path="/postgres")))
        try:
            if not await admin.fetchval("select 1 from pg_database where datname = $1", test_name):
                await admin.execute(f'create database "{test_name}"')
        finally:
            await admin.close()

    asyncio.run(create())
    config = Config(str(BACKEND / "alembic.ini"))
    config.attributes["quiet"] = True
    command.upgrade(config, "head")


_use_test_infrastructure()

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from app import events, ghreads, github, local_model, pipeline, providers, rules
from app.config import settings
from app.db import engine
from app.main import app

FRONT = {"origin": settings.frontend_url}
PUBLIC = {
    "private": False, "name": "tiny", "owner": {"login": "octo"}, "default_branch": "main", "description": "A tiny repo",
    "language": "Python", "stargazers_count": 7, "forks_count": 2, "size": 12, "license": {"spdx_id": "MIT"},
    "pushed_at": "2026-09-01T10:00:00Z", "permissions": {"push": False, "admin": False},
}


async def sql(query: str, params: dict | None = None):
    async with engine.begin() as conn:
        result = await conn.execute(text(query), params)
        return result.scalar() if result.returns_rows else None


async def purge_audit(user_id) -> None:
    """A test's own cleanup: audit_log is append-only, so this says what it is, as the maintenance jobs do."""
    async with engine.begin() as conn:
        await conn.execute(text("select set_config('codevision.audit_maintenance', 'on', true)"))
        await conn.execute(text("delete from audit_log where user_id = :u"), {"u": user_id})


def github_mock(routes: dict):
    """routes: path → (status, json, headers). Records every path requested."""
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        status, body, headers = routes.get(request.url.path, (404, {"message": "Not Found"}, {}))
        return httpx.Response(status, content=json.dumps(body), headers={"content-type": "application/json", **headers})

    return httpx.MockTransport(handler), calls


@pytest.fixture(autouse=True, scope="session")
def only_the_test_database():
    """Belt and braces: refuse to run a single test against anything that isn't a test database."""
    assert settings.database_url.rsplit("/", 1)[-1].endswith("_test"), "tests must use the *_test database"
    assert settings.redis_url.endswith(f"/{TEST_REDIS_DB}"), "tests must use the test Redis database"


@pytest.fixture(autouse=True)
def isolated_queue(monkeypatch):
    monkeypatch.setattr(events, "QUEUE", "cv-test-scans")
    monkeypatch.setattr(events, "MAIL_QUEUE", "cv-test-mail")
    # Tests run jobs themselves (or leave them queued on purpose): the API's own scan runner stays off.
    monkeypatch.setattr(settings, "embedded_worker", False)
    # An engine that can't start fails its stage, as it always has; test_direct turns the built-in fallback on.
    monkeypatch.setattr(settings, "builtin_analysis", False)
    # Budgets and caps are proven in tests/security; elsewhere a test runs far faster than any person, and starts many scans.
    monkeypatch.setattr(settings, "rate_limit_enabled", False)
    monkeypatch.setattr(settings, "scans_concurrent_per_user", 1000)
    monkeypatch.setattr(settings, "scans_per_user_per_day", 100000)
    monkeypatch.setattr(settings, "scans_global_queue", 100000)
    monkeypatch.setattr(settings, "analysis_engine", "auto")  # whatever the developer's backend/.env.local says
    # The review engine is off unless a test turns it on with a fake engine: no test reaches Docker or an LLM.
    monkeypatch.setattr(settings, "llm_api_key", "")
    # Only what a test sets up counts as configured: never the developer's real providers from backend/.env.local.
    monkeypatch.setattr(providers, "_env", lambda: {})
    # The rule pack stage still runs, with no rules, so engine tests count only their engine's findings; test_rules turns them on.
    monkeypatch.setattr(rules, "RULES", [])
    providers.reset()
    local_model.forget()
    ghreads._limited.clear()  # a test's fake rate limit never outlives it
    ghreads._cache.clear()
    events.queue().empty()
    yield
    events.queue().empty()


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "clones_dir", tmp_path / "clones")
    monkeypatch.setattr(github, "_previews", {})
    with TestClient(app, base_url=settings.backend_url) as c:
        c.portal.call(sql, "delete from users where provider_user_id like 'test-repos-%'")
        yield c
        c.portal.call(sql, "delete from users where provider_user_id like 'test-repos-%'")


def sign_in(c: TestClient, who: str, provider: str = "google", gh_token: str | None = None, scopes: str | None = None) -> str:
    """Creates a user + session directly; returns the user id and sets the cookie."""
    enc = settings.fernet.encrypt(gh_token.encode()) if gh_token else None
    uid = c.portal.call(
        sql,
        "insert into users (id, name, provider, provider_user_id, github_login, github_token_encrypted, github_scopes, onboarded) "
        "values (gen_random_uuid(), :n, :p, :pid, :login, :enc, :scopes, true) returning id",
        {"n": who, "p": provider, "pid": f"test-repos-{who}", "login": who if gh_token else None, "enc": enc, "scopes": scopes},
    )
    token = secrets.token_urlsafe(16)
    c.portal.call(sql, "insert into sessions (id, user_id, expires_at) values (:h, :u, now() + interval '1 hour')", {"h": hashlib.sha256(token.encode()).hexdigest(), "u": uid})
    c.cookies.set("cv_session", token)
    return str(uid)
