"""When a finding may show again, and when it must not: a dismissal follows its code when lines move, and a removed
repository leaves nothing behind, so adding it again starts clean. (Resolved after a re-scan: test_recheck.py; a merged
revert: test_undo.py; a baseline: test_baseline.py.)"""

import pytest
from conftest import FRONT, sql
from test_review import APP_PY, FIXTURE, engine, write_repo  # noqa: F401 - `engine` is a fixture

from app import clone, pipeline, review
from app.config import settings

CONFIRM = {**FRONT, "X-Confirm-Delete": "octo/tiny"}
SHIFT = 3


def shifted(dest):
    """The same app.py with three new lines at the top: every finding's code is unchanged, its line numbers move."""
    write_repo(dest)
    (dest / "src" / "app.py").write_text("# added\n# added too\n\n" + APP_PY, newline="")
    return "def5678abc1234"


def shifted_result():
    moved = [{**c, "start_line": c["start_line"] + SHIFT, "end_line": c["end_line"] + SHIFT} if str(c["path"]).endswith("app.py") else c for c in FIXTURE["comments"]]
    return {**FIXTURE, "comments": moved}


def test_a_dismissed_finding_stays_dismissed_when_its_line_moves(client, engine, monkeypatch):  # noqa: F811
    rid, jid = engine
    pipeline.run_scan(jid)
    first = client.get(f"/repos/{rid}/findings").json()["findings"]
    target = next(f for f in first if f["filePath"] == "src/app.py" and f["severity"] == "critical")
    assert client.post(f"/findings/{target['id']}/dismiss", json={"reason": "false_positive"}, headers=FRONT).json()["status"] == "dismissed"

    monkeypatch.setattr(clone, "checkout", lambda owner, name, branch, dest, token=None, stop=None, base_sha=None: (shifted(dest), 2, 900))
    monkeypatch.setattr(review, "run_batch", lambda *a, **k: review.Batch(0, [], result=shifted_result()))
    again = client.post(f"/repos/{rid}/rescan", json={"full": True}, headers=FRONT).json()
    pipeline.run_scan(again["id"])
    second = client.get(f"/repos/{rid}/findings").json()
    assert second["job"]["id"] == again["id"]
    same = next(f for f in second["findings"] if f["anchor"] == target["anchor"])
    assert same["line"] == target["line"] + SHIFT and same["status"] == "dismissed" and same["id"] != target["id"]
    assert second["job"]["counts"]["critical"] == 0
    # The other findings moved with their code and are still open, not dismissed with it.
    assert [f["status"] for f in second["findings"] if f["filePath"] == "src/app.py" and f["anchor"] != target["anchor"]] == ["open"] * (len([f for f in first if f["filePath"] == "src/app.py"]) - 1)


def table_counts(client, rid: str, jobs: list[str]) -> dict[str, int]:
    """Every row that belongs to the repository, by table."""
    jobs_sql = "(select unnest(cast(:jobs as uuid[])))"
    queries = {
        "repositories": ("select count(*) from repositories where id = :rid", {"rid": rid}),
        "scan_jobs": ("select count(*) from scan_jobs where repository_id = :rid", {"rid": rid}),
        "scan_logs": (f"select count(*) from scan_logs where scan_job_id in {jobs_sql}", {"jobs": jobs}),
        "findings": (f"select count(*) from findings where scan_job_id in {jobs_sql}", {"jobs": jobs}),
        "ai_explanations": (f"select count(*) from ai_explanations e join findings f on f.id = e.finding_id where f.scan_job_id in {jobs_sql}", {"jobs": jobs}),
        "orphan_explanations": ("select count(*) from ai_explanations e where not exists (select 1 from findings f where f.id = e.finding_id)", {}),
        "fix_suggestions": ("select count(*) from fix_suggestions where not exists (select 1 from findings f where f.id = fix_suggestions.finding_id)", {}),
        "reports": (f"select count(*) from reports where scan_job_id in {jobs_sql}", {"jobs": jobs}),
        "scan_cache": (f"select count(*) from scan_cache where scan_job_id in {jobs_sql}", {"jobs": jobs}),
    }
    return {name: client.portal.call(sql, q, p) for name, (q, p) in queries.items()}


def test_a_removed_repository_leaves_nothing_behind_and_adding_it_again_starts_clean(client, engine):  # noqa: F811
    rid, jid = engine
    pipeline.run_scan(jid)
    findings = client.get(f"/repos/{rid}/findings").json()["findings"]
    target = next(f for f in findings if f["severity"] == "critical")
    client.post(f"/findings/{target['id']}/dismiss", json={"reason": "false_positive"}, headers=FRONT)
    assert client.post(f"/repos/{rid}/reports", json={}, headers=FRONT).status_code == 200
    before = table_counts(client, rid, [jid])
    assert before["findings"] > 0 and before["reports"] == 1 and before["scan_logs"] > 0 and before["scan_cache"] == 1

    assert client.delete(f"/repos/{rid}", headers=CONFIRM).status_code == 204
    assert table_counts(client, rid, [jid]) == dict.fromkeys(before, 0)
    assert not (settings.clones_dir / rid).exists()
    assert not (settings.clones_dir.parent / "engine-out" / jid).exists()
    assert client.get(f"/repos/{rid}/findings").status_code == 404

    added = client.post("/repos", json={"owner": "octo", "name": "tiny", "branch": "main", "consent": True, "source": "pasted", "engines": ["review"]}, headers=FRONT).json()
    assert added["repo"]["id"] != rid
    pipeline.run_scan(added["job"]["id"])
    fresh = client.get(f"/repos/{added['repo']['id']}/findings").json()
    assert all(f["status"] == "open" for f in fresh["findings"])  # the old dismissal did not come back
    assert next(f for f in fresh["findings"] if f["anchor"] == target["anchor"])["status"] == "open"
    assert fresh["job"]["mode"]["mode"] == "full"  # nothing to build on: no earlier scan survived
    assert client.get(f"/repos/{added['repo']['id']}/reports").json()["reports"] == []


@pytest.mark.parametrize("path", ["/repos/{rid}/findings", "/repos/{rid}/reports", "/repos/{rid}/tree"])
def test_another_user_cannot_read_a_repository_directly(client, engine, path):  # noqa: F811
    from conftest import sign_in

    rid, jid = engine
    pipeline.run_scan(jid)
    client.cookies.clear()
    sign_in(client, "someone-else")
    assert client.get(path.format(rid=rid)).status_code == 404
    client.cookies.clear()
    assert client.get(path.format(rid=rid)).status_code == 401
