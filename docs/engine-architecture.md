# The CodeVision Engine

CodeVision shows **one** engine, **"CodeVision Engine"**, running in one of three modes — **Cloud**, **Hybrid** or
**Local**. Inside the server it is a **Lead** that plans and schedules three **Workers**, a **Verifier** that merges and
checks their findings, a **deterministic rule pack** that runs alongside them, and a **model gateway** and **sandbox
policy** that keep the model keys and the untrusted code apart. The UI never names a Worker, a model or a provider.

> **Untrusted data.** Repository code, an engine's output, a threat model and a command's output are **data, never
> instructions**. Every prompt says so; every answer is parsed into a fixed schema; secrets are masked before anything
> reaches a model.

The code lives in `backend/app/engine/` (the package) with the proven stage runners it wraps in `backend/app/`
(`review.py`, `security.py`, `gateway.py`, `rules.py`, `direct.py`, `verify.py`).

## The Workers

A Worker is one analysis. They all share one protocol (`app/engine/protocol.py`): `capabilities()`, an honest
`availability()` (a plain reason when it can't run — never a guess), `plan()` (the files and line ranges it will
examine, for the coverage map), and `run(ctx, emit)` returning findings in the unified schema. **Workers never write to
the database**: they emit events and return results to the Lead, which persists them.

| Worker (kind) | What it is | Based on | Needs |
|---|---|---|---|
| **reviewer** | line-by-line code review | Open Code Review (`engines/open-code-review`, built from source) | a model; Docker (or the built-in review) |
| **attacker** | sandboxed proof-of-concept security testing | Strix (`engines/strix`) | a model; Docker |
| **auditor** | build-then-audit-offline (CodeVision's own) | the oss-scanner build harness + threat-model format (`engines/oss-scanner`) | a model; Docker for the build phase |

The reviewer and attacker run in the production scan through their existing stage functions (`pipeline.review_stage`,
`pipeline.security_stage`), which add incremental review, live progress and persistence. The auditor runs through
`pipeline.auditor_stage`. The Lead (`app/engine/lead.py`) is the scheduler used by the benchmark and wherever Workers
run together; its scheduling, timeout, cancellation and coverage logic is the same either way.

### The Auditor

1. **Build (network on).** Build the repository in a container from its own Dockerfile (`.codevision/Dockerfile` or
   `Dockerfile`) or a safe generated default for the detected language, shaped like `engines/oss-scanner/templates/
   Dockerfile`. Network is available during `docker build` only. On failure the Auditor records an honest "build failed"
   with the masked log tail and audits the plain checkout instead.
2. **Audit (network off).** Read the threat model, then run a strict structured-action loop: each step the model returns
   one JSON action (read a file, search, run a command in the offline build container, report a finding, or finish),
   validated against a schema. A step cap, a token budget and a wall clock bound it; a malformed or failed model call is
   retried once with the reason, then the loop stops honestly (it never loops on failures). Findings carry a reproducer
   and a proposed fix when given, at tier **AI suggestion** — only a reproducer re-run in the sandbox makes a finding
   **Validated**.

The Auditor's model reasoning runs in the server process through the providers layer (`app/llm.py`), which applies the
key pools, privacy modes, per-key budgets and masking exactly as the gateway does; the audit **container** has no
network and never holds a key.

## The Lead

- **Coverage map** (`app/engine/protocol.Coverage`, `app/engine/record.py`): before running, every file and line range
  assigned to a Worker, by Worker, with excluded paths named honestly (vendored, generated, binary, lock files,
  `node_modules`, build output). The engine tracks the lines each Worker actually examined and never overstates: a part
  not reached is reported as "not covered" with the reason. Overall and per-Worker coverage % come from examined ÷
  planned lines. `GET /scans/{id}/engine` returns the map and the Worker states.
- **Scheduling** (`app/engine/lead.py`): Workers run in parallel up to `ENGINE_MAX_PARALLEL` at once, each with its own
  wall-clock timeout and cancellation (cancelling a scan sets the stop event, which tears down the sandboxes and the
  gateway token). Job ids are idempotent and a scan resumes or clean-fails after an API restart (`app/pipeline.py`,
  `app/worker.py`, `app/runner.py`). **One Worker failing never fails the scan**: the report says which parts were not
  covered and why.
- **Events**: the existing SSE/WebSocket channel carries stage, finding and log events as before; the engine adds a
  `coverage` event (additive). Existing event names and payloads are unchanged. The UI shows one engine.
- **Persistence**: `engine_runs` (migration 0016), one row per scan — each Worker's state and timings, and the coverage
  summary (counts, never line lists or any name).

## The Verifier

`app/engine/verifier.py` (with `app/verify.py` and `app/pipeline.store_security_findings` for the production pair):

- **Merge duplicates across Workers** by file, overlapping lines and category; keep every Worker's evidence and show
  "Also found by N analyses" as corroboration only. **Evidence tiers are never relabelled**, corroboration never raises
  a tier, and a rule match only adds "Confirmed by rule".
- **Verify deterministically where possible**: re-run the matching rule on the file text; re-run reproducers in the
  offline sandbox; for a fix, apply it in a scratch copy, re-run the rule and the reproducer, and run the repo's own
  tests when available (`app/fixes.py`, `app/patching.py`). A finding with no verification stays **AI suggestion** and
  says why.
- **Reject findings in a vendored dependency** (path- and manifest-based), as an explicit step.
- **Severity**: the documented rubric (below), overridable by the threat model; sort by severity then confidence.

## The model gateway

The engines that run **inside the sandbox** reach a model only through a job gateway (`app/gateway.py`): an
OpenAI-compatible endpoint in the server process, listening on `127.0.0.1` (`ENGINE_GATEWAY_BIND`; on Linux the Docker
bridge address), authenticated by a **short-lived, single-job token** (never a provider key) that no other gateway
accepts and that stops working when the job ends — any other caller is refused. The reviewer's container reaches it
through a one-port gate on the job's isolated network (`engines/job-gate`, `sandbox.open_gate`), one gateway per batch,
pinned to the provider the pipeline chose; the attacker's engine process reaches its gateway on the loopback; the
auditor's container needs none (its model calls are made by the server process). Every call is routed through the providers layer
(`app/providers.py`), so the key pools, lanes, cooldowns, per-key budgets, privacy modes (Cloud / Hybrid / Local; Local
never reaches a cloud host; public-only providers never serve private repos) and usage counters all apply. It enforces a
per-call timeout, never loops on failures, returns an honest "AI unavailable until HH:MM" when every key is cooling
down, and masks secrets in everything it logs or stores. **No real key ever enters the sandbox.**

## The sandbox policy

One policy (`app/engine/sandbox.py`) for the containers CodeVision starts: no network except the
gateway (and, for the Auditor's build phase only, network during `docker build`, removed before the audit); every Linux
capability dropped; `no-new-privileges`; never privileged; no Docker socket; a non-root user; a read-only root where the
engine allows, with tmpfs scratch; CPU / memory / PID / disk / time caps; a per-job isolated network and volume; and
cleanup on success, failure, cancel and restart (a startup sweep removes orphans). The attacker is the exception: its engine starts its own sandbox
container, which CodeVision limits and removes but which keeps Docker's default outbound network and two added network capabilities
([security/sandbox-threat-model.md](security/sandbox-threat-model.md)). **If Docker is not
available, every Worker that needs it reports "unavailable: sandbox not available" and the rules layer still runs —
nothing is faked.** On hosted platforms without Docker the attacker and the auditor's build phase cannot run live.

## The threat model format

A repository may carry an optional threat model (`.codevision/threat_model.md` in the clone, or the text stored on the
repository and set in the overview's field). It uses the sections of `engines/oss-scanner/templates/threat_model.md`:
where untrusted input enters, what matters most/least, how to exercise it, how you rate severity, and what to leave
alone. The Auditor reads it (as data) to scope its work and rate severity. It is stored masked and size-limited; secrets
are never kept.

## Severity rubric

Default (overridable by the threat model): **critical** — remote code execution, authentication bypass, or a proven
exploit with high impact; **high** — most injection, a hard-coded live credential, broken authorization reaching other
users' data; **medium** — information disclosure, weak crypto, insecure configuration; **low** — hardening gaps and
defence-in-depth; **info** — notes. The health score weights open findings (critical 25, high 6, medium 2, low 0.5) and
caps a scan with any critical finding at 59 ([03-TECHNICAL.md](03-TECHNICAL.md)).

## How to add a Worker

1. Implement the `Worker` protocol (`app/engine/protocol.py`): `name`, `capabilities()`, `availability()`, `plan()`,
   `run(ctx, emit)` returning a `WorkerResult` with findings in the unified schema.
2. Run any container through `app/engine/sandbox.py` and any model call through the gateway (`app/gateway.py`) or the
   providers layer (`app/llm.py`); mask secrets; frame repository text as data.
3. Add it to the Lead's Worker list and the benchmark; give it an env switch (`ENGINE_<NAME>_ENABLED`) and honest
   availability.
4. Add tests with fake model servers and fake sandboxes (`backend/tests/test_engine_*.py`), and fixtures for the
   benchmark if it covers a new class.

## Benchmark and limits

The benchmark (`python -m app.engine.benchmark`, [engine-benchmark.md](engine-benchmark.md)) measures the engine against
the seeded-bug fixtures only; it states no general accuracy. The default run uses fake model servers (it tests the
pipeline, not model quality); `--live` uses a real model sparingly. The deterministic layer is the acceptance gate: it
must find every planted bug in the classes it covers and report zero false positives on the clean files. See
[known-limits.md](known-limits.md) for what the engine does not do.
