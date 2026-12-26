# Changelog

Notable changes to CodeVision.ai. Versions follow [Semantic Versioning](https://semver.org/).

## [1.0.2]

### Fixed

- The scan dialog, the status bar and the notice about untrusted code no longer claim a sandbox where scans don't use one (`ANALYSIS_ENGINE=builtin`, or Docker not available). They say that the code is only read. The status bar no longer calls the engine limited on a server that is set to the built-in analysis.
- The built-in analysis asks about each file alone when the answer for a group of files can't be read twice. One file that the model can't handle no longer costs the others.

### Changed

- The web container runs as an unprivileged user that can write to its cache only.
- `deploy/.env.example` lists `SECURITY_ENGINE_ALLOWED_EMAILS`, `REVIEW_MAX_FILES` and `TRUSTED_PROXIES`.

## [1.0.1]

### Fixed

- The finding card and the blame gutter's commit card stay open while the pointer is on them. They could close by themselves just after the pointer reached them.
- The API container of the example deployment reports itself healthy. Its health check used a host name that the API refuses in production.

### Changed

- **Deploy to AWS** builds and pushes the two images only. Updating the server over SSH is a separate choice, off by default.
- The web image runs on Node.js 24 instead of 20, without npm and development packages, and both images take the system's security updates when they are built.
- Updated Python, npm and GitHub Actions packages, cryptography 51 among them.

### Added

- [deploy/UPDATE.md](deploy/UPDATE.md): how to update a running server, with a checked backup, and how to go back. It lists the settings an older server doesn't have yet.

## [1.0.0]

The first public release.

### Repositories and scans

- Sign in with GitHub or Google. There are no passwords.
- Add your own GitHub repositories, private ones included, or paste any public GitHub URL. Several can queue, with live status and logs.
- Scan with *Code Review only* or *Code Review + Security*.
- 28 deterministic rules for JavaScript, TypeScript and Python run without an AI model.
- Choose Cloud, Hybrid or Local for each repository. Detected secrets are masked before any text is sent to a model.
- Re-scan only what changed, compare two scans and set a baseline.

### Findings and fixes

- Every finding has one evidence level: Deterministic, AI suggestion or Validated.
- Fixes are shown as a diff to approve, reject or send back. An approved fix becomes a pull request, and it can be undone.
- The AI assistant (Beta) answers questions about a file, a finding or the repository, and can build one change set for several findings.

### Workspace and reports

- An editor-style workspace with a file tree, tabs, a problems panel, source control and search.
- A Security Center across repositories.
- Reports as PDF, and findings as SARIF, CSV or JSON.

### Running it

- Runs on Windows for development with one script (`dev.ps1`). An example single-server deployment is in `deploy/`.
- Limits you should know about are in [docs/known-limits.md](docs/known-limits.md).

[1.0.2]: https://github.com/Joshi-Prajwal/codevision-ai/releases/tag/v1.0.2
[1.0.1]: https://github.com/Joshi-Prajwal/codevision-ai/releases/tag/v1.0.1
[1.0.0]: https://github.com/Joshi-Prajwal/codevision-ai/releases/tag/v1.0.0
