"""Exporting a scan's findings: SARIF 2.1.0, CSV and JSON, from stored data only."""

import csv
import io
import json

import pytest
from conftest import sign_in, sql
from test_reports import GH_TOKEN, W

LEVELS = {"error", "warning", "note", "none"}


@pytest.fixture
def w(client):
    return W(client, "exporter")


def seed(w: W) -> str:
    job = w.scan(commit="abc1234def", trigger="manual")
    w.finding(job, "SQL built from user input", "critical", "security", "validated", "api/db.py", 10, category="injection", fp="fp-sql", poc={"steps": "send a quote", "code": f"curl -H 'Authorization: {GH_TOKEN}' https://x/?q='", "output": "syntax error near '''"})
    w.finding(job, "Weak hash", "high", "security", "ai_suggestion", "api/hash.py", 4, category="crypto", fp="fp-hash")
    w.finding(job, "Unused import", "info", "review", "ai_suggestion", "app.py", 1, category="code-smell", fp="fp-import")
    w.finding(job, "Slow loop", "medium", "review", "deterministic", "app.py", 20, category="performance", fp="fp-loop")
    w.finding(job, "Not a bug", "low", "review", status="dismissed", dismissed_reason="false_positive", fp="fp-nb", file="app.py", line=30)
    w.finding(job, "Gone now", "high", "review", status="resolved", fp="fp-gone", file="app.py", line=40)
    return job


def get(client, job, fmt, **q):
    return client.get(f"/scans/{job}/export", params={"format": fmt, **q})


# ── SARIF ─────────────────────────────────────────────────────────────────────


def check_sarif(doc: dict) -> None:
    """The structure the fields we emit must have (SARIF 2.1.0): this is the part of the schema these exports use."""
    assert doc["version"] == "2.1.0" and doc["$schema"].endswith("sarif-2.1.0.json") and isinstance(doc["runs"], list)
    for run in doc["runs"]:
        driver = run["tool"]["driver"]
        assert isinstance(driver["name"], str) and driver["name"]
        ids = [r["id"] for r in driver["rules"]]
        assert len(ids) == len(set(ids))  # rule ids are unique
        for rule in driver["rules"]:
            assert rule["defaultConfiguration"]["level"] in LEVELS and rule["shortDescription"]["text"]
        for inv in run["invocations"]:
            assert isinstance(inv["executionSuccessful"], bool)
        for prov in run["versionControlProvenance"]:
            assert prov["repositoryUri"].startswith("https://") and prov["revisionId"]
        for res in run["results"]:
            assert driver["rules"][res["ruleIndex"]]["id"] == res["ruleId"] and res["level"] in LEVELS and res["message"]["text"]
            assert len(res["locations"]) == 1
            phys = res["locations"][0]["physicalLocation"]
            assert phys["artifactLocation"]["uri"] and not phys["artifactLocation"]["uri"].startswith("/") and ".." not in phys["artifactLocation"]["uri"]
            region = phys["region"]
            assert isinstance(region["startLine"], int) and region["startLine"] >= 1 and region["endLine"] >= region["startLine"]
            if "startColumn" in region:
                assert region["startColumn"] >= 1 and region["endColumn"] > region["startColumn"]
            for s in res.get("suppressions", []):
                assert s["kind"] in ("inSource", "external") and s["status"] in ("accepted", "underReview", "rejected")
            assert isinstance(res["properties"]["engine"], str)


def test_the_sarif_export_has_the_structure_sarif_2_1_0_needs(client, w):
    job = seed(w)
    r = get(client, job, "sarif")
    assert r.status_code == 200 and r.headers["content-type"] == "application/sarif+json" and r.headers["content-disposition"] == 'attachment; filename="codevision-octo-tiny-abc1234-findings.sarif"'
    doc = r.json()
    check_sarif(doc)
    assert [run["tool"]["driver"]["name"] for run in doc["runs"]] == ["CodeVision.ai Code Review", "CodeVision.ai Security"]
    review, security = doc["runs"]
    assert len(review["results"]) == 4 and len(security["results"]) == 2  # every status is in the export, marked as such
    sql_hit = next(x for x in security["results"] if x["message"]["text"].startswith("SQL built"))
    assert sql_hit["level"] == "error" and sql_hit["ruleId"] == "codevision/security/injection" and sql_hit["partialFingerprints"] == {"codevision/v1": "fp-sql"}
    assert sql_hit["locations"][0]["physicalLocation"] == {"artifactLocation": {"uri": "api/db.py", "uriBaseId": "%SRCROOT%"}, "region": {"startLine": 10, "endLine": 10, "startColumn": 1, "endColumn": 9}}
    assert sql_hit["properties"] | {"proofOfConcept": None} == {"engine": "security", "evidenceTier": "Validated", "severity": "critical", "status": "open", "category": "injection", "securitySeverity": "9.5", "proofOfConcept": None}
    levels = {x["message"]["text"].split("\n")[0]: x["level"] for run in doc["runs"] for x in run["results"]}
    assert levels["Weak hash"] == "error" and levels["Slow loop"] == "warning" and levels["Unused import"] == "note"
    assert review["versionControlProvenance"] == [{"repositoryUri": "https://github.com/octo/tiny#exporter", "revisionId": "abc1234def", "branch": "main"}]
    assert review["invocations"] == [{"executionSuccessful": True}]


def test_sarif_marks_dismissed_and_resolved_findings_with_their_reason(client, w):
    job = seed(w)
    results = {x["message"]["text"].split("\n")[0]: x for run in get(client, job, "sarif").json()["runs"] for x in run["results"]}
    nb, gone, live = results["Not a bug"], results["Gone now"], results["Slow loop"]
    assert nb["suppressions"][0]["justification"] == "Dismissed (false positive)" and nb["properties"]["status"] == "dismissed" and nb["properties"]["dismissedReason"] == "false_positive"
    assert gone["suppressions"][0]["justification"].startswith("Resolved") and gone["properties"]["status"] == "resolved" and gone["properties"]["resolvedAt"]
    assert "suppressions" not in live and live["properties"]["status"] == "open"
    only_open = get(client, job, "sarif", status="open").json()
    assert sum(len(run["results"]) for run in only_open["runs"]) == 4 and all("suppressions" not in x for run in only_open["runs"] for x in run["results"])


def test_the_proof_of_concept_is_masked_and_only_for_validated_findings(client, w):
    job = seed(w)
    text = get(client, job, "sarif").text + get(client, job, "json").text + get(client, job, "csv").text
    assert GH_TOKEN not in text and GH_TOKEN[4:] not in text  # masked in every format
    poc = next(x for run in get(client, job, "sarif").json()["runs"] for x in run["results"] if "proofOfConcept" in x["properties"])["properties"]["proofOfConcept"]
    assert poc["steps"] == "send a quote" and "ghp_" in poc["code"] and "•" in poc["code"]
    flat = json.dumps(get(client, job, "json").json())
    assert flat.count("proofOfConcept") == 1  # the one Validated finding; the AI suggestions carry none


def test_an_engine_that_stopped_early_is_a_partial_run_and_one_that_did_not_run_has_no_run(client, w):
    job = w.scan(stages={"review": {"status": "done"}, "security": {"status": "partial", "message": "stopped early: rate limit"}})
    w.finding(job, "One", "high", "security", fp="fp1")
    doc = get(client, job, "sarif").json()
    check_sarif(doc)
    sec = doc["runs"][1]["invocations"][0]
    assert sec["executionSuccessful"] is False and sec["toolExecutionNotifications"][0]["message"]["text"] == "stopped early: rate limit"
    only_review = w.scan(stages={"review": {"status": "done"}, "security": {"status": "failed", "message": "x"}})
    assert [r["tool"]["driver"]["name"] for r in get(client, only_review, "sarif").json()["runs"]] == ["CodeVision.ai Code Review"]


def test_a_scan_where_nothing_ran_exports_nothing_and_does_not_call_it_clean(client, w):
    job = w.scan(stages={"review": {"status": "skipped"}, "security": {"status": "failed", "message": "x"}})
    doc = get(client, job, "sarif").json()
    check_sarif(doc)
    assert doc["runs"] == [] and "not a clean result" in doc["properties"]["codevision"]["note"]
    j = get(client, job, "json").json()
    assert j["counts"]["open"] is None and j["counts"]["severity"] is None and j["findings"] == [] and j["scan"]["engines"]["ran"] == []
    assert get(client, job, "csv").text.strip().split("\r\n") == [",".join(["id", "engine", "evidence_tier", "severity", "category", "rule_id", "cwe", "title", "message", "file", "start_line", "end_line", "status", "dismissed_reason", "dismissed_note", "resolved_at", "reopened", "fix_status", "fingerprint", "proof_of_concept", "corroborated_by"])]


# ── CSV and JSON ──────────────────────────────────────────────────────────────


def test_the_csv_has_the_documented_columns_and_one_row_per_finding(client, w):
    job = seed(w)
    r = get(client, job, "csv")
    assert r.headers["content-type"] == "text/csv; charset=utf-8" and r.headers["content-disposition"].endswith('findings.csv"')
    rows = list(csv.DictReader(io.StringIO(r.text)))
    assert list(rows[0]) == ["id", "engine", "evidence_tier", "severity", "category", "rule_id", "cwe", "title", "message", "file", "start_line", "end_line", "status", "dismissed_reason", "dismissed_note", "resolved_at", "reopened", "fix_status", "fingerprint", "proof_of_concept", "corroborated_by"]
    assert len(rows) == 6 and [x["severity"] for x in rows] == ["critical", "high", "high", "medium", "low", "info"]  # most severe first
    sql_row = rows[0]
    assert sql_row["engine"] == "security" and sql_row["evidence_tier"] == "Validated" and sql_row["file"] == "api/db.py" and sql_row["start_line"] == "10" and sql_row["status"] == "open" and "send a quote" in sql_row["proof_of_concept"]
    by = {x["title"]: x for x in rows}
    assert by["Not a bug"]["status"] == "dismissed" and by["Not a bug"]["dismissed_reason"] == "false_positive" and by["Gone now"]["status"] == "resolved" and by["Gone now"]["resolved_at"]
    assert by["Slow loop"]["evidence_tier"] == "Deterministic" and by["Weak hash"]["proof_of_concept"] == ""  # an AI suggestion has no proof of concept
    assert len(list(csv.reader(io.StringIO(get(client, job, "csv", status="open").text)))) == 5  # header + 4 open (a cell may hold several lines)


def test_csv_cells_a_spreadsheet_could_run_as_formulas_are_neutralised(client, w):
    job = w.scan()
    w.finding(job, "=HYPERLINK(\"http://evil\",\"x\")", "high", fp="f1")
    w.finding(job, "+1+1", "high", fp="f2")
    w.finding(job, "@SUM(A1)", "high", fp="f3")
    w.finding(job, "Fine, with a comma and \"quotes\"\nand a newline", "high", fp="f4")
    rows = list(csv.DictReader(io.StringIO(get(client, job, "csv").text)))
    titles = sorted(x["title"] for x in rows)
    assert all(t.startswith("'") for t in titles if t[1:2] in ("=", "+", "@")) and "'=HYPERLINK(\"http://evil\",\"x\")" in titles and "'+1+1" in titles and "'@SUM(A1)" in titles
    assert "Fine, with a comma and \"quotes\"\nand a newline" in titles  # ordinary text round-trips


def test_the_json_export_carries_the_scan_the_counts_and_every_finding(client, w):
    job = seed(w)
    r = get(client, job, "json")
    assert r.headers["content-type"] == "application/json"
    doc = r.json()
    assert doc["scan"]["repository"] == "octo/tiny" and doc["scan"]["commit"] == "abc1234def" and doc["scan"]["engines"]["ran"] == ["review", "security"] and doc["scan"]["trigger"] == "manual"
    assert doc["counts"]["open"] == 4 and doc["counts"]["severity"] == {"critical": 1, "high": 1, "medium": 1, "low": 0, "info": 1} and doc["counts"]["tier"] == {"deterministic": 1, "ai_suggestion": 2, "validated": 1} and doc["counts"]["exported"] == 6
    first = doc["findings"][0]
    assert first["engine"] == "security" and first["evidenceTier"] == "Validated" and first["severity"] == "critical" and first["file"] == "api/db.py" and first["startLine"] == 10 and first["status"] == "open" and first["proofOfConcept"]["steps"] == "send a quote"
    assert {f["status"] for f in doc["findings"]} == {"open", "dismissed", "resolved"} and next(f for f in doc["findings"] if f["title"] == "Not a bug")["dismissedReason"] == "false_positive"


# ── Access and the latest results ─────────────────────────────────────────────


def test_exports_belong_to_their_owner_and_only_finished_scans_export(client, w):
    job = seed(w)
    running = w.scan(status="reviewing", stages={})
    assert get(client, running, "json").status_code == 409
    assert client.get(f"/scans/{job}/export", params={"format": "xml"}).status_code == 422
    other = sign_in(client, "someone-else")
    assert other and get(client, job, "sarif").status_code == 404 and client.get(f"/repos/{w.repo}/export").status_code == 404


def test_the_repository_export_is_the_scan_its_views_show(client, w):
    older = seed(w)
    newer = w.scan(commit="fff9999aaa")
    w.finding(newer, "Only in the newer scan", "high", fp="fp-new")
    doc = client.get(f"/repos/{w.repo}/export", params={"format": "json"}).json()
    assert doc["scan"]["id"] == newer and [f["title"] for f in doc["findings"]] == ["Only in the newer scan"]
    assert older != newer and client.get(f"/repos/{w.repo}/export", params={"format": "csv"}).headers["content-disposition"].endswith("fff9999-findings.csv\"")
    empty = W(client, "unscanned")
    assert client.get(f"/repos/{empty.repo}/export").status_code == 409
