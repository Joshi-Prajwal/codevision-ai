"""GET /repos/{id}/ai-status: whether the assistant can answer about a repository now, and when a resting one is back.
Read-only and offline: no model is called, and nothing about a provider, model or key is in any answer."""

import pytest
from ai_helpers import build_world
from conftest import sign_in, sql
from test_key_pools import pool_env, use_env

from app import providers

KEY = "sk-test-not-a-real-key-0001"


@pytest.fixture(autouse=True)
def clean_state():
    providers.reset()
    yield
    providers.reset()


def status(client, world):
    r = client.get(f"/repos/{world.repo_id}/ai-status")
    assert r.status_code == 200
    return r.json()


def test_nothing_set_up_says_so_in_plain_words(client, tmp_path):
    out = status(client, build_world(client, tmp_path, who="ai-none"))
    assert out["state"] == "unavailable" and out["until"] is None and out["mode"] == "cloud"
    assert "not configured" in out["message"]


def test_a_key_that_can_answer_is_available(client, tmp_path, monkeypatch):
    use_env(monkeypatch, pool_env("http://127.0.0.1:9", keys=[KEY]))
    out = status(client, build_world(client, tmp_path, who="ai-ok"))
    assert out == {"mode": "cloud", "state": "available", "until": None, "message": ""}


def test_every_key_resting_says_the_minute_the_first_is_back(client, tmp_path, monkeypatch):
    use_env(monkeypatch, pool_env("http://127.0.0.1:9", keys=[KEY]))
    chain = providers.chain(native=True)
    for p in chain.providers:
        chain.cool(p, "rate", 600)
    out = status(client, build_world(client, tmp_path, who="ai-rest"))
    assert out["state"] == "resting" and out["mode"] == "cloud"
    assert len(out["until"]) == 17 and out["until"].endswith("Z") and out["until"][10] == "T"  # 2026-10-08T14:05Z, UTC to the minute


def test_a_local_only_repository_with_no_local_model_is_unavailable_not_resting(client, tmp_path, monkeypatch):
    use_env(monkeypatch, pool_env("http://127.0.0.1:9", keys=[KEY]))
    world = build_world(client, tmp_path, who="ai-local")

    client.portal.call(sql, "update repositories set privacy_mode = 'local' where id = :r", {"r": world.repo_id})
    out = status(client, world)
    assert out["mode"] == "local" and out["state"] == "unavailable" and out["until"] is None
    assert out["message"].startswith("Local mode:")


def test_the_answer_never_carries_a_key_or_a_provider_name(client, tmp_path, monkeypatch):
    use_env(monkeypatch, pool_env("http://127.0.0.1:9", keys=[KEY], name="secretprovider"))
    chain = providers.chain(native=True)
    for p in chain.providers:
        chain.cool(p, "rate", 600)
    text = client.get(f"/repos/{build_world(client, tmp_path, who='ai-leak').repo_id}/ai-status").text
    assert KEY not in text and "secretprovider" not in text.lower() and "127.0.0.1" not in text


def test_another_users_repository_is_not_found(client, tmp_path):
    world = build_world(client, tmp_path, who="ai-owner")

    sign_in(client, "ai-other")
    assert client.get(f"/repos/{world.repo_id}/ai-status").status_code == 404
    assert client.get("/repos/00000000-0000-0000-0000-000000000000/ai-status").status_code == 404
