"""A local pass-through to the model endpoints, used by the security engine.

Strix talks to http://127.0.0.1:<port>/v1 with a throwaway token and a placeholder model name. This
gateway is the only thing that talks to the real endpoints, so:

  * the real keys never reach the engine's process, config file, run folder or sandbox;
  * every request goes to the most preferred provider (app/providers.py) that has the security role, isn't
    cooling down and can fit the request. When a step fails (429, quota, rejected key, outage, request too
    large) that provider cools down and the same step is retried on the next one; the model name in the
    request is rewritten to the chosen provider's model, so the engine never learns which is which;
  * requests are spaced out (a free-tier friendly pace) and a 429 with nowhere else to go is waited out
    with backoff;
  * what went wrong is recorded (rejected key, missing model, request too large, rate limit) so the stage
    can say so plainly.

Requests are streamed through untouched (the engine streams completions)."""

import asyncio
import contextlib
import hmac
import json
import logging
import queue
import re
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx

from app import killswitch, local_model, providers
from app.config import settings

ALLOWED_PATH = re.compile(r"/(?:chat/completions|models(?:/[A-Za-z0-9._:-]{1,128})?)(?:\?[A-Za-z0-9=&_.-]{0,200})?")
MAX_BODY = 32 * 1024 * 1024  # one model request: read before anything else, so it is bounded before the token is checked
TOKEN_SECONDS = 4 * 3600  # longer than any stage's wall clock
BACKOFF = (15, 30, 60)  # seconds to wait before each retry of a 429 when there's no other endpoint to try
MAX_WAIT = 90
log = logging.getLogger("codevision.gateway")  # server log only: names providers, never keys or prompts
HOP_BY_HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailers", "transfer-encoding", "upgrade", "content-length", "content-encoding", "host", "authorization", "accept-encoding"}
# Some endpoints (reasoning models that sign their tool calls) refuse a conversation whose earlier tool calls come back
# without the signature they were given; a stand-in value is accepted for calls whose signature was never kept.
# Some endpoints answer a rejected key with a 400 rather than a 401.
BAD_KEY = re.compile(r"api[ _-]?key (is )?(not valid|invalid)|valid api key|API_KEY_INVALID|incorrect api key|invalid api key", re.I)
SIGNATURE_ERROR = re.compile(r"thought_signature|thought signature", re.I)
SIGNATURE_STANDIN = "skip_thought_signature_validator"
QUOTA = re.compile(r"quota|per day|daily|resource_exhausted|insufficient|credits|billing", re.I)
TOO_LARGE = re.compile(r"context.length|maximum context|too large|too many tokens|exceeds the (maximum|limit)|input token count", re.I)


class Gateway:
    """`lines`: sanitized progress lines for the Security Log. `stop`: set when the job goes away."""

    def __init__(
        self, lines: queue.Queue, stop: threading.Event, chain: providers.Chain | None = None, interval: float | None = None,
        transport: httpx.BaseTransport | None = None, role: str = "security", public: "bool | providers.Access" = False,
        bind: str | None = None,
    ):
        self.chain, self.role, self.public = chain or providers.chain(), role, public  # public: the repository's providers.Access (or a bool: it is public, Cloud mode)
        self.tokens = 0  # tokens the model endpoints reported spending for this gateway's requests (counts only)
        self.owner = providers.owner.get()  # the scan's account: requests are served on other threads, which don't see it
        self.steps = providers.steps.get()  # and where the scan's steps ran
        self.interval = settings.security_llm_interval if interval is None else interval
        self._transport = transport
        self.lines, self.stop = lines, stop
        self.token = "cv-" + secrets.token_urlsafe(24)  # what the engine is told its key is: this job's, for this gateway's life
        self.expires = time.monotonic() + TOKEN_SECONDS
        self.requests = self.rate_limited = self.switches = 0
        self.waited = 0.0
        self._signatures: dict[str, dict] = {}  # tool-call id -> the signature block the endpoint sent with it
        self._needs_signatures: set[str] = set()  # providers that proved to want them back
        self.rejected: int | None = None  # the status of a request an endpoint refused for a reason we can't fix
        self.scripted = False  # an answer carried the scripted-test-model marker (tests/fake_llm.py)
        self.problem: str | None = None  # the last unresolved trouble: "auth" | "model" | "rate_limit" | "too_large" | "unavailable" | "usage_limit"
        self.limit_message = ""  # for "usage_limit": which of the account's limits is used up, and when it resets
        self.limits: dict[str, int] = {}  # for "too_large": {"limit": tokens allowed, "requested": tokens asked for}
        self._pace, self._next = threading.Lock(), 0.0
        host = bind or settings.engine_gateway_bind
        self._server = ThreadingHTTPServer((host, 0), self._handler())
        self._server.daemon_threads = True
        self._server.handle_error = lambda request, client_address: None  # an engine that hangs up mid-answer isn't an error
        self.port = self._server.server_address[1]
        self.base = f"http://{host}:{self.port}/v1"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> "Gateway":
        self._thread.start()
        return self

    def __exit__(self, *exc) -> None:
        self._server.shutdown()
        self._server.server_close()

    def context_tokens(self) -> int:
        """The window the engine should plan for: the smallest known request cap among the providers, else a safe default."""
        caps = [c for p in self.chain.eligible(self.role, self.public) if (c := self.chain.cap(p))]
        return min(caps) if caps else 120_000

    def _wait_turn(self) -> None:
        with self._pace:
            now = time.monotonic()
            delay = max(0.0, self._next - now)
            self._next = max(now, self._next) + self.interval
        if delay:
            self.stop.wait(delay)

    @staticmethod
    def _retry_after(headers: httpx.Headers) -> float:
        """Seconds the endpoint asked us to wait (Retry-After seconds, or a "2m59.5s" style reset hint)."""
        raw = headers.get("retry-after") or headers.get("x-ratelimit-reset-tokens") or headers.get("x-ratelimit-reset-requests") or ""
        try:
            return float(raw)
        except ValueError:
            m = re.fullmatch(r"(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?(?:([\d.]+)ms)?", raw.strip())
            if m and any(m.groups()):
                h, mi, s, ms = (float(g or 0) for g in m.groups())
                return h * 3600 + mi * 60 + s + ms / 1000
            return 0.0

    @staticmethod
    def _repair_tools(data: dict) -> None:
        """Some endpoints reject tool schemas the engine sends ("'required' present but 'properties' is
        missing"). Make such schemas valid (an argument-less tool needs no `required`)."""
        tools = data.get("tools")
        if not isinstance(tools, list):
            return

        def fix(schema) -> None:
            if isinstance(schema, dict):
                # `required` must name properties that exist: an empty list or an empty/absent `properties` can't.
                if "required" in schema and (not schema["required"] or not schema.get("properties")) and schema.get("type", "object") == "object":
                    schema.pop("required")
                for value in schema.values():
                    fix(value)
            elif isinstance(schema, list):
                for value in schema:
                    fix(value)

        for tool in tools:
            fix(tool)

    def _reply(self, handler: BaseHTTPRequestHandler, status: int, message: str) -> None:
        body = json.dumps({"error": {"message": message, "type": "gateway"}}).encode()
        handler.send_response(status)
        handler.send_header("Content-Type", "application/json")
        handler.end_headers()
        handler.wfile.write(body)

    def _forward(self, handler: BaseHTTPRequestHandler, method: str) -> None:
        try:
            length = int(handler.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length < 0 or length > MAX_BODY:
            handler.close_connection = True
            handler.send_error(413, "Too large")
            return
        raw = handler.rfile.read(length) if length else b""  # read first: answering before the body is read can reset the connection
        if not hmac.compare_digest(handler.headers.get("Authorization") or "", f"Bearer {self.token}") or time.monotonic() > self.expires:
            handler.send_error(401, "Not the engine")
            return
        path = handler.path.removeprefix("/v1")
        if not ALLOWED_PATH.fullmatch(path):  # the real key goes with what is forwarded: only the model API, nothing else of the account
            handler.send_error(404)
            return
        if killswitch.engaged_sync():
            return self._reply(handler, 503, "Stopped")
        data: dict | None = None
        if raw and path.endswith("/chat/completions"):
            try:
                data = json.loads(raw)
                self._repair_tools(data)
            except ValueError:
                data = None
        tokens = providers.estimate_tokens(len(raw))
        from app import allowance, limits, usage  # (the database layer: imported only when a request comes)

        asyncio.run(allowance.sync())
        try:  # the scan's account: its usage limit is checked, and the request held against it, before any endpoint is asked (no cloud limit on the local model)
            held = None if self.chain.local_only(self.role, self.public) else limits.reserve_sync(self.owner, "scan", tokens)
        except limits.Exhausted as e:
            self.problem, self.limit_message = "usage_limit", str(e)
            self.lines.put(str(e))
            return self._reply(handler, 503, str(e))
        try:
            self._send(handler, method, path, raw, data, tokens)
        finally:
            if self.owner is not None:
                asyncio.run(usage.flush())  # the real count first, then the reservation goes
                limits.release_sync(held)

    def _send(self, handler: BaseHTTPRequestHandler, method: str, path: str, raw: bytes, data: dict | None, tokens: int) -> None:
        headers = {k: v for k, v in handler.headers.items() if k.lower() not in HOP_BY_HOP}
        headers["Accept-Encoding"] = "identity"
        rate_waits = 0
        previous = None
        skip: set[str] = set()  # providers that already failed this very request
        with httpx.Client(timeout=httpx.Timeout(330, connect=20), transport=self._transport) as client:
            for _ in range(len(self.chain.providers) * 2 + len(BACKOFF) + 4):  # every provider, some waiting, no endless loop
                if self.stop.is_set():
                    return self._reply(handler, 503, "Stopped")
                provider = self.chain.pick(self.role, tokens, exclude=skip, public=self.public)
                if provider is None:
                    if out := self.chain.used_up(self.role, self.public):  # no wait helps: the scan says so and stops
                        self.problem, self.limit_message = "usage_limit", f"{out}."
                        self.lines.put(out)
                        return self._reply(handler, 503, out)
                    if not self._wait_for_recovery(tokens):
                        status = 413 if self.problem == "too_large" else 503
                        return self._reply(handler, status, "No model endpoint can take this request right now")
                    continue
                if previous and previous.name != provider.name:
                    self.switches += 1
                    self.chain.note_switch(previous, provider)
                previous = provider
                self._wait_turn()
                self.requests += 1
                body = raw
                if data is not None:
                    step = providers.access_of(self.public).step
                    sent = {**data, "model": provider.model, **provider.body_extra(self.role, step)}
                    if isinstance(sent.get("temperature"), (int, float)):
                        sent["temperature"] = provider.temperature(sent["temperature"])
                    left = self.chain.budget_left(provider)
                    if left is not None:  # a token budget is a hard cap: the answer may not run past what is left, and a stream reports its usage
                        room = max(1, left - tokens)
                        for field_name in ("max_tokens", "max_completion_tokens"):
                            if isinstance(sent.get(field_name), int):
                                sent[field_name] = min(sent[field_name], room)
                        if not any(isinstance(sent.get(f), int) for f in ("max_tokens", "max_completion_tokens")):
                            sent["max_tokens"] = room
                        if sent.get("stream"):
                            sent["stream_options"] = {**(sent.get("stream_options") or {}), "include_usage": True}
                    if provider.name in self._needs_signatures:
                        sent["messages"] = self._with_signatures(data.get("messages"))
                    body = json.dumps(sent).encode()
                headers = {**{k: v for k, v in headers.items() if k.lower() != "authorization"}, **provider.headers()}  # the engine's stand-in key never leaves
                started = time.monotonic()
                try:
                    with self._turn(provider), providers.pace(provider, tokens, self.stop), client.stream(method, provider.base.rstrip("/") + path, content=body or None, headers=headers, timeout=self._timeout(provider)) as upstream:
                        status = upstream.status_code
                        providers.note_latency(provider, time.monotonic() - started)
                        self.scripted = self.scripted or "x-codevision-scripted" in upstream.headers
                        if 300 <= status < 400:  # redirects are never followed or passed on: the key goes to the configured base only
                            self.chain.cool(provider, "outage")
                            self.problem = "unavailable"
                            skip.add(provider.name)
                            if self.chain.pick(self.role, tokens, exclude=skip, public=self.public) is None:
                                return self._reply(handler, 502, "Upstream unreachable")
                            continue
                        error_body = upstream.read() if status >= 400 else None
                        if error_body is None:
                            self.problem = self.rejected = None  # it worked: earlier trouble is behind us
                            if data is not None:
                                providers.count_step(provider, self.steps)
                            self._pass(handler, upstream, provider=provider, tokens=tokens)
                            return
                        text = error_body.decode("utf-8", "replace")
                        action = self._failure(provider, status, text, upstream.headers, tokens, path, skip)
                        if action == "retry":
                            skip.add(provider.name)
                            continue
                        if action == "again":  # same endpoint, request mended
                            continue
                        if action == "wait":
                            if rate_waits >= len(BACKOFF):
                                self.chain.cool(provider, "rate_limit", None)
                                return self._pass(handler, upstream, error_body)
                            wait = min(MAX_WAIT, max(BACKOFF[rate_waits], self._retry_after(upstream.headers)))
                            rate_waits += 1
                            self.rate_limited += 1
                            self.waited += wait
                            self.lines.put(f"rate limit reached — waiting {wait:.0f}s before retry {rate_waits} of {len(BACKOFF)}")
                            if self.stop.wait(wait):
                                return self._reply(handler, 503, "Stopped")
                            continue
                        return self._pass(handler, upstream, error_body)
                except httpx.HTTPError as e:
                    log.warning("provider %s unreachable: %s", provider.name, type(e).__name__)
                    self.chain.cool(provider, "outage")
                    skip.add(provider.name)
                    if self.chain.pick(self.role, tokens, exclude=skip, public=self.public) is None:
                        self.problem = "unavailable"
                        self.lines.put("the model endpoint could not be reached")
                        return self._reply(handler, 502, "Upstream unreachable")
                    self.lines.put("a model endpoint could not be reached — switching to another")
                except (BrokenPipeError, ConnectionResetError):
                    return  # the engine hung up
            self.problem = self.problem or "unavailable"
            self._reply(handler, 503, "No model endpoint could complete this request")

    def _turn(self, provider: providers.Provider):
        """The local model's queue; a cloud endpoint has none."""
        return local_model.slot(self.stop) if provider.local else contextlib.nullcontext()

    @staticmethod
    def _timeout(provider: providers.Provider) -> httpx.Timeout:
        return httpx.Timeout(local_model.timeout() if provider.local else 330, connect=20)

    def _wait_for_recovery(self, tokens: int) -> bool:
        """Every eligible provider is cooling down (or too small): wait for the soonest to recover if that's soon."""
        eligible = self.chain.eligible(self.role, self.public)
        if eligible and all((cap := self.chain.cap(p)) and tokens > cap for p in eligible):
            self.problem = "too_large"
            self.limits = {"limit": max(self.chain.cap(p) or 0 for p in eligible), "requested": tokens}
            return False
        wait = self.chain.wait_for(self.role, self.public)
        if wait is None or wait > MAX_WAIT or self.stop.is_set():
            self.problem = self.problem or "unavailable"
            return False
        self.lines.put(f"every model endpoint is busy — waiting {wait:.0f}s")
        self.waited += wait
        self.stop.wait(wait + 0.5)
        return not self.stop.is_set()

    def _failure(self, provider: providers.Provider, status: int, text: str, headers: httpx.Headers, tokens: int, path: str, skip: set[str]) -> str:
        """Decide what a failed answer means: "retry" (on another provider), "wait" (back off, same one) or "pass" (give up)."""
        other = lambda: self.chain.pick(self.role, tokens, exclude=skip | {provider.name}, public=self.public) is not None  # noqa: E731
        log.warning("provider %s answered %s (~%d tokens asked): %s", provider.name, status, tokens, re.sub(r"\s+", " ", re.sub(r"[A-Za-z0-9_\-]{24,}", "•••", text))[:160])
        if status in (401, 403) or (status == 400 and BAD_KEY.search(text)):
            self.chain.cool(provider, "auth")
            self.problem = "auth"
            return self._switch_if(other, "a model endpoint rejected its key")
        if status == 400 and SIGNATURE_ERROR.search(text) and provider.name not in self._needs_signatures:
            self._needs_signatures.add(provider.name)
            log.warning("provider %s wants tool-call signatures echoed back: sending them from now on", provider.name)
            return "again"
        if status == 404 and "chat/completions" in path:
            self.chain.cool(provider, "model")
            self.problem = "model"
            return self._switch_if(other, "a model isn't available")
        if status == 413 or (status == 400 and TOO_LARGE.search(text)):
            m = re.search(r"Limit (\d+), Requested (\d+)", text)  # e.g. "tokens per minute (TPM): Limit 8000, Requested 53566"
            limit = int(m[1]) if m else max(1, tokens - 1)
            self.chain.learn_cap(provider, limit)  # what it said it can take (else: smaller than what we just sent)
            self.problem = "too_large"
            self.limits = {"limit": limit, "requested": int(m[2]) if m else tokens}
            return self._switch_if(other, "a request was too large for a model endpoint")
        if status == 402:  # billing or quota: no retries, and no other key of this pool either
            self.chain.cool(provider, "quota")
            if other():
                return self._switch_if(other, "a model endpoint is out of quota")
            self.problem, self.limit_message = "usage_limit", f"{providers.QUOTA_OUT}."
            return "pass"
        if status == 429 or (status == 400 and QUOTA.search(text)):
            self.problem = "rate_limit"
            quota = bool(QUOTA.search(text))  # out of quota/credit, not just busy: it won't be back soon
            if status == 429 and not quota:
                providers.lower_pace(provider)
            if status == 429 and not quota and not other():
                return "wait"  # nowhere else to go: wait it out
            self.chain.cool(provider, "rate_limit", providers.COOLDOWN_CAP if quota else (self._retry_after(headers) or None))
            return self._switch_if(other, "a model endpoint is rate-limited")
        if status >= 500:
            self.chain.cool(provider, "outage")
            return self._switch_if(other, "a model endpoint had an outage")
        if status >= 400:
            self.rejected = status  # e.g. a 400 for something the endpoint can't do: surfaced in the stage's message
        return "pass"

    def _switch_if(self, other, reason: str) -> str:
        if other():
            self.lines.put(f"{reason} — switching to another")
            return "retry"
        return "pass"

    @staticmethod
    def _strip_reasoning(event: dict) -> None:
        """Drop a model's reasoning from a response or stream chunk: it is never passed on, stored or logged."""
        for choice in event.get("choices") or []:
            for part in (choice.get("delta"), choice.get("message")) if isinstance(choice, dict) else ():
                if isinstance(part, dict):
                    part.pop("reasoning_content", None)
                    part.pop("reasoning", None)

    def _clean(self, line: bytes) -> tuple[bytes, tuple[int, int] | None]:
        """One line of a response from a provider that is budgeted or has a thinking switch: (the line without any reasoning,
        the usage it reported). Lines that aren't JSON events pass as they are."""
        text = line.strip()
        if text.startswith(b"data:") and text != b"data: [DONE]":
            text = text[5:].strip()
        elif not text.startswith(b"{"):
            return line, None
        try:
            event = json.loads(text)
        except ValueError:
            return line, None
        if not isinstance(event, dict):
            return line, None
        self._strip_reasoning(event)
        out = json.dumps(event).encode()
        return (b"data: " + out if line.lstrip().startswith(b"data:") else out), providers.usage_of(event)

    def _pass_counted(self, handler: BaseHTTPRequestHandler, upstream: httpx.Response, provider: providers.Provider, tokens: int) -> None:
        """A successful answer from a provider with a token budget or a thinking switch: its reasoning is removed on the way
        through and its tokens are counted (from the reported usage; else an estimate of the request and the answer)."""
        usage, written = None, 0
        chunks = [upstream.content] if upstream.is_stream_consumed else upstream.iter_raw()
        if upstream.headers.get("content-type", "").startswith("text/event-stream"):
            pending = signed = b""
            for chunk in chunks:
                signed = self._remember_signatures(signed + chunk)
                *lines, pending = (pending + chunk).split(b"\n")
                for line in lines:
                    out, seen = self._clean(line)
                    usage = seen or usage
                    handler.wfile.write(out + b"\n")
                    written += len(out)
                handler.wfile.flush()
            if pending:
                out, seen = self._clean(pending)
                usage = seen or usage
                handler.wfile.write(out)
                written += len(out)
        else:  # a plain JSON answer is cleaned whole
            out, usage = self._clean(b"".join(chunks))
            handler.wfile.write(out)
            written = len(out)
        handler.wfile.flush()
        prompt, completion = usage or (tokens, providers.estimate_tokens(written))
        self.tokens += prompt + completion
        self.chain.spend(provider, prompt, completion, who=self.owner)

    def _pass(self, handler: BaseHTTPRequestHandler, upstream: httpx.Response, error_body: bytes | None = None, provider: providers.Provider | None = None, tokens: int = 0) -> None:
        handler.send_response(upstream.status_code)
        for k, v in upstream.headers.items():
            if k.lower() not in HOP_BY_HOP:
                handler.send_header(k, v)
        handler.end_headers()
        # Counted (and its reasoning removed) when the provider has a budget or a thinking switch, or the request is made for
        # an account (its Usage page and usage limits).
        if error_body is None and provider is not None and (provider.token_budget is not None or provider.thinking or self.owner is not None):
            return self._pass_counted(handler, upstream, provider, tokens)
        pending = b""
        for chunk in [error_body] if error_body is not None else [upstream.content] if upstream.is_stream_consumed else upstream.iter_raw():
            handler.wfile.write(chunk)
            handler.wfile.flush()
            if error_body is None:
                pending = self._remember_signatures(pending + chunk)

    def _remember_signatures(self, buffered: bytes) -> bytes:
        """Keep the signature an endpoint attaches to a streamed tool call (`extra_content`), by call id, so the
        engine's next request can carry it back. Returns the unfinished tail of the stream."""
        *lines, tail = buffered.split(b"\n")
        for line in lines:
            if not line.startswith(b"data:") or b"extra_content" not in line:
                continue
            try:
                event = json.loads(line[5:].strip())
            except ValueError:
                continue
            for choice in event.get("choices") or []:
                for call in (choice.get("delta") or {}).get("tool_calls") or []:
                    if call.get("id") and call.get("extra_content"):
                        self._signatures[call["id"]] = call["extra_content"]
        return tail

    def _with_signatures(self, messages: list | None) -> list | None:
        """The conversation with each earlier assistant tool call carrying its kept signature (else the stand-in)."""
        if not isinstance(messages, list):
            return messages
        out = []
        for message in messages:
            if isinstance(message, dict) and message.get("role") == "assistant" and isinstance(message.get("tool_calls"), list):
                calls = [
                    call if not isinstance(call, dict) or call.get("extra_content") else {**call, "extra_content": self._signatures.get(call.get("id", ""), {"google": {"thought_signature": SIGNATURE_STANDIN}})}
                    for call in message["tool_calls"]
                ]
                message = {**message, "tool_calls": calls}
            out.append(message)
        return out

    def _handler(self):
        gateway = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.0"  # the body ends when the connection closes: streams pass straight through

            def do_GET(self):
                gateway._forward(self, "GET")

            def do_POST(self):
                gateway._forward(self, "POST")

            def log_message(self, *args):  # never log: requests carry prompts
                pass

        return Handler
