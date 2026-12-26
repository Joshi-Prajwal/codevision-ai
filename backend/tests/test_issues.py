"""Issues from findings: previewed first (masked explanation, a permalink at the scanned commit, severity, tier, how to fix),
opened on the developer's click, linked on the finding, never duplicated for the same fingerprint, and honest when issues
are off on GitHub or the connection lacks the permission. GitHub is faked."""

import pytest
from ai_helpers import TOKEN, use_github
from conftest import FRONT, sql
from test_undo import world  # noqa: F401 (fixture)

SECRET = "AKIAABCDEFGHIJKLMNOP"


def preview(client, finding_id):
    r = client.post(f"/findings/{finding_id}/issue/preview", headers=FRONT)
    assert r.status_code == 200, r.text
    return r.json()


def create(client, finding_id, digest):
    return client.post(f"/findings/{finding_id}/issue", json={"digest": digest}, headers=FRONT)


def test_preview_then_open_then_link_and_never_duplicate(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    client.portal.call(sql, "update findings set title = :t where id = :f", {"t": f"Hard-coded key {SECRET}", "f": world.finding_id})
    draft = preview(client, world.finding_id)
    assert draft["existing"] is None and gh.issues == []
    assert SECRET not in draft["title"] and SECRET not in draft["body"] and draft["title"].startswith("[CodeVision] High:")
    assert "https://github.com/octo/tiny/blob/abc1234def5678/app.py#L6" in draft["body"]
    assert "Evidence: AI suggestion" in draft["body"] and "How to fix" in draft["body"] and "Engine fix" in draft["body"] and "codevision-fingerprint" in draft["body"]
    out = create(client, world.finding_id, draft["digest"])
    assert out.status_code == 200, out.text
    assert out.json() == {"result": "created", "number": 31, "url": "https://github.com/octo/tiny/issues/31"}
    assert len(gh.issues) == 1 and SECRET not in str(gh.issues) and TOKEN not in str(gh.issues)
    finding = next(f for f in client.get(f"/repos/{world.repo_id}/findings").json()["findings"] if f["id"] == world.finding_id)
    assert finding["issue"] == {"number": 31, "url": "https://github.com/octo/tiny/issues/31"}
    # The same finding (same fingerprint) in a later scan links the issue.
    again = client.portal.call(
        sql,
        "insert into findings (id, scan_job_id, engine, category, severity, evidence_tier, title, message, file_path, start_line, end_line, start_col, end_col, status, fingerprint) "
        "select gen_random_uuid(), scan_job_id, engine, category, severity, evidence_tier, title, message, file_path, start_line, end_line, start_col, end_col, status, fingerprint "
        "from findings where id = :f returning id",
        {"f": world.finding_id},
    )
    assert preview(client, again)["existing"] == {"number": 31, "url": "https://github.com/octo/tiny/issues/31"}
    assert create(client, again, "anything").json()["result"] == "exists" and len(gh.issues) == 1


def test_a_changed_preview_is_refused(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    draft = preview(client, world.finding_id)
    client.portal.call(sql, "update findings set title = 'Another title' where id = :f", {"f": world.finding_id})
    assert create(client, world.finding_id, draft["digest"]).status_code == 409 and gh.issues == []


@pytest.mark.parametrize("trouble,status,kind", [
    ("disabled", 409, "disabled"), ("gone", 409, "disabled"), ("scope", 403, "scope"), ("revoked", 502, "github-auth"), ("rate", 429, "github-rate"), ("private-missing", 404, "not-found"),
])
def test_github_trouble_is_said_and_nothing_is_opened(client, world, monkeypatch, trouble, status, kind):
    gh = use_github(monkeypatch)
    if trouble == "disabled":
        gh.has_issues = False
    if trouble == "gone":
        gh.fail[("POST", "/issues")] = (410, {"message": "Issues are disabled for this repo"}, {})
    if trouble == "scope":
        client.portal.call(sql, "update users set github_scopes = 'read:user' where id = :u", {"u": world.user_id})
    if trouble == "revoked":
        gh.fail[("GET", "/repos/octo/tiny")] = (401, {"message": "Bad credentials"}, {})
    if trouble == "rate":
        gh.fail[("POST", "/issues")] = (403, {"message": "API rate limit exceeded"}, {"x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999"})
    if trouble == "private-missing":
        gh.fail[("GET", "/repos/octo/tiny")] = (404, {"message": "Not Found"}, {})
    r = create(client, world.finding_id, preview(client, world.finding_id)["digest"])
    assert r.status_code == status and r.json()["detail"]["kind"] == kind, r.text
    assert gh.issues == []
    assert "issue" not in next(f for f in client.get(f"/repos/{world.repo_id}/findings").json()["findings"] if f["id"] == world.finding_id)


def test_someone_elses_finding_is_out_of_reach(client, world, monkeypatch, tmp_path):
    from ai_helpers import build_world

    use_github(monkeypatch)
    build_world(client, tmp_path, who="issue-other")
    assert client.post(f"/findings/{world.finding_id}/issue/preview", headers=FRONT).status_code == 404
