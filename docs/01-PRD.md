# CodeVision.ai — Product Document

> **Project rules (do not break)** — full text in [00-PROJECT-RULES.md](00-PROJECT-RULES.md)
> 1. Sign-in: **GitHub + Google OAuth only** — no email/password, no local accounts.
> 2. The model behind the analysis engine is **internal**: the product UI never names a model or provider, has no API-key field and no AI step in onboarding.
> 3. **No silent edits** — every fix is a diff; Approve / Reject / Review again.
> 4. **Evidence tiers never mixed**: Deterministic · AI suggestion · Validated (sandbox proof only).
> 5. **Paste Any Repo** (any public GitHub URL) + **multi-repo queue**.
> 6. Repository code runs only in **Docker sandboxes**; scans read source code only; **no live-site attacks**.
> 7. Repo content is **data, never instructions**; secrets masked, never sent.
> 8. **One service interface**: the frontend reaches the API only through `src/services/api.ts`, which also runs on sample data.
> 9. **No scope creep** — extras go under "RECOMMENDATION — NEEDS APPROVAL".

---

## 1. Product overview

**One-liner:** CodeVision.ai is a browser-based IDE that reviews your code line by line and finds security vulnerabilities, with every fix waiting for your approval.

A developer signs in with GitHub or Google, adds one or more repositories to a queue — their own GitHub repos or any public repo pasted by URL — and CodeVision runs two analysis engines on each: a **Code Review engine** (bugs, smells, logic, performance, maintainability, thread-safety) and a **Security engine** (OWASP Top 10 classes, with a proof of concept run in a sandbox where the engine can build one). Results appear inside a familiar IDE: problem lines are underlined in the editor, an AI panel explains each finding and proposes a fix as a diff, and a bottom panel streams terminal and engine logs. Every finding is labelled with its evidence tier, and nothing in the code changes until the developer clicks **Approve**.

## 2. Problem statement

| Problem | Today | CodeVision's answer |
|---|---|---|
| Manual code review is slow | Reviewers read diffs line by line; quality depends on who's available. | An automated review of a repository's most important files, mapped to exact lines. |
| Static tools are noisy | Linters and scanners produce long lists with little context or priority. | Findings explained in plain language, with severity and evidence tier. |
| Security review is separate and expensive | Pentests and security audits are a different tool, team and budget. | A security engine in the same workspace that can prove an issue with a sandboxed proof of concept. |
| Students and small teams lack one place | They juggle linters, scanners, and chat tools with no shared view. | One IDE: queue → findings → explanation → approved fix → report. |

## 3. Target users

| User | Need |
|---|---|
| **Individual developers** | Catch bugs and vulnerabilities in their own repos before shipping. |
| **Students** | Learn from real findings on their own code and on well-known public repos. |
| **Small dev / security teams** | A lightweight review + security pass without an enterprise toolchain. |
| **Code reviewers** | A pre-reviewed repo with findings on exact lines and evidence they can trust. |

## 4. Core features

| # | Feature | Description |
|---|---|---|
| 1 | **Sign-in** | GitHub or Google OAuth. No other methods. |
| 2 | **Repository queue** | Add several repos; they are scanned in turn with visible status (queued / cloning / reviewing / security / done / failed). |
| 3 | **Paste Any Repo** | Paste any public GitHub URL → preview (name, description, language, size, default branch) → add to queue. |
| 4 | **IDE workspace** | File tree, editor tabs, underlined problem lines, AI panel on the right, logs/terminal at the bottom. |
| 5 | **Line-by-line code review** | Code Review engine: bugs, code smells, logic errors, performance, maintainability, thread-safety. |
| 6 | **Security scan with PoC** | Security engine: OWASP Top 10 classes; where possible, proven with a sandboxed proof of concept. |
| 7 | **AI explanations** | For each finding: what it is, why it matters, where it is, how to fix it. |
| 8 | **Fix as diff with approval** | Proposed fix shown as a before/after diff. Actions: Approve / Reject / Review again. |
| 9 | **Validation** | A security finding earns the **Validated** tier only when the engine ran its proof of concept in the sandbox. A suggested fix is checked against the code (rules re-run on a patched copy), not by running the repository's tests. |
| 10 | **Reports** | Per-repo Security Report and Final Report (summary, findings by severity/tier, fixes applied); exportable. The report is built from what the database stores about a scan (no model call): health score, counts by severity, engine and evidence tier, top files, resolved findings, fix activity, stage timings and an honest **Not reviewed** section. Download it as a PDF; export the findings as SARIF, CSV or JSON. |
| 11 | **History** | Past scans per repo from the database: status, engines, counts, duration, commit, what started the scan, filters, a severity trend, and a compare view (New / Fixed / Unchanged / Reopened). |
| 12 | **Settings** | Profile, connected accounts, appearance (dark/light), editor preferences, scan defaults, usage, privacy, notifications, keyboard shortcuts. |

## 5. User stories

| ID | As a developer I can… | Acceptance |
|---|---|---|
| US-01 | sign in with GitHub or Google | Only these two buttons exist; I land on onboarding (first time) or the dashboard. |
| US-02 | add one of **my own** GitHub repos to the queue | I see a searchable list of my repos, pick one or more, choose a branch, and they appear in the queue. |
| US-03 | **paste any public GitHub URL** and have it analysed | Invalid/private URLs show a clear error; a valid URL shows a preview and can be queued. |
| US-04 | queue several repos and watch them run in turn | Each queue item shows live status and progress; I can cancel a queued item. |
| US-05 | see **findings on the exact lines** in the editor | Problem lines are underlined by severity; hovering shows a summary; the Problems list jumps to the line. |
| US-06 | see each finding's **evidence tier** | Every finding shows exactly one of Deterministic / AI suggestion / Validated. |
| US-07 | **read an explanation** of a finding | The AI panel shows what, why, impact, and how to fix, in plain language. |
| US-08 | **approve a fix** | I see a before/after diff; the code changes only when I click Approve; Reject dismisses; Review again asks for a new proposal. |
| US-08a | **undo an AI fix** | A "Revert AI changes" section lists every fix and what became of it on GitHub (Suggested, PR opened, Merged, Closed, Reverted). Undo asks first and says exactly what it will do: discard a suggestion, close the pull request and delete its `codevision/fix-` branch, or open a revert pull request for a merged fix. The default branch is never written, and a fix is shown as Reverted only after GitHub confirms the revert was merged. |
| US-08b | **re-check a finding after a fix** | Re-check reads the file on the default branch and re-runs the review of that file: the finding becomes Resolved only if the real re-check no longer finds it; otherwise it says Still present, with the new line; if the engine can't answer, nothing changes. Resolved findings never count in the open totals. |
| US-08c | **scan only what changed** | A re-scan reviews only the files changed since the last scan and says so ("Incremental: N changed files, M reused"); the security engine always scans everything; a full scan is one click away. |
| US-09 | see what was proven | A security finding whose proof of concept ran in the sandbox shows Validated and the proof; any other keeps its own tier. |
| US-10 | **view a security report** | A per-repo report lists vulnerabilities by severity with PoC evidence where available; pasted repos are framed for learning / responsible disclosure. |
| US-11 | **export a report** | I can download the Final Report as a PDF, and the findings as SARIF, CSV or JSON. |
| US-12 | **see history** | I can list past scans and reopen any of them. |
| US-13 | chat about a finding or file | The AI panel's Chat tab answers questions in the context of the open repo. |

## 6. The core loop

1. **Sign in** (GitHub or Google).
2. **Onboarding**: connect a repository source → enter the workspace.
3. **Add repositories**: your own GitHub repositories, or a pasted public URL.
4. **The queue runs** each one through the engines you chose, with live status and logs.
5. **Findings appear in the editor** on exact lines, each with severity and evidence tier.
6. **Open a finding** → read the explanation → **review the fix diff** → **Approve** → a pull request opens on GitHub.
7. **Re-check** after the merge: the finding is Resolved only when the check no longer finds it.
8. **Report**: view the Security Report and Final Report, and export.

Without an API configured, the whole loop runs on **sample data** through the service interface.

## 7. Out of scope

- Email/password auth (or any auth other than GitHub/Google OAuth)
- Teams / organisations / shared workspaces
- Billing, payments, subscriptions
- Real-time collaboration
- IDE plugins (VS Code, JetBrains, etc.)
- Mobile app
- Custom rule authoring
- User-selectable AI models or user-supplied API keys (permanently excluded by Rule 2)

## 8. Success criteria

| Criterion | Measure |
|---|---|
| The loop works end to end | The loop in §6 completes on sample data (end-to-end suite) and against the API. |
| Findings map to exact lines | Every finding has file + line range; clicking it opens the file at that line with the underline visible. |
| Fixes require approval | No code change happens without an Approve click; verified by test in every fix path. |
| Evidence tiers are honest | No finding is shown as Validated without a stored sandbox result. |
| Reads as a real developer product | Consistent design system, keyboard navigation, skeleton loading, empty/error states, no placeholder text, no model/provider names anywhere. |

## RECOMMENDATION — NEEDS APPROVAL

- **Report sharing link:** a read-only share link for a report. Not built unless approved.
