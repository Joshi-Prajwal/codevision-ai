"""NVIDIA's hosted endpoint as a provider: public repositories only, a hard token budget with failover, no reasoning
kept anywhere, the thinking switch per role, and keys that never show. Nothing here reaches the network."""

import asyncio
import json
import logging
import queue
import threading

import httpx
import pytest
from ai_helpers import build_world, explain_reply, fix_reply, post

from app import assist, check_providers, gateway, llm, pipeline, providers, review
from app.providers import Chain, Provider

K_NV = "nvapi-FAKE-not-a-key-0042"
K_BETA = "sk-test-beta-key-0123456789abcdef"
NV_HOST, BETA_HOST = "integrate.api.nvidia.com", "beta.test"
ENV = {
    "LLM_PROVIDERS": "nvidia,beta",
    "LLM_NVIDIA_API_KEY": K_NV,  # base, model, budget, public-only and thinking come from the built-in defaults
    "LLM_NVIDIA_TOKEN_BUDGET": "2000",
    "LLM_BETA_API_KEY": K_BETA, "LLM_BETA_API_BASE": "https://beta.test/v1", "LLM_BETA_MODEL": "beta-model", "LLM_BETA_PRIVATE_OK": "true",
}


@pytest.fixture(autouse=True)
def clean_state(monkeypatch):
    providers.reset()
    monkeypatch.setattr(providers, "_env", lambda: dict(ENV))
    yield
    providers.reset()


def ok(text="answer", prompt=100, completion=50, **message) -> tuple[int, dict]:
    return 200, {"choices": [{"message": {"content": text, **message}}], "usage": {"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": prompt + completion}}


class Endpoints:
    """Both hosts in one fake. `plan[host]` lists the answers (the last repeats); every request is recorded."""

    def __init__(self, nvidia=None, beta=None):
        self.plan = {NV_HOST: nvidia or [ok()], BETA_HOST: beta or [ok("from beta")]}
        self.calls: list[dict] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        host = request.url.host
        self.calls.append({"host": host, "body": json.loads(request.content) if request.content else {}, "auth": request.headers.get("authorization")})
        answers = self.plan[host]
        status, payload = answers[min(sum(c["host"] == host for c in self.calls) - 1, len(answers) - 1)]
        if isinstance(payload, bytes):
            return httpx.Response(status, content=payload, headers={"content-type": "text/event-stream"})
        return httpx.Response(status, json=payload)

    @property
    def hosts(self) -> list[str]:
        return [c["host"] for c in self.calls]


@pytest.fixture
def endpoints(monkeypatch) -> Endpoints:
    fake = Endpoints()
    monkeypatch.setattr(llm, "transport", httpx.MockTransport(fake))
    return fake


def ask(public: bool, text: str = "hello", **kw) -> str:
    return asyncio.run(llm.complete([{"role": "user", "content": text}], public=public, **kw))


# ── Configuration and defaults ────────────────────────────────────────────────


def test_the_built_in_defaults_make_nvidia_public_only_with_a_small_budget_and_thinking_off(monkeypatch):
    monkeypatch.setattr(providers, "_env", lambda: {"LLM_PROVIDERS": "nvidia", "LLM_NVIDIA_API_KEY": K_NV})  # nothing else set
    (nv,) = providers.load()
    assert nv.base == "https://integrate.api.nvidia.com/v1" and nv.model == "nvidia/nemotron-3-ultra-550b-a55b"
    assert nv.public_only and nv.token_budget == providers.DEFAULT_TOKEN_BUDGET == 50_000
    assert nv.roles == {"review", "security"} and nv.max_request_tokens is None
    assert nv.body_extra("review") == {"chat_template_kwargs": {"enable_thinking": False}} == nv.body_extra("security")


def test_the_environment_can_change_the_budget_roles_thinking_and_public_only(monkeypatch):
    env = {
        "LLM_PROVIDERS": "nvidia", "LLM_NVIDIA_API_KEY": K_NV, "LLM_NVIDIA_TOKEN_BUDGET": "1234", "LLM_NVIDIA_ROLES": "security",
        "LLM_NVIDIA_MAX_REQUEST_TOKENS": "9000", "LLM_NVIDIA_THINKING_SECURITY": "on", "LLM_NVIDIA_PUBLIC_ONLY": "false",
    }
    monkeypatch.setattr(providers, "_env", lambda: env)
    (nv,) = providers.load()
    assert (nv.token_budget, nv.roles, nv.max_request_tokens, nv.public_only) == (1234, {"security"}, 9000, False)
    assert nv.body_extra("security") == {"chat_template_kwargs": {"enable_thinking": True}}  # thinking on for the security role only
    assert nv.body_extra("review") == {"chat_template_kwargs": {"enable_thinking": False}}


def test_a_provider_without_a_thinking_switch_sends_nothing_extra():
    beta = providers.load()[1]
    assert beta.name == "beta" and beta.body_extra("review") == {} and beta.public_only is False and beta.token_budget is None


# ── Public repositories only ──────────────────────────────────────────────────


def test_a_public_only_provider_is_never_picked_unless_the_work_is_on_a_public_repository():
    chain = Chain()
    assert [p.name for p in chain.eligible("review")] == ["beta"] and [p.name for p in chain.eligible("review", public=True)] == ["nvidia", "beta"]
    assert chain.pick("review").name == "beta" and chain.pick("review", public=True).name == "nvidia"  # the default is the safe one
    assert chain.pick("security").name == "beta" and chain.pick("security", public=True).name == "nvidia"
    only = Chain([p for p in chain.providers if p.name == "nvidia"])
    assert not only.configured("review") and only.pick("review") is None and only.wait_for("review") is None
    assert only.configured("review", public=True)


def test_the_assistant_asks_nvidia_first_for_a_public_repository_and_never_for_a_private_one(endpoints):
    assert ask(public=True) == "answer" and endpoints.hosts == [NV_HOST]
    providers.reset()
    endpoints.calls.clear()
    assert ask(public=False) == "from beta" and endpoints.hosts == [BETA_HOST]
    assert ask(public=False) == "from beta" and NV_HOST not in endpoints.hosts


def test_with_only_nvidia_configured_a_private_repository_gets_no_model_at_all(monkeypatch, endpoints):
    monkeypatch.setattr(providers, "_env", lambda: {"LLM_PROVIDERS": "nvidia", "LLM_NVIDIA_API_KEY": K_NV})
    with pytest.raises(llm.Unavailable):
        ask(public=False)
    assert endpoints.calls == []  # nothing was sent anywhere


def test_explanations_and_fixes_follow_the_repository_s_visibility_end_to_end(client, tmp_path, monkeypatch, endpoints):
    endpoints.plan[NV_HOST] = [ok(explain_reply())]
    endpoints.plan[BETA_HOST] = [ok(explain_reply())]
    private = build_world(client, tmp_path, who="priv", private=True)
    assert post(client, f"/findings/{private.finding_id}/explain").json()["state"] == "ready"
    assert endpoints.hosts == [BETA_HOST]  # a private repository's code never went to nvidia

    endpoints.calls.clear()
    public = build_world(client, tmp_path, who="pub", private=False)
    assert post(client, f"/findings/{public.finding_id}/explain").json()["state"] == "ready"
    assert endpoints.hosts == [NV_HOST]


def test_the_security_gateway_honours_public_only_too():
    for public, host in ((False, BETA_HOST), (True, NV_HOST)):
        providers.reset()
        r, fake = through_gateway(public=public)
        assert r.status_code == 200 and fake.hosts == [host], public


# ── Thinking switch, per role ─────────────────────────────────────────────────


def test_thinking_is_switched_off_for_the_assistant_and_other_providers_get_no_switch(endpoints):
    ask(public=True)
    assert endpoints.calls[0]["body"]["chat_template_kwargs"] == {"enable_thinking": False}
    assert endpoints.calls[0]["body"]["model"] == "nvidia/nemotron-3-ultra-550b-a55b" and endpoints.calls[0]["body"]["stream"] is False
    ask(public=False)
    assert "chat_template_kwargs" not in endpoints.calls[-1]["body"] and endpoints.calls[-1]["host"] == BETA_HOST


def test_fixes_are_asked_for_with_a_low_temperature_and_thinking_off(client, tmp_path, monkeypatch, endpoints):
    monkeypatch.setattr(providers, "_env", lambda: {**ENV, "LLM_NVIDIA_TOKEN_BUDGET": "20000"})  # a fix request is bigger than the tiny test budget
    endpoints.plan[NV_HOST] = [ok(fix_reply())]
    w = build_world(client, tmp_path, who="fixer2", private=False)
    assert post(client, f"/findings/{w.finding_id}/fix").json()["state"] == "ready"
    sent = endpoints.calls[0]["body"]
    assert endpoints.hosts == [NV_HOST] and sent["temperature"] == assist.FIX_TEMPERATURE == 0.1
    assert sent["chat_template_kwargs"] == {"enable_thinking": False}


def test_the_security_role_can_have_thinking_on(monkeypatch):
    monkeypatch.setattr(providers, "_env", lambda: {**ENV, "LLM_NVIDIA_THINKING_SECURITY": "on"})
    r, fake = through_gateway(public=True)
    assert r.status_code == 200 and fake.calls[0]["body"]["chat_template_kwargs"] == {"enable_thinking": True}
    providers.reset()
    monkeypatch.setattr(providers, "_env", lambda: dict(ENV))
    _, fake = through_gateway(public=True)
    assert fake.calls[0]["body"]["chat_template_kwargs"] == {"enable_thinking": False}  # off unless asked for


# ── Token budget, counting and failover ───────────────────────────────────────


def test_tokens_are_counted_from_each_response_and_a_request_the_budget_cannot_cover_goes_to_the_next(endpoints, caplog):
    endpoints.plan[NV_HOST] = [ok(prompt=1000, completion=500)]
    with caplog.at_level(logging.INFO, logger="codevision.providers"):
        assert ask(public=True) == "answer"
    assert Chain().usage() == [{"name": "nvidia", "used": 1500, "budget": 2000, "left": 500}]
    assert "provider nvidia token budget: 1500 used of 2000, 500 left" in caplog.text
    # The next request would need more than the 500 left (its answer alone may be 900): the chain moves on without calling nvidia.
    assert ask(public=True) == "from beta" and endpoints.hosts == [NV_HOST, BETA_HOST]
    assert Chain().usage()[0]["used"] == 1500  # nothing more was spent there


def test_a_spent_budget_ends_nvidia_calls_for_good_and_says_so_with_counts_only(endpoints, caplog):
    endpoints.plan[NV_HOST] = [ok(prompt=1500, completion=700)]  # 2200 > 2000
    with caplog.at_level(logging.INFO, logger="codevision.providers"):
        ask(public=True)
        assert Chain().budget_left(Chain().providers[0]) == 0
        for _ in range(3):
            assert ask(public=True, max_tokens=5) == "from beta"  # even a tiny request: the budget is spent
    assert endpoints.hosts == [NV_HOST, BETA_HOST, BETA_HOST, BETA_HOST]
    assert "token budget is spent" in caplog.text and "2200 used of 2000, 0 left" in caplog.text
    assert K_NV not in caplog.text and K_BETA not in caplog.text


def test_when_nothing_else_can_answer_a_spent_budget_means_unavailable_not_a_loop(monkeypatch, endpoints):
    monkeypatch.setattr(providers, "_env", lambda: {"LLM_PROVIDERS": "nvidia", "LLM_NVIDIA_API_KEY": K_NV, "LLM_NVIDIA_TOKEN_BUDGET": "300"})
    endpoints.plan[NV_HOST] = [ok(prompt=200, completion=150)]
    ask(public=True, max_tokens=20)
    with pytest.raises(llm.Unavailable):
        ask(public=True, max_tokens=20)
    assert endpoints.hosts == [NV_HOST]


def test_an_answer_without_usage_is_counted_by_estimate_not_for_free(endpoints):
    endpoints.plan[NV_HOST] = [(200, {"choices": [{"message": {"content": "x" * 700}}]})]
    ask(public=True)
    assert Chain().usage()[0]["used"] > 200


def test_the_budget_is_not_charged_for_failed_requests(endpoints):
    endpoints.plan[NV_HOST] = [(429, {"error": {"message": "slow down"}})]
    assert ask(public=True) == "from beta"
    assert Chain().usage()[0]["used"] == 0


def test_review_batches_are_counted_from_the_engine_s_report_and_capped_to_what_is_left(tmp_path, monkeypatch):
    monkeypatch.setattr(providers, "_env", lambda: {**ENV, "LLM_NVIDIA_TOKEN_BUDGET": "10000"})  # a batch is reserved some thousands of tokens of overhead
    (tmp_path / "a.py").write_text("print('x')\n")
    seen = []

    class Run:
        async def engine(self, root, paths, out_dir, name, budget, provider):
            seen.append((provider.name, budget))
            return review.Batch(0, result={"summary": {"input_tokens": 300, "output_tokens": 200, "total_tokens": 500}, "comments": []})

    chain = Chain()
    batch, problem = asyncio.run(pipeline._run_batch(Run(), chain, tmp_path, ["a.py"], tmp_path / "out", "n", 1_000_000, public=True))
    assert problem is None and seen == [("nvidia", 10_000)]  # the engine's own budget is never more than nvidia has left
    assert chain.usage()[0]["used"] == 500
    asyncio.run(pipeline._run_batch(Run(), chain, tmp_path, ["a.py"], tmp_path / "out", "n", 1_000_000, public=True))
    assert seen[-1] == ("nvidia", 9500)
    # A private repository's batch never goes to nvidia, whatever its budget.
    asyncio.run(pipeline._run_batch(Run(), chain, tmp_path, ["a.py"], tmp_path / "out", "n", 1_000_000, public=False))
    assert seen[-1][0] == "beta" and chain.usage()[0]["used"] == 1000


# ── Reasoning is never kept ───────────────────────────────────────────────────


def test_inline_and_separate_reasoning_is_stripped_from_the_assistant_s_text_and_never_logged(endpoints, caplog):
    thought = "SECRET CHAIN OF THOUGHT about the user's code"
    endpoints.plan[NV_HOST] = [ok(f"<think>{thought}</think>\n\nThe real answer.", reasoning_content=thought)]
    with caplog.at_level(logging.DEBUG):
        assert ask(public=True) == "The real answer."
    assert thought not in caplog.text and "SECRET CHAIN" not in caplog.text
    assert llm.strip_reasoning("a<think>x</think>b<think>y</think> c") == "abc"
    assert llm.strip_reasoning("answer <think>never closed") == "answer"


def test_an_answer_that_is_only_reasoning_is_not_an_answer(endpoints):
    endpoints.plan[NV_HOST] = [ok("<think>only thinking, then it ran out", ), ok(None, reasoning_content="more thinking")]
    assert ask(public=True) == "from beta"  # the empty answer is not used: another endpoint is asked


def sse(*events: dict) -> bytes:
    return b"".join(b"data: " + json.dumps(e).encode() + b"\n\n" for e in events) + b"data: [DONE]\n\n"


def through_gateway(public: bool, body: dict | None = None, nvidia=None):
    fake = Endpoints(nvidia=nvidia)
    lines: queue.Queue = queue.Queue()
    with gateway.Gateway(lines, threading.Event(), chain=Chain(), interval=0, transport=httpx.MockTransport(fake), public=public) as gw:
        r = httpx.post(
            gw.base + "/chat/completions", headers={"Authorization": f"Bearer {gw.token}"}, timeout=30,
            json=body or {"model": "placeholder", "stream": False, "messages": [{"role": "user", "content": "scan"}]},
        )
    return r, fake


def test_the_gateway_removes_reasoning_from_a_stream_and_counts_its_tokens():
    thought = "PRIVATE THINKING"
    stream = sse(
        {"choices": [{"delta": {"reasoning_content": thought}}]},
        {"choices": [{"delta": {"reasoning": thought, "content": "Hel"}}]},
        {"choices": [{"delta": {"content": "lo"}}]},
        {"choices": [], "usage": {"prompt_tokens": 120, "completion_tokens": 80, "total_tokens": 200}},
    )
    body = {"model": "placeholder", "stream": True, "max_tokens": 50_000, "messages": [{"role": "user", "content": "scan"}]}
    r, fake = through_gateway(public=True, body=body, nvidia=[(200, stream)])
    assert r.status_code == 200 and thought not in r.text and "reasoning" not in r.text
    assert "Hel" in r.text and "lo" in r.text and "[DONE]" in r.text and '"usage"' in r.text
    sent = fake.calls[0]["body"]
    assert sent["stream_options"] == {"include_usage": True}  # so the tokens can be counted
    assert sent["max_tokens"] <= 2000  # the answer may not run past the budget
    assert sent["chat_template_kwargs"] == {"enable_thinking": False}
    assert Chain().usage()[0]["used"] == 200


def test_the_gateway_removes_reasoning_from_a_plain_answer_and_counts_an_estimate_without_usage():
    thought = "PRIVATE THINKING"
    answer = {"choices": [{"message": {"content": "done", "reasoning_content": thought}}], "usage": {"prompt_tokens": 60, "completion_tokens": 40}}
    r, _ = through_gateway(public=True, nvidia=[(200, answer)])
    assert r.json()["choices"][0]["message"] == {"content": "done"} and thought not in r.text
    assert Chain().usage()[0]["used"] == 100
    providers.reset()
    r, _ = through_gateway(public=True, nvidia=[(200, {"choices": [{"message": {"content": "no usage reported"}}]})])
    assert r.status_code == 200 and Chain().usage()[0]["used"] > 0


def test_the_gateway_skips_a_provider_whose_budget_is_spent_and_the_engine_never_notices():
    first, fake = through_gateway(public=True, nvidia=[ok(prompt=1900, completion=300)])
    assert first.status_code == 200 and Chain().budget_left(Chain().providers[0]) == 0
    second, fake2 = through_gateway(public=True)
    assert second.status_code == 200 and fake2.hosts == [BETA_HOST] and "from beta" in second.text


def test_other_providers_answers_pass_through_the_gateway_untouched():
    """A provider with no budget and no thinking switch keeps the straight pass-through: bytes as the endpoint sent them."""
    raw = b'{"choices":[{"message":{"content":"x","reasoning_content":"kept as the endpoint sent it"}}]}'
    fake = Endpoints()
    fake.plan[BETA_HOST] = [(200, raw)]
    lines: queue.Queue = queue.Queue()
    with gateway.Gateway(lines, threading.Event(), chain=Chain(), interval=0, transport=httpx.MockTransport(fake), public=False) as gw:
        r = httpx.post(gw.base + "/chat/completions", headers={"Authorization": f"Bearer {gw.token}"}, json={"model": "p", "messages": []}, timeout=30)
    assert r.status_code == 200 and fake.hosts == [BETA_HOST] and r.content == raw
    assert Chain().usage() == [{"name": "nvidia", "used": 0, "budget": 2000, "left": 2000}]  # and nothing was counted against nvidia


# ── Keys and names never show ─────────────────────────────────────────────────


def test_the_key_is_masked_everywhere_it_could_be_printed(endpoints, caplog):
    nv = Chain().providers[0]
    assert K_NV not in repr(nv) and K_NV not in str(Chain().providers) and K_NV not in repr(Chain().usage())
    leaky = f"The key {K_NV} was used with integrate.api.nvidia.com and nvidia/nemotron-3-ultra-550b-a55b, and {K_BETA}."
    scrubbed = assist.scrub(leaky)
    assert K_NV not in scrubbed and K_BETA not in scrubbed and "integrate.api.nvidia.com" not in scrubbed and "nemotron" not in scrubbed
    assert "nemotron" not in review.sanitize(leaky) and K_NV not in review.sanitize(leaky) and "nvidia" not in review.sanitize(leaky).lower()
    endpoints.plan[NV_HOST] = [(401, {"error": {"message": f"bad key {K_NV}"}})]
    with caplog.at_level(logging.DEBUG):
        assert ask(public=True) == "from beta"
    assert K_NV not in caplog.text and endpoints.calls[0]["auth"] == f"Bearer {K_NV}"  # the key only goes out in the header


def test_the_gateway_log_lines_never_name_the_provider_or_show_a_key():
    fake = Endpoints(nvidia=[(429, {"error": {"message": f"rate limit for {K_NV}"}})])
    lines: queue.Queue = queue.Queue()
    with gateway.Gateway(lines, threading.Event(), chain=Chain(), interval=0, transport=httpx.MockTransport(fake), public=True) as gw:
        httpx.post(gw.base + "/chat/completions", headers={"Authorization": f"Bearer {gw.token}"}, json={"model": "p", "messages": []}, timeout=30)
    said = []
    while not lines.empty():
        said.append(lines.get())
    text = " ".join(said).lower()
    assert said and "nvidia" not in text and K_NV.lower() not in text


# ── python -m app.check_providers ─────────────────────────────────────────────


def tool_answer(calls=None, text="ok"):
    return {"choices": [{"message": {"content": text, "tool_calls": calls}}], "usage": {"prompt_tokens": 90, "completion_tokens": 20, "total_tokens": 110}}


CALL = [{"id": "c1", "type": "function", "function": {"name": "report_status", "arguments": '{"word": "ok"}'}}]


@pytest.mark.parametrize(
    ("status", "payload", "expected"),
    [
        (200, tool_answer(CALL), "work"),
        (200, tool_answer(None, "I would call the tool"), "answered-without-calling"),
        (200, tool_answer([{"function": {"name": "something_else", "arguments": "{}"}}]), "answered-without-calling"),
        (400, {"error": {"message": "tools are not supported"}}, "not-supported"),
        (422, {"error": {"message": "bad request"}}, "not-supported"),
        (500, {"error": {"message": "oops"}}, "unknown"),
        (401, {"error": {"message": "bad key"}}, "unknown"),
    ],
)
def test_the_tool_calling_check_reports_whether_tool_calls_work(status, payload, expected):
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content))
        return httpx.Response(status, json=payload)

    nv = Chain().providers[0]
    assert check_providers.check_tools(nv, httpx.MockTransport(handler)) == expected
    body = seen[0]
    assert body["tools"][0]["function"]["name"] == "report_status" and body["tool_choice"] == "auto" and body["max_tokens"] <= 200
    assert body["chat_template_kwargs"] == {"enable_thinking": False}


def test_the_checks_spend_from_the_budget_and_the_report_shows_counts_only(monkeypatch, capsys):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=tool_answer(CALL if "tools" in json.loads(request.content) else None))

    transport = httpx.MockTransport(handler)
    nv = Chain().providers[0]
    assert check_providers.check(nv, transport) == "OK" and check_providers.check_tools(nv, transport) == "work"
    assert Chain().usage()[0]["used"] == 220
    monkeypatch.setattr(check_providers, "check", lambda p, transport=None: "OK")
    monkeypatch.setattr(check_providers, "check_tools", lambda p, transport=None: "work")
    check_providers.main()
    out = capsys.readouterr().out
    first = out.splitlines()[0]
    assert first.startswith("nvidia") and "public repositories only" in first and "tool calls: work" in first
    assert "tokens: 220 used, 1780 left of 2000" in first
    assert "beta" in out and not any(s in out for s in (K_NV, K_BETA))


def test_a_provider_whose_budget_is_spent_is_not_called_by_the_check(monkeypatch, capsys):
    monkeypatch.setattr(providers, "_env", lambda: {**ENV, "LLM_NVIDIA_TOKEN_BUDGET": "100"})
    called = []
    monkeypatch.setattr(check_providers, "check", lambda p, transport=None: called.append(p.name) or "OK")
    monkeypatch.setattr(check_providers, "check_tools", lambda p, transport=None: "work")
    check_providers.main()
    out = capsys.readouterr().out
    assert called == ["beta"] and "token budget too low for a check" in out.splitlines()[0]
