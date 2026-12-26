"""The central limiter, on a fake Redis and a fake clock: every budget, the 429, spoofed addresses, and failing closed."""

import time
import uuid
from types import SimpleNamespace

import pytest
from conftest import FRONT, sign_in
from fastapi import HTTPException

from app import events, killswitch, limits, ratelimit
from app.config import settings
from app.main import app  # noqa: F401 - the routes under test


class FakePipe:
    def __init__(self, redis):
        self.redis, self.calls = redis, []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def __getattr__(self, name):
        def queue(*args, **kwargs):
            self.calls.append((name, args, kwargs))

        return queue

    async def execute(self):
        return [getattr(self.redis, f"do_{n}")(*a, **k) for n, a, k in self.calls]


class FakeRedis:
    """Sorted sets only: what the limiter uses."""

    def __init__(self, broken: bool = False):
        self.sets: dict[str, dict[str, float]] = {}
        self.broken = broken

    def pipeline(self, transaction: bool = True):
        if self.broken:
            raise ConnectionError("down")
        return FakePipe(self)

    def do_zremrangebyscore(self, key, low, high):
        s = self.sets.setdefault(key, {})
        for m in [m for m, v in s.items() if low <= v <= high]:
            del s[m]

    def do_zadd(self, key, mapping):
        self.sets.setdefault(key, {}).update(mapping)

    def do_zcard(self, key):
        return len(self.sets.get(key, {}))

    def do_zrange(self, key, start, end, withscores=False):
        return sorted(((m, v) for m, v in self.sets.get(key, {}).items()), key=lambda x: x[1])[start : end + 1]

    def do_expire(self, key, seconds):
        return True

    async def zrem(self, key, member):
        self.sets.get(key, {}).pop(member, None)

    async def zremrangebyscore(self, *a):
        self.do_zremrangebyscore(*a)

    async def zcard(self, key):
        return self.do_zcard(key)

    async def zadd(self, key, mapping):
        self.do_zadd(key, mapping)

    async def expire(self, key, seconds):
        return True


class Clock:
    def __init__(self):
        self.t = 1_000_000.0

    def __call__(self):
        return self.t


def run(coro):
    import asyncio

    return asyncio.run(coro)


@pytest.mark.parametrize("name", sorted(ratelimit.BUDGETS))
def test_each_budget_allows_its_limit_then_says_how_long_to_wait(name):
    budget, redis, clock = ratelimit.BUDGETS[name], FakeRedis(), Clock()

    async def go():
        for i in range(budget.per_address):
            assert await ratelimit.check(redis, name, None, "198.51.100.1", clock) is None, i
            clock.t += 0.001
        wait = await ratelimit.check(redis, name, None, "198.51.100.1", clock)
        assert wait is not None and 1 <= wait <= budget.window + 1
        assert await ratelimit.check(redis, name, None, "198.51.100.2", clock) is None  # someone else is not affected
        clock.t += budget.window + 1  # the window has slid past all of it
        assert await ratelimit.check(redis, name, None, "198.51.100.1", clock) is None

    run(go())


@pytest.mark.parametrize("name", [n for n, b in sorted(ratelimit.BUDGETS.items()) if b.per_session])
def test_a_session_has_its_own_smaller_budget_across_addresses(name):
    budget, redis, clock = ratelimit.BUDGETS[name], FakeRedis(), Clock()

    async def go():
        for i in range(budget.per_session):
            assert await ratelimit.check(redis, name, "session-1", f"198.51.100.{i % 200}", clock) is None
        assert await ratelimit.check(redis, name, "session-1", "203.0.113.9", clock) is not None

    run(go())


def test_a_new_cookie_each_time_doesnt_escape_the_address_budget():
    budget, redis, clock = ratelimit.BUDGETS["write"], FakeRedis(), Clock()

    async def go():
        for i in range(budget.per_address):
            assert await ratelimit.check(redis, "write", f"cookie-{i}", "198.51.100.1", clock) is None
        assert await ratelimit.check(redis, "write", "cookie-new", "198.51.100.1", clock) is not None

    run(go())


@pytest.mark.parametrize(
    ("method", "path", "name"),
    [
        ("GET", "/auth/github/login", "auth"), ("GET", "/auth/google/callback", "auth"), ("GET", "/repos", "read"), ("POST", "/repos/preview", "preview"),
        ("POST", "/repos", "scan"), ("POST", "/scans", "scan"), ("POST", f"/repos/{'0' * 8}-0000-0000-0000-{'0' * 12}/rescan", "scan"),
        ("POST", f"/agent/sessions/{'0' * 8}-0000-0000-0000-{'0' * 12}/messages", "assistant"), ("POST", f"/findings/{'0' * 8}-0000-0000-0000-{'0' * 12}/fix", "assistant"),
        ("GET", "/account/export", "export"), ("POST", "/feedback", "feedback"), ("POST", f"/repos/{'0' * 8}-0000-0000-0000-{'0' * 12}/sync", "sync"),
        ("POST", f"/repos/{'0' * 8}-0000-0000-0000-{'0' * 12}/search", "search"), ("DELETE", "/account", "write"),
    ],
)
def test_requests_land_in_the_right_budget(method, path, name):
    assert ratelimit.bucket_of(method, path) == name


def test_x_forwarded_for_counts_only_from_the_configured_proxy(monkeypatch):
    monkeypatch.setattr(settings, "trusted_proxies", "")
    assert ratelimit.client_address("203.0.113.5", "1.2.3.4") == "203.0.113.5"  # a client can't choose its address
    monkeypatch.setattr(settings, "trusted_proxies", "10.0.0.0/8, 127.0.0.1")
    assert ratelimit.client_address("203.0.113.5", "1.2.3.4") == "203.0.113.5"  # not from the proxy
    assert ratelimit.client_address("10.0.0.2", "1.2.3.4") == "1.2.3.4"
    assert ratelimit.client_address("10.0.0.2", "6.6.6.6, 1.2.3.4") == "1.2.3.4"  # the rightmost one the proxy added, not what the client sent first
    assert ratelimit.client_address("10.0.0.2", "1.2.3.4, 10.0.0.9") == "1.2.3.4"
    assert ratelimit.client_address("10.0.0.2", "not-an-address") == "10.0.0.2"


def on(monkeypatch, redis):
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setattr(ratelimit, "events", SimpleNamespace(client=redis))


def test_the_middleware_answers_429_with_retry_after_and_no_internals(client, monkeypatch):
    on(monkeypatch, FakeRedis())
    monkeypatch.setitem(ratelimit.BUDGETS, "read", ratelimit.Budget(3, 3, protected=False))
    sign_in(client, "rl-one")
    assert [client.get("/repos").status_code for _ in range(3)] == [200, 200, 200]
    r = client.get("/repos")
    assert r.status_code == 429 and int(r.headers["retry-after"]) >= 1
    assert r.json() == {"detail": ratelimit.BUSY}
    assert r.headers["x-content-type-options"] == "nosniff"  # refusals carry the security headers
    assert client.get("/healthz").status_code == 200  # never limited


def test_the_limiter_works_on_a_real_redis_connection(client, monkeypatch):
    """The fake above can't show what a real connection does: a check must outlast a first connect, and must leave the client usable."""
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setitem(ratelimit.BUDGETS, "preview", ratelimit.Budget(2, 2))
    monkeypatch.setitem(ratelimit.BUDGETS, "read", ratelimit.Budget(1000, 1000, protected=False))
    sign_in(client, f"rl-real-{uuid.uuid4().hex[:8]}")

    async def clean():
        keys = await events.client.keys("cv:rl:preview:*")
        if keys:
            await events.client.delete(*keys)

    client.portal.call(clean)
    assert client.get("/repos").status_code == 200
    codes = [client.post("/repos/preview", json={"url": "not a url"}, headers=FRONT).status_code for _ in range(3)]
    assert codes == [422, 422, 429]
    client.portal.call(clean)


def test_spoofing_x_forwarded_for_doesnt_reset_the_budget(client, monkeypatch):
    on(monkeypatch, FakeRedis())
    monkeypatch.setitem(ratelimit.BUDGETS, "auth", ratelimit.Budget(0, 2))
    monkeypatch.setattr(settings, "github_client_id", "")
    codes = [client.get("/auth/github/login", headers={"x-forwarded-for": f"9.9.9.{i}"}, follow_redirects=False).status_code for i in range(3)]
    assert codes == [302, 302, 429]


def test_when_redis_is_down_protected_requests_are_refused_and_reads_go_on(client, monkeypatch):
    on(monkeypatch, FakeRedis(broken=True))
    sign_in(client, "rl-down")
    assert client.get("/repos").status_code == 200  # a plain read
    r = client.post("/repos/preview", json={"url": "github.com/octo/tiny"}, headers=FRONT)
    assert r.status_code == 503 and r.json() == {"detail": ratelimit.DOWN} and r.headers["retry-after"]
    assert client.get("/auth/github/login", follow_redirects=False).status_code == 503


def test_a_missing_redis_client_fails_closed_too(client, monkeypatch):
    on(monkeypatch, None)
    assert client.post("/feedback", json={}, headers=FRONT).status_code == 503


def test_the_per_account_limit_fails_closed(monkeypatch):
    on(monkeypatch, FakeRedis(broken=True))
    with pytest.raises(HTTPException) as e:
        run(ratelimit.limit("00000000-0000-0000-0000-000000000000", "ai", 5))
    assert e.value.status_code == 503


def test_live_sockets_have_a_maximum_per_account_and_per_address():
    redis, clock = FakeRedis(), Clock()

    async def go():
        slots = [await ratelimit.socket_slot(redis, "u1", "198.51.100.1", clock) for _ in range(ratelimit.MAX_SOCKETS_PER_USER)]
        assert all(slots)
        assert await ratelimit.socket_slot(redis, "u1", "198.51.100.1", clock) is None
        await ratelimit.release_slot(redis, "u1", "198.51.100.1", slots[0])
        assert await ratelimit.socket_slot(redis, "u1", "198.51.100.1", clock)
        for i in range(ratelimit.MAX_SOCKETS_PER_ADDRESS - ratelimit.MAX_SOCKETS_PER_USER):
            assert await ratelimit.socket_slot(redis, f"u{i + 2}", "198.51.100.1", clock)
        assert await ratelimit.socket_slot(redis, "someone-else", "198.51.100.1", clock) is None  # the address is full
        clock.t += ratelimit.SOCKET_LEASE + 1  # a dead process's slots lapse
        assert await ratelimit.socket_slot(redis, "u1", "198.51.100.1", clock)

    run(go())


def test_an_outage_of_the_usage_counter_refuses_the_model_call(monkeypatch):
    class Broken:
        def begin(self):
            raise OSError("database down")

        connect = begin

    monkeypatch.setattr(limits, "_engine", Broken())
    uid = "00000000-0000-0000-0000-000000000001"
    with pytest.raises(limits.Exhausted) as e:
        run(limits.reserve(uid, "assistant", 100))
    assert isinstance(e.value, limits.Unverifiable) and str(e.value) == limits.UNVERIFIABLE
    assert run(limits.blocked(uid, "scan")) == limits.UNVERIFIABLE


def test_the_kill_switch_reads_as_engaged_when_it_cant_be_read(monkeypatch):
    monkeypatch.setattr(settings, "kill_switch", False)
    with monkeypatch.context() as m:
        m.setattr(settings, "redis_url", "redis://127.0.0.1:1/0")
        started = time.monotonic()
        assert killswitch.engaged_sync() is True and run(killswitch.engaged()) is True and time.monotonic() - started < 20


def test_the_kill_switch_is_off_when_read_from_another_event_loop(client):
    """A scan runs on its own loop, beside the API's. Reading the switch there must not look like an outage (which reads as engaged)."""
    assert client.portal.call(killswitch.engaged) is False  # on the API's loop
    assert run(killswitch.engaged()) is False  # on another one, as the worker's scans are
