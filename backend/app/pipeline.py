"""The scan pipeline. The RQ worker (app/worker.py) runs one job at a time:

    queued → cloning → reviewing → security (the "scanning" stage) → done | failed | cancelled

In Local and Hybrid a scan whose local model doesn't answer, at the start or part-way, is held as waiting_local: no worker stays
on it, nothing moves to the cloud, and the developer's Retry (or, in Hybrid, Run in Cloud) queues it again from the start.

Every status/progress write is conditional on the job still being active, so a job that was
cancelled — or deleted along with its repository — stops at its next write (a tick is 0.25 s),
and an in-progress clone is killed. Every log line is stored in scan_logs and published to the
owner's live channel."""

import asyncio
import contextlib
import logging
import queue
import subprocess
import threading
import time
import uuid
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path

from redis.asyncio import Redis
from sqlalchemy import Text, delete, func, insert, literal, literal_column, select, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app import allowance, assist, clone, direct, events, github, incremental, killswitch, limits, local_model, providers, review, rules, security, settings_registry, usage, verify
from app.config import settings
from app.engine import record as engine_record
from app.engine import verifier
from app.gateway import Gateway
from app.models import AiExplanation, EngineRun, Finding, Repository, ScanJob, ScanLog, User
from app.repos import any_engine_ran, clone_dir, engine_ran, job_out, remove_clones, severity_counts, token_of

log = logging.getLogger("codevision.pipeline")

TICK = 0.25
LOCAL_BACKOFF = (5, 15, 30)  # seconds between the checks of a local model that doesn't answer, before the scan is held


class Gone(Exception):
    """The job was cancelled, finished elsewhere, or deleted with its repository."""


class LocalDown(Exception):
    """The local model isn't answering: the scan is held as waiting_local."""


def log_out(row: ScanLog) -> dict:
    return {"id": row.id, "source": row.channel, "level": row.level, "message": row.message, "ts": row.ts.isoformat()}


def _now() -> datetime:
    return datetime.now(UTC)


def _size(n: int) -> str:
    return f"{n / 1024 / 1024:.1f} MB" if n >= 1024 * 1024 else f"{max(1, round(n / 1024))} KB"


class Run:
    """One job's writes: conditional status updates and log lines, each published live."""

    def __init__(self, sessions: async_sessionmaker, redis: Redis, job: ScanJob):
        self.sessions, self.redis = sessions, redis
        self.job_id, self.user_id = job.id, job.user_id

    async def update(self, counts: dict | None = None, **values) -> ScanJob:
        """Conditional write (only while the job is active), then publish; `counts` rides along on the event."""
        async with self.sessions() as db:
            row = (
                await db.execute(
                    update(ScanJob)
                    .where(ScanJob.id == self.job_id, ScanJob.status.not_in(events.FINISHED))
                    .values(**values)
                    .returning(ScanJob)
                )
            ).scalar_one_or_none()
            await db.commit()
        if row is None:
            raise Gone
        await events.publish(self.user_id, {"type": "job", "job": job_out(row, counts)}, self.redis)
        return row

    async def alive(self) -> bool:
        async with self.sessions() as db:
            status = await db.scalar(select(ScanJob.status).where(ScanJob.id == self.job_id))
        return status is not None and status not in events.FINISHED

    async def log(self, source: str, message: str, level: str = "info", closing: bool = False) -> None:
        """`closing`: the job's own last line, written right after its terminal status update (which only
        succeeds while the job is still active), so the finished-status guard below doesn't apply."""
        # One statement, so "is the job still active?" and the insert can't be split by a cancel: FOR SHARE
        # locks the job row, so a concurrent cancel/remove either finished first (no row selected → nothing
        # is written) or waits until this line is committed.
        guard = select(ScanJob.id, literal(source, Text), literal(level, Text), literal(message, Text)).where(ScanJob.id == self.job_id)
        if not closing:
            guard = guard.where(ScanJob.status.not_in(events.FINISHED))
        async with self.sessions() as db:
            row = (
                await db.execute(
                    insert(ScanLog).from_select(["scan_job_id", "channel", "level", "message"], guard.with_for_update(read=True)).returning(ScanLog)
                )
            ).scalar_one_or_none()
            await db.commit()
        if row is None:  # cancelled, finished elsewhere, or deleted with its repository
            raise Gone
        await events.publish(self.user_id, {"type": "log", "jobId": str(self.job_id), "log": log_out(row)}, self.redis)

    async def clone(self, repo: Repository, branch: str, dest: Path, token: str | None, base_sha: str | None = None) -> tuple:
        """Clone in a thread; while it runs, advance progress 2 → 12 and stop git if the job goes away. With `base_sha` the
        result has a fourth item: the files changed since that commit (None if that couldn't be worked out)."""
        stop = threading.Event()
        extra = {"base_sha": base_sha} if base_sha else {}
        task = asyncio.ensure_future(asyncio.to_thread(clone.checkout, repo.owner, repo.name, branch, dest, token, stop, **extra))
        started, shown = time.monotonic(), 2
        try:
            while not task.done():
                await asyncio.wait({task}, timeout=TICK)
                if task.done():
                    break
                progress = min(12, 2 + int(time.monotonic() - started))
                if progress != shown:
                    await self.update(progress=progress)
                    shown = progress
                elif not await self.alive():
                    raise Gone
        except (Gone, asyncio.CancelledError):  # cancelled: the job went away, or the API running it is stopping
            stop.set()
            with contextlib.suppress(Exception):
                await task
            raise
        return task.result()

    async def engine(self, root: Path, paths: list[str], out_dir: Path, name: str, budget: int, provider: providers.Provider) -> review.Batch:
        """One engine run in a thread; its progress lines go to the Review Log live, and the
        container is killed if the job is cancelled or removed meanwhile."""
        stop, lines = threading.Event(), queue.Queue()
        task = asyncio.ensure_future(asyncio.to_thread(review.run_batch, root, paths, out_dir, name, budget, stop, lines, provider))

        async def drain():
            while not lines.empty():
                await self.log("review", lines.get_nowait())

        try:
            while not task.done():
                await asyncio.wait({task}, timeout=TICK)
                await drain()
                if not task.done() and not await self.alive():
                    raise Gone
        except (Gone, asyncio.CancelledError):  # cancelled: the job went away, or the API running it is stopping
            stop.set()
            with contextlib.suppress(Exception):
                await task
            raise
        await drain()
        return task.result()

    async def security_engine(self, prepared, scratch: Path, run_id: str, cli: Path, span: tuple[int, int], public: "bool | providers.Access" = False):
        """One security engine run in a thread. Its progress lines go to the Security Log live and its
        progress moves the job's bar across `span`; the process tree and its sandbox container are
        killed within a tick if the job is cancelled or removed meanwhile."""
        stop, lines, live = threading.Event(), queue.Queue(), security.Live()
        start, end = span

        def work():
            with Gateway(queue.Queue(), stop, public=public) as gateway:
                return security.run_engine(prepared, scratch, run_id, gateway, cli, stop, lines, live), gateway

        task = asyncio.ensure_future(asyncio.to_thread(work))
        shown = start

        async def drain():
            nonlocal shown
            while not lines.empty():
                await self.log("security", lines.get_nowait())
            progress = start + round((end - start) * live.progress)
            if progress > shown:
                shown = progress
                await self.update(progress=progress)

        try:
            while not task.done():
                await asyncio.wait({task}, timeout=TICK)
                await drain()
                if not task.done() and not await self.alive():
                    raise Gone
        except (Gone, asyncio.CancelledError):  # cancelled: the job went away, or the API running it is stopping
            stop.set()
            with contextlib.suppress(Exception):
                await task
            security.remove_sandbox(run_id)
            raise
        await drain()
        return task.result()

    async def sleep(self, seconds: float) -> None:
        """Wait, but stop at once if the job goes away."""
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            await asyncio.sleep(TICK)
            if not await self.alive():
                raise Gone


def _in_scope(root: Path) -> tuple[int, str]:
    files = clone.tree(root)
    langs = Counter(f["language"] for f in files if f["language"] != "plaintext").most_common(3)
    return len(files), ", ".join(f"{lang} {n}" for lang, n in langs) or "no recognised languages"


async def _refresh_visibility(repo: Repository, user: User, sessions: async_sessionmaker) -> None:
    """A repository can be made private (or public) after it was added: ask GitHub before cloning."""
    try:
        # A public repository needs no token: a revoked one must not stop its scan. (If it is private now, GitHub says 404.)
        read = github.get if repo.is_private else github.get_public
        meta = await read(f"/repos/{repo.owner}/{repo.name}", token_of(user), user.github_login)
    except github.GitHubError as e:
        if e.detail["kind"] == "github-auth":
            raise clone.CloneError("GitHub rejected your access token — reconnect GitHub, then re-scan.") from None
        if e.http_status == 404:
            raise clone.CloneError("GitHub no longer shows you this repository — it may have been deleted, renamed or made private.") from None
        return  # rate-limited or unreachable: go with what we know
    if meta["private"] != repo.is_private:
        repo.is_private = meta["private"]
        async with sessions() as db:
            await db.execute(update(Repository).where(Repository.id == repo.id).values(is_private=repo.is_private))
            await db.commit()


async def _local_answers(run: Run, access: providers.Access) -> None:
    """Before a scan that needs the local model starts: wait a little for one that doesn't answer, then hold the scan. One that
    was never set up isn't waited for: its stages say so."""
    if access.mode == "cloud":
        return
    for wait in (*LOCAL_BACKOFF, None):
        if (await asyncio.to_thread(local_model.status, True))["state"] != "unreachable":
            return
        if wait is None:
            raise LocalDown
        await run.log("system", f"the local model isn't responding: checking again in {wait}s", "warn")
        await run.sleep(wait)


async def _hold_if_down(access: providers.Access, stage: dict) -> None:
    """A stage that stopped short while the local model doesn't answer is waiting for it, not finished."""
    troubled = stage.get("status") in ("failed", "partial") or (stage.get("status") == "done" and stage.get("message"))
    if access.mode != "cloud" and troubled and (await asyncio.to_thread(local_model.status, True))["state"] == "unreachable":
        raise LocalDown


async def execute(run: Run, job: ScanJob, repo: Repository, user: User, sessions: async_sessionmaker) -> None:
    t0 = time.monotonic()
    dest = clone_dir(repo, job.branch)
    access = providers.Access.of(repo, job)
    earlier = (job.stages or {}).get("routing") or {}
    steps = {"mode": access.mode, "local": earlier.get("local", 0), "cloud": earlier.get("cloud", 0), "cloudOverride": job.cloud_override_at is not None}
    providers.steps.set(steps)
    stages: dict = {"routing": steps} if access.mode != "cloud" or steps["cloudOverride"] else {}
    # A scan queued before SECURITY_ENGINE_ENABLED was turned off does not start the security engine either.
    engines = [e for e in ("review", "security") if e in job.engines and (e != "security" or settings.security_engine_enabled)]
    await run.update(status="cloning", progress=2, started_at=_now(), finished_at=None, error=None)
    await run.log("system", f"job {str(job.id)[:8]} · {repo.owner}/{repo.name}@{job.branch} · engines: {', '.join(engines) or 'none (rules only)'}")
    if stages:
        await run.update(stages=stages)
    await _local_answers(run, access)

    # ── Cloning (the locked-down shallow clone) ──
    await _refresh_visibility(repo, user, sessions)
    if repo.is_private and repo.source != "own":
        raise clone.CloneError("This repository is now private — pasted repositories must be public.")
    token = token_of(user) if repo.is_private else None  # pasted and public repos never get a token
    if repo.is_private and not token:
        raise clone.CloneError("Reconnect GitHub to clone this private repository.")
    kind = "private, using your GitHub token" if token else "public"
    await run.log("system", f"cloning github.com/{repo.owner}/{repo.name} ({kind}) · depth 1 · git hooks, config and symlinks disabled")
    plan = await incremental.plan(sessions, job, repo) if "review" in engines else None
    sha, files, size, *rest = await run.clone(repo, job.branch, dest, token, base_sha=plan.base.commit_sha if plan and plan.base else None)
    changed = rest[0] if rest else None
    async with sessions() as db:  # this branch's clone is now at the scanned commit
        await db.execute(update(Repository).where(Repository.id == repo.id).values(clone_commits=func.coalesce(Repository.clone_commits, literal_column("'{}'::jsonb")).op("||")(func.jsonb_build_object(job.branch, sha))))
        await db.commit()
    if repo.viewed_branch in (None, job.branch):  # a scan of another branch doesn't swap the files under the open workspace
        async with sessions() as db:
            await db.execute(update(Repository).where(Repository.id == repo.id).values(clone_path=str(dest)))
            await db.commit()
    await run.update(commit_sha=sha, progress=15)
    await run.log("system", f"cloned {sha[:7]} · {files} files · {_size(size)} kept (dependencies, build output, binaries and minified files removed)")

    # Progress 15 → 95 is shared by the selected engines.
    width = 80 // max(1, len(engines))
    spans = {e: (15 + i * width, 15 + (i + 1) * width) for i, e in enumerate(engines)}

    if "security" in job.engines and "security" not in engines:
        stages["security"] = {"status": "skipped", "message": "The security engine is turned off on this server"}
        await run.log("security", "security engine turned off on this server (SECURITY_ENGINE_ENABLED=false) — not started", "warn")
    if "review" in spans:
        t, switched = time.monotonic(), providers.switches()
        stages["review"] = await review_stage(run, job, dest, spans["review"], sessions, public=access, plan=plan, changed=changed, repo=repo)
        await _hold_if_down(access, stages["review"])
        stages["review"]["seconds"] = round(time.monotonic() - t, 1)
        if stages["review"]["status"] == "done":
            await incremental.remember(sessions, repo, sha, job.id)  # the next scan may build on this one
        stages["review"]["switches"] = providers.switches() - switched  # how often another model endpoint took over (never which)
        await run.update(stages=stages)

    if job.trigger == "update" and "security" not in spans and (carried := await carry_stage(run, job, repo, dest, plan, changed, sessions)):
        stages["security"] = carried
        await run.update(stages=stages)

    if "security" in spans:
        t = time.monotonic()
        stages["security"] = await security_stage(run, job, dest, spans["security"], sessions, public=access)
        await _hold_if_down(access, stages["security"])
        stages["security"]["seconds"] = round(time.monotonic() - t, 1)
        await run.update(stages=stages)

    # The Auditor (engine.auditor): build-then-audit-offline, a security analysis. It runs when it is turned on and the
    # scan asked for the security engine; it is off by default (it needs Docker and a build). One Worker failing never
    # fails the scan (Stage 6): auditor_stage never raises.
    auditor_cov = None
    too_small = (stages.get("security") or {}).get("localContext")
    if "security" in job.engines and settings.security_engine_enabled and settings.engine_auditor_enabled and not settings.engine_kill_switch and not too_small:
        t = time.monotonic()
        stages["auditor"], auditor_cov = await auditor_stage(run, job, dest, sessions, public=access, threat_model=repo.threat_model)
        stages["auditor"]["seconds"] = round(time.monotonic() - t, 1)
        await run.update(stages=stages)

    stages["rules"] = await rules_stage(run, job, dest, sessions, enabled=settings_registry.value(user, "analysis.rulePack") is not False)
    await run.update(stages=stages)

    if access.mode == "hybrid":
        stages["verifier"] = await verifier_stage(run, job, dest, sessions, access)
        await run.update(stages=stages)

    # The coverage map and the engine run record: what each Worker examined, honestly (engine.record).
    try:
        coverage = engine_record.coverage_for_scan(dest, stages, auditor_cov)
        async with sessions() as db:
            await db.execute(delete(EngineRun).where(EngineRun.scan_job_id == job.id))
            await engine_record.persist(db, job.id, _worker_states(stages), coverage)
            await db.commit()
        await events.publish(job.user_id, {"type": "coverage", "jobId": str(job.id), "coverage": coverage.summary()}, run.redis)
    except Exception:  # noqa: BLE001 - the coverage record must never fail the scan
        log.exception("engine coverage record failed on job %s", job.id)

    # Findings of earlier scans whose fix was merged: this scan is their re-check (found again, or judged by the rules).
    async with sessions() as db:
        verified = await verify.after_rescan(db, job.id, repo.id, job.branch, sha, dest)
        await db.commit()
    if verified["present"] or verified["resolved"]:
        await run.log("system", f"merged fixes re-checked by this scan: {verified['present']} finding(s) still present, {verified['resolved']} resolved")

    async with sessions() as db:
        counts = (await severity_counts(db, [job.id])).get(job.id)
        reopened = await db.scalar(select(func.count()).select_from(Finding).where(Finding.scan_job_id == job.id, Finding.reopened_at.is_not(None))) or 0
    if reopened:
        await run.log("system", f"{reopened} finding{'s' * (reopened != 1)} confirmed Resolved earlier appeared again in this scan and {'were' if reopened != 1 else 'was'} reopened")
    await run.update(status="done", progress=100, finished_at=_now(), counts=counts, summary={"counts": counts, "reopened": reopened} if counts is not None else None)
    async with sessions() as db:  # a finished scan is what the workspace shows: its branch and its clone
        await db.execute(update(Repository).where(Repository.id == repo.id).values(viewed_branch=job.branch, clone_path=str(dest)))
        await db.commit()
    await run.log("system", f"pipeline finished in {time.monotonic() - t0:.1f}s · {_outcome_line(stages)}", closing=True)


async def carry_stage(run: Run, job: ScanJob, repo: Repository, root: Path, plan: incremental.Plan | None, changed: list[str] | None, sessions: async_sessionmaker) -> dict | None:
    """"Update to latest" (trigger "update"): the security engine doesn't run, so the security findings of the scan the
    workspace showed are carried over (incremental.carried_security). The stage says so ("carried"): it never counts as
    the security engine having run on this commit. None when that scan had no security results to carry."""
    async with sessions() as db:
        jobs = (await db.scalars(select(ScanJob).where(ScanJob.repository_id == repo.id, ScanJob.id != job.id, ScanJob.branch == job.branch, ScanJob.status == "done").order_by(ScanJob.finished_at.desc()))).all()
        base = next((j for j in jobs if any_engine_ran(j)), None)
        if base is None or not engine_ran((base.stages or {}).get("security")):
            return None
        moved = set(changed) if changed is not None and plan and plan.base and plan.base.id == base.id else None
        drafts, counts = await incremental.carried_security(db, base, moved, root)
    stored, _ = await store_security_findings(job, drafts, sessions, engine_version=f"carried from {(base.commit_sha or '')[:7]}")
    since = (base.commit_sha or "")[:7]
    parts = [f"{counts['kept']} in unchanged files kept as they were"]
    if counts["present"] or counts["unverified"]:
        parts.append(f"in changed files {counts['present']} re-checked by the rules and still present, {counts['unverified']} not re-checked")
    message = f"The security engine didn't run on this update: {stored} finding{'s' * (stored != 1)} carried over from the scan of {since} ({'; '.join(parts)})."
    await run.log("security", message)
    return {"status": "carried", "from": since, "findings": stored, **counts, "message": message}


def _outcome_line(stages: dict) -> str:
    """One honest line: what each engine that was asked for actually did."""
    parts = []
    for name, label in (("review", "code review"), ("security", "security engine")):
        stage = stages.get(name)
        if stage is None:
            continue
        status = stage["status"]
        if status in ("done", "partial"):
            parts.append(f"{stage.get('findings', 0)} findings from the {label}" + (" (partial)" if status == "partial" else ""))
        elif status == "carried":
            parts.append(f"{stage.get('findings', 0)} security findings carried over (the security engine didn't run)")
        else:
            parts.append(f"{label} {status}")
    return " · ".join(parts) or "no engines selected"


def _chunks(items: list[str], size: int) -> list[list[str]]:
    return [items[i : i + size] for i in range(0, len(items), max(1, size))]


NAMES = 100  # file names kept in a stage record (the "not reviewed" section of a report names them)
RATE_LIMITED = "The model endpoint's rate limit was reached"
RETRY_WAIT = 10  # seconds before the one retry of files the engine errored on (tests set 0)


def counts_line(reviewed: int, too_large: int, failed: int, stopped: int = 0, not_selected: int = 0, filtered: int = 0) -> str:
    """The stage's one-line account of every eligible source file: reviewed + skipped (too large) + failed
    (+ left unreviewed because the scan stopped early, + not picked because of the per-scan file limit)."""
    plural = lambda n: f"{n} file{'s' * (n != 1)}"  # noqa: E731
    line = f"{plural(reviewed)} reviewed, {too_large} skipped (too large), {failed} failed"
    if filtered:
        line += f", {filtered} left out by the engine's own rules (tests and similar)"
    if stopped:
        line += f", {stopped} not reached (scan stopped early)"
    if not_selected:
        line += f"; {not_selected} more not picked (per-scan limit of {settings.review_max_files} files)"
    return line
SKIPPED_BECAUSE = {
    "rate_limit": "rate limit still reached after retries",
    "quota": "the model endpoints' quota is used up for now",
    "unavailable": "every model endpoint is busy, out of quota or unreachable right now",
    "too_large": "too large for the model's per-request limit",
    "timeout": "the engine timed out",
    "error": "the engine couldn't review them",
}


async def _preflight(run: Run, chain: providers.Chain, public: "bool | providers.Access" = False) -> None:
    """Make sure at least one review provider answers (key accepted, model present) before starting any container;
    a provider that doesn't is taken out of rotation and the next is tried."""
    first: review.ReviewError | None = None
    for provider in chain.eligible("review", public):
        if chain.cooling(provider):
            continue
        try:
            await asyncio.to_thread(review.check_endpoint, provider)
            return
        except review.ReviewError as e:
            first = first or e
            chain.cool(provider, "auth" if "rejected" in str(e) else "model" if "isn't available" in str(e) else "outage")
            if chain.pick("review", public=public):
                await run.log("review", f"{e} — using another model endpoint", "warn")
    until = chain.unavailable_until("review", public)  # every key is resting: say when the first one is back
    raise first or review.ReviewError(f"Every configured model endpoint is unavailable right now: {until}." if until else "Every configured model endpoint is unavailable right now. Try again later.")


async def _run_batch(run: Run, chain: providers.Chain, root: Path, paths: list[str], out_dir: Path, name: str, budget: int, public: "bool | providers.Access" = False) -> tuple[review.Batch, str | None]:
    """One review batch, on the most preferred provider that can take it. A provider that fails in a way another
    might not share (rate limit, quota, rejected key, missing model, request too large) cools down and the batch
    runs again on the next; with nowhere else to go a rate limit is waited out with backoff. Returns (batch, problem)."""
    if not chain.local_only("review", public) and (refused := await limits.blocked(providers.owner.get(), "scan")):  # the account's usage limit: no endpoint is asked
        return review.Batch(1, [refused]), "usage_limit"
    await allowance.sync()
    sizes = sum((root / p).stat().st_size for p in paths)
    tokens = providers.estimate_tokens(sizes) + 4_000
    waits, idle, last = 0, 0.0, None
    for attempt in range(len(chain.providers) * 2 + len(review.BACKOFF) + 2):
        provider = chain.pick("review", tokens, public=public)
        if provider is None:
            eligible = chain.eligible("review", public)
            if eligible and all((cap := chain.cap(p)) and tokens > cap for p in eligible):
                return last or (review.Batch(1, ["too large"]), "too_large")  # none of them can take a request this big
            wait = chain.wait_for("review", public)
            if out := chain.used_up("review", public):
                return review.Batch(1, [f"{out}."]), "usage_limit"
            if wait is not None and wait <= 90 and idle < 300:
                await run.log("review", f"every model endpoint is busy — waiting {wait:.0f}s", "warn")
                await run.sleep(wait + 0.5)
                idle += wait + 0.5
                continue
            return (review.Batch(1, ["unavailable"]), "unavailable")  # all of them are rate-limited, out of quota or rejected
        left = chain.budget_left(provider)  # the engine itself stops at its token budget: never let it be more than the provider has left
        batch = await run.engine(root, paths, out_dir, f"{name}-{attempt}", budget if left is None else max(1, min(budget, left)), provider)
        summary = (batch.result or {}).get("summary") or {}
        used = providers.usage_of({"usage": {"prompt_tokens": summary.get("input_tokens"), "completion_tokens": summary.get("output_tokens"), "total_tokens": summary.get("total_tokens")}})
        if used and not batch.counted:  # the batch's gateway counts a budgeted provider's tokens itself: never twice
            chain.spend(provider, *used)  # counted from the engine's own report
        problem = review.classify(batch)
        last = (batch, problem)
        if problem is not None and (out := chain.used_up("review", public)):
            return review.Batch(1, [f"{out}."]), "usage_limit"
        if problem is None or problem in ("timeout", "error"):
            return last
        others = chain.pick("review", tokens, exclude={provider.name}, public=public)
        if problem == "rate_limit" and others is None:
            if waits >= len(review.BACKOFF):
                chain.cool(provider, "rate_limit")
                return last
            wait = review.BACKOFF[waits]
            waits += 1
            await run.log("review", f"rate limit reached — waiting {wait}s before retry {waits} of {len(review.BACKOFF)}", "warn")
            await run.sleep(wait)
            continue
        if problem == "too_large":
            chain.learn_cap(provider, tokens - 1)
        elif problem == "quota":
            chain.cool(provider, "rate_limit", providers.COOLDOWN_CAP)  # out of quota: sit out for the maximum
        else:
            chain.cool(provider, {"auth": "auth", "model": "model"}.get(problem, "rate_limit"))
        nxt = chain.pick("review", tokens, public=public)
        if nxt is None:
            return last
        chain.note_switch(provider, nxt)
        await run.log("review", "a model endpoint couldn't take this batch — continuing on another", "warn")
    return last or (review.Batch(1, []), "error")


async def _record_mode(run: Run, job: ScanJob, plan: incremental.Plan, changed: list[str] | None, split: tuple[list[str], list[str]] | None) -> None:
    """Say how this scan's code review runs (full or incremental, and why not incremental when it could have been), on the
    scan itself: the overview, history and report show it. The security engine always runs in full."""
    full_security = "security" in job.engines
    if split:
        todo, kept = split
        mode = {"mode": "incremental", "label": incremental.label(len(todo), len(kept)), "changed": len(todo), "reused": len(kept), "base": (plan.base.commit_sha or "")[:7], "securityFull": full_security}
    else:
        reason = plan.reason or ("the earlier commit couldn't be compared with this one" if plan.base and changed is None else None)
        mode = {"mode": "full", "label": "Full scan", "reason": reason, "securityFull": full_security}
    await run.update(scan_mode=mode, engine_versions={"review": review.VERSION, "settings": incremental.settings_hash()})
    if split:
        await run.log("review", f"{mode['label']} (since {mode['base']}): the code review covers only the changed files; the security engine still scans everything")
    elif mode.get("reason"):
        await run.log("review", f"full scan: {mode['reason']}")


async def review_stage(
    run: Run, job: ScanJob, root: Path, span: tuple[int, int], sessions: async_sessionmaker, public: "bool | providers.Access" = False,
    plan: incremental.Plan | None = None, changed: list[str] | None = None, repo: Repository | None = None,
) -> dict:
    """Open Code Review over the clone. Returns the stage record for scan_jobs.stages["review"];
    the findings are stored before it returns. Never raises for engine trouble: the stage fails, the job goes on.
    With an incremental `plan` only the files that changed (or weren't reviewed before) go to the engine; the earlier scan's
    findings for the other files are carried over unchanged."""
    start, end = span
    await run.update(status="reviewing", progress=start)
    chain = providers.chain()
    if not chain.configured("review", public):
        message = providers.unavailable("review", providers.access_of(public))
        await run.log("review", f"{message} — review skipped, no findings produced", "warn")
        return {"status": "skipped", "message": message}

    files, eligible, too_large = await asyncio.to_thread(review.pick_files, root, settings.review_max_files)
    if too_large:
        await run.log("review", f"skipping {len(too_large)} source file{'s' * (len(too_large) != 1)} over {review.MAX_REVIEW_BYTES // 1000} KB (too big for one review): {', '.join(too_large[:5])}", "warn")
    if not files:
        # Nothing was reviewed, so this is "skipped", never a clean result with zero findings.
        message = "No reviewable source files (only documentation, configuration, lock or generated files)"
        await run.log("review", f"{message} — nothing to review, no findings produced", "warn")
        return {"status": "skipped", "message": message, "files": 0, "reviewed": 0, "skipped": len(too_large), "failed": 0, "summary": counts_line(0, len(too_large), 0), "skippedFiles": too_large[:NAMES], "eligible": eligible}
    split = incremental.split(files, plan, changed) if plan else None
    if plan is not None:
        await _record_mode(run, job, plan, changed, split)
    todo, kept = split if split else (files, [])
    reused: list[dict] = []
    if kept and plan and plan.base:
        async with sessions() as db:
            reused = await incremental.reused_drafts(db, plan.base, kept)
        await run.log("review", f"{len(kept)} unchanged file{'s' * (len(kept) != 1)} reused from the earlier scan with {len(reused)} finding{'s' * (len(reused) != 1)}, carried over unchanged")
    await run.log("review", f"reviewing {len(todo)} of {eligible} source files, most important first" if not split else f"reviewing the {len(todo)} changed file{'s' * (len(todo) != 1)} of {len(files)} selected")
    if settings.analysis_engine == "builtin":
        await run.log("review", "using the built-in review (ANALYSIS_ENGINE=builtin: no container)")
        return await builtin_review(run, job, root, span, sessions, public, files, eligible, too_large, todo, kept, reused, split)
    if await asyncio.to_thread(local_model.needs_builtin, providers.access_of(public)):
        await run.log("review", "using the built-in review: small requests with structured answers, which this local model can serve")
        return await builtin_review(run, job, root, span, sessions, public, files, eligible, too_large, todo, kept, reused, split)
    if todo:
        try:
            await asyncio.to_thread(review.ensure_runtime, [p.host for p in chain.eligible("review", True)])  # every host, so the gate does not change with the repository
        except (review.ReviewError, OSError, subprocess.SubprocessError) as e:
            reason = str(e) if isinstance(e, review.ReviewError) else "Docker didn't respond — the code review engine runs in a container."
            if settings.builtin_analysis:
                await run.log("review", f"{reason} Using the built-in review instead (no container needed).", "warn")
                return await builtin_review(run, job, root, span, sessions, public, files, eligible, too_large, todo, kept, reused, split)
            await run.log("review", reason, "error")
            return {"status": "failed", "message": reason, "files": len(files), "reviewed": 0, "skipped": len(too_large), "failed": 0}
        try:
            await _preflight(run, chain, public)
        except review.ReviewError as e:
            await run.log("review", str(e), "error")
            return {"status": "failed", "message": str(e), "files": len(files), "reviewed": 0, "skipped": len(too_large), "failed": 0}

    batches = _chunks(todo, settings.review_files_per_batch)
    out_dir = settings.clones_dir.parent / "engine-out" / str(job.id)
    masked = settings.clones_dir.parent / "engine-out" / f"{job.id}-src"  # what the engine reads: secrets masked (Rule 7)
    drafts: list[dict] = []
    reviewed, budget, stopped_by = 0, settings.review_token_budget, None
    unreviewed: list[str] = []  # files the engine errored on (even after one retry)
    left_out: list[str] = []  # files the engine skipped on its own rules (never counted as reviewed)
    reviewed_paths: list[str] = []  # the files that really were reviewed: an incremental scan reuses their findings
    try:
        if batches:
            await asyncio.to_thread(review.masked_copy, root, masked)
        for i, paths in enumerate(batches):
            await run.log("review", f"reviewing {reviewed + 1}–{reviewed + len(paths)} of {len(todo)} files: {', '.join(paths)}")
            batch, problem = await _run_batch(run, chain, masked, paths, out_dir, f"cv-review-{job.id.hex[:8]}-{i}", budget, public)
            if problem == "auth":
                raise review.ReviewError("The code review engine's API key was rejected (invalid or expired). Update the key in backend/.env.local and re-scan.")
            if problem == "model":
                raise review.ReviewError("The configured review model isn't available on the model endpoint. Update the model in backend/.env.local and re-scan.")
            if problem == "usage_limit":
                stopped_by = batch.stderr[0]
                await run.log("review", f"skipped {', '.join(paths)}: {stopped_by}", "warn")
                break
            if problem:
                await run.log("review", f"skipped {', '.join(paths)}: {SKIPPED_BECAUSE[problem]}", "warn")
                if problem in ("rate_limit", "quota", "unavailable"):
                    stopped_by = {"rate_limit": RATE_LIMITED, "quota": "Every model endpoint's quota is used up for now"}.get(problem, "Every model endpoint is unavailable right now (rate-limited, out of quota or unreachable)")
                    if until := chain.unavailable_until("review", public):
                        stopped_by += f": {until}"  # every key is resting: say when the first one is back
                    break
            else:
                found = await asyncio.to_thread(review.parse, batch.result, root)
                dropped = len((batch.result or {}).get("comments") or []) - len(found)
                budget -= int(((batch.result or {}).get("summary") or {}).get("total_tokens") or 0)
                bad = review.failed_files(batch, paths)
                if bad:
                    # The engine exits 0 even when it errors on some files: retry those once, and never
                    # count a file as reviewed unless it was.
                    await run.log("review", f"the engine couldn't review {', '.join(bad)} (model error) — retrying once in {RETRY_WAIT}s", "warn")
                    await run.sleep(RETRY_WAIT)
                    retry, retry_problem = await _run_batch(run, chain, masked, bad, out_dir, f"cv-review-{job.id.hex[:8]}-{i}-retry", budget, public)
                    if retry_problem is None:
                        again = await asyncio.to_thread(review.parse, retry.result, root)
                        found += again
                        dropped += len((retry.result or {}).get("comments") or []) - len(again)
                        budget -= int(((retry.result or {}).get("summary") or {}).get("total_tokens") or 0)
                        bad = review.failed_files(retry, bad)
                    if bad:
                        await run.log("review", f"could not review {', '.join(bad)}: the model returned an invalid response twice", "warn")
                        unreviewed += bad
                skipped_by_engine = [p for p in review.filtered_files(batch, paths) if p not in bad]
                if skipped_by_engine:
                    left_out += skipped_by_engine
                    await run.log("review", f"the engine left out {', '.join(skipped_by_engine)} (its own rules skip tests and similar files): not counted as reviewed", "warn")
                drafts += found
                reviewed_paths += [p for p in paths if p not in bad and p not in skipped_by_engine]
                reviewed += len(paths) - len(bad) - len(skipped_by_engine)
                note = f" ({dropped} more dropped: duplicate or no valid location in the file)" if dropped else ""
                await run.log("review", f"{len(found)} finding{'s' * (len(found) != 1)} in {', '.join(p for p in paths if p not in bad and p not in skipped_by_engine) or 'the batch'}{note}")
            await run.update(progress=start + round((end - start) * (i + 1) / len(batches)))
            if budget <= 0 and i < len(batches) - 1:
                stopped_by = "This scan's review token budget was used up"
                await run.log("review", f"{stopped_by} — stopping after {reviewed} of {len(todo)} files", "warn")
                break
    except review.ReviewError as e:
        await run.log("review", str(e), "error")
        return {"status": "failed", "message": str(e), "files": len(files), "reviewed": reviewed, "skipped": len(too_large), "failed": len(unreviewed)}
    finally:
        await asyncio.to_thread(clone.rmtree, out_dir)
        await asyncio.to_thread(clone.rmtree, masked)

    if reviewed == 0 and todo:
        message = f"{stopped_by or 'The code review engine could not review any file'} — try again later."
        await run.log("review", message, "error")
        return {"status": "failed", "message": message, "files": len(files), "reviewed": 0, "skipped": len(too_large), "failed": len(unreviewed)}
    stored = await store_findings(job, drafts + reused, sessions)
    notes = []
    if stopped_by:
        notes.append(f"{stopped_by}: reviewed {reviewed} of {len(todo)} files")
    if unreviewed:
        notes.append(f"{len(unreviewed)} of {len(todo)} files could not be reviewed: {', '.join(unreviewed)}")
    note = "; ".join(notes) or None
    summary = counts_line(reviewed + len(kept), len(too_large), len(unreviewed), len(todo) - reviewed - len(unreviewed) - len(left_out), eligible - len(files), len(left_out))
    if split:
        summary += f" ({len(todo)} changed, {len(kept)} reused unchanged)"
    await run.log("review", f"review finished · {stored} findings · {summary}" + (f" ({note})" if note else ""))
    return {
        "status": "done", "message": note, "files": len(files), "eligible": eligible, "reviewed": reviewed + len(kept), "findings": stored,
        "skipped": len(too_large), "failed": len(unreviewed), "filtered": len(left_out), "summary": summary,
        "reused": len(kept), "changed": len(todo) if split else None,
        "skippedFiles": too_large[:NAMES], "failedFiles": unreviewed[:NAMES], "filteredFiles": left_out[:NAMES], "reviewedFiles": reviewed_paths + kept,
        "tokens": settings.review_token_budget - budget,  # what the engine reported spending (a count, never a model name)
    }


async def builtin_review(
    run: Run, job: ScanJob, root: Path, span: tuple[int, int], sessions: async_sessionmaker, public, files: list[str], eligible: int,
    too_large: list[str], todo: list[str], kept: list[str], reused: list[dict], split,
) -> dict:
    """The code review without its container (app.direct): the same files, asked about directly. Same stage record."""
    start, end = span

    async def progress(done: float) -> None:
        await run.update(progress=start + round((end - start) * done))

    result = await direct.analyse(root, "review", public, lambda m, level: run.log("review", m, level), run.sleep, progress, paths=todo)
    reviewed, unreadable, unreached = result["reviewed"], result["failed"], result["unreached"]
    if not reviewed and todo:
        message = f"{result['stopped'] or 'The code review could not review any file'} — try again later."
        await run.log("review", message, "error")
        return {"status": "failed", "message": message, "files": len(files), "reviewed": 0, "skipped": len(too_large), "failed": len(unreadable)}
    stored = await store_findings(job, result["drafts"] + reused, sessions, engine_version=f"built-in review {direct.VERSION}")
    notes = [f"{result['stopped']}: reviewed {len(reviewed)} of {len(todo)} files"] if result["stopped"] else []
    if unreadable:
        notes.append(f"{len(unreadable)} of {len(todo)} files could not be reviewed: {', '.join(unreadable)}")
    note = "; ".join(notes) or None
    summary = counts_line(len(reviewed) + len(kept), len(too_large), len(unreadable), len(unreached), eligible - len(files))
    if split:
        summary += f" ({len(todo)} changed, {len(kept)} reused unchanged)"
    await run.log("review", f"review finished · {stored} findings · {summary}" + (f" ({note})" if note else ""))
    return {
        "status": "done", "message": note, "files": len(files), "eligible": eligible, "reviewed": len(reviewed) + len(kept), "findings": stored,
        "skipped": len(too_large), "failed": len(unreadable), "filtered": 0, "summary": summary, "reused": len(kept), "changed": len(todo) if split else None,
        "skippedFiles": too_large[:NAMES], "failedFiles": unreadable[:NAMES], "filteredFiles": [], "reviewedFiles": reviewed + kept, "builtin": True,
    }


async def builtin_security(run: Run, job: ScanJob, root: Path, span: tuple[int, int], sessions: async_sessionmaker, public) -> dict:
    """The security review without the security engine's container (app.direct): the most security-relevant files,
    asked about directly. Its findings are AI suggestions: nothing is validated without the sandbox."""
    start, end = span

    async def progress(done: float) -> None:
        await run.update(progress=start + round((end - start) * done))

    await run.log("security", "built-in security review started · the most security-relevant source files, secrets masked · findings are AI suggestions (no sandbox proof)")
    result = await direct.analyse(root, "security", public, lambda m, level: run.log("security", m, level), run.sleep, progress)
    if not result["files"]:
        message = "No source files the security review can analyse"
        await run.log("security", f"{message} — nothing to scan, no findings produced", "warn")
        return {"status": "skipped", "message": message, "files": 0}
    if not result["reviewed"]:
        message = f"{result['stopped'] or 'The model answered, but none of its answers could be read'} — try again later."
        await run.log("security", message, "error")
        return {"status": "failed", "message": message, "files": len(result["files"]), "builtin": True}
    stored, merged = await store_security_findings(job, result["drafts"], sessions, engine_version=f"built-in security {direct.VERSION}")
    notes = [f"{merged} also flagged by the code review at the same place (merged)"] if merged else []
    if result["failed"]:
        notes.append(f"{len(result['failed'])} file{'s' * (len(result['failed']) != 1)} couldn't be analysed (the model's answer was unreadable): {', '.join(result['failed'])}")
    record = {"files": len(result["reviewed"]), "findings": stored, "validated": 0, "builtin": True}
    if result["stopped"]:
        note = f"{result['stopped']}: {len(result['reviewed'])} of {len(result['files'])} files analysed. The {stored} finding{'s' * (stored != 1)} found so far {'are' if stored != 1 else 'is'} kept."
        await run.log("security", note, "warn")
        return {**record, "status": "partial", "message": " ".join([note, *notes])}
    await run.log("security", f"security scan finished · {stored} finding{'s' * (stored != 1)} in {len(result['reviewed'])} files" + (f" · {'; '.join(notes)}" if notes else ""))
    return {**record, "status": "done", "message": "; ".join(notes) or None}


async def security_stage(run: Run, job: ScanJob, root: Path, span: tuple[int, int], sessions: async_sessionmaker, public: "bool | providers.Access" = False) -> dict:
    """The security engine (Strix) over a masked copy of the clone. Returns the stage record for
    scan_jobs.stages["security"]: done | partial (stopped early, findings so far kept) | failed | skipped.
    Never raises for engine trouble: the stage fails, the job goes on."""
    start, end = span
    await run.update(status="security", progress=start)
    if not settings.security_engine_enabled:
        await run.log("security", "security engine turned off on this server (SECURITY_ENGINE_ENABLED=false) — not started", "warn")
        return {"status": "skipped", "message": "The security engine is turned off on this server"}
    if await asyncio.to_thread(local_model.too_small_for_security, providers.access_of(public)):  # never a quiet downgrade
        await run.log("security", f"{local_model.TOO_SMALL} — security stage skipped, no findings produced", "warn")
        return {"status": "skipped", "message": local_model.TOO_SMALL, "localContext": True}
    if settings.analysis_engine == "builtin":
        if not direct.configured("security", public):
            message = providers.unavailable("security", providers.access_of(public))
            await run.log("security", f"{message} — security stage skipped, no findings produced", "warn")
            return {"status": "skipped", "message": message}
        return await builtin_security(run, job, root, span, sessions, public)
    if not providers.chain().configured("security", public):
        if settings.builtin_analysis and direct.configured("security", public):
            # No endpoint for the security engine, but one for the review: the built-in security review's requests are small.
            return await builtin_security(run, job, root, span, sessions, public)
        message = providers.unavailable("security", providers.access_of(public))
        await run.log("security", f"{message} — security stage skipped, no findings produced", "warn")
        return {"status": "skipped", "message": message}

    scratch = security.scratch_dir(job.id)
    prelude: queue.Queue = queue.Queue()
    try:
        try:
            cli = await asyncio.to_thread(security.ensure_runtime, prelude)
        except (security.SecurityError, OSError, subprocess.SubprocessError) as e:
            await _drain(run, prelude)
            reason = str(e) if isinstance(e, security.SecurityError) else "Docker didn't respond — the security engine runs its sandbox in a container."
            if settings.builtin_analysis and direct.configured("security", public):
                await run.log("security", f"{reason} Using the built-in security review instead (no container needed).", "warn")
                return await builtin_security(run, job, root, span, sessions, public)
            await run.log("security", reason, "error")
            return {"status": "failed", "message": reason}
        await _drain(run, prelude)

        prepared = await asyncio.to_thread(security.prepare_source, root, scratch / "repo")
        if not prepared.files:
            message = "No source files the security engine can analyse"
            await run.log("security", f"{message} — nothing to scan, no findings produced", "warn")
            return {"status": "skipped", "message": message, "files": 0}
        extras = []
        if prepared.left_out:
            extras.append(f"{prepared.left_out} lower-priority files left out (limit {settings.security_max_files} files / {_size(settings.security_max_bytes)})")
        if prepared.too_large:
            extras.append(f"{prepared.too_large} over {security.MAX_ENGINE_FILE_BYTES // 1000} KB skipped")
        await run.log(
            "security",
            f"security engine started · {prepared.files} source files ({_size(prepared.bytes)}, secrets masked) · quick scan, up to {settings.security_max_turns} steps and {settings.security_timeout_minutes} minutes"
            + (f" · {'; '.join(extras)}" if extras else ""),
        )

        run_id = f"cv-{job.id.hex[:12]}"
        outcome, gateway = await run.security_engine(prepared, scratch, run_id, cli, span, public)
        if outcome.run_dir:
            drafts, stats = await asyncio.to_thread(security.parse, outcome.run_dir, root)
        else:
            drafts, stats = [], {"unplaced": 0, "validated": 0}
        if gateway.scripted and not security.ALLOW_SCRIPTED:
            # Answers came from the scripted test model: whatever it "found" is not a real result.
            message = "The security engine's answers came from a scripted test model, so its results were discarded."
            await run.log("security", message, "error")
            return {"status": "failed", "message": message, "files": prepared.files, "scripted": True}
        problem = security.classify(outcome, gateway, len(drafts))
        stored = merged = 0
        if drafts:
            stored, merged = await store_security_findings(job, drafts, sessions)
        record = {
            "files": prepared.files, "findings": stored, "validated": stats["validated"] if stored else 0, "turns": outcome.turns,
            "requests": gateway.requests, "scripted": gateway.scripted, "rateLimited": gateway.rate_limited, "waitedSeconds": round(gateway.waited), "switches": gateway.switches,
            "tokens": gateway.tokens,
        }
        notes = []
        if stats["unplaced"]:
            n = stats["unplaced"]
            notes.append(f"{n} reported issue{'s' * (n != 1)} couldn't be placed at a line in the code and {'were' if n != 1 else 'was'} left out")
        if merged:
            notes.append(f"{merged} also flagged by the code review at the same place (merged)")
        if problem and not stored and settings.builtin_analysis and direct.configured("security", public):
            # The engine stopped without finding anything (its ~54,000-token requests are more than free tiers take, the
            # endpoints were busy, Docker went away...): the built-in review's small requests often still get through.
            await run.log("security", f"{problem[1]} Using the built-in security review instead.", "warn")
            return await builtin_security(run, job, root, span, sessions, public)
        if problem:
            kind, message = problem
            record["kind"] = kind
            await run.log("security", message, "error")
            if stored:
                note = f"{message} Stopped early: the {stored} finding{'s' * (stored != 1)} reported before that {'are' if stored != 1 else 'is'} kept."
                await run.log("security", note, "warn")
                return {**record, "status": "partial", "message": " ".join([note, *notes])}
            return {**record, "status": "failed", "message": message}
        done = f"security scan finished · {stored} finding{'s' * (stored != 1)}"
        if stats["validated"]:
            done += f" ({stats['validated']} validated with a proof of concept in the sandbox)"
        await run.log("security", done + (f" · {'; '.join(notes)}" if notes else ""))
        return {**record, "status": "done", "message": "; ".join(notes) or None}
    finally:
        await asyncio.to_thread(security.cleanup_scratch, scratch)


def _worker_states(stages: dict) -> dict:
    """The engine run record's per-Worker states, keyed by Worker kind (never a product or model name)."""
    out: dict = {}
    for kind, stage_name in (("reviewer", "review"), ("attacker", "security"), ("auditor", "auditor")):
        stage = stages.get(stage_name)
        if stage is None:
            continue
        out[kind] = {k: stage.get(k) for k in ("status", "message", "findings", "files", "reviewed", "validated", "seconds", "built") if stage.get(k) is not None}
        out[kind].setdefault("status", stage.get("status"))
    return out


async def verifier_stage(run: Run, job: ScanJob, root: Path, sessions: async_sessionmaker, access: providers.Access) -> dict:
    """Hybrid's cloud step: the most severe AI suggestions get a second look (engine.verifier). What it says is kept on the finding
    as a note; no tier changes. It never fails the scan: when it can't run, the stage says why."""
    rank = {s: i for i, s in enumerate(review.SEVERITIES)}
    async with sessions() as db:
        rows = (await db.scalars(select(Finding).where(Finding.scan_job_id == job.id, Finding.evidence_tier == "ai_suggestion"))).all()
    rows = sorted(rows, key=lambda f: rank.get(f.severity, 9))[: verifier.SECOND_LOOKS]
    if not rows:
        return {"status": "skipped", "message": "No AI suggestion to check"}
    result, notes = await verifier.second_look(rows, root, access)
    async with sessions() as db:
        for finding_id, note in notes.items():
            finding = await db.get(Finding, finding_id)
            if finding is not None:
                finding.raw = {**(finding.raw or {}), "secondLook": note}
        await db.commit()
    await run.log("system", f"verifier · {result.get('message') or str(result.get('checked', 0)) + ' findings checked, masked excerpts only'}", "warn" if result["status"] != "done" else "info")
    return result


async def auditor_stage(run: Run, job: ScanJob, root: Path, sessions: async_sessionmaker, public: "bool | providers.Access" = False, threat_model: str | None = None):
    """The Auditor Worker (engine.auditor): build-then-audit-offline. Returns (stage record, Coverage). Never raises for
    engine trouble — the stage fails and the scan goes on (Stage 6: one Worker failing never fails the scan). Its
    findings are stored exactly like the attacker's (store_security_findings), so the Verifier's dedupe applies."""
    from app.engine import auditor as auditor_mod
    from app.engine import record as rec
    from app.engine.protocol import Coverage

    worker = auditor_mod.AuditorWorker()
    stop = threading.Event()
    access = providers.access_of(public)
    ctx = rec.context(job, type("R", (), {"id": job.repository_id})(), root, access, threat_model, stop=stop)

    async def emit(kind: str, payload: dict) -> None:
        if kind == "log":
            await run.log("security", payload["message"], payload.get("level", "info"))

    avail = await worker.availability(ctx)
    if not avail.ok:
        await run.log("security", f"auditor unavailable: {avail.reason}", "warn")
        return {"status": "skipped", "message": avail.reason}, Coverage()

    async def watch_cancel():
        while not stop.is_set():
            if not await run.alive():
                stop.set()
                return
            await asyncio.sleep(TICK)

    watcher = asyncio.ensure_future(watch_cancel())
    try:
        result = await worker.run(ctx, emit)
    except (Gone, asyncio.CancelledError):
        stop.set()
        raise
    except Exception:  # noqa: BLE001 - the auditor failing never fails the scan
        log.exception("auditor worker failed on job %s", job.id)
        return {"status": "failed", "message": "The auditor stopped unexpectedly."}, Coverage()
    finally:
        stop.set()
        watcher.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await watcher

    stored = merged = 0
    if result.findings:
        stored, merged = await store_security_findings(job, result.findings, sessions, engine_version=f"auditor {auditor_mod.VERSION}")
    record = {**result.record, "status": result.status, "findings": stored}
    if result.message:
        record["message"] = result.message
    await run.log("security", f"auditor finished · {stored} finding{'s' * (stored != 1)}" + (f" ({result.message})" if result.message else ""))
    return record, (result.coverage or Coverage())


async def rules_stage(run: Run, job: ScanJob, root: Path, sessions: async_sessionmaker, enabled: bool = True) -> dict:
    """The deterministic rule pack (app.rules) over the clone: no model call, so it runs on every scan, after the engines.
    A hit that a finding of this scan already covers is not stored again: it is attached to that finding as corroboration
    ("Confirmed by rule"), which keeps its own tier and is counted once. Returns the stage record for stages["rules"]."""
    if not enabled:
        await run.log("system", "deterministic rules turned off in Settings: not run")
        return {"status": "skipped", "message": "Turned off in Settings", "version": rules.VERSION}
    t = time.monotonic()
    try:
        drafts, files = await asyncio.to_thread(rules.scan, root)
    except Exception:  # noqa: BLE001 - a broken rule must never fail the scan
        log.exception("rule pack failed on job %s", job.id)
        await run.log("system", "the deterministic rules could not run on this scan", "warn")
        return {"status": "failed", "version": rules.VERSION}
    async with sessions() as db:
        existing = [
            {"id": f.id, "file_path": f.file_path, "start_line": f.start_line, "end_line": f.end_line, "category": f.category, "fingerprint": f.fingerprint}
            for f in (await db.scalars(select(Finding).where(Finding.scan_job_id == job.id))).all()
        ]
    new, confirms = [], {}
    for d in drafts:
        if (hit := rules.covering(d, existing)) is None:
            new.append(d)
        else:
            confirms.setdefault(hit["id"], []).append(rules.corroboration(d))
    if confirms:
        async with sessions() as db:
            for f in (await db.scalars(select(Finding).where(Finding.id.in_(list(confirms))))).all():
                seen = {c["ruleId"] for c in f.corroboration or []}
                added = []
                for c in confirms[f.id]:
                    if c["ruleId"] not in seen:
                        seen.add(c["ruleId"])
                        added.append(c)
                f.corroboration = [*(f.corroboration or []), *added]
            await db.commit()
    stored = await store_findings(job, new, sessions, engine_version=f"rules {rules.VERSION}") if new else 0
    covered = len(drafts) - len(new)
    await run.log(
        "system",
        f"deterministic rules ({len(rules.RULES)} patterns, {files} files): {stored} new finding{'s' * (stored != 1)}"
        + (f", {covered} confirmed a finding an engine already reported (attached to it, not counted twice)" if covered else "")
        + " · these rules cover only a few common patterns",
    )
    return {"status": "done", "files": files, "findings": stored, "covered": covered, "corroborated": len(confirms), "rules": len(rules.RULES), "version": rules.VERSION, "seconds": round(time.monotonic() - t, 1)}


async def _drain(run: Run, lines: queue.Queue) -> None:
    while not lines.empty():
        await run.log("security", lines.get_nowait())


async def _resolved_and_back(db, job: ScanJob, prints: list[str]) -> set[str]:
    """Fingerprints that a re-check confirmed Resolved and that no scan since then reported open: if this scan reports one, it
    has come back. (One that a later scan already reopened is simply still open, not reopened again.)"""
    resolved = (
        await db.execute(
            select(Finding.fingerprint, func.max(Finding.resolved_at))
            .join(ScanJob, ScanJob.id == Finding.scan_job_id)
            .where(ScanJob.repository_id == job.repository_id, Finding.fingerprint.in_(prints), Finding.status == "resolved", ScanJob.id != job.id)
            .group_by(Finding.fingerprint)
        )
    ).all()
    if not resolved:
        return set()
    last_open = dict(
        (
            await db.execute(
                select(Finding.fingerprint, func.max(ScanJob.finished_at))
                .join(ScanJob, ScanJob.id == Finding.scan_job_id)
                .where(ScanJob.repository_id == job.repository_id, Finding.fingerprint.in_([r[0] for r in resolved]), Finding.status == "open", ScanJob.id != job.id)
                .group_by(Finding.fingerprint)
            )
        ).all()
    )
    return {fp for fp, at in resolved if not last_open.get(fp) or last_open[fp] < at}


async def store_findings(job: ScanJob, drafts: list[dict], sessions: async_sessionmaker, engine_version: str | None = None) -> int:
    """Insert this job's findings with their explanations. A finding whose fingerprint (same file,
    same code, same kind of issue) was dismissed in an earlier scan of this repository stays dismissed."""
    async with sessions() as db:
        prints = [d["fingerprint"] for d in drafts]
        earlier = (
            await db.execute(
                select(Finding.fingerprint, Finding.status, Finding.dismissed_reason, Finding.dismissed_at, Finding.dismissed_note)
                .join(ScanJob, ScanJob.id == Finding.scan_job_id)
                .where(ScanJob.repository_id == job.repository_id, Finding.fingerprint.in_(prints), Finding.status.not_in(("open", "resolved")))
                .order_by(Finding.dismissed_at)
            )
        ).all()
        dismissed = {row.fingerprint: row for row in earlier}  # latest decision wins
        came_back = await _resolved_and_back(db, job, prints)
        for draft in drafts:
            explanation = {k: assist.dedupe_sentences(v) if isinstance(v, str) else v for k, v in draft.pop("explanation").items()}
            draft["message"] = assist.dedupe_sentences(draft.get("message") or "")
            prior = dismissed.get(draft["fingerprint"])
            if prior:
                draft.update(status=prior.status, dismissed_reason=prior.dismissed_reason, dismissed_at=prior.dismissed_at, dismissed_note=prior.dismissed_note)
            elif draft["fingerprint"] in came_back:
                draft.update(reopened_at=_now())  # Resolved by a re-check, and the same code is back: open again, and say so
            finding_id = (await db.execute(insert(Finding).values(scan_job_id=job.id, **draft).returning(Finding.id))).scalar_one()
            await db.execute(insert(AiExplanation).values(finding_id=finding_id, engine_version=engine_version or f"open-code-review {review.VERSION}", **explanation))
        await db.commit()
    return len(drafts)


async def store_security_findings(job: ScanJob, drafts: list[dict], sessions: async_sessionmaker, engine_version: str | None = None) -> tuple[int, int]:
    """Store the security engine's findings, then fold in any Code Review finding about the same thing:
    a review finding in the security category that overlaps a security finding's lines is the same issue
    seen by the other engine. The security finding stays (it carries the stronger evidence) and keeps the
    review engine's wording as a second view when it says something different; the duplicate row goes, so
    nothing is counted twice. Review findings of other kinds at the same place stay as separate findings.
    Returns (findings stored, review duplicates merged)."""
    stored = await store_findings(job, drafts, sessions, engine_version=engine_version or f"strix {security.VERSION}")
    merged = 0
    async with sessions() as db:
        rows = (
            await db.execute(
                select(Finding, AiExplanation)
                .outerjoin(AiExplanation, AiExplanation.finding_id == Finding.id)
                .where(Finding.scan_job_id == job.id)
            )
        ).all()
        sec = [(f, e) for f, e in rows if f.engine == "security"]
        for rev in [f for f, _ in rows if f.engine == "review" and f.category == "security-smell"]:
            twin = next(((s, e) for s, e in sec if s.file_path == rev.file_path and s.start_line <= rev.end_line and rev.start_line <= s.end_line), None)
            if twin is None:
                continue
            _, twin_expl = twin
            view = f"Code review also flagged this: {rev.title}"
            if twin_expl is not None and rev.title.strip().lower() not in twin_expl.what.lower():
                twin_expl.what = f"{twin_expl.what}\n\n{view}"[:1700]
            await db.execute(delete(Finding).where(Finding.id == rev.id))  # its explanation goes with it (cascade)
            merged += 1
        await db.commit()
    return stored, merged


async def _run(job_id: uuid.UUID) -> None:
    engine = create_async_engine(settings.database_url, poolclass=NullPool)
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    redis = Redis.from_url(settings.redis_url)
    try:
        async with sessions() as db:
            # Claimed in one statement, so a job the worker and the API's runner (app.runner) both see runs only once.
            job = (
                await db.execute(update(ScanJob).where(ScanJob.id == job_id, ScanJob.status == "queued").values(status="cloning").returning(ScanJob))
            ).scalar_one_or_none()
            await db.commit()
            if job is None:
                return  # cancelled or removed before it started, or already taken
            providers.owner.set(job.user_id)  # this scan's model tokens count for its account (the Usage page)
            repo = await db.get(Repository, job.repository_id)
            user = await db.get(User, job.user_id)
        run = Run(sessions, redis, job)
        if killswitch.engaged_sync():  # queued before the switch was thrown: it never starts
            await _fail(run, killswitch.STOPPED)
            return
        try:
            await execute(run, job, repo, user, sessions)
        except LocalDown:
            with contextlib.suppress(Gone):
                await run.update(status=events.WAITING_LOCAL, progress=0)
                await run.log("system", "Waiting for local model. Nothing was sent to the cloud. Retry once it is running.", "warn")
        except (Gone, clone.Stopped):
            # Cancelled (the API already logged it) or removed: if the repository is gone, so is its clone.
            async with sessions() as db:
                if await db.get(Repository, repo.id) is None:
                    await asyncio.to_thread(remove_clones, repo.id)
        except clone.CloneError as e:
            await _fail(run, str(e))
        except Exception:
            log.exception("scan %s failed", job_id)  # messages here never contain the token
            await _fail(run, "The scan failed unexpectedly. Re-scan to try again.")
    finally:
        await usage.flush()  # the review engine's and the security gateway's tokens
        await redis.aclose()
        await engine.dispose()


async def _fail(run: Run, message: str) -> None:
    with contextlib.suppress(Gone):
        await run.update(status="failed", error=message, finished_at=_now())
        await run.log("system", message, "error", closing=True)


def run_scan(job_id: str) -> None:
    """RQ entry point (enqueued by app.events.enqueue)."""
    asyncio.run(_run(uuid.UUID(job_id)))
