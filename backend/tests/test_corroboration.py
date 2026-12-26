"""A rule hit on a line an engine already reported is not a second finding: the finding keeps its own tier and is counted
once, and carries the rule as corroboration ("Also matched by rule <id>") in the API, SARIF, CSV, JSON, the report and the
PDF. A rule hit nothing else reported is stored as its own Deterministic finding, with no corroboration."""

import csv
import io
import json
import re

import pytest
from conftest import FRONT, sql
from test_incremental import comments_for, repo  # noqa: F401 - `repo` is a fixture

from app import pipeline, review, rules

ALL_RULES = list(rules.RULES)
SQL_RULE, TOKEN_RULE = "py-sql-string", "secret-token-shape"


@pytest.fixture
def pack(monkeypatch):
    monkeypatch.setattr(rules, "RULES", ALL_RULES)


def surfaces(client, rid: str, jid: str) -> dict:
    """The open-findings total as every surface reports it."""
    seen = {}
    seen["queue"] = sum(next(j for j in client.get("/repos").json()["queue"] if j["id"] == jid)["counts"].values())
    view = client.get(f"/repos/{rid}/findings").json()
    seen["findings view"] = sum(1 for f in view["findings"] if f["status"] == "open")
    seen["history"] = sum(next(e for e in client.get("/history", params={"repoId": rid}).json()["entries"] if e["id"] == jid)["openNow"].values())
    report = client.post(f"/repos/{rid}/reports", json={"scanId": jid}, headers=FRONT).json()
    seen["report"] = report["counts"]["open"]
    # The PDF lists every open finding of this small scan by location in its detail table (pages are uncompressed).
    pdf_text = client.get(f"/reports/{report['id']}/pdf").content.decode("latin-1")
    seen["pdf"] = len(re.findall(r"\((src/[\w./-]+:\d+)\)", pdf_text))
    seen["json"] = json.loads(client.get(f"/repos/{rid}/export", params={"format": "json"}).text)["counts"]["open"]
    seen["csv"] = sum(1 for r in csv.DictReader(io.StringIO(client.get(f"/repos/{rid}/export", params={"format": "csv"}).text)) if r["status"] == "open")
    sarif = json.loads(client.get(f"/repos/{rid}/export", params={"format": "sarif"}).text)
    seen["sarif"] = sum(1 for run in sarif["runs"] for r in run["results"] if r["properties"]["status"] == "open")
    return seen


def test_a_rule_that_matches_an_engine_finding_corroborates_it_and_is_counted_once(client, repo, pack):  # noqa: F811
    rid, jid = repo
    pipeline.run_scan(jid)
    rows = json.loads(client.portal.call(sql, "select json_agg(json_build_object('line', start_line, 'tier', evidence_tier, 'rule', rule_id, 'by', corroboration))::text from findings where scan_job_id = :j", {"j": jid}))
    assert not [r for r in rows if r["rule"]]  # no second finding for a line the review already reported
    confirmed = {r["line"]: r for r in rows if r["by"]}
    assert set(confirmed) == {4, 8}  # the token (line 4) and the SQL built from an f-string (line 8)
    assert {c["ruleId"] for c in confirmed[8]["by"]} == {SQL_RULE} and {c["ruleId"] for c in confirmed[4]["by"]} == {TOKEN_RULE}
    assert all(r["tier"] == "ai_suggestion" for r in confirmed.values())  # the tier stays the finding's own: never relabelled Deterministic
    assert confirmed[8]["by"][0]["message"] == rules.BY_ID[SQL_RULE].why

    finding = next(f for f in client.get(f"/repos/{rid}/findings").json()["findings"] if f["line"] == 8)
    assert finding["evidence"] == "ai" and finding["corroboratedBy"][0]["ruleId"] == SQL_RULE and "ruleId" not in finding

    sarif = json.loads(client.get(f"/repos/{rid}/export", params={"format": "sarif"}).text)
    result = next(r for run in sarif["runs"] for r in run["results"] if r["locations"][0]["physicalLocation"]["region"]["startLine"] == 8)
    assert result["properties"]["corroboratedBy"] == [SQL_RULE] and result["properties"]["evidenceTier"] == "AI suggestion"
    assert "CodeVision.ai Rules" not in [run["tool"]["driver"]["name"] for run in sarif["runs"]]  # nothing stored by the rules themselves
    rows = list(csv.DictReader(io.StringIO(client.get(f"/repos/{rid}/export", params={"format": "csv"}).text)))
    assert next(r for r in rows if r["start_line"] == "8")["corroborated_by"] == SQL_RULE
    doc = json.loads(client.get(f"/repos/{rid}/export", params={"format": "json"}).text)
    assert next(f for f in doc["findings"] if f["startLine"] == 8)["corroboratedBy"] == [SQL_RULE]
    report = client.post(f"/repos/{rid}/reports", json={"scanId": jid}, headers=FRONT).json()
    assert next(f for f in report["findings"] if f["line"] == 8)["corroboratedBy"] == [SQL_RULE] and report["rules"]["corroborated"] == 2
    text = client.get(f"/reports/{report['id']}/pdf").content.decode("latin-1")  # pages are uncompressed; the narrow cell may wrap the line
    assert "Also matched by" in text and SQL_RULE in text and TOKEN_RULE in text

    seen = surfaces(client, rid, jid)
    assert len(set(seen.values())) == 1 and seen["queue"] == len(rows), seen  # one number on every surface


def test_a_rule_hit_nothing_else_reported_is_its_own_deterministic_finding(client, repo, pack, monkeypatch):  # noqa: F811
    rid, jid = repo
    # The review engine reports nothing on src/app.py: only the rules see the token and the SQL.
    monkeypatch.setattr(review, "run_batch", lambda root, paths, *a, **k: review.Batch(0, [], result=comments_for([p for p in paths if p != "src/app.py"])))
    pipeline.run_scan(jid)
    rows = json.loads(client.portal.call(sql, "select json_agg(json_build_object('line', start_line, 'tier', evidence_tier, 'rule', rule_id, 'by', corroboration))::text from findings where scan_job_id = :j", {"j": jid}))
    by_rule = {r["rule"]: r for r in rows if r["rule"]}
    assert set(by_rule) == {SQL_RULE, TOKEN_RULE} and all(r["tier"] == "deterministic" and r["by"] is None for r in by_rule.values())
    assert not [r for r in rows if r["by"]]
    stage = next(j for j in client.get("/repos").json()["queue"] if j["id"] == jid)["rules"]
    assert stage["findings"] == 2 and stage["covered"] == 0 and stage["corroborated"] == 0
    seen = surfaces(client, rid, jid)
    assert len(set(seen.values())) == 1, seen
    sarif = json.loads(client.get(f"/repos/{rid}/export", params={"format": "sarif"}).text)
    assert "CodeVision.ai Rules" in [run["tool"]["driver"]["name"] for run in sarif["runs"]]


def test_a_rescan_attaches_each_rule_once(client, repo, pack):  # noqa: F811
    rid, jid = repo
    pipeline.run_scan(jid)
    again = client.post(f"/repos/{rid}/rescan", json={}, headers=FRONT).json()["id"]  # incremental: unchanged files carried over
    pipeline.run_scan(again)
    rows = json.loads(client.portal.call(sql, "select json_agg(corroboration)::text from findings where scan_job_id = :j and corroboration is not null", {"j": again}))
    assert sorted(c["ruleId"] for by in rows for c in by) == sorted([SQL_RULE, TOKEN_RULE])  # once each, not piled up
