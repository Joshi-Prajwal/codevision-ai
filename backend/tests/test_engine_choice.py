"""The engines a scan runs are exactly the ones chosen: Code Review only never starts the security engine, a re-scan can
change the choice, and SECURITY_ENGINE_ENABLED=false keeps the security engine off on every path (adding, re-scanning,
POST /scans, a scan queued before the switch, the model chain). A blank provider role list means every role; a list
with no known role means none."""

import json

import pytest
from conftest import FRONT, sql
from test_incremental import repo  # noqa: F401 - fixture

from app import check_providers, pipeline, providers, security
from app.config import settings


@pytest.fixture
def no_security_engine(monkeypatch):
    """Anything that would start the security engine fails the test."""
    started = []

    def boom(*a, **k):
        started.append(True)
        raise AssertionError("the security engine was started")

    monkeypatch.setattr(security, "ensure_runtime", boom)
    monkeypatch.setattr(security, "run_engine", boom)
    monkeypatch.setattr(security, "prepare_source", boom)
    return started


def stages(client, jid: str) -> dict:
    return json.loads(client.portal.call(sql, "select stages::text from scan_jobs where id = :i", {"i": jid}))


def engines_of(client, jid: str) -> list:
    return client.portal.call(sql, "select engines from scan_jobs where id = :i", {"i": jid})


def test_a_review_only_scan_never_starts_the_security_engine(client, repo, no_security_engine):  # noqa: F811
    rid, jid = repo  # added with engines ["review"]; the security role IS configured (the legacy provider serves both)
    assert providers.chain().configured("security", True)
    pipeline.run_scan(jid)
    assert engines_of(client, jid) == ["review"] and "security" not in stages(client, jid) and no_security_engine == []
    again = client.post(f"/repos/{rid}/rescan", json={}, headers=FRONT).json()  # a re-scan keeps the choice
    pipeline.run_scan(again["id"])
    assert engines_of(client, again["id"]) == ["review"] and no_security_engine == []


def test_a_rescan_can_change_the_choice(client, repo):  # noqa: F811
    rid, jid = repo
    pipeline.run_scan(jid)
    both = client.post(f"/repos/{rid}/rescan", json={"engines": ["review", "security"]}, headers=FRONT).json()
    assert both["engines"] == ["review", "security"]
    client.post(f"/scans/{both['id']}/cancel", headers=FRONT)
    only = client.post(f"/repos/{rid}/rescan", json={"engines": ["review"]}, headers=FRONT).json()
    assert only["engines"] == ["review"]
    cancelled = next(e for e in client.get("/history", params={"repoId": rid}).json()["entries"] if e["id"] == both["id"])
    assert cancelled["status"] == "cancelled" and cancelled["durationSec"] is None  # it never started: its wait is not a run time


def test_the_switch_keeps_the_security_engine_off_on_every_path(client, repo, monkeypatch, no_security_engine):  # noqa: F811
    rid, jid = repo
    monkeypatch.setattr(settings, "security_engine_enabled", False)
    assert client.get("/scan-options").json()["securityEngine"] is False
    assert providers.chain().eligible("security", True) == [] and not providers.chain().configured("security", True)
    pipeline.run_scan(jid)
    rescan = client.post(f"/repos/{rid}/rescan", json={"engines": ["review", "security"]}, headers=FRONT).json()
    assert rescan["engines"] == ["review"]  # dropped when queued
    client.post(f"/scans/{rescan['id']}/cancel", headers=FRONT)
    r = client.post("/scans", json={"repoId": rid, "engines": ["security"]}, headers=FRONT)
    assert r.status_code == 409 and "turned off" in r.json()["detail"]

    # A scan queued with Security before the switch was turned off: the pipeline does not start it either.
    queued = client.post(f"/repos/{rid}/rescan", json={"engines": ["review"]}, headers=FRONT).json()
    client.portal.call(sql, "update scan_jobs set engines = '{review,security}' where id = :i", {"i": queued["id"]})
    pipeline.run_scan(queued["id"])
    st = stages(client, queued["id"])
    assert st["security"]["status"] == "skipped" and "turned off" in st["security"]["message"] and no_security_engine == []
    logs = client.portal.call(sql, "select string_agg(message, ' ') from scan_logs where scan_job_id = :i", {"i": queued["id"]})
    assert "turned off on this server" in logs


def test_scan_options_offer_security_when_it_is_on(client, repo):  # noqa: F811
    out = client.get("/scan-options").json()
    assert out["securityEngine"] is True and "many tokens" in out["securityNote"]


def env(**roles) -> dict:
    out = {"LLM_PROVIDERS": ",".join(roles)}
    for name, value in roles.items():
        p = f"LLM_{name.upper()}_"
        out |= {p + "API_KEY": "k", p + "API_BASE": "https://x.test/v1", p + "MODEL": "m"}
        if value is not None:
            out[p + "ROLES"] = value
    return out


def test_a_blank_role_list_means_every_role_and_a_typo_means_none(monkeypatch):
    monkeypatch.setattr(providers, "_env", lambda: env(blank=None, empty="", review="review", typo="reveiw"))
    got = {p.name: (set(p.roles), p.roles_default) for p in providers.load()}
    assert got == {"blank": ({"review", "security"}, True), "empty": ({"review", "security"}, True), "review": ({"review"}, False), "typo": (set(), False)}
    chain = providers.Chain()
    assert [p.name for p in chain.eligible("review", True)] == ["blank", "empty", "review"]  # the typo serves nothing


def test_check_providers_shows_served_roles_and_the_switch(monkeypatch):
    monkeypatch.setattr(providers, "_env", lambda: env(blank=None, typo="reveiw"))
    chain = providers.Chain()
    blank, typo = chain.providers
    assert "roles: review, security (ROLES blank: all)" in check_providers.line(chain, blank, "OK", None)
    assert "roles: none (no known role listed)" in check_providers.line(chain, typo, "OK", None)
    monkeypatch.setattr(settings, "security_engine_enabled", False)
    assert "security role unused: SECURITY_ENGINE_ENABLED=false" in check_providers.line(chain, blank, "OK", None)
