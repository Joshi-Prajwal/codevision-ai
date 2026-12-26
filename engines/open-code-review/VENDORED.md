# Vendored: Open Code Review

| | |
|---|---|
| Upstream | https://github.com/alibaba/open-code-review |
| Retrieved | 2026-10-22, the `main` branch as a source archive (`open-code-review-main.zip`) |
| Commit | `375f64cd6f67a48a135da83cfcf59c52669a09cb` (the archive's comment) |
| Version | none in the archive (`package.json` says `0.0.0`; releases set it at build time). The image is built as `vendored-2026-10-22`. |
| Licence | Apache-2.0. `LICENSE` in this folder is upstream's, unchanged (byte-identical to the archive's). Go files keep their `SPDX-License-Identifier: Apache-2.0` and copyright headers. |
| Used as | CodeVision's Reviewer worker (`backend/app/engine/reviewer.py`) |

## What was kept (`src/`)

- `README.md`, `go.mod`, `go.sum`: upstream's, unchanged.
- `cmd/opencodereview/` and `internal/`: every source file except tests, unchanged, with the files the code embeds
  (`go:embed`: prompt templates, rule documents, tool definitions, tokenizer data, the session viewer's templates,
  styles and icons). `internal/viewer/static/icons/NOTICE` (the Ant Design Icons MIT notice) is kept with the icons.

## What was removed

- Tests: every `*_test.go` and `testdata/` folder (about 1,000 files; the Go suite is upstream's to run).
- Not needed to build or run the `opencodereview` CLI headlessly: `acp/` (a separate Go module), `extensions/` (editor
  extensions), `pages/` (documentation site), `docs/`, `examples/`, `plugins/`, `skills/`, `scripts/` (release and CI
  scripts), `npm/` and `bin/` (the npm launcher, which downloads release binaries), `imgs/`, `action.yml`, `install.sh`,
  `install.ps1`, `Makefile`, the project's governance and contribution documents, and its agent instruction files.
- No git metadata, build output or CI files were in the archive's kept parts.

## Local modifications

None. The vendored source is built as it is (`Dockerfile` in this folder, a two-stage build: Go 1.26 compiles
`./cmd/opencodereview`, the run stage is Alpine with git). The upstream README of the npm package that the earlier
integration used stays in `UPSTREAM-README.md`.

## How CodeVision runs it

`opencodereview scan --repo /repo --path <files> --format json --output /out/result.json --no-plan --no-summary`
in a container with the masked copy mounted read-only, no capabilities, a read-only root, resource limits and no
network except the job's model gateway. The model setting is `OCR_LLM_URL` / `OCR_LLM_TOKEN` / `OCR_LLM_MODEL` /
`OCR_LLM_PROTOCOL=openai`: the URL is the job's gateway relay and the token is the job's short-lived token, never a
provider key. Telemetry stays off (`OCR_ENABLE_TELEMETRY` unset). Output: JSON with `summary` (files, tokens) and
`comments[]` (`path`, `start_line`, `end_line`, `category`, `severity`, `content`, `existing_code`,
`suggestion_code`, `thinking`).
