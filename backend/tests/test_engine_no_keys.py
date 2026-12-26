"""No real key ever reaches a sandbox.

For each Worker, what the sandbox receives is checked where it could leak: the container's environment, the command
line, the files mounted into it and the image build arguments. The Reviewer's container and the Attacker's engine are told
only the job gateway's address and a short-lived per-job token; the Auditor's container is told nothing about any model
at all (its model calls happen in this process). A job's token works only on its own gateway and stops working when the
job ends. Docker and the engines are faked: nothing here starts a container or reaches a model."""

import http.client
import json
import queue
import threading
from pathlib import Path

import pytest

from app import providers, review, security
from app.engine import auditor, sandbox
from app.gateway import Gateway

KEY = "sk-real-provider-key-NEVER-IN-A-SANDBOX-0123456789"
# The provider "endpoint" is a closed local port: a forwarded request fails fast and nothing leaves this machine.
ENV = {"LLM_PROVIDERS": "alpha", "LLM_ALPHA_API_KEY": KEY, "LLM_ALPHA_API_BASE": "http://127.0.0.1:9/v1", "LLM_ALPHA_MODEL": "real-model-name-alpha"}


@pytest.fixture
def provider(monkeypatch):
    monkeypatch.setattr(providers, "_env", lambda: ENV)
    providers.reset()
    # Even if the key were also exported in this process's own environment, no sandbox may get it.
    monkeypatch.setenv("LLM_ALPHA_API_KEY", KEY)
    return providers.load()[0]


def _post(port: int, token: str) -> int | None:
    """One request to a gateway on this machine; the HTTP status, or None when nothing is listening any more."""
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        conn.request("POST", "/v1/chat/completions", body=json.dumps({"model": "x", "messages": []}), headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
        return conn.getresponse().status
    except OSError:
        return None
    finally:
        conn.close()


def _no_key_in(*things) -> None:
    for thing in things:
        assert KEY not in json.dumps(thing, default=str), f"the provider key leaked into {thing!r:.120}"


def _files_without_key(*folders: Path) -> None:
    for folder in folders:
        for f in folder.rglob("*") if folder.exists() else []:
            if f.is_file():
                assert KEY not in f.read_text(encoding="utf-8", errors="replace"), f"the provider key is in {f}"


class FakeProc:
    """A container that 'ran': exits 0 at once, no output."""

    def __init__(self):
        self.returncode = 0
        self.stderr = iter(())
        self.stdout = iter(())

    def poll(self):
        return 0

    def wait(self, timeout=None):
        return 0


# ── The job token ──────────────────────────────────────────────────────────────


def test_a_job_token_works_only_on_its_own_gateway_and_dies_with_the_job(provider):
    with Gateway(queue.Queue(), threading.Event(), chain=providers.Chain([provider]), interval=0, role="review", public=review.PINNED) as job:
        assert job.token.startswith("cv-") and job.token != KEY
        assert _post(job.port, "not-the-token") == 401  # anything else is refused
        assert _post(job.port, KEY) == 401  # even the real key: the gateway takes only the job's token
        assert _post(job.port, job.token) not in (401, None)  # accepted (the fake upstream is down, so 502)
        old_port, old_token = job.port, job.token
    assert _post(old_port, old_token) is None  # the job ended: nothing answers on its gateway any more
    with Gateway(queue.Queue(), threading.Event(), chain=providers.Chain([provider]), interval=0, role="review", public=review.PINNED) as next_job:
        assert next_job.token != old_token
        assert _post(next_job.port, old_token) == 401  # an earlier job's token is refused by the next job's gateway


# ── Reviewer ───────────────────────────────────────────────────────────────────


def test_the_reviewer_container_gets_only_the_gateway_address_and_the_job_token(provider, monkeypatch, tmp_path):
    seen: dict = {}
    gates: list = []
    cleaned: list = []

    def open_gate(run_id, port):
        gates.append((run_id, port))
        return "cv-job-test", "http://cv-gateway:8080/v1"

    def popen(cmd, env=None, **kw):
        seen["cmd"], seen["env"] = cmd, env
        # While the batch runs, its token is live on its gateway (and the container is never told the provider's key).
        seen["live"] = _post(gates[-1][1], env["OCR_LLM_TOKEN"])
        return FakeProc()

    monkeypatch.setattr(sandbox, "open_gate", open_gate)
    monkeypatch.setattr(sandbox, "cleanup", lambda run_id: cleaned.append(run_id) or (0, 0))
    monkeypatch.setattr(review.subprocess, "Popen", popen)
    root, out = tmp_path / "repo", tmp_path / "out"
    root.mkdir()
    (root / "app.py").write_text("print('hello')\n")

    batch = review.run_batch(root, ["app.py"], out, "cv-review-test-0", 1000, threading.Event(), queue.Queue(), provider)

    env, cmd = seen["env"], seen["cmd"]
    assert env["OCR_LLM_URL"] == "http://cv-gateway:8080/v1"  # the gateway, through the job's gate
    assert env["OCR_LLM_TOKEN"].startswith("cv-") and env["OCR_LLM_TOKEN"] != KEY
    assert env["OCR_LLM_MODEL"] == review.MODEL_PLACEHOLDER  # never the provider's model name
    _no_key_in(env, cmd)  # environment and command line
    assert provider.base not in json.dumps(env) + json.dumps(cmd) and provider.model not in json.dumps(env) + json.dumps(cmd)
    assert not any(k.startswith("LLM_") for k in env)  # nothing of this process's own settings goes to the docker CLI
    forwarded = [cmd[i + 1] for i, a in enumerate(cmd) if a == "-e"]
    assert forwarded == list(review.ENGINE_VARS)  # by name only: values never appear on the command line
    assert "--network" in cmd and cmd[cmd.index("--network") + 1] == "cv-job-test"
    assert seen["live"] not in (401, None)  # the token worked during the batch
    assert cleaned == ["cv-review-test-0"]  # the gate and the network are removed afterwards
    assert _post(gates[-1][1], env["OCR_LLM_TOKEN"]) is None  # and the token died with the batch
    _files_without_key(root, out)  # mounted files: the masked copy and the output folder
    assert batch.exit_code == 0


def test_the_reviewer_images_are_built_without_build_arguments(provider, monkeypatch):
    calls: list = []

    class Done:
        def __init__(self, code):
            self.returncode, self.stdout, self.stderr = code, "", ""

    def docker(*args, timeout=120):
        calls.append(list(args))
        return Done(1 if args[:2] == ("image", "inspect") else 0)  # no image yet: both are built

    monkeypatch.setattr(review, "_docker", docker)
    review.ensure_runtime()
    builds = [c for c in calls if c[0] == "build"]
    assert len(builds) == 2  # the engine and the job gate
    for build in builds:
        assert "--build-arg" not in build and "--secret" not in build
    _no_key_in(calls)


# ── Attacker ───────────────────────────────────────────────────────────────────


def test_the_attacker_engine_gets_only_the_gateway_address_and_the_job_token(provider, monkeypatch, tmp_path):
    seen: dict = {}

    def popen(cmd, cwd=None, env=None, **kw):
        seen["cmd"], seen["env"] = cmd, env
        return FakeProc()

    monkeypatch.setattr(security.subprocess, "Popen", popen)
    monkeypatch.setattr(security, "remove_sandbox", lambda run_id: 0)
    src = tmp_path / "scratch" / "repo"
    src.mkdir(parents=True)
    (src / "app.py").write_text("print('hello')\n")
    prepared = security.Prepared(src=src, files=1)
    with Gateway(queue.Queue(), threading.Event(), chain=providers.Chain([provider]), interval=0) as gateway:
        security.run_engine(prepared, tmp_path / "scratch", "cv-test-run", gateway, Path("strix"), threading.Event(), queue.Queue(), security.Live())
        env, cmd = seen["env"], seen["cmd"]
        assert env["LLM_API_KEY"] == gateway.token and env["LLM_API_BASE"] == gateway.base
        assert gateway.base.startswith("http://127.0.0.1:")  # the local gateway, not a provider
        assert env["STRIX_LLM"] == "openai/codevision-security"  # a placeholder, never the provider's model
        port, token = gateway.port, gateway.token
    _no_key_in(env, cmd)
    assert provider.base not in json.dumps(env) and provider.model not in json.dumps(env)
    assert not any(k.startswith("LLM_ALPHA") for k in env)  # only what the engine needs, nothing of this process
    _files_without_key(tmp_path / "scratch")  # the mounted source copy and the engine's config file
    assert _post(port, token) is None  # the token died with the job


def test_the_attackers_tool_sandbox_is_given_no_model_settings_at_all():
    """Strix creates its tool-sandbox container itself (vendored, unmodified). Its environment is the manifest built in
    strix/runtime/session_manager.py: this checks that no model setting, key or token is in it, so a future re-vendoring
    that adds one fails here."""
    source = (Path(__file__).resolve().parents[2] / "engines" / "strix" / "src" / "strix" / "runtime" / "session_manager.py").read_text(encoding="utf-8")
    start = source.index("environment=Environment(")
    block = source[start : source.index("),", start)]
    for name in ("LLM_", "API_KEY", "API_BASE", "TOKEN", "STRIX_LLM", "OPENAI"):
        assert name not in block, f"Strix's sandbox manifest now carries {name}"


# ── Auditor ────────────────────────────────────────────────────────────────────


def test_the_auditor_container_gets_no_model_access_and_its_build_no_arguments(provider, monkeypatch, tmp_path):
    calls: list = []

    class Done:
        def __init__(self):
            self.returncode, self.stdout, self.stderr = 0, "ok", ""

    def run(argv, **kw):
        calls.append({"argv": argv, "env": kw.get("env")})
        return Done()

    monkeypatch.setattr(auditor.subprocess, "run", run)
    root = tmp_path / "repo"
    root.mkdir()
    (root / "app.py").write_text("print('hello')\n")
    image, _ = auditor.build_image(root, __import__("uuid").uuid4())
    import asyncio
    import uuid

    from app.engine.protocol import JobContext

    ctx = JobContext(job_id=uuid.uuid4(), repository_id=uuid.uuid4(), root=root, access=providers.Access(public=True))
    asyncio.run(auditor._run_in_sandbox(ctx, image, "python3 -c 'print(1)'"))

    build, audit = calls[0]["argv"], calls[1]["argv"]
    assert build[:2] == ["docker", "build"] and "--build-arg" not in build and "--secret" not in build
    assert "--network" in audit and audit[audit.index("--network") + 1] == "none"  # the audit runs offline
    assert "-e" not in audit and "--env" not in audit and "--env-file" not in audit  # no environment handed in at all
    assert not any("/var/run/docker.sock" in a for a in audit)
    _no_key_in(calls)
    # No gateway address or token either: the auditor's model calls are made by this process, never by its container.
    assert "OCR_LLM" not in json.dumps(calls) and "LLM_API" not in json.dumps(calls) and "Bearer" not in json.dumps(calls)
    _files_without_key(root)
