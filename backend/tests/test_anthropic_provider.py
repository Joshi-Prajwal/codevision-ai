"""Anthropic's own Messages API as a provider (app.anthropic_api, the official SDK), against a fake server: the request shape,
and every failure going through the chain's key pools, cooldowns, budgets and privacy modes like any other provider. Nothing
here reaches the network or a real model."""

import json
import logging

import httpx
import httpx2
import pytest

from app import anthropic_api, llm, providers

KEY1 = "sk-ant-test-key-one-0123456789"
KEY2 = "sk-ant-test-key-two-0123456789"
ENV = {"LLM_PROVIDERS": "anthropic", "LLM_ANTHROPIC_KEYS": f"{KEY1},{KEY2}", "LLM_ANTHROPIC_TOKEN_BUDGET": "100000"}
MESSAGES = [{"role": "system", "content": "Fixed rules."}, {"role": "user", "content": "Explain."}, {"role": "user", "content": "Briefly."}]


def answer(text: str = "Here it is.", stop: str = "end_turn") -> dict:
    return {"id": "msg_1", "type": "message", "role": "assistant", "model": "claude-opus-5-5", "content": [{"type": "thinking", "thinking": "", "signature": "s"}, {"type": "text", "text": text}],
            "stop_reason": stop, "stop_sequence": None, "usage": {"input_tokens": 40, "output_tokens": 12, "cache_read_input_tokens": 8}}


def error(kind: str, message: str) -> dict:
    return {"type": "error", "error": {"type": kind, "message": message}}


class Fake:
    """The Messages API, per key: each key's answers in turn (the last repeats); an exception is raised as a transport failure."""

    def __init__(self, per_key: dict[str, list]):
        self.per_key, self.requests = per_key, []

    def __call__(self, request: httpx2.Request) -> httpx2.Response:
        # SDK 2 sends the key as "Authorization: Bearer <key>" (SDK 1 sent X-Api-Key); the API accepts a key in either header.
        key = request.headers.get("x-api-key") or request.headers.get("authorization", "").removeprefix("Bearer ") or None
        self.requests.append({"key": key, "path": request.url.path, "host": request.url.host, "headers": dict(request.headers), "body": json.loads(request.content)})
        replies = self.per_key[key]
        reply = replies[min(sum(r["key"] == key for r in self.requests) - 1, len(replies) - 1)]
        if isinstance(reply, Exception):
            raise reply
        status, body, headers = reply
        return httpx2.Response(status, json=body, headers=headers)


@pytest.fixture
def server(monkeypatch):
    def use(per_key: dict[str, list], env: dict | None = None) -> Fake:
        fake = Fake(per_key)
        monkeypatch.setattr(providers, "_env", lambda: env or ENV)
        monkeypatch.setattr(anthropic_api, "transport", httpx2.MockTransport(fake))
        providers.reset()
        return fake

    return use


def complete(**kw) -> str:
    import asyncio

    return asyncio.run(llm.complete(MESSAGES, max_tokens=300, **kw))


def test_a_request_is_the_messages_api_shape_and_the_answer_and_usage_are_kept(server):
    fake = server({KEY1: [(200, answer(), {})], KEY2: [(200, answer(), {})]})
    spent: list[int] = []
    assert complete(public=True, spent=spent) == "Here it is."
    r = fake.requests[0]
    assert r["host"] == "api.anthropic.com" and r["path"] == "/v1/messages" and r["key"] == KEY1
    assert r["headers"]["authorization"] == f"Bearer {KEY1}" and "x-api-key" not in r["headers"]
    assert r["headers"]["anthropic-version"] and "server-side-fallback-2026-07-01" in r["headers"]["anthropic-beta"]
    body = r["body"]
    assert body["model"] == "claude-opus-5-5" and body["system"] == "Fixed rules."
    assert body["messages"] == [{"role": "user", "content": "Explain.\n\nBriefly."}]  # one user turn: the API's alternation
    assert body["fallbacks"] == "default" and body["output_config"] == {"effort": "low"}
    assert "temperature" not in body and "thinking" not in body and body["max_tokens"] == 300 + anthropic_api.THINKING_ROOM
    assert spent == [60]  # input + cache reads + output, from the answer's usage
    chain = providers.chain(native=True)
    assert chain.budget_left(chain.providers[0]) == 100000 - 60


@pytest.mark.parametrize("retry_after", ["120", None])
def test_a_rate_limit_rests_that_key_and_the_next_key_of_the_pool_answers(server, retry_after):
    headers = {"retry-after": retry_after} if retry_after else {}
    fake = server({KEY1: [(429, error("rate_limit_error", "Too many requests"), headers)], KEY2: [(200, answer("From key two."), {})]})
    assert complete(public=True) == "From key two."
    assert [r["key"] for r in fake.requests] == [KEY1, KEY2]
    chain = providers.chain(native=True)
    assert chain.cooling(chain.providers[0]) and not chain.cooling(chain.providers[1])  # key two can answer now
    left = providers._cooling[chain.providers[0].kid][0] - chain.clock()
    assert (110 < left <= 121) if retry_after else left > 0  # Retry-After honoured; without it, the default rest


@pytest.mark.parametrize("status,kind", [(401, "authentication_error"), (403, "permission_error")])
def test_a_rejected_key_is_not_used_again(server, status, kind):
    fake = server({KEY1: [(status, error(kind, "invalid x-api-key"), {})], KEY2: [(200, answer(), {})]})
    assert complete(public=True) == "Here it is."
    assert complete(public=True) == "Here it is."
    assert [r["key"] for r in fake.requests] == [KEY1, KEY2, KEY2]  # key one is dead until the server restarts


@pytest.mark.parametrize("failure", [httpx2.ReadTimeout("silent"), (500, error("api_error", "boom"), {}), (529, error("overloaded_error", "Overloaded"), {})])
def test_a_timeout_or_an_outage_rests_the_key_and_the_next_one_is_tried(server, failure):
    fake = server({KEY1: [failure], KEY2: [(200, answer(), {})]})
    assert complete(public=True) == "Here it is."
    assert [r["key"] for r in fake.requests] == [KEY1, KEY2]
    chain = providers.chain(native=True)
    assert chain.cooling(chain.providers[0])


def test_every_key_resting_is_unavailable_and_says_until_when(server):
    fake = server({KEY1: [(429, error("rate_limit_error", "slow down"), {"retry-after": "300"})], KEY2: [(429, error("rate_limit_error", "slow down"), {"retry-after": "300"})]})
    with pytest.raises(llm.Unavailable):
        complete(public=True)
    assert len(fake.requests) == 2  # one try per key, never a loop
    assert providers.chain(native=True).unavailable_until("review", True).startswith("AI unavailable until ")


def test_a_refusal_moves_on_without_resting_the_key(server):
    fake = server({KEY1: [(200, answer("", stop="refusal"), {}), (200, answer("Later."), {})], KEY2: [(200, answer("Key two."), {})]})
    assert complete(public=True) == "Key two."
    chain = providers.chain(native=True)
    assert not chain.cooling(chain.providers[0])
    assert complete(public=True) == "Later." and [r["key"] for r in fake.requests] == [KEY1, KEY2, KEY1]


def test_privacy_modes_and_flags_keep_private_code_away(server):
    fake = server({KEY1: [(200, answer(), {})], KEY2: [(200, answer(), {})]})
    hybrid = providers.Access(public=False, mode="hybrid", fallback=True)
    for access in (providers.Access(public=False, mode="local"), providers.Access(public=True, mode="local"), hybrid, providers.for_step(hybrid, "fix")):
        with pytest.raises(llm.Unavailable):
            complete(public=access)  # Local never reaches a cloud host; Hybrid needs PRIVATE_OK for a private repository
    assert fake.requests == []
    server({KEY1: [(200, answer(), {})], KEY2: [(200, answer(), {})]}, env={**ENV, "LLM_ANTHROPIC_PUBLIC_ONLY": "true"})
    with pytest.raises(llm.Unavailable):
        complete(public=providers.Access(public=False))  # a private repository never goes to a public-only provider
    fake = server({KEY1: [(200, answer(), {})], KEY2: [(200, answer(), {})]}, env={**ENV, "LLM_ANTHROPIC_PRIVATE_OK": "true"})
    assert complete(public=providers.for_step(hybrid, "fix")) == "Here it is."  # the operator said it may
    with pytest.raises(llm.Unavailable):
        complete(public=hybrid)  # and reading still stays local


def test_the_engines_never_pick_it_only_app_llm_does(server):
    server({KEY1: [(200, answer(), {})], KEY2: [(200, answer(), {})]}, env={**ENV, "LLM_PROVIDERS": "anthropic,groq", "LLM_GROQ_API_KEY": "gsk_test_0123456789"})
    assert [p.provider for p in providers.chain().eligible("review", True)] == ["groq"]  # the gateway and containers speak OpenAI
    assert [p.provider for p in providers.chain(native=True).eligible("review", True)] == ["anthropic", "anthropic", "groq"]


def test_no_key_reaches_a_log(server, caplog):
    caplog.set_level(logging.DEBUG)
    server({KEY1: [(401, error("authentication_error", "invalid x-api-key"), {})], KEY2: [(500, error("api_error", "boom"), {})]})
    with pytest.raises(llm.Unavailable):
        complete(public=True)
    assert KEY1 not in caplog.text and KEY2 not in caplog.text
    assert "anthropic key 1" in caplog.text  # named by position only


def test_the_openai_compatible_providers_are_unchanged(monkeypatch):
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        return httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})

    monkeypatch.setattr(providers, "_env", lambda: {"LLM_PROVIDERS": "groq", "LLM_GROQ_API_KEY": "gsk_test_0123456789"})
    monkeypatch.setattr(llm, "transport", httpx.MockTransport(handler))
    providers.reset()
    assert complete(public=True) == "ok" and calls == ["/openai/v1/chat/completions"]
