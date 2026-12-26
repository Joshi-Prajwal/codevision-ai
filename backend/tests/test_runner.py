"""The API's own scan runner (app/runner.py): a scan no worker takes still runs, never twice, and a scan cut off by
an API restart doesn't stay "running" forever. GitHub and the clone are faked, as in test_scans."""

import asyncio
import threading

from conftest import FRONT, sql
from redis import Redis as SyncRedis
from redis.asyncio import Redis
from rq.job import Job
from test_scans import repo, status_of, wait_for  # noqa: F401 - the repo fixture

from app import events, pipeline, runner, worker
from app.config import settings


def test_a_scan_no_worker_takes_is_run_by_the_api(client, repo, monkeypatch):  # noqa: F811
    _, job = repo
    monkeypatch.setattr(runner, "GRACE", 0)
    monkeypatch.setattr(runner, "POLL", 0.05)
    loop = client.portal.start_task_soon(runner.loop)
    try:
        wait_for(client, job["id"], "done")
    finally:
        loop.cancel()
    assert client.checkouts == [{"name": "tiny", "token": None}]


def test_a_job_two_runners_see_runs_only_once(client, repo):  # noqa: F811
    _, job = repo
    threads = [threading.Thread(target=pipeline.run_scan, args=(job["id"],)) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=20)
    assert status_of(client, job["id"]) == "done"
    assert len(client.checkouts) == 1


def test_a_waiting_job_is_left_to_the_worker_for_the_grace_period(client, repo, monkeypatch):  # noqa: F811
    _, job = repo
    monkeypatch.setattr(runner, "GRACE", 60)
    assert client.portal.call(runner._next_waiting) is None
    monkeypatch.setattr(runner, "GRACE", 0)
    assert str(client.portal.call(runner._next_waiting)) == job["id"]


def test_a_scan_cut_off_by_an_api_restart_is_marked_failed_and_can_be_run_again(client, repo):  # noqa: F811
    repo_row, job = repo
    client.portal.call(sql, "update scan_jobs set status = 'cloning' where id = :id", {"id": job["id"]})
    assert client.post(f"/repos/{repo_row['id']}/rescan", headers=FRONT).status_code == 409  # stuck: blocks a new scan

    async def restart() -> int:
        redis = Redis.from_url(settings.redis_url)
        try:
            await redis.sadd(runner.RUNNING, job["id"])
            return await runner.recover(redis)
        finally:
            await redis.aclose()

    assert client.portal.call(restart) == 1
    assert status_of(client, job["id"]) == "failed"
    assert client.portal.call(sql, "select error from scan_jobs where id = :id", {"id": job["id"]}) == runner.INTERRUPTED
    assert client.post(f"/repos/{repo_row['id']}/rescan", headers=FRONT).status_code == 201


def test_a_worker_starting_up_leaves_the_scan_the_api_is_running_alone(client, repo):  # noqa: F811
    _, job = repo
    uid = client.portal.call(sql, "select user_id from scan_jobs where id = :id", {"id": job["id"]})
    client.portal.call(sql, "update scan_jobs set status = 'reviewing' where id = :id", {"id": job["id"]})
    r = SyncRedis.from_url(settings.redis_url)
    r.sadd(runner.RUNNING, job["id"])
    try:
        assert asyncio.run(worker.recover(uid)) == (0, 0)
        assert status_of(client, job["id"]) == "reviewing"
    finally:
        r.delete(runner.RUNNING)
        r.close()
    assert asyncio.run(worker.recover(uid)) == (1, 0)  # once nobody claims it, it is repaired as before


def test_a_worker_starting_up_leaves_the_scan_another_live_worker_is_running_alone(client, repo):  # noqa: F811
    """The API's embedded worker thread (or a second `python -m app.worker`) is mid-scan when a worker starts: that scan
    keeps running. Once that worker is gone, the scan is repaired as interrupted."""
    _, job = repo
    uid = client.portal.call(sql, "select user_id from scan_jobs where id = :id", {"id": job["id"]})
    client.portal.call(sql, "update scan_jobs set status = 'reviewing' where id = :id", {"id": job["id"]})
    busy = worker.Worker([events.queue()], connection=SyncRedis.from_url(settings.redis_url))
    busy.register_birth()
    # RQ 3 removed set_current_job_id(): a worker is busy with a job when it holds an execution of it (the scan's id is the RQ job's id).
    running = Job.create(len, args=([],), id=job["id"], connection=busy.connection)
    running.save()
    busy.prepare_execution(running)
    try:
        assert asyncio.run(worker.recover(uid)) == (0, 0)
        assert status_of(client, job["id"]) == "reviewing"
    finally:
        busy.register_death()
        running.delete()
    assert asyncio.run(worker.recover(uid)) == (1, 0)


def test_a_queued_scan_is_taken_and_finished_by_the_app_worker_in_a_thread(client, repo):  # noqa: F811
    """No stand-in for RQ: the app's own Worker class, in a thread as the embedded worker runs it, takes the queued RQ job and runs
    the scan to its end. (Burst mode, so the thread ends by itself: a worker left running would take other tests' jobs.)"""
    _, job = repo
    w = worker.Worker([events.queue()], connection=SyncRedis.from_url(settings.redis_url))
    t = threading.Thread(target=lambda: w.work(burst=True, with_scheduler=False))
    t.start()
    t.join(timeout=60)
    assert not t.is_alive()
    assert status_of(client, job["id"]) == "done"
    assert client.checkouts == [{"name": "tiny", "token": None}]
    assert events.queue().job_ids == []
