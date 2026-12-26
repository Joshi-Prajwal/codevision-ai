"""The Auditor Worker's offline structured-action loop, with a FAKE model server and no Docker (build phase skipped).

Covers: the loop (read/search/report/finish), threat-model scope and severity reaching the prompt, a malformed answer
retried once then stopping honestly, the step cap and token budget, cancellation, findings placed at real lines at tier
"ai suggestion" with the reproducer kept, and that no model/provider name leaks into events."""

import asyncio
import json
import uuid
from pathlib import Path

import httpx
import pytest

from app import llm, providers
from app.config import settings
from app.engine import auditor
from app.engine.protocol import JobContext

ENV = {"LLM_PROVIDERS": "alpha", "LLM_ALPHA_API_KEY": "sk-fake-alpha-key-abcdef0123", "LLM_ALPHA_API_BASE": "https://llm.example/v1", "LLM_ALPHA_MODEL": "model-alpha-1"}


@pytest.fixture
def repo(tmp_path):
    (tmp_path / "app.py").write_text("import sqlite3\n\ndef f(x):\n    cur.execute('select * from t where id=' + x)\n")
    return tmp_path


def _model(replies):
    served = iter(replies)
    captured = {"messages": []}

    def handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content)
        captured["messages"] = body["messages"]
        try:
            text = next(served)
        except StopIteration:
            text = json.dumps({"action": "finish", "reason": "done"})
        return httpx.Response(200, json={"choices": [{"message": {"content": text}}], "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}})

    return httpx.MockTransport(handler), captured


def _run(repo, replies, monkeypatch, threat="", cancel_after=None):
    monkeypatch.setattr(providers, "_env", lambda: ENV)
    providers.reset()
    transport, captured = _model(replies)
    monkeypatch.setattr(llm, "transport", transport)
    monkeypatch.setattr(settings, "engine_auditor_enabled", True)
    monkeypatch.setattr(settings, "engine_auditor_build", False)
    import threading

    stop = threading.Event()
    ctx = JobContext(job_id=uuid.uuid4(), repository_id=uuid.uuid4(), root=repo, access=providers.Access(public=True), threat_model=threat, _stop=stop)
    events = []

    async def emit(t, p):
        events.append((t, json.dumps(p)))
        if cancel_after and len(events) >= cancel_after:
            stop.set()

    res = asyncio.run(auditor.AuditorWorker().run(ctx, emit))
    return res, captured, events


REPORT = json.dumps({"action": "report", "finding": {
    "title": "SQL built from strings", "file": "app.py", "start_line": 4, "end_line": 4, "severity": "high",
    "category": "injection", "cwe": "CWE-89", "what": "user input in query", "impact": "db takeover",
    "fix": "parametrize", "reproducer": "send id=1 OR 1=1", "code": "cur.execute('select * from t where id=' + x)",
}})


def test_the_loop_reads_reports_and_finishes(repo, monkeypatch):
    res, _, events = _run(repo, [json.dumps({"action": "read", "path": "app.py"}), REPORT, json.dumps({"action": "finish", "reason": "done"})], monkeypatch)
    assert res.status == "done"
    assert len(res.findings) == 1
    f = res.findings[0]
    assert f["evidence_tier"] == "ai_suggestion"  # the auditor never self-validates
    assert f["category"] == "injection" and f["start_line"] == 4
    assert f["poc"]["steps"].startswith("send id=1")
    assert f["raw"]["analysis"] == "auditor"
    # No provider/model/key leaks into the streamed events.
    blob = " ".join(p for _, p in events)
    assert "alpha" not in blob and "model-alpha-1" not in blob and "sk-fake-alpha-key-abcdef0123" not in blob


def test_threat_model_scope_and_severity_reach_the_prompt(repo, monkeypatch):
    threat = "## Where untrusted input enters\nThe /search endpoint.\n## How you rate severity\nAll SQLi is CRITICAL here.\n"
    _, captured, _ = _run(repo, [json.dumps({"action": "finish", "reason": "nothing"})], monkeypatch, threat=threat)
    user = captured["messages"][1]["content"]
    assert "/search endpoint" in user
    assert "All SQLi is CRITICAL here" in user


def test_a_malformed_answer_is_retried_once_then_stops_honestly(repo, monkeypatch):
    res, _, _ = _run(repo, ["not json", "still not json"], monkeypatch)
    assert res.status in ("failed", "partial")
    assert "could not be read" in (res.message or "")


def test_the_step_cap_bounds_the_loop(repo, monkeypatch):
    monkeypatch.setattr(settings, "engine_auditor_max_steps", 2)
    # Keep searching forever; the cap must stop it.
    res, _, _ = _run(repo, [json.dumps({"action": "search", "query": "x"})] * 10, monkeypatch)
    assert res.status in ("failed", "partial")
    assert "step limit" in (res.message or "")


def test_cancellation_stops_the_loop(repo, monkeypatch):
    res, _, _ = _run(repo, [json.dumps({"action": "search", "query": "x"})] * 10, monkeypatch, cancel_after=1)
    assert res.message == "cancelled" or res.status in ("partial", "failed")


def test_without_a_build_run_commands_say_so(repo, monkeypatch):
    res, captured, _ = _run(repo, [json.dumps({"action": "run", "cmd": "ls"}), json.dumps({"action": "finish", "reason": "done"})], monkeypatch)
    # The tool result for `run` with no build tells the model there is no build; the loop still finishes cleanly.
    assert res.status == "done"
    last_user = [m for m in captured["messages"] if m["role"] == "user"][-1]["content"]
    assert "no build is available" in last_user


def test_a_finding_outside_the_tree_is_dropped(repo, monkeypatch):
    bad = json.dumps({"action": "report", "finding": {"title": "x", "file": "../etc/passwd", "start_line": 1, "end_line": 1, "severity": "high", "category": "injection", "what": "w", "code": "root:x:0:0"}})
    res, _, _ = _run(repo, [bad, json.dumps({"action": "finish", "reason": "done"})], monkeypatch)
    assert res.findings == []
