# Vendored: OSS Scanner enrolment tools (build harness and templates only)

| | |
|---|---|
| Upstream | https://github.com/anthropics/oss-scanner |
| Retrieved | 2026-10-22, the `main` branch as a source archive (`oss-scanner-main.zip`) |
| Commit | `80745b65cfbe106fb864b481f705ba232e0bf23b` (the archive's comment) |
| Version | none in the archive |
| Licence | Apache-2.0. `LICENSE` is upstream's, unchanged. The tools keep their `Copyright 2026 Anthropic PBC` and `SPDX-License-Identifier: Apache-2.0` headers. Upstream publishes no NOTICE file. |
| Used by | CodeVision's Auditor worker (`backend/app/engine/auditor.py`), CodeVision's own implementation |

## What this is, and what it is not

The repository is the **enrolment registry and build harness** of Anthropic's hosted OSS Scanner service: templates,
enrolled project entries and the tools maintainers use to check that their project builds the way the service builds
it. **The scanner itself (its agents, prompts and models) is not in it, is not vendored here and is not reproduced by
CodeVision.** CodeVision does not enrol anything, does not contact the hosted service and is not affiliated with it or
with Anthropic. The service's public description (https://red.anthropic.com/oss-scanner) is credited as design
inspiration only: build the project with network access, then study it offline.

## What was kept

- `LICENSE`, `README.md`, `SECURITY.md`: unchanged.
- `templates/`: `Dockerfile`, `project.yaml`, `threat_model.md`, unchanged. The Auditor reads the threat model in the
  sections of `threat_model.md` and generates its default Dockerfiles in the shape of `templates/Dockerfile`
  (the checkout at `/src`, built there).
- `tools/`: `check`, `check_build.py`, `check_qemu.py`, `validate.py`, unchanged. The Auditor imports
  `tools/check_build.py` for its build contract and helpers (`BUILD_MINUTES`, `SHIPPED_DOCKERFILE`, `in_checkout`,
  `terminal_safe`, `Failed`). It does **not** run `add_tools` or `TOOLS_LAYER` (which install a hosted agent into the
  image) and does not use `check_qemu.py`; those files are kept unchanged for completeness.

## What was removed

- `projects/` (128 enrolled projects' entries: other people's contact data and settings; nothing CodeVision needs).
- `.github/` (CI workflows, triage script, CODEOWNERS), `.gitignore`, `CLA.md`, `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`.

## Local modifications

None.
