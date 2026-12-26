"""Consent to scan, Terms acceptance with its version, "Export my data" (own rows only, no token, secrets masked) and
"Delete my account and data" (confirmed, everything goes but one minimal audit row; other users untouched)."""

import json

from conftest import FRONT, PUBLIC, github_mock, purge_audit, sign_in, sql

from app import account, github, security
from app.config import settings

ADD = {"owner": "octo", "name": "tiny", "branch": "main", "source": "pasted", "engines": ["review"]}
SECRET = "AKIAABCDEFGHIJKLMNOP"


def use_github(monkeypatch):
    transport, _ = github_mock({"/repos/octo/tiny": (200, PUBLIC, {})})
    monkeypatch.setattr(github, "transport", transport)


def test_adding_a_repository_needs_the_permission_box_and_records_it(client, monkeypatch):
    use_github(monkeypatch)
    uid = sign_in(client, "consenter")
    r = client.post("/repos", json=ADD, headers=FRONT)
    assert r.status_code == 422 and "own this code or have permission" in r.json()["detail"]
    assert client.get("/repos").json()["repos"] == []  # refused before anything was stored
    assert client.post("/repos", json={**ADD, "consent": True}, headers=FRONT).status_code == 201
    assert client.portal.call(sql, "select kind || ':' || subject from consents where user_id = :u", {"u": uid}) == "scan_permission:octo/tiny"
    assert client.portal.call(sql, "select count(*) from audit_log where user_id = :u and action = 'repo.consent'", {"u": uid}) == 1


def test_terms_acceptance_is_recorded_with_its_version(client):
    uid = sign_in(client, "reader")
    assert client.get("/auth/me").json()["terms"] == {"current": account.TERMS_VERSION, "accepted": None}
    assert client.post("/auth/me/terms", json={"version": "1999-01-01"}, headers=FRONT).status_code == 409  # an old version
    assert client.post("/auth/me/terms", json={"version": account.TERMS_VERSION}).status_code == 403  # CSRF guard
    for _ in range(2):
        assert client.post("/auth/me/terms", json={"version": account.TERMS_VERSION}, headers=FRONT).json()["accepted"] == account.TERMS_VERSION
    assert client.get("/auth/me").json()["terms"]["accepted"] == account.TERMS_VERSION
    assert client.portal.call(sql, "select count(*) from consents where user_id = :u and kind = 'terms'", {"u": uid}) == 1  # once per version


def _seed_finding(client, uid: str) -> str:
    """A repository of `uid` with a finished scan whose finding quotes a secret; returns the repository id."""
    rid = client.portal.call(sql, "insert into repositories (id, user_id, source, provider, owner, name, url, default_branch, is_private) values (gen_random_uuid(), :u, 'pasted', 'github', 'octo', :n, :url, 'main', false) returning id", {"u": uid, "n": f"repo-{uid[:6]}", "url": f"https://github.com/octo/repo-{uid[:6]}"})
    jid = client.portal.call(sql, "insert into scan_jobs (id, repository_id, user_id, branch, status, engines) values (gen_random_uuid(), :r, :u, 'main', 'done', '{review}') returning id", {"r": rid, "u": uid})
    client.portal.call(sql, "insert into findings (id, scan_job_id, engine, category, severity, evidence_tier, title, message, file_path, start_line, end_line, start_col, end_col, status) values (gen_random_uuid(), :j, 'review', 'secrets', 'high', 'deterministic', 'Key in code', :m, 'a.py', 1, 1, 1, 2, 'open')", {"j": jid, "m": f"key = {SECRET}"})
    return str(rid)


def test_export_has_only_my_data_no_token_and_masked_secrets(client):
    other = sign_in(client, "export-other", gh_token="gho_other_token_value_123")
    other_repo = _seed_finding(client, other)
    me = sign_in(client, "export-me", provider="github", gh_token="gho_my_token_value_123456")
    mine = _seed_finding(client, me)
    r = client.get("/account/export")
    assert r.status_code == 200 and "attachment" in r.headers["content-disposition"]
    text = r.text
    data = json.loads(text)
    assert [x["id"] for x in data["repositories"]] == [mine] and data["account"]["id"] == me
    assert other_repo not in text and other not in text and "export-other" not in text  # never another user's data
    assert "gho_my_token" not in text and "gho_other" not in text and "github_token_encrypted" not in text
    assert SECRET not in text and data["findings"][0]["message"].startswith("key = AKIA")  # masked, same length
    assert data["account"]["githubConnected"] is True
    assert client.portal.call(sql, "select count(*) from audit_log where user_id = :u and action = 'account.export'", {"u": me}) == 1


def test_delete_my_account_removes_everything_but_a_minimal_audit_row(client):
    other = sign_in(client, "delete-other")
    other_repo = _seed_finding(client, other)
    me = sign_in(client, "delete-me", gh_token="gho_delete_token_value_1")
    mine = _seed_finding(client, me)
    jid = str(client.portal.call(sql, "select id from scan_jobs where repository_id = :r", {"r": mine}))
    folders = [settings.clones_dir / mine, settings.clones_dir.parent / "engine-out" / jid, security.scratch_dir(jid)]
    for f in folders:
        f.mkdir(parents=True)
        (f / "file.py").write_text("x = 1\n")
    client.portal.call(sql, "insert into audit_log (user_id, action, detail) values (:u, 'repo.delete', '{\"repo\": \"octo/old\"}')", {"u": me})

    r = client.delete("/account", headers={**FRONT, "X-Confirm-Delete": "yes"})
    assert r.status_code == 400 and client.get("/auth/me").status_code == 200  # nothing happens without the dialog's confirmation
    assert client.delete("/account", headers={"X-Confirm-Delete": f"delete-account:{me}"}).status_code == 403  # CSRF guard

    r = client.delete("/account", headers={**FRONT, "X-Confirm-Delete": f"delete-account:{me}"})
    assert r.status_code == 204 and "cv_session=" in r.headers.get("set-cookie", "")
    assert client.get("/auth/me").status_code == 401
    for table, col in (("users", "id"), ("repositories", "user_id"), ("scan_jobs", "user_id"), ("consents", "user_id"), ("user_identities", "user_id"), ("sessions", "user_id")):
        assert client.portal.call(sql, f"select count(*) from {table} where {col} = :u", {"u": me}) == 0, table
    assert client.portal.call(sql, "select count(*) from findings f join scan_jobs j on j.id = f.scan_job_id where j.repository_id = :r", {"r": mine}) == 0
    assert not any(f.exists() for f in folders)
    rows = client.portal.call(sql, "select json_agg(json_build_object('a', action, 'd', detail)) from audit_log where user_id = :u", {"u": me})
    assert [x["a"] for x in rows] == ["account.delete"] and rows[0]["d"] == {"repositories": 1, "scans": 1}
    # Someone else's data is untouched.
    assert client.portal.call(sql, "select count(*) from repositories where id = :r", {"r": other_repo}) == 1
    client.portal.call(purge_audit, me)
