"""The local model connection: which addresses count as local, the status service, Test connection, the concurrency cap and
that nothing a response or a log carries names the model or the server's address."""

import asyncio
import json
import logging
import threading
import time

import httpx
import pytest
from conftest import FRONT, sign_in
from fake_local import SECRET_KEY, SECRET_MODEL, FakeLocalServer

from app import llm, local_model, providers
from app.providers import Access, Provider


@pytest.fixture
def fake(monkeypatch):
    server = FakeLocalServer()
    server.use_env(monkeypatch)
    yield server
    server.stop()


@pytest.fixture
def no_local():
    return None


@pytest.fixture
def signed_in(client):
    return sign_in(client, "local-model")


@pytest.mark.parametrize("url", [
    "http://localhost:11434/v1", "http://127.0.0.1:1234/v1", "http://[::1]:8080/v1", "https://192.168.1.20/v1", "http://10.0.0.5:8000", "http://172.16.0.9/v1",
    "http://host.docker.internal:11434/v1", "http://models.localhost:9000/v1", "http://[::ffff:127.0.0.1]:1234/v1", "http://user:pw@127.0.0.1:1/v1",
])
def test_addresses_that_stay_on_this_machine_or_network_are_accepted(url):
    assert providers.base_allowed(url)


@pytest.mark.parametrize("url", [
    "https://api.example.com/v1", "http://8.8.8.8/v1", "http://[2001:4860:4860::8888]/v1", "http://[::ffff:8.8.8.8]/v1", "ftp://127.0.0.1/v1", "file:///etc/passwd", "127.0.0.1:1234",
    "http://169.254.169.254/latest", "http://0.0.0.0:1/v1", "http://localhost.example.com/v1", "http://127.0.0.1.nip.io/v1", "http://2130706433/v1", "", "http://",
])
def test_anything_public_or_not_http_is_refused(url):
    assert not providers.base_allowed(url)


def test_a_public_local_address_is_not_loaded_and_the_log_does_not_repeat_it(monkeypatch, caplog):
    monkeypatch.setattr(providers, "_env", lambda: {"LLM_LOCAL_MODEL": "m", "LLM_LOCAL_API_BASE": "https://user:hunter2@public.example.com/v1"})
    with caplog.at_level(logging.WARNING):
        assert [p for p in providers.load("scan") if p.local] == []
    assert "LLM_LOCAL_API_BASE is refused" in caplog.text
    assert "public.example.com" not in caplog.text and "hunter2" not in caplog.text


def test_a_password_in_the_address_counts_as_a_secret(monkeypatch):
    monkeypatch.setattr(providers, "_env", lambda: {"LLM_LOCAL_MODEL": "m", "LLM_LOCAL_API_BASE": "http://user:hunter2@127.0.0.1:1/v1"})
    assert "hunter2" in providers.Chain().secrets()
    assert "hunter2" not in repr(next(p for p in providers.load("scan") if p.local))


def test_status_when_nothing_is_set_up(no_local):
    assert local_model.status() == {"state": "not_configured", "latencyMs": None, "contextTier": None}


def test_status_of_a_server_that_is_down(fake):
    fake.stop()
    assert local_model.status(fresh=True) == {"state": "unreachable", "latencyMs": None, "contextTier": None}


def test_status_asks_the_model_list_and_never_runs_a_completion(fake):
    now = local_model.status(fresh=True)
    assert now["state"] == "connected" and isinstance(now["latencyMs"], int) and now["contextTier"] == "small"
    assert fake.paths == ["/v1/models"]


def test_status_is_remembered_for_a_moment_and_fresh_asks_again(fake):
    local_model.status(fresh=True)
    local_model.status()
    assert len(fake.paths) == 1
    local_model.status(fresh=True)
    assert len(fake.paths) == 2


@pytest.mark.parametrize(("tokens", "tier"), [(4096, "small"), (15_999, "small"), (16_000, "medium"), (53_999, "medium"), (54_000, "large"), (128_000, "large")])
def test_context_tiers(tokens, tier):
    assert local_model.tier(tokens) == tier


def test_the_context_comes_from_the_override_before_the_server(fake, monkeypatch):
    fake.context = 128_000
    assert local_model.status(fresh=True)["contextTier"] == "large"
    fake.use_env(monkeypatch, LLM_LOCAL_CONTEXT_TOKENS="20000")
    assert local_model.status(fresh=True)["contextTier"] == "medium"


def test_test_connection_reports_a_model_that_runs_tools(fake):
    assert local_model.test() == {"result": "works", "reason": None}
    assert local_model.tools_supported() is True and len(fake.completions) == 1  # one tiny request


def test_test_connection_reports_a_model_without_tools(fake):
    fake.tools = "ignored"
    assert local_model.test() == {"result": "works_without_tools", "reason": None}
    assert local_model.tools_supported() is False and local_model.chat_only()


def test_test_connection_asks_again_without_the_tool_when_the_server_refuses_it(fake):
    fake.tools = "refused"
    assert local_model.test() == {"result": "works_without_tools", "reason": None}
    assert len(fake.completions) == 2 and "tools" not in fake.completions[1]


@pytest.mark.parametrize(("mode", "reason"), [("down", "Local model not responding. Check that it is running."), ("404", "The configured model isn't loaded on the local model server."), ("malformed", "The local model's answer couldn't be read.")])
def test_test_connection_says_what_went_wrong_in_plain_words(fake, mode, reason):
    if mode == "down":
        fake.stop()
    else:
        fake.answer = mode
    out = local_model.test()
    assert out == {"result": "failed", "reason": reason}


def test_the_status_and_test_endpoints_never_name_the_model_or_the_address(fake, client, signed_in):
    assert client.get("/api/local-model/status?fresh=true").json()["state"] == "connected"
    assert client.post("/api/local-model/test", headers=FRONT).json()["result"] == "works"
    text = json.dumps([client.get("/api/local-model/status").json(), client.get("/scan-options").json(), client.get("/agent/tools").json(), client.get("/healthz/details").json()])
    for hidden in (SECRET_MODEL, SECRET_KEY, "127.0.0.1", str(fake.port)):
        assert hidden not in text


def test_the_endpoints_are_for_signed_in_users(client):
    assert client.get("/api/local-model/status").status_code == 401
    assert client.post("/api/local-model/test", headers=FRONT).status_code == 401


def test_a_test_from_another_origin_is_refused(fake, client, signed_in):
    assert client.post("/api/local-model/test", headers={"Origin": "https://evil.example"}).status_code == 403


def test_the_test_is_rate_limited(fake, client, signed_in):
    codes = [client.post("/api/local-model/test", headers=FRONT).status_code for _ in range(4)]
    assert codes[:3] == [200, 200, 200] and codes[3] == 429


def test_the_key_goes_in_the_header_and_nowhere_in_the_logs(fake, caplog):
    with caplog.at_level(logging.DEBUG):
        local_model.status(fresh=True)
        local_model.test()
    assert fake.auth == [f"Bearer {SECRET_KEY}"] * len(fake.auth) and fake.auth
    assert SECRET_KEY not in caplog.text


def test_requests_respect_the_concurrency_cap(fake, monkeypatch):
    fake.use_env(monkeypatch, LLM_LOCAL_MAX_CONCURRENCY="1")
    fake.delay = 0.15
    access = Access(public=False, mode="local")

    async def both():
        await asyncio.gather(*(llm.complete([{"role": "user", "content": "hi"}], public=access) for _ in range(3)))

    asyncio.run(both())
    assert fake.peak == 1 and len(fake.completions) == 3


def test_a_cap_of_two_lets_two_run(fake, monkeypatch):
    fake.use_env(monkeypatch, LLM_LOCAL_MAX_CONCURRENCY="2")
    local_model.forget()
    fake.delay = 0.3
    access = Access(public=False, mode="local")

    async def both():
        await asyncio.gather(*(llm.complete([{"role": "user", "content": "hi"}], public=access) for _ in range(2)))

    asyncio.run(both())
    assert fake.peak == 2


def test_a_cancelled_request_gives_its_slot_back(fake):
    async def run():
        async with local_model.aslot():
            waiting = asyncio.ensure_future(_take())
            await asyncio.sleep(0.1)
            waiting.cancel()
        async with local_model.aslot():
            return True

    async def _take():
        async with local_model.aslot():
            await asyncio.sleep(10)

    assert asyncio.run(asyncio.wait_for(run(), 5))


def test_a_thread_waiting_for_a_slot_stops_when_the_job_does(fake):
    stop = threading.Event()
    with local_model.slot():
        stop.set()
        with pytest.raises(httpx.ReadTimeout), local_model.slot(stop):
            pass


def test_a_slow_server_times_out_and_is_not_a_hang(fake, monkeypatch):
    fake.use_env(monkeypatch, LLM_LOCAL_TIMEOUT_SECONDS="1")
    fake.delay = 3
    started = time.monotonic()
    with pytest.raises(llm.Unavailable):
        asyncio.run(llm.complete([{"role": "user", "content": "hi"}], public=Access(public=False, mode="local")))
    assert time.monotonic() - started < 2.5


def test_the_answer_arrives_by_streaming(fake):
    assert asyncio.run(llm.complete([{"role": "user", "content": "hi"}], public=Access(public=False, mode="local"))) == "a local answer"
    assert fake.completions[0]["stream"] is True


def test_streamed_reasoning_is_not_kept(fake):
    fake.answer = "<think>private reasoning</think>the answer"
    assert asyncio.run(llm.complete([{"role": "user", "content": "hi"}], public=Access(public=False, mode="local"))) == "the answer"


def test_a_server_that_does_not_stream_still_answers(fake):
    fake.stream = False
    assert asyncio.run(llm.complete([{"role": "user", "content": "hi"}], public=Access(public=False, mode="local"))) == "a local answer"


def test_a_malformed_stream_is_unavailable_never_a_made_up_answer(fake):
    fake.answer = "malformed"
    with pytest.raises(llm.Unavailable):
        asyncio.run(llm.complete([{"role": "user", "content": "hi"}], public=Access(public=False, mode="local")))


def test_provider_repr_does_not_show_the_key():
    assert SECRET_KEY not in repr(Provider("local", "http://127.0.0.1:1/v1", SECRET_KEY, SECRET_MODEL, local=True))
