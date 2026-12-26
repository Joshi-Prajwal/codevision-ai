# CodeVision.ai — Technical Document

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

## 1. Stack

### Frontend

| Tool | Why |
|---|---|
| **Next.js (App Router) + TypeScript** | File-based routing, layouts for the app shell, easy static/Node hosting, typed end to end. |
| **Tailwind CSS** | Design tokens as CSS variables mapped into Tailwind; fast, consistent styling. |
| **Monaco** (`@monaco-editor/react`) | The editor and diff engine behind VS Code: decorations for findings, built-in diff view, accessibility mode. |
| **xterm.js** | Terminal rendering for the Terminal tab, which shows a scan's output; it is not a shell. |
| **react-resizable-panels** | Resizable, collapsible IDE panels with persisted sizes. |
| **zustand** | Small, simple global state (session, queue, open tabs, selected finding, panel layout). |
| **lucide-react** | The single icon set. |
| **cmdk** | Command palette. |

### Backend

| Tool | Why |
|---|---|
| **FastAPI** (Python) | Async, typed (Pydantic), native WebSockets; both engines are Python-friendly. |
| **PostgreSQL** | Reliable relational store; JSONB for engine-specific details. |
| **Redis + RQ** | Simple job queue for the multi-repo queue; Redis pub/sub for live logs. |
| **Docker** | The engines run in isolated, resource-limited containers. |
| **WebSockets** | Live queue status, logs and notifications. |

## 2. Frontend architecture

```
frontend/src/
  app/                    # Next.js routes (App Router)
    (auth)/               # Sign-in, the OAuth callback, onboarding
    (app)/                # The app shell and every signed-in screen
    (legal)/              # Terms, privacy, acceptable use, security
    globals.css           # Design tokens (dark and light)
  components/
    ui/                   # Design-system primitives (Button, Badge, Tabs, Modal, …)
    shell/                # Top bar, activity rail, command palette, notifications
    workspace/            # File tree, editor, diff, findings, source control, logs
    assistant/, repos/, security/, reports/, history/, settings/, admin/, …
  store/                  # zustand stores (app, workspace, session, sync, …)
  services/api.ts         # The single service interface (types and functions)
  mocks/                  # Sample data for mock mode: repositories with anchored findings and fixes
  lib/                    # Domain types and small helpers
  proxy.ts                # Security headers (a per-request Content-Security-Policy nonce)
```

**The service interface rule:** components and stores call **only** `services/api.ts`. `api.ts` exports typed async functions. With `NEXT_PUBLIC_API_URL` set they call the REST and WebSocket API; without it they answer from the sample data in `src/mocks/`. Components don't know which.

**Findings are anchored, not line-numbered:** each finding stores `anchor` = the exact code text it points at; the line/column is derived at render time (`src/lib/anchor.ts`), so findings never drift. `npm run check` verifies every mock anchor and fix maps to exactly one place.

Mocks simulate latency and streaming (queue status ticks, log lines, AI text chunks) so loading and live states are real in the UI.

**Mock mode never reaches production.** It exists for development and the e2e suite only. `LIVE` (declared in
`src/live.d.ts`) is replaced by a literal at build time (`next.config.ts`, `compiler.define`), so a build with
`NEXT_PUBLIC_API_URL` drops every mock-only branch, and `@/mocks` resolves there to `src/mocks/none.ts`, which has no
fixtures. `npm run check` proves it: `scripts/live-bundle.mts` builds with a placeholder API URL (into `.next-live-check`)
and fails if the output holds a mock repository, the mock user, or a sample label such as "Sample data" or "mock mode".

## 3. Backend architecture

```
Browser ──HTTPS/WS──► FastAPI API ──► PostgreSQL
                          │  ▲
                   enqueue│  │status / logs (Redis pub/sub)
                          ▼  │
                       Redis (RQ queue)
                          │
                          ▼
                    Scan worker
                         1. clone (git, locked down; GitHub only)
                         2. Code Review engine (container, no network*)
                         3. Security engine (its commands run in a Docker sandbox**)
                         4. deterministic rules
                         5. normalise and merge → Finding[]
```
\* except the job's model gateway, through a one-port gate (see §4 and §14).
\** that sandbox keeps Docker's default outbound network unless `SECURITY_SANDBOX_NETWORK` is set (see §14).

**Job pipeline** for each queued repo:

1. **Clone** the repository at the chosen branch (shallow, depth 1) into `CLONES_DIR` and record the commit. Nothing in a clone is executed.
2. **Code Review engine** runs in its own container over a masked copy of the source.
3. **Security engine** runs over a masked copy of the source, when the scan includes it. It never tests a live target.
4. **Rules** run over the clone, without a model.
5. **Normalise** the results into the unified **Finding** model (below), mask secrets and merge duplicates before storing.
6. **Stream** every stage's status and log lines to Redis → WebSocket.
7. **Clean up** the containers, their networks and the masked copies. The clone stays, for the workspace, until it is unused for `RETENTION_CLONE_DAYS` or the repository is removed.

### Unified Finding model

| Field | Type | Notes |
|---|---|---|
| `id` | uuid | |
| `scan_job_id` | uuid | |
| `engine` | `review` \| `security` | |
| `category` | string | e.g. bug, smell, logic, performance, maintainability, thread-safety, injection, xss, … |
| `rule_id` | string? | Engine rule / check id when deterministic |
| `cwe` / `owasp` | string? | Security findings |
| `severity` | `critical` \| `high` \| `medium` \| `low` \| `info` | |
| `evidence_tier` | `deterministic` \| `ai_suggestion` \| `validated` | Exactly one |
| `title` | string | |
| `message` | string | Short summary |
| `file_path` | string | Repo-relative |
| `start_line`, `end_line`, `start_col`, `end_col` | int | Exact location |
| `code_snippet` | text | Secrets masked |
| `status` | `open` \| `fixed` \| `dismissed` | |
| `raw` | jsonb | Original engine output (masked) |

Duplicates from the same engine, rule and location are collapsed. When both engines report the same kind of problem at the same place, one finding is kept and the scan log says so; findings of other kinds there stay separate.

## 4. AI / analysis layer

The analysis engine runs in **Cloud**, **Hybrid** or **Local** mode, chosen per repository:

- **Model endpoints** are whatever the operator configures: cloud endpoints, a local model server, or both. They answer reviews, explanations, fix proposals and chat.
- **Sandboxed engines** run in Docker and call a model only through an **internal gateway** in the server process, which holds the keys.

Rules for this layer:

- The model endpoints sit behind the providers layer (`app/providers.py`, `app/llm.py`), configured by **server-side environment variables only**. Swapping it is a config change. No user-facing setting, no API-key field, no model or provider name in the UI.
- **Rules where possible, AI for the rest.** What a rule can decide is decided by the rule: it gives **Deterministic** findings, corroborates engine findings and re-checks fixes. The model adds **AI suggestion** findings the rules can't express, explains findings and proposes fixes. Model output never upgrades a tier by itself.
- **Rule pack** (`backend/app/rules.py`, every rule in [rules.md](rules.md)): 28 rules for JavaScript/TypeScript and Python run after the engines on every scan unless the user turns them off (Settings → Analysis), with no model call. A rule anchors on one line, may judge the whole call that starts there or follow a local variable back to where it was built in the same Python function (SQL, templates, shell commands), and has a negative filter for its safe forms; tests, fixtures, examples, vendored and minified code and comments are skipped. Findings are tier **Deterministic** (shown as "Deterministic rule" with the rule id), tagged Code Review or Security, anchored and fingerprinted like model findings (so dismissals and Resolved follow them). A hit that a finding of the same scan already covers (same fingerprint, or a finding of the same kind on that line) is not stored again: it is attached to that finding as **corroboration** (`findings.corroboration`, migration 0013: rule id, title, message, CWE), shown as "Also matched by rule <id>" with a "Confirmed by rule" badge and carried into SARIF (`properties.corroboratedBy`), CSV (`corroborated_by`), JSON (`corroboratedBy`), the report and the PDF. The finding keeps its own tier (an AI suggestion stays an AI suggestion) and is counted once on every surface; `stages.rules.corroborated` says how many findings a rule confirmed. The stage is `stages.rules`; it never makes a scan count as analysed on its own, its findings are never carried over by an incremental scan (it reruns over every file), and SARIF puts them in a run of their own ("CodeVision.ai Rules"). The overview and the report say the rules cover only a few patterns: no hit is not a clean result. Every job has an `analysis` label (Code Review, Security, Code Review + Security, **Rules only**, Nothing analysed) used by the queue, history, report, PDF and notifications; a rules-only scan has no counts.
- **Anthropic's own API** (`app/anthropic_api.py`, the official `anthropic` SDK, which talks `httpx2`). A provider named `anthropic` (`providers.KNOWN`: base `https://api.anthropic.com`, model `claude-opus-5-5`, `api: "anthropic"`) is asked through `POST /v1/messages` instead of chat/completions: the system text goes in `system`, turns alternate, no sampling parameters are sent (the API rejects them), thinking depth is `output_config.effort` (`low`, or `medium` when the provider's thinking switch for the role is on) with room added to `max_tokens`, and a refusal is answered by the API's own server-side fallback (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`); a refusal the whole fallback chain keeps moves on to the next provider without resting the key. The SDK never retries (`max_retries=0`): its typed errors become the chain's usual cooldowns (401/403 a dead key, 404 the model, 413 or a too-long 400 a learned request cap, 429 the rate-limit rest with Retry-After honoured or the quota cap, 500/529 and timeouts an outage), so key pools, lanes, budgets, privacy modes and masking apply unchanged. `Provider.api` keeps it out of every engine path (`providers.Chain(native=False)`, the default: the gateway and the engines' containers speak the OpenAI format); `app.llm` and the availability messages of the features it serves use `native=True`. `python -m app.check_providers` checks it through the same adapter. Keys, lanes and ranking: [api-keys.md](api-keys.md).
- **Engine choice per scan.** Adding a repository and re-scanning offer Code Review only or Code Review + Security. `SECURITY_ENGINE_ENABLED=false` keeps the security engine off on every path: `GET /scan-options`, `queue_scan`, a job queued before the switch, the security stage and the provider chain (no provider for the `security` role). A blank `LLM_<NAME>_ROLES` means every role; a list with no known role means the provider is not used.
- **Privacy modes (Cloud, Hybrid, Local)**, per repository (migration 0010: `repositories.privacy_mode`, `cloud_fallback`, `mode_confirmed`). Cloud: the cloud providers, never the local one. Local: the local provider only; no cloud key is touched. Hybrid: one function, `providers.route(mode, lane, step)`, decides per model step: reading, triage, the coverage map, explanations and the assistant's answers run on the local provider (`LLM_LOCAL_*`, private-safe), the Verifier's second look and fix proposals on a cloud provider as masked excerpts (`assist.excerpt`: at most half the file, never a whole one; a file too short for that is refused), within `LLM_HYBRID_CLOUD_MAX_TOKENS` per request and, for the Verifier, per scan. A private repository's cloud steps need its permission (`cloud_fallback`, shown as "Allow cloud steps for private code") and a `private_ok` provider. Nothing moves to the other side by itself: the old automatic cloud fallback is gone. Enforced centrally in `providers.Chain.eligible`/`pick` from the repository's `Access`, which every model path passes (review engine, security gateway, explanations, fixes, chat, re-check). Secrets are masked at `llm.complete`, the last step before any request, in every mode. No usable provider: the stage is skipped with the mode's reason and the rules still run. A private repository has no default: adding one needs a mode (422 otherwise) and one added before modes existed must get one before its next scan (409); the UI asks in the add, re-scan and repository-settings screens. Existing repositories got the user's default (Cloud). The UI says Cloud / Hybrid / Local and where code goes, never a provider.
- **Provider profiles** (`app/profiles.py`). A provider is a profile plus `LLM_<NAME>_*` settings: models per lane, limits, features, the effort per step, and pace. `app/llm.py` sends what the profile supports (tool calls, a JSON schema, a stream) and maps each error; the gateway does the same for the engine's Workers, which never hold a real key. A private repository in Cloud mode goes only to a `private_ok` provider. How to add one, the error table and the lane shares: [providers.md](providers.md).
- **Lane shares** (`app/allowance.py`, migration 0033: `token_ledger.provider`, and rows that outlive their account). A provider's allowance divides between the assistant and scans, each with its own stop, from real usage in the ledger. `GET /admin/cloud` gives the admin panel lanes, percentages and health, never a name.
- **Long conversations** (`app/agent/loop.py`, migration 0034: `agent_sessions.summary`). A per-turn input cap (`AGENT_TURN_INPUT_TOKENS`), attached files from the scanned copy framed as data, and a rolling summary past the sliding window. Events `delta` and `notice` carry a streamed answer and anything left out.
- **The local model** (`app/local_model.py`, migration 0031). Configured by `LLM_LOCAL_*` only; the frontend never takes an address, and a host that isn't loopback, private or `host.docker.internal` is refused (`providers.base_allowed`; link-local and 0.0.0.0 too, names are not resolved). `status()`: `not_configured`, `unreachable` or `connected`, with latency and a context tier, from one `GET /models`, remembered 15 s per process. `test()`: one tiny completion offering a tool; whether tools work is kept in Redis for 7 days. Requests stream, in a queue of `LLM_LOCAL_MAX_CONCURRENCY` per process (the gateway's threads and `llm` share it), each timed out. A small context or a model without tools gets `app/direct.py` (chunked by `direct.sizes`, structured JSON, validated, one retry); the assistant then answers without tools and says so. A Local or Hybrid scan whose model doesn't answer, at the start (with backoff) or when a stage stops short, is held as status `waiting_local`: no worker stays on it, nothing goes to the cloud, and `POST /scans/{id}/resume` starts it from the top once the model answers, or, in Hybrid, runs this one scan in Cloud (`scan_jobs.cloud_override_at` and the audit log). With a context too small the security engine is refused at queue time and skipped in the pipeline with "The security engine needs a larger local model context", never downgraded quietly. `stages.routing` records the mode and the counts of local and cloud steps; `stages.verifier` the second look, whose verdict sits in `findings.raw.secondLook` and changes no tier. Local tokens go to `model_usage` as `local` and to `token_ledger` in a `local` lane no limit counts. Sandboxes keep receiving no keys and no direct network: they reach the local server only through the job gateway on the host.
- **GitHub connection health.** `GET /github/status` checks the saved token with one `GET /user` (cached a minute per user and token) so Settings never says Connected for a token GitHub rejects; every 401/403 from GitHub is logged with GitHub's message, request id, endpoint and scope headers, never the token. Limits: [known-limits.md](known-limits.md).
- **Validated** is set only for a security finding whose proof of concept ran in the sandbox (§8, evidence tiers). The proof is stored with the finding.
- **Prompt-injection defence (Rule 7):** repo content is passed as clearly delimited data; system instructions are fixed server-side; the model has no tools that act outside the sandbox; model output is parsed into strict schemas (explanation, diff) and rejected if it doesn't fit; fixes must apply cleanly to the referenced file/lines.
- **Secrets:** a secret-detection pass runs before any content reaches the model; detected values are replaced with masked placeholders.

## 5. Database choice

**PostgreSQL** — relational integrity between users, repos, jobs and findings; JSONB for engine-specific payloads.

## 6. Database schema

No password or credential-hash columns exist anywhere (Rule 1).

The first migration (`backend/alembic/versions/0001_initial_schema.py`) creates users, sessions, repositories, scan_jobs, findings, ai_explanations, fix_suggestions, scan_logs, reports and scan_cache; later migrations add the rest. Foreign keys to a user, repository, scan or finding are indexed and cascade on delete (`fix_suggestions.decided_by` sets null). Enum-like columns are text with a CHECK constraint. `backend/app/models.py` has every column; the tables below are the main ones.
**Usage (migration 0014, `model_usage`):** model tokens per account, UTC day and kind of endpoint (`cloud` / `local`), primary key on all three. `providers.Chain.spend` adds each answer's tokens (from its usage, else the estimate) for the account in `providers.owner` (set by the scan and by the signed-in request; the security gateway captures it when it starts), and `usage.flush` adds them to the row after each assistant answer and at the end of each scan. Never a provider, model or host. It cascades with the user, is part of Export my data, and the account merge adds the counts together. `GET /usage` (Settings → Usage) reads it with the account's scans, findings and fixes; `GET /healthz/details` reports each part's state for a signed-in user.

**Usage limits (migration 0027, `token_ledger`, `usage_limit_overrides`, `app/limits.py`):** the same spends, per account and lane (`scan` / `assistant`, from the provider's lane) with the time, written by `usage.flush` beside `model_usage`. Every model call checks the account's rolling 5-hour and 7-day windows first (`app.llm` per answer, the gateway per engine request, the review stage per batch): under a per-account advisory lock it refuses when a window is used up (`llm.LimitReached` / gateway problem `usage_limit`, with `You've used your 5-hour Assistant limit. It resets at <UTC instant>.`) and otherwise inserts an unsettled reservation of the call's estimate, deleted once the real count is flushed; reservations older than 30 minutes stop counting. Defaults from `USAGE_LIMIT_<LANE>_<5H|7D>`; an admin override per account. `GET /usage` and `GET /usage/limits` report them (real counts only). The gateway now counts every request made for an account (before: only providers with a budget or a thinking switch).

**Feedback (migration 0028, `feedback`, `feedback_attachments`, `app/feedback.py`, `app/mail.py`):** a report per row (type, status `new` / `in_review` / `planned` / `done` / `closed`, masked description and steps, masked fixed-field diagnostics, the account's email, `email_status`), cascading with the user and part of Export my data; screenshots re-encoded with Pillow (metadata dropped) in their own table. `POST /feedback` is CSRF-guarded, limited to 5 per account per hour and audited (`feedback.create`, ids and counts only). With `SMTP_HOST` and `SMTP_FROM` it enqueues `app.mail.deliver_feedback` on the `mail` RQ queue (workers take it before the scan queue), which emails `FEEDBACK_ADMIN_EMAIL` and the sender, retrying with backoff, and records `sent` or `failed`. Tests use a fake SMTP server (`tests/fake_smtp.py`).

**Admin panel (migration 0029, `feedback_notes`, `app/admin.py`, `/admin`):** for accounts whose verified `users.email` is in `ADMIN_EMAILS` (`auth.is_admin`; `/auth/me` says `admin` so the account menu shows the link). Every `/admin` endpoint depends on `admin_user` (403 otherwise) and every change is CSRF-guarded and audited: `admin.feedback.status` (before, after), `admin.feedback.note`, `admin.feedback.reply` (or `.failed`), `admin.limits.set` (the values and the reason), and `admin.feedback.view` when a report is opened. Notes and replies are masked; a reply is emailed at once through `app.mail.send` after a preview. Lists are 25 a page.
**Sign-in methods (migration 0009, `user_identities`):** one row per provider account linked to a user (`provider`, `provider_user_id` unique together, `email`, `email_verified`, `login`, `linked_at`); every existing user got the row of the sign-in it was created with. `users.provider` stays the method the account was created with (its name and picture follow it). The GitHub token stays on `users` (`github_token_encrypted`) and belongs to the account's GitHub link.
**Undo, re-check, reports (migration 0008):** `fix_suggestions` gains `base_sha`, `merged`, `merge_sha`, `closed_at`, `reverted_at`, `revert_pr_url`, `revert_pr_number`, `revert_state`, `branch_exists`, `synced_at` and the statuses `merged`, `closed`, `reverted`, `discarded`; `findings` gains the status `resolved` and `resolved_at`, `reopened_at`, `recheck`; `scan_jobs` gains `trigger`, `scan_mode` and `summary`; `repositories` gains `baseline`. `scan_cache` (repo URL, commit, engine-settings hash → scan) now backs incremental scans, and `reports` holds one stored report per scan (`kind = 'final'`).
**Stages and dismissals (migration 0004):** `scan_jobs.stages` (per-stage outcome), `findings.fingerprint` (indexed) and `findings.dismissed_reason` / `dismissed_at`. `findings.code_snippet` holds the anchor.
**Progress and scopes (migration 0003):** `scan_jobs.progress` (0–100) and `users.github_scopes`. `scan_logs.channel` is the line's source (`system` / `review` / `security`).
**Names are case-insensitive, as on GitHub (migration 0012):** a unique index on `(user_id, lower(url))` keeps one row per repository whatever its spelling; adding, previewing (cache key), the Remove confirmation and the account merge's conflict check all compare names without case, and adding again stores GitHub's own spelling. The migration stops and names any rows that differ only in case, so a copy can be removed first.
**Repository metadata (migration 0002):** `repositories` also has `description`, `stars`, `pushed_at` (GitHub metadata for the cards) and `clone_path` (latest successful clone). The job's `commit_sha` is the cloned commit.

**users**
| Column | Type |
|---|---|
| id | uuid PK |
| name | text |
| email | text (from OAuth, nullable; verified emails only) |
| avatar_url | text |
| provider | `github` \| `google` |
| provider_user_id | text (unique with provider) |
| github_login | text (GitHub sign-in only) |
| github_token_encrypted | bytea, nullable (Fernet with `FERNET_KEY`; GitHub only; never sent to the frontend) |
| onboarded | bool default false |
| created_at, last_login_at | timestamptz |

**sessions**
| Column | Type |
|---|---|
| id | text PK (SHA-256 of the random cookie token; the token itself is never stored) |
| user_id | uuid FK |
| expires_at | timestamptz (30 days: the absolute limit) |
| last_seen_at | timestamptz (7 days idle) |
| created_at | timestamptz |

**repositories**
| Column | Type |
|---|---|
| id | uuid PK |
| user_id | uuid FK |
| source | `own` \| `pasted` |
| provider | `github` |
| owner, name | text |
| url | text |
| default_branch | text |
| is_private | bool |
| language | text |
| size_kb | int |
| created_at | timestamptz |

**scan_jobs**
| Column | Type |
|---|---|
| id | uuid PK |
| repository_id | uuid FK |
| user_id | uuid FK |
| branch | text |
| commit_sha | text |
| status | `queued` \| `waiting_local` \| `cloning` \| `reviewing` \| `security` \| `validating` \| `done` \| `failed` \| `cancelled` |
| queue_position | int |
| engines | text[] (`review`, `security`) |
| engine_versions | jsonb |
| error | text |
| queued_at, started_at, finished_at | timestamptz |

**findings** — columns as in the Unified Finding model (§3), plus `created_at`, `updated_at`.

**ai_explanations**
| Column | Type |
|---|---|
| id | uuid PK |
| finding_id | uuid FK |
| what, why, impact, how_to_fix | text |
| engine_version | text (internal only, never shown in UI) |
| created_at | timestamptz |

**fix_suggestions**
| Column | Type |
|---|---|
| id | uuid PK |
| finding_id | uuid FK |
| file_path | text |
| diff | text (unified diff) |
| status | `suggested` \| `approved` \| `pr_opened` \| `merged` \| `closed` \| `reverted` \| `discarded` \| `rejected` \| `failed` \| `superseded` \| `no_fix` |
| decided_by | uuid FK → users |
| decided_at | timestamptz |
| branch, pr_url, pr_number | the branch and pull request, once approved |
| created_at | timestamptz |

**scan_logs**
| Column | Type |
|---|---|
| id | bigserial PK |
| scan_job_id | uuid FK |
| channel | `review` \| `security` \| `agents` \| `system` |
| level | `info` \| `warn` \| `error` |
| message | text (masked) |
| ts | timestamptz |

**reports**
| Column | Type |
|---|---|
| id | uuid PK |
| scan_job_id | uuid FK |
| kind | `security` \| `final` |
| summary | jsonb |
| created_at | timestamptz |

**scan_cache**
| Column | Type |
|---|---|
| repo_url | text |
| commit_sha | text |
| engine_versions_hash | text |
| scan_job_id | uuid FK (source of cached results) |
| PK | (repo_url, commit_sha, engine_versions_hash) |

**Settings** are one JSONB column on `users`, validated against the settings registry ([settings.md](settings.md)). **Notifications** are made in the browser from live scan events and are not stored.

**History** is a view over `scan_jobs` + counts from `findings`.

## 7. Authentication flow

GitHub and Google OAuth only (Authorization Code flow with `state` + PKCE), handled by the FastAPI backend.

Run instructions: [backend/README.md](../backend/README.md).

1. User clicks **Continue with GitHub/Google** → the browser navigates to `GET {API}/auth/{provider}/login` → redirect to the provider. Authlib keeps `state` + PKCE verifier (and the OIDC nonce for Google) in a signed 10-minute cookie.
2. Provider redirects to `GET /auth/{provider}/callback` → backend checks `state`, exchanges the code, fetches the profile (GitHub: `/user` + primary verified email; Google: verified ID-token claims), upserts `users` on `(provider, provider_user_id)` and stores the GitHub token encrypted.
3. Backend creates a `sessions` row and sets the **httpOnly, SameSite=Lax** cookie `cv_session` (**Secure** when `BACKEND_URL` is https), then redirects to the frontend's `/auth/callback`. The existing callback screen calls `GET /auth/me` and routes to `/onboarding` (not onboarded) or `/home`. Errors redirect to `/login?error=<provider>`.
4. Frontend calls `GET /auth/me` (with credentials) via `api.getSession()`: user or 401. "Enter workspace" calls `POST /auth/me/onboarded`.
5. Sign-out (`POST /auth/logout`) deletes the session row and cookie.

**Account linking (one account per person).** The callback looks the provider account up in `user_identities`; an account created before linking existed is found by `users.provider` + `provider_user_id` and gets its row. Otherwise, when the provider says the email is **verified** (Google's `email_verified` claim; for GitHub, an address `GET /user/emails` lists as verified), the oldest account with that verified email gets the provider linked (`account.link` audited) instead of a new account being made. An unverified email never links. **Connect GitHub / Connect Google** (`/auth/{provider}/connect`) add a method to the signed-in account; a provider account that already signs in to another account is refused (`link_error=in_use`) and nothing is stored. **Disconnect** (`DELETE /auth/identities/{provider}`) refuses the last method (409); disconnecting GitHub deletes its token. Duplicates made before linking are merged with `python -m app.merge_accounts keep merge` (dry run by default; `--apply --confirm` moves repositories with their scans, findings, fixes and reports, sign-in methods, consents, unset settings and audit rows in one transaction, refuses a repository both own, audits `account.merge`, prints no token).

CORS allows only `FRONTEND_URL` with credentials. Cookie-authenticated POSTs must send `Origin: FRONTEND_URL` (CSRF guard).

**GitHub scopes (permissions), and why each is asked for** (`app/scopes.py` is the one list; `GET /github/permissions` serves it, and the UI reads it before it sends anyone to GitHub):

| Scope | Asked | Why | Features that use it |
|---|---|---|---|
| `read:user` | at sign-in | Your GitHub name and avatar, so you can sign in with GitHub. | Sign-in |
| `user:email` | at sign-in | Your verified email address, so your account can be found, linked and recovered. | Sign-in, account linking |
| `public_repo` | the first time you open something on a public repository | Only after you approve each one, write to `codevision/fix-*` branches and open what you asked for, on public repositories. | Pull requests, issues, review comments, undo, on public repositories |
| `repo` | the first time you add a private repository | Reach your private repositories, and, only after you approve each one, write to `codevision/fix-*` branches and open what you asked for. GitHub has no narrower permission for this: it covers every repository you can reach. | Listing and cloning repositories; fix and change-set pull requests; the source control commit; the pull requests panel; blame and line history; the branch switcher; issues from findings; review comments; SARIF upload to a public repository |
| `security_events` | only the first time you upload to code scanning on a private repository | Upload CodeVision's findings to the repository's code scanning alerts (Security tab) and read back whether GitHub processed them. | SARIF upload to a private repository |

Nothing else is asked for: no `workflow` (CodeVision never changes GitHub Actions files on its own behalf; a commit that would is refused by GitHub and said so), no `admin:*`, no `delete_repo`, no organisation scopes. A feature that needs a scope the connection lacks says so in plain words and offers **Reconnect GitHub**, whose dialog lists the permission and the reason before the GitHub page opens (`/auth/github/connect?feature=<id>`; the request carries the sign-in scopes, the extra scopes already granted, and the feature's own, so a reconnect never takes a permission away). The scopes GitHub actually granted are stored in `users.github_scopes`, next to the Fernet-encrypted token (unchanged); nothing else from GitHub's token response is kept. A user whose token predates `repo` gets `github_private_access: false` from `/auth/me`, and My Repos shows "Reconnect GitHub for private access". Google sign-in users can still paste public repos and can connect GitHub later from onboarding or Settings.

**Frontend modes.** With `NEXT_PUBLIC_API_URL` set, `services/api.ts` uses the real flow above and the API for every other call. Unset, it keeps the mock auth below, so the frontend runs standalone (the e2e suite always runs this way).

**Mock auth (UI prototype, not real OAuth):** `api.startSignIn(provider)` simulates the provider hand-off and returns `/auth/callback?provider=…`; the callback screen calls `api.signIn(provider)`, which stores a mock session in `sessionStorage` (standing in for the session cookie) and routes to `/onboarding` or `/home`. Failures return to `/login?error=<provider>`; `/login?mock=error` forces one failure (mock mode). Client-side guards (`components/auth/Guard.tsx`) protect app routes in both modes, using `getSession()`. The API enforces auth on its own endpoints.

## 8. APIs and integrations

**GitHub REST API**
- `GET /user/repos` — list own repos; `GET /repos/{owner}/{repo}/branches` — branches.
- `GET /repos/{owner}/{repo}` — preview for pasted URLs (public check, size, language, default branch).
- Clone over HTTPS (with a token only for the user's own private repositories, never for pasted ones).
- Create a branch and a pull request for an approved fix.

**Built: repositories**, endpoints and limits in [backend/README.md](../backend/README.md): My Repos (`GET /github/repos`, branches on demand), Paste-Any-Repo preview (`POST /repos/preview`, the same URL rules as the frontend, cached 10 min), add + shallow clone (`POST /repos`), `GET /repos`, `GET /repos/{id}/tree`, `GET /repos/{id}/file`, and Connect GitHub (`GET /auth/github/connect`).
- **Cloning** runs on the API or worker host with git fully locked down (no config, hooks, credential helpers, LFS filters or symlinks; https only), into `CLONES_DIR` outside the project. Nothing in it is executed. `.git`, dependency/build folders, binaries, minified and >1 MB files are removed; the rest must fit 5,000 files / 200 MB.
- Private repositories are added from My Repos only (write access required). They clone with the owner's token, passed to git through environment variables only. Pasted repos never get a token.

**Built: the scan queue.** The API queues jobs on Redis (RQ). A separate worker (`python -m app.worker`, one job at a time: RQ `SimpleWorker`, since Windows can't fork) runs `queued → cloning → reviewing → security → done | failed | cancelled` with progress 0–100.
- **Logs:** each line is stored in `scan_logs` and published on the owner's Redis channel. `/ws/queue` and `/ws/scans/{id}` stream them (cookie auth, Origin check, own channel only).
- **Controls:** `POST /scans`, `POST /scans/{id}/cancel`, `POST /repos/{id}/rescan`, `DELETE /repos/{id}`.
- **Cancel:** every worker write is conditional on the job still being active, so a cancel or remove stops it within ~0.5 s, killing git mid-clone.
- **Restarts:** the worker marks interrupted jobs failed on startup and re-queues jobs Redis lost. It leaves alone the scans the API's runner is running (Redis set `cv:embedded:running`) and the scans any other registered, live worker is running (its current RQ job id is the scan's id); a dead worker on this machine is unregistered first, so its scan is repaired. An API restart interrupts nothing a separate worker runs.
- **No worker running:** by default (`EMBEDDED_WORKER=true`) the API starts the same worker in a background thread, and runs a job no worker has taken within 5 seconds itself (`app/runner.py`). Every runner claims a job atomically (`queued` → `cloning` in one `UPDATE … WHERE status = 'queued'`), so a scan never runs twice; a scan the API was running when it stopped is marked failed at its next start. `tests/test_runner.py` covers the claim, the grace period, restart recovery and both "a worker starts while another is mid-scan" cases.
- **No Docker:** a stage whose engine container can't run uses the built-in analysis (`app/direct.py`, `BUILTIN_ANALYSIS`, or always with `ANALYSIS_ENGINE=builtin`): the provider chain asked directly about the most important masked files, framed as data. It goes through `llm.complete`, so the repository's privacy mode (`providers.Access`), public-only providers and per-provider token budgets apply exactly as for the assistant. Findings are tier **AI suggestion** only, stored with `raw.analysis = "built-in"` and shown as **built-in** (never as the Code Review or Security engine's own output, never Validated). When the answer for a group of files can't be read twice, each file is asked about once alone. `/healthz/details` reports where scans run (`engine.sandbox`: `available`, `not available` or `not used`), and the interface claims a sandbox only for `available`. `tests/test_direct.py` covers anchoring, masking, the file-by-file retry, Local mode (no cloud host contacted) and the token budget.
- **Repository chat:** `POST /repos/{id}/chat` answers about one file of the scanned copy (masked) or the repository as a whole (file list and open findings), with the same fencing, privacy mode, scrubbing and per-user limit as the finding chat. It never edits anything.
- **Chat assistant (Beta, `app/agent`, under `/agent`):** a bounded tool loop. Each step the model returns one JSON object (an action, a plan or the final answer), validated against a schema; a malformed answer is retried once with the reason, then the turn stops honestly. Ten allow-listed tools, scoped to the session's repository and clone (read-only: list_findings, get_finding, read_file, search_repo, get_report_summary, list_fixes; gated: recheck_finding, propose_fix, open_pull_request, undo_fix), each implemented by the existing function (`findings.repo_findings`, `fixes.suggest_fix`, `fixes.approve`, `revert.undo`, `recheck.recheck`); repository text and tool results are fenced as data. **Approval modes** (Manual by default for every session; Assisted auto; Full auto) are decided in `agent/policy.py`; raising one needs the exact confirmation text (`PATCH /agent/sessions/{id}/approval-mode`) and is audited, and nothing in the conversation can change it. **Hard ceilings:** no merge, shell, network, deletion, settings or outside-the-clone tool exists; GitHub writes go only through the approve flow (codevision/fix-* branches and their pull requests); undo is never automatic; Full auto never opens a pull request by itself: it plans, builds and checks without asking, works through a fix-all plan, and queues each prepared pull request as a one-click "Approve and open pull request" card (the turn carries on; the session ends `waiting`), under the session's pull-request cap, which now counts pull requests *prepared* (queued, approved or opened cards, and ready or opened change sets); it stops and asks after two failures in a row. **Limits:** steps per message (`AGENT_MAX_STEPS`, more in Full auto), a session token budget counted from each answer's usage, a wall clock, request-size caps with older tool results cut short, the pull-request cap (in every mode) and Stop (checked before every step and tool; waiting calls are rejected). **Modes:** a session uses the repository's privacy mode or a stricter one (`providers.mode_floor` tightens every model call of the turn, including the reused flows); public-only providers never see a private repository. Tables `agent_sessions`, `agent_messages`, `agent_actions`, `agent_plans` (migration 0015), masked, exported and deleted with the account. Switches: `AGENT_BETA_ENABLED`, `AGENT_AUTO_APPROVE_ENABLED`, and per user `assistantEnabled` / `assistantAutoModes`.
- **The assistant's one-shot fix** (`app/agent/changeset.py`, tool `fix_findings`, table `change_sets`, migration 0017). One message ("fix everything high and above", "fix this file", "fix the SQL injection in app.py") becomes ONE change set with ONE developer approval. Scope: severity, a file or folder, finding ids, or words the findings must mention, over the open findings of the latest scan. Plan: the analysis engine sees the repository map (the file tree, and for the files with findings their imports and the symbols they define) and only the code around each finding, within a budget, and says which findings it fixes and which it skips and why (needs a broader change, out of scope, too large); an unreadable plan (twice) falls back to fixing everything in scope, labelled so. Edits: one per finding through the existing fix generator (`assist.suggest`: structured `{old, new}` edits, the cosmetic-edit refusal, the scratch-copy rule re-run, one retry), each made against the file as the set's earlier edits left it; the Verifier step then refuses an edit after which any rule of the pack matches more often than before. An edit that fails is dropped with its reason; past 25 files the rest is left for a second run. Each edit carries its verification: "Rule X no longer matches the patched copy", or "Not verified, because no rule speaks for this finding and the repository's tests can't run in CodeVision's sandbox yet" (there is no sandbox test runner). Progress streams (`progress`: reading, planning, editing, checking; `changeset`: the set as it grows). Review: per-hunk, per-file and all-at-once Accept / Reject (`PATCH /agent/change-sets/{id}/decisions`), on a review screen and as an in-editor preview (removed lines tinted in place, added lines in a zone below them, Accept / Reject on each hunk). Approval (`POST /agent/change-sets/{id}/approve`, in EVERY approval mode; Manual additionally asks before the plan): one `codevision/fix-<short-name>` branch from the default branch's head, one commit per finding with an accepted hunk (each file read at the head and the accepted hunks applied by content; a file that moved on stops it with `file_changed` before anything is written), one pull request whose description lists every finding, its edit and its verification, and what was left out. Undo removes the whole pull request (closed, its branch deleted, every fix of the set closed) or, once merged, opens one revert pull request; undoing any one of its fixes from the fixes list does the same. Every edit is also a `fix_suggestions` row (`validation.changeSet`), so Refresh, Re-check and "Merged, not verified yet" work as for any fix. Limits: the session's token budget, the wall clock and Stop are checked before every model call, the pull-request cap counts the set as one, and when every key is resting it ends with "AI unavailable until <time>" (never a retry loop). Planning and edits try the most capable provider the privacy mode allows first (`LLM_<NAME>_CAPABILITY`, higher first); Local never reaches a cloud host and a private repository never reaches a public-only provider (`providers.Chain.eligible`). The plan, diffs, pull request text and logs are masked and scrubbed. The UI never names a model or provider.
- **Security stage:** the Security engine, described below.
- **Housekeeping:** starting the worker removes ghost worker registrations, stale engine scratch folders and leftover sandbox containers. Deleting a repository needs the Remove dialog's confirmation header and is written to an audit log (user, repo, time, request id, origin).
- Served file content is secret-masked (Rule 7). The workspace shows "Not scanned yet" for a repository that has had no review, and never a clean-scan state for code that wasn't reviewed (Rule 4).

**Built: the Code Review engine.** The `reviewing` stage runs Open Code Review (`ocr`, Apache-2.0, `engines/open-code-review/`) in Docker, details and env vars in [backend/README.md](../backend/README.md#code-review-engine).
- **Isolation:** the engine reads a **masked copy** of the clone (every file, secrets masked with the same length so lines and columns match; deleted when the stage ends), mounted read-only, read-only root FS, no capabilities, CPU/memory/PID limits, 10-minute kill, on a per-batch internal network whose only exit is a one-port gate (`engines/job-gate`) to that batch's model gateway (`app/gateway.py`, pinned to the provider chosen for the batch). It never holds a provider key: it is told the gateway's address and a token only that gateway accepts, which dies with the batch, as environment variables only.
- **Findings:** parsed into the unified Finding model with exact lines and an anchor (source text, unique in the file). Engine = `review`; evidence tier = `ai_suggestion` (never `validated`). `GET /repos/{id}/findings` serves the latest reviewed scan; `POST /findings/{id}/dismiss` stores `fixed` / `ignore` / `false_positive`, and the `fingerprint` (file + normalised code + category) keeps it dismissed on later scans.
- **Honest outcomes** (`scan_jobs.stages.review`): `done` (with files reviewed; files the engine errored on are retried once, then named, never counted), `skipped` (no key, or nothing reviewable), `failed` (rejected key, unreachable endpoint, rate limit that never clears). Only `done` produces counts; the UI never shows a clean scan otherwise.
- **Live mode has no sample data:** History, Settings, notifications and the dashboard come from real scans and the real account.

**Built: the Security engine.** The `security` stage runs Strix (`strix-agent` 1.6.2, Apache-2.0, `engines/strix/`) as a locked-down, non-interactive process on a **masked copy** of the clone (secrets masked, same lines and columns; no tests, lock files or generated code; limited to `SECURITY_MAX_FILES` / `SECURITY_MAX_BYTES`), in its own labelled, resource-limited Docker sandbox. Details, limits and env vars: [backend/README.md](../backend/README.md#security-engine) and [engines/strix/README.md](../engines/strix/README.md).
- **Sandbox and egress model.** Both engines run source-only, never against a live site. The Code Review engine's container is on a per-batch internal Docker network whose only exit is a one-port gate to its batch's gateway, which holds the key. Strix's process reaches a model only through a local **gateway** (`app/gateway.py`) that holds the real keys; its sandbox container keeps Docker's default outbound network (Docker Desktop needs it to reach the sandbox) but holds only the masked copy and no secrets, and is removed afterwards (an internal network can be set with `SECURITY_SANDBOX_NETWORK` on Linux).
- **Provider chain.** `LLM_PROVIDERS` lists OpenAI-compatible endpoints in order of preference, each with an optional request cap and roles (`review`, `security`). On a 429, quota exhaustion, a rejected key, an outage or a request too large for one, that provider cools down and the same step runs on the next eligible one; the model name is swapped per provider and nothing about providers reaches the UI. Review batches fail over the same way. `python -m app.setup_keys` writes keys with hidden input, `python -m app.check_providers` reports OK / rate-limited / invalid-key / unreachable, whether tool calls work, and each budgeted provider's token use. A provider can be public-repositories-only, can have a hard token budget (counted from response usage; once spent the chain moves on) and a per-role thinking switch; its reasoning output is never kept.
- **Token size.** The engine's first request is about 54,000 tokens. A provider allowing fewer tokens per request or minute (a free Groq key: 8,000/min) can only serve `review`; if no eligible provider can fit it, the stage fails with that explanation instead of producing anything.
- **Findings.** `vulnerabilities.json` is parsed into the unified Finding model: engine `security`, file, exact lines (anchor = the exact source text in the clone, unique in the file), severity, category (from the CWE, else the wording), CWE, title, Problem / Why / How to fix, and the masked proof of concept. Duplicates collapse; a Code Review finding in the security category on the same lines is merged into the security finding (kept as a second view), other review findings stay. Dismissals persist by fingerprint across re-scans.
- **Evidence tiers.** `validated` **only** when the engine's recorded history shows the finding's PoC being run in its sandbox before the report was filed, exiting with code 0 and no error text, with high reported confidence. Everything else is `ai_suggestion`. Code Review findings are never validated.
- **Honest outcomes** (`scan_jobs.stages.security`, with seconds): `done`, `partial` (stopped early; findings already reported are kept), `failed`, `skipped`, each with a plain message (no provider, Docker not running, engine not installed, rejected key, request too large, rate limit after backoff and failover, all providers unavailable, timeout, engine crash). Counts exist whenever an engine ran; a scan in which none did has none and is never shown as clean; an engine that stopped early or failed is named wherever "no findings" could be misread.
- **Cancel** kills the process tree and removes the sandbox container by its run label within seconds, and deletes the scratch folder.
- **Scripted test model.** `tests/fake_llm.py` lets tests and fixture recording run the real engine without a real model; its answers carry a marker header and the security stage discards anything concluded through it, so it can never appear as a finding or in a snapshot.
- **Settings** are stored per user (`GET/PUT /settings`) and follow the account across devices; the theme included.

**Built: explanations, suggested fixes and the Approve flow.** Per finding, on request, through the same provider chain (role `review`; requests are a window around the finding, not the file):
- **Explanation** (`POST /findings/{id}/explain`): Problem, Why it matters, How to fix, and for security findings an attacker view; stored in `ai_explanations` (`source = assistant`) and cached by the finding's fingerprint plus the file's content hash, so the same code is never asked twice (a later scan of unchanged code reuses it; `regenerate` forces a new one). When no model endpoint can answer the response is `unavailable` and nothing is written.
- **Fix** (`POST /findings/{id}/fix`, `POST /fixes/{id}/regenerate`): the model does not write a diff: it returns structured edits, a list of `{old, new}` pairs for the one named file, where `old` is an exact snippet copied from the file excerpt it was shown (with line numbers, which it must not copy; a small worked example is in the prompt). The app requires each `old` to occur in the real file exactly once (a masked secret in it matches any text of that length; no fuzzy matching; edits may not overlap, at most 6), replaces it with `new`, and builds the unified diff itself with difflib; that diff is what is stored and shown. A mention of any other file is refused. Then it must pass: no secret or provider key in what it adds, at most 60 changed lines in 6 places, balanced brackets, changes only near the finding (or imports), and `git apply --check` on a scratch copy (never the clone). Every refused attempt keeps its reason and a masked copy of the model's answer (keys, tokens and configured names scrubbed) in `fix_suggestions.validation.rejections`, for debugging only: the API never returns it. A new network call, a new dependency or import, or a removed security check is flagged (shown with the fix and in the pull request), not hidden. One retry with the reason fed back, then `no_fix` ("no automatic fix"). Stored in `fix_suggestions` with confidence (capped by the checks) and the validation result. Statuses: `suggested`, `approved`, `pr_opened`, `rejected`, `failed`, `superseded`, `no_fix`.
- **Approve** (`POST /fixes/{id}/approve`, confirmed in the app): re-checks the diff against the default branch's latest commit, creates `codevision/fix-<id>` from it, commits the one file to that branch as the signed-in user (the contents API, not `git push`) and opens a pull request into the default branch. The description's "How it is fixed" is built from the validated change itself (its summary, the rationale and the stored diff), never from the earlier explanation, so it always matches what the pull request changes; the whole description is scrubbed like every other model-derived text. Nothing here can write to the default branch (`github_write._branch`). The fix row is locked while GitHub is called and an opened pull request is returned again, so approving twice opens one. Outcomes: `pr_opened`; `patch` (no write access: `GET /fixes/{id}/patch` downloads the diff); `reauthorize` (GitHub not connected, or without `repo`/`public_repo`); `file_changed` (the file moved on: regenerate); friendly errors for rate limits, conflicts, an existing branch name (the next free suffix is used), archived repositories and network failures (a branch left without a pull request is removed). Approve, reject, regenerate, patch download, pull request creation and failures are written to `audit_log` with user, repository, finding, request id and time.
- **Chat** (`POST /findings/{id}/chat`): answers only from that finding, its explanation and the code around it; 10 requests a minute per user.
- **Repeated sentences.** Engine and model text is stored without a sentence it already said (`assist.dedupe_sentences`, in `pipeline.store_findings` and every parsed explanation); rows stored before that are cleaned when the panel renders them (`dedupeSentences` in the frontend), including the engine's message and explanation shown together as the Problem.
- **Untrusted input.** Every prompt states that repository text is data, not instructions, and wraps it in markers carrying a random per-request token; secrets are masked before anything is sent; output is parsed into fixed fields, length-limited and scrubbed of keys, tokens and the engine's configured names. A secret, another file, an unrelated change or a malformed answer is rejected, never repaired into something that looks fine.
- **UI.** The AI panel offers Explain and Suggest fix; findings show a status chip (Suggested, Approved, PR opened, Rejected, No automatic fix). The fix review shows the diff, the explanation, the confidence and the flags, with Approve (a confirmation naming the branch and saying the default branch is not touched), Reject and Review again, then the pull request link, or the patch download and why. Mock mode shows the same flow with sample data marked as sample and creates nothing.

**Built: fixes that can't hide a problem, and "needs a broader change".** A suggested change must do more than move the flagged code around (`app/patching.py`, `app/assist.py`, `app/rules.py`):
- **The flagged expression must change.** The expressions on the finding's lines that its title or message names (a member chain such as `process.env.API_KEY`, or an `UPPER_SNAKE` name; strings and comments ignored) are the code the finding is about. A change that rewrites a flagged line but keeps such an expression on the rewritten lines is refused ("It rewrites the flagged line but keeps `process.env.API_KEY` ..."), retried once with that reason, and never offered. A change that adds code without touching the flagged lines (a guard above them) is not judged by this check. Passing it is listed with the fix ("Changes the flagged code itself, not just the line around it").
- **The rule is re-run on a scratch copy.** When a deterministic rule matched the flagged lines (the finding's own rule, the rules that corroborated it, or any rule that matches those lines), every rule of the pack is run on the patched text together with the repository's build configs (`rules.scan_texts`; nothing is written to disk). A change after which a witness rule matches as often as before is refused with "The rule still matches the patched copy: <rule> (line N)"; one that clears it carries `validation.ruleCheck = {rules, result: "no longer matches"}` and the check "Re-ran rule <id> on the patched copy: the rule no longer matches".
- **Needs a broader change.** Browser source (a JS/TS file outside server folders, in a repository whose clone has a client bundler config) that reads a secret-named environment variable on its flagged lines is decided by the rules, without a model call: the key has to leave the client. The plan names the build configs that put the name into the bundle (a `define` entry), or says none does now and the code cannot work client-side either; it adds a server-side endpoint, changes the file to call it, keeps the name out of every build config and rotates the key. For other findings the engine may answer `{"broader": true, "reason", "plan", "files"}` instead of edits; it is told the build configs, env examples and neighbouring files by name, and any file it names that isn't in the clone is dropped. Either way the suggestion is stored as `no_fix` with summary "Needs a broader change" and `validation.broader = {reason, plan, files, source: "rules" | "engine"}`: no diff, nothing to approve (Approve answers 409). The UI shows the reason, the numbered plan, the files involved and **Copy plan**; a rules-decided plan has no Try again.

**Built: every pull request needs the developer's approval** (`app/approvals.py`, table `pr_approvals`, migration 0019). No mode and no screen opens a pull request without an approval record for that one pull request. `POST /approvals {kind: fix | change_set | working_copy, targetId}` is called by the developer's click (same-origin, session cookie, 20 a minute) and records the user, the target and a digest computed on the server of exactly what would be opened (a fix's file and diff; a change set's accepted hunks; a working copy's staged changes); the assistant has no tool that reaches it. Its pull-request cards are approved by the developer's click on `POST /agent/actions/{id}/approve`, which records the approval for that fix. Every path that opens a pull request (`fixes.approve`, `agent.changeset.approve`, the source control commit) calls `approvals.consume` inside its lock on the target and before the first GitHub write: one UPDATE marks an unused, unexpired (15 minutes) record of this user, kind, target and current digest as used. Anything else is refused with 403 and audited as `pr.approval.refused` with the reason (`missing`, `unknown` (forged or someone else's), `other target`, `already used` (replayed), `expired`, `content changed`); a use is audited as `pr.approval.used`.

**Built: the source control view** (`app/workingcopy.py`, table `working_copies`, migration 0020; `SourceControl.tsx`, Ctrl+Shift+G or the rail's Source Control item, whose badge counts the changed files). Each user has one working copy per repository, on the server: an editor save (`PUT /repos/{id}/working-copy/files`) stores the masked edited text of that file, and `GET /repos/{id}/file` shows the edit (`edited: true`, `scanned` keeps the scanned text). Hunks are computed against the scanned text (three lines of context; a hunk's id is a hash of its path and lines) and staged or unstaged per file or per hunk (`POST .../stage`); discard (`POST .../discard`, per file or hunk) asks first in the UI and cannot be undone. `POST .../import` takes the assistant's ready change set (its accepted hunks) in, staged, and the message is prefilled from the findings fixed (editable, `PUT .../message`). "Commit to a fix branch and open a pull request" asks for the developer's approval of exactly the staged changes (kind `working_copy`; staging anything afterwards changes the digest and the approval is refused) and then `POST .../commit` reads each file at the default branch's head, applies the staged hunks by content (masked characters match the real ones; an added line that would carry a masked placeholder is refused with 422), and writes ONE commit through the git data API on a new `codevision/fix-<slug>-<hex>` branch, then one pull request into the default branch. The default branch is never written. A file that moved on stops it with `file_changed`; a missing scope or revoked token gives `reauthorize`, no write access `no_write`, a rate limit 429; in each case nothing is created and the changes are kept. At most 50 files; the pull request's description shortens a large diff. Unstaged changes stay after a commit. In mock mode the same flow runs on the sample files, labelled as a sample, and writes nothing.

**Built: the pull requests panel** (`app/pulls.py`; `PullRequests.tsx`, the rail's Pull Requests item). `GET /repos/{id}/pulls` reads the 30 most recently updated open pull requests and the 10 most recently closed or merged ones in one GraphQL query each: title (masked), number, author, head and base branches, each status check by name (check runs and commit statuses, as passed / failed / running), the review decision, whether it can merge, and when it was updated (shown in the viewer's local time). `GET /repos/{id}/pulls/{n}/files` lists its changed files with masked diffs (up to 300 files; a diff over 20,000 characters is cut and says so; a file GitHub sends no diff for says that). CodeVision's own pull requests (a fix's, a change set's, a source control commit's, or any on a `codevision/fix-*` branch) are marked; their Undo (`POST /repos/{id}/pulls/{n}/undo`, asks first) goes through the fix undo for a fix or change set, and otherwise closes the pull request and deletes its fix branch; anyone else's pull request is refused. Refresh from GitHub re-reads the list and syncs CodeVision's fix records. Nothing in the panel merges, approves, requests changes or closes anyone's pull request.

**Built: findings as pull request review comments** (`POST /repos/{id}/pulls/{n}/review/preview` and `.../review`). The developer picks a pull request and findings; the preview shows every comment exactly as it would be posted (title, severity, evidence tier as stored, the masked explanation and how to fix it) on the finding's line, RIGHT side, and lists the findings that are skipped because their line isn't a line the pull request adds or changes (from the diff's hunks). Posting needs the preview's digest (the comments and the pull request's head commit): if either changed since, it is refused and the developer previews again. It is ONE review with event `COMMENT` only.

**Built: blame and line history** (`app/blame.py`; the bar above the editor and the gutter). `GET /repos/{id}/blame?path=` asks GitHub's GraphQL blame at the scanned commit (so it matches the code on screen) and is cached per commit; the gutter shows the commit and author on the first line of each range, a card on a line number shows who, when (local time), the masked message and a link, and the bar says the same for the cursor line, for the keyboard. "Line history" (`GET /repos/{id}/line-history?path=&start=&end=`) lists the commits that changed the selected lines, newest first: the file's commits from the scanned commit back, each read once (cached per commit) and kept when its diff touches the range, which is renumbered through every diff on the way back (lines added or removed above it). It stops where the file was created or renamed or GitHub sent no diff, and after 15 commits, and says which. Each commit opens its masked diff (`GET /repos/{id}/commits/{sha}`). A rate limit, a revoked token or a file GitHub has no blame for is said as such.

**Built: the branch switcher** (`app/branches.py`, `repositories.viewed_branch`, migration 0021; `BranchSwitcher.tsx` in the freshness bar). `GET /repos/{id}/branches` lists the branches GitHub has (up to 300; the default branch first, CodeVision's `codevision/fix-*` branches grouped), and for each whether it has a finished scan here. Each branch's scan keeps its own clone (the default branch in the repository's folder, every other branch in `<repo id>@<hash of the name>`), so `POST /repos/{id}/view-branch` shows a scanned branch at once: the repository's `viewed_branch` and clone change, and every place that picks the scan the workspace shows (`repos.done_scans`: findings, freshness, fixes, re-checks, the baseline, the source control view, the assistant's change sets) reads that branch's latest scan. A branch without a scan, or whose files are no longer kept, is answered with `not_scanned` and the switcher offers "Scan this branch" (a normal scan of that branch). Switching is refused while the source control view holds changes (they belong to the branch on screen). A finished scan makes its branch the one shown. The header and the freshness bar always name the branch and commit on screen (the header's are the repository's `viewedBranch` and its scanned `commit`, never a scan still running).

**Built: issues from findings** (`app/issues.py`, table `finding_issues`, migration 0022; "Open an issue" on a finding). `POST /findings/{id}/issue/preview` returns the issue exactly as it would be opened: the title `[CodeVision] <Severity>: <title>`, the masked explanation and how to fix it, the severity, the evidence tier as stored, the rule and CWE, and a permalink to the file and lines at the scanned commit (`/blob/<commit>/<path>#Lx-Ly`). `POST /findings/{id}/issue` with the preview's digest opens it (`POST /repos/{owner}/{name}/issues`) and records it per repository and finding fingerprint; the finding then carries `issue: {number, url}`, and the same fingerprint in a later scan links that issue instead of opening another. Issues turned off on GitHub (`has_issues: false`, or GitHub's 410) give "Issues are turned off"; a connection without write permission gives the Reconnect GitHub explanation; a rate limit, a revoked token and a missing repository are said as such, and nothing is recorded.

**Built: SARIF upload to GitHub code scanning** (`app/codescanning.py`, table `sarif_uploads`, migration 0023; "Upload to GitHub code scanning…" in the report's Export menu). `GET /repos/{id}/code-scanning` says, before anything is sent, what becomes visible and where: the open findings of the scan the views show become code scanning alerts in the repository (Security, then Code scanning: titles, severities, rule names, files, lines and masked explanations), visible to everyone GitHub lets see that repository's security alerts; it also says whether the connection allows the upload. `POST /repos/{id}/code-scanning/uploads {confirm: true}` sends that scan's SARIF (`app.exports.sarif`, open findings, every text scrubbed), gzipped and base64-encoded, with the scan's commit and `refs/heads/<branch>`, and records GitHub's upload id; `GET .../uploads/{id}` reads GitHub's processing status again while it is pending (the dialog every 5 seconds): pending, complete, or failed with GitHub's errors. A private repository needs `security_events` (asked for then, with the reason); a repository without code scanning (a private one without GitHub Advanced Security), a rate limit, a revoked token or a missing repository is said as such and nothing is recorded; a SARIF over GitHub's 10 MB (compressed) is refused before sending.

**Built: undoing a fix, re-checking it, and what "Resolved" means.** A fix lives on GitHub as a branch and a pull request, so its status is only ever what GitHub confirmed (`app/revert.py`, `app/recheck.py`).
- **Sync** (`POST /repos/{id}/fixes/refresh`, and `GET /repos/{id}/fixes` for the stored state). The pull request is read from the GitHub API: open, closed, merged (with the merge commit), and whether its `codevision/fix-…` branch still exists. A fix whose pull request is open becomes `merged` or `closed`; a merged fix with a revert pull request is read too, and becomes `reverted` **only when GitHub says the revert pull request was merged** (a closed, unmerged revert leaves the fix `merged`). It is called on demand (Refresh from GitHub, which forces it) and when the repository overview opens; fixes that are final (`closed`, `discarded`, `reverted`, or merged with no revert in flight) are skipped, a fix read in the last minute is not read again unless forced, and at most 25 are read per call. A GitHub failure (rejected token, rate limit, network) is returned as a notice and leaves every stored record as it was. No webhooks.
- **Undo** (`POST /fixes/{id}/undo` with `{confirm: true}`, per fix; `POST /repos/{id}/fixes/undo-open` for all). The confirmation dialog shows the server's plan text verbatim. The record is locked while GitHub is called, so a second Undo waits and sees the outcome (idempotent). The rules:

  | The fix is | Undo does | Never |
  |---|---|---|
  | `suggested` / `approved` with no pull request | marks the suggestion `discarded` | calls GitHub |
  | pull request open | closes it (PATCH, state `closed`, confirmed by GitHub's answer) and deletes the branch; a branch that does not start with `codevision/fix-` (or is the default branch) is **refused**, before anything is closed | touches the default branch |
  | pull request merged | opens a revert pull request against the branch it was merged into: GitHub's GraphQL `revertPullRequest` first; if that is unavailable (or reports a conflict), the reverse change is built through the git data API (blob, tree, commit, ref) on `codevision/revert-<short-id>` **only if** the file at that branch's head still equals the fixed text (the stored diff applied to the file as it was at `base_sha`); otherwise `cannot_revert` with the reverse diff for manual use | guess, force-push, or push to the default branch; the revert takes effect only when a person merges it |
  | patch-only (no write access) | says there is nothing to undo | |
  | already closed / discarded / reverted / has an open revert | says so (`already_*`, `revert_open`) | acts twice |

  Friendly results rather than errors, with the record kept: `reauthorize` (no connection, a missing `repo` scope, or GitHub answering 401: the Reconnect prompt), `no_write` (GitHub says the account can't write; the message links the pull request to close by hand), `state_changed` (the pull request was merged while the dialog was open: it is not closed or reverted unasked). Rate limits, archived repositories and network failures come back as the usual GitHub error messages; a branch already deleted is not an error; a pull request closed but whose branch could not be deleted is recorded closed and says so. **Undo all open fixes** runs the same rules for every fix whose pull request is open or whose suggestion is pending, skips merged fixes with the reason ("merged: undo it on its own, that opens a revert pull request you review"), and stops at the first failure that would repeat for every fix, naming what it did not reach. Every Undo writes `fix.undo` (the plan) and `fix.undo.<outcome>` to `audit_log` with user, repository, finding, fix, request id and time.
- **Statuses** of `fix_suggestions`: `suggested`, `approved`, `pr_opened`, `merged`, `closed`, `reverted`, `discarded`, `rejected`, `failed`, `superseded`, `no_fix`. Columns added for this: `base_sha` (the default-branch head the fix branch was cut from), `merged`, `merge_sha`, `closed_at`, `reverted_at`, `revert_pr_url`, `revert_pr_number`, `revert_state`, `branch_exists`, `synced_at`; `pr_number` was backfilled from `pr_url`.
- **Re-check** (`POST /findings/{id}/recheck`, rate-limited). The file is read from GitHub at the default branch's head (read-only) into a scratch workspace, never the clone (so the editor and the other findings keep the text they were scanned on), with secrets masked. The Code Review engine runs on that one file and the fingerprints are compared; a deterministic check also looks for the flagged code itself in the new text. **Resolved** needs both: the fingerprint is not reported again *and* the flagged code is gone (or the file no longer exists). The same fingerprint reported again, or the flagged code unchanged, is **Still present** with its new line. If the engine cannot answer (not configured, Docker down, a rate limit, a file the engine skipped) the answer is `unavailable` and nothing is stored. The security engine analyses whole repositories and is not re-run: a security finding is re-checked by the code review of its file and by the flagged code, and its `recheck.note` says so. Every re-check is audited (`finding.recheck`).
- **Rules first, and after a merge.** A finding a rule speaks for (`app/verify.py`: its own rule or a corroborating one) is re-checked by the rules alone when they can decide: the file and the build configs are read at the default branch's head and the rules run on them. A witness rule still matching is **Still present** (its line); for a Deterministic finding whose rule no longer matches and whose flagged code is gone, **Resolved**; anything else (a model finding no rule matches any more) goes on to the full re-check above. The Re-check button tries this first. **Refresh from GitHub** runs it at once for a fix it has just seen merged. **A re-scan** checks the open findings of earlier scans whose fix was merged: the same fingerprint reported again is Still present (`recheck.by = "rescan"`); otherwise the rules decide on the new clone, or nothing changes. Every finding with a merged fix carries `afterMerge`: `present` (a re-check after the merge or a later scan still finds it; `by` says which) or `unverified` (nothing has checked it since). The UI shows **Fix merged, finding still present** (the finding stays Open) or **Merged, not verified yet** with Re-check, and a later scan's copy of the finding shows the earlier merged fix the same way (`findings.merged_before`, by fingerprint). A merge never resolves anything.
- **Resolved** is a finding status (`findings.status = 'resolved'`, `resolved_at`, `recheck` JSON) set only by a re-check. It never counts in the active totals (counts are `open` findings only) and is counted on its own (`GET /repos/{id}/findings` → `resolved`: one per fingerprint, newest first). A later scan that reports the same fingerprint again stores it open with `reopened_at` and says so in the scan log and the overview; a scan that does not leaves it Resolved. **A confirmed revert reopens it too:** when a fix's revert pull request is confirmed merged (by Refresh, or by Undo finding it merged), the vulnerable code is back, so a finding that was Resolved becomes Open again with `reopened_at` and `recheck = {result: "reopened", reason: "the fix was reverted"}`, is counted in the totals again, is carried into the repository's latest scan when it belongs to an older one, and is audited (`finding.reopened`). Refresh also reopens a finding whose fix was already recorded as reverted while the finding stayed Resolved from before that revert; one resolved again after the revert stays Resolved. An open or closed-unmerged revert pull request changes nothing.

**Built: reports, history and compare, from the database.**
- **Report** (`app/report.py`, `app/scandata.py`). A pure function of stored rows: no model, no GitHub, no clone. Contents: header (repository, branch, commit, scan time, trigger, scan mode, the engines that **actually ran** and each engine's outcome), health score, counts of **open** findings by severity, by engine and by evidence tier, top files, the resolved count and list, other statuses (dismissed, marked fixed, reopened), fix activity (suggested / PR opened / merged / reverted / closed / discarded, and merged fixes with an open revert), stage timings, up to 100 findings, and **Not reviewed**: files skipped as too large, failed files and files the engine left out (named when the scan recorded their names), files not reached because the scan stopped early or not picked because of the per-scan limit, and every stage that failed, stopped early or did not run. A report of a scan in which no engine ran has no counts and no score and is never presented as clean. `POST /repos/{id}/reports` builds (or replaces) the report of a scan; `GET /repos/{id}/reports` lists them; `GET /reports/{id}` returns one; `GET /reports/{id}/pdf` renders it.
- **Health score.** Weight of the open findings: critical 25, high 6, medium 2, low 0.5, info 0. `score = round(100 × exp(−weight / 264))` (rounding half up, as the UI does), and **a scan with any critical finding is capped at 59**. Bands: 80–100 Healthy, 60–79 Fair, 40–59 Needs work, below 40 At risk. Per file, risk is `round(100 × (1 − exp(−weight / 25)))`. The score is computed **only** for a scan whose status is `done` and in which at least one engine ran; a cancelled or failed scan, or one where nothing ran, has `health: null` and says why. When an engine did not run or stopped early the score carries a `basis` sentence saying what it is based on.
- **PDF** (`app/pdf.py`): pure Python (reportlab), no browser. Text goes through `clean`: secrets are masked again, control characters dropped and any character the font cannot draw becomes `?`, so no source-code character can break the document. Body font Bitstream Vera (shipped inside reportlab); code and paths Courier. Proof-of-concept text is never included.
- **History** (`GET /history`, filters `repoId`, `status`, `engine`, `trigger`): the user's finished scans with status, engines and outcomes, counts, duration, commit, what started the scan (`add`, `manual`, `rescan`) and how its review ran. Counts are what the scan reported when it finished (`scan_jobs.summary`), so a later dismissal or re-check does not rewrite history; `openNow` carries today's. The severity trend and the compare picker read these rows.
- **Compare** (`GET /repos/{id}/compare?base=&head=`): two scans by fingerprint, only on the engines that produced results in both (and the answer says which). **New**: open in the newer scan, never seen in the older. **Fixed**: open in the older, gone from the newer (a finding the newer scan carries as dismissed is a decision, not a fix). **Unchanged**: open in both. **Reopened**: open after being Resolved by a re-check.

**Built: the workbench follows GitHub** (`app/headwatch.py`, `app/headsync.py`, `store/sync.ts`, `lib/sync.ts`, migration 0032 `repositories.clone_commits`). The workbench shows a server-side clone, and what moved it used to be only a finished scan: the freshness bar compared the latest scan's commit with GitHub while the chip, status bar and open files read a client copy that only a page load refreshed, so the bar could say "up to date" over an older screen. Now there is one sync path, `syncToHead(repoId, why)`: a finished scan, a `head` event, both Refresh buttons, the window coming back and a mismatch the bar notices all call it. When following, it first asks the server to move its clone to the branch head with no scan and no model (`POST /repos/{id}/sync`: a shallow clone, the commit recorded per branch; refused while a scan runs, one at a time per repository); then it reads the repository list, tree, findings and only the open files GitHub's compare says changed, in one round trip, and applies all of it in one synchronous block (chip, status bar, tree, open files, findings, blame caches, Source Control), so the screen is never a mix. A response for an older generation is dropped and a second call for the same commit changes nothing. A clean open file takes the new text as a minimal edit (cursor, scroll and undo stay); one with unsaved edits is never overwritten (a banner offers Reload, Keep mine, Compare); a removed file closes when clean and stays with a banner when not; a renamed clean file follows its new name. Findings stay the latest scan's, are re-anchored by their text where they are shown, and are marked "From an earlier commit" where their file changed since the scan (or GitHub could not say: never assumed unchanged); no scan starts and no tier changes. Blame and line history read the commit on screen. Source Control keeps every edit and says "Base changed on GitHub". "Pinned" never moves by itself and shows "Newer commit available · Go to latest". The bar's words come from the commit on screen against GitHub's head: "Following · up to date" only when they are the same commit, else Updating…, Behind GitHub, Offline, Rate limited, retrying at HH:MM, or GitHub needs reconnecting. The server side is `headwatch`: one conditional (ETag) poll per user, repository and branch for all visible tabs over the existing `/ws/queue` socket, a `head` event on a real change or a state change, rate-limit and `Retry-After` aware (see backend/README.md). The mock has `window.__cvMock` (mock builds only; `scripts/live-bundle.mts` proves a live build has none of it) to move GitHub's head and the network.

**Built: live GitHub freshness and "Update to latest"** (`app/freshness.py`). The workspace header says which commit it shows ("Scanned d18f3aa · main at e4b71c9") from `GET /repos/{id}/freshness`, asked on open, on window focus and every 3 minutes. The branch head is read with `If-None-Match` (an unchanged branch costs a 304), a comparison of two commits is cached for good, a rate limit is waited out until GitHub's reset (`rate_limited`, `retryAt`), and the user's token is used server-side only: a private repository without a working token says `reconnect` honestly; a public one is read without a rejected token and says the connection needs reconnecting. When the head is ahead, the bar says "You are viewing the scan of <sha>. main is now N commits ahead (includes fix PR #n)" (a pull request counts when a commit message names one of CodeVision's fix pull requests or its merge commit is among the new commits) and offers **Update to latest** (`POST /repos/{id}/update`: an incremental scan with trigger `update`) and **View latest file** (`GET /repos/{id}/latest-file`: the file at the head next to the scanned one, read-only, masked; the snapshot and the head are never mixed in one editor). An update reviews only the changed files, carries the review findings of unchanged files over by fingerprint, re-runs the rules over every file, and carries the security findings of the scan it builds on over (stage `security.status = "carried"`, never counted as the security engine having run: unchanged files as they were; in a changed file a finding a rule corroborated is re-checked by the rules, any other is carried with `raw.carried.note`, shown with the finding). Refresh from GitHub starts the update by itself when it sees a CodeVision fix merged (`autoUpdateAfterMerge`, on by default, Settings → Analysis) and its progress streams in the header and the queue. Nothing is marked Resolved by any of this: only a re-check.

**Built: incremental Code Review** (`app/incremental.py`, `app/clone.py`). A scan of a repository with an earlier completed scan reviews only the files that changed and carries the earlier findings of the unchanged ones over, unchanged (same lines, text, fingerprint and explanation; dismissals still follow the fingerprint). The changed files are `git diff --name-only --no-renames` between the earlier scan's commit and the new one, run inside the fresh shallow clone (the earlier commit is fetched alone, `--depth=1`) before `.git` is removed. A file is reviewed again if it changed **or** the earlier scan did not review it. The earlier results are found through `scan_cache`, keyed by repository URL, commit and a hash of the engine version and everything that decides what is reviewed (file limit, size limit, languages); a scan whose review finished writes its entry. It falls back to a **full** review, and records why in `scan_jobs.scan_mode.reason`, when: the earlier scan's code review did not finish or kept no per-file record (`stages.review.reviewedFiles`), the engine or its settings changed (no cache entry for the current hash), or the earlier commit cannot be fetched or compared. `scan_mode` is `{mode, label, changed, reused, base, securityFull, reason}` with the label **"Incremental: N changed files, M reused"** (or "Full scan"). The security engine is a whole-repository analysis and **always runs in full**; the overview says so. A full scan stays one click away (`POST /repos/{id}/rescan` or `POST /scans` with `full: true`, the Full scan button). When nothing needs reviewing the engine does not start at all.

**Built: consent, legal pages, export and deletion** (`app/account.py`, migration 0011 `consents`).
- **Consent to scan.** Adding a repository needs the checked box "I own this code or have permission to scan it"; the API refuses without it (422) and stores a `consents` row (`scan_permission`, owner/name, time) plus `repo.consent` in the audit log.
- **Terms acceptance.** `TERMS_VERSION` (backend `app/account.py`, frontend `src/lib/legal.ts`, with `LAST_UPDATED`; bump both together, currently `1.1`). `/auth/me` returns `terms: {current, accepted}`; the app shows an acceptance screen at first sign-in and whenever the version changes, and `POST /auth/me/terms` stores a `consents` row (`terms`, version) once per version.
- **Legal pages** (`/legal/terms`, `/legal/privacy`, `/legal/acceptable-use`, `/legal/security`): static server-rendered pages in the app's style, each with "Last updated" and the Terms version, the contact (the project's GitHub issues page) and a short note about the project's stage. Linked from the sign-in screen, the app's status bar, the Help menu and each other. The Privacy page lists what is stored, what goes where in each privacy mode, retention, export and deletion, each checked against the code. There is no Licenses page (credits stay in `CREDITS.md` and the engines' LICENSE files); `/legal/licenses` is the normal 404.
- **Export my data** (`GET /account/export`): the user's own rows as JSON, no token, text scrubbed. **Delete my account and data** (`DELETE /account` with the dialog's confirmation header): rows by cascade, clones, engine scratch folders, cached checks and the token go; one minimal `account.delete` audit row stays; GitHub branches and pull requests are not touched and the dialog says so.

**Built: the guided tour** (`frontend/src/components/tour/Tour.tsx`). Eight steps on the real screens: Add repository → privacy mode (in the Add repository dialog) → Add to queue → findings in the workspace → Explain → Suggest fix → Approve (the fix review) → Revert AI changes (the overview). Each step outlines the real element (`data-tour` hooks); when it isn't on screen (no repository yet, or no scan with findings) the step says so instead, for example "This screen is empty until you scan a repository." It starts once per account on the dashboard after the account's settings load (`tourDone` in `/settings`), can be skipped (Esc or Skip tour) and is replayed from Help → Take the tour. It uses the user's own repositories: the active one, or the first with findings (one with a suggested fix for the fix steps); in live mode never sample data. It is a native modal dialog (focus stays in it; Back / Next / Skip by keyboard with the visible focus ring).

**Built: exports** (`app/exports.py`; `GET /scans/{id}/export?format=sarif|csv|json&status=all|open`, and `GET /repos/{id}/export` for what the repository's views show). Every status is exported by default; each row carries engine, evidence tier, severity, file, lines and its status (open, dismissed with the reason, marked fixed, resolved with the time). Every text is scrubbed (keys, tokens, configured names, secrets); a Validated finding carries its proof of concept, masked and cut to 4,000 characters; other tiers never do.
- **SARIF 2.1.0** fields: `$schema`, `version`, `runs[]` (one per engine that produced results: "CodeVision.ai Code Review", "CodeVision.ai Security"; an engine that did not run has no run, so absence is never read as clean), `tool.driver.name` and `rules[]` (`id`, `name`, `shortDescription`, `defaultConfiguration.level`, `properties.tags` and `security-severity`), `invocations[].executionSuccessful` (false with a notification for a partial run), `versionControlProvenance[]` (`repositoryUri`, `revisionId`, `branch`), and `results[]`: `ruleId`, `ruleIndex`, `level` (critical and high → `error`, medium → `warning`, low and info → `note`), `message.text`, `locations[0].physicalLocation` (`artifactLocation.uri` with `uriBaseId` `%SRCROOT%`, `region` with `startLine`, `endLine` and, when known, `startColumn` and `endColumn`), `partialFingerprints["codevision/v1"]`, `suppressions` (kind `external`, status `accepted`, with the justification) for findings that are not open, `baselineState` when a baseline is set, and `properties` (`engine`, `evidenceTier`, `severity`, `status`, `category`, `cwe`, `dismissedReason`, `resolvedAt`, `fixStatus`, `proofOfConcept`, `corroboratedBy`). A scan in which nothing ran exports `runs: []` with a note.
- **CSV** columns: `id, engine, evidence_tier, severity, category, rule_id, cwe, title, message, file, start_line, end_line, status, dismissed_reason, resolved_at, reopened, fix_status, fingerprint, proof_of_concept, corroborated_by` (the rule ids that confirmed the finding, `; `-separated). A cell that starts with `=`, `+`, `-`, `@`, tab or carriage return is prefixed with an apostrophe.
- **JSON**: the scan (repository, branch, commit, status, trigger, engines that ran and their outcomes, mode), the counts (`null` when nothing ran) and the findings.

**Built: baseline** (`app/baseline.py`). `POST /repos/{id}/baseline` stores the fingerprints of the latest scan's open findings on the repository; `DELETE` clears it (idempotent). It hides and changes nothing: findings carry `sinceBaseline`, the report states how many open findings are new, and SARIF results carry `baselineState`. Both calls are audited (`baseline.set`, `baseline.clear`).

**Internal engines** run as CLI tools in Docker (`engines/open-code-review`; Strix with its own sandbox image, `engines/strix`), writing JSON results that the worker normalises.

**Built: the engine package** (`app/engine/`, full architecture in [engine-architecture.md](engine-architecture.md)). The product shows one **CodeVision Engine** in one mode (Cloud / Hybrid / Local); inside it a **Lead** plans and schedules three **Workers** under one **sandbox policy** (`app/engine/sandbox.py`) with model access only through the job **gateway** (`app/gateway.py`), and a **Verifier** merges and checks their findings. The Workers share one protocol (`app/engine/protocol.py`: `capabilities`, honest `availability`, `plan`, `run`→findings; they never write to the database): **reviewer** (Open Code Review, `app/review.py`), **attacker** (Strix, `app/security.py`) and **auditor** (CodeVision's own build-then-audit-offline, `app/engine/auditor.py`, on the vendored oss-scanner build harness and threat-model format; the hosted scanner is not used or reproduced). The reviewer and attacker run in production through their existing stage functions; `pipeline.auditor_stage` adds the auditor when `ENGINE_AUDITOR_ENABLED` and the scan asked for the security engine (off by default). The **Verifier** (`app/engine/verifier.py` with `app/verify.py`) merges duplicates across Workers (keeping every tier, corroboration never raising one — "Also found by N analyses"), drops findings in a vendored dependency, confirms by the rules without relabelling, and sorts by severity then confidence. **Coverage** (`app/engine/record.py`): every file and line range assigned by Worker, examined lines (never overstated), exclusions and parts not reached with reasons; `GET /scans/{id}/engine` returns it with each Worker's state. **Switches:** `ENGINE_KILL_SWITCH`, `ENGINE_<REVIEWER|ATTACKER|AUDITOR>_ENABLED`, `ENGINE_AUDITOR_BUILD`, `ENGINE_MAX_PARALLEL`, the `ENGINE_SANDBOX_*` and `ENGINE_AUDITOR_*` caps ([backend/README.md](../backend/README.md)). One Worker failing never fails the scan. `python -m app.engine.benchmark` measures the engine against seeded fixtures ([engine-benchmark.md](engine-benchmark.md)); no accuracy is claimed beyond them.

**Engine run and threat model (migration 0016).** `engine_runs` holds one row per scan that ran the engine: each Worker's state, timings and the coverage summary (counts and kinds only, never a name), cascaded and unique per scan (a unique index, `ix_engine_runs_scan_job_id`, as the model declares it: migration 0018 replaced 0016's unique constraint so the migrations and the models match; `tests/test_migrations.py` migrates an empty database to head and fails on any `alembic check` drift). `repositories.threat_model` stores an optional per-repository threat model (plain text, masked, size-limited) that the auditor reads to scope a scan and rate severity, using the sections of `engines/oss-scanner/templates/threat_model.md`; set it in the overview (`GET/PUT /repos/{id}/threat-model`) or commit `.codevision/threat_model.md`. `GET /usage` adds findings by Worker kind; `GET /healthz/details` adds each Worker's availability and the sandbox state.

**REST endpoints:** every one, with its auth, ownership and rate budget, is in [security/endpoint-inventory.md](security/endpoint-inventory.md); the main ones are explained in [backend/README.md](../backend/README.md).

**WebSocket endpoints**
| Endpoint | Streams |
|---|---|
| `/ws/queue` | Every scan's status and progress, new and removed repositories, and new commits on GitHub, for the signed-in user |
| `/ws/scans/{id}` | One scan's status, progress and log lines (system / review / security) |

**Editor workbench endpoints** (all need a signed-in user who owns the repository; reads are of the scanned copy the workspace shows, with secrets masked)
- `GET /settings`, `PUT /settings` — the user's settings, keyed by the settings registry (`frontend/src/lib/settings/registry.ts`, copied to `backend/app/settings_registry.json` and `docs/settings.md` by `npm run settings:sync`; `npm run check` fails when they differ). The API validates every key and value against the registry and refuses unknown keys and out-of-range values with the reason; assistant budgets are clamped to the server's ceilings. Migration `0024` moves the old flat names to registry keys and has a downgrade.
- `POST /repos/{id}/search` — text or regex search over the clone. At most 2,000 matches, files over 512 KB skipped, binary, vendored and minified files skipped, and a 5 second deadline. The regex runs in a separate process killed at the deadline (Python's engine backtracks, so `(a+)+$` could otherwise hang); the answer says honestly when a pattern was stopped.
- `GET /repos/{id}/symbols` — symbols across the clone (Python, JavaScript/TypeScript, Go, Java) from an index built on first use and cached per commit (32 commits kept); at most 50,000 symbols and 200 results per query. The line patterns live in `frontend/src/lib/symbols.ts` and are copied to `backend/app/symbol_rules.json`, with a test that both parsers agree.
- `GET /repos/{id}/file-at` — one file at a given commit, for "Compare with…".
- `GET /repos/{id}/ai-status` — `{mode, state, until, message}`: whether the assistant can answer now (`available`), is `resting` until the UTC minute `until`, or is `unavailable` with the reason. It reads the server's own bookkeeping, calls no model and names no provider.
- Findings keep the developer's reason for ignoring them (`dismissed_note`, migration `0025`); it is carried across re-scans and shown in exports and reports.

## 9. Payments

None. Out of scope for v1.

## 10. Analytics

None for v1. Server logs only for operations/debugging (no repo content in logs outside `scan_logs`).

## 11. File storage

- Clones live in `CLONES_DIR` on the server, one folder per repository and branch, so the workspace can show the scanned files. They hold the real text; secrets are masked when a file is read. `python -m app.retention` removes a clone unused for `RETENTION_CLONE_DAYS` (30 by default), and removing the repository or the account removes it at once.
- Report exports are generated on request and streamed to the browser.

## 12. Notifications

In the app (the bell and toasts), made from live scan events while the app is open:
- **Scan completed** (per repository)
- **Critical finding** detected
- **Finding proven in the sandbox** (Validated)

There are no push notifications. Email is used for feedback only, when SMTP is configured.

## 13. Hosting and deployment

| Part | Option |
|---|---|
| Frontend | Any Node host (`next build`, `next start`). Pages render per request, so it is not a static export. |
| API and worker | A Linux VM with Docker. The engines need Docker; without it the built-in analysis and the rules still run. |
| Database, queue | Postgres and Redis, in Compose or managed. |

`docker-compose.yml` is for local development only. `deploy/` holds an example single-server stack ([AWS-DEPLOY.md](../deploy/AWS-DEPLOY.md)) and [security/production-hardening.md](security/production-hardening.md) lists what a public deployment should have.

CI: backend tests, frontend lint, type-check and checks, the end-to-end suite, workflow and image pinning, an image scan, a secret scan and a dependency audit.

## 14. Security

- **Sandboxing:** the Code Review engine and the optional audit step run in containers with a non-root user, no Linux capabilities, `no-new-privileges`, a read-only root filesystem where possible, CPU, memory and PID limits, a wall-clock timeout, no Docker socket and no host mount except the job's masked copy. The security engine starts its own sandbox container: CodeVision limits its CPU, memory, processes and time and removes it afterwards, but it keeps Docker's default capabilities plus `NET_ADMIN` and `NET_RAW`, which the engine's tools need. Cloning runs on the host with git locked down (no config, hooks, credential helpers, filters or symlinks).
- **Network:** a clone reaches GitHub only. The Code Review engine's container has no network except its model gateway. The security engine's sandbox container has Docker's default outbound network, unless `SECURITY_SANDBOX_NETWORK` names an internal one; it holds only the masked source copy and no key.
- **Source only:** scans read source code. The security engine never tests a live site, and the live-app setting can't be turned on in a live build.
- **Untrusted repo content:** treated as data; see §4 prompt-injection defences. Repo-supplied config never changes engine behaviour beyond documented engine inputs.
- **Secrets:** secret detection on all stored text; values masked (e.g. `AKIA••••••••`) in findings, logs, explanations, reports; never sent to the model or any external service.
- **Tokens:** OAuth tokens encrypted at rest; never sent to the frontend; never placed inside pasted-repo sandboxes.
- **GitHub scopes:** least privilege, requested incrementally (§7).
- **Web security:** httpOnly session cookies, an Origin check on state-changing requests, CORS for the frontend origin only, a Content-Security-Policy with a per-request nonce, input validation on all URLs (GitHub host and `owner/repo` pattern only), rate limits on requests.

## 15. Folder structure

```
backend/          # The API and the scan worker (FastAPI, SQLAlchemy, Alembic, RQ)
  app/            # One module per feature; engine/ is the engine package, agent/ the assistant
  alembic/        # Database migrations
  tests/
frontend/         # The web app (Next.js); src/ is described in §2, e2e/ holds the Playwright suite
engines/          # Vendored engine sources, their licences, and the images CodeVision builds from them
deploy/           # An example single-server deployment
docs/             # This documentation
scripts/          # Checks, audits and helper scripts
docker-compose.yml  # Postgres and Redis for local development
```

## 16. Important technical decisions

| Decision | Reason |
|---|---|
| **Configurable, swappable model endpoints** | The operator decides where code may go, users need no keys, and a model can change without touching the product (Rule 2). |
| **Rules where possible, AI for the rest** | Rules are precise and reproducible; the model adds explanation and coverage. Separate evidence tiers keep trust honest (Rule 4). |
| **Sandbox-proven "Validated"** | A proof of concept that ran is proof; model confidence is not. |
| **Job queue (Redis + RQ)** | Scans are long and bursty; a queue gives ordering, retries, cancellation and the multi-repo queue UX for free. |
| **Monaco** | Real editor behaviour, decorations and diff view out of the box — the IDE feel without building an editor. |
| **One service interface** | Frontend can be built and tried fully on mocks, then switched to the real API with no UI changes (Rule 8). |
| **PostgreSQL** | One reliable database for everything. |

## RECOMMENDATION — NEEDS APPROVAL

- **GitHub App instead of OAuth App for repository access** — finer-grained, per-repository permissions for private repositories and pull requests. Sign-in would still be OAuth.
