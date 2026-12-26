"""The engine wired into a scan: the Auditor runs as a stage, the engine run record and coverage map are written, the
scan still finishes when a Worker is unavailable (failure isolation), and the threat-model endpoint round-trips.

The review engine and the clone are faked (as in test_incremental); the Auditor's model is a fake server; no test reaches
Docker, a real engine or a real model."""

import json

import pytest
from conftest import FRONT, sql
from test_incremental import repo  # noqa: F401 - a fixture

from app import llm, providers, security
from app.config import settings

ENV = {"LLM_PROVIDERS": "alpha", "LLM_ALPHA_API_KEY": "sk-fake-alpha-key-abcdef0123", "LLM_ALPHA_API_BASE": "https://llm.example/v1", "LLM_ALPHA_MODEL": "model-alpha-1"}


def _fake_model(monkeypatch, replies):
    import httpx

    served = iter(replies)

    def handler(_req):
        try:
            text = next(served)
        except StopIteration:
            text = json.dumps({"action": "finish", "reason": "done"})
        return httpx.Response(200, json={"choices": [{"message": {"content": text}}], "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}})

    monkeypatch.setattr(llm, "transport", httpx.MockTransport(handler))


def test_a_scan_records_the_engine_run_and_coverage_and_the_auditor_runs(client, repo, monkeypatch):  # noqa: F811
    rid, first = repo
    monkeypatch.setattr(providers, "_env", lambda: ENV)
    providers.reset()
    monkeypatch.setattr(settings, "engine_auditor_enabled", True)
    monkeypatch.setattr(settings, "engine_auditor_build", False)
    # The attacker (security engine) can't start here (no Docker/engine): its stage fails, the scan goes on.
    monkeypatch.setattr(security, "ensure_runtime", lambda lines: (_ for _ in ()).throw(security.SecurityError("Docker isn't running.")))
    # The Auditor reports one finding in a real file of the fake clone, then finishes.
    report = json.dumps({"action": "report", "finding": {
        "title": "SQL built from a string", "file": "src/app.py", "start_line": 8, "end_line": 8, "severity": "high",
        "category": "injection", "cwe": "CWE-89", "what": "user input in the query", "impact": "db takeover",
        "fix": "parametrize", "reproducer": "id=1 OR 1=1", "code": 'cur.execute(f"SELECT * FROM users WHERE id = {user_id}")',
    }})
    _fake_model(monkeypatch, [json.dumps({"action": "read", "path": "src/app.py"}), report, json.dumps({"action": "finish", "reason": "done"})])

    from app import pipeline

    pipeline.run_scan(first)  # clear the repository's initial queued scan
    job = client.post(f"/repos/{rid}/rescan", json={"engines": ["review", "security"]}, headers=FRONT).json()
    jid = job["id"]
    pipeline.run_scan(jid)

    status = client.portal.call(sql, "select status from scan_jobs where id = :i", {"i": jid})
    assert status == "done"  # one Worker failing never fails the scan

    engine = client.get(f"/scans/{jid}/engine").json()
    assert engine["coverage"] is not None and engine["coverage"]["totalLines"] > 0
    assert engine["workers"]["reviewer"]["status"] == "done"
    assert engine["workers"]["attacker"]["status"] == "failed"  # the security engine couldn't start
    assert engine["workers"]["auditor"]["status"] == "done" and engine["workers"]["auditor"]["findings"] >= 1

    # The auditor's finding is stored like the security engine's (engine = security), at tier ai_suggestion.
    row = client.portal.call(sql, "select json_build_object('engine', engine, 'tier', evidence_tier, 'line', start_line)::text from findings where scan_job_id = :i and start_line = 8 order by created_at desc limit 1", {"i": jid})
    row = json.loads(row)
    assert row["engine"] == "security" and row["tier"] == "ai_suggestion"

    # No provider, model or key in the engine run record.
    blob = json.dumps(engine)
    assert "alpha" not in blob and "model-alpha-1" not in blob and "sk-fake-alpha-key" not in blob


def test_the_auditor_being_unavailable_does_not_fail_the_scan(client, repo, monkeypatch):  # noqa: F811
    rid, first = repo
    monkeypatch.setattr(providers, "_env", lambda: ENV)
    providers.reset()
    monkeypatch.setattr(settings, "engine_auditor_enabled", True)
    monkeypatch.setattr(settings, "engine_auditor_build", False)
    monkeypatch.setattr(security, "ensure_runtime", lambda lines: (_ for _ in ()).throw(security.SecurityError("Docker isn't running.")))
    # No model endpoint answers the auditor: it returns failed, the scan is still done.
    import httpx

    monkeypatch.setattr(llm, "transport", httpx.MockTransport(lambda _r: httpx.Response(503, json={"error": "down"})))

    from app import pipeline

    pipeline.run_scan(first)
    job = client.post(f"/repos/{rid}/rescan", json={"engines": ["review", "security"]}, headers=FRONT).json()
    pipeline.run_scan(job["id"])
    assert client.portal.call(sql, "select status from scan_jobs where id = :i", {"i": job["id"]}) == "done"
    engine = client.get(f"/scans/{job['id']}/engine").json()
    assert engine["workers"]["auditor"]["status"] in ("failed", "skipped")


def test_the_threat_model_endpoint_round_trips_and_masks(client, repo):  # noqa: F811
    rid, _ = repo
    assert client.get(f"/repos/{rid}/threat-model").json()["text"] == ""
    text = "## How you rate severity\nSQLi is critical.\n## Notes\ntoken = \"ghp_SHOULDMASK0123456789abcdefghijklmnop\"\n"
    saved = client.put(f"/repos/{rid}/threat-model", json={"text": text}, headers=FRONT).json()["text"]
    assert "SQLi is critical" in saved
    assert "ghp_SHOULDMASK0123456789abcdefghijklmnop" not in saved  # masked before storing
    assert client.get(f"/repos/{rid}/threat-model").json()["text"] == saved
    # Clearing it
    assert client.put(f"/repos/{rid}/threat-model", json={"text": ""}, headers=FRONT).json()["text"] == ""
