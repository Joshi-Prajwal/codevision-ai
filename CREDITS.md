# Credits

CodeVision.ai was created and is led by [Prajwal Joshi](https://github.com/Joshi-Prajwal), with thanks to every contributor.

It builds on three open-source projects, all under the **Apache License 2.0**. Source from each of them is kept under
`engines/`, unmodified, with the project's own `LICENSE` and a `VENDORED.md` that records where it came from, which commit,
what was kept and what was removed. These projects do not sponsor or endorse CodeVision.ai.

| CodeVision.ai part | Based on | Copyright | Folder |
|---|---|---|---|
| Code Review engine | [Open Code Review](https://github.com/alibaba/open-code-review) by Alibaba | 2026 alibaba/open-code-review Contributors | [`engines/open-code-review/`](engines/open-code-review/VENDORED.md) |
| Security engine | [Strix](https://github.com/usestrix/strix) | 2025 OmniSecure Inc. | [`engines/strix/`](engines/strix/VENDORED.md) |
| Optional audit step (off by default) | The build tools and templates of [OSS Scanner](https://github.com/anthropics/oss-scanner) | 2026 Anthropic PBC | [`engines/oss-scanner/`](engines/oss-scanner/VENDORED.md) |

**Open Code Review.** The engine's image is built from the vendored source at commit `375f64c`, unmodified, and runs in a container for
each batch of files. Its session viewer icons include Ant Design Icons (MIT License, Copyright (c) 2015-present Ant UED); their notice is kept at
`engines/open-code-review/src/internal/viewer/static/icons/NOTICE`.

**Strix.** What runs is the published `strix-agent` 1.6.2 package, unmodified, which `python -m app.security install` downloads together with
its sandbox image. The source at commit `a3c3123` (1.7.0) is kept in this repository for reference; CodeVision.ai doesn't run it.

**OSS Scanner.** The audit step is CodeVision.ai's own code. It uses the build checks (`tools/check_build.py`) and the threat-model and Dockerfile
templates of that repository, at commit `80745b6`. The repository is the enrolment registry and build harness of Anthropic's hosted OSS Scanner
service; the scanner itself is not part of it and is not reproduced here. Building a project with network access and then auditing it offline is
an idea credited to the service's public description ([red.anthropic.com/oss-scanner](https://red.anthropic.com/oss-scanner)). CodeVision.ai
doesn't use, enrol in or contact the hosted service, and is not affiliated with it.

None of the three projects publishes a `NOTICE` file for the project as a whole.

CodeVision.ai's own work includes the browser workspace, the scan queue for several repositories, pasting any public repository, the
unified findings model, the evidence levels, the deterministic rules, the fix-approval flow and the pipeline around the engines.

## Other open-source software

The web app uses Next.js, React, Tailwind CSS, Monaco Editor, xterm.js, react-resizable-panels, zustand, cmdk and Lucide icons, and the fonts
Inter and JetBrains Mono (SIL Open Font License 1.1). The API uses FastAPI, SQLAlchemy, Alembic, asyncpg, RQ and others, and builds its PDF
reports with [ReportLab](https://www.reportlab.com/opensource/), which ships the Bitstream Vera fonts used in them (Bitstream Vera licence, kept
with that package). Every package and its licence is in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
