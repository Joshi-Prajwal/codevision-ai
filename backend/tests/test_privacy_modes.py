"""Privacy modes (Cloud, Hybrid, Local), enforced in the provider chain for every model path. Local mode never sends a
request to a cloud endpoint (any request to a cloud host fails the test), Hybrid runs each step on its one side (tests/test_routing.py
has the whole table), public-only providers stay away from private repositories, and a mode that leaves no provider says so
while the deterministic rules still run."""

import asyncio
import json
import queue
import threading

import httpx
import pytest
from alembic import command
from alembic.config import Config
from conftest import BACKEND, FRONT, sql
from test_incremental import repo  # noqa: F401 - fixture

from app import gateway, llm, local_model, pipeline, providers, review, rules
from app.providers import Access, Chain, Provider, for_step

CLOUD_HOSTS = {"cloud-a.example", "cloud-b.example", "public-only.example"}
LOCAL = Provider("local", "http://localhost:11434/v1", "", "local-model", private_ok=True, local=True)
CLOUD = Provider("clouda", "https://cloud-a.example/v1", "key-cloud-a-0000", "model-a")
CLOUD_OK = Provider("cloudb", "https://cloud-b.example/v1", "key-cloud-b-0000", "model-b", private_ok=True)
PUBLIC_ONLY = Provider("pub", "https://public-only.example/v1", "key-public-only-0", "model-p", public_only=True, private_ok=True)
ALL = [PUBLIC_ONLY, CLOUD, CLOUD_OK, LOCAL]

PRIVATE_LOCAL = Access(public=False, mode="local")
ANSWER = {"choices": [{"message": {"content": "an answer"}}], "usage": {"prompt_tokens": 5, "completion_tokens": 2}}


def names(ps):
    return [p.name for p in ps]


class Endpoints:
    """Fake model endpoints. A request to a cloud host while `no_cloud` is set fails the test on the spot."""

    def __init__(self, local_status=200, no_cloud=False):
        self.hosts: list[str] = []
        self.local_status, self.no_cloud = local_status, no_cloud

    def __call__(self, request: httpx.Request) -> httpx.Response:
        host = request.url.host
        self.hosts.append(host)
        if self.no_cloud and host in CLOUD_HOSTS:
            pytest.fail(f"a request left for a cloud endpoint ({host}) in Local mode")
        status = self.local_status if host == "localhost" else 200
        return httpx.Response(status, json=ANSWER if status == 200 else {"error": "down"})


@pytest.fixture
def chain_of(monkeypatch):
    def use(provs):
        monkeypatch.setattr(providers, "load", lambda: list(provs))
        return Chain(list(provs))

    return use


def test_local_mode_uses_only_the_local_provider_for_every_role():
    chain = Chain(ALL)
    assert names(chain.eligible("review", PRIVATE_LOCAL)) == ["local"]
    assert names(chain.eligible("security", PRIVATE_LOCAL)) == ["local"]
    assert chain.pick("review", 100_000, public=PRIVATE_LOCAL).name == "local"
    assert names(chain.eligible("review", Access(public=True, mode="local"))) == ["local"]  # a public repository in Local mode too
    assert Chain([CLOUD, CLOUD_OK]).pick("review", public=PRIVATE_LOCAL) is None  # no local model: nothing at all


def test_local_mode_never_calls_a_cloud_endpoint_even_when_the_local_one_fails(chain_of, monkeypatch):
    chain_of(ALL)
    ok = Endpoints(no_cloud=True)
    monkeypatch.setattr(llm, "transport", httpx.MockTransport(ok))
    assert asyncio.run(llm.complete([{"role": "user", "content": "hi"}], public=PRIVATE_LOCAL)) == "an answer"
    assert ok.hosts == ["localhost"]
    providers.reset()
    down = Endpoints(local_status=500, no_cloud=True)
    monkeypatch.setattr(llm, "transport", httpx.MockTransport(down))
    with pytest.raises(llm.Unavailable):  # the local model is down: no answer, and still nothing sent to the cloud
        asyncio.run(llm.complete([{"role": "user", "content": "hi"}], public=PRIVATE_LOCAL))
    assert set(down.hosts) == {"localhost"}


def test_the_security_gateway_in_local_mode_never_reaches_a_cloud_endpoint():
    ep = Endpoints(local_status=503, no_cloud=True)
    with gateway.Gateway(queue.Queue(), threading.Event(), chain=Chain(ALL), interval=0, transport=httpx.MockTransport(ep), public=PRIVATE_LOCAL) as gw:
        r = httpx.post(gw.base + "/chat/completions", headers={"Authorization": f"Bearer {gw.token}"}, timeout=30,
                       json={"model": "x", "messages": [{"role": "user", "content": "scan"}]})
    assert r.status_code >= 400 and ep.hosts and set(ep.hosts) == {"localhost"}


def test_hybrid_runs_each_step_on_its_side_and_a_cloud_step_only_when_allowed():
    chain = Chain(ALL)
    # Reading stays local, whatever the repository allows.
    assert names(chain.eligible("review", Access(public=False, mode="hybrid"))) == ["local"]
    assert names(chain.eligible("review", Access(public=False, mode="hybrid", fallback=True))) == ["local"]
    assert names(chain.eligible("review", Access(public=True, mode="hybrid", fallback=True))) == ["local"]
    # A cloud step of a private repository, not allowed: nothing.
    assert names(chain.eligible("review", for_step(Access(public=False, mode="hybrid"), "fix"))) == []
    # Private and allowed: only private_ok cloud providers, never a public-only one, and not the local one.
    assert names(chain.eligible("review", for_step(Access(public=False, mode="hybrid", fallback=True), "fix"))) == ["cloudb"]
    # Public: any cloud provider.
    assert names(chain.eligible("review", for_step(Access(public=True, mode="hybrid"), "fix"))) == ["pub", "clouda", "cloudb"]
    # A request over the Hybrid cap never goes to the cloud.
    allowed = for_step(Access(public=False, mode="hybrid", fallback=True), "fix")
    assert chain.pick("review", 2_000, public=allowed).name == "cloudb"
    assert chain.pick("review", providers.HYBRID_CLOUD_MAX_TOKENS + 1, public=allowed) is None


def test_hybrid_never_moves_to_the_cloud_when_the_local_model_is_down(chain_of, monkeypatch):
    chain_of(ALL)
    ep = Endpoints(local_status=500, no_cloud=True)
    monkeypatch.setattr(llm, "transport", httpx.MockTransport(ep))
    with pytest.raises(llm.Unavailable):
        asyncio.run(llm.complete([{"role": "user", "content": "hi"}], public=Access(public=False, mode="hybrid", fallback=True)))
    assert ep.hosts == ["localhost"]


def test_public_only_providers_are_still_kept_from_private_repositories_in_every_mode():
    chain = Chain(ALL)
    for mode in ("cloud", "hybrid", "local"):
        assert "pub" not in names(chain.eligible("review", Access(public=False, mode=mode, fallback=True)))
    assert "pub" not in names(chain.eligible("review", False))  # a caller that says nothing: the safe default
    assert "pub" in names(chain.eligible("review", Access(public=True)))


def test_the_local_provider_is_loaded_from_the_environment_with_no_key(monkeypatch):
    monkeypatch.setattr(providers, "_env", lambda: {"LLM_PROVIDERS": "groq", "LLM_GROQ_API_KEY": "k-groq-0000", "LLM_GROQ_MODEL": "m", "LLM_GROQ_API_BASE": "https://cloud-a.example/v1", "LLM_LOCAL_MODEL": "qwen-local"})
    loaded = providers.load()
    assert names(loaded) == ["groq", "local"]  # not listed in LLM_PROVIDERS: last
    local = loaded[1]
    assert local.local and local.private_ok and local.base == providers.LOCAL_BASE and local.headers() == {}
    assert not loaded[0].private_ok and loaded[0].headers() == {"Authorization": "Bearer k-groq-0000"}
    assert Chain(loaded).secrets() == ["k-groq-0000"]  # an empty key is never "scrubbed" from text
    # The review engine's container is never told a provider's address: the batch's gateway (in this process) calls the
    # local model at its own base; the container gets the gateway's address and the batch's token only.
    env = review.engine_env("http://cv-gateway:8080/v1", "cv-batch-token")
    assert local.base not in env.values() and env["OCR_LLM_URL"] == "http://cv-gateway:8080/v1"


def test_check_providers_says_not_detected_for_a_local_model_that_isnt_running():
    from app import check_providers

    def down(request):
        raise httpx.ConnectError("refused")

    assert check_providers.check(LOCAL, transport=httpx.MockTransport(down)) == check_providers.NOT_DETECTED
    assert check_providers.check(CLOUD, transport=httpx.MockTransport(down)) == check_providers.UNREACHABLE


# ── Through the API and a real scan ────────────────────────────────────────────


def test_local_mode_with_no_local_model_says_so_and_the_rules_still_run(client, repo, monkeypatch):  # noqa: F811
    rid, jid = repo
    monkeypatch.setattr(rules, "RULES", list(rules.BY_ID.values()))
    assert client.put(f"/repos/{rid}/mode", json={"mode": "local"}, headers=FRONT).json()["privacyMode"] == "local"
    used = []
    monkeypatch.setattr(review, "run_batch", lambda *a: used.append(a[-1]) or review.Batch(0, [], result={"comments": []}))
    pipeline.run_scan(jid)
    job = next(j for j in client.get("/repos").json()["queue"] if j["id"] == jid)
    assert job["review"]["status"] == "skipped" and job["review"]["message"].startswith("Local mode: no local model is set up")
    assert job["rules"]["status"] == "done" and job["analysis"] == "Rules only"
    assert used == []  # the configured cloud endpoint was never handed the code


def test_local_mode_hands_the_review_engine_only_the_local_provider(client, repo, monkeypatch):  # noqa: F811
    rid, jid = repo
    monkeypatch.setattr(providers, "_env", lambda: {"LLM_LOCAL_MODEL": "qwen-local", "LLM_LOCAL_CONTEXT_TOKENS": "32768"})  # plus the cloud LLM_API_KEY endpoint from the fixture
    monkeypatch.setattr(local_model, "status", lambda fresh=False: {"state": "connected", "latencyMs": 3, "contextTier": "medium"})
    client.put(f"/repos/{rid}/mode", json={"mode": "local"}, headers=FRONT)
    used = []
    monkeypatch.setattr(review, "run_batch", lambda *a: used.append(a[-1]) or review.Batch(0, [], result={"comments": []}))
    pipeline.run_scan(jid)
    assert used and all(p.local for p in used)


def test_a_private_repository_has_no_silent_default(client, monkeypatch):
    from conftest import PUBLIC, github_mock, sign_in

    from app import github

    sign_in(client, "modes", gh_token="gho_modes_token_value", scopes="repo")
    private = {**PUBLIC, "private": True, "name": "secret", "permissions": {"push": True, "admin": True}}
    transport, _ = github_mock({"/repos/octo/secret": (200, private, {})})
    monkeypatch.setattr(github, "transport", transport)
    body = {"owner": "octo", "name": "secret", "branch": "main", "consent": True, "source": "own", "engines": ["review"]}
    r = client.post("/repos", json=body, headers=FRONT)
    assert r.status_code == 422 and "Choose Cloud, Hybrid or Local" in r.json()["detail"]
    added = client.post("/repos", json={**body, "mode": "hybrid", "cloudFallback": True}, headers=FRONT).json()
    assert added["repo"]["privacyMode"] == "hybrid" and added["repo"]["cloudFallback"] and added["repo"]["modeConfirmed"]
    # An older private repository (no mode chosen yet) can't be scanned until one is.
    rid = added["repo"]["id"]
    client.portal.call(sql, "update scan_jobs set status = 'done' where repository_id = :r", {"r": rid})
    client.portal.call(sql, "update repositories set mode_confirmed = false where id = :r", {"r": rid})
    r = client.post("/scans", json={"repoId": rid}, headers=FRONT)
    assert r.status_code == 409 and "Choose Cloud, Hybrid or Local" in r.json()["detail"]
    assert client.post("/scans", json={"repoId": rid, "mode": "local"}, headers=FRONT).status_code == 201
    repo_row = next(x for x in client.get("/repos").json()["repos"] if x["id"] == rid)
    assert repo_row["privacyMode"] == "local" and repo_row["modeConfirmed"] and not repo_row["cloudFallback"]


def test_scan_options_report_mode_availability_without_naming_a_provider(client, monkeypatch):
    from conftest import sign_in

    sign_in(client, "modes-options")
    monkeypatch.setattr(providers, "_env", lambda: {"LLM_LOCAL_MODEL": "qwen-local", "LLM_LOCAL_API_BASE": "http://localhost:1/v1"})
    out = client.get("/scan-options").json()
    assert out["modes"]["localConfigured"] and out["modes"]["local"] is False  # configured, not running: "not detected"
    assert out["defaultMode"] == "cloud"
    assert client.put("/settings", json={"privacyMode": "hybrid"}, headers=FRONT).status_code == 200
    assert client.get("/scan-options").json()["defaultMode"] == "hybrid"
    assert "qwen" not in json.dumps(out) and "localhost" not in json.dumps(out)


def test_the_migration_gives_existing_repositories_the_user_default_and_asks_once_for_private_ones(client):
    config = Config(str(BACKEND / "alembic.ini"))
    config.attributes["quiet"] = True
    command.downgrade(config, "0009")
    try:
        uid = client.portal.call(sql, "insert into users (id, name, provider, provider_user_id, settings) values (gen_random_uuid(), 'm', 'google', 'test-repos-migr', '{\"privacyMode\": \"local\"}') returning id")
        for name, private in (("pub", "false"), ("priv", "true")):
            client.portal.call(sql, f"insert into repositories (id, user_id, source, provider, owner, name, url, default_branch, is_private) values (gen_random_uuid(), :u, 'own', 'github', 'o', '{name}', 'https://github.com/o/{name}', 'main', {private})", {"u": uid})
    finally:
        command.upgrade(config, "head")
    rows = client.portal.call(sql, "select string_agg(name || ':' || privacy_mode || ':' || mode_confirmed, ',' order by name) from repositories where user_id = :u", {"u": uid})
    assert rows == "priv:local:false,pub:local:true"
