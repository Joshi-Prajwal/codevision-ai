# Changelog

Notable changes to CodeVision.ai. Versions follow [Semantic Versioning](https://semver.org/).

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

[1.0.0]: https://github.com/Joshi-Prajwal/codevision-ai/releases/tag/v1.0.0
