"""The Lead: plan the coverage map, schedule the Workers, stream events, and record what each covered.

The Lead is the engine's orchestrator. Given a JobContext and a list of Workers it:

  * **plans** every Worker's coverage slice first, so the coverage map lists every file and line range assigned, by
    Worker, with excluded paths named honestly — even for a Worker that turns out unavailable (its slice shows as "not
    covered", with the reason);
  * **checks availability** honestly and skips an unavailable Worker with its reason (the rules layer still runs; nothing
    is faked);
  * **schedules** the available Workers in parallel up to ENGINE_MAX_PARALLEL at once, each with its own wall-clock
    timeout and cancellation (when the scan is cancelled the Workers' sandboxes and gateway tokens are torn down by the
    Workers themselves on the stop event); one Worker failing never fails the scan;
  * **streams** events through one emit callback (stage, worker started/finished/unavailable, finding, coverage); the
    Lead keeps the existing event names and only adds fields, and the UI shows one engine, "CodeVision Engine";
  * returns the per-Worker results, the merged coverage and the Worker states for the engine run record.

The production pipeline (app.pipeline) runs the reviewer and attacker through their own stage functions (which add
incremental review, live progress and persistence) and uses this Lead to add the auditor and to record coverage; the
benchmark runs the Workers straight through the Lead. The scheduling, timeout, cancellation and coverage logic lives
here either way."""

from __future__ import annotations

import asyncio
import logging
import time

from app.config import settings
from app.engine.protocol import Availability, Coverage, Emit, JobContext, Worker, WorkerResult, merge_coverage

log = logging.getLogger("codevision.engine.lead")


async def plan_all(ctx: JobContext, workers: list[Worker]) -> dict[str, Coverage]:
    """Each Worker's planned coverage slice (before anything runs), by Worker name."""
    slices = await asyncio.gather(*[_safe_plan(w, ctx) for w in workers])
    return {w.name: cov for w, cov in zip(workers, slices)}


async def _safe_plan(worker: Worker, ctx: JobContext) -> Coverage:
    try:
        return await worker.plan(ctx)
    except Exception:  # noqa: BLE001 - a Worker's planning must never fail the scan
        log.exception("worker %s failed to plan", worker.name)
        return Coverage()


async def run_workers(ctx: JobContext, workers: list[Worker], emit: Emit) -> dict:
    """Plan, schedule and run the Workers. Returns {"results": {name: WorkerResult}, "coverage": Coverage,
    "states": {name: {"status", "message", ...}}}. Never raises for a Worker's trouble."""
    plans = await plan_all(ctx, workers)
    sem = asyncio.Semaphore(max(1, settings.engine_max_parallel))
    results: dict[str, WorkerResult] = {}
    states: dict[str, dict] = {}

    async def one(worker: Worker) -> None:
        avail = await _safe_availability(worker, ctx)
        if not avail.ok:
            await emit("log", {"source": "system", "message": f"CodeVision Engine: an analysis is unavailable — {avail.reason}", "level": "warn"})
            slice_cov = plans.get(worker.name) or Coverage()
            for path, total in slice_cov.totals.items():
                if not slice_cov.examined.get(path):
                    slice_cov.uncovered(path, f"not covered: {avail.reason}")
                slice_cov.examined.pop(path, None)
            results[worker.name] = WorkerResult("skipped", [], slice_cov, avail.reason)
            states[worker.name] = {"status": "skipped", "message": avail.reason, "availabilityNote": avail.reason}
            return
        async with sem:
            if ctx.is_cancelled():
                results[worker.name] = WorkerResult("skipped", [], plans.get(worker.name), "cancelled")
                states[worker.name] = {"status": "skipped", "message": "cancelled"}
                return
            await emit("log", {"source": "system", "message": f"CodeVision Engine: an analysis started"})
            t0 = time.monotonic()
            try:
                timeout = ctx.deadline_seconds or settings.engine_sandbox_timeout_seconds
                res = await asyncio.wait_for(worker.run(ctx, emit), timeout=timeout)
            except asyncio.TimeoutError:
                res = WorkerResult("failed", [], _unreached(plans.get(worker.name), "the analysis reached its time limit"), "the analysis reached its time limit")
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - one Worker failing never fails the scan
                log.exception("worker %s failed", worker.name)
                res = WorkerResult("failed", [], _unreached(plans.get(worker.name), "the analysis stopped unexpectedly"), "the analysis stopped unexpectedly")
            res.record["seconds"] = round(time.monotonic() - t0, 1)
            results[worker.name] = res
            states[worker.name] = {"status": res.status, "message": res.message, **res.record}
            await emit("log", {"source": "system", "message": f"CodeVision Engine: an analysis finished ({res.status})"})

    await asyncio.gather(*[one(w) for w in workers])
    coverage = merge_coverage([r.coverage for r in results.values() if r.coverage])
    return {"results": results, "coverage": coverage, "states": states}


def _unreached(cov: Coverage | None, reason: str) -> Coverage:
    """A plan turned into coverage for a Worker that did not run: nothing is examined, every planned file is not covered."""
    cov = cov or Coverage()
    for path, total in cov.totals.items():
        if not cov.examined.get(path):
            cov.uncovered(path, f"not covered: {reason}")
    cov.examined.clear()
    return cov


async def _safe_availability(worker: Worker, ctx: JobContext) -> Availability:
    try:
        return await worker.availability(ctx)
    except Exception:  # noqa: BLE001
        log.exception("worker %s availability check failed", worker.name)
        return Availability(False, "the analysis could not start")
