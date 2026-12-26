"""SARIF upload to GitHub code scanning: a preview of what becomes visible, the permission asked for only when needed,
the upload (gzipped, masked) and GitHub's processing status, and honest messages when GitHub won't take it."""

import base64
import gzip
import json

import pytest
from ai_helpers import TOKEN, use_github
from conftest import FRONT, sql
from test_undo import world  # noqa: F401 (fixture)

SECRET = "AKIAABCDEFGHIJKLMNOP"


def upload(client, world, confirm=True):
    return client.post(f"/repos/{world.repo_id}/code-scanning/uploads", json={"confirm": confirm}, headers=FRONT)


def test_preview_says_what_becomes_visible_then_upload_and_read_the_status(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    gh.sarif_status = "pending"
    client.portal.call(sql, "update findings set title = :t where id = :f", {"t": f"Key {SECRET} in code", "f": world.finding_id})
    pre = client.get(f"/repos/{world.repo_id}/code-scanning").json()
    assert pre["results"] == 1 and pre["commit"] == "abc1234" and pre["ref"] == "refs/heads/main" and pre["permitted"] and pre["last"] is None
    assert "Security, then Code scanning" in pre["visibleTo"] and gh.sarifs == []
    assert upload(client, world, confirm=False).status_code == 422 and gh.sarifs == []
    r = upload(client, world)
    assert r.status_code == 200, r.text
    first = r.json()
    assert first["status"] == "pending" and first["results"] == 1
    (sent,) = gh.sarifs
    assert sent["commit_sha"] == "abc1234def5678" and sent["ref"] == "refs/heads/main" and sent["tool_name"] == "CodeVision"
    doc = json.loads(gzip.decompress(base64.b64decode(sent["sarif"])))
    assert doc["version"] == "2.1.0" and SECRET not in json.dumps(doc) and TOKEN not in json.dumps(doc)
    assert client.get(f"/repos/{world.repo_id}/code-scanning/uploads/{first['id']}").json()["status"] == "pending"
    gh.sarif_status = "complete"
    assert client.get(f"/repos/{world.repo_id}/code-scanning/uploads/{first['id']}").json()["status"] == "complete"
    assert client.get(f"/repos/{world.repo_id}/code-scanning").json()["last"]["status"] == "complete"


def test_a_failed_processing_shows_githubs_errors(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    gh.sarif_status = "failed"
    up = upload(client, world).json()
    out = client.get(f"/repos/{world.repo_id}/code-scanning/uploads/{up['id']}").json()
    assert out["status"] == "failed" and "outside the repository" in out["errors"][0]


def test_a_private_repository_needs_the_security_events_permission(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    client.portal.call(sql, "update repositories set is_private = true where id = :r", {"r": world.repo_id})
    pre = client.get(f"/repos/{world.repo_id}/code-scanning").json()
    assert pre["permitted"] is False and pre["feature"] == "code_scanning"
    r = upload(client, world)
    assert r.status_code == 403 and r.json()["detail"]["kind"] == "scope" and r.json()["detail"]["feature"] == "code_scanning"
    assert gh.sarifs == []
    client.portal.call(sql, "update users set github_scopes = 'read:user,user:email,repo,security_events' where id = :u", {"u": world.user_id})
    assert upload(client, world).status_code == 200 and len(gh.sarifs) == 1


@pytest.mark.parametrize("reply,status,kind", [
    ((403, {"message": "Advanced Security must be enabled for this repository to use code scanning."}, {}), 403, "disabled"),
    ((404, {"message": "Not Found"}, {}), 404, "not-found"),
    ((401, {"message": "Bad credentials"}, {}), 502, "github-auth"),
    ((403, {"message": "API rate limit exceeded"}, {"x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999"}), 429, "github-rate"),
])
def test_github_refusals_are_said_and_nothing_is_recorded(client, world, monkeypatch, reply, status, kind):
    gh = use_github(monkeypatch)
    gh.fail[("POST", "/code-scanning/sarifs")] = reply
    r = upload(client, world)
    assert r.status_code == status and r.json()["detail"]["kind"] == kind, r.text
    assert client.get(f"/repos/{world.repo_id}/code-scanning").json()["last"] is None


def test_nothing_to_upload_before_a_scan(client, monkeypatch, tmp_path):
    from ai_helpers import build_world

    use_github(monkeypatch)
    w = build_world(client, tmp_path, who="cs-empty")
    client.portal.call(sql, "delete from scan_jobs where repository_id = :r", {"r": w.repo_id})
    assert upload(client, w).status_code == 409
