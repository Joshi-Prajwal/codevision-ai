"""The engine package's standalone pieces: coverage math, the sandbox policy, the threat model, the Verifier and the
Lead scheduler. Fakes only — no database, no Docker, no real model."""

import asyncio
import uuid
from pathlib import Path

import pytest

from app import providers
from app.engine import lead, sandbox, threat_model, verifier
from app.engine.protocol import Availability, Capabilities, Coverage, JobContext, WorkerResult, merge_coverage


# ── Coverage ──────────────────────────────────────────────────────────────────

def test_coverage_never_overstates_and_percent_is_examined_over_total():
    c = Coverage()
    c.mark("a.py", 10, range(1, 6))  # 5 of 10 examined
    c.mark("b.py", 4)  # all 4
    c.mark("a.py", 10, {99})  # out-of-range line is ignored, not counted
    assert c.examined_lines == 9 and c.total_lines == 14
    assert c.percent() == round(100 * 9 / 14, 1)
    assert c.summary()["examinedFiles"] == 2


def test_merge_coverage_unions_examined_and_drops_exclusions_any_worker_examined():
    a = Coverage()
    a.mark("x.py", 10, range(1, 4))
    a.uncovered("y.py", "not reached")
    b = Coverage()
    b.mark("x.py", 10, range(3, 7))
    b.mark("y.py", 5, range(1, 6))  # another worker did examine y.py
    merged = merge_coverage([a, b])
    assert merged.examined["x.py"] == {1, 2, 3, 4, 5, 6}
    assert not merged.not_covered  # y.py was examined by b, so a's "not reached" is dropped


# ── Sandbox policy ──────────────────────────────────────────────────────────────

def test_run_flags_enforce_the_policy():
    flags = " ".join(sandbox.run_flags("job9", network="none"))
    assert "--cap-drop ALL" in flags
    assert "--security-opt no-new-privileges" in flags
    assert "--network none" in flags
    assert "--user 1000:1000" in flags
    assert "--read-only" in flags
    assert "--privileged" not in flags
    assert "/var/run/docker.sock" not in flags  # the Docker socket is never mounted
    assert "--label cv-engine-run=job9" in flags


def test_docker_available_is_false_without_docker(monkeypatch):
    monkeypatch.setattr(sandbox.review, "_docker", lambda *a, **k: (_ for _ in ()).throw(FileNotFoundError()))
    assert sandbox.docker_available() is False


# ── Threat model ────────────────────────────────────────────────────────────────

def test_threat_model_parses_sections_and_masks_secrets():
    text = (
        "# Threat model\n"
        "## Where untrusted input enters\nHTTP request bodies.\n"
        "## How you rate severity\nAny SQLi is high.\n"
        "## Anything to leave alone\nThe vendored SIMD code.\n"
        "## Notes\nAPI_KEY = \"sk_live_SHOULDBEMASKED12345678\"\n"
    )
    tm = threat_model.parse(text)
    assert tm.present
    assert "HTTP request bodies" in tm.scope_note()
    assert "The vendored SIMD code" in tm.scope_note()
    assert "Any SQLi is high" in tm.severity_guidance
    assert "sk_live_SHOULDBEMASKED12345678" not in tm.raw  # masked


def test_threat_model_empty_is_not_present():
    assert not threat_model.parse("").present
    assert not threat_model.parse("   \n\n").present


# ── Verifier ──────────────────────────────────────────────────────────────────

def _f(fp, path, line, cat, tier, sev="high", title="t"):
    return {
        "fingerprint": fp, "file_path": path, "start_line": line, "end_line": line, "start_col": 1, "end_col": 1,
        "category": cat, "evidence_tier": tier, "severity": sev, "title": title, "message": "m", "code_snippet": "x",
        "explanation": {}, "raw": {},
    }


def test_verifier_merges_duplicates_and_keeps_the_stronger_tier_without_relabelling():
    kept, vendored = verifier.merge([
        _f("a", "app.py", 3, "injection", "ai_suggestion", title="sql"),
        _f("b", "app.py", 3, "injection", "validated", title="sqli-poc"),
    ])
    assert len(kept) == 1 and not vendored
    primary = kept[0]
    assert primary["evidence_tier"] == "validated"  # the stronger tier wins; tiers are never blended
    assert primary["corroboratedWorkers"] == 2
    assert {n["tier"] for n in primary["alsoFound"]} == {"validated", "ai_suggestion"}


def test_verifier_drops_findings_in_vendored_dependencies():
    kept, vendored = verifier.merge([_f("c", "node_modules/left-pad/index.js", 1, "xss", "ai_suggestion")])
    assert not kept and len(vendored) == 1
    assert "vendored dependency" in vendored[0]["raw"]["droppedReason"]


def test_verifier_sorts_by_severity_then_tier():
    out = verifier.sort_findings([
        _f("a", "a", 1, "c", "ai_suggestion", sev="low"),
        _f("b", "b", 1, "c", "validated", sev="critical"),
        _f("d", "d", 1, "c", "ai_suggestion", sev="critical"),
    ])
    assert [f["severity"] for f in out] == ["critical", "critical", "low"]
    assert out[0]["evidence_tier"] == "validated"  # at equal severity, validated first


def test_confirm_by_rules_adds_corroboration_without_changing_the_tier(tmp_path, monkeypatch):
    from app import rules as rules_mod

    # Turn on a rule that matches the file so a witness exists (conftest empties the pack).
    monkeypatch.setattr(rules_mod, "RULES", rules_mod.BY_ID and list(rules_mod.BY_ID.values()) or [])
    (tmp_path / "app.py").write_text("import os\n\ndef f(h):\n    os.system('ping ' + h)\n")
    finding = _f("x", "app.py", 4, "injection", "ai_suggestion")
    verifier.confirm_by_rules([finding], tmp_path)
    assert finding["evidence_tier"] == "ai_suggestion"  # unchanged
    assert any(c["ruleId"] == "py-os-system" for c in finding.get("corroboration") or [])


# ── Lead scheduler ──────────────────────────────────────────────────────────────

class FakeWorker:
    def __init__(self, name, ok=True, boom=False, examined=range(1, 6)):
        self.name = name
        self._ok = ok
        self._boom = boom
        self._examined = examined

    def capabilities(self):
        return Capabilities(self.name, frozenset({"*"}), False, False, False, False, True)

    async def availability(self, ctx):
        return Availability(self._ok, "" if self._ok else "turned off")

    async def plan(self, ctx):
        c = Coverage()
        c.mark("a.py", 10, range(1, 11))
        return c

    async def run(self, ctx, emit):
        if self._boom:
            raise RuntimeError("boom")
        await emit("finding", {"finding": {"title": self.name}})
        c = Coverage()
        c.mark("a.py", 10, self._examined)
        return WorkerResult("done", [{"title": self.name}], c, record={"findings": 1})


def _ctx():
    return JobContext(job_id=uuid.uuid4(), repository_id=uuid.uuid4(), root=Path("."), access=providers.Access(public=True))


def test_lead_isolates_failures_and_skips_unavailable_workers(monkeypatch):
    monkeypatch.setattr("app.engine.lead.settings.engine_max_parallel", 2)
    out = asyncio.run(lead.run_workers(_ctx(), [FakeWorker("reviewer"), FakeWorker("attacker", ok=False), FakeWorker("auditor", boom=True)], _silent))
    states = out["states"]
    assert states["reviewer"]["status"] == "done"
    assert states["attacker"]["status"] == "skipped" and states["attacker"]["message"] == "turned off"
    assert states["auditor"]["status"] == "failed"  # one worker failing never fails the run
    # Coverage counts only what the worker that ran actually examined (5 of 10), never a failed worker's plan.
    assert out["coverage"].examined_lines == 5


def test_lead_runs_in_parallel_up_to_the_limit(monkeypatch):
    monkeypatch.setattr("app.engine.lead.settings.engine_max_parallel", 3)
    live = {"n": 0, "max": 0}

    class Slow(FakeWorker):
        async def run(self, ctx, emit):
            live["n"] += 1
            live["max"] = max(live["max"], live["n"])
            await asyncio.sleep(0.05)
            live["n"] -= 1
            return WorkerResult("done", [], Coverage())

    asyncio.run(lead.run_workers(_ctx(), [Slow("a"), Slow("b"), Slow("c")], _silent))
    assert live["max"] >= 2  # they really overlapped


async def _silent(_t, _p):
    return None
