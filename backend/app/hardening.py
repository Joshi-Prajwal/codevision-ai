"""What every HTTP answer of the API carries, and what every request may not exceed.

`Headers`: the security headers, on every answer of every route, errors included (a JSON API needs no script, frame or
referrer, so the policy allows nothing). `BodyLimit`: the most a request body may hold, whatever its Content-Length says;
routes that take large bodies are listed, everything else gets the small default. A proxy in front should set its own limit
too (docs/security/production-hardening.md). `SchemaGate`: while the database is behind or ahead of the code (development only; production
refuses to start), every route but the health checks answers 503 `schema_out_of_date` instead of failing in a query."""

import re

from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app import startup_checks
from app.config import settings

KIB, MIB = 1024, 1024 * 1024
DEFAULT_BODY = 256 * KIB
LARGE_BODIES = [
    (re.compile(r"^/feedback$"), 16 * MIB),  # two screenshots of 5 MB, base64
    (re.compile(r"^/repos/[^/]+/working-copy/files$"), 8 * MIB),  # one edited file of up to 1 MiB, JSON-escaped
    (re.compile(r"^/repos/[^/]+/threat-model$"), MIB),
    (re.compile(r"^/settings$"), MIB),
]
TOO_LARGE = "That request is too large."
HEADERS = {
    b"x-content-type-options": b"nosniff",
    b"x-frame-options": b"DENY",
    b"referrer-policy": b"strict-origin-when-cross-origin",
    b"permissions-policy": b"accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()",
    b"content-security-policy": b"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    b"cross-origin-opener-policy": b"same-origin",
    b"cross-origin-resource-policy": b"same-site",
    b"x-permitted-cross-domain-policies": b"none",
    b"cache-control": b"no-store",  # every answer is someone's data: no cache keeps it
}
HSTS = b"max-age=63072000; includeSubDomains"


def body_limit(path: str) -> int:
    for pattern, size in LARGE_BODIES:
        if pattern.match(path):
            return size
    return DEFAULT_BODY


class Headers:
    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        async def with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                ours = {**HEADERS, **({b"strict-transport-security": HSTS} if settings.secure_cookies else {})}
                message["headers"] = [(k, v) for k, v in message.get("headers", []) if k.lower() not in ours] + list(ours.items())
            await send(message)

        await self.app(scope, receive, with_headers)


class BodyLimit:
    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        limit = body_limit(scope["path"])
        declared = next((v for k, v in scope.get("headers", []) if k == b"content-length"), None)
        try:
            too_big = declared is not None and int(declared) > limit
        except ValueError:
            return await JSONResponse({"detail": "That request isn't valid."}, status_code=400)(scope, receive, send)
        if too_big:
            return await JSONResponse({"detail": TOO_LARGE}, status_code=413)(scope, receive, send)
        seen = 0

        async def counted() -> Message:
            nonlocal seen
            message = await receive()
            if message["type"] == "http.request":
                seen += len(message.get("body", b""))
                if seen > limit:  # no Content-Length, or a false one: the routing layer turns this into the 413
                    raise HTTPException(413, TOO_LARGE)
            return message

        await self.app(scope, counted, send)


SCHEMA_OUT_OF_DATE = "The server's database needs updating. Ask the developer to run the update."


class SchemaGate:
    """Sits inside the CORS layer, so the browser can read the answer."""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["path"].startswith("/health"):
            return await self.app(scope, receive, send)
        await startup_checks.recheck_schema(settings)
        if startup_checks.schema_ok:
            return await self.app(scope, receive, send)
        body = {"code": "schema_out_of_date", "detail": SCHEMA_OUT_OF_DATE, "requestId": scope.get("state", {}).get("request_id")}
        await JSONResponse(body, status_code=503, headers={"Retry-After": "30"})(scope, receive, send)
