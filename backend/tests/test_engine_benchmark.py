"""The benchmark over the seeded fixtures: the deterministic acceptance gate passes, and the scoring is honest."""

import json

import pytest

from app import providers, rules
from app.config import settings
from app.engine import benchmark


@pytest.fixture(autouse=True)
def full_rule_pack(monkeypatch):
    # conftest empties the rule pack so engine tests count only their engine's findings; the benchmark measures the
    # real rules, so restore the whole pack here.
    monkeypatch.setattr(rules, "RULES", list(rules.BY_ID.values()))


def test_the_deterministic_layer_meets_its_acceptance_gate():
    expected = benchmark.load_expected()
    score = benchmark.run_rules(expected)
    # Every planted bug in a class the rules claim to cover is found, with no false positives on the clean files.
    assert score.found == score.planted
    assert score.false_positives == 0
    assert benchmark.gate(score) == []


def test_scoring_counts_a_false_positive_on_a_clean_file():
    expected = benchmark.load_expected()
    clean = expected["clean"][0]
    fake = [{"file_path": clean, "start_line": 1, "end_line": 1, "evidence_tier": "ai_suggestion", "severity": "high", "category": "injection", "title": "t"}]
    score = benchmark.score_findings("fake", fake, expected, only_covered_classes=True, seconds=0.0, coverage=None)
    assert score.false_positives == 1 and score.found == 0


def test_the_full_default_benchmark_runs_with_fake_models_and_saves_results(monkeypatch, tmp_path):
    # No provider is configured here (conftest): the default run brings its own fake one and needs nothing local.
    monkeypatch.setattr(benchmark, "DOCS", tmp_path / "engine-benchmark.md")
    out = tmp_path / "bench.json"
    code = benchmark.main(["--json", str(out)])
    assert code == 0  # the gate passes
    data = json.loads(out.read_text())
    scores = {s["analysis"]: s for s in data["scores"]}
    assert scores["rules (deterministic)"]["falsePositives"] == 0
    assert scores["auditor (fake model)"]["found"] == scores["auditor (fake model)"]["planted"]  # the pipeline kept every reported bug
    assert providers._env() == {}  # the run restored the (empty) test configuration
    assert "not a general accuracy claim" in data["note"]
    assert (tmp_path / "engine-benchmark.md").exists()
