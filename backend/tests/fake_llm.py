"""A scripted OpenAI-compatible model server for exercising the real security engine without a real model.

    python tests/fake_llm.py --script script.json [--port 0]

`script.json` is a list of steps, one per chat-completion request, in order:
    {"call": "tool_name", "args": {...}}   answer with that tool call
    {"say": "text"}                        answer with plain text
    {"sleep": 30}                          hold the request open for that many seconds first (before the step's answer)
After the last step the final one repeats. Every request's tool names are written to --log so a script can be
adjusted to the engine's tools. Used by tests/test_security_live.py (opt-in) and to record real engine output
for the parser fixtures: the engine, its sandbox and its report writer are real; only the "model" is scripted."""

import argparse
import json
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


# Every answer carries this header. The gateway recognises it and the security stage then refuses to keep
# anything the engine concluded from it (see app/security.py ALLOW_SCRIPTED): a scripted model's findings
# can never reach the UI.
SCRIPTED_HEADER = "X-CodeVision-Scripted"


class FakeLLM:
    def __init__(self, script: list[dict], port: int = 0, log=None):
        self.script, self.log, self.requests = script, log, 0
        self._lock = threading.Lock()
        self.server = ThreadingHTTPServer(("127.0.0.1", port), self._handler())
        self.server.daemon_threads = True
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}/v1"

    def start(self) -> "FakeLLM":
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def _next_step(self) -> dict:
        with self._lock:
            step = self.script[min(self.requests, len(self.script) - 1)]
            self.requests += 1
            return step

    def _handler(self):
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.0"

            def log_message(self, *args):
                pass

            def do_GET(self):
                body = json.dumps({"object": "list", "data": [{"id": "scripted-model", "object": "model"}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header(SCRIPTED_HEADER, "1")
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
                if not request.get("stream"):
                    step = {}
                else:
                    step = fake._next_step()
                if fake.log:
                    names = [t["function"]["name"] for t in request.get("tools", [])]
                    print(f"request {fake.requests}: {len(request.get('messages', []))} messages, tools={names}", file=fake.log, flush=True)
                if step.get("sleep"):
                    time.sleep(step["sleep"])
                if step.get("args") and "$SESSION" in json.dumps(step["args"]):
                    # "poll the process the last command left running": take its session id from the history
                    found = re.findall(r"session ID (\d+)", json.dumps(request.get("messages", [])))
                    step = {**step, "args": {k: (int(found[-1]) if v == "$SESSION" and found else v) for k, v in step["args"].items()}}
                if step.get("call") is None and step.get("say") is None:
                    step = {"say": "Nothing to do."}
                if not request.get("stream"):  # the engine's start-up connection check
                    body = json.dumps({"id": "chatcmpl-0", "object": "chat.completion", "created": int(time.time()), "model": "scripted-model",
                                       "choices": [{"index": 0, "message": {"role": "assistant", "content": "OK"}, "finish_reason": "stop"}],
                                       "usage": {"prompt_tokens": 5, "completion_tokens": 1, "total_tokens": 6}}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header(SCRIPTED_HEADER, "1")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                chunks = []
                delta = {"role": "assistant"}
                if step.get("call"):
                    delta["tool_calls"] = [{"index": 0, "id": f"call_{fake.requests}", "type": "function",
                                            "function": {"name": step["call"], "arguments": json.dumps(step.get("args", {}))}}]
                else:
                    delta["content"] = step["say"]
                finish = "tool_calls" if step.get("call") else "stop"
                chunks.append({"choices": [{"index": 0, "delta": delta, "finish_reason": None}]})
                chunks.append({"choices": [{"index": 0, "delta": {}, "finish_reason": finish}]})
                chunks.append({"choices": [], "usage": {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100}})
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header(SCRIPTED_HEADER, "1")
                self.end_headers()
                for chunk in chunks:
                    chunk.update(id=f"chatcmpl-{fake.requests}", object="chat.completion.chunk", created=int(time.time()), model="scripted-model")
                    self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
                    self.wfile.flush()
                self.wfile.write(b"data: [DONE]\n\n")

        return Handler


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--script", required=True)
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()
    fake = FakeLLM(json.load(open(args.script, encoding="utf-8")), args.port, log=sys.stderr).start()
    print(fake.base, flush=True)
    threading.Event().wait()


if __name__ == "__main__":
    main()
