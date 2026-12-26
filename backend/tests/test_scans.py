"""The scan queue — worker pipeline, live WebSocket streams, cancel, re-scan, remove,
cross-user isolation, worker restart recovery, and private-repo tokens.

GitHub and the clone are faked; the database, Redis pub/sub and RQ are real (on a test queue)."""

import asyncio
import subprocess
import threading
import time
import uuid
from pathlib import Path

import pytest
from conftest import FRONT, PUBLIC, github_mock, sign_in, sql
from starlette.websockets import WebSocketDisconnect

from app import clone, events, github, pipeline, worker
from app.config import settings

TOKEN = "gho_private_test_token_123456"
CONFIRM = {**FRONT, "X-Confirm-Delete": "octo/tiny"}  # what the Remove dialog sends


@pytest.fixture
def repo(client, monkeypatch):
    """Signs in, fakes GitHub + clone, adds octo/tiny. Returns (repo, job) from POST /repos."""
    sign_in(client, "scanner", provider="github", gh_token=TOKEN, scopes="read:user,repo,user:email")
    private = {**PUBLIC, "name": "mine", "private": True, "permissions": {"push": True, "admin": True}}
    transport, _ = github_mock({"/repos/octo/tiny": (200, PUBLIC, {}), "/repos/octo/mine": (200, private, {})})
    monkeypatch.setattr(github, "transport", transport)
    seen = []

    def fake_checkout(owner, name, branch, dest: Path, token=None, stop=None, base_sha=None):
        seen.append({"name": name, "token": token})
        dest.mkdir(parents=True)
        (dest / "app.py").write_text("print('hi')\n")
        return "abcdef0123456789", 1, 12

    monkeypatch.setattr(clone, "checkout", fake_checkout)
    client.checkouts = seen
    r = client.post("/repos", json={"owner": "octo", "name": "tiny", "branch": "main", "consent": True, "source": "pasted", "engines": ["review", "security"]}, headers=FRONT)
    assert r.status_code == 201, r.text
    return r.json()["repo"], r.json()["job"]


def in_thread(job_id: str) -> threading.Thread:
    t = threading.Thread(target=pipeline.run_scan, args=(job_id,))
    t.start()
    return t


def hold_in_review(monkeypatch) -> None:
    """Keep a scan in "reviewing" until it is stopped. With no provider the stage is skipped within milliseconds, too fast to poll for."""
    real = pipeline.review_stage

    async def held(run, job, root, span, *args, **kwargs):
        await run.update(status="reviewing", progress=span[0])
        await run.sleep(10)
        return await real(run, job, root, span, *args, **kwargs)

    monkeypatch.setattr(pipeline, "review_stage", held)


def status_of(client, job_id: str) -> str:
    return client.portal.call(sql, "select status from scan_jobs where id = :id", {"id": job_id})


def wait_for(client, job_id: str, status: str, timeout: float = 10) -> None:
    end = time.monotonic() + timeout
    while status_of(client, job_id) != status:
        assert time.monotonic() < end, f"job never reached {status}"
        time.sleep(0.05)


def test_queue_advances_from_real_events_and_logs_stream_by_source(client, repo):
    _, job = repo
    with client.websocket_connect("/ws/queue", headers=FRONT) as queue_ws, client.websocket_connect(f"/ws/scans/{job['id']}", headers=FRONT) as scan_ws:
        snap = queue_ws.receive_json()
        assert snap["type"] == "snapshot" and [j["status"] for j in snap["queue"]] == ["queued"]
        assert scan_ws.receive_json() == {"type": "snapshot", "job": job, "logs": []}

        t = in_thread(job["id"])
        statuses, progress, logs = [], [], []
        while True:
            e = scan_ws.receive_json()
            if e["type"] == "job":
                statuses.append(e["job"]["status"])
                progress.append(e["job"]["progress"])
            else:
                logs.append(e["log"])
                if e["log"]["message"].startswith("pipeline finished"):
                    break
        t.join(5)

        # Real status machine, monotonically advancing progress, all from the worker's events.
        assert [s for i, s in enumerate(statuses) if i == 0 or s != statuses[i - 1]] == ["cloning", "reviewing", "security", "done"]
        assert progress == sorted(progress) and progress[-1] == 100
        by_source = {s: [line["message"] for line in logs if line["source"] == s] for s in ("system", "review", "security")}
        assert any("cloning github.com/octo/tiny (public)" in m for m in by_source["system"])
        assert "Code review engine not configured — review skipped, no findings produced" in by_source["review"]  # no key in tests
        assert "Security engine not configured — security stage skipped, no findings produced" in by_source["security"]
        # The queue socket saw the same job finish.
        while (e := queue_ws.receive_json())["job"]["status"] != "done":
            pass

    # Persisted, with timestamps; no findings are ever created by the placeholder stages.
    assert client.portal.call(sql, "select count(*) from scan_logs where scan_job_id = :id and ts is not null", {"id": job["id"]}) == len(logs)
    assert client.portal.call(sql, "select count(*) from findings where scan_job_id = :id", {"id": job["id"]}) == 0
    # A reconnecting client gets everything so far in its snapshot.
    with client.websocket_connect(f"/ws/scans/{job['id']}", headers=FRONT) as again:
        snap = again.receive_json()
        assert snap["job"]["status"] == "done" and [line["id"] for line in snap["logs"]] == [line["id"] for line in logs]


def test_cancel_running_stops_within_half_a_second(client, repo, monkeypatch):
    _, job = repo
    hold_in_review(monkeypatch)
    t = in_thread(job["id"])
    wait_for(client, job["id"], "reviewing")
    r = client.post(f"/scans/{job['id']}/cancel", headers=FRONT)
    stopped_at = time.monotonic()
    assert r.status_code == 200 and r.json()["status"] == "cancelled"
    t.join(5)
    assert not t.is_alive() and time.monotonic() - stopped_at < 0.5 + 0.3  # one tick of slack for the thread join
    time.sleep(0.3)
    assert status_of(client, job["id"]) == "cancelled"  # the worker never overwrote it
    assert client.portal.call(sql, "select count(*) from scan_logs where scan_job_id = :id and message = 'cancelled by you'", {"id": job["id"]}) == 1
    # Nothing is written after the cancel (a stale "reviewing…" line used to appear 1s later).
    assert client.portal.call(sql, "select message from scan_logs where scan_job_id = :id order by id desc limit 1", {"id": job["id"]}) == "cancelled by you"


def test_cancel_kills_a_clone_in_progress(client, repo, monkeypatch):
    _, job = repo

    def slow_clone(owner, name, branch, dest, token=None, stop=None, base_sha=None):
        if stop.wait(20):
            raise clone.Stopped("Stopped.")
        raise AssertionError("never stopped")

    monkeypatch.setattr(clone, "checkout", slow_clone)
    t = in_thread(job["id"])
    wait_for(client, job["id"], "cloning")
    client.post(f"/scans/{job['id']}/cancel", headers=FRONT)
    t0 = time.monotonic()
    t.join(5)
    assert time.monotonic() - t0 < 0.8 and status_of(client, job["id"]) == "cancelled"


def test_git_stop_kills_the_process(tmp_path):
    stop = threading.Event()
    threading.Timer(0.3, stop.set).start()
    t0 = time.monotonic()
    with pytest.raises(clone.Stopped):
        clone._git("-c", "alias.wait=!sleep 20", "wait", cwd=tmp_path, stop=stop)  # a git process that runs until killed
    assert time.monotonic() - t0 < 1.5


def test_rescan_cancel_queued_and_conflicts(client, repo):
    rid, jid = repo[0]["id"], repo[1]["id"]
    assert client.post(f"/repos/{rid}/rescan", headers=FRONT).status_code == 409  # already queued
    assert client.post("/scans", json={"repoId": rid}, headers=FRONT).status_code == 409
    assert jid in events.queue().job_ids
    cancelled = client.post(f"/scans/{jid}/cancel", headers=FRONT).json()
    assert cancelled["status"] == "cancelled" and jid not in events.queue().job_ids
    pipeline.run_scan(jid)  # a cancelled job that still reaches the worker is skipped
    assert status_of(client, jid) == "cancelled"

    again = client.post(f"/repos/{rid}/rescan", headers=FRONT)
    assert again.status_code == 201 and again.json()["id"] != jid and again.json()["status"] == "queued"
    assert again.json()["branch"] == "main" and again.json()["engines"] == ["review", "security"]
    pipeline.run_scan(again.json()["id"])
    assert status_of(client, again.json()["id"]) == "done"
    assert client.post("/scans", json={"repoId": rid, "branch": "dev", "engines": ["review"]}, headers=FRONT).json()["branch"] == "dev"


def test_remove_repo_deletes_clone_rows_and_is_idempotent(client, repo):
    rid, jid = repo[0]["id"], repo[1]["id"]
    pipeline.run_scan(jid)
    clone_dir = settings.clones_dir / rid
    assert clone_dir.is_dir()
    with client.websocket_connect("/ws/queue", headers=FRONT) as ws:
        ws.receive_json()
        assert client.delete(f"/repos/{rid}", headers=CONFIRM).status_code == 204
        assert ws.receive_json() == {"type": "removed", "repoId": rid}
    assert not clone_dir.exists()
    for table, where in (("repositories", "id"), ("scan_jobs", "repository_id")):
        assert client.portal.call(sql, f"select count(*) from {table} where {where} = :id", {"id": rid}) == 0
    assert client.portal.call(sql, "select count(*) from scan_logs where scan_job_id = :id", {"id": jid}) == 0
    assert client.get("/repos").json() == {"repos": [], "queue": []}
    assert client.delete(f"/repos/{rid}", headers=CONFIRM).status_code == 204  # already gone
    assert client.delete(f"/repos/{rid}").status_code == 403  # CSRF: no Origin


def test_remove_needs_the_dialogs_confirmation_and_is_audited(client, repo):
    rid = repo[0]["id"]
    uid = client.portal.call(sql, "select user_id from repositories where id = :id", {"id": rid})
    for headers in (FRONT, {**FRONT, "X-Confirm-Delete": "octo/other"}):  # a stray script: no / wrong confirmation
        assert client.delete(f"/repos/{rid}", headers=headers).status_code == 400
    assert client.portal.call(sql, "select count(*) from repositories where id = :id", {"id": rid}) == 1
    deleted = client.delete(f"/repos/{rid}", headers={**CONFIRM, "X-Request-ID": "req-abc-123"})
    assert deleted.status_code == 204 and deleted.headers["x-request-id"] == "req-abc-123"
    rows = client.portal.call(sql, "select count(*) from audit_log where target_id = :id", {"id": rid})
    assert rows == 3  # two refused attempts and the delete itself
    entry = client.portal.call(sql, "select action || '|' || request_id || '|' || origin || '|' || user_id::text || '|' || (detail->>'repo') from audit_log where target_id = :id and action = 'repo.delete'", {"id": rid})
    assert entry == f"repo.delete|req-abc-123|{settings.frontend_url}|{uid}|octo/tiny"
    assert client.portal.call(sql, "select count(*) from audit_log where target_id = :id and action = 'repo.delete.refused'", {"id": rid}) == 2


def test_remove_while_scanning_stops_the_job_and_leaves_no_clone(client, repo, monkeypatch):
    rid, jid = repo[0]["id"], repo[1]["id"]
    hold_in_review(monkeypatch)
    t = in_thread(jid)
    wait_for(client, jid, "reviewing")
    assert client.delete(f"/repos/{rid}", headers=CONFIRM).status_code == 204
    t.join(5)
    assert not t.is_alive() and not (settings.clones_dir / rid).exists()


def test_users_never_see_or_control_each_others_jobs(client, repo):
    rid, jid = repo[0]["id"], repo[1]["id"]
    owner_cookie = client.cookies.get("cv_session")
    client.cookies.clear()
    other = sign_in(client, "intruder")

    assert client.post(f"/scans/{jid}/cancel", headers=FRONT).status_code == 404
    assert client.post(f"/repos/{rid}/rescan", headers=FRONT).status_code == 404
    assert client.post("/scans", json={"repoId": rid}, headers=FRONT).status_code == 404
    assert client.delete(f"/repos/{rid}", headers=CONFIRM).status_code == 204  # looks like "already gone"…
    with pytest.raises(WebSocketDisconnect) as closed:
        with client.websocket_connect(f"/ws/scans/{jid}", headers=FRONT) as ws:
            ws.receive_json()
    assert closed.value.code == 1008

    with client.websocket_connect("/ws/queue", headers=FRONT) as mine:
        assert mine.receive_json()["queue"] == []
        # The owner's scan runs and streams; the intruder's socket only ever gets its own events.
        pipeline.run_scan(jid)
        client.portal.call(events.publish, other, {"type": "job", "job": {"id": "marker", "status": "queued"}})
        assert mine.receive_json()["job"]["id"] == "marker"

    client.cookies.set("cv_session", owner_cookie)
    assert status_of(client, jid) == "done"  # …but it wasn't deleted
    with pytest.raises(WebSocketDisconnect):  # no Origin: refused even with a valid cookie
        with client.websocket_connect("/ws/queue") as ws:
            ws.receive_json()


def test_worker_restart_leaves_nothing_stuck(client, repo):
    rid, jid = repo[0]["id"], repo[1]["id"]
    uid = client.portal.call(sql, "select user_id from scan_jobs where id = :id", {"id": jid})
    client.portal.call(sql, "update scan_jobs set status = 'reviewing', progress = 40 where id = :id", {"id": jid})
    lost = client.portal.call(
        sql, "insert into scan_jobs (id, repository_id, user_id, branch, status, engines) values (gen_random_uuid(), :r, :u, 'main', 'queued', '{review}') returning id",
        {"r": rid, "u": uid},
    )
    events.drop(lost)  # Redis "lost" it

    assert asyncio.run(worker.recover(uid)) == (1, 1)
    assert status_of(client, jid) == "failed"
    assert client.portal.call(sql, "select error from scan_jobs where id = :id", {"id": jid}) == worker.INTERRUPTED
    assert str(lost) in events.queue().job_ids
    pipeline.run_scan(str(lost))
    assert status_of(client, str(lost)) == "done"
    assert client.portal.call(sql, "select count(*) from scan_jobs where user_id = :u and status in ('cloning','reviewing','security','validating')", {"u": uid}) == 0


def test_private_repo_clones_with_token_that_never_leaks(client, repo):
    added = client.post("/repos", json={"owner": "octo", "name": "mine", "branch": "main", "consent": True, "source": "own", "engines": ["security"], "mode": "cloud"}, headers=FRONT)
    assert added.status_code == 201 and added.json()["repo"]["isPrivate"] and added.json()["repo"]["source"] == "own"
    pipeline.run_scan(added.json()["job"]["id"])
    assert client.checkouts[-1] == {"name": "mine", "token": TOKEN}  # the owner's token, for their private repo
    assert status_of(client, added.json()["job"]["id"]) == "done"
    everything = str(client.get("/repos").json()) + str(client.portal.call(sql, "select string_agg(message, ' ') from scan_logs"))
    assert TOKEN not in everything and "private, using your GitHub token" in everything

    # A pasted private repo is refused, and public repos never get a token.
    assert client.post("/repos", json={"owner": "octo", "name": "mine", "branch": "main", "consent": True, "source": "pasted", "engines": ["review"]}, headers=FRONT).status_code in (403, 409)
    pipeline.run_scan(repo[1]["id"])
    assert client.checkouts[-1] == {"name": "tiny", "token": None}


def test_a_revoked_token_does_not_stop_a_public_repositorys_scan(client, repo, monkeypatch):
    import httpx

    def github_api(request: httpx.Request) -> httpx.Response:
        if "authorization" in request.headers:
            return httpx.Response(401, json={"message": "Bad credentials"})
        return httpx.Response(200, json=PUBLIC)

    monkeypatch.setattr(github, "transport", httpx.MockTransport(github_api))
    pipeline.run_scan(repo[1]["id"])
    assert status_of(client, repo[1]["id"]) == "done" and client.checkouts[-1] == {"name": "tiny", "token": None}


def test_visibility_is_rechecked_before_every_clone(client, repo, monkeypatch):
    """Made private on GitHub after it was added: an own repo clones with the token; a pasted one stops."""
    rid, jid = repo[0]["id"], repo[1]["id"]
    now_private = {**PUBLIC, "private": True, "permissions": {"push": True}}
    transport, _ = github_mock({"/repos/octo/tiny": (200, now_private, {})})
    monkeypatch.setattr(github, "transport", transport)

    pipeline.run_scan(jid)  # octo/tiny was added as pasted (no push access at the time)
    assert status_of(client, jid) == "failed"
    assert "now private" in client.portal.call(sql, "select error from scan_jobs where id = :id", {"id": jid})
    assert client.checkouts == []  # never cloned, never given a token

    client.portal.call(sql, "update repositories set source = 'own' where id = :id", {"id": rid})
    job = client.post(f"/repos/{rid}/rescan", headers=FRONT).json()
    pipeline.run_scan(job["id"])
    assert status_of(client, job["id"]) == "done" and client.checkouts[-1] == {"name": "tiny", "token": TOKEN}
    assert client.portal.call(sql, "select is_private from repositories where id = :id", {"id": rid}) is True

    gone, _ = github_mock({})
    monkeypatch.setattr(github, "transport", gone)
    job = client.post(f"/repos/{rid}/rescan", headers=FRONT).json()
    pipeline.run_scan(job["id"])
    assert "no longer shows you this repository" in client.portal.call(sql, "select error from scan_jobs where id = :id", {"id": job["id"]})


def test_token_reaches_git_only_through_the_environment(monkeypatch):
    seen = {}

    class FakePopen:
        def __init__(self, args, env, **kw):
            seen["args"], seen["env"], self.returncode = args, env, 0

        def communicate(self, timeout=None):
            return "ok", ""

    monkeypatch.setattr(subprocess, "Popen", FakePopen)
    clone._git("ls-remote", "https://github.com/octo/mine.git", token=TOKEN)
    assert TOKEN not in " ".join(seen["args"])
    header = seen["env"]["GIT_CONFIG_VALUE_0"]
    assert seen["env"]["GIT_CONFIG_KEY_0"] == "http.https://github.com/.extraheader" and header.startswith("Authorization: Basic ")
    assert TOKEN not in header  # base64, and only in the child's environment
    clone._git("ls-remote", "https://github.com/octo/tiny.git")
    assert seen["env"]["GIT_CONFIG_COUNT"] == "0" and "GIT_CONFIG_VALUE_0" not in seen["env"]  # public: no header at all


def test_me_signals_reconnect_for_private_access(client):
    sign_in(client, "narrow", provider="github", gh_token="gho_old", scopes="read:user,user:email")
    assert client.get("/auth/me").json()["github_private_access"] is False
    client.cookies.clear()
    sign_in(client, "wide", provider="github", gh_token="gho_new", scopes="read:user,repo,user:email")
    assert client.get("/auth/me").json()["github_private_access"] is True
    assert uuid.UUID(client.get("/auth/me").json()["id"])


def test_a_killed_workers_ghost_entry_is_removed_when_the_next_worker_starts():
    from redis import Redis
    from rq import Worker

    connection = Redis.from_url(settings.redis_url)
    ghost = worker.Worker([events.queue()], name="ghost-of-a-killed-worker", connection=connection)
    ghost.register_birth()  # registered, then "killed": it never unregisters or heartbeats again
    dead = subprocess.Popen(["python3", "-c", "pass"])
    dead.wait()
    connection.hset(ghost.key, "pid", dead.pid)  # its process is gone (a live one, like the API's embedded worker, stays)
    assert "ghost-of-a-killed-worker" in {w.name for w in Worker.all(connection=connection)}

    assert worker.clean_stale_workers(connection) >= 1
    assert "ghost-of-a-killed-worker" not in {w.name for w in Worker.all(connection=connection)}


def test_a_killed_workers_orphaned_engine_containers_are_removed_when_the_next_worker_starts(monkeypatch):
    from app import review, security

    calls = []

    def fake_docker(*args, timeout=120):
        calls.append(args)
        out = "id1 id2\n" if args[0] == "ps" else ""
        return type("R", (), {"stdout": out, "returncode": 0})()

    monkeypatch.setattr(review, "_docker", fake_docker)
    monkeypatch.setattr(security, "purge_stale_scratch", lambda: 3)
    assert worker.clean_stale_engine_leftovers() == (3, 6)  # two Strix sandboxes + two review containers + two job gates
    assert len([c for c in calls if c[0] == "rm"]) == 3  # one removal for each kind
    assert ("ps", "-aq", "--filter", "label=cv-engine-run") in calls  # the engine's gates and sandboxes, by their label
