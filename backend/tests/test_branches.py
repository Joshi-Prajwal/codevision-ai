"""The branch switcher: the branches as GitHub has them (default first, fix branches marked), which have a scan here, and
switching the workspace to a scanned branch (its own clone, findings and commit) or being told to scan one first."""

import json

from ai_helpers import TOKEN, use_github
from conftest import FRONT, sql
from test_undo import world  # noqa: F401 (fixture)

from app import repos


class Where:
    """Just what clone_dir reads of a repository."""

    default_branch = "main"

    def __init__(self, id):
        self.id = id


def scan_branch(client, world, branch: str, commit: str) -> str:
    return str(client.portal.call(
        sql,
        "insert into scan_jobs (id, repository_id, user_id, branch, commit_sha, status, engines, stages, started_at, finished_at) "
        "values (gen_random_uuid(), :r, :u, :b, :c, 'done', '{review}', cast(:st as jsonb), now(), now() + interval '1 second') returning id",
        {"r": world.repo_id, "u": world.user_id, "b": branch, "c": commit, "st": json.dumps({"review": {"status": "done", "findings": 0}})},
    ))


def test_branches_list_default_first_fix_branches_marked_and_which_are_scanned(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    gh.refs.update({"zeta": "sha-z", "codevision/fix-sql-1a2": "sha-f", "feature/x": "sha-x"})
    r = client.get(f"/repos/{world.repo_id}/branches")
    assert r.status_code == 200, r.text
    out = r.json()
    assert [b["name"] for b in out["branches"]] == ["main", "feature/x", "zeta", "codevision/fix-sql-1a2"]
    main = out["branches"][0]
    assert main["default"] and main["viewing"] and main["scanned"]["commit"] == "abc1234" and main["protected"]
    assert out["branches"][-1]["fix"] and out["branches"][1]["scanned"] is None
    assert out["viewing"] == "main" and TOKEN not in r.text


def test_switching_to_a_scanned_branch_shows_its_scan_and_files(client, world, monkeypatch, tmp_path):
    gh = use_github(monkeypatch)
    gh.refs["feature/x"] = "sha-x"
    not_yet = client.post(f"/repos/{world.repo_id}/view-branch", json={"branch": "feature/x"}, headers=FRONT).json()
    assert not_yet["result"] == "not_scanned" and "Scan it" in not_yet["message"]
    job = scan_branch(client, world, "feature/x", "fff0000aaaa")
    gone = client.post(f"/repos/{world.repo_id}/view-branch", json={"branch": "feature/x"}, headers=FRONT).json()
    assert gone["result"] == "not_scanned" and "aren't kept" in gone["message"]  # no clone of it on disk
    dest = repos.clone_dir(Where(world.repo_id), "feature/x")
    dest.mkdir(parents=True)
    (dest / "app.py").write_text("print('feature x')\n")
    out = client.post(f"/repos/{world.repo_id}/view-branch", json={"branch": "feature/x"}, headers=FRONT).json()
    assert out == {"result": "viewing", "branch": "feature/x", "commit": "fff0000", "scanId": job}
    assert "feature x" in client.get(f"/repos/{world.repo_id}/file", params={"path": "app.py"}).json()["content"]
    listed = next(x for x in client.get("/repos").json()["repos"] if x["id"] == world.repo_id)
    assert listed["viewedBranch"] == "feature/x" and listed["commit"] == "fff0000"
    assert client.get(f"/repos/{world.repo_id}/freshness").json()["branch"] == "feature/x"
    assert client.get(f"/repos/{world.repo_id}/findings").json()["findings"] == []  # that scan found nothing
    # And back to main: its scan, its clone, its finding.
    main = repos.clone_dir(Where(world.repo_id), "main")
    main.mkdir(parents=True)
    (main / "app.py").write_text((world.root / "app.py").read_text())
    back = client.post(f"/repos/{world.repo_id}/view-branch", json={"branch": "main"}, headers=FRONT).json()
    assert back["result"] == "viewing" and back["commit"] == "abc1234"
    assert [f["id"] for f in client.get(f"/repos/{world.repo_id}/findings").json()["findings"]] == [world.finding_id]


def test_branch_names_and_github_trouble(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    assert client.post(f"/repos/{world.repo_id}/view-branch", json={"branch": "-x..y"}, headers=FRONT).status_code == 422
    gh.fail[("GET", "/branches")] = (403, {"message": "API rate limit exceeded"}, {"x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999"})
    r = client.get(f"/repos/{world.repo_id}/branches")
    assert r.status_code == 429 and r.json()["detail"]["kind"] == "github-rate"


def test_each_branch_keeps_its_own_clone():
    r = Where("r1")
    assert repos.clone_dir(r, "main").name == "r1"
    assert repos.clone_dir(r, "feature/x").name.startswith("r1@") and repos.clone_dir(r, "feature/x") != repos.clone_dir(r, "feature/y")


def test_reports_and_exports_follow_the_viewed_branch(client, world, monkeypatch):
    use_github(monkeypatch)
    scan_branch(client, world, "feature/x", "fff0000aaaa")
    dest = repos.clone_dir(Where(world.repo_id), "feature/x")
    dest.mkdir(parents=True)
    assert client.post(f"/repos/{world.repo_id}/view-branch", json={"branch": "feature/x"}, headers=FRONT).json()["result"] == "viewing"
    sarif = client.get(f"/repos/{world.repo_id}/export", params={"format": "sarif"}).json()
    assert sarif["properties"]["codevision"]["commit"] == "fff0000aaaa"
