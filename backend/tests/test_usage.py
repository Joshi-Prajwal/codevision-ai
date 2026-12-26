"""The Usage page (GET /usage) and GET /healthz/details: the signed-in account's own numbers from stored data, model tokens
by kind only (cloud or local, never a provider, model or host), honest empty values, and a health check with no secrets."""

import asyncio
import json
import uuid

from ai_helpers import KEY, build_world, explain_reply, post, use_model
from conftest import sign_in, sql

from app import providers, usage
from app.config import settings
from app.providers import Chain, Provider


def test_an_empty_account_has_zeros_and_no_made_up_rates(client):
    sign_in(client, "usage-empty")
    data = client.get("/usage").json()
    assert data["scans"]["total"] == 0 and data["scans"]["perDay"] == []
    assert data["scans"]["failureRate"] is None and data["scans"]["cancelRate"] is None and data["scans"]["averageSeconds"] is None
    assert data["queue"] == {"queued": 0, "running": 0} and data["findings"]["repositories"] == 0
    assert data["tokens"] == {"perDay": [], "cloud": 0, "local": 0, "countedSince": None}
    client.cookies.clear()
    assert client.get("/usage").status_code == 401


def test_usage_counts_this_accounts_scans_findings_fixes_and_tokens_by_kind(client, tmp_path, monkeypatch):
    w = build_world(client, tmp_path, who="usage-owner")
    # Two more finished scans of the same repository (failed, cancelled) and one queued.
    for status in ("failed", "cancelled", "queued"):
        client.portal.call(
            sql,
            "insert into scan_jobs (id, repository_id, user_id, branch, status, engines, started_at, finished_at) "
            "values (gen_random_uuid(), :r, :u, 'main', :s, '{review}', now() - interval '2 minutes', case when :finished then now() end)",
            {"r": w.repo_id, "u": w.user_id, "s": status, "finished": status != "queued"},
        )
    model = use_model(monkeypatch, explain_reply())
    assert post(client, f"/findings/{w.finding_id}/explain").json()["state"] == "ready" and model.calls == 1
    client.portal.call(sql, "insert into fix_suggestions (id, finding_id, file_path, diff, status) values (gen_random_uuid(), :f, 'app.py', '', 'rejected')", {"f": w.finding_id})

    data = client.get("/usage").json()
    s = data["scans"]
    assert (s["total"], s["finished"], s["done"], s["failed"], s["cancelled"]) == (4, 3, 1, 1, 1)
    assert s["failureRate"] == round(1 / 3, 4) and s["cancelRate"] == round(1 / 3, 4) and 55 <= s["averageSeconds"] <= 65
    assert data["queue"] == {"queued": 1, "running": 0}
    # The repository's latest completed scan (the failed and cancelled ones have no results): what its screens show now.
    assert data["findings"]["repositories"] == 1 and data["findings"]["byTier"]["ai_suggestion"] == 1
    assert data["fixes"]["byStatus"] == {"rejected": 1}
    assert data["tokens"]["cloud"] > 0 and data["tokens"]["local"] == 0 and data["tokens"]["countedSince"]
    text = json.dumps(data)
    assert KEY not in text and "llm.example" not in text and "alpha" not in text and "model-alpha-1" not in text  # only the kind

    # Someone else's numbers are their own.
    sign_in(client, "usage-other")
    other = client.get("/usage").json()
    assert other["scans"]["total"] == 0 and other["tokens"]["cloud"] == 0 and other["fixes"]["byStatus"] == {}


def test_findings_are_counted_from_each_repositorys_latest_finished_scan(client, tmp_path):
    w = build_world(client, tmp_path, who="usage-findings")
    data = client.get("/usage").json()
    assert data["findings"]["byTier"] == {"deterministic": 0, "ai_suggestion": 1, "validated": 0}
    assert data["findings"]["bySeverity"]["high"] == 1


def test_tokens_are_recorded_by_kind_for_the_account_they_were_spent_for(client):
    uid = uuid.UUID(sign_in(client, "usage-kinds"))
    local = Provider("local", "http://localhost:11434/v1", "", "m", private_ok=True, local=True)
    cloud = Provider("cloudy", "https://cloud.example/v1", "k-0000", "m")

    async def spend():
        providers.owner.set(uid)
        Chain([local, cloud]).spend(local, 100, 20)
        Chain([local, cloud]).spend(cloud, 7, 3)
        Chain([local, cloud]).spend(cloud, 5, 0, who=None)
        await usage.flush()

    client.portal.call(spend)
    tokens = client.get("/usage").json()["tokens"]
    assert (tokens["local"], tokens["cloud"]) == (120, 15) and len(tokens["perDay"]) == 1
    assert providers.take_pending() == {}  # flushed


def test_a_flush_for_a_deleted_account_is_dropped_quietly(client):
    gone = uuid.uuid4()
    providers.Chain([]).spend(Provider("cloudy", "https://cloud.example/v1", "k", "m"), 10, 0, who=gone)
    client.portal.call(usage.flush)  # no error, no row
    assert client.portal.call(sql, "select count(*) from model_usage where user_id = :u", {"u": gone}) == 0


def test_health_details_need_a_session_and_carry_no_secrets(client, monkeypatch):
    assert client.get("/healthz/details").status_code == 401
    sign_in(client, "usage-health")
    monkeypatch.setattr(providers, "_env", lambda: {"LLM_LOCAL_MODEL": "qwen-local", "LLM_LOCAL_API_BASE": "http://localhost:1/v1", "LLM_LOCAL_API_KEY": "local-key-000"})
    data = client.get("/healthz/details").json()
    assert data["database"] == "ok" and data["redis"] == "ok" and data["localModel"] == "not detected"
    assert data["docker"] in ("ok", "unreachable", "not installed")
    assert set(data["worker"]) == {"registered", "lastHeartbeatSeconds", "apiRunsScans"}
    text = json.dumps(data)
    assert "http" not in text and "localhost" not in text and "qwen" not in text and "local-key" not in text


def test_health_details_say_where_scans_run(client, monkeypatch):
    """The interface words its sandbox claims by this: only "available" may claim one."""
    sign_in(client, "usage-sandbox")
    for engine, docker, expected in (("auto", "ok", "available"), ("auto", "not installed", "not available"), ("builtin", "ok", "not used"), ("builtin", "not installed", "not used")):
        monkeypatch.setattr(settings, "analysis_engine", engine)
        monkeypatch.setattr(usage, "_docker", lambda state=docker: state)
        assert client.get("/healthz/details").json()["engine"]["sandbox"] == expected, (engine, docker)


def test_a_merge_adds_the_token_counts_together(client):
    from app import merge_accounts
    from app.db import SessionLocal

    keep = uuid.UUID(sign_in(client, "usage-keep"))
    merge = uuid.UUID(sign_in(client, "usage-merge"))
    for who, n in ((keep, 10), (merge, 5)):
        client.portal.call(sql, "insert into model_usage (user_id, day, kind, tokens) values (:u, current_date, 'cloud', :n)", {"u": who, "n": n})
    client.portal.call(sql, "insert into model_usage (user_id, day, kind, tokens) values (:u, current_date - 1, 'local', 4)", {"u": merge})

    async def run():
        async with SessionLocal() as db:
            await merge_accounts.apply(db, keep, merge)

    client.portal.call(run)
    assert client.portal.call(sql, "select sum(tokens) from model_usage where user_id = :u", {"u": keep}) == 19
    assert client.portal.call(sql, "select count(*) from model_usage where user_id = :u", {"u": merge}) == 0


def test_the_flush_never_raises(monkeypatch):
    providers.Chain([]).spend(Provider("cloudy", "https://cloud.example/v1", "k", "m"), 10, 0, who=uuid.uuid4())

    class Broken:
        def begin(self):
            raise OSError("database down")

    monkeypatch.setattr(usage, "_engine", Broken())
    asyncio.run(usage.flush())  # logged, not raised
