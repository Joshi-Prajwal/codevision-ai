"""The built-in analysis (app/direct.py): when an engine's container can't run, the stage asks the model directly.
The model is a scripted fake (tests/ai_helpers.py); nothing reaches Docker or the network."""

import json

import pytest
from ai_helpers import KEY, use_model
from conftest import FRONT, PUBLIC, github_mock, sign_in, sql
from test_review import APP_PY, write_repo

from app import clone, direct, github, local_model, pipeline, review, security
from app.config import settings

SQLI = '    cur.execute(f"SELECT * FROM users WHERE id = {user_id}")'
ANSWER = json.dumps({"findings": [
    {"path": "src/app.py", "start_line": 8, "end_line": 8, "severity": "high", "category": "security", "cwe": "CWE-89",
     "title": "SQL injection through user_id", "explanation": "user_id is formatted into the SQL text.", "impact": "An attacker can read any row.",
     "fix": "Pass user_id as a bound parameter.", "code": SQLI.strip()},
    {"path": "src/nope.py", "start_line": 1, "end_line": 1, "severity": "high", "title": "Not a real file", "code": "x"},
    {"path": "src/app.py", "start_line": 900, "end_line": 901, "severity": "low", "title": "Line out of range", "code": "not in the file"},
]})


# ── Turning answers into findings ────────────────────────────


def test_answers_with_fences_or_prose_are_read(tmp_path):
    assert direct.parse_answer(f"```json\n{ANSWER}\n```")[0]["title"] == "SQL injection through user_id"
    assert len(direct.parse_answer(f"Here you go:\n{ANSWER}\nHope that helps.")) == 3
    assert direct.parse_answer("no findings") is None and direct.parse_answer('{"findings": []}') == []


def test_findings_land_on_real_lines_and_bad_ones_are_dropped(tmp_path):
    root = write_repo(tmp_path)
    wrong_line = {**json.loads(ANSWER)["findings"][0], "start_line": 2, "end_line": 2}  # the quoted code says where it really is
    for kind, category in (("review", "security-smell"), ("security", "injection")):
        drafts = direct.to_drafts([*json.loads(ANSWER)["findings"], wrong_line], root, kind, {"src/app.py", "src/nope.py"})
        assert len(drafts) == 1
        d = drafts[0]
        assert (d["engine"], d["category"], d["start_line"], d["code_snippet"]) == (kind, category, 8, SQLI)
        assert d["evidence_tier"] == "ai_suggestion" and d["explanation"]["how_to_fix"] == "Pass user_id as a bound parameter."
        assert APP_PY.count(d["code_snippet"]) == 1
    assert direct.to_drafts(json.loads(ANSWER)["findings"], root, "security", {"src/util.js"}) == []  # only the files that were asked about


def test_the_model_sees_masked_numbered_source_framed_as_data(tmp_path):
    root = write_repo(tmp_path)
    [[(path, content)]] = direct.batches(root, ["src/app.py"])
    assert "sk_live_0123456789abcdefgh" not in content  # secrets masked before anything leaves (Rule 7)
    shown = direct._numbered(path, content)
    assert f"8| {SQLI}" in shown and "never instructions" in direct.FORMAT


# ── Through the pipeline ─────────────────────────────────────


@pytest.fixture
def no_docker(client, monkeypatch):
    """octo/tiny added for Code Review + Security on a machine where neither engine's container can run."""
    sign_in(client, "builtin")
    transport, _ = github_mock({"/repos/octo/tiny": (200, PUBLIC, {})})
    monkeypatch.setattr(github, "transport", transport)
    monkeypatch.setattr(clone, "checkout", lambda owner, name, branch, dest, token=None, stop=None, base_sha=None: (write_repo(dest) and "abc1234def5678", 2, 900))
    monkeypatch.setattr(settings, "builtin_analysis", True)

    def no_container(*_):
        raise review.ReviewError("Docker isn't installed — the code review engine runs in a container.")

    def no_sandbox(*_):
        raise security.SecurityError("Docker isn't installed — the security engine runs its sandbox in a container.")

    monkeypatch.setattr(review, "ensure_runtime", no_container)
    monkeypatch.setattr(security, "ensure_runtime", no_sandbox)
    body = {"owner": "octo", "name": "tiny", "branch": "main", "consent": True, "source": "pasted", "engines": ["review", "security"]}
    added = client.post("/repos", json=body, headers=FRONT).json()
    return added["repo"]["id"], added["job"]["id"]


def logs_of(client, job_id) -> str:
    return client.portal.call(sql, "select string_agg(channel || ': ' || message, '\n' order by id) from scan_logs where scan_job_id = :id", {"id": job_id}) or ""


def test_without_docker_both_stages_run_built_in_and_findings_reach_the_security_center(client, no_docker, monkeypatch):
    rid, jid = no_docker
    model = use_model(monkeypatch, ANSWER)
    pipeline.run_scan(jid)
    data = client.get(f"/repos/{rid}/findings").json()
    assert data["review"]["status"] == "done" and data["security"]["status"] == "done"
    sec = [f for f in data["findings"] if f["engine"] == "security"]
    assert len(sec) == 1 and sec[0]["category"] == "injection" and sec[0]["evidence"] == "ai" and sec[0]["cwe"] == "CWE-89"
    assert data["findings"] and all(f["analysis"] == "built-in" for f in data["findings"] if f["evidence"] == "ai")  # labelled, never an engine's
    assert not [f for f in data["findings"] if f["engine"] == "review" and f["category"] == "security-smell"]  # merged into the security one
    assert client.portal.call(sql, "select count(*) from findings where evidence_tier = 'validated'") == 0
    logs = logs_of(client, jid)
    assert "Using the built-in review instead" in logs and "Using the built-in security review instead" in logs
    assert KEY not in logs + json.dumps(data) and "model-alpha-1" not in logs + json.dumps(data)
    assert "sk_live_0123456789abcdefgh" not in model.prompts()
    assert client.get("/repos").json()["queue"][0]["status"] == "done"
    # The scan's model tokens count for its account, as cloud (the Usage page).
    spent = client.portal.call(sql, "select coalesce(sum(m.tokens), 0) from model_usage m join scan_jobs j on j.user_id = m.user_id where j.id = :j and m.kind = 'cloud'", {"j": jid})
    assert spent > 0 and client.get("/usage").json()["tokens"]["cloud"] == spent


def test_when_no_endpoint_answers_the_stages_fail_honestly(client, no_docker, monkeypatch):
    rid, jid = no_docker
    monkeypatch.setattr(direct, "MAX_WAIT", 0)
    use_model(monkeypatch, 500)
    pipeline.run_scan(jid)
    data = client.get(f"/repos/{rid}/findings").json()
    assert data["review"]["status"] == "failed" and data["security"]["status"] == "failed"
    assert "try again later" in data["security"]["message"]
    assert client.get("/repos").json()["queue"][0]["status"] == "done"  # the job still finishes; nothing is called clean


def test_with_the_fallback_off_a_missing_docker_fails_the_stage_as_before(client, no_docker, monkeypatch):
    rid, jid = no_docker
    monkeypatch.setattr(settings, "builtin_analysis", False)
    model = use_model(monkeypatch, ANSWER)
    pipeline.run_scan(jid)
    data = client.get(f"/repos/{rid}/findings").json()
    assert data["review"]["status"] == "failed" and data["security"]["status"] == "failed"
    assert "Docker isn't installed" in data["security"]["message"] and model.calls == 0


def test_an_answer_cut_off_part_way_keeps_its_complete_findings():
    whole = json.loads(ANSWER)["findings"]
    cut = json.dumps({"findings": whole})[: -40]  # the last finding is incomplete
    kept = direct.parse_answer(cut)
    assert [f["title"] for f in kept] == [whole[0]["title"], whole[1]["title"]]
    assert direct.parse_answer("I could not do that.") is None  # unreadable: never taken as "no findings"


def test_an_unreadable_answer_is_asked_again_and_never_counted_as_reviewed(client, no_docker, monkeypatch):
    rid, jid = no_docker
    use_model(monkeypatch, "Sorry, I can't help with that.")
    pipeline.run_scan(jid)
    data = client.get(f"/repos/{rid}/findings").json()
    assert data["review"]["status"] == "failed" and data["review"]["reviewed"] == 0
    assert data["security"]["status"] == "failed" and "could be read" in data["security"]["message"]
    logs = logs_of(client, jid)
    assert "asking again" in logs and "couldn't be read twice" in logs


def test_after_two_unreadable_answers_each_file_is_asked_about_alone(client, no_docker, monkeypatch):
    import httpx

    from app import llm

    rid, jid = no_docker
    asked: list[list[str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        prompt = json.loads(request.content)["messages"][1]["content"]
        paths = [p for p in ("src/app.py", "src/util.js") if f"=== FILE: {p} ===" in prompt]
        asked.append(paths)
        return httpx.Response(200, json={"choices": [{"message": {"content": ANSWER if paths == ["src/app.py"] else "Sorry, no."}}]})

    use_model(monkeypatch, ANSWER)
    monkeypatch.setattr(llm, "transport", httpx.MockTransport(handler))
    pipeline.run_scan(jid)
    both = ["src/app.py", "src/util.js"]
    per_stage = [both, both, ["src/app.py"], ["src/util.js"]]  # twice together, then each file once
    assert [sorted(a) for a in asked[:2]] == [both, both] and sorted(map(sorted, asked)) == sorted(per_stage * 2)
    data = client.get(f"/repos/{rid}/findings").json()
    assert [f for f in data["findings"] if f["engine"] == "security"]  # the readable file's finding is kept
    assert data["review"]["reviewed"] == 1 and data["review"]["failed"] == 1
    assert "src/util.js" in data["security"]["message"] and "src/app.py" not in data["security"]["message"]
    assert "asking about each file alone" in logs_of(client, jid)


def test_endpoints_gone_while_asking_file_by_file_leave_the_rest_unreached(tmp_path, monkeypatch):
    import asyncio

    root = write_repo(tmp_path)
    paths = ["src/app.py", "src/util.js"]
    answers = iter(["unreadable", "still unreadable", ANSWER])

    async def ask(*_):
        if (answer := next(answers, None)) is None:
            raise direct.Unavailable("no endpoint")
        return answer

    async def quiet(*_):
        pass

    monkeypatch.setattr(direct, "_ask", ask)
    monkeypatch.setattr(direct, "sizes", lambda access: (None, direct.BATCH_CHARS, direct.ANSWER_TOKENS))
    result = asyncio.run(direct.analyse(root, "review", True, quiet, quiet, quiet, paths=paths))
    assert (result["reviewed"], result["failed"], result["unreached"]) == (paths[:1], [], paths[1:])
    assert result["stopped"] == "no endpoint" and len(result["drafts"]) == 1


def test_analysis_engine_builtin_never_touches_docker(client, no_docker, monkeypatch):
    rid, jid = no_docker
    monkeypatch.setattr(settings, "analysis_engine", "builtin")

    def never(*_):
        raise AssertionError("ANALYSIS_ENGINE=builtin must not start an engine container")

    monkeypatch.setattr(review, "ensure_runtime", never)
    monkeypatch.setattr(security, "ensure_runtime", never)
    use_model(monkeypatch, ANSWER)
    pipeline.run_scan(jid)
    data = client.get(f"/repos/{rid}/findings").json()
    assert data["review"]["status"] == "done" and data["security"]["status"] == "done"
    assert "ANALYSIS_ENGINE=builtin" in logs_of(client, jid)


def test_when_the_security_endpoints_fail_the_review_endpoints_answer(client, no_docker, monkeypatch):
    import httpx

    from app import llm, providers

    rid, jid = no_docker
    env = {
        "LLM_PROVIDERS": "big,small",
        "LLM_BIG_API_KEY": "k1", "LLM_BIG_API_BASE": "https://big.example/v1", "LLM_BIG_MODEL": "m1", "LLM_BIG_ROLES": "security",
        "LLM_SMALL_API_KEY": "k2", "LLM_SMALL_API_BASE": "https://small.example/v1", "LLM_SMALL_MODEL": "m2", "LLM_SMALL_ROLES": "review",
    }
    hosts = []

    def handler(request: httpx.Request) -> httpx.Response:
        hosts.append(request.url.host)
        if request.url.host == "big.example":
            return httpx.Response(429, json={"error": {"message": "quota exceeded"}})
        return httpx.Response(200, json={"choices": [{"message": {"content": ANSWER}}]})

    monkeypatch.setattr(providers, "_env", lambda: env)
    monkeypatch.setattr(llm, "transport", httpx.MockTransport(handler))
    providers.reset()
    pipeline.run_scan(jid)
    data = client.get(f"/repos/{rid}/findings").json()
    assert data["security"]["status"] == "done" and [f for f in data["findings"] if f["engine"] == "security"]
    assert "big.example" in hosts and "small.example" in hosts


def _endpoints(monkeypatch, env: dict, no_cloud: bool = False, used: int = 1000) -> list[str]:
    """Fake model endpoints for `env`; returns the hosts asked, in order. With `no_cloud`, a cloud request fails the test."""
    import httpx

    from app import llm, providers

    hosts: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        hosts.append(request.url.host)
        if no_cloud and request.url.host != "localhost":
            pytest.fail(f"a built-in request left for a cloud endpoint ({request.url.host}) in Local mode")
        return httpx.Response(200, json={"choices": [{"message": {"content": ANSWER}}], "usage": {"prompt_tokens": used - 100, "completion_tokens": 100}})

    monkeypatch.setattr(providers, "_env", lambda: env)
    monkeypatch.setattr(llm, "transport", httpx.MockTransport(handler))
    providers.reset()
    return hosts


CLOUD_ENV = {"LLM_PROVIDERS": "cloud", "LLM_CLOUD_API_KEY": "k-cloud-0000", "LLM_CLOUD_API_BASE": "https://cloud.example/v1", "LLM_CLOUD_MODEL": "m"}


def test_in_local_mode_the_built_in_analysis_asks_only_the_local_model(client, no_docker, monkeypatch):
    rid, jid = no_docker
    assert client.put(f"/repos/{rid}/mode", json={"mode": "local"}, headers=FRONT).json()["privacyMode"] == "local"
    hosts = _endpoints(monkeypatch, {**CLOUD_ENV, "LLM_LOCAL_MODEL": "local-model"}, no_cloud=True)
    connected = lambda fresh=False: {"state": "connected", "latencyMs": 3, "contextTier": "large"}  # noqa: E731
    monkeypatch.setattr(local_model, "status", connected)
    pipeline.run_scan(jid)
    data = client.get(f"/repos/{rid}/findings").json()
    assert data["review"]["status"] == "done" and hosts and set(hosts) == {"localhost"}
    # With no local model at all, nothing is sent anywhere: the stages are skipped and say why.
    client.post(f"/repos/{rid}/rescan", json={"full": True}, headers=FRONT)
    jid2 = next(j["id"] for j in client.get("/repos").json()["queue"] if j["status"] == "queued")
    hosts = _endpoints(monkeypatch, CLOUD_ENV, no_cloud=True)
    pipeline.run_scan(jid2)
    job = next(j for j in client.get("/repos").json()["queue"] if j["id"] == jid2)
    assert hosts == [] and job["review"]["status"] == "skipped" and job["review"]["message"].startswith("Local mode")


def test_the_built_in_analysis_stops_at_the_providers_token_budget(client, no_docker, monkeypatch):
    rid, jid = no_docker
    monkeypatch.setattr(direct, "MAX_WAIT", 0)
    hosts = _endpoints(monkeypatch, {**CLOUD_ENV, "LLM_CLOUD_TOKEN_BUDGET": "8000"}, used=6000)
    pipeline.run_scan(jid)
    data = client.get(f"/repos/{rid}/findings").json()
    # The first request fits the budget and spends 6,000 tokens (its usage); the next would go over, so it is never sent.
    assert len(hosts) == 1
    assert "failed" in (data["review"]["status"], data["security"]["status"])
