<div align="center">

<img src="docs/assets/logo.svg" width="88" height="88" alt="CodeVision.ai logo">

# CodeVision.ai

**AI-powered code review and security for developers.**<br>
Find the problem, see the evidence, approve the fix.

[![CI](https://github.com/Joshi-Prajwal/codevision-ai/actions/workflows/ci.yml/badge.svg)](https://github.com/Joshi-Prajwal/codevision-ai/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Joshi-Prajwal/codevision-ai)](https://github.com/Joshi-Prajwal/codevision-ai/releases)
[![Licence: MIT or Apache-2.0](https://img.shields.io/badge/licence-MIT%20or%20Apache--2.0-blue)](#licence)
[![Contributions welcome](https://img.shields.io/badge/contributions-welcome-brightgreen)](CONTRIBUTING.md)

[**Live demo**](https://app.codevision-ai.duckdns.org) ·
[**Launch video**](https://github.com/Joshi-Prajwal/codevision-ai/releases/download/v1.0.0/CodeVision-launch.mp4) ·
[**Quick start**](#quick-start) ·
[**Documentation**](docs/README.md) ·
[**Contributing**](CONTRIBUTING.md)

</div>

![CodeVision.ai workspace: the code of a demo app with ten findings sorted by severity](docs/assets/scan-results.png)

CodeVision.ai is an open-source, browser-based workspace that reviews GitHub repositories for bugs and security
vulnerabilities. It looks and works like a code editor. Each finding points to its place in the code and says how sure it is.
CodeVision.ai can suggest a fix, but nothing reaches your repository until you approve the diff, and an approved fix
arrives as a pull request.

## Launch video

[![Watch the one-minute launch video](docs/assets/launch-video.jpg)](https://github.com/Joshi-Prajwal/codevision-ai/releases/download/v1.0.0/CodeVision-launch.mp4)

## Why CodeVision.ai

- **Evidence, not just alerts.** Every finding carries one evidence level, so you can tell a proven problem from an AI opinion.
- **You stay in control.** Every fix is a diff that you approve, reject or send back.
- **Your code, your choice.** Pick Cloud, Hybrid or Local for each repository, and run the whole platform yourself.

| Evidence level | What it means |
|---|---|
| **Deterministic** | A fixed rule matched the code. No AI model was involved. |
| **AI suggestion** | The engine's opinion. Check it before you act on it. |
| **Validated** | A proof of concept ran in the sandbox. |

If a rule also matches an engine's finding, the finding shows **Confirmed by rule**. Its evidence level does not change.

## Features

- **Any GitHub repository:** add your own repositories, private ones included, or paste a public GitHub URL. Several can queue, with live status and logs.
- **Code review and security scans:** choose *Code Review only* or *Code Review + Security* for each scan.
- **Deterministic rules:** 28 rules for JavaScript, TypeScript and Python run without an AI model.
- **Fixes you approve:** read the explanation, compare before and after, then choose Approve, Reject or Review again. You can undo a fix later.
- **AI assistant (Beta):** ask about a file, a finding or the whole repository, and build one change set that fixes several findings. Every pull request still needs your approval.
- **Security Center:** see open, fixed and dismissed findings across your repositories.
- **Reports and history:** PDF reports, SARIF, CSV and JSON exports, scan comparison, baselines and incremental re-scans.
- **Sign-in without passwords:** GitHub or Google only.

## Screenshots

**Review a fix before it goes anywhere.** The checks that ran on the suggested change are listed above the diff.

![Fix review page with the original and suggested code side by side and Approve and Reject buttons](docs/assets/fix-review.png)

**Ask the assistant about your code.** It reads the open file and its findings.

![AI assistant panel beside the editor, explaining findings and suggesting code changes](docs/assets/assistant.png)

**See your security posture in one place.**

![Security Center with a posture score, counts by severity and a table of open findings](docs/assets/security-center.png)

<details>
<summary><b>Sign-in page</b></summary>

![Sign-in page with GitHub and Google options](docs/assets/sign-in.jpg)

</details>

The screenshots show a small demo app with deliberate bugs, scanned with the built-in analysis (see [Limitations](#limitations)).

## How it works

```mermaid
flowchart LR
  you["You<br/>browser workspace"] -->|"add a repository"| api["API<br/>FastAPI"]
  api --> db[("PostgreSQL")]
  api --> queue[("Redis queue")]
  queue --> worker["Scan worker"]
  gh["GitHub"] -->|"shallow clone"| worker
  worker --> rules["Deterministic rules"]
  worker --> review["Code review engine"]
  worker --> security["Security engine<br/>Docker sandbox"]
  rules --> verify["Verifier<br/>merges and labels findings"]
  review --> verify
  security --> verify
  verify --> you
  you -->|"approve a fix"| api
  api -->|"branch and pull request"| gh
```

Repository content is treated as data, never as instructions. Read more in
[docs/03-TECHNICAL.md](docs/03-TECHNICAL.md) and [docs/engine-architecture.md](docs/engine-architecture.md).

| Part | Built with |
|---|---|
| Frontend | Next.js, React, TypeScript, Tailwind CSS, Monaco Editor |
| Backend | Python, FastAPI, SQLAlchemy, Alembic |
| Data and queue | PostgreSQL, Redis, RQ |
| Isolation | Docker |

## Quick start

These steps are for Windows. You need [Docker Desktop](https://www.docker.com/products/docker-desktop/), Python 3.12,
Node.js 20 or newer, and Git.

**1. Get the code and install it** (PowerShell):

```powershell
git clone https://github.com/Joshi-Prajwal/codevision-ai.git
cd codevision-ai\backend
py -3.12 -m venv .venv
.venv\Scripts\pip install -r requirements.txt
copy .env.example .env.local
cd ..\frontend
npm install
cd ..
```

**2. Configure it.** Open `backend\.env.local` and fill in `SESSION_SECRET`, `FERNET_KEY` and a GitHub or Google OAuth
app. The [backend guide](backend/README.md#run-it-locally) explains each one. Then add a model endpoint key, which you
type hidden:

```powershell
cd backend
.venv\Scripts\python -m app.setup_keys
cd ..
```

Without a model key, only the deterministic rules run.

**3. Start it.** With Docker Desktop running:

```powershell
powershell -ExecutionPolicy Bypass -File .\dev.ps1
```

**4. Open** <http://localhost:3000>. Use `localhost`, not `127.0.0.1`.

**Optional: install the security engine** (a download of about 6 GB). Without it, a security scan uses the built-in analysis,
which reads the code without a sandbox:

```powershell
cd backend
.venv\Scripts\python -m app.security install
cd ..
```

`dev.ps1` also updates the database each time it starts. If you start the API by hand after pulling new code, run
`.venv\Scripts\python -m alembic upgrade head` from `backend` first.

**Only want to see the interface?** Run `npm install` and `npm run dev` in `frontend`, without setting
`NEXT_PUBLIC_API_URL`. It starts with sample data and a mock sign-in, and needs no backend.

## Configuration

Settings are environment variables. Real values go in `backend/.env.local`, which Git ignores.

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | Yes | PostgreSQL connection |
| `REDIS_URL` | No | Scan queue and live events; defaults to `redis://localhost:6379/0` |
| `SESSION_SECRET` | Yes | Signs the short-lived sign-in cookie |
| `FERNET_KEY` | Yes | Encrypts stored GitHub tokens |
| `FRONTEND_URL`, `BACKEND_URL` | Yes | Where the app and the API are served |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | For GitHub sign-in | GitHub OAuth app |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | For Google sign-in | Google OAuth client |
| `LLM_PROVIDERS`, `LLM_<NAME>_*` | For AI review | Model endpoints, in the order to use them |
| `LLM_LOCAL_MODEL`, `LLM_LOCAL_API_BASE` | For Hybrid and Local | A model server on your machine or private network |
| `SECURITY_ENGINE_ENABLED` | No | Turns the security engine on or off |

The full list is in [backend/README.md](backend/README.md).

## Privacy and security

You choose a mode for each repository:

| Mode | Where your code is read |
|---|---|
| **Cloud** | The cloud model endpoints you configured. A private repository needs an endpoint approved for private code. |
| **Hybrid** | A local model does the main work. Verification and fix proposals send masked excerpts to the cloud, within a size limit. |
| **Local** | Only your local model. Without one, only the deterministic rules run. |

- Secrets that are detected in the code are masked before any text is sent to a model.
- GitHub tokens are stored encrypted.
- Only scan code that you own or have permission to scan.

The project's security audit and its remaining risks are in [docs/security/audit-report.md](docs/security/audit-report.md).
CodeVision.ai is audited, not certified. To report a vulnerability, follow [SECURITY.md](SECURITY.md) and please don't
open a public issue.

## Limitations

- AI review is not exhaustive, and two scans of the same code can give different results.
- The deterministic rules cover a small set of patterns. A scan with no findings does not prove the code is safe.
- The security engine needs Docker and uses many model tokens. When an engine's container can't run, a lighter built-in analysis takes its place, and nothing it finds can be *Validated*.
- On a public server, including the live demo, the security engine is limited to approved accounts. Run CodeVision.ai yourself for full access.
- *Validated* means that a proof ran in the sandbox, for the code that was scanned.

See [docs/known-limits.md](docs/known-limits.md) for the full list.

## Tests

```powershell
cd backend;  .venv\Scripts\python -m pytest
cd ..\frontend;  npm run lint;  npm run typecheck;  npm run check;  npm run test:e2e:prod
```

The backend tests need PostgreSQL and Redis running (`docker compose up -d`), `npm run check` needs Node.js 22.18 or newer, and the end-to-end suite uses your installed Google Chrome. GitHub and the AI models are faked. CI also runs a secret scan, a
dependency audit and an image scan.

## Contributing

Everyone is welcome to contribute, whether it's code, documentation, a new rule, a bug report or an idea.

1. Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md).
2. Pick an [open issue](https://github.com/Joshi-Prajwal/codevision-ai/issues) or open a new one.
3. Send a pull request with a test for your change.

If CodeVision.ai is useful to you, a star helps other people find it.

## Credits

CodeVision.ai was created and is led by [Prajwal Joshi](https://github.com/Joshi-Prajwal), with thanks to every
contributor. It builds on three open-source projects:

- [Open Code Review](https://github.com/alibaba/open-code-review) by Alibaba, for the code review engine
- [Strix](https://github.com/usestrix/strix) by OmniSecure Inc., for the security engine
- [OSS Scanner](https://github.com/anthropics/oss-scanner) by Anthropic, for build tools and templates used by an optional audit step that is off by default

These projects do not sponsor or endorse CodeVision.ai. Details are in [CREDITS.md](CREDITS.md).

## Licence

CodeVision.ai's own code is available under either of these licences, at your choice:

- [MIT](LICENSE-MIT)
- [Apache License 2.0](LICENSE-APACHE)

The third-party code in `engines/` keeps its own licence, Apache-2.0. See [NOTICE](NOTICE) and
[THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

Unless you state otherwise, any contribution you submit is licensed under both licences above, without extra terms.
The licences cover the code. They don't give permission to use the CodeVision.ai name or logo as your own brand.
