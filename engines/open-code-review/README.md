# Code Review engine — Open Code Review

CodeVision's Code Review engine (the engine's **reviewer** Worker) is
[Open Code Review](https://github.com/alibaba/open-code-review) by Alibaba (Apache-2.0; see `LICENSE`). Its source is
vendored in `src/` (what was kept and removed: `VENDORED.md`) and built, **unmodified**, into this image. The upstream
README of the npm package an earlier integration used is kept in `UPSTREAM-README.md`.

```bash
docker build -t codevision/open-code-review:vendored-2026-10-22 engines/open-code-review
docker build -t codevision/job-gate:1 engines/job-gate
```

The worker builds both on first use if they're missing. How it's run (`backend/app/review.py`):

- `ocr scan` over a handful of the repository's most important source files per run, output as JSON.
- The masked copy of the clone is mounted **read-only** at `/repo`. Only `/out` (a per-job folder) is writable, and
  the root filesystem is read-only.
- `--cap-drop ALL`, `no-new-privileges`, 1 CPU, 1 GB memory, 256 processes, and a 10-minute hard kill.
- **No provider key ever enters the container.** Each batch runs behind its own model gateway (`backend/app/gateway.py`,
  in the API or worker process), pinned to the provider the pipeline chose for that batch. The container is on a
  per-batch internal network (no route out) whose only exit is a gate container (`engines/job-gate`) forwarding one
  port to that gateway. The container is told only `OCR_LLM_URL` (the gateway, through the gate), `OCR_LLM_TOKEN` (a
  token that only that gateway accepts and that dies with the batch), `OCR_LLM_MODEL` (a placeholder) and
  `OCR_LLM_PROTOCOL=openai`, as environment variables, never as arguments. The gateway adds the key and the provider's
  model name on the way out. Telemetry stays off (`OCR_ENABLE_TELEMETRY` is never set).
- The gate and the network are removed after each batch; the worker's startup sweep removes any a crash left.
