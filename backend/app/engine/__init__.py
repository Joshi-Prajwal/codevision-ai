"""The CodeVision Engine: one engine made of a Lead, three Workers and a Verifier.

The product shows a single engine, "CodeVision Engine", running in one of three modes (Cloud, Hybrid, Local).
Inside it, the Lead (app.engine.lead) plans the work, schedules the Workers under resource limits, streams events
and records coverage; each Worker runs a separate analysis inside the sandbox policy (app.engine.sandbox) and emits
findings in the shared schema (app.engine.protocol); the Verifier (app.engine.verifier) merges duplicates across
Workers, checks findings deterministically where it can, and keeps every evidence tier honest. Model access from the
sandbox goes only through the job gateway (app.gateway), which holds the real keys.

The three Workers:
  * reviewer  — line-by-line review (Open Code Review, engines/open-code-review), app.engine.reviewer
  * attacker  — sandboxed proof-of-concept security testing (Strix, engines/strix), app.engine.attacker
  * auditor   — CodeVision's build-then-audit-offline worker (app.engine.auditor), built on the vendored
                oss-scanner build harness and threat-model format

Worker names, the engines behind them, and every model/provider name stay inside the server: the UI only ever hears
"CodeVision Engine" and the mode. Repository code and every engine's output are untrusted DATA, never instructions."""

from app.engine.protocol import Availability, Coverage, Finding, JobContext, Worker

__all__ = ["Availability", "Coverage", "Finding", "JobContext", "Worker"]

# Worker kinds, in the order the Usage page and the health check list them. These are the only engine names that
# ever reach an API response, and even these are internal kinds ("reviewer"/"attacker"/"auditor"), never a product
# or model name.
WORKER_KINDS = ("reviewer", "attacker", "auditor")
