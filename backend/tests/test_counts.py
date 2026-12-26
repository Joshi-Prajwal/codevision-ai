"""One number everywhere: the open High count of a repository is the same in the queue, the findings view, history, the
report and every export, and it counts only open findings of the scan the views show (not dismissed or resolved ones, not an
older scan's). It includes a rule-pack finding tagged Security in a scan where only the code review ran."""

import csv
import io
import json

from conftest import FRONT, sql
from test_review import FIXTURE, engine  # noqa: F401 - `engine` is a fixture

from app import pipeline, review, rules

ALL_RULES = list(rules.RULES)


def test_the_open_high_count_is_one_number_on_every_surface(client, engine, monkeypatch):  # noqa: F811
    monkeypatch.setattr(rules, "RULES", ALL_RULES)
    # The model misses the token on src/app.py line 4: the rule pack reports it (high, tagged Security).
    missed = {**FIXTURE, "comments": [c for c in FIXTURE["comments"] if not (str(c["path"]).endswith("app.py") and c["start_line"] == 4)]}
    monkeypatch.setattr(review, "run_batch", lambda *a, **k: review.Batch(0, [], result=missed))
    rid, older = engine
    pipeline.run_scan(older)
    jid = client.post(f"/repos/{rid}/rescan", json={"full": True}, headers=FRONT).json()["id"]
    pipeline.run_scan(jid)

    # Every finding of the newest scan made High; then one dismissed and one resolved: neither may count.
    client.portal.call(sql, "update findings set severity = 'high' where scan_job_id = :j", {"j": jid})
    ids = client.portal.call(sql, "select string_agg(id::text, ',' order by file_path, start_line) from findings where scan_job_id = :j and rule_id is null", {"j": jid}).split(",")
    assert len(ids) >= 3
    assert client.post(f"/findings/{ids[0]}/dismiss", json={"reason": "false_positive"}, headers=FRONT).status_code == 200
    client.portal.call(sql, "update findings set status = 'resolved', resolved_at = now() where id = cast(:i as uuid)", {"i": ids[1]})
    expected = client.portal.call(sql, "select count(*) from findings where scan_job_id = :j and status = 'open' and severity = 'high'", {"j": jid})
    pack = client.portal.call(sql, "select count(*) from findings where scan_job_id = :j and rule_id = 'secret-token-shape' and engine = 'security'", {"j": jid})
    assert pack == 1 and expected == len(ids) - 2 + 1

    seen = {}
    seen["queue"] = next(j for j in client.get("/repos").json()["queue"] if j["id"] == jid)["counts"]["high"]
    view = client.get(f"/repos/{rid}/findings").json()
    assert view["job"]["id"] == jid
    seen["findings counts"] = view["job"]["counts"]["high"]
    seen["findings list"] = sum(1 for f in view["findings"] if f["status"] == "open" and f["severity"] == "high")
    seen["history"] = next(e for e in client.get("/history", params={"repoId": rid}).json()["entries"] if e["id"] == jid)["openNow"]["high"]
    report = client.post(f"/repos/{rid}/reports", json={}, headers=FRONT).json()
    seen["report"] = report["counts"]["severity"]["high"]
    seen["json"] = json.loads(client.get(f"/repos/{rid}/export", params={"format": "json"}).text)["counts"]["severity"]["high"]
    rows = list(csv.DictReader(io.StringIO(client.get(f"/repos/{rid}/export", params={"format": "csv"}).text)))
    seen["csv"] = sum(1 for r in rows if r["status"] == "open" and r["severity"] == "high")
    sarif = json.loads(client.get(f"/repos/{rid}/export", params={"format": "sarif"}).text)
    seen["sarif"] = sum(1 for run in sarif["runs"] for r in run["results"] if r["properties"]["status"] == "open" and r["properties"]["severity"] == "high")
    assert seen == dict.fromkeys(seen, expected), seen
    assert "CodeVision.ai Rules" in [run["tool"]["driver"]["name"] for run in sarif["runs"]]  # the rule finding has a run of its own
