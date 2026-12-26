"""Following GitHub: the watcher (conditional requests, one poll shared by every tab, rate limits, no token anywhere), the sync that
moves the clone to the branch head with no scan, and what reads the commit on screen (findings, blame, Source Control).
GitHub is a fake with ETags, rate-limit headers and failures; the clone is faked; nothing reaches the network or a model."""

import asyncio
import json
import logging
import time
import uuid

import httpx
import pytest
from ai_helpers import SOURCE, TOKEN, build_world
from conftest import FRONT, sql
from test_freshness import SCANNED, FreshGitHub

from app import blame, clone, events, freshness, github, headsync, headwatch
from app.config import settings
from app.db import SessionLocal
from app.models import Repository, User

HEAD = "fff9999eee8888777766665555444433332222"
HEAD2 = "1111222233334444555566667777888899990000"


class Github(FreshGitHub):
    """FreshGitHub, plus GitHub's rate-limit numbers on every answer, a 304 included."""

    def __init__(self, head: str = SCANNED):
        super().__init__(head)
        self.remaining, self.limit, self.down = 4000, 5000, False

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if self.down:
            raise httpx.ConnectError("down")
        r = super().__call__(request)
        r.headers.setdefault("x-ratelimit-remaining", str(self.remaining))  # (a refusal already carries its own numbers)
        r.headers.setdefault("x-ratelimit-limit", str(self.limit))
        r.headers.setdefault("x-ratelimit-reset", str(int(time.time()) + 600))
        return r

    def branch_calls(self) -> list[tuple]:
        return [c for c in self.calls if c[0].endswith("/branches/main")]


@pytest.fixture
def gh(monkeypatch, tmp_path):
    fake = Github()
    monkeypatch.setattr(github, "transport", httpx.MockTransport(fake))
    for name in ("_heads", "_compares", "_limited"):
        monkeypatch.setattr(freshness, name, {})
    monkeypatch.setattr(settings, "clones_dir", tmp_path / "clones")
    monkeypatch.setattr(settings, "head_poll_seconds", 30.0)  # a watch asks once and then waits
    return fake


@pytest.fixture
def published(monkeypatch):
    seen: list[tuple[uuid.UUID, dict]] = []

    async def publish(user_id, event, redis=None):
        seen.append((user_id, event))

    monkeypatch.setattr(events, "publish", publish)
    return seen


@pytest.fixture(autouse=True)
def clean(client):
    yield
    client.portal.call(headwatch.stop_all)


def key_of(world, branch: str = "main") -> headwatch.Key:
    return (uuid.UUID(world.user_id), uuid.UUID(world.repo_id), branch)


def check(client, world) -> dict | None:
    return client.portal.call(headwatch.check, key_of(world))


# ── The pace ─────────────────────────────────────────────────────────────────


def test_the_pace_slows_below_a_tenth_of_the_limit_waits_for_the_reset_and_backs_off():
    assert headwatch.next_delay(4, 4000, 5000, None, 100, 0) == 4
    assert headwatch.next_delay(4, 499, 5000, None, 100, 0) == 16  # under 10 %: a quarter of the pace
    assert headwatch.next_delay(4, 500, 5000, None, 100, 0) == 4
    assert headwatch.next_delay(4, 0, 5000, 160.0, 100, 0.2) == 61  # at 0: nothing before the reset (jitter does not shorten it)
    assert headwatch.next_delay(4, None, None, 90.0, 100, 0) == 4  # a reset time already past is no reason to wait
    assert [headwatch.next_delay(4, None, None, None, 0, 0, n) for n in (0, 1, 2, 3, 4, 9)] == [4, 8, 16, 32, 64, 64]  # capped at 16 times
    assert headwatch.next_delay(4, None, None, None, 0, -0.2) == 3.2 and headwatch.next_delay(4, None, None, None, 0, 0.2) == 4.8
    assert headwatch.next_delay(0.5, None, None, None, 0, -0.2) == 1.0  # never faster than a second


def test_the_poll_interval_is_kept_between_2_and_30_seconds(monkeypatch):
    for asked, got in ((0.1, 2.0), (4, 4.0), (500, 30.0)):
        monkeypatch.setattr(settings, "head_poll_seconds", asked)
        assert headwatch.poll_seconds() == got


# ── One check ────────────────────────────────────────────────────────────────


def test_the_first_check_says_where_the_branch_is_and_an_unchanged_head_costs_a_304_and_says_nothing(client, tmp_path, gh, published):
    world = build_world(client, tmp_path)
    first = check(client, world)
    assert (first["state"], first["remote"], first["changed"], first["branch"]) == ("ok", SCANNED[:7], False, "main")
    assert len(published) == 1  # the baseline, once
    again = check(client, world)
    assert again["changed"] is False and len(published) == 1  # unchanged: nothing is pushed
    calls = gh.branch_calls()
    assert calls[0][1] is None and calls[1][1] == gh.etag()  # the second ask carries the ETag, so GitHub answers 304


def test_a_moved_head_is_one_event_with_the_new_commit(client, tmp_path, gh, published):
    world = build_world(client, tmp_path)
    check(client, world)
    gh.head = HEAD
    moved = check(client, world)
    assert (moved["changed"], moved["remote"], moved["state"]) == (True, HEAD[:7], "ok")
    assert published[-1][1] == moved and len(published) == 2
    assert check(client, world)["changed"] is False and len(published) == 2  # the same head is not announced twice
    assert published[0][0] == uuid.UUID(world.user_id)  # only to this user's channel


def test_a_rate_limit_is_said_with_its_reset_time_and_nothing_more_is_asked_until_then(client, tmp_path, gh, published):
    world = build_world(client, tmp_path)
    check(client, world)
    gh.limited = True
    limited = check(client, world)
    assert limited["state"] == "rate_limited" and limited["retryAt"] and limited["remote"] == SCANNED[:7]
    asked = len(gh.calls)
    assert check(client, world)["state"] == "rate_limited" and len(gh.calls) == asked  # no request is spent on a refusal
    assert sum(e["state"] == "rate_limited" for _, e in published) == 1  # said once, not every poll


def test_the_last_allowed_request_already_says_rate_limited(client, tmp_path, gh, published):
    world = build_world(client, tmp_path)
    gh.remaining = 0
    out = check(client, world)
    assert out["state"] == "rate_limited" and out["retryAt"]


def test_a_rejected_token_and_a_missing_branch_are_states_not_errors(client, tmp_path, gh, published):
    world = build_world(client, tmp_path)
    gh.reject_token = True
    assert check(client, world)["state"] == "reconnect"
    gh.reject_token = False
    gh.head, gh.private = SCANNED, True
    client.portal.call(sql, "update users set github_token_encrypted = null where id = :u", {"u": world.user_id})
    client.portal.call(sql, "update repositories set is_private = true where id = :r", {"r": world.repo_id})
    assert check(client, world)["state"] == "reconnect"  # a private repository with no token
    gh.down = True
    client.portal.call(sql, "update repositories set is_private = false where id = :r", {"r": world.repo_id})
    assert check(client, world)["state"] == "offline"


def test_recovery_is_announced_and_a_failure_slows_the_next_check(client, tmp_path, gh, published):
    world = build_world(client, tmp_path)
    check(client, world)
    gh.down = True
    assert check(client, world)["state"] == "offline"
    assert headwatch._last[key_of(world)].failures == 1
    gh.down = False
    assert check(client, world)["state"] == "ok" and headwatch._last[key_of(world)].failures == 0
    assert [e["state"] for _, e in published] == ["ok", "offline", "ok"]


def test_no_token_reaches_an_event_a_response_or_a_log(client, tmp_path, gh, published, caplog):
    world = build_world(client, tmp_path)
    with caplog.at_level(logging.DEBUG):
        check(client, world)
        gh.reject_token = True
        check(client, world)
        gh.reject_token = False
        gh.limited = True
        check(client, world)
        out = client.post(f"/repos/{world.repo_id}/head/check", headers=FRONT).json()
    assert TOKEN not in json.dumps([e for _, e in published]) + json.dumps(out) + caplog.text
    assert all(set(e) == {"type", "repoId", "branch", "remote", "displayed", "state", "retryAt", "changed"} for _, e in published)  # only what is meant to go


def test_a_check_for_a_repository_that_is_gone_says_nothing(client, tmp_path, gh, published):
    world = build_world(client, tmp_path)
    assert client.portal.call(headwatch.check, (uuid.UUID(world.user_id), uuid.uuid4(), "main")) is None


# ── Which tabs want which branch ─────────────────────────────────────────────


def watches(client, fn):
    async def go():
        return fn()

    return client.portal.call(go)


def test_one_task_serves_every_visible_tab_and_ends_when_none_is_left(client, tmp_path, gh, published, monkeypatch):
    world = build_world(client, tmp_path)
    asked: list = []

    async def counted(key):
        asked.append(key)

    monkeypatch.setattr(headwatch, "check", counted)
    uid, rid = uuid.UUID(world.user_id), uuid.UUID(world.repo_id)
    a, b = headwatch.Sock(uid), headwatch.Sock(uid)

    def two_tabs():
        headwatch.watch(a, rid, "main", True)
        headwatch.watch(b, rid, "main", True)
        return headwatch._watches[key_of(world)].task

    task = watches(client, two_tabs)
    time.sleep(0.2)
    assert len(asked) == 1 and len([w for w in headwatch._watches.values() if w.task]) == 1  # one poll for two tabs

    watches(client, lambda: headwatch.set_visible(a, False))
    assert not task.done() and headwatch._watches[key_of(world)].task is task  # b still shows it
    watches(client, lambda: headwatch.set_visible(b, False))
    time.sleep(0.1)
    assert headwatch._watches[key_of(world)].task is None and task.cancelled()  # nobody looks: nothing is asked
    seen = len(asked)
    time.sleep(0.2)
    assert len(asked) == seen

    watches(client, lambda: headwatch.set_visible(b, True))  # a tab comes back: one check at once, then the pace
    time.sleep(0.3)
    assert len(asked) == seen + 2  # the one immediate check, and the first check of the task that started again
    watches(client, lambda: (headwatch.drop(a), headwatch.drop(b)))
    time.sleep(0.1)
    assert key_of(world) not in headwatch._watches


def test_a_tab_that_moves_to_another_branch_leaves_the_first(client, tmp_path, gh, published, monkeypatch):
    world = build_world(client, tmp_path)

    async def idle(key):
        return None

    monkeypatch.setattr(headwatch, "check", idle)
    uid, rid = uuid.UUID(world.user_id), uuid.UUID(world.repo_id)
    sock = headwatch.Sock(uid)
    watches(client, lambda: headwatch.watch(sock, rid, "main", True))
    watches(client, lambda: headwatch.watch(sock, rid, "dev", True))
    time.sleep(0.1)
    assert key_of(world) not in headwatch._watches and headwatch._watches[key_of(world, "dev")].task is not None


def test_a_burst_checks_again_and_only_one_burst_runs_at_a_time(client, tmp_path, gh, published, monkeypatch):
    world = build_world(client, tmp_path)
    asked: list[float] = []
    monkeypatch.setattr(headwatch, "BURST", (0.05, 0.05, 0.05))

    async def counted(key):
        asked.append(time.monotonic())

    monkeypatch.setattr(headwatch, "check", counted)
    uid, rid = uuid.UUID(world.user_id), uuid.UUID(world.repo_id)
    watches(client, lambda: (headwatch.burst(uid, rid, "main"), headwatch.burst(uid, rid, "main")))
    time.sleep(0.5)
    assert len(asked) == 3  # three checks after the action, not six: the second request found one running


def test_the_queue_socket_takes_watch_visible_and_unwatch_and_ignores_the_rest(client, tmp_path, gh):
    world = build_world(client, tmp_path)
    foreign = build_world(client, tmp_path, who="someone-else")  # signs in as the other user: the cookie now belongs to them
    client.portal.call(sql, "select 1")
    # sign back in as the first user
    from conftest import sign_in

    sign_in(client, "fixer-again", gh_token=TOKEN, scopes="read:user,repo,user:email")
    with client.websocket_connect("/ws/queue", headers={"origin": settings.frontend_url}) as ws:
        assert ws.receive_json()["type"] == "snapshot"
        for junk in ("not json", "[]", json.dumps({"type": "watch"}), json.dumps({"type": "watch", "repoId": "nope", "branch": "main"}), json.dumps({"type": "watch", "repoId": world.repo_id, "branch": "main"}), json.dumps({"type": "watch", "repoId": foreign.repo_id, "branch": "main"})):
            ws.send_text(junk)  # nothing here is a repository this user owns
        time.sleep(0.3)
        assert not headwatch._watches


def test_a_tab_watches_its_own_repository_and_hears_the_baseline_and_then_the_move(client, tmp_path, gh):
    world = build_world(client, tmp_path)
    with client.websocket_connect("/ws/queue", headers={"origin": settings.frontend_url}) as ws:
        assert ws.receive_json()["type"] == "snapshot"
        ws.send_text(json.dumps({"type": "watch", "repoId": world.repo_id, "branch": "main", "visible": True}))
        heard = ws.receive_json()
        assert (heard["type"], heard["remote"], heard["changed"]) == ("head", SCANNED[:7], False)
        assert key_of(world) in headwatch._watches
        gh.head = HEAD
        client.post(f"/repos/{world.repo_id}/head/check", headers=FRONT)  # the pace is 30 s here: ask now, as a returning tab does
        moved = ws.receive_json()
        assert (moved["type"], moved["remote"], moved["changed"]) == ("head", HEAD[:7], True)
        ws.send_text(json.dumps({"type": "visible", "visible": False}))
        time.sleep(0.3)
        assert headwatch._watches[key_of(world)].task is None
        ws.send_text(json.dumps({"type": "unwatch"}))
    time.sleep(0.2)
    assert key_of(world) not in headwatch._watches  # the socket closed


# ── The sync ─────────────────────────────────────────────────────────────────


@pytest.fixture
def cloned(monkeypatch):
    """clone.checkout writes the new commit's files where the clone goes (and records what it was asked)."""
    calls: list[dict] = []
    files = {"app.py": SOURCE.replace("name", "label", 1)}

    def checkout(owner, name, branch, dest, token=None, stop=None, base_sha=None):
        calls.append({"owner": owner, "name": name, "branch": branch, "dest": dest, "token": token})
        dest.mkdir(parents=True, exist_ok=True)
        for path, text in files.items():
            (dest / path).write_text(text, newline="")
        return (calls and cloned.head, len(files), 1)

    cloned.head = HEAD
    monkeypatch.setattr(clone, "checkout", checkout)
    checkout.calls, checkout.files = calls, files
    return checkout


def sync(client, world) -> dict:
    r = client.post(f"/repos/{world.repo_id}/sync", headers=FRONT)
    assert r.status_code == 200, r.text
    return r.json()


def repo_row(client, world) -> dict:
    return next(r for r in client.get("/repos").json()["repos"] if r["id"] == world.repo_id)


def test_a_sync_moves_the_clone_to_the_head_without_a_scan_and_the_screen_shows_that_commit(client, tmp_path, gh, cloned, published):
    world = build_world(client, tmp_path)
    gh.head = HEAD
    gh.files = [{"filename": "app.py", "status": "modified"}, {"filename": "new.py", "status": "renamed", "previous_filename": "old.py"}]
    out = sync(client, world)
    assert (out["state"], out["sha"], out["previous"]) == ("synced", HEAD[:7], SCANNED[:7])
    assert out["changes"] == [{"path": "app.py", "status": "modified", "from": None}, {"path": "new.py", "status": "renamed", "from": "old.py"}] and out["truncated"] is False
    assert repo_row(client, world)["commit"] == HEAD[:7]  # what the chip and the status bar show
    assert "label" in client.get(f"/repos/{world.repo_id}/file", params={"path": "app.py"}).json()["content"]  # the files are the head's
    assert client.portal.call(sql, "select count(*) from scan_jobs where repository_id = :r", {"r": world.repo_id}) == 1  # no scan was queued
    assert [e["displayed"] for _, e in published if e.get("displayed")] == [HEAD[:7]]  # and the other tabs hear it
    assert cloned.calls[0]["token"] is None and cloned.calls[0]["branch"] == "main"  # a public repository is cloned without a token


def test_the_second_sync_finds_nothing_to_do_and_a_private_repository_is_cloned_with_the_token_only_inside(client, tmp_path, gh, cloned):
    world = build_world(client, tmp_path)
    gh.head = HEAD
    first = sync(client, world)
    again = sync(client, world)
    assert first["state"] == "synced" and again == {"state": "current", "sha": HEAD[:7], "changes": []}
    assert len(cloned.calls) == 1  # idempotent: the same commit is not cloned twice
    private = build_world(client, tmp_path, who="private-one", private=True)
    gh.head = HEAD2
    cloned.head = HEAD2
    out = sync(client, private)
    assert cloned.calls[-1]["token"] == TOKEN and TOKEN not in json.dumps(out)


def test_two_syncs_at_once_clone_once(client, tmp_path, gh, cloned):
    world = build_world(client, tmp_path)
    gh.head = HEAD

    async def both():
        async with SessionLocal() as a, SessionLocal() as b:
            ua, ub = await a.get(User, uuid.UUID(world.user_id)), await b.get(User, uuid.UUID(world.user_id))
            return await asyncio.gather(headsync.sync(uuid.UUID(world.repo_id), ua, a), headsync.sync(uuid.UUID(world.repo_id), ub, b))

    states = sorted(r["state"] for r in client.portal.call(both))
    assert states == ["current", "synced"] and len(cloned.calls) == 1


def test_nothing_is_moved_while_a_scan_runs(client, tmp_path, gh, cloned):
    world = build_world(client, tmp_path)
    gh.head = HEAD
    client.portal.call(sql, "insert into scan_jobs (id, repository_id, user_id, branch, status, engines) values (gen_random_uuid(), :r, :u, 'main', 'reviewing', '{review}')", {"r": world.repo_id, "u": world.user_id})
    assert sync(client, world)["state"] == "busy" and not cloned.calls
    assert repo_row(client, world)["commit"] == SCANNED[:7]


def test_every_way_github_can_fail_is_a_state_and_the_clone_stays_as_it_was(client, tmp_path, gh, cloned):
    world = build_world(client, tmp_path)
    gh.head = HEAD
    gh.limited = True
    limited = sync(client, world)
    assert limited["state"] == "rate_limited" and limited["retryAt"]
    gh.limited = False
    freshness._limited.clear()
    gh.reject_token = True
    assert sync(client, world)["state"] == "reconnect"
    gh.reject_token = False
    gh.down = True
    assert sync(client, world)["state"] == "offline"
    gh.down = False

    def broken(*a, **k):
        raise clone.CloneError("git said no")

    clone_checkout, clone.checkout = clone.checkout, broken
    failed = sync(client, world)
    clone.checkout = clone_checkout
    assert failed == {"state": "failed", "message": "git said no"}
    assert not cloned.calls and repo_row(client, world)["commit"] == SCANNED[:7]  # none of it moved the screen


def test_a_repository_that_was_never_scanned_cannot_be_synced_and_nobody_else_can_sync_it(client, tmp_path, gh, cloned):
    world = build_world(client, tmp_path)
    client.portal.call(sql, "delete from scan_jobs where repository_id = :r", {"r": world.repo_id})
    assert client.post(f"/repos/{world.repo_id}/sync", headers=FRONT).status_code == 409
    assert client.post(f"/repos/{uuid.uuid4()}/sync", headers=FRONT).status_code == 404
    assert client.post(f"/repos/{world.repo_id}/sync").status_code == 403  # same origin only


def test_a_compare_that_fails_still_syncs_and_says_the_changes_are_unknown(client, tmp_path, gh, cloned):
    world = build_world(client, tmp_path)
    gh.head = HEAD
    original = gh.__call__

    def no_compare(request):
        return httpx.Response(500, json={"message": "boom"}) if "/compare/" in request.url.path else original(request)

    gh.__class__.__call__, saved = (lambda self, request: no_compare(request)), gh.__class__.__call__
    try:
        out = sync(client, world)
    finally:
        gh.__class__.__call__ = saved
    assert out["state"] == "synced" and out["changes"] is None  # unknown: the app reads every open file again


def test_the_head_check_endpoint_answers_and_a_burst_is_scheduled(client, tmp_path, gh, published, monkeypatch):
    world = build_world(client, tmp_path)
    monkeypatch.setattr(headwatch, "BURST", (0.05, 0.05, 0.05))
    out = client.post(f"/repos/{world.repo_id}/head/check", json={"burst": True}, headers=FRONT).json()
    assert out["remote"] == SCANNED[:7] and out["state"] == "ok"
    time.sleep(0.4)
    assert len(gh.branch_calls()) == 4  # the check, and the three after the action


# ── What reads the commit on screen ──────────────────────────────────────────


def test_findings_are_marked_from_an_earlier_commit_only_where_their_file_changed(client, tmp_path, gh, cloned):
    world = build_world(client, tmp_path)
    before = client.get(f"/repos/{world.repo_id}/findings").json()
    assert "fromEarlierCommit" not in before["findings"][0] and before["meta"]["displayedCommit"] == SCANNED[:7]
    gh.head = HEAD
    gh.files = [{"filename": "other.py", "status": "modified"}]
    sync(client, world)
    after = client.get(f"/repos/{world.repo_id}/findings").json()
    assert after["findings"][0]["fromEarlierCommit"] is False and after["meta"]["displayedCommit"] == HEAD[:7] and after["meta"]["commit"] == SCANNED[:7]
    # The same finding when its file changed: marked. Evidence tiers are never touched.
    gh.files = [{"filename": "app.py", "status": "modified"}]
    freshness._compares.clear()
    changed = client.get(f"/repos/{world.repo_id}/findings").json()["findings"][0]
    assert changed["fromEarlierCommit"] is True and changed["evidence"] == before["findings"][0]["evidence"]


def test_when_github_cannot_say_what_changed_every_finding_is_marked_never_assumed_unchanged(client, tmp_path, gh, cloned):
    world = build_world(client, tmp_path)
    gh.head = HEAD
    gh.files = [{"filename": "other.py", "status": "modified"}]
    sync(client, world)
    freshness._compares.clear()
    gh.limited = True
    marked = client.get(f"/repos/{world.repo_id}/findings").json()["findings"]
    assert marked and all(f["fromEarlierCommit"] is True for f in marked)


def test_blame_and_line_history_read_the_commit_on_screen(client, tmp_path, gh, cloned):
    world = build_world(client, tmp_path)

    async def shown():
        async with SessionLocal() as db:
            return await blame._scanned(db, await db.get(Repository, uuid.UUID(world.repo_id)))

    assert client.portal.call(shown) == SCANNED
    gh.head = HEAD
    sync(client, world)
    assert client.portal.call(shown) == HEAD


def test_source_control_says_the_base_moved_and_keeps_what_the_developer_wrote(client, tmp_path, gh, cloned):
    world = build_world(client, tmp_path)
    mine = SOURCE + "\n# my edit\n"
    assert client.put(f"/repos/{world.repo_id}/working-copy/files", json={"path": "app.py", "content": mine}, headers=FRONT).status_code == 200
    before = client.get(f"/repos/{world.repo_id}/working-copy").json()
    assert before["baseChanged"] is False and before["changed"] == 1
    cloned.files["app.py"] = SOURCE  # the head has the same text: the edit stays a clean difference
    gh.head = HEAD
    sync(client, world)
    after = client.get(f"/repos/{world.repo_id}/working-copy").json()
    assert after["baseChanged"] is True and after["shownCommit"] == HEAD[:7] and after["baseCommit"] == SCANNED[:7]
    assert after["changed"] == 1 and after["files"][0]["path"] == "app.py"  # nothing dropped, nothing rebased
    assert client.get(f"/repos/{world.repo_id}/file", params={"path": "app.py"}).json()["content"] == mine  # and the editor still shows the edit
