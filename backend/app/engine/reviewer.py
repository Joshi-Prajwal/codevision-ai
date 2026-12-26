"""The Reviewer Worker: line-by-line code review (Open Code Review, engines/open-code-review).

This is a thin Worker wrapper over the existing, tested review runner (app.review). The engine runs from the vendored
source image inside the sandbox policy (app.review already applies it), reads a masked copy of the clone, and parses the
engine's JSON into the finding schema. When the engine's output cannot be parsed the raw text is kept as masked evidence
and the finding stays "AI suggestion"; no field is invented.

The Lead drives the production scan through app.pipeline.review_stage (the same code), which adds incremental review,
live progress and persistence. This Worker is the uniform-protocol face of the Reviewer, used by the benchmark and the
Lead's planning/coverage so all three Workers look the same."""

from __future__ import annotations

import asyncio
import queue
import threading
from pathlib import Path

from app import clone, providers, review
from app.config import settings
from app.engine import sandbox
from app.engine.protocol import Availability, Capabilities, Coverage, Emit, JobContext, WorkerResult


class ReviewerWorker:
    name = "reviewer"

    def capabilities(self) -> Capabilities:
        return Capabilities(
            kind="reviewer",
            languages=frozenset(review.REVIEWABLE),
            needs_docker=settings.analysis_engine != "builtin",
            needs_model=True,
            proposes_fixes=False,
            proposes_reproducers=False,
            whole_repo=False,
        )

    async def availability(self, ctx: JobContext) -> Availability:
        if settings.engine_kill_switch:
            return Availability(False, "the engine is turned off on this server")
        if not settings.engine_reviewer_enabled:
            return Availability(False, "the reviewer is turned off on this server")
        if not providers.chain().configured("review", ctx.access):
            return Availability(False, providers.unavailable("review", ctx.access))
        if settings.analysis_engine != "builtin" and not sandbox.docker_available():
            # The built-in review can still run without Docker (app.direct); say the sandbox is the thing missing.
            if not settings.builtin_analysis:
                return Availability(False, "sandbox not available")
        return Availability(True)

    async def plan(self, ctx: JobContext) -> Coverage:
        return await asyncio.to_thread(_plan_review, ctx.root)

    async def run(self, ctx: JobContext, emit: Emit) -> WorkerResult:
        """Run the review engine over the clone and return findings. Used by the benchmark and the Lead; the production
        pipeline calls app.pipeline.review_stage instead (same engine, plus incremental and persistence)."""
        chain = providers.chain()
        files, eligible, too_large = await asyncio.to_thread(review.pick_files, ctx.root, settings.review_max_files)
        if not files:
            return WorkerResult("skipped", message="No reviewable source files")
        cov = await self.plan(ctx)
        masked = ctx.root.parent / f"{ctx.root.name}-reviewer-src"
        out_dir = ctx.root.parent / f"{ctx.root.name}-reviewer-out"
        drafts: list[dict] = []
        reviewed: list[str] = []
        budget = settings.review_token_budget
        try:
            await asyncio.to_thread(review.masked_copy, ctx.root, masked)
            for i in range(0, len(files), settings.review_files_per_batch):
                if ctx.is_cancelled():
                    return WorkerResult("partial", drafts, cov, "cancelled", {"reviewed": len(reviewed)})
                batch_paths = files[i : i + settings.review_files_per_batch]
                await emit("log", {"source": "review", "message": f"reviewing {', '.join(batch_paths)}"})
                provider = chain.pick("review", public=ctx.access)
                if provider is None:
                    cov = _mark_unreached(cov, files[i:], "every model endpoint is unavailable")
                    return WorkerResult("partial" if drafts else "failed", drafts, cov, "AI unavailable", {"reviewed": len(reviewed)})
                batch = await asyncio.to_thread(review.run_batch, masked, batch_paths, out_dir, f"cv-review-{ctx.job_id.hex[:8]}-{i}", budget, threading.Event(), queue.Queue(), provider)
                if review.classify(batch) in (None, "timeout", "error"):
                    found = await asyncio.to_thread(review.parse, batch.result, ctx.root)
                    drafts += found
                    reviewed += [p for p in batch_paths if p not in review.failed_files(batch, batch_paths)]
                    for f in found:
                        await emit("finding", {"finding": f})
                else:
                    cov = _mark_unreached(cov, files[i:], "the model endpoint could not take the batch")
                    return WorkerResult("partial" if drafts else "failed", drafts, cov, "stopped early", {"reviewed": len(reviewed)})
        finally:
            await asyncio.to_thread(clone.rmtree, masked)
            await asyncio.to_thread(clone.rmtree, out_dir)
        cov = _narrow_examined(cov, reviewed)
        await emit("coverage", {"worker": self.name, "coverage": cov.summary()})
        return WorkerResult("done", drafts, cov, record={"reviewed": len(reviewed), "eligible": eligible, "skipped": len(too_large), "findings": len(drafts)})


def _plan_review(root: Path) -> Coverage:
    """Every reviewable source file is in scope; lock/generated/test/too-large files are excluded honestly."""
    cov = Coverage()
    files, _, too_large = review.pick_files(root, settings.review_max_files)
    picked = set(files)
    for f in clone.tree(root):
        path = f["path"]
        if path in picked:
            lines = _line_count(root, path)
            cov.mark(path, lines, range(1, lines + 1))
        elif path in too_large:
            cov.exclude(path, f"over {review.MAX_REVIEW_BYTES // 1000} KB (too big for one review)")
        elif f["language"] not in review.REVIEWABLE:
            cov.exclude(path, "not a reviewable source language")
        elif review.TESTS.search(path) or review.GENERATED.search(path) or path.rsplit("/", 1)[-1].lower() in review.LOCKFILES:
            cov.exclude(path, "tests, generated or lock file")
        else:
            cov.uncovered(path, f"not picked (per-scan limit of {settings.review_max_files} files)")
    return cov


def _line_count(root: Path, path: str) -> int:
    try:
        return len(clone.read_raw(root, path).split("\n"))
    except (OSError, PermissionError):
        return 0


def _mark_unreached(cov: Coverage, paths: list[str], reason: str) -> Coverage:
    for p in paths:
        cov.examined.pop(p, None)
        cov.uncovered(p, reason)
    return cov


def _narrow_examined(cov: Coverage, reviewed: list[str]) -> Coverage:
    """Keep examined lines only for files the engine really reviewed; the rest become "not reached" honestly."""
    done = set(reviewed)
    for path in list(cov.examined):
        if path not in done:
            cov.examined.pop(path, None)
            cov.uncovered(path, "planned but not reached before the scan ended")
    return cov
