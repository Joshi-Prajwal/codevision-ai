"""Ignore with reason (the editor's lightbulb): the developer's own words are stored with the dismissal, masked, and shown
in the finding, the report (and its PDF) and every export."""

import pytest
from ai_helpers import build_world
from conftest import FRONT

SECRET = "ghp_" + "Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8"


@pytest.fixture
def world(client, tmp_path):
    return build_world(client, tmp_path, who="ignore")


def test_the_reason_is_stored_masked_and_shown_in_the_report_and_exports(client, world):
    note = f"  Test fixture only;\n never deployed. token {SECRET}  "
    r = client.post(f"/findings/{world.finding_id}/dismiss", json={"reason": "ignore", "note": note}, headers=FRONT)
    assert r.status_code == 200, r.text
    dismissal = r.json()["dismissal"]
    assert dismissal["reason"] == "ignore" and dismissal["note"].startswith("Test fixture only; never deployed. token ghp_") and SECRET not in dismissal["note"]

    report = client.post(f"/repos/{world.repo_id}/reports", json={}, headers=FRONT).json()
    (ignored,) = report["ignored"]
    assert (ignored["title"], ignored["file"], ignored["line"], ignored["reason"]) == ("SQL built from user input", "app.py", 6, "ignore")
    assert ignored["note"] == dismissal["note"]
    pdf = client.get(f"/reports/{report['id']}/pdf")
    assert pdf.status_code == 200 and pdf.content.startswith(b"%PDF")

    csv = client.get(f"/scans/{world.job_id}/export", params={"format": "csv"}).text
    assert "dismissed_note" in csv.splitlines()[0] and "Test fixture only; never deployed." in csv and SECRET not in csv
    sarif = client.get(f"/scans/{world.job_id}/export", params={"format": "sarif"}).json()
    (result,) = sarif["runs"][0]["results"]
    assert result["suppressions"][0]["justification"].startswith("Dismissed (ignore): Test fixture only; never deployed.")
    assert result["properties"]["dismissedNote"] == dismissal["note"]
    data = client.get(f"/scans/{world.job_id}/export", params={"format": "json"}).json()
    assert data["findings"][0]["dismissedNote"] == dismissal["note"]


def test_a_note_is_optional_and_limited(client, world):
    r = client.post(f"/findings/{world.finding_id}/dismiss", json={"reason": "false_positive"}, headers=FRONT)
    assert r.status_code == 200 and r.json()["dismissal"] == {"reason": "false_positive", "note": None}
    assert client.post(f"/findings/{world.finding_id}/dismiss", json={"reason": "ignore", "note": "x" * 501}, headers=FRONT).status_code == 422
