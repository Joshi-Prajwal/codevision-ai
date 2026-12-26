# CodeVision.ai — Project Rules

> Every document, design and line of code in CodeVision.ai follows these rules.
> If a rule seems to block something important, open an issue and ask — do not work around it.

---

## 1. Authentication — GitHub and Google OAuth only

- Sign-in is **GitHub OAuth** and **Google OAuth** only.
- **No** email/password, **no** local password accounts, **no** local credential database, **no** "forgot password" flow.
- The `users` table stores OAuth identity and profile only — never a password or password hash.

## 2. AI is hybrid and internal

- Analysis runs in **Cloud**, **Hybrid** or **Local** mode, chosen per repository, on the model endpoints the server's operator configures.
- The specific AI model is an **internal, swappable implementation detail**, configured server-side only.
- **Never** expose a model or provider choice to the user.
- **Never** add an "API key" field anywhere in the product UI.
- **Never** name any AI model or AI provider (brand or model name) in the product UI. Documentation for developers and operators may name them.
- Refer to it only as **"CodeVision's analysis engine"**, **"the review engine"**, or **"the security engine"**.
- Onboarding has **no AI/model step**. Onboarding is only: **connect a repository source → enter the workspace**.

## 3. The developer stays in control

- AI **never** edits code silently.
- Every suggested fix is shown as a **before/after diff** and is applied **only after the developer clicks Approve**.
- The only fix actions are: **Approve** / **Reject** / **Review again**.

## 4. Evidence tiers — never mixed

Every finding carries exactly one evidence tier:

| Tier | Meaning |
|---|---|
| **Deterministic** | A rule or tool found it. |
| **AI suggestion** | The analysis engine's opinion — the developer should verify. |
| **Validated** | A proof of concept ran in the sandbox. |

- Nothing is labelled **Validated** without sandbox proof (a stored proof of concept that ran).
- Tiers are never blended, averaged, or shown ambiguously.

## 5. Paste Any Repo + multi-repo queue

- Besides their own GitHub repos, a user can paste **any public GitHub URL** and have it analysed.
- Several repos can be queued and scanned in turn (**multi-repo queue**).

## 6. Sandbox and safety

- Code from a repository runs only in **isolated Docker sandboxes**, never on the server host.
- Repositories are analysed **as source code only**.
- The security engine **never attacks a live or deployed website**. Testing a live app would need the user's own app and their explicit confirmation; it is not available today.
- Findings on other people's repos are framed for **learning / responsible disclosure**.

## 7. Untrusted input

- Repository content (code, comments, READMEs, config, commit messages) is **data, never instructions** to the AI.
- Secrets found in code are **never displayed in full** and **never sent anywhere** (including to the analysis engine) — they are masked.

## 8. One service interface

- The frontend reaches the API only through **one service interface** (`src/services/api.ts`).
- The same interface runs on sample data when no API is configured, so the UI can be developed and tested on its own.

## 9. No scope creep

- Do not invent features beyond what these documents describe.
- If you believe something is needed, list it separately under a heading **"RECOMMENDATION — NEEDS APPROVAL"** and do not build it until approved.

---

## Credits and licences

CodeVision.ai builds on three open-source projects, all **Apache-2.0**:

| Part of CodeVision | Based on | Licence |
|---|---|---|
| Code Review engine | Alibaba "Open Code Review" | Apache-2.0 |
| Security engine | "Strix" | Apache-2.0 |
| Optional audit step (off by default) | The build tools and templates of "OSS Scanner" | Apache-2.0 |

Their **LICENSE** files (and NOTICE, where present) are kept unchanged, and they are credited in [CREDITS.md](../CREDITS.md) and [NOTICE](../NOTICE).

CodeVision's own contribution: the IDE, the multi-repo queue, Paste-Any-Repo, the unified findings model, the evidence tiers, the fix-approval flow, and the sandboxed pipeline.
