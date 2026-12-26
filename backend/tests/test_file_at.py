"""Compare with... a commit: a file as it was at a commit or branch, read from GitHub, masked and read-only."""

import pytest
from ai_helpers import build_world, use_github
from conftest import sign_in

SECRET = "ghp_" + "M1n2B3v4C5x6Z7l8K9j0H1g2F3d4S5a6P7o8"


@pytest.fixture
def world(client, tmp_path):
    return build_world(client, tmp_path, who="file-at")


def test_a_file_at_a_commit_is_masked(client, world, monkeypatch):
    fake = use_github(monkeypatch)
    sha = "abc1234def5678abc1234def5678abc1234def56"
    fake.versions[("app.py", sha)] = f'old = 1\nTOKEN = "{SECRET}"\n'
    r = client.get(f"/repos/{world.repo_id}/file-at", params={"path": "app.py", "ref": sha})
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["ref"] == sha and out["content"].startswith("old = 1") and SECRET not in out["content"]


def test_bad_refs_and_paths_are_refused(client, world, monkeypatch):
    use_github(monkeypatch)
    assert client.get(f"/repos/{world.repo_id}/file-at", params={"path": "app.py", "ref": "main; rm"}).status_code == 422
    assert client.get(f"/repos/{world.repo_id}/file-at", params={"path": "../etc/passwd", "ref": "main"}).status_code == 400
    client.cookies.clear()
    sign_in(client, "file-at-intruder")
    assert client.get(f"/repos/{world.repo_id}/file-at", params={"path": "app.py", "ref": "main"}).status_code == 404
