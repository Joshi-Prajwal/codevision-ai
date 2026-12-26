import asyncio
import contextlib
import logging
import re
import uuid
from contextlib import asynccontextmanager
from urllib.parse import urlsplit

from fastapi import Depends, FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.trustedhost import TrustedHostMiddleware
from fastapi.responses import JSONResponse
from redis.asyncio import Redis
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.middleware.sessions import SessionMiddleware

from app import account, admin, ai_status, approvals, auth, baseline, blame, branches, codescanning, events, exports, feedback, findings, fixes, freshness, github, hardening, headsync, headwatch, history, issues, preferences, providers, pulls, ratelimit, recheck, redact, repos, report, revert, runner, scans, scopes, search, startup_checks, symbols, usage, workingcopy
from app.agent.router import router as agent_router
from app.config import settings
from app.db import engine, get_db

logging.basicConfig(level=logging.INFO)
redact.install()
log = logging.getLogger("codevision.api")


class RedactCallbackQuery(logging.Filter):
    """The OAuth callback's query string carries the one-time `code` and `state`: keep it out of the access log."""

    def filter(self, record: logging.LogRecord) -> bool:
        # uvicorn's access line arguments: (client, method, path with query, http version, status)
        if isinstance(record.args, tuple) and len(record.args) == 5 and isinstance(record.args[2], str):
            path, has_query, _ = record.args[2].partition("?")
            if has_query and path.startswith("/auth/") and path.endswith("/callback"):
                record.args = (*record.args[:2], f"{path}?<redacted>", *record.args[3:])
        return True


logging.getLogger("uvicorn.access").addFilter(RedactCallbackQuery())


@asynccontextmanager
async def lifespan(_: FastAPI):
    startup_checks.enforce(settings)
    await startup_checks.check_schema(settings)  # production: refuses to start on a database that is behind or ahead
    # Scans run in the worker (app/worker.py), which repairs its own interrupted jobs when it starts. A scan no worker
    # takes is run here instead (app/runner.py), so a missing worker never leaves a scan queued forever.
    events.client = Redis.from_url(settings.redis_url, socket_connect_timeout=3)
    # Read both lanes' key pools once now, so duplicate keys and empty entries are warned about at startup (positions only).
    providers.load("scan")
    providers.load("assistant")
    # The embedded worker thread takes jobs at once; the runner is the backstop for any it doesn't (a job is claimed
    # atomically, so the two never run the same scan).
    if settings.embedded_worker:
        from app.worker import start_embedded_worker

        start_embedded_worker()
    scans = asyncio.create_task(runner.loop()) if settings.embedded_worker else None
    yield
    await headwatch.stop_all()
    if scans:
        scans.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await scans
    if settings.embedded_worker:
        from app.worker import stop_embedded_worker

        stop_embedded_worker()
    await events.client.aclose()
    events.client = None
    await engine.dispose()


def docs_urls(production: bool) -> dict:
    """The API's own documentation exists on a developer's machine only."""
    return {"docs_url": None, "redoc_url": None, "openapi_url": None} if production else {}


app = FastAPI(title="CodeVision API", lifespan=lifespan, **docs_urls(settings.production))

app.add_middleware(hardening.SchemaGate)  # innermost, so the CORS layer and the request id still wrap its 503
# Signed cookie holding only the in-flight OAuth state + PKCE verifier (10 minutes).
app.add_middleware(
    SessionMiddleware,
    secret_key=settings.session_secret,
    session_cookie=auth.OAUTH_COOKIE,
    max_age=600,
    same_site="lax",
    https_only=settings.secure_cookies,
)
app.add_middleware(hardening.BodyLimit)
app.add_middleware(ratelimit.Middleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[settings.frontend_url],
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
    allow_headers=["Content-Type", "X-Confirm-Delete"],
    expose_headers=["X-Request-ID"],
)
if settings.production:  # a request naming any other host is refused: nothing downstream can be fooled by a forged Host
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=[urlsplit(settings.backend_url).hostname])
app.add_middleware(hardening.Headers)  # outermost: refusals from the layers above carry the headers too
app.include_router(auth.router)
app.include_router(account.router)
app.include_router(repos.router)
app.include_router(scans.router)
app.include_router(findings.router)
app.include_router(fixes.router)
app.include_router(revert.router)
app.include_router(freshness.router)
app.include_router(headsync.router)
app.include_router(approvals.router)
app.include_router(workingcopy.router)
app.include_router(pulls.router)
app.include_router(blame.router)
app.include_router(search.router)
app.include_router(symbols.router)
app.include_router(branches.router)
app.include_router(issues.router)
app.include_router(codescanning.router)
app.include_router(scopes.router)
app.include_router(recheck.router)
app.include_router(report.router)
app.include_router(history.router)
app.include_router(exports.router)
app.include_router(baseline.router)
app.include_router(preferences.router)
app.include_router(usage.router)
app.include_router(feedback.router)
app.include_router(admin.router)
app.include_router(ai_status.router)
app.include_router(agent_router)


REQUEST_ID = re.compile(r"[A-Za-z0-9:_-]{1,64}")


@app.middleware("http")
async def request_id(request: Request, call_next):
    """Every request gets an id (the caller's, if it sent a sane one) that shows up in the audit log and the response."""
    sent = request.headers.get("x-request-id", "")
    request.state.request_id = sent if REQUEST_ID.fullmatch(sent) else uuid.uuid4().hex
    response = await call_next(request)
    response.headers["X-Request-ID"] = request.state.request_id
    return response


@app.exception_handler(github.GitHubError)
async def github_error(_: Request, e: github.GitHubError):
    return JSONResponse({"detail": e.detail}, status_code=e.http_status)


def server_error(request: Request, e: Exception, code: str) -> JSONResponse:
    """The details stay in the log (masked); the client gets a neutral answer, a stable code and the request id."""
    rid = getattr(request.state, "request_id", "-")
    log.error("unhandled %s on %s %s (request %s)", type(e).__name__, request.method, request.url.path, rid, exc_info=e)
    return JSONResponse({"code": code, "detail": "Something went wrong on our side. Try again.", "requestId": rid}, status_code=500, headers={"X-Request-ID": rid})


@app.exception_handler(SQLAlchemyError)
async def database_error(request: Request, e: SQLAlchemyError):
    """A query that failed (a column the database doesn't have, a lost connection). Handled here rather than by the catch-all
    below because that one sits outside the CORS layer: the browser couldn't read its answer, and the page would say the API is down."""
    return server_error(request, e, "database_error")


@app.exception_handler(Exception)
async def unexpected(request: Request, e: Exception):
    """A failure nobody planned for."""
    return server_error(request, e, "internal_error")


@app.get("/health/live")
async def live():
    """The process answers. Touches nothing else, so it stays 200 while the database or its schema is wrong."""
    return {"status": "ok"}


@app.get("/healthz")
async def healthz(db: AsyncSession = Depends(get_db)):
    try:
        await db.execute(text("select 1"))
    except Exception:
        logging.exception("healthz: database unreachable")
        return JSONResponse({"status": "error", "database": "unreachable"}, status_code=503)
    await startup_checks.recheck_schema(settings)
    if not startup_checks.schema_ok:  # "behind" or "ahead": the revisions are in the log, not here
        return JSONResponse({"status": "error", "database": "ok", "schema": startup_checks.schema_state}, status_code=503)
    return {"status": "ok"}
