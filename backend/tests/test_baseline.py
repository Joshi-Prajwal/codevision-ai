"""Baseline: mark the current open findings as known, show only what is new since, and undo it. Reversible and audited."""

import json

import pytest
from conftest import FRONT, sign_in, sql
from test_reports import W


@pytest.fixture
def w(client):
    return W(client, "baseliner")


def audit(client, w) -> list[str]:
    return (client.portal.call(sql, "select string_agg(action, ',' order by id) from audit_log where user_id = :u and action like 'baseline.%'", {"u": w.user}) or "").split(",")


def test_a_baseline_marks_current_findings_as_known_and_the_next_scan_shows_what_is_new(client, w):
    first = w.scan(commit="1111111")
    w.finding(first, "Known one", fp="fp-known", severity="high")
    w.finding(first, "Known two", fp="fp-known2", severity="low")
    w.finding(first, "Already dismissed", fp="fp-dismissed", status="dismissed")  # not open: not part of the baseline
    r = client.post(f"/repos/{w.repo}/baseline", headers=FRONT)
    assert r.status_code == 200 and r.json()["baseline"]["count"] == 2 and r.json()["baseline"]["commit"] == "1111111"
    before = client.get(f"/repos/{w.repo}/findings").json()
    assert before["baseline"]["count"] == 2 and all(f["sinceBaseline"] is False for f in before["findings"] if f["status"] == "open")

    second = w.scan(commit="2222222")
    w.finding(second, "Known one, moved", fp="fp-known", line=30)
    w.finding(second, "Brand new", fp="fp-new", severity="critical")
    data = client.get(f"/repos/{w.repo}/findings").json()
    flags = {f["title"]: f["sinceBaseline"] for f in data["findings"]}
    assert flags == {"Known one, moved": False, "Brand new": True}  # the same fingerprint stays known wherever it moved
    report = client.post(f"/repos/{w.repo}/reports", json={}, headers=FRONT).json()
    assert report["baseline"]["newSinceBaseline"] == 1 and report["baseline"]["severity"]["critical"] == 1 and report["baseline"]["count"] == 2 and report["counts"]["open"] == 2  # the report's totals still count everything
    pdf = client.get(f"/reports/{report['id']}/pdf")
    assert pdf.status_code == 200 and pdf.content.startswith(b"%PDF-")
    sarif = client.get(f"/scans/{second}/export", params={"format": "sarif"}).json()
    states = {x["message"]["text"].split("\n")[0]: x.get("baselineState") for run in sarif["runs"] for x in run["results"]}
    assert states == {"Known one, moved": "unchanged", "Brand new": "new"}
    j = client.get(f"/scans/{second}/export", params={"format": "json"}).json()
    assert {f["title"]: f["sinceBaseline"] for f in j["findings"]} == {"Known one, moved": False, "Brand new": True}


def test_clearing_the_baseline_makes_everything_new_again_and_is_idempotent(client, w):
    job = w.scan()
    w.finding(job, fp="fp-a")
    client.post(f"/repos/{w.repo}/baseline", headers=FRONT)
    assert client.delete(f"/repos/{w.repo}/baseline", headers=FRONT).json() == {"baseline": None}
    assert client.delete(f"/repos/{w.repo}/baseline", headers=FRONT).json() == {"baseline": None}
    data = client.get(f"/repos/{w.repo}/findings").json()
    assert data["baseline"] is None and all("sinceBaseline" not in f for f in data["findings"])
    assert "baseline" not in client.post(f"/repos/{w.repo}/reports", json={}, headers=FRONT).json()
    assert audit(client, w) == ["baseline.set", "baseline.clear", "baseline.clear"]
    detail = json.loads(client.portal.call(sql, "select detail::text from audit_log where user_id = :u and action = 'baseline.set'", {"u": w.user}))
    assert detail["repo"] == "octo/tiny" and detail["findings"] == 1 and detail["replaced"] is False


def test_setting_it_again_replaces_it_and_needs_results_and_the_owner(client, w):
    assert client.post(f"/repos/{w.repo}/baseline", headers=FRONT).status_code == 409  # nothing scanned yet
    job = w.scan()
    w.finding(job, fp="fp-a")
    client.post(f"/repos/{w.repo}/baseline", headers=FRONT)
    w.finding(job, "Another", fp="fp-b")
    again = client.post(f"/repos/{w.repo}/baseline", headers=FRONT).json()
    assert again["baseline"]["count"] == 2
    assert json.loads(client.portal.call(sql, "select detail::text from audit_log where user_id = :u and action = 'baseline.set' order by id desc limit 1", {"u": w.user}))["replaced"] is True
    assert client.post(f"/repos/{w.repo}/baseline").status_code == 403  # CSRF: needs the app's origin
    nothing_ran = W(client, "baseline-empty")
    nothing_ran.scan(stages={"review": {"status": "skipped"}})
    assert client.post(f"/repos/{nothing_ran.repo}/baseline", headers=FRONT).status_code == 409
    sign_in(client, "outsider")
    assert client.post(f"/repos/{w.repo}/baseline", headers=FRONT).status_code == 404 and client.delete(f"/repos/{w.repo}/baseline", headers=FRONT).status_code == 404
