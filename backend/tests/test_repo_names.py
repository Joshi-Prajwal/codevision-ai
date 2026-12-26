"""GitHub repository names are case-insensitive, and so is CodeVision: adding, previewing, pasting, removing and
merging all treat Octo/Tiny and octo/tiny as the same repository."""

import json
import uuid

import pytest
import sqlalchemy.exc
from conftest import FRONT, PUBLIC, github_mock, sign_in, sql

from app import github, merge_accounts
from app.db import SessionLocal

ADD = {"branch": "main", "consent": True, "source": "pasted", "engines": ["review"]}


def use_github(monkeypatch, meta=PUBLIC):
    transport, calls = github_mock({"/repos/octo/tiny": (200, meta, {}), "/repos/OCTO/TINY": (200, meta, {}), "/repos/Octo/Tiny": (200, meta, {})})
    monkeypatch.setattr(github, "transport", transport)
    return calls


def test_adding_the_same_repository_under_other_capitals_reuses_it_with_githubs_spelling(client, monkeypatch):
    use_github(monkeypatch, {**PUBLIC, "owner": {"login": "Octo"}, "name": "Tiny"})
    uid = sign_in(client, "names-add")
    old = client.portal.call(sql, "insert into repositories (id, user_id, source, provider, owner, name, url, default_branch, is_private) values (gen_random_uuid(), :u, 'pasted', 'github', 'octo', 'tiny', 'https://github.com/octo/tiny', 'main', false) returning id", {"u": uid})
    client.portal.call(sql, "update scan_jobs set status = 'done' where repository_id = :r", {"r": old})
    added = client.post("/repos", json={**ADD, "owner": "OCTO", "name": "TINY"}, headers=FRONT).json()
    assert added["repo"]["id"] == str(old) and added["repo"]["fullName"] == "Octo/Tiny" and added["repo"]["url"] == "https://github.com/Octo/Tiny"
    assert len(client.get("/repos").json()["repos"]) == 1


def test_the_database_refuses_a_second_row_that_differs_only_in_case(client):
    uid = sign_in(client, "names-db")
    row = "insert into repositories (id, user_id, source, provider, owner, name, url, default_branch, is_private) values (gen_random_uuid(), :u, 'pasted', 'github', 'o', 'r', :url, 'main', false)"
    client.portal.call(sql, row, {"u": uid, "url": "https://github.com/Octo/Tiny"})
    with pytest.raises(sqlalchemy.exc.IntegrityError):
        client.portal.call(sql, row, {"u": uid, "url": "https://github.com/octo/tiny"})


def test_a_preview_is_cached_once_whatever_the_capitals(client, monkeypatch):
    transport, calls = github_mock({
        **{f"/repos/{o}/{n}": (200, PUBLIC, {}) for o, n in (("octo", "tiny"), ("OCTO", "TINY"), ("Octo", "Tiny"))},
        "/repos/octo/tiny/branches": (200, [{"name": "main"}], {}),
        "/repos/octo/tiny/commits/main": (200, {"sha": "abc1234def", "commit": {"committer": {"date": "2026-09-01T10:00:00Z"}}}, {}),
    })
    monkeypatch.setattr(github, "transport", transport)
    sign_in(client, "names-preview")
    for url in ("https://github.com/octo/tiny", "github.com/OCTO/TINY", "https://github.com/Octo/Tiny.git"):
        assert client.post("/repos/preview", json={"url": url}, headers=FRONT).status_code == 200
    assert len([c for c in calls if c.lower() == "/repos/octo/tiny"]) == 1


def test_remove_accepts_the_confirmation_in_any_case_but_never_another_name(client, monkeypatch):
    use_github(monkeypatch)
    sign_in(client, "names-remove")
    rid = client.post("/repos", json={**ADD, "owner": "octo", "name": "tiny"}, headers=FRONT).json()["repo"]["id"]
    assert client.delete(f"/repos/{rid}", headers={**FRONT, "X-Confirm-Delete": "octo/other"}).status_code == 400
    assert client.delete(f"/repos/{rid}", headers={**FRONT, "X-Confirm-Delete": "OCTO/Tiny"}).status_code == 204
    assert client.get("/repos").json()["repos"] == []


def test_merging_accounts_sees_a_repository_both_own_under_other_capitals(client):
    keep, merge = (client.portal.call(sql, "insert into users (id, name, provider, provider_user_id) values (gen_random_uuid(), :n, 'google', :p) returning id", {"n": n, "p": f"test-repos-{n}-{uuid.uuid4().hex[:6]}"}) for n in ("keep", "merge"))
    row = "insert into repositories (id, user_id, source, provider, owner, name, url, default_branch, is_private) values (gen_random_uuid(), :u, 'pasted', 'github', 'o', 'r', :url, 'main', false)"
    client.portal.call(sql, row, {"u": keep, "url": "https://github.com/Octo/Tiny"})
    client.portal.call(sql, row, {"u": merge, "url": "https://github.com/octo/tiny"})

    async def plan():
        async with SessionLocal() as db:
            return await merge_accounts.plan(db, keep, merge)

    assert client.portal.call(plan).conflicts == ["https://github.com/octo/tiny"]
