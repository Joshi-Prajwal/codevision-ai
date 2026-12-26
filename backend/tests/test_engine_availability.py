"""Honest availability and fencing: a Worker that needs Docker is unavailable without the sandbox; the kill switch stops
every Worker; Local mode never makes a Worker eligible through a cloud-only provider."""

import uuid
from pathlib import Path

from app import providers
from app.config import settings
from app.engine import attacker, auditor, reviewer, sandbox
from app.engine.protocol import JobContext

CLOUD = {"LLM_PROVIDERS": "alpha", "LLM_ALPHA_API_KEY": "k", "LLM_ALPHA_API_BASE": "https://cloud/v1", "LLM_ALPHA_MODEL": "m", "LLM_ALPHA_ROLES": ""}


def _ctx(public=True, mode="cloud"):
    return JobContext(job_id=uuid.uuid4(), repository_id=uuid.uuid4(), root=Path("."), access=providers.Access(public=public, mode=mode))


def test_the_attacker_is_unavailable_without_the_sandbox(monkeypatch):
    import asyncio

    monkeypatch.setattr(providers, "_env", lambda: CLOUD)
    providers.reset()
    monkeypatch.setattr(sandbox, "docker_available", lambda: False)
    avail = asyncio.run(attacker.AttackerWorker().availability(_ctx()))
    assert not avail.ok and avail.reason == "sandbox not available"


def test_the_kill_switch_stops_every_worker(monkeypatch):
    import asyncio

    monkeypatch.setattr(providers, "_env", lambda: CLOUD)
    providers.reset()
    monkeypatch.setattr(settings, "engine_kill_switch", True)
    monkeypatch.setattr(sandbox, "docker_available", lambda: True)
    monkeypatch.setattr(settings, "engine_auditor_enabled", True)
    for worker in (reviewer.ReviewerWorker(), attacker.AttackerWorker(), auditor.AuditorWorker()):
        avail = asyncio.run(worker.availability(_ctx()))
        assert not avail.ok and "turned off" in avail.reason


def test_local_mode_without_a_local_model_leaves_workers_unavailable(monkeypatch):
    import asyncio

    # Only a cloud provider is configured; a Local-mode repository must not become eligible through it.
    monkeypatch.setattr(providers, "_env", lambda: CLOUD)
    providers.reset()
    monkeypatch.setattr(sandbox, "docker_available", lambda: True)
    monkeypatch.setattr(settings, "engine_auditor_enabled", True)
    ctx = _ctx(public=False, mode="local")
    for worker in (reviewer.ReviewerWorker(), attacker.AttackerWorker(), auditor.AuditorWorker()):
        avail = asyncio.run(worker.availability(ctx))
        assert not avail.ok  # no local provider → Local mode has nothing to run
