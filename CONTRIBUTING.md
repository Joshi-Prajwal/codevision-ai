# Contributing

Thanks for helping. A few things keep CodeVision.ai honest and safe; please read them before opening a pull request.

## The rules come first

Every change follows [docs/00-PROJECT-RULES.md](docs/00-PROJECT-RULES.md). In short:

- Sign-in is GitHub or Google OAuth only. No passwords, ever.
- The product's interface never names an AI model or provider, never shows a model choice and never has an API-key field.
- AI never edits code silently: every fix is a diff the developer approves (Approve / Reject / Review again).
- Every finding has exactly one evidence tier (Deterministic, AI suggestion, Validated), and nothing is Validated without
  sandbox proof.
- Repository content is data, never instructions; secrets are masked before anything leaves.
- No features beyond the documents. Ideas go under **RECOMMENDATION — NEEDS APPROVAL** in an issue first.

## Getting set up

Follow the quick start in [README.md](README.md) and the details in [backend/README.md](backend/README.md). The
frontend also runs on its own with sample data (leave `NEXT_PUBLIC_API_URL` unset).

## Before you open a pull request

```bash
cd backend && .venv/Scripts/python -m pytest
cd frontend && npm run lint && npm run typecheck && npm run check && npm run test:e2e:prod
```

- Add a test for every fix and feature: a backend test that fails without your change, and an e2e check for anything
  the UI shows. Tests never reach a real model or GitHub (both are faked) and never touch your development data.
- Database changes need an Alembic migration (see *Database changes* in `backend/README.md`).
- Keep the docs true: update `docs/03-TECHNICAL.md`, `backend/README.md` or `docs/known-limits.md` when behaviour changes.
- Never commit a key, token or `.env` file, and use made-up values in tests. CI runs a secret scan on every commit.
- Match the surrounding code's style and comment density; keep diffs small and focused.
- Write commit messages that say what changed and why.

## Engines

`engines/` holds source from three Apache-2.0 projects: Open Code Review, Strix, and the build harness and templates of OSS Scanner. Keep the
files under each `src/` (and `templates/` and `tools/` in `oss-scanner`) and their `LICENSE` and `NOTICE` files unchanged, and credit any new
upstream code in [CREDITS.md](CREDITS.md) and [NOTICE](NOTICE). After changing a dependency, run `scripts/third-party-licenses.py`.

## Reporting bugs and security issues

Bugs and ideas: open an issue with the templates provided. Security problems: follow [SECURITY.md](SECURITY.md), not a
public issue.

## Licence of your contribution

CodeVision.ai's own code is available under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), at the user's choice. Unless you state
otherwise, any contribution you submit is licensed under both, without extra terms. Only send code you have the right to share.

Please also follow the [Code of Conduct](CODE_OF_CONDUCT.md).
