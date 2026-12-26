"""The provider chain, the model gateway's failover, the key helper and the provider self-test.

Every provider is fake (an httpx mock transport): no test reaches a real endpoint or uses a real key."""

import json
import queue
import threading

import httpx
import pytest

from app import check_providers, gateway, providers, setup_keys
from app.providers import Chain, Provider

K_GROQ, K_GEM, K_OR = "gsk_test_groq_key_000111", "AIzaSy_test_gemini_key_222333", "sk-or-v1-test-openrouter-key-444555"


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def trio(**overrides) -> list[Provider]:
    return [
        Provider("groq", "https://api.groq.test/openai/v1", K_GROQ, "groq-model", **overrides.get("groq", {})),
        Provider("gemini", "https://gemini.test/v1beta/openai/", K_GEM, "gemini-model", **overrides.get("gemini", {})),
        Provider("openrouter", "https://openrouter.test/api/v1", K_OR, "or-model", **overrides.get("openrouter", {})),
    ]


@pytest.fixture(autouse=True)
def clean_state():
    providers.reset()
    yield
    providers.reset()


# ── Configuration ──────────────────────────────────────────────


def test_providers_load_in_order_from_the_environment(monkeypatch):
    env = {
        "LLM_PROVIDERS": "groq, gemini ,custom,empty",
        "LLM_GROQ_API_KEY": K_GROQ, "LLM_GROQ_API_BASE": "https://g.test/v1", "LLM_GROQ_MODEL": "m1", "LLM_GROQ_ROLES": "review",
        "LLM_GEMINI_API_KEY": K_GEM, "LLM_GEMINI_API_BASE": "https://gem.test/", "LLM_GEMINI_MODEL": "m2", "LLM_GEMINI_MAX_REQUEST_TOKENS": "900000",
        "LLM_CUSTOM_API_KEY": K_OR, "LLM_CUSTOM_API_BASE": "https://or.test/v1", "LLM_CUSTOM_MODEL": "",  # no model and no built-in default: not usable
        "LLM_EMPTY_API_KEY": "",
    }
    monkeypatch.setattr(providers, "_env", lambda: env)
    loaded = providers.load()
    assert [p.name for p in loaded] == ["groq", "gemini"]  # incomplete ones are left out, order kept
    assert loaded[0].roles == {"review"} and loaded[1].roles == {"review", "security"}
    assert loaded[1].max_request_tokens == 900_000 and loaded[0].max_request_tokens is None
    assert K_GROQ not in repr(loaded)  # a provider never prints its key


def test_the_single_llm_endpoint_is_the_only_provider_when_no_chain_is_configured(monkeypatch):
    monkeypatch.setattr(providers, "_env", lambda: {})
    monkeypatch.setattr(providers.settings, "llm_api_key", K_GROQ)
    monkeypatch.setattr(providers.settings, "llm_model", "legacy-model")
    only = providers.load()
    assert [(p.name, p.model, p.roles) for p in only] == [("default", "legacy-model", frozenset({"review", "security"}))]


# ── Choosing, cooling down, recovering ─────────────────────────


def test_failover_order_and_recovery():
    clock = Clock()
    chain = Chain(trio(), clock)
    first = chain.pick("review")
    assert first.name == "groq"
    chain.cool(first, "rate_limit", 60)
    assert chain.pick("review").name == "gemini"  # next in order while the first sits out
    chain.cool(chain.pick("review"), "outage", 30)
    assert chain.pick("review").name == "openrouter"
    chain.cool(chain.pick("review"), "auth")
    assert chain.pick("review") is None and chain.wait_for("review") == pytest.approx(30)  # all out: the soonest comes back in 30s
    clock.now += 31
    assert chain.pick("review").name == "gemini"  # recovered on its own
    clock.now += 40
    assert chain.pick("review").name == "groq"  # and the preferred one is back in front
    assert chain.pick("review", exclude={"groq"}).name == "gemini"


def test_roles_and_request_size_decide_who_is_eligible():
    chain = Chain(trio(groq={"roles": frozenset({"review"}), "max_request_tokens": 6_000}, gemini={"max_request_tokens": 500_000}))
    assert chain.pick("review", tokens=3_000).name == "groq"
    assert chain.pick("review", tokens=50_000).name == "gemini"  # too big for the first
    assert chain.pick("security", tokens=3_000).name == "gemini"  # the first has no security role
    assert [p.name for p in chain.eligible("security")] == ["gemini", "openrouter"]
    assert chain.pick("security", tokens=900_000).name == "openrouter"  # gemini's cap is 500k; openrouter has none
    chain.learn_cap(chain.providers[2], 60_000)  # an endpoint refused a request that big: never send it one again
    assert chain.pick("security", tokens=900_000) is None


def test_invalid_key_cools_down_for_long_and_rate_limit_for_the_configured_time(monkeypatch):
    clock = Clock()
    chain = Chain(trio(), clock)
    chain.cool(chain.providers[0], "auth")
    chain.cool(chain.providers[1], "rate_limit")
    assert chain.wait_for("review") == pytest.approx(providers.COOLDOWN_DEFAULT)
    monkeypatch.setattr(providers, "_env", lambda: {"LLM_COOLDOWN_SECONDS": "7"})
    chain.cool(chain.providers[2], "rate_limit")
    assert chain.wait_for("review") == pytest.approx(7)
    clock.now += 100
    assert chain.pick("review").name == "gemini" and chain.cooling(chain.providers[0])  # the rejected key is still out


def test_no_secret_or_name_leaks_through_chain_helpers():
    chain = Chain(trio())
    assert set(chain.secrets()) == {K_GROQ, K_GEM, K_OR}
    hidden = chain.hidden_names()
    assert "groq-model" in hidden and "api.groq.test" in hidden and not any(K_GROQ in h for h in hidden)


# ── The gateway: step-by-step failover ─────────────────────────


class Upstreams:
    """Fake endpoints keyed by the key they were called with. `plan[name]` lists the answers, last one repeats."""

    def __init__(self, plan: dict[str, list]):
        self.plan, self.calls = plan, []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        key = request.headers["authorization"].removeprefix("Bearer ")
        name = {K_GROQ: "groq", K_GEM: "gemini", K_OR: "openrouter"}[key]
        body = json.loads(request.content) if request.content else {}
        self.calls.append({"provider": name, "host": request.url.host, "model": body.get("model"), "tools": body.get("tools")})
        answers = self.plan[name]
        status, content, headers = answers[min(sum(c["provider"] == name for c in self.calls) - 1, len(answers) - 1)]
        return httpx.Response(status, content=content, headers=headers)


OK_STREAM = (200, b'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {"content-type": "text/event-stream"})


def through_gateway(providers_: list[Provider], plan: dict, body: dict | None = None, **kw):
    upstreams = Upstreams(plan)
    lines: queue.Queue = queue.Queue()
    stop = threading.Event()
    chain = Chain(providers_)
    with gateway.Gateway(lines, stop, chain=chain, interval=0, transport=httpx.MockTransport(upstreams), **kw) as gw:
        r = httpx.post(
            gw.base + "/chat/completions", headers={"Authorization": f"Bearer {gw.token}"}, timeout=30,
            json=body or {"model": "placeholder", "stream": True, "messages": [{"role": "user", "content": "scan"}]},
        )
    said = []
    while not lines.empty():
        said.append(lines.get())
    return r, gw, upstreams, said


def test_a_rate_limited_provider_hands_the_step_to_the_next_and_the_model_name_is_swapped():
    r, gw, up, said = through_gateway(trio(), {"groq": [(429, b'{"error":{"message":"rate limit"}}', {"retry-after": "30"})], "gemini": [OK_STREAM]})
    assert r.status_code == 200 and "hi" in r.text
    assert [(c["provider"], c["model"]) for c in up.calls] == [("groq", "groq-model"), ("gemini", "gemini-model")]  # the engine's placeholder never goes out
    assert gw.switches == 1 and gw.problem is None  # it recovered: no leftover trouble
    assert Chain(trio()).cooling(trio()[0])  # the first one now sits out
    text = " ".join(said).lower()
    assert "switching to another" in text and not any(n in text for n in ("groq", "gemini", "openrouter", K_GROQ))


def test_a_request_too_large_for_one_provider_goes_to_one_that_fits_and_is_remembered():
    too_big = (413, b'{"error":{"message":"Request too large ... tokens per minute (TPM): Limit 8000, Requested 53566"}}', {})
    r, gw, up, said = through_gateway(trio(), {"groq": [too_big], "gemini": [OK_STREAM]})
    assert r.status_code == 200 and [c["provider"] for c in up.calls] == ["groq", "gemini"]
    chain = Chain(trio())
    assert chain.cap(chain.providers[0]) == 8000 and chain.pick("security", tokens=20_000).name == "gemini"  # skipped from now on, not cooled
    assert not chain.cooling(chain.providers[0])


def test_a_rejected_key_fails_over_and_stays_out_until_restart():
    r, gw, up, _ = through_gateway(trio(), {"groq": [(401, b'{"error":{"message":"Invalid API Key"}}', {})], "gemini": [OK_STREAM]})
    assert r.status_code == 200 and [c["provider"] for c in up.calls] == ["groq", "gemini"]
    chain = Chain(trio())
    assert chain.dead(trio()[0]) and chain.cooling(trio()[0])  # out for the life of the process
    assert chain.wait_for("security") is None  # and never scheduled to come back


def test_an_outage_fails_over():
    r, gw, up, said = through_gateway(trio(), {"groq": [(503, b"down", {})], "gemini": [OK_STREAM]})
    assert r.status_code == 200 and [c["provider"] for c in up.calls] == ["groq", "gemini"]


def test_the_only_provider_too_small_gives_a_clear_413_and_the_numbers():
    too_big = (413, b'{"error":{"message":"Request too large ... tokens per minute (TPM): Limit 8000, Requested 53566"}}', {})
    r, gw, up, _ = through_gateway(trio()[:1], {"groq": [too_big]})
    assert r.status_code == 413 and gw.problem == "too_large" and gw.limits == {"limit": 8000, "requested": 53566}
    assert len(up.calls) == 1  # asked once, never again


def test_the_only_provider_with_a_bad_key_reports_it():
    r, gw, up, _ = through_gateway(trio()[:1], {"groq": [(401, b'{"error":{"message":"Invalid API Key"}}', {})]})
    assert r.status_code == 401 and gw.problem == "auth"


def test_with_nowhere_to_go_a_429_is_waited_out_with_backoff(monkeypatch):
    monkeypatch.setattr(gateway, "BACKOFF", (0, 0))
    r, gw, up, said = through_gateway(trio()[:1], {"groq": [(429, b'{"error":{"message":"slow down"}}', {}), (429, b"x", {}), OK_STREAM]})
    assert r.status_code == 200 and len(up.calls) == 3 and gw.rate_limited == 2
    assert "waiting 0s before retry 2 of 2" in " ".join(said)


def test_when_every_provider_is_busy_the_stage_gets_an_unavailable_answer():
    r, gw, up, _ = through_gateway(trio()[:2], {"groq": [(401, b"no", {})], "gemini": [(401, b"no", {})]})
    assert r.status_code in (401, 503) and gw.problem in ("auth", "unavailable")


def test_the_engine_never_sees_a_real_key_and_a_wrong_token_is_refused():
    upstreams = Upstreams({"groq": [OK_STREAM]})
    with gateway.Gateway(queue.Queue(), threading.Event(), chain=Chain(trio()[:1]), interval=0, transport=httpx.MockTransport(upstreams)) as gw:
        assert gw.token != K_GROQ and K_GROQ not in gw.base
        assert httpx.post(gw.base + "/chat/completions", headers={"Authorization": f"Bearer {K_GROQ}"}, json={}).status_code == 401  # the real key isn't the way in
        assert httpx.post(gw.base + "/chat/completions", json={}).status_code == 401


def test_tool_schemas_that_endpoints_reject_are_repaired():
    body = {"model": "p", "stream": True, "messages": [], "tools": [{"type": "function", "function": {"name": "list_mcps", "parameters": {"type": "object", "properties": {}, "required": []}}}]}
    _, _, up, _ = through_gateway(trio()[:1], {"groq": [OK_STREAM]}, body=body)
    assert "required" not in up.calls[0]["tools"][0]["function"]["parameters"]


# ── Key helper and self-test ───────────────────────────────────


def test_set_env_value_changes_only_its_own_line(tmp_path):
    f = tmp_path / ".env.local"
    f.write_bytes(b"# comment\r\nDATABASE_URL=postgres://x\r\nLLM_GROQ_API_KEY=\r\nOTHER=1\r\n")
    setup_keys.set_env_value(f, "LLM_GROQ_API_KEY", K_GROQ)
    setup_keys.set_env_value(f, "LLM_GEMINI_API_KEY", K_GEM)  # a new line is appended
    setup_keys.set_env_value(f, "LLM_GROQ_API_KEY", K_GROQ + "2")  # and a later change replaces, not duplicates
    assert f.read_bytes().decode() == f"# comment\r\nDATABASE_URL=postgres://x\r\nLLM_GROQ_API_KEY={K_GROQ}2\r\nOTHER=1\r\nLLM_GEMINI_API_KEY={K_GEM}\r\n"


def test_setup_keys_needs_a_terminal_and_never_prints_keys(monkeypatch, capsys, tmp_path):
    f = tmp_path / ".env.local"
    f.write_text("LLM_PROVIDERS=groq\n")
    answers = iter([K_GROQ, "the-model"])
    monkeypatch.setattr("sys.stdin", type("TTY", (), {"isatty": lambda self: True})())
    monkeypatch.setattr("getpass.getpass", lambda prompt="": next(answers))
    monkeypatch.setattr("builtins.input", lambda prompt="": next(answers))
    setup_keys.main(f)
    out = capsys.readouterr().out
    assert K_GROQ not in out
    text = f.read_text()
    assert f"LLM_GROQ_API_KEY={K_GROQ}" in text and "LLM_GROQ_MODEL=the-model" in text and "LLM_GROQ_API_BASE=https://api.groq.com/openai/v1" in text
    monkeypatch.setattr("sys.stdin", type("Pipe", (), {"isatty": lambda self: False})())
    with pytest.raises(SystemExit):
        setup_keys.main(f)


@pytest.mark.parametrize(
    ("status", "expected"),
    [(200, "OK"), (429, "rate-limited"), (401, "invalid-key"), (403, "invalid-key"), (503, "unreachable"), (404, "model-error")],
)
def test_check_providers_reports_only_a_status(status, expected):
    transport = httpx.MockTransport(lambda request: httpx.Response(status, json={"error": {"message": f"echo {K_GROQ}"}}))
    assert check_providers.check(trio()[0], transport) == expected


def test_check_providers_unreachable_and_output_has_no_keys(monkeypatch, capsys):
    def boom(request):
        raise httpx.ConnectError("no route")

    assert check_providers.check(trio()[0], httpx.MockTransport(boom)) == "unreachable"
    monkeypatch.setattr(providers, "load", lambda lane=None: trio())
    monkeypatch.setattr(check_providers, "check", lambda p, transport=None: "OK")
    monkeypatch.setattr(check_providers, "check_tools", lambda p, transport=None: "work")
    check_providers.main()
    out = capsys.readouterr().out
    assert "groq" in out and "gemini" in out and not any(k in out for k in (K_GROQ, K_GEM, K_OR))


# ── Endpoints that sign tool calls (reasoning models) ──────────


def test_an_endpoint_that_wants_tool_call_signatures_gets_them_back():
    asked = []
    signed = b'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_1","type":"function","function":{"name":"x","arguments":"{}"},"extra_content":{"google":{"thought_signature":"SIG-FROM-THE-ENDPOINT"}}}]}}]}\n\ndata: [DONE]\n\n'

    def endpoint(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        asked.append(body)
        calls = [c for m in body["messages"] if m.get("role") == "assistant" for c in m.get("tool_calls", [])]
        if not calls:
            return httpx.Response(200, content=signed, headers={"content-type": "text/event-stream"})
        if any("extra_content" not in c for c in calls):
            return httpx.Response(400, content=b'[{"error":{"code":400,"message":"Function call is missing a thought_signature in functionCall parts."}}]')
        return httpx.Response(200, content=OK_STREAM[1], headers={"content-type": "text/event-stream"})

    chain = Chain(trio()[:1])
    with gateway.Gateway(queue.Queue(), threading.Event(), chain=chain, interval=0, transport=httpx.MockTransport(endpoint)) as gw:
        post = lambda messages: httpx.post(gw.base + "/chat/completions", headers={"Authorization": f"Bearer {gw.token}"}, json={"model": "p", "stream": True, "messages": messages}, timeout=30)  # noqa: E731
        assert post([{"role": "user", "content": "scan"}]).status_code == 200  # the endpoint signs its tool call; the gateway keeps the signature
        history = [{"role": "user", "content": "scan"}, {"role": "assistant", "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "x", "arguments": "{}"}}]}, {"role": "tool", "tool_call_id": "call_1", "content": "ok"}]
        assert post(history).status_code == 200  # the engine's request had no signature: refused once, mended, accepted
        unknown = [history[0], {"role": "assistant", "tool_calls": [{"id": "call_2", "type": "function", "function": {"name": "x", "arguments": "{}"}}]}, history[2]]
        assert post(unknown).status_code == 200  # a call whose signature was never seen gets the stand-in
    sent = [[c["extra_content"] for m in b["messages"] if m.get("role") == "assistant" for c in m.get("tool_calls", []) if "extra_content" in c] for b in asked]
    assert sent[1] == [] and sent[2] == [{"google": {"thought_signature": "SIG-FROM-THE-ENDPOINT"}}]  # first try bare, retry carries the kept signature
    assert sent[-1] == [{"google": {"thought_signature": gateway.SIGNATURE_STANDIN}}] and gw.problem is None


def test_a_refused_request_the_gateway_cant_mend_is_reported_with_its_status():
    r, gw, up, _ = through_gateway(trio()[:1], {"groq": [(400, b'{"error":{"message":"bad tool schema"}}', {})]})
    assert r.status_code == 400 and gw.rejected == 400


def test_an_endpoint_that_answers_a_rejected_key_with_a_400_is_treated_as_a_rejected_key():
    body = (400, b'[{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}]', {})
    r, gw, up, _ = through_gateway(trio()[:1], {"groq": [body]})
    assert gw.problem == "auth" and gw.rejected is None
    providers.reset()  # the first run left that provider cooling down
    r, gw, up, _ = through_gateway(trio(), {"groq": [body], "gemini": [OK_STREAM]})
    assert r.status_code == 200 and [c["provider"] for c in up.calls] == ["groq", "gemini"]
    assert Chain(trio()).dead(trio()[0]) and Chain(trio()).wait_for("security") is None  # out for as long as a rejected key is: until restart
    from app import review

    assert review.classify(review.Batch(1, ["POST ...: 400 Bad Request: API key not valid. Please pass a valid API key."])) == "auth"


def test_gemini_thinks_only_when_asked_so_its_answers_are_not_cut_off(monkeypatch):
    base = "https://generativelanguage.googleapis.com/v1beta/openai/"
    env = {
        "LLM_PROVIDERS": "gem,gemthink",
        "LLM_GEM_API_KEY": K_GEM, "LLM_GEM_API_BASE": base, "LLM_GEM_MODEL": "gemini-x-flash",
        "LLM_GEMTHINK_API_KEY": K_GEM, "LLM_GEMTHINK_API_BASE": base, "LLM_GEMTHINK_MODEL": "gemini-x-flash", "LLM_GEMTHINK_THINKING_REVIEW": "on",
    }
    monkeypatch.setattr(providers, "_env", lambda: env)
    gem, think = providers.load()
    assert gem.body_extra("review") == gem.body_extra("security") == {"reasoning_effort": "none"}
    assert think.body_extra("review") == {} and think.body_extra("security") == {"reasoning_effort": "none"}
