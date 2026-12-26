# Dependency and supply-chain exceptions

Each one has a reason, the date it was reviewed and when it must be looked at again. An exception past its review date is a finding.

| What | Severity | Why it stays | Reviewed | Review by |
|---|---|---|---|---|
| Pillow 13.0.0: CVE-2026-137940 / GHSA-rr9w-vmjp-9cg9, a crash in `ImageMath`'s integer division and modulo | medium | No release has the fix yet. Pillow 13.1.0 has it and is planned for 2 January 2027. CodeVision never uses `ImageMath`: Pillow only re-encodes feedback screenshots (`backend/app/feedback.py`), and no other installed package uses it. The exception is for this advisory only, and the audit ignores it until 16 January 2027 (UTC); after that the audit fails again by itself. **Update to 13.1.0 and remove the exception** (`ci.yml`, `scripts/security-check.sh`, `scripts/security-check.ps1`) | 2026-12-26 | 2027-01-16 |
| The `stdlib` Go advisories in `postgres:16` (1 critical, 29 high with a fix, all in the `gosu` helper binary) | critical, high | `gosu` runs once, at container start, with fixed arguments: it serves no network and takes no input. Nothing else in the image has a high or critical finding with a fix. Upstream's image, used on a private network only. Reviewed again with the newest `postgres:16` build, which still carries the same binary | 2026-12-26 | 2027-01-26 |
| The security engine's sandbox image is referenced by tag, and its Python package by version without hashes (`app/security.py`) | supply chain | Upstream publishes them; digests and hashes change with every engine upgrade and `python -m app.security install` would need a hash file. Installed by the operator, and it runs inside the sandbox with no keys. **Pin the digest before opening it to other people** | 2026-11-06 | 2027-02-06 |
| Vendored upstream Dockerfiles (the security engine's container build, and the scanner template in `engines/oss-scanner/templates`): floating base images, `curl \| sh`, a root user in one template | supply chain | Vendored unchanged for provenance. CodeVision doesn't build them: the first isn't used (a published image is pulled), the second is a template for a project's own build | 2026-11-06 | 2027-02-06 |

## Image scanning in CI

The `images` job scans the image this project builds and runs by default (`engines/job-gate`) and **fails** on a high or critical advisory with a fix. It doesn't scan `postgres` or `redis`: an upstream rebuild
would fail unrelated pull requests. They are pinned by digest and scanned in the monthly routine instead. The only report in CI that doesn't block is the one for npm packages used only in development.

## Regenerating the SBOMs

```bash
cd backend && pip install cyclonedx-bom && python -m cyclonedx_py requirements requirements.txt --of JSON --output-reproducible -o ../docs/security/sbom-backend.cdx.json
```

```bash
cd frontend && npm sbom --sbom-format cyclonedx --omit dev --package-lock-only > ../docs/security/sbom-frontend.cdx.json
```

The backend SBOM lists the direct dependencies. `backend/requirements.lock` holds every package with its hashes, and CI installs from it. After changing `requirements.txt`, regenerate it:

```bash
cd backend && uv pip compile requirements.txt --generate-hashes --python-version 3.12 --no-header -o requirements.lock
```
