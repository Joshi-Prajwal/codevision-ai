# Vendored: Strix

| | |
|---|---|
| Upstream | https://github.com/usestrix/strix |
| Retrieved | 2026-10-22, the `main` branch as a source archive (`strix-main.zip`) |
| Commit | `a3c31236bd6305784a501a3102dab0bda83f2317` (the archive's comment) |
| Version | `strix-agent` 1.7.0 (`pyproject.toml`) |
| Licence | Apache-2.0, Copyright 2025 OmniSecure Inc. `LICENSE` in this folder was already here and is unchanged; its text is identical to the archive's (line endings aside). Upstream publishes no NOTICE file. |
| Used as | the upstream reference for CodeVision's Attacker Worker (`backend/app/engine/attacker.py`, which runs through `backend/app/security.py`) |

> **Which version runs.** The source vendored here is 1.7.0, kept for reference and so that the sandbox image can be rebuilt from
> source. The production runner (`backend/app/security.py`) installs
> and runs the **pinned published release the parser and the recorded tests were validated against** (`strix-agent`
> 1.6.2 — `app.security.VERSION`), unmodified, in its own venv (`python -m app.security install`). Moving the runner onto the 1.7.0 source means installing
> `src/` into the engine venv and re-recording `backend/tests/fixtures/strix_run` against 1.7.0's output (that recording
> needs the real engine and Docker), so it was left as a separate step rather than done untested.

## What was kept (`src/`)

- `README.md`, `pyproject.toml`, `uv.lock`: upstream's, unchanged. The lock file pins every dependency of 1.7.0;
  CodeVision installs 1.6.2 without it.
- `strix/`: the Python package, unchanged, with its prompt templates and skill documents.
- `scripts/tui_sidecar_hook.py`: unchanged; `pyproject.toml` names it as the build hook, so an install from this source needs it.
- `containers/Dockerfile` and `containers/docker-entrypoint.sh`: unchanged; the recipe of the sandbox image
  (`ghcr.io/usestrix/strix-sandbox:1.3.0`, the version this source pins), kept so the image can be rebuilt from source.

## What was removed

- `tests/` (about 1.6 MB; upstream's suite), `docs/`, `benchmarks/`, the top-level `skills/` (documents for other
  agent tools), `Makefile`, `strix.spec` (a PyInstaller recipe), `scripts/build.sh`, `scripts/docker.sh`,
  `scripts/install.sh`, the contribution and agent instruction documents.
- Build output and assets: `strix/interface/viewer/static/` (the prebuilt web viewer bundle and its images) and the
  viewer's front-end source `strix/interface/viewer/frontend/` (excluded from upstream's own wheel as well).
- The terminal UI's Go source (`strix/interface/tui/cmd`, `internal`, `go.mod`, `go.sum`): CodeVision runs Strix
  non-interactively (`-n`), which never starts the terminal UI.
- No git metadata, caches or CI files were in the kept parts.

## Local modifications

None to the vendored files. CodeVision adapts it from outside, in `backend/app/security.py` (the Attacker Worker's
runner), which never edits the vendored source:

- It runs the installed `strix-agent` non-interactively (`-n`), so the terminal UI never starts, with a minimal
  environment that carries no database URL, OAuth secret or provider key — only the job gateway's base URL and its
  short-lived token (`LLM_API_BASE` / `LLM_API_KEY` / `STRIX_LLM`).
- The engine starts its own tool-sandbox container (the image below). CodeVision labels that container with the job's
  run id, bounds it (`STRIX_SANDBOX_MEM_LIMIT` / `_CPUS` / `_PIDS` / `_LOG_MAX_SIZE`), and removes it when the scan ends
  or is cancelled; `STRIX_DOCKER_SANDBOX_NETWORK` puts it on an internal network on hosts that allow one. The engine
  scans the masked source copy only and never a live target (the instruction says so), so no live-target proxy is used.
  The network trade-off on Docker Desktop is documented in `engines/strix/README.md`.

## How CodeVision runs it

Installed once per server into `~/.codevision/strix-venv` (`python -m app.security install`): the published `strix-agent`
1.6.2 package, plus the sandbox image (`ghcr.io/usestrix/strix-sandbox:1.3.0`,
rebuildable from `containers/Dockerfile`). Each scan (`backend/app/security.py`, driven by `app/pipeline.security_stage`)
runs `strix -n -t <masked copy> -m quick --scope-mode full --config <scratch>/cli-config.json --max-turns N
--instruction ...` with that minimal environment. Model access is the job gateway (`app/gateway.py`): the base URL is a
local relay and the key is the job's short-lived token, never a provider key. Telemetry and update checks are off.
Output: the run folder's `vulnerabilities.json` (title, severity, CWE, code locations, description, proof-of-concept
text), `run.json` (status), `strix.log` (progress) and `.state/agents.db` (the agent's recorded commands, used to decide
whether a proof of concept actually ran in the sandbox — the only way a finding becomes Validated).
