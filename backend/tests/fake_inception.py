"""A fake of the cloud vendor's API on a real local port: its request checks, its answers (plain, streamed, tool calls, schema
output, usage fields) and each of its documented errors, in the error body it documents. Tests script what comes next; every
request and its Authorization header is remembered, so a test can assert what was sent, and that nothing was."""

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

GOOD_KEY = "zz-fake-vendor-key-0123456789abcdef"
ERRORS = {
    400: ("invalid_request_error", "context_length_exceeded", "You exceeded the maximum context length for this model of 1000000."),
    401: ("authentication_error", "invalid_api_key", "Incorrect API key provided"),
    402: ("account_error", "account_error", "Account is inactive"),
    404: ("invalid_request_error", "model_not_found", "model `x` not found"),
    429: ("rate_limit_error", "rate_limit_reached", "Rate limit exceeded. Please try again later."),
    500: ("server_error", "server_error", "server error"),
    502: ("server_error", "server_error", "invalid upstream response"),
    503: ("server_error", "server_error", "engine overloaded"),
    504: ("server_error", "server_error", "timeout"),
}


class FakeVendor:
    def __init__(self, keys: tuple[str, ...] = (GOOD_KEY,)):
        self.keys = keys
        self.script: list = []  # what the next requests get: an error status, (status, Retry-After), "slow", "malformed",
        # "garbled stream", "redirect", a dict (its tool call), or a str (the answer). Then `answer`, for good.
        self.answer = "fine"
        self.redirect_to = ""
        self.delay = 0.0  # seconds before "slow" answers
        self.usage = {
            "prompt_tokens": 11, "completion_tokens": 7, "total_tokens": 18,
            "prompt_tokens_details": {"cached_tokens": 4}, "completion_tokens_details": {"reasoning_tokens": 3},
        }
        self.requests: list[dict] = []
        self.auth: list[str] = []
        self.peak = 0
        self.closed_early = threading.Event()  # the client hung up in the middle of a streamed answer
        self._now = 0
        self._lock = threading.Lock()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _json(self, code: int, body: dict, headers: dict | None = None) -> None:
                raw = json.dumps(body).encode()
                self.send_response(code)
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
                outer.requests.append(body)
                auth = self.headers.get("Authorization") or ""
                outer.auth.append(auth)
                with outer._lock:
                    outer._now += 1
                    outer.peak = max(outer.peak, outer._now)
                try:
                    self._answer(body, auth)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    outer.closed_early.set()
                finally:
                    with outer._lock:
                        outer._now -= 1

            def _error(self, status: int, after: str | None = None) -> None:
                kind, code, message = ERRORS[status]
                self._json(status, {"error": {"message": message, "type": kind, "param": None, "code": code}}, {"Retry-After": after} if after else {})

            def _answer(self, body: dict, auth: str) -> None:
                if auth.removeprefix("Bearer ") not in outer.keys:
                    return self._error(401)
                step = outer.script.pop(0) if outer.script else outer.answer
                if step == "redirect":
                    self.send_response(307)
                    self.send_header("Location", outer.redirect_to)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return None
                if step == "slow":
                    time.sleep(outer.delay)
                    step = outer.answer
                if step == "malformed":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b"{not json")
                    return None
                if isinstance(step, int):
                    return self._error(step)
                if isinstance(step, tuple):
                    return self._error(*step)
                tool = step if isinstance(step, dict) else None
                text = None if tool else step
                if body.get("stream"):
                    return self._stream(body, text, tool, garbled=step == "garbled stream")
                message = {"role": "assistant", "content": text}
                if tool:
                    message["tool_calls"] = [{"id": "call_1", "type": "function", "function": {"name": tool["name"], "arguments": json.dumps(tool["args"])}}]
                self._json(200, {
                    "id": "cmpl", "object": "chat.completion", "model": body.get("model"), "usage": outer.usage,
                    "choices": [{"index": 0, "message": message, "finish_reason": "tool_calls" if tool else "stop"}],
                })
                return None

            def _event(self, data: dict | str) -> None:
                self.wfile.write(f"data: {data if isinstance(data, str) else json.dumps(data)}\n\n".encode())
                self.wfile.flush()

            def _stream(self, body: dict, text: str | None, tool: dict | None, garbled: bool) -> None:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                if garbled:
                    self._event("{not json")
                chunk = lambda delta, finish=None: {"object": "chat.completion.chunk", "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}  # noqa: E731
                if tool:
                    arguments = json.dumps(tool["args"])
                    self._event(chunk({"tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": tool["name"], "arguments": ""}}]}))
                    for part in (arguments[: len(arguments) // 2], arguments[len(arguments) // 2 :]):
                        self._event(chunk({"tool_calls": [{"index": 0, "function": {"arguments": part}}]}))
                else:
                    for word in (text or "").split(" "):
                        self._event(chunk({"role": "assistant", "content": word + " "}))
                        if outer.delay:
                            time.sleep(outer.delay)
                self._event(chunk({}, "tool_calls" if tool else "stop"))
                if (body.get("stream_options") or {}).get("include_usage"):
                    self._event({"object": "chat.completion.chunk", "choices": [], "usage": outer.usage})
                self._event("[DONE]")

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}/v1"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
