"""The cloud provider profile end to end against a fake of the vendor's API (tests/fake_inception.py): the adapter, what each
role and effort sends, each documented error, a dead key among good ones, key redaction, lane shares, private repositories,
Local mode, the engine's gateway and the profile registry. No real endpoint is ever reached; the keys are made up."""

import asyncio
import json
import logging
import queue
import threading
from dataclasses import replace

import httpx
import pytest
from fake_inception import GOOD_KEY, FakeVendor

from app import allowance, check_providers, direct, llm, profiles, providers, usage
from app.gateway import Gateway
from app.profiles import PROFILES, Profile
from app.providers import Access, Chain, Gate

SECOND_KEY = "zz-fake-vendor-key-second-98765432"
BAD_KEY = "zz-rejected-qwertyuiopasdfghjk"
PUBLIC = Access(public=True)
PRIVATE = Access(public=False)


@pytest.fixture
def vendor(monkeypatch):
    server = FakeVendor(keys=(GOOD_KEY, SECOND_KEY))
    providers.reset()
    monkeypatch.setattr(llm, "transport", None)
    monkeypatch.setattr(llm, "BACKOFF_FIRST", 0.0)

    async def no_ledger():  # these tests set the lane counts themselves
        return None

    monkeypatch.setattr(allowance, "sync", no_ledger)
    monkeypatch.setattr(providers, "_env", lambda: settings_of(server))
    yield server
    server.close()
    providers.reset()


def settings_of(server: FakeVendor, **extra) -> dict[str, str]:
    return {"LLM_PROVIDERS": "inception", "LLM_INCEPTION_KEYS": GOOD_KEY, "LLM_INCEPTION_API_BASE": server.base, **extra}


def use(monkeypatch, server: FakeVendor, **extra) -> None:
    monkeypatch.setattr(providers, "_env", lambda: settings_of(server, **extra))


def ask(**kw) -> str:
    kw.setdefault("public", PUBLIC)
    return asyncio.run(llm.complete([{"role": "system", "content": "rules"}, {"role": "user", "content": "hi"}], **kw))


# ── The registry ──────────────────────────────────────────────────────────────


def test_the_built_in_profile_is_valid_and_is_not_approved_for_private_code():
    p = PROFILES["inception"]
    profiles.validate(p)
    assert p.private_ok is False and "streaming" in p.features
    assert p.temperature == (0.5, 1.0)


@pytest.mark.parametrize("change", [
    {"base": "http://not-https.example/v1"},
    {"models": {}},
    {"max_output": 2_000_000},
    {"temperature": (1.0, 0.5)},
    {"efforts": {"fast": "low"}},
    {"efforts": {**PROFILES["inception"].efforts, "fast": "warp"}},
    {"features": frozenset({"telepathy"})},
    {"max_concurrency": 0},
])
def test_a_wrong_profile_is_refused(change):
    with pytest.raises(ValueError):
        profiles.validate(replace(PROFILES["inception"], **change))


def test_settings_change_the_effort_and_a_word_the_endpoint_does_not_take_is_ignored(vendor, monkeypatch):
    use(monkeypatch, vendor, LLM_INCEPTION_EFFORT_VERIFY="medium", LLM_INCEPTION_EFFORT_FIX="warp")
    p = providers.load("scan")[0]
    assert dict(p.efforts)["verify"] == "medium" and dict(p.efforts)["fix"] == "high"


def test_the_private_flag_is_one_setting(vendor, monkeypatch):
    assert not Chain().eligible("review", PRIVATE)
    use(monkeypatch, vendor, LLM_INCEPTION_PRIVATE_OK="true")
    assert Chain().eligible("review", PRIVATE)


# ── What is sent ──────────────────────────────────────────────────────────────


def test_a_plain_answer_uses_the_configured_model_a_bearer_key_and_a_temperature_in_range(vendor):
    assert ask(temperature=0.1) == "fine"
    body = vendor.requests[0]
    assert body["model"] == "mercury-3" and body["temperature"] == 0.5 and body["reasoning_effort"] == "low"
    assert vendor.auth == [f"Bearer {GOOD_KEY}"]
    assert "diffusing" not in body


@pytest.mark.parametrize(("effort", "step", "word"), [
    ("fast", "read", "instant"), ("balanced", "read", "low"), ("thorough", "read", "high"),
    (None, "read", "low"), (None, "verify", "high"), (None, "fix", "high"), ("fast", "fix", "high"),
])
def test_the_routing_table(vendor, effort, step, word):
    token = providers.effort.set(effort)
    try:
        ask(public=providers.for_step(PUBLIC, step))
    finally:
        providers.effort.reset(token)
    assert vendor.requests[0]["reasoning_effort"] == word


def test_high_effort_leaves_room_for_reasoning_in_the_answer_limit(vendor):
    ask(public=providers.for_step(PUBLIC, "verify"), max_tokens=100)
    assert vendor.requests[0]["max_tokens"] > 100


def test_the_system_prompt_stays_first_so_the_vendors_cache_can_apply_and_cached_counts_are_measured(vendor):
    ask()
    assert vendor.requests[0]["messages"][0] == {"role": "system", "content": "rules"}
    health = providers.health_of("inception")
    assert health["promptTokens"] == 11 and health["cachedTokens"] == 4


def test_usage_is_counted_from_the_answer(vendor):
    spent: list[int] = []
    ask(spent=spent)
    assert spent == [18]


def test_structured_output_sends_the_schema(vendor):
    vendor.answer = '{"findings": []}'
    ask(schema=direct.FINDINGS_SCHEMA)
    sent = vendor.requests[0]["response_format"]
    assert sent["type"] == "json_schema" and sent["json_schema"]["name"] == "findings" and sent["json_schema"]["strict"] is True


def test_streaming_gives_each_piece_and_the_usage(vendor):
    vendor.answer = "one two three"
    pieces: list[str] = []
    spent: list[int] = []
    assert ask(on_text=pieces.append, spent=spent).strip() == "one two three"
    assert len(pieces) == 3 and spent == [18]
    assert vendor.requests[0]["stream"] is True and vendor.requests[0]["stream_options"] == {"include_usage": True}


def test_a_garbled_stream_line_is_skipped(vendor):
    vendor.script = ["garbled stream"]
    vendor.answer = "x"
    assert ask(on_text=lambda _: None) is not None


def test_a_tool_call_comes_back_as_one_protocol_step(vendor):
    vendor.answer = {"name": "read_file", "args": {"path": "a.py"}}
    tools = [{"type": "function", "function": {"name": "read_file", "parameters": {"type": "object"}}}]
    for kw in ({}, {"on_text": lambda _: None}):  # plain, then streamed
        step = json.loads(ask(tools=tools, **kw))
        assert step["action"] == {"tool": "read_file", "args": {"path": "a.py"}}
    assert vendor.requests[0]["tools"] == tools
    assert llm.NATIVE_NOTE in vendor.requests[0]["messages"][0]["content"]


def test_with_tools_offered_plain_text_is_the_final_answer_and_a_plan_call_is_a_plan(vendor):
    tools = [{"type": "function", "function": {"name": "x"}}]
    assert json.loads(ask(tools=tools))["final"] == "fine"
    vendor.answer = {"name": llm.PLAN_TOOL, "args": {"steps": ["a", "b"]}}
    assert json.loads(ask(tools=tools))["plan"] == ["a", "b"]


def test_a_provider_without_a_profile_is_sent_nothing_new(vendor, monkeypatch):
    monkeypatch.setattr(providers, "_env", lambda: {"LLM_PROVIDERS": "other", "LLM_OTHER_API_KEY": GOOD_KEY, "LLM_OTHER_API_BASE": vendor.base, "LLM_OTHER_MODEL": "m"})
    ask(temperature=0.1, tools=[{"type": "function", "function": {"name": "x"}}], schema=direct.FINDINGS_SCHEMA)
    body = vendor.requests[0]
    assert body["temperature"] == 0.1 and not {"tools", "response_format", "reasoning_effort"} & set(body)


# ── Errors ────────────────────────────────────────────────────────────────────


def test_a_429_backs_off_and_answers_and_lowers_the_pace(vendor):
    vendor.script = [429, 429]
    assert ask() == "fine"
    assert len(vendor.requests) == 3
    gate = providers._gate(providers.load("scan")[0])
    assert gate.lowered_until > gate.clock()


def test_retry_after_is_honoured_and_a_long_one_rests_the_key_at_once(vendor):
    vendor.script = [(429, "3600")]
    with pytest.raises(llm.Unavailable):
        ask()
    assert len(vendor.requests) == 1
    chain = Chain()
    assert chain.cooling(chain.providers[0])


@pytest.mark.parametrize("status", [500, 502, 503, 504])
def test_an_outage_is_asked_again_a_few_times(vendor, status):
    vendor.script = [status]
    assert ask() == "fine" and len(vendor.requests) == 2


def test_an_outage_that_stays_ends_honestly_after_a_few_tries(vendor):
    vendor.script = [503] * 20
    with pytest.raises(llm.Unavailable):
        ask()
    assert len(vendor.requests) == llm.RETRIES + 1


def test_context_too_long_is_trimmed_and_tried_once_and_says_so(vendor):
    vendor.script = [400]
    notes: list[str] = []
    long = "x" * 4000
    answer = asyncio.run(llm.complete([{"role": "system", "content": "rules"}, {"role": "user", "content": long}], public=PUBLIC, notes=notes))
    assert answer == "fine" and notes == [llm.TRIMMED]
    assert vendor.requests[0]["messages"][0]["content"] == vendor.requests[1]["messages"][0]["content"] == "rules"
    assert len(vendor.requests[1]["messages"][1]["content"]) < len(long)


def test_context_too_long_twice_stops(vendor):
    vendor.script = [400, 400]
    with pytest.raises(llm.Unavailable):
        ask()
    assert len(vendor.requests) == 2


def test_a_rejected_key_is_dead_never_retried_and_never_takes_the_others_down(vendor, monkeypatch):
    use(monkeypatch, vendor, LLM_INCEPTION_KEYS=f"{BAD_KEY},{GOOD_KEY}")
    assert ask() == "fine"
    assert len(vendor.requests) == 2
    assert vendor.auth == [f"Bearer {BAD_KEY}", f"Bearer {GOOD_KEY}"]
    assert ask() == "fine"
    assert len(vendor.requests) == 3  # the dead key was not asked again
    assert providers.health_of("inception")["errors"] == {"auth": 1}


def test_402_marks_the_whole_pool_out_with_no_retries_and_says_so(vendor, monkeypatch):
    use(monkeypatch, vendor, LLM_INCEPTION_KEYS=f"{GOOD_KEY},{SECOND_KEY}")
    vendor.script = [402]
    with pytest.raises(llm.LimitReached) as e:
        ask()
    assert e.value.message == providers.QUOTA_OUT
    assert len(vendor.requests) == 1
    assert Chain().unavailable_until("review", PUBLIC) == providers.QUOTA_OUT


def test_404_rests_the_key_as_a_configuration_problem(vendor):
    vendor.script = [404]
    with pytest.raises(llm.Unavailable):
        ask()
    assert len(vendor.requests) == 1
    chain = Chain(native=True)
    assert chain.cooling_reason(chain.providers[0]) == "model"


def test_a_malformed_answer_rests_the_key_and_is_never_shown(vendor):
    vendor.script = ["malformed"]
    with pytest.raises(llm.Unavailable):
        ask()


def test_a_slow_endpoint_times_out_and_rests(vendor):
    vendor.delay, vendor.script = 3, ["slow"]
    with pytest.raises(llm.Unavailable):
        ask(timeout=0.3)
    assert providers.health_of("inception")["errors"] == {"outage": 1}


def test_a_redirect_to_another_host_is_never_followed_and_the_key_never_goes_there(vendor):
    other = FakeVendor()
    try:
        vendor.script, vendor.redirect_to = ["redirect"], other.base + "/chat/completions"
        with pytest.raises(llm.Unavailable):
            ask()
        assert other.requests == [] and other.auth == []
    finally:
        other.close()


def test_the_gateway_does_not_follow_or_pass_on_a_redirect(vendor):
    other = FakeVendor()
    stop = threading.Event()
    try:
        vendor.script, vendor.redirect_to = ["redirect"], other.base + "/chat/completions"
        with Gateway(queue.Queue(), stop, public=PUBLIC, interval=0, role="review") as gateway:
            r = httpx.post(f"{gateway.base}/chat/completions", json={"messages": []}, headers={"Authorization": f"Bearer {gateway.token}"}, timeout=10)
        assert r.status_code >= 500 and "location" not in r.headers
        assert other.auth == []
    finally:
        other.close()


def test_the_gateway_says_when_the_quota_is_used_up(vendor):
    vendor.script = [402]
    stop = threading.Event()
    with Gateway(queue.Queue(), stop, public=PUBLIC, interval=0, role="review") as gateway:
        httpx.post(f"{gateway.base}/chat/completions", json={"messages": []}, headers={"Authorization": f"Bearer {gateway.token}"}, timeout=10)
    assert gateway.problem == "usage_limit" and providers.QUOTA_OUT in gateway.limit_message


# ── Pace ──────────────────────────────────────────────────────────────────────


def test_the_gate_caps_requests_at_once_and_per_minute_and_lowers_after_a_429():
    now = [0.0]
    gate = Gate(2, 3, 1000, clock=lambda: now[0])
    assert gate.enter(1) and gate.enter(1) and not gate.enter(1)  # two at once
    gate.leave()
    assert gate.enter(1) and not gate.enter(1)  # three in the minute
    gate.leave()
    now[0] = 61
    gate.leave()
    gate.lower(30)
    assert gate.enter(1) and not gate.enter(1)  # one at a time for now
    gate.leave()
    now[0] = 92
    assert gate.enter(900) and not gate.enter(200)  # input tokens per minute


def test_the_defaults_stay_well_under_the_published_limits():
    p = PROFILES["inception"]
    assert p.per_minute["requests"] * p.pace_percent // 100 < p.per_minute["requests"]
    assert p.pace_percent <= 50


def test_concurrency_never_passes_the_cap(vendor, monkeypatch):
    use(monkeypatch, vendor, LLM_INCEPTION_MAX_CONCURRENCY="2")
    vendor.delay, vendor.script = 0.1, ["slow"] * 6

    async def many():
        await asyncio.gather(*(llm.complete([{"role": "user", "content": "x"}], public=PUBLIC) for _ in range(6)))

    asyncio.run(many())
    assert vendor.peak <= 2


# ── Keys never leave ──────────────────────────────────────────────────────────


def test_no_key_appears_in_any_log_exception_or_representation(vendor, monkeypatch, caplog):
    use(monkeypatch, vendor, LLM_INCEPTION_KEYS=f"{BAD_KEY},{GOOD_KEY}")
    caplog.set_level(logging.DEBUG)
    seen: list[str] = []
    for script in ([401], [429] * 9, [503] * 9, [402], [404], [400, 400], ["malformed"]):
        vendor.script = list(script)
        providers.reset()
        try:
            seen.append(ask())
        except Exception as e:  # noqa: BLE001
            seen += [repr(e), str(e)]
    p = providers.load("scan")[0]
    seen += [repr(p), str(p), caplog.text]
    text = "\n".join(seen)
    for key in (GOOD_KEY, BAD_KEY):
        assert key not in text and key[:14] not in text and key[-8:] not in text


def test_check_providers_prints_states_only(vendor, capsys):
    check_providers.main([])
    out = capsys.readouterr().out
    assert "OK" in out and GOOD_KEY not in out and "tool calls" in out


# ── Lanes ─────────────────────────────────────────────────────────────────────


def shares(**extra) -> dict[str, str]:
    return {"LLM_INCEPTION_TOKEN_ALLOWANCE": "1000", "LLM_INCEPTION_SHARE_ASSISTANT": "80", "LLM_INCEPTION_SHARE_SCAN": "20", "LLM_INCEPTION_WARN_PERCENT": "80", "LLM_INCEPTION_STOP_PERCENT": "95", **extra}


def in_lane(name: str, **kw) -> str:
    token = providers.lane.set(name)
    try:
        return ask(**kw)
    finally:
        providers.lane.reset(token)


def test_each_lane_stops_at_its_own_line_and_never_takes_from_the_other(vendor, monkeypatch):
    use(monkeypatch, vendor, **shares())
    providers.set_lane_used({("inception", "scan"): 190})  # 95 % of 20 %
    with pytest.raises(llm.LimitReached) as e:
        in_lane("scan")
    assert e.value.message == "Scanning allowance is used up"
    assert vendor.requests == []
    assert in_lane("assistant", max_tokens=10) == "fine"
    providers.set_lane_used({("inception", "scan"): 0, ("inception", "assistant"): 760})
    with pytest.raises(llm.LimitReached) as e:
        in_lane("assistant")
    assert e.value.message == "Assistant allowance is used up"
    assert in_lane("scan", max_tokens=10) == "fine"


def test_a_lane_just_under_its_line_still_runs(vendor, monkeypatch):
    use(monkeypatch, vendor, **shares())
    providers.set_lane_used({("inception", "assistant"): 100})
    assert in_lane("assistant", max_tokens=10) == "fine"


def test_borrowing_is_off_by_default_and_uses_only_idle_share_when_on(vendor, monkeypatch):
    use(monkeypatch, vendor, **shares(LLM_INCEPTION_SHARE_BORROW="true"))
    providers.set_lane_used({("inception", "assistant"): 760})
    assert in_lane("assistant", max_tokens=10) == "fine"
    providers.set_lane_used({("inception", "assistant"): 760, ("inception", "scan"): 190})
    with pytest.raises(llm.LimitReached):
        in_lane("assistant", max_tokens=10)


def test_a_fix_proposed_from_the_chat_draws_on_the_scan_lane(vendor, monkeypatch):
    use(monkeypatch, vendor, **shares())
    token = providers.allowance_lane.set("scan")
    try:
        in_lane("assistant", max_tokens=10)
    finally:
        providers.allowance_lane.reset(token)
    assert providers.lane_used("inception", "scan") == 18 and providers.lane_used("inception", "assistant") == 0


def test_spending_is_recorded_per_provider_and_lane_even_with_no_account(vendor, monkeypatch):
    use(monkeypatch, vendor, **shares())
    providers.take_ledger()

    async def kept() -> None:  # the rows stay for this test to read
        return None

    monkeypatch.setattr(usage, "flush", kept)
    in_lane("assistant", max_tokens=10)
    rows = providers.take_ledger()
    assert [(who, lane, n, name) for who, lane, _, n, name in rows] == [(None, "assistant", 18, "inception")]


def test_shares_that_add_up_to_more_than_all_of_it_stop_spending_instead_of_overspending(vendor, monkeypatch):
    use(monkeypatch, vendor, **shares(LLM_INCEPTION_SHARE_SCAN="90"))
    with pytest.raises(llm.LimitReached):
        in_lane("assistant")


def test_a_scan_is_refused_up_front_below_its_estimate_and_the_security_engine_estimate_is_the_largest(vendor, monkeypatch):
    use(monkeypatch, vendor, **shares(LLM_INCEPTION_TOKEN_ALLOWANCE=str(10_000_000)))
    assert allowance.scan_estimate(["review", "security"]) > allowance.scan_estimate(["review"])
    assert asyncio.run(allowance.refuse_scan(PUBLIC, ["review"])) is None
    assert asyncio.run(allowance.refuse_scan(PUBLIC, ["review", "security"])) == "Scanning allowance is used up"


def test_status_gives_lanes_and_health_with_no_name_key_or_address(vendor, monkeypatch):
    use(monkeypatch, vendor, **shares())
    providers.set_lane_used({("inception", "assistant"): 640, ("inception", "scan"): 190})
    in_lane("assistant", max_tokens=10)
    out = asyncio.run(allowance.status())
    lanes = {x["lane"]: x for x in out["lanes"]}
    assert lanes["assistant"]["state"] == "warning" and 80.0 <= lanes["assistant"]["percentUsed"] < 83
    assert lanes["scan"]["state"] == "stopped"
    text = json.dumps(out)
    for word in ("inception", "mercury", GOOD_KEY, "127.0.0.1"):
        assert word not in text
    assert out["providers"][0]["label"] == "Cloud provider 1" and out["providers"][0]["state"] == "ok"


# ── Privacy ───────────────────────────────────────────────────────────────────


def test_a_private_repository_in_cloud_mode_sends_nothing_and_says_why(vendor):
    with pytest.raises(llm.Unavailable):
        ask(public=PRIVATE)
    assert vendor.requests == []
    assert providers.unavailable("review", PRIVATE) == providers.PRIVATE_NEEDS_APPROVAL


def test_a_fallback_for_private_code_uses_only_approved_providers(vendor, monkeypatch):
    monkeypatch.setattr(providers, "_env", lambda: {
        **settings_of(vendor), "LLM_PROVIDERS": "inception,ok", "LLM_OK_API_KEY": SECOND_KEY, "LLM_OK_API_BASE": vendor.base, "LLM_OK_MODEL": "approved", "LLM_OK_PRIVATE_OK": "true",
    })
    assert [p.provider for p in Chain().eligible("review", PRIVATE)] == ["ok"]
    assert [p.provider for p in Chain().eligible("review", PUBLIC)] == ["inception", "ok"]


def test_local_mode_never_uses_the_provider(vendor):
    assert Chain().eligible("review", Access(public=True, mode="local")) == []
    with pytest.raises(llm.Unavailable):
        ask(public=Access(public=True, mode="local"))
    assert vendor.requests == []


def test_a_gateway_job_gets_a_throwaway_token_and_the_real_key_stays_outside(vendor):
    stop = threading.Event()
    with Gateway(queue.Queue(), stop, public=PUBLIC, interval=0, role="review") as gateway:
        assert GOOD_KEY not in gateway.token and GOOD_KEY not in gateway.base
        r = httpx.post(f"{gateway.base}/chat/completions", json={"messages": [{"role": "user", "content": "x"}], "temperature": 0}, headers={"Authorization": f"Bearer {gateway.token}"}, timeout=10)
    assert r.status_code == 200 and vendor.auth == [f"Bearer {GOOD_KEY}"]
    assert vendor.requests[0]["temperature"] == 0.5 and vendor.requests[0]["reasoning_effort"] == "low"
    assert GOOD_KEY not in r.text


def test_profile_is_hashable_with_its_provider():
    assert hash(PROFILES["inception"]) and isinstance(PROFILES["inception"], Profile)
