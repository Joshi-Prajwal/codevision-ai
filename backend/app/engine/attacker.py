"""The Attacker Worker: sandboxed proof-of-concept security testing (Strix, engines/strix).

A thin Worker wrapper over the existing, tested security runner (app.security) and its model gateway (app.gateway). The
engine runs from the vendored source install inside its own sandbox under the sandbox policy, reads a masked copy of the
clone, never sees a real key (it talks only to the job gateway), and can mark a finding "validated" only when its own
record shows a proof of concept that ran in the sandbox.

The Lead drives the production scan through app.pipeline.security_stage (the same code), which adds live progress,
cancellation and persistence. This Worker is the uniform-protocol face of the Attacker, used by the benchmark and the
Lead's planning/coverage."""

from __future__ import annotations

import asyncio
import queue
import threading
from pathlib import Path

from app import providers, security
from app.config import settings
from app.engine import sandbox
from app.engine.protocol import Availability, Capabilities, Coverage, Emit, JobContext, WorkerResult
from app.gateway import Gateway


class AttackerWorker:
    name = "attacker"

    def capabilities(self) -> Capabilities:
        return Capabilities(
            kind="attacker",
            languages=frozenset(security.ENGINE_LANGUAGES),
            needs_docker=True,
            needs_model=True,
            proposes_fixes=True,
            proposes_reproducers=True,
            whole_repo=True,
        )

    async def availability(self, ctx: JobContext) -> Availability:
        if settings.engine_kill_switch:
            return Availability(False, "the engine is turned off on this server")
        if not settings.security_engine_enabled or not settings.engine_attacker_enabled:
            return Availability(False, "the attacker is turned off on this server")
        if not providers.chain().configured("security", ctx.access):
            return Availability(False, providers.unavailable("security", ctx.access))
        if not sandbox.docker_available():
            return Availability(False, "sandbox not available")
        if security.cli_path() is None:
            return Availability(False, "the security engine is not installed on this server")
        return Availability(True)

    async def plan(self, ctx: JobContext) -> Coverage:
        return await asyncio.to_thread(_plan_security, ctx.root)

    async def run(self, ctx: JobContext, emit: Emit) -> WorkerResult:
        """Run the security engine over a masked copy and return findings. Used by the benchmark and the Lead; the
        production pipeline calls app.pipeline.security_stage instead (same engine, plus live progress)."""
        cov = await self.plan(ctx)
        scratch = security.scratch_dir(ctx.job_id)
        run_id = f"cv-{ctx.job_id.hex[:12]}"
        stop = threading.Event()
        try:
            try:
                cli = await asyncio.to_thread(security.ensure_runtime, queue.Queue())
            except security.SecurityError as e:
                return WorkerResult("failed", [], cov, str(e))
            prepared = await asyncio.to_thread(security.prepare_source, ctx.root, scratch / "repo")
            if not prepared.files:
                return WorkerResult("skipped", [], cov, "No source files the security engine can analyse")
            await emit("log", {"source": "security", "message": f"security engine started · {prepared.files} source files (secrets masked)"})

            def work():
                with Gateway(queue.Queue(), stop, public=ctx.access) as gw:
                    return security.run_engine(prepared, scratch, run_id, gw, cli, stop, queue.Queue(), security.Live()), gw

            outcome, gateway = await asyncio.to_thread(work)
            drafts, stats = (await asyncio.to_thread(security.parse, outcome.run_dir, ctx.root)) if outcome.run_dir else ([], {"unplaced": 0, "validated": 0})
            if gateway.scripted and not security.ALLOW_SCRIPTED:
                return WorkerResult("failed", [], cov, "answers came from a scripted test model; discarded")
            for f in drafts:
                await emit("finding", {"finding": f})
            problem = security.classify(outcome, gateway, len(drafts))
            await emit("coverage", {"worker": self.name, "coverage": cov.summary()})
            record = {"files": prepared.files, "findings": len(drafts), "validated": stats["validated"], "requests": gateway.requests}
            if problem:
                return WorkerResult("partial" if drafts else "failed", drafts, cov, problem[1], record)
            return WorkerResult("done", drafts, cov, record=record)
        finally:
            await asyncio.to_thread(security.remove_sandbox, run_id)
            await asyncio.to_thread(security.cleanup_scratch, scratch)


def _plan_security(root: Path) -> Coverage:
    """The security engine analyses the files it is handed, whole. Coverage lists every analysable file (whole-file) and
    excludes the rest with the reason."""
    from app import clone

    cov = Coverage()
    prepared_paths = {p for _, _, p in _picked(root)}
    for f in clone.tree(root):
        path = f["path"]
        lines = _line_count(root, path)
        if path in prepared_paths:
            cov.mark(path, lines, range(1, lines + 1))
        elif security.review.TESTS.search(path) or security.review.GENERATED.search(path):
            cov.exclude(path, "tests or generated file")
        elif f["language"] not in security.ENGINE_LANGUAGES and not security.CONFIG_NAMES.search(path):
            cov.exclude(path, "not an analysable language")
        else:
            cov.uncovered(path, f"over the file/size budget ({settings.security_max_files} files)")
    return cov


def _picked(root: Path):
    from app import clone

    picked = []
    size = 0
    files = 0
    for f in clone.tree(root):
        path = f["path"]
        name = path.rsplit("/", 1)[-1].lower()
        if name in security.review.LOCKFILES or security.review.GENERATED.search(path) or security.review.TESTS.search(path):
            continue
        if f["language"] not in security.ENGINE_LANGUAGES and not security.CONFIG_NAMES.search(path):
            continue
        fsize = (root / path).stat().st_size
        if fsize > security.MAX_ENGINE_FILE_BYTES:
            continue
        picked.append((security._worth(path), fsize, path))
    picked.sort(key=lambda p: (-p[0], p[1], p[2]))
    out = []
    for score, fsize, path in picked:
        if files >= settings.security_max_files or size + fsize > settings.security_max_bytes:
            continue
        out.append((score, fsize, path))
        files += 1
        size += fsize
    return out


def _line_count(root: Path, path: str) -> int:
    from app import clone

    try:
        return len(clone.read_raw(root, path).split("\n"))
    except (OSError, PermissionError):
        return 0
