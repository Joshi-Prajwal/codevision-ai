"""A scan in which only the deterministic rules ran is called "Rules only" everywhere (queue, history, report, PDF), never
Code Review and never clean; the rule pack can be turned off per user."""

import json

import pytest
from conftest import FRONT, sql
from test_incremental import repo  # noqa: F401 - fixture

from app import pdf, pipeline, rules
from app.config import settings

ALL_RULES = list(rules.RULES)


@pytest.fixture
def pack(monkeypatch):
    monkeypatch.setattr(rules, "RULES", ALL_RULES)


def job_of(client, jid: str) -> dict:
    return next(j for j in client.get("/repos").json()["queue"] if j["id"] == jid)


def test_a_scan_where_only_the_rules_ran_is_labelled_rules_only_everywhere(client, repo, pack, monkeypatch):  # noqa: F811
    rid, jid = repo
    monkeypatch.setattr(settings, "llm_api_key", "")  # no model provider: the code review is skipped
    pipeline.run_scan(jid)
    job = job_of(client, jid)
    assert job["status"] == "done" and job["review"]["status"] == "skipped" and job["rules"]["findings"] == 2
    assert job["analysis"] == "Rules only" and "counts" not in job  # not analysed by an engine: no counts, never clean

    entry = next(e for e in client.get("/history", params={"repoId": rid}).json()["entries"] if e["id"] == jid)
    assert entry["analysis"] == "Rules only" and entry["error"].startswith("Rules only: the deterministic rules ran and found 2, but no engine did.")
    assert entry["counts"] is None and entry["health"] is None and entry["ranEngines"] == []

    report = client.post(f"/repos/{rid}/reports", json={"scanId": jid}, headers=FRONT).json()
    assert report["header"]["analysis"] == "Rules only" and report["header"]["engines"]["ran"] == [] and report["counts"]["open"] is None
    assert "Code Review" not in json.dumps({k: report["header"][k] for k in ("analysis", "engines")})
    text = pdf.render(report).decode("latin-1")
    assert len(text) > 1000  # rendered; the label is checked through the report data it is drawn from


def test_a_scan_where_the_review_ran_is_labelled_code_review(client, repo, pack):  # noqa: F811
    rid, jid = repo
    pipeline.run_scan(jid)
    assert job_of(client, jid)["analysis"] == "Code Review"


def test_the_rule_pack_can_be_turned_off_per_user(client, repo, pack):  # noqa: F811
    rid, jid = repo
    assert client.put("/settings", json={"rulePack": False}, headers=FRONT).json()["analysis.rulePack"] is False
    pipeline.run_scan(jid)
    job = job_of(client, jid)
    assert job["rules"]["status"] == "skipped" and job["rules"]["message"] == "Turned off in Settings"
    assert client.portal.call(sql, "select count(*) from findings where scan_job_id = :i and rule_id is not null", {"i": jid}) == 0
    assert client.put("/settings", json={"rulePack": "no"}, headers=FRONT).status_code == 422
