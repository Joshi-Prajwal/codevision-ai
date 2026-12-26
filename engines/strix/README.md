# Security engine — Strix

CodeVision's security engine is [Strix](https://github.com/usestrix/strix) (Apache-2.0; its `LICENSE` is
kept unchanged in this folder). The pinned release, **strix-agent 1.6.2**, runs **unmodified** as a
non-interactive process started by the worker, together with its own Docker sandbox image
(`ghcr.io/usestrix/strix-sandbox:1.3.0`, about 6 GB). This folder also keeps a copy of
Strix's source (`src/`, 1.7.0) for reference; CodeVision doesn't run that copy ([VENDORED.md](VENDORED.md)).
`backend/app/security.py` drives the engine.

## Install (once per server)

```bash
cd backend
python -m app.security install     # Python 3.12+: the engine into ~/.codevision/strix-venv, and the sandbox image
python -m app.security check       # Docker running? engine installed at the supported version? image present?
```

Requirements: **Docker must be running** (the engine starts its sandbox container itself) and Python 3.12 or
newer. The worker checks both before every scan and fails the stage with a plain message if either is missing.

## How a scan runs

`backend/app/security.py` and `backend/app/pipeline.py` (`security_stage`):

1. **Source copy.** The clone is never handed over. A *masked* copy of the files worth analysing (no tests,
   lock files, generated or minified code; secrets masked with the same lines and columns; at most
   `SECURITY_MAX_FILES` files / `SECURITY_MAX_BYTES`, most important first) is written to a per-job scratch
   folder (`~/.codevision/engine-out/security-<job>`), outside the clone. Strix mounts that copy writable in
   its sandbox, so the clone itself stays pristine. The scratch folder is deleted afterwards.
2. **Process.** `strix -n -t <copy> -m quick --scope-mode full --config <scratch>/cli-config.json --max-turns N`
   with a minimal environment (no database URL, OAuth secrets or tokens), its own home and temp folders, its
   run folder inside the scratch folder, telemetry and update checks off, and a wall-clock timeout
   (`SECURITY_TIMEOUT_MINUTES`). One scan at a time: the worker runs one job at a time.
3. **Model access.** Strix never sees a real key or provider. It talks to `app/gateway.py`, a local
   pass-through on `127.0.0.1` with a throwaway token and a placeholder model name. The gateway holds the
   keys, spaces requests (`SECURITY_LLM_INTERVAL`), waits out a 429 with backoff, repairs tool schemas some
   endpoints reject, and **fails over step by step** along the provider chain (`LLM_PROVIDERS`, see
   `backend/README.md`): a provider that is rate-limited, out of quota, rejects its key, is down or can't fit a
   request cools down and the same step goes to the next eligible provider (one with the `security` role and a
   big enough request cap). It rewrites the model name per provider.
4. **Sandbox.** Strix's container is labelled with the run id, limited (`SECURITY_SANDBOX_MEMORY`,
   `_CPUS`, `_PIDS`, log size) and removed when the scan ends. Cancelling kills the process tree **and** removes
   the container by label within seconds; starting the worker removes any left behind by a crash.
5. **Progress.** Strix's own log (`strix.log` in its run folder) is tailed and turned into Security Log lines
   (sandbox ready, agents started, commands run, findings written) and the job's progress bar.
6. **Report.** `vulnerabilities.json` is parsed into findings: file, exact lines (the anchor is the exact source
   text at those lines in the clone, widened until unique), severity, category (from the CWE, else the
   wording), CWE, title, problem / why it matters / how to fix, and the masked proof of concept.

## Evidence tiers

* **Validated** — only when the engine's own recorded history (`.state/agents.db`) shows this report's proof
  of concept being **run in its sandbox before the report was filed**, that run **exited with code 0** and
  printed no error, the report claims high confidence, and it is a normal (not dependency) finding. A report
  that merely *claims* high confidence is not enough.
* **AI suggestion** — everything else the engine reports. Its proof-of-concept text is kept but never shown as
  proven. Code Review findings are never Validated.
* Dismissed findings stay dismissed across re-scans (same file, same code, same kind of issue).

## Failure states

The stage ends `done`, `partial` (stopped early; the findings already reported are kept), `failed` or
`skipped`, each with a plain message and per-stage timings: no provider configured, Docker not running or
engine not installed, rejected key, missing model, **request too large for the endpoint** (the free tiers of
some providers allow far fewer tokens per minute than the engine's first request needs, about 54,000), rate
limit still reached after backoff and failover, every provider unavailable, timeout, engine crash. The job
continues and is never shown as clean when an engine did not run.

## Network trade-off

The Code Review engine's container (`engines/open-code-review`) sits on a per-batch internal Docker network whose
only exit is a one-port gate (`engines/job-gate`) to that batch's model gateway. Strix cannot be fenced the same way on
Docker Desktop (Windows/macOS): the engine process talks to its sandbox through a port published on the host,
which needs the sandbox on Docker's default network. So: the engine *process* only reaches the model through
the gateway; its *sandbox container* has Docker's default outbound network but contains only the masked source
copy, no keys and no CodeVision secrets, runs resource-limited for at most `SECURITY_TIMEOUT_MINUTES`, and is
removed afterwards. On a Linux host you can put it on an internal network: create one with
`docker network create --internal <name>` and set `SECURITY_SANDBOX_NETWORK=<name>`. The engine never targets
a live site or URL: the target is always the source copy.

## Tests

`backend/tests/test_security.py` runs on recorded real engine output (`tests/fixtures/strix_run`, written by
`tests/strix_scripted.py`: the real engine and sandbox against a *scripted* model, `tests/fake_llm.py`).
`tests/test_security_live.py` repeats that against the real engine and Docker (`CV_STRIX_INTEGRATION=1`),
including cancel. Anything concluded through the scripted model is discarded by the security stage and can
never be stored as a finding.
