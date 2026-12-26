"""A fake local model server on a real port, and a fake cloud that remembers what it was sent.

The local one speaks the common chat-completions API (streaming or not) and can be told to be slow, down, malformed, without
tool support or small. Tests read what it received; a request to the fake cloud is recorded the same way, so a test can assert
that exactly zero of them were made."""

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx

SECRET_MODEL = "zz-secret-local-model-name"
SECRET_KEY = "zz-secret-local-key-0123456789"
CLOUD_HOST = "cloud.example"


class FakeLocalServer:
    def __init__(self, port: int = 0, host: str = "127.0.0.1"):
        self.answer: str = "a local answer"  # or "malformed", or "404" / "500" for that status
        self.script: list[str] = []  # answers given first, one per request, before `answer`
        self.die_after: int | None = None  # the server goes away after this many completions
        self.delay = 0.0
        self.stream = True
        self.tools = "works"  # "works" | "ignored" (answers with text) | "refused" (a 400 when a tool is offered)
        self.context: int | None = None
        self.paths: list[str] = []
        self.completions: list[dict] = []
        self.auth: list[str] = []
        self.peak = 0
        self._now = 0
        self._lock = threading.Lock()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _json(self, code: int, body: dict) -> None:
                raw = json.dumps(body).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                outer.paths.append(self.path)
                outer.auth.append(self.headers.get("Authorization") or "")
                entry = {"id": SECRET_MODEL, **({"context_length": outer.context} if outer.context else {})}
                self._json(200, {"data": [entry]})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)))
                outer.paths.append(self.path)
                outer.auth.append(self.headers.get("Authorization") or "")
                outer.completions.append(body)
                with outer._lock:
                    outer._now += 1
                    outer.peak = max(outer.peak, outer._now)
                try:
                    if outer.delay:
                        time.sleep(outer.delay)
                    self._answer(body)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    pass
                finally:
                    with outer._lock:
                        outer._now -= 1

            def _answer(self, body: dict) -> None:
                self._reply(body, outer.script.pop(0) if outer.script else outer.answer)
                if outer.die_after is not None and len(outer.completions) >= outer.die_after:
                    threading.Thread(target=outer.stop, daemon=True).start()

            def _reply(self, body: dict, answer: str) -> None:
                if answer.isdigit():
                    return self._json(int(answer), {"error": "no"})
                if body.get("tools") and outer.tools == "refused":
                    return self._json(400, {"error": "this model does not support tools"})
                if answer == "malformed" and not body.get("stream"):
                    return self._json(200, {"nothing": "useful"})
                usage = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
                if body.get("tools") and outer.tools == "works":
                    return self._json(200, {"choices": [{"message": {"content": None, "tool_calls": [{"id": "1", "type": "function", "function": {"name": "ping", "arguments": "{}"}}]}}], "usage": usage})
                if not (body.get("stream") and outer.stream):
                    return self._json(200, {"choices": [{"message": {"content": answer}}], "usage": usage})
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                if answer == "malformed":
                    self.wfile.write(b"data: {not json\n\ndata: [DONE]\n\n")
                    return None
                words = answer.split(" ")
                for i, word in enumerate(words):
                    piece = word + (" " if i < len(words) - 1 else "")
                    self.wfile.write(f"data: {json.dumps({'choices': [{'delta': {'content': piece}}]})}\n\n".encode())
                self.wfile.write(f"data: {json.dumps({'choices': [], 'usage': usage})}\n\ndata: [DONE]\n\n".encode())
                return None

        ThreadingHTTPServer.allow_reuse_address = True
        self._server = ThreadingHTTPServer((host, port), Handler)
        self._server.daemon_threads = True
        self.port = self._server.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}/v1"
        threading.Thread(target=self._server.serve_forever, daemon=True).start()
        self._up = True

    def stop(self) -> None:
        if self._up:
            self._up = False
            self._server.shutdown()
            self._server.server_close()

    def use_env(self, monkeypatch, **more: str) -> None:
        """Point the app's settings at this server, with a cloud provider configured beside it."""
        import app.providers as providers

        env = {
            "LLM_PROVIDERS": "cloudy", "LLM_CLOUDY_API_KEY": "zz-cloud-key-0000", "LLM_CLOUDY_MODEL": "cloud-model", "LLM_CLOUDY_API_BASE": f"https://{CLOUD_HOST}/v1", "LLM_CLOUDY_PRIVATE_OK": "true",
            "LLM_LOCAL_API_BASE": self.base, "LLM_LOCAL_MODEL": SECRET_MODEL, "LLM_LOCAL_API_KEY": SECRET_KEY, **more,
        }
        monkeypatch.setattr(providers, "_env", lambda: env)


class FakeCloud(httpx.AsyncBaseTransport):
    """httpx transport for app.llm: every request is recorded; everything else goes on to the real fake server."""

    def __init__(self, reply: str = "a cloud answer", tokens: int = 20):
        self.requests: list[dict] = []
        self.reply, self.tokens = reply, tokens
        self._pass = httpx.AsyncHTTPTransport()

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        if request.url.host != CLOUD_HOST:
            return await self._pass.handle_async_request(request)
        await request.aread()
        self.requests.append(json.loads(request.content))
        return httpx.Response(200, json={"choices": [{"message": {"content": self.reply}}], "usage": {"prompt_tokens": self.tokens, "completion_tokens": 5}})

    async def aclose(self) -> None:
        await self._pass.aclose()
        self._pass = httpx.AsyncHTTPTransport()
