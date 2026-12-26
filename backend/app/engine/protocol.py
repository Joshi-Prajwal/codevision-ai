"""The Worker protocol and the small types the Lead, the Workers and the Verifier share.

A Worker is one analysis the engine can run. Every Worker has the same shape:

  * ``name`` / ``kind`` — an internal label ("reviewer", "attacker", "auditor"); never a product or model name.
  * ``capabilities()`` — what it can do (languages, whether it needs Docker, whether it proposes fixes or reproducers).
  * ``availability(ctx)`` — an honest check: ``Availability(ok=...)`` with a plain reason when it cannot run, never a
    guess. A Worker that needs Docker and finds none says ``ok=False, reason="sandbox not available"``.
  * ``plan(ctx)`` — the files and line ranges it means to examine (a ``Coverage`` slice), computed before it runs so the
    Lead can show a coverage map and so an unavailable Worker's slice shows as "not covered".
  * ``run(ctx, emit)`` — the analysis. It emits events through ``emit`` (stage, finding, coverage…) and returns a
    ``WorkerResult`` with findings in the finding schema. Workers NEVER write to the database: they return results to
    the Lead, which persists them.

Findings use the existing unified finding schema (docs/03-TECHNICAL.md §3, as app.review/app.security build it): a dict
with file_path, start_line/end_line (+ cols), severity, category, evidence_tier, title, message, code_snippet,
fingerprint, optional cwe/rule_id/poc, raw (masked engine output) and explanation. The evidence tier is set by the
Worker and is never relabelled downstream; only sandbox proof makes a finding "validated"."""

from __future__ import annotations

import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal, Protocol

from app import providers

# A finding row without its database id, as the Workers emit and return it (see module docstring).
Finding = dict
# What a Worker emits while it runs: (event-type, payload). The Lead turns these into the existing SSE/WebSocket
# events, keeping the existing names and payloads. Event types: "log", "finding", "coverage", "progress".
Emit = Callable[[str, dict], Awaitable[None]]

EVIDENCE_TIERS = ("deterministic", "ai_suggestion", "validated")


@dataclass(frozen=True)
class Capabilities:
    """What a Worker can do. Shown nowhere a product name would be; used by the Lead and the coverage map."""

    kind: str  # "reviewer" | "attacker" | "auditor"
    languages: frozenset[str]  # source languages it examines ("*" means any)
    needs_docker: bool  # it runs an engine in a container; without Docker it is unavailable
    needs_model: bool  # it calls a model through the job gateway
    proposes_fixes: bool
    proposes_reproducers: bool
    whole_repo: bool  # it analyses the whole repository at once (not file-by-file), so it never runs incrementally


@dataclass(frozen=True)
class Availability:
    """Whether a Worker can run now, and an honest plain reason when it cannot (never a key, host or model name)."""

    ok: bool
    reason: str = ""


@dataclass
class JobContext:
    """Everything a Worker needs for one scan, and nothing it must not see (no token, no provider key, no secrets).

    ``root`` is the clone (secrets are masked by each Worker before anything leaves it). ``access`` is the repository's
    privacy mode, which every model path obeys. ``gateway_base`` / ``gateway_token`` are the job's OpenAI-compatible
    model endpoint and its short-lived, single-job token — never a provider key. ``stop`` is set when the scan is
    cancelled; a Worker must stop promptly when it is set."""

    job_id: uuid.UUID
    repository_id: uuid.UUID
    root: Path
    access: providers.Access
    branch: str = "main"
    commit_sha: str | None = None
    languages: tuple[str, ...] = ()
    threat_model: str = ""  # the repository's threat model (plain text, masked, size-limited), or ""
    changed_files: list[str] | None = None  # incremental scans: the files that changed, or None for a full scan
    deadline_seconds: float | None = None
    gateway_base: str = ""
    gateway_token: str = ""

    def is_cancelled(self) -> bool:
        return bool(self._stop and self._stop.is_set())

    _stop: object | None = None


@dataclass
class WorkerResult:
    """What a Worker returns to the Lead. ``status`` is honest: a Worker that stops early returns ``partial`` and keeps
    the findings it already has; one that cannot run returns ``skipped`` or ``failed`` with a plain message. ``coverage``
    is the lines it actually examined (never overstated)."""

    status: Literal["done", "partial", "failed", "skipped"]
    findings: list[Finding] = field(default_factory=list)
    coverage: Coverage | None = None
    message: str | None = None
    record: dict = field(default_factory=dict)  # per-worker facts for the engine run record (counts, timings)


@dataclass
class Coverage:
    """What one Worker (or the whole engine) examined, honestly: per file, the set of line numbers it looked at, out of
    the file's total lines. ``excluded`` lists paths left out with the reason, so a report can say what was not covered
    and why. Nothing here is ever overstated: a Worker reports only the lines it actually examined."""

    examined: dict[str, set[int]] = field(default_factory=dict)  # path -> line numbers examined
    totals: dict[str, int] = field(default_factory=dict)  # path -> total lines in the file
    excluded: list[tuple[str, str]] = field(default_factory=list)  # (path-or-glob, reason)
    not_covered: list[tuple[str, str]] = field(default_factory=list)  # (path, reason it was not reached)

    def mark(self, path: str, lines: int, examined: set[int] | range | None = None) -> None:
        """Record that `lines` total lines of `path` exist, and which of them were examined (default: all of them)."""
        self.totals[path] = lines
        seen = set(range(1, lines + 1)) if examined is None else set(examined)
        self.examined.setdefault(path, set()).update(n for n in seen if 1 <= n <= lines)

    def exclude(self, path: str, reason: str) -> None:
        self.excluded.append((path, reason))

    def uncovered(self, path: str, reason: str) -> None:
        self.not_covered.append((path, reason))

    @property
    def examined_lines(self) -> int:
        return sum(len(v) for v in self.examined.values())

    @property
    def total_lines(self) -> int:
        return sum(self.totals.values())

    def percent(self) -> float | None:
        """Share of the planned lines that were examined (0..100), or None when nothing was planned."""
        total = self.total_lines
        return round(100 * self.examined_lines / total, 1) if total else None

    def summary(self) -> dict:
        """A compact, JSON-safe record for the engine run and the report (line sets become counts, never line lists)."""
        return {
            "files": len(self.totals),
            "examinedFiles": sum(1 for p in self.totals if self.examined.get(p)),
            "examinedLines": self.examined_lines,
            "totalLines": self.total_lines,
            "percent": self.percent(),
            "excluded": [{"path": p, "reason": r} for p, r in self.excluded[:200]],
            "notCovered": [{"path": p, "reason": r} for p, r in self.not_covered[:200]],
        }


def merge_coverage(parts: list[Coverage]) -> Coverage:
    """One Coverage over several Workers: the union of the lines each examined, out of the same file totals."""
    out = Coverage()
    for part in parts:
        for path, total in part.totals.items():
            out.totals[path] = max(out.totals.get(path, 0), total)
        for path, lines in part.examined.items():
            out.examined.setdefault(path, set()).update(lines)
        out.excluded.extend(part.excluded)
        out.not_covered.extend(part.not_covered)
    # An exclusion is only real if no Worker examined that path; the same for "not covered".
    out.excluded = [(p, r) for p, r in dict(out.excluded).items() if not out.examined.get(p)]
    out.not_covered = [(p, r) for p, r in dict(out.not_covered).items() if not out.examined.get(p)]
    return out


class Worker(Protocol):
    """One analysis the engine can run. Implementations: app.engine.reviewer / attacker / auditor."""

    name: str

    def capabilities(self) -> Capabilities: ...

    async def availability(self, ctx: JobContext) -> Availability: ...

    async def plan(self, ctx: JobContext) -> Coverage: ...

    async def run(self, ctx: JobContext, emit: Emit) -> WorkerResult: ...
