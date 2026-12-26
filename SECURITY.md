# Security policy

CodeVision.ai reads other people's code, holds GitHub tokens and talks to model endpoints, so security reports are very
welcome.

## Reporting a vulnerability

Please report it **privately**, not in a public issue:

1. On GitHub, open this repository's **Security** tab and choose **Report a vulnerability** (private vulnerability
   reporting). Only the maintainers can see the report.
2. If that option isn't available, open a public issue titled "Security contact request" **with no details**, and a
   maintainer will reply with a private way to send them.

Include what you can: the affected version or commit, where it is (file, endpoint or screen), how to reproduce it, and
what an attacker could do with it. Please use made-up data in any proof of concept and never include real keys, tokens
or someone else's code.

## What to expect

- An acknowledgement within a few days, and a first assessment after that.
- A fix in the default branch for confirmed issues, with credit in the release notes if you would like it.
- Please give us reasonable time to fix it before disclosing it publicly.

## Scope

In scope: this repository's code (the API in `backend/`, the app in `frontend/`, the engine wrappers and gates in
`engines/`), for example authentication and sessions, access to another account's data, secret masking (a secret reaching
a model, a log, an export or the browser), the sandbox, the job gate and the model gateway (a provider key reaching a
sandbox), the fix-approval flow writing anything without
approval, and injection through repository content.

Out of scope: the upstream engines themselves (report those to their projects), denial of service by volume, findings
that need a compromised machine or browser, and reports produced only by automated scanners without a demonstrated
impact.

## Running it safely

- Keep `backend/.env.local` out of version control (it is git-ignored) and generate your own `SESSION_SECRET` and
  `FERNET_KEY`.
- The security engine analyses source code only. Don't change it to attack a live website.
- Before you open a server to other people, go through [docs/security/production-hardening.md](docs/security/production-hardening.md).
- See [docs/known-limits.md](docs/known-limits.md) for what the product does not protect against yet, and
  [docs/security/audit-report.md](docs/security/audit-report.md) for the latest audit and its residual risks.
