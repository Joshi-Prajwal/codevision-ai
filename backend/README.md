# CodeVision API (backend)

FastAPI + SQLAlchemy 2 (async, asyncpg) + Alembic + PostgreSQL, with Authlib for GitHub and Google OAuth.
What it does today:
- sign-in (GitHub and Google) and sessions
- the database schema
- GitHub repositories, including private ones, and Paste-Any-Repo
- shallow clones and file serving
- the scan queue with a worker, live WebSocket status and logs, and cancel / re-scan / remove
- the Code Review engine and the Security engine, each with findings, evidence tiers and Dismiss
- a model provider chain with failover, used by both engines
- per-user settings and an audit log for repository deletions

## Endpoints

| Method | Path | What it does |
|---|---|---|
| GET | `/auth/github/login` | Redirects to GitHub (scopes `read:user user:email`, `state` + PKCE) |
| GET | `/auth/{github,google}/connect?next=/path` | Adds GitHub or Google as a sign-in method of the signed-in account (Settings → Connect), or refreshes a revoked GitHub token; same scopes as sign-in; returns to `next` (same-site paths only) with `linked=<provider>` or `link_error=in_use \| cancelled \| not_configured \| signed_out`. A provider account that already signs in to another CodeVision account is refused, never moved |
| POST | `/auth/me/terms` `{version}` | Records acceptance of the Terms version in force (`/auth/me` returns `terms: {current, accepted}`; the app asks when they differ). An old version is refused (`409`). Audited |
| GET | `/account/export` | "Export my data": every row about the signed-in user as JSON (account, sign-in methods, consents, settings, repositories, scans and their logs, findings, explanations, fixes, reports, audit log). Never a token; text scrubbed and secrets masked. Audited |
| DELETE | `/account` | "Delete my account and data". Needs `X-Confirm-Delete: delete-account:<user id>` (only the delete dialog sends it; anything else is `400` and audited). Cancels running scans, deletes the account's rows (by cascade), its clones, engine scratch folders, cached GitHub checks and the stored token, keeps one `account.delete` audit row with counts only, clears the cookie. GitHub is not touched |
| GET | `/auth/identities` | The account's sign-in methods (`provider`, `email`, `login`, `linkedAt`) and whether a GitHub token is stored. Never a token |
| DELETE | `/auth/identities/{provider}` | Removes a sign-in method; `409` for the last one. Removing GitHub also deletes the stored GitHub token. Audited (`account.unlink`, `account.unlink.refused`) |
| GET | `/auth/github/callback` | Exchanges the code, fetches profile + primary verified email, upserts the user, stores the token Fernet-encrypted, sets the session cookie, redirects to `FRONTEND_URL/auth/callback` |
| GET | `/auth/google/login` | Redirects to Google (scopes `openid email profile`, `state` + nonce + PKCE) |
| GET | `/auth/google/callback` | Same, using the verified ID-token claims |
| GET | `/auth/me` | Current user, or `401`. `github_private_access: false` means the GitHub grant doesn't include `repo` (the UI offers to allow private repositories) |
| POST | `/auth/me/onboarded` | Marks onboarding done (the frontend's "Enter workspace") |
| POST | `/auth/logout` | Deletes the session row and the cookie (`204`) |
| GET | `/health/live` | `{"status":"ok"}` whenever the process answers; asks nothing else |
| GET | `/healthz` | `{"status":"ok"}` when the database answers and its schema matches the code, else `503` (`schema`: `behind` or `ahead`, no revision or name) |
| GET | `/healthz/details` | Signed in only: `database`, `redis` (`ok` / `unreachable`), `worker` (`registered`, `lastHeartbeatSeconds`, `apiRunsScans`), `docker` (`ok` / `unreachable` / `not installed`, remembered 30 s) and `localModel` (`available` / `not detected` / `not configured`). No secret, URL, host or provider name |
| GET | `/usage` | Settings → Usage, the signed-in account's own numbers from stored data: scans per day over 30 days, average duration, failure and cancel rate, the queue now, open findings of each repository's latest completed scan by evidence tier and severity, fixes by status, and model tokens per day by kind (`cloud` / `local`, table `model_usage`, migration 0014). Tokens are counted from each answer's usage as they are spent (scans, explanations, fixes, chat, re-check), so only from that migration on | It also carries `limits` (see `/usage/limits`) |
| GET | `/usage/limits` | The usage limits alone: `plan` (Free beta) and per lane (`scan`: code review and security; `assistant`) and window (`5h`, `7d`, rolling) the `limit`, `used` (real counts from `token_ledger`, migration 0027; never a reservation), `remaining`, `percentRemaining` and `resetsAt` (UTC; when a used-up window is under its limit again, else when its oldest tokens leave it; null when nothing was used). Limits come from `USAGE_LIMIT_<LANE>_<5H|7D>` unless an admin set one for the account |
| GET | `/feedback/info` | What the feedback form needs: the account's email (read-only), `emailEnabled` (SMTP set up), `admin`, and the limits |
| POST | `/feedback` | One report: `type` (bug, feature, account, general), `description` (required), `steps` (bug reports), `diagnostics` (fixed fields), `attachments` (up to two base64 PNG/JPEG/WebP, 5 MB each, re-encoded). Masked; 5 per hour per account (429 says when); audited; queues email when SMTP is set up (`email`: queued / not_configured / failed) |
| GET | `/admin/feedback` | Admins only (`ADMIN_EMAILS`; 403 otherwise, on every `/admin` endpoint). Reports newest first, 25 a page: `type`, `status`, `q` (text or email), `page` |
| GET | `/admin/feedback/{id}` | One report with its screenshots (data URLs), diagnostics, notes and replies, and whether a reply can be emailed. Audited (`admin.feedback.view`) |
| PATCH | `/admin/feedback/{id}` | `{status}`: new, in_review, planned, done, closed. Audited with before and after |
| POST | `/admin/feedback/{id}/notes` | `{text}`: an internal note (masked). Audited |
| POST | `/admin/feedback/{id}/reply/preview` | `{text}`: exactly what would be emailed (to, subject, body) and `canSend`; sends nothing |
| POST | `/admin/feedback/{id}/reply` | `{text}`: emails the sender now (409 without SMTP or an address, 502 when the server refuses) and keeps it as a reply. Audited |
| GET | `/admin/users` | Accounts, 25 a page (`q`, `page`): sign-in methods, created, last active, usage per lane and window, any override, and the server `defaults` |
| PUT | `/admin/users/{id}/limits` | `{scan_5h, scan_7d, assistant_5h, assistant_7d, reason}`: tokens per window (blank = the default; all blank removes the override). A reason is required. Audited |
| GET | `/admin/audit` | The audit log, read-only, 25 a page: `action` (a prefix), `user`, `target`, `page` |
| GET | `/github/status` | Does GitHub still accept the saved token? One `GET /user`, remembered a minute per user and token: `state` is `connected`, `reconnect` (GitHub rejected it), `not_connected` or `unknown` (GitHub couldn't be asked). Settings shows Reconnect needed from it |
| GET | `/scan-options` | What the add and re-scan dialogs may offer: `securityEngine` (false when `SECURITY_ENGINE_ENABLED=false`), the note about its cost, `modes` (`cloud`, `local` = a local model answers now, `localState`, `localTier`, `localSecurity`, `localSecurityNote`) and the user's `defaultMode`. `?fresh=true` asks the local model now |
| GET | `/api/local-model/status` | The local model: `state` (`not_configured`, `unreachable`, `connected`), `latencyMs`, `contextTier`. `?fresh=true` asks now. Signed in, 30 a minute. Never an address or a model's name |
| POST | `/api/local-model/test` | One tiny completion, offering a tool: `result` (`works`, `works_without_tools`, `failed`) and a plain `reason`. Signed in, same origin, 3 a minute |
| PUT | `/repos/{id}/mode` `{mode, cloudFallback}` | The repository's privacy mode (`cloud`, `hybrid`, `local`); confirms it for an older private repository |
| GET | `/github/repos` | The user's GitHub repositories (all pages, newest push first); `409` if GitHub isn't connected |
| GET | `/github/repos/{owner}/{name}/branches` | Branch names (loaded on demand by the branch picker) |
| POST | `/repos/preview` `{url}` | Validates a pasted URL (same rules as `frontend/src/lib/repoUrl.ts`) and returns the preview card. Refuses private, not-found and empty repos with a readable message. Cached 10 min per owner/repo |
| POST | `/repos` `{owner, name, branch, source, engines, consent, mode?, cloudFallback?}` | Creates/updates the repository row and queues a scan job for the worker. `consent: true` ("I own this code or have permission to scan it") is required (`422` otherwise) and stored in `consents` with the user, repository and time (and `repo.consent` in the audit log). Private repos only from My Repos (write access required) and only with a `mode` |
| GET | `/repos` | `{repos, queue}`: the user's repositories and jobs. Repository names are case-insensitive, as on GitHub: `Octo/Tiny` and `octo/tiny` are one row (unique on `lower(url)`), and adding again keeps GitHub's spelling |
| GET | `/repos/{id}/tree` | File list of the clone (`409` until the worker has cloned it) |
| GET | `/repos/{id}/file?path=` | One file, secrets masked. Paths outside the clone are refused (`400`) |
| POST | `/scans` `{repoId, branch?, engines?, full?}` | Queue a scan (defaults: the last scan's branch and engines). `409` if one is already queued or running |
| POST | `/repos/{id}/rescan` `{full?, engines?}` | Queue a fresh scan of the last branch (engines default to the last scan's choice); it re-clones, so it scans the latest commit. With an earlier completed scan the code review covers only the changed files (`full: true` reviews everything): see *Incremental scans* below |
| POST | `/scans/{id}/cancel` | Cancel a queued or running scan; the worker stops within ~0.5 s (a clone in progress is killed) |
| POST | `/scans/{id}/resume` `{cloud}` | A scan in `waiting_local` starts again from the top. `409` while the local model doesn't answer. `cloud: true`, Hybrid only: this one scan runs in Cloud, recorded on the job and in the audit log |
| DELETE | `/repos/{id}` | Remove a repository: stops its scan, deletes its clone folder and its rows (jobs, logs, findings…). Owner only; `204` even if already gone. Needs the header `X-Confirm-Delete: <owner/name>` that only the Remove dialog sends (anything else is refused with `400`); every delete and every refused attempt is written to `audit_log` (user, repo, time, request id, origin) |
| POST | `/findings/{id}/explain` | The assistant's explanation (Problem, Why it matters, attacker view for security findings, How to fix), cached by fingerprint + file hash. `{state: ready \| unavailable \| stale \| failed}` |
| POST | `/findings/{id}/fix` | A validated one-file diff for the finding (`ready`), or `no_fix`; `unavailable` / `stale` otherwise. `{regenerate: true}` asks again |
| GET | `/findings/{id}/fix`, `/fixes/{id}` | The fix review: the fix, its finding, the file before and after (secrets masked) |
| POST | `/fixes/{id}/approve` | `{confirm: true, approvalId}` (the developer's approval record from `POST /approvals`; without it: `403`): creates `codevision/fix-<id>` and a pull request into the default branch as the user. `pr_opened`, `patch`, `reauthorize` or `file_changed`; once per fix |
| GET | `/repos/{id}/fixes` | Every fix of the repository (suggested, approved, pr_opened, merged, closed, reverted, discarded) with its pull requests, the branch state, and `undo: {action, plan}`: what Undo would do, in words |
| POST | `/repos/{id}/fixes/refresh` `{force?}` | Reads the fixes' pull requests from GitHub and updates the records (open / closed / merged, merge commit, branch still there; a revert pull request too). Skips final fixes and, unless `force`, fixes read in the last minute. A GitHub failure comes back as `notice` and changes nothing |
| POST | `/fixes/{id}/undo` `{confirm: true}` | Discards a pending suggestion; closes an open pull request and deletes its `codevision/fix-` branch (any other branch is refused); opens a revert pull request for a merged one (GitHub's own revert, else a reverse commit only when the file still equals the fixed text, else `cannot_revert` with the reverse diff). Idempotent, audited; `reauthorize`, `no_write`, `state_changed` and the `already_*` results keep the record |
| POST | `/repos/{id}/fixes/undo-open` `{confirm: true}` | The same rules for every fix whose pull request is open or whose suggestion is pending; merged ones are skipped with the reason |
| POST | `/findings/{id}/recheck` | Reads the file at the default branch's head, re-runs the review of that one file and compares fingerprints: `resolved`, `present` (with the new line) or `unavailable` (nothing changes). Audited |
| GET | `/repos/{id}/reports`, `/reports/{id}`, `/reports/{id}/pdf` | The stored reports of a repository, one report, and its PDF (pure Python) |
| POST | `/repos/{id}/reports` `{scanId?}` | Builds (or replaces) a report from stored data: no model call |
| GET | `/history` `?repoId&status&engine&trigger` | The user's finished scans: status, engines and outcomes, counts at scan time, duration, commit, trigger, mode, resolved |
| GET | `/repos/{id}/compare?base=&head=` | Two scans by fingerprint: New / Fixed / Unchanged / Reopened, on the engines that ran in both |
| GET | `/scans/{id}/export` `?format=sarif\|csv\|json&status=all\|open`, `/repos/{id}/export` | The findings of a scan (or what the repository's views show) as SARIF 2.1.0, CSV or JSON, masked |
| POST / DELETE | `/repos/{id}/baseline` | Mark the open findings as a baseline (findings then carry `sinceBaseline`); clear it. Audited |
| POST | `/fixes/{id}/reject`, `/fixes/{id}/regenerate` | Reject a suggestion, or replace it with a new one |
| GET | `/fixes/{id}/patch` | The diff as a download (masked) |
| POST | `/findings/{id}/chat` | A reply about this one finding; 10 a minute per user |
| POST | `/repos/{id}/chat` `{message, history, path?}` | A reply about one file of the scanned copy (`path`: the file, masked, and its open findings) or the whole repository (its file list and the latest scan's open findings), when no finding is selected. Repository text is fenced as data; nothing is edited. Shares the chat limit |
| GET | `/repos/{id}/findings` | The latest scan in which at least one engine ran: its findings from **both engines** (every status; security findings carry CWE, CVSS, the masked proof of concept, and for Validated ones a `validation` block), scan facts, and each engine's outcome (`review`, `security`). When no engine ran: the outcomes and no findings. |
| GET / PUT | `/settings` | The signed-in user's preferences (editor, theme, notifications, default engines, `rulePack` on/off, default `privacyMode` and `cloudFallback`, `tourDone`…), stored per user and validated; a PUT merges a subset |
| POST | `/findings/{id}/dismiss` `{reason}` | Hide a finding: `reason` is `fixed`, `ignore` or `false_positive`. Stays hidden on later scans of the same code (same file, same code, same kind of issue) |
| POST | `/agent/sessions` `{repoId, findingId?, mode?, effort?}` | Starts a chat assistant (Beta) session on one of your repositories: always Manual; `mode` is the repository's privacy mode or a stricter one (a looser one is `422`). Starting more than `AGENT_MAX_OPEN_SESSIONS` closes the oldest. Audited |
| GET | `/agent/sessions/{id}` | The session (mode, approval mode, tokens used of its budget, pull requests opened of its cap, status), its messages, tool calls and current plan |
| GET | `/agent/sessions?repoId=&q=` | History: your conversations about a repository that have a message, newest first (at most 100), searched by name or first message (`%` and `_` are plain text). Each: `id`, `title`, `named`, `mode`, `effort`, `status`, times |
| PATCH | `/agent/sessions/{id}` `{title}` | Rename a conversation (masked; blank goes back to its first message) |
| POST | `/agent/sessions/{id}/reopen` | Open a conversation from History; a closed one opens again in Manual (the oldest open one closes beyond `AGENT_MAX_OPEN_SESSIONS`). Returns the same as `GET /agent/sessions/{id}` |
| DELETE | `/agent/sessions/{id}` | Delete a conversation and everything in it (409 while it runs, or when it opened a pull request: that one is kept so the pull request can be undone). Audited |
| POST | `/agent/sessions/{id}/messages` `{message}` or `{continue: true}` | Server-sent events (`data: {...}` per event): `thought`, `plan`, `tool_call`, `tool_result`, `approval_request`, `message`, `usage`, `status` (still waiting for the model or a tool, every 8 s, so a slow endpoint never looks like a hang), `state` (`budget`, `step_cap`, `pr_cap`, `timeout`, `unavailable`, `malformed`, `stopped`, `needs_you`, `waiting`) and `done`. One turn at a time per session (`409` otherwise); 10 a minute per user |
| PATCH | `/agent/sessions/{id}/approval-mode` `{approvalMode, confirmation?, prCap?}` | Manual any time; Assisted or Full auto only with `confirmation` equal to the text `GET /agent/tools` gives for that mode (`400` otherwise) and only while auto modes are allowed (`409`). `prCap` 1–10. Audited with user and time |
| GET | `/agent/tools` | The tools, the approval modes with their confirmation text, the hard ceilings, mode availability (`local`: `available` / `not detected`), the limits and whether the assistant and its auto modes are on for this user. No provider name |
| POST | `/approvals` `{kind, targetId}` | The developer approves one pull request (a fix, a change set or a working copy): an approval record bound to a digest of exactly what would be opened, used once by the approve call (`approvalId`), expiring after 15 minutes. Every pull request needs one |
| POST | `/agent/actions/{id}/approve`, `/agent/actions/{id}/reject` | Decide a waiting tool call. Approve runs it through the existing flow and returns the confirmed result; both are idempotent (a second approve opens nothing new). Audited |
| POST | `/agent/sessions/{id}/stop` | Stops now: the running turn halts before its next step or tool (a one-shot build before its next model call), and every waiting tool call is rejected. Audited |
| GET | `/agent/change-sets/{id}` | A one-shot fix's change set: status, scope, plan (`fix`, `skip` with reasons, `leftover`, `files`, `summary`), `items` (each finding's edit as hunks with `accepted`, its verification), `dropped` (edits that failed a check, with the reason), branch and pull request |
| PATCH | `/agent/change-sets/{id}/decisions` `{hunks: {id: bool}}` | Accept or reject hunks (only while `ready`; an unknown id is `422`) |
| POST | `/agent/change-sets/{id}/approve` `{confirm: true}` | The one approval, in every approval mode: one `codevision/fix-<short-name>` branch, one commit per finding with an accepted hunk, one pull request. Results: `pr_opened`, `patch` (no write access), `reauthorize`, `file_changed`, `pr_cap`. Idempotent. Audited |
| POST | `/agent/change-sets/{id}/undo` `{confirm: true}` | Removes the whole pull request (closes it, deletes its branch, closes every fix of the set), or opens one revert pull request once merged. Audited |
| GET | `/agent/change-sets/{id}/patch` | The accepted changes as one patch, to apply by hand |
| GET | `/repos/{id}/freshness` | The scan the workspace shows (`scanned`) against the branch head on GitHub (`head`, `ahead`, `fixPrs`: CodeVision fix pull requests among the new commits, `changedFiles`). `state`: `current`, `behind`, `diverged`, `unscanned`, `rate_limited` (with `retryAt`), `reconnect`, `unavailable`. The head is read with an ETag (an unchanged branch is a 304); the user's token is used server-side only |
| POST | `/repos/{id}/update` | "Update to latest": an incremental scan of the head (trigger `update`, Code Review only on the changed files; the security findings are carried over, see below). A scan already queued or running is returned instead |
| GET | `/repos/{id}/latest-file?path=` | One file at the head (`latest`) next to the same file as scanned (`scanned`), both masked, read-only |
| POST | `/repos/{id}/sync` | Moves the files the workbench shows to the branch head with **no scan and no model**: reads the head, and when the clone is behind it replaces the clone with the head (a shallow clone) and records the commit in `repositories.clone_commits`. Answers `synced` (`sha`, `previous`, `changes`: `{path, status, from}` from GitHub's compare, null when it could not say), `current`, or a state: `busy` (a scan runs), `rate_limited` (`retryAt`), `reconnect`, `offline`, `failed`. Two at once clone once |
| POST | `/repos/{id}/head/check` `{burst}` | Asks GitHub about the head now (30 a minute); `burst: true` also checks at 2, 4 and 8 seconds. Answers the `head` event, which is also pushed |
| WS | `/ws/queue` | Snapshot of the user's repos + jobs, then every job update and removal, and `head` events (below). A tab may send `{"type": "watch", "repoId", "branch", "visible"}`, `{"type": "visible", "visible"}` and `{"type": "unwatch"}`; anything else is ignored, and only the user's own repositories are watched |
| WS | `/ws/scans/{id}` | One job: snapshot (job + all log lines so far), then status/progress and new log lines |

**Scan queue.** `POST /repos`, `/scans` and `/rescan` create a `queued` job and put it on Redis (RQ). A separate
worker process runs jobs one at a time: `queued → cloning → reviewing → security → done | failed | cancelled`
(`security` is the "scanning" stage), with `progress` 0–100. Every log line is stored in `scan_logs` (source
`system` / `review` / `security`, timestamped) and published on the owner's Redis channel. Each WebSocket
authenticates with the session cookie, must come from `FRONTEND_URL`, and listens only to its own user's channel,
so nobody receives someone else's jobs or logs. A reconnecting client gets a fresh snapshot. Every status or
progress write the worker makes only succeeds while the job is still active, so a cancelled job, or one deleted
with its repository, stops at its next write (log lines too: they are inserted atomically with the "job is still
active" check, so nothing is written after a cancel). The `reviewing` stage is the Code Review engine and the `security` stage is the Security engine (both below).
Each stage ends `done`, `partial` (security only: stopped early, findings so far kept), `failed` or `skipped`,
recorded with its message and timings in `scan_jobs.stages`; the job itself still finishes, and a scan in which
no engine ran has no counts and is never shown as clean. Every response carries an `X-Request-ID`.

## Code Review engine

The `reviewing` stage runs [Open Code Review](https://github.com/alibaba/open-code-review) (Alibaba, Apache-2.0;
`engines/open-code-review/`, credited in `CREDITS.md`) in Docker. Findings are the model's reasoning, so every
one is tier **AI suggestion**, never "validated" (that needs sandbox proof, from the security engine).

**Setup.**
1. Docker Desktop running. The worker builds the two images on first use (`engines/open-code-review`,
   `engines/job-gate`), or build them yourself: see `engines/open-code-review/README.md`.
2. Configure at least one model provider (next section). Restart the worker. The model is an internal,
   swappable detail: nothing in the UI names it.
3. With no provider the review stage is **skipped and shown as such** ("Code review engine not configured"). It
   is never presented as a clean scan.

| Variable | Default | Meaning |
|---|---|---|
| `REVIEW_MAX_FILES` | `12` | Source files reviewed per scan, most important first |
| `REVIEW_FILES_PER_BATCH` | `3` | Files per engine run (small runs fit small rate limits) |
| `REVIEW_TOKEN_BUDGET` | `200000` | Tokens one scan may spend; the scan stops early and says so |

**How it runs.** Per batch, one container: the clone mounted read-only at `/repo`, a per-job `/out` folder, a
read-only root filesystem, no Linux capabilities, 1 CPU, 1 GB, 256 processes, and a 10-minute hard kill. **No
provider key enters it.** Each batch runs behind its own model gateway (`app/gateway.py`, in this process) pinned to the
provider chosen for that batch; the container sits on a per-batch internal network with no route out whose only exit is
a one-port gate (`engines/job-gate`) to that gateway. It is told the gateway's address, a placeholder model and a token
that only that gateway accepts and that dies with the batch (`OCR_LLM_*`, as environment variables); the gateway adds
the key and the model name on the way out. On Linux set `ENGINE_GATEWAY_BIND` to the Docker bridge address (for example
`172.17.0.1`) so the gate can reach the gateway; Docker Desktop needs nothing. The container only ever sees a masked copy of the clone (`engine-out/<job>-src`): every file with its secrets
masked at the same length, written before the first batch and deleted when the stage ends. Repository content is data: the engine only reads it, and its output is parsed as data too. The
Review Log is scrubbed: no key, URL, model or provider name.

**Which files.** Only source files in known languages; lock files, generated code, tests (ranked last), tiny files
and files over 60 KB are skipped, and the oversized ones are named in the Review Log. A repo with nothing
reviewable is "skipped" ("Nothing to review"), not clean.

**Findings.** `app/review.py` turns the engine's JSON into rows: the exact start and end line, severity
(critical…info), category (bug, performance, maintainability, code smell, security smell), a short title, and
Problem / Why it matters / How to fix text. The anchor (the exact source text at those lines, widened until it
occurs once in the file) is what the editor uses, so squiggles can't drift. Findings whose file or lines don't
exist, and duplicates, are dropped; secrets in finding text are masked.

**Rate limits and errors.** Free tiers are small (a typical one: 8,000 tokens/minute, 1,000 requests/day). Batches are
small and sequential, and with no other provider to hand the batch to, a 429 waits 15 s, 30 s, then 60 s before
giving up on that batch. Files the engine errors on (the model sometimes returns an invalid tool call) are retried
once after a short wait and, if they still fail, are *not* counted as reviewed and are named in the stage message.
The stage records **"N files reviewed, M skipped (too large), K failed"** (plus files not reached because the scan
stopped early, and files not picked because of `REVIEW_MAX_FILES`), so the numbers always add up to the eligible
files. A rejected key fails only the review stage, with a friendly message; the job still finishes. Expect a full
review of ~6 files to take about 5 minutes on the free tier.

## Built-in analysis (no Docker)

Both engines run in Docker containers. When a stage's container can't run on this machine, the stage falls back to
the **built-in analysis** (`app/direct.py`, `BUILTIN_ANALYSIS=true` by default) instead of failing:

| Stage | Falls back when |
|---|---|
| Code review | Docker isn't installed or running, or the engine image can't be built |
| Security | Docker isn't installed or running, the security engine isn't installed (or is the wrong version), no provider serves the `security` role, or the engine stopped without finding anything (request too large for the endpoint, every endpoint busy or out of quota, refused, timed out, Docker went away) |

`ANALYSIS_ENGINE=builtin` skips the containers altogether and always uses the built-in analysis: no Docker or engine
installs, a scan in about a minute, and it works with free-tier keys. The built-in requests are small, so they go to the
stage's own role's providers first and then to the other role's (a provider kept to `review` for its size can still
answer a security request).

The same provider chain is asked directly about the most important files (the review's own picks; for security, the
files whose names suggest auth, routes, queries and config first, up to 10), a few files per request (about 12,000
characters, so free tiers' per-minute limits fit). Files are masked first and framed as data, exactly like what the
engines see; nothing from the repository is executed. Answers are JSON, placed at real lines of real files the same way
the engines' are (anything else is dropped), stored with the same fingerprints, and merged with the code review the
same way. Every such finding is tier **AI suggestion** — never Validated, which needs the sandbox's proof — and carries
`analysis: "built-in"` in the API (the Security Center's Engine column shows **built-in**). The Review and Security Logs
say which stage used it and why. With no provider configured the stage is still skipped, as before.

## Incremental scans

A repository with an earlier completed scan gets an **incremental** code review: the clone is asked (`git diff --name-only`, before `.git` is removed) which files changed since the earlier scan's commit, only those go to the engine, and the earlier findings of the unchanged files are carried over unchanged. The earlier scan is found through `scan_cache`, keyed by repository, commit and a hash of the engine version and its settings (`REVIEW_MAX_FILES`, the size limit, the reviewable languages), so a change to any of them means a full review. A scan is labelled **"Incremental: N changed files, M reused"** or "Full scan" with the reason it was not incremental. The security engine always scans everything. A full scan is one request away (`full: true`). Details: docs/03-TECHNICAL.md.

**Following GitHub** (`app/headwatch.py`, `app/headsync.py`). A tab tells the API over `/ws/queue` which branch it shows and whether it is visible.
While at least one visible tab shows a branch, ONE task per (user, repository, branch) asks GitHub for the head every `HEAD_POLL_SECONDS`
(default 4, jittered ±20 %), with the ETag the last answer gave: an unchanged branch is GitHub's free 304 and costs no rate limit. When the
head moves, or the state changes, one `head` event goes to the user's channel (`{type, repoId, branch, remote, displayed, state, retryAt,
changed}`: 7-character commits, a state of `ok`, `rate_limited`, `reconnect` or `offline`; never a token or URL) and every tab hears it. Below
10 % of the rate limit the pace drops to a quarter; at 0 nothing is asked until the reset time (`Retry-After` is honoured); failures double the
wait up to 16 times. A hidden tab stops counting, the task ends when no visible tab is left, and a tab that returns is checked once, at once.
After a CodeVision action that can change GitHub the head is checked now and at 2, 4 and 8 seconds. A tab that follows then calls
`POST /repos/{id}/sync`. The state lives in the API process: with more than one, each would poll (move it to Redis then). Webhooks would
need a public URL and are only an option for a deployed app: they are not used here.

**Update to latest** (`app/freshness.py`). The workspace header asks `GET /repos/{id}/freshness` on open, when the window gets
focus and every 3 minutes: the scanned commit against the branch head (ETag-cached per user and repository, a comparison of two
commits cached for good, a rate limit waited out until GitHub's reset). When the head moved on, "Update to latest" queues an
`update` scan: Code Review of the changed files only, the rule pack over every file, and the security findings of the scan it
builds on **carried over** (a stage with status `carried`: never counted as the security engine having run, so the scan is
labelled "Code Review"): unchanged files as they were; in a changed file a finding a rule corroborated is re-checked by the
rules, any other is carried with a note that it wasn't re-checked (`raw.carried.note`, shown with the finding). The merged
fixes' findings are re-checked as after any re-scan (`verify.after_rescan`). Refresh from GitHub starts the update by itself
when it sees a CodeVision fix merged, unless the user turned that off (`autoUpdateAfterMerge`, Settings → Analysis). Nothing
here sets Resolved: only a re-check does.

## Deterministic rules

Every job carries an `analysis` label (also in `/history` and the report header): `Code Review`, `Security`,
`Code Review + Security`, `Rules only` (no engine ran, only the rules: never called Code Review, and no
counts) or `Nothing analysed`. A user can turn the pack off (Settings → Analysis,
`rulePack: false`); the stage is then `skipped` with "Turned off in Settings". Every rule is listed in docs/rules.md.

After the engines, every scan runs a small rule pack (`app/rules.py`, no model call) over the JavaScript/TypeScript and Python files that are not tests, fixtures, examples or vendored code. Its findings are tier **Deterministic** and carry the rule id and CWE. A hit an engine already reported at that line is not stored twice: it is attached to that finding as corroboration ("Also matched by rule <id>", `corroboratedBy` in the API and every export), and the finding keeps its own tier and is counted once. The stage record is `stages.rules` (`files`, `findings`, `covered`, `corroborated`). Tests switch the pack off by default (`tests/conftest.py`); `tests/test_rules.py` has a firing and a must-not-fire case for every rule. It covers a few common patterns only.

## GitHub connection health

A 401 or 403 from GitHub is logged (logger `codevision.github`) with the status, GitHub's own message, its
`x-github-request-id`, the endpoint and the `x-oauth-scopes` / `x-accepted-oauth-scopes` headers, never the token: a 401
is a revoked or expired token, a 403 that names missing scopes is a scope problem. Public data (adding or previewing a
pasted repository, the pre-clone check of a public one) is read again without the token when GitHub rejects it. A new
GitHub sign-in replaces the stored token in place; other browsers' sessions stay signed in. See docs/known-limits.md.

## Model providers

Both engines use the same provider chain (`app/providers.py`), configured from the environment only:

| Variable | Meaning |
|---|---|
| `LLM_PROVIDERS` | Ordered, comma-separated names, e.g. `nvidia,openrouter,gemini,groq`. The first is preferred |
| `LLM_<NAME>_API_KEY`, `_API_BASE`, `_MODEL` | One OpenAI-compatible endpoint per provider; a key, base and model are all needed or the provider is ignored |
| `LLM_<NAME>_KEYS` | Optional: several keys for the same provider, comma-separated (`key1,key2`). `_API_KEY` alone still works (a pool of one); with both, `_API_KEY` is key 1. See [Key pools](#key-pools) |
| `LLM_<NAME>_STRATEGY` | Optional: `failover` (default: use the first healthy key until it runs out) or `round_robin` (spread requests across the healthy keys) |
| `LLM_<NAME>_KEY_TOKEN_BUDGET` | Optional: tokens this process may spend on each key of the pool (the provider's `_TOKEN_BUDGET` is shared by all its keys) |
| `LLM_<NAME>_MAX_REQUEST_TOKENS` | Optional: the biggest request that provider can take. Providers that can't fit a request are skipped for it |
| `LLM_<NAME>_ROLES` | Optional: `review`, `security` or both. **Blank means both**; a list with no known role (a typo) means the provider is not used. Give a small-limit provider only `review`. `python -m app.check_providers` prints the roles each provider really serves |
| `LLM_<NAME>_TOKEN_BUDGET` | Optional: total tokens (prompt + completion, counted from each response's usage) this process may spend on that provider. Once spent it is skipped and the chain moves on. Counts only are logged and shown by `check_providers` |
| `LLM_<NAME>_PUBLIC_ONLY` | Optional `true`/`false`: only ever used for public repositories (never private ones, in any mode) |
| `LLM_<NAME>_PRIVATE_OK` | Optional `true`/`false` (default false): may be the cloud fallback for a **private** repository in Hybrid mode. Set it only when the provider's data terms allow private code |
| `LLM_LOCAL_API_BASE`, `LLM_LOCAL_MODEL`, `LLM_LOCAL_API_KEY` | The local provider: an OpenAI-compatible server reached from this process (default base `http://localhost:11434/v1`), configured when `LLM_LOCAL_MODEL` is set; the key is optional. Private-safe. A host that isn't loopback, private or `host.docker.internal` is refused |
| `LLM_LOCAL_CONTEXT_TOKENS` | How much the local model holds, when its server doesn't report it. Unset and unreported: assumed small |
| `LLM_LOCAL_TIMEOUT_SECONDS` | One local request (default 300) |
| `LLM_LOCAL_MAX_CONCURRENCY` | Local requests at once, per process (default 1) |
| `HEAD_POLL_SECONDS` | How often a watched branch's head is asked of GitHub (default 4, kept between 2 and 30). An unchanged branch is a free 304 |
| `LLM_HYBRID_CLOUD_MAX_TOKENS` | The most Hybrid mode may send to the cloud, per request and, for the Verifier, per scan (default 12000) |
| `LLM_<NAME>_THINKING_REVIEW`, `_SECURITY` | Optional `on`/`off`: the endpoint's thinking switch (`chat_template_kwargs.enable_thinking`), per role. On Gemini's endpoint it is `reasoning_effort` instead, and **off unless set `on`** (its hidden thinking counts against the answer's token limit and can leave the answer cut off) |
| `LLM_COOLDOWN_SECONDS` | Seconds a rate-limited key sits out when the endpoint sends no `Retry-After` (default 90). A rejected key (401/403) is not used again until the server restarts |
| `LLM_API_KEY` / `LLM_API_BASE` / `LLM_MODEL` | Without `LLM_PROVIDERS`, this single endpoint is the only provider (older setups keep working) |

The first eligible provider that isn't cooling down handles each step. On a 429, quota exhaustion, a rejected key,
an outage or a request too large for it, that provider cools down and the same step is retried on the next
eligible one; a provider whose limit cannot fit a request is remembered as too small for requests that size. With
nowhere else to go, a 429 is waited out with backoff. Switches are logged on the server and counted per stage
(`stages.<engine>.switches`); no provider name, host, model or key ever reaches the UI, an API response, a scan log
or a finding. If every eligible provider is unavailable the stage fails with the usual clear message.

### Key pools

A provider can have several keys: `LLM_GROQ_KEYS=key1,key2,key3` in `backend/.env.local`. Keys are read only from that
file or the environment: never from the UI, never stored in the database, never printed. The chain walks provider by
provider and, inside a provider, key by key:

- **Cooldowns are per key.** A 429, a quota error, a 5xx, a timeout or an endpoint that stays silent takes that key out
  of rotation, and the next key (then the next provider) gets the same request. A `Retry-After` header sets how long it
  rests (seconds or an HTTP date); otherwise `LLM_COOLDOWN_SECONDS`; a quota error rests for the longest cooldown.
- **A rejected key (401/403) is dead** until the server restarts: it is skipped from then on and logged as "groq key 2
  rejected". Fix it in `backend/.env.local` and restart.
- **Strategies:** `failover` keeps using the first healthy key until it runs out; `round_robin` starts each request at
  the next key. Either way a resting or dead key is skipped.
- **Budgets and counters:** `LLM_<NAME>_TOKEN_BUDGET` is shared by the provider's keys; `LLM_<NAME>_KEY_TOKEN_BUDGET`
  applies to each key. Tokens and requests are counted per key per day (in this process).
- **Keys are only ever named by position** ("key 2") in logs and `check_providers`. The Usage page shows per kind
  (Cloud / Local) "keys available N of M" and the tokens per day. Duplicate keys and empty entries are warned about once,
  at startup, by position.
- **When every key of every eligible provider is resting or dead,** the assistant, explanations, fixes and scans say
  "AI unavailable until 2026-10-08T14:05Z (first key available again)": the instant in UTC (ISO 8601) in the API, shown in
  the viewer's own time zone in the UI (no time when every key was rejected: none comes back by
  itself). The deterministic rules still run.
- **A pool never widens what a provider may see.** Every key of a provider has that provider's `PUBLIC_ONLY`,
  `PRIVATE_OK` and roles, so the privacy rules below hold whichever key answers.

**Use keys you are entitled to (your own account, your team's, or paid/credit plans). Several free accounts of the
same provider created to get around its limits can violate that provider's terms and can get all of them blocked, so
prefer spreading across different providers, using paid credits, or a local/rented model server.**

Where to get each provider's key, which lane to put it in and how to rank providers: [docs/api-keys.md](../docs/api-keys.md). `anthropic` is Anthropic's own Messages API (`app/anthropic_api.py`): it serves the assistant, fixes, explanations, chat, re-checks and the built-in review, never the engines' containers.

### Lanes: scans and the assistant

Model calls belong to one of two lanes:

| Lane | Who | Providers |
|---|---|---|
| `scan` | code review, the security gateway, explanations, fixes, re-check, file and repository chat | `LLM_PROVIDERS` |
| `assistant` | the chat assistant (Beta) | `AGENT_PROVIDERS` when set, else `LLM_PROVIDERS` |

| Variable | Meaning |
|---|---|
| `AGENT_PROVIDERS` | Optional: the assistant's own ordered provider list. Each name uses the same `LLM_<NAME>_*` settings |
| `AGENT_<NAME>_KEYS` | Optional: the assistant's own keys for that provider (instead of `LLM_<NAME>_KEYS` / `_API_KEY`) |
| `AGENT_LANE_TOKEN_BUDGET` | Tokens per day the assistant lane may spend in this process (default 300000) |
| `AGENT_SCAN_RESERVE` | On a key both lanes use, the share of its budget only scans may spend (default 0.3, at most 0.9) |

The assistant can never starve scans: it stops at its daily budget and, on a key scans use too, when only the scans'
reserve is left. A key both lanes use is one key: a cooldown or rejection seen in one lane holds in the other. The
privacy rules are the same in both lanes.

**`nvidia`** is built in (base `https://integrate.api.nvidia.com/v1`, model `nvidia/nemotron-3-ultra-550b-a55b`, a
default budget of 50,000 tokens, thinking off for both roles, and public repositories only until its data terms are
confirmed: set `LLM_NVIDIA_PUBLIC_ONLY=false` only after that). A caller that does not say its repository is public never
gets a public-only provider, so private repositories, the assistant's calls on them and the security gateway on them
skip it, and so does every Hybrid or Local mode request about a private repository. Its
reasoning (`reasoning_content`, `<think>` blocks) is removed from every answer and never stored or logged. The review
engine (a container that calls the endpoint itself) cannot be given the thinking switch: its tokens are counted from its
own report and its own token cap is lowered to what the provider's budget has left. Budgets are per process (the API and
the worker each count their own).

Put keys in `backend/.env.local` (git-ignored) by hand or with hidden input:

```bash
cd backend
.venv/Scripts/python -m app.setup_keys        # asks for each key (hidden), writes only those lines
.venv/Scripts/python -m app.check_providers   # one tiny request and one tool-call request each: status, tool calls work?, token budget used/left
.venv/Scripts/python -m app.check_providers --lane assistant   # the assistant lane's providers and keys
```

Endpoints (verified against each provider's docs): Groq `https://api.groq.com/openai/v1`; Gemini
`https://generativelanguage.googleapis.com/v1beta/openai/` (model ids like `gemini-3.8-flash`); OpenRouter
`https://openrouter.ai/api/v1` (ids like `nvidia/nemotron-3-super-120b-a12b:free`, `qwen/qwen3.8-27b:free`,
`deepseek/deepseek-v4-flash-0731`). **Token size:** the security engine's very first request is about 54,000 tokens
(its instructions and 41 tool definitions), so a provider for the `security` role needs a context window well above
that and tool calling. A Groq free key allows 8,000 tokens per minute: use it for `review` only
(`LLM_GROQ_ROLES=review`); with only such providers the security stage fails with "the model endpoint's request
limit is too small for the security engine" and the numbers.

## Privacy modes

Every repository has a privacy mode (`repositories.privacy_mode`, `cloud_fallback`; migration 0010), chosen when it is added
or scanned, and in its settings (`PUT /repos/{id}/mode`). The user's default (`privacyMode`, `cloudFallback` in
`/settings`) applies to public repositories only: adding a **private** repository without a mode is refused (`422`), and a
private repository added before modes existed (`mode_confirmed = false`) can't be scanned (`409`) until one is chosen.

| Mode | Who may be asked |
|---|---|
| Cloud | The providers by the usual rules; public-only providers for public repositories only |
| Hybrid | Reading, triage, the coverage map, explanations and the assistant's answers: the local provider. The Verifier and fix proposals: a cloud provider, as masked excerpts (at most half a file, never a whole one) up to `LLM_HYBRID_CLOUD_MAX_TOKENS`, per request and for the Verifier per scan. A private repository's cloud steps need its permission (`cloudFallback`) **and** a `PRIVATE_OK` provider. Text is masked as everywhere |
| Local | The local provider only. No cloud key is touched. The security engine needs a large context and the `security` role |

Cloud mode never uses the local provider. One function, `providers.route(mode, lane, step)`, decides per model step, and it has no
third answer: it is enforced in `providers.Chain.eligible` / `pick`, with the repository's `providers.Access`, and the review engine, the
security gateway, explanations, fixes, chat and re-check all go through it. Nothing moves to the other side by itself. When a mode
leaves no provider the stage is skipped with the reason ("Local mode: no local model is set up on this server, so the code review
engine can't run") and the deterministic rules still run; the assistant says the same instead of "try again".

**The local model** (`app/local_model.py`). Its host must be loopback, a private address or `host.docker.internal`; anything else is
refused when the settings load. `GET /api/local-model/status` says `not_configured`, `unreachable` or `connected`, with the latency and
a context tier (`small` under 16,000 tokens, `medium`, `large` from 54,000), from one `GET /models`, remembered 15 s per process, never a
completion. `POST /api/local-model/test` runs one tiny completion that offers a tool and reports `works`, `works_without_tools` or a plain
failure; the answer is kept in Redis for 7 days. Neither ever carries the address or the model's name. Requests are streamed, one
at a time per process (`LLM_LOCAL_MAX_CONCURRENCY`), each within `LLM_LOCAL_TIMEOUT_SECONDS`. A small context or a model without tools
gets the built-in analysis, chunked to fit, with structured JSON answers validated and retried once; the assistant then answers without
tools and says so.

**When it stops.** A Local or Hybrid scan checks the model before it starts, with backoff, and again when a stage stops short. If it
doesn't answer, the scan is held as `waiting_local`: no worker stays on it, and nothing goes to the cloud. `POST /scans/{id}/resume`
starts it again from the top once the model answers, clearing what the stopped run stored; with `{"cloud": true}`, in Hybrid only, it runs
this one scan in Cloud, recorded on the job (`cloud_override_at`) and in the audit log. Each scan records where its steps ran
(`routing` on the job: the mode, `local` and `cloud` counts).

**Usage.** Local tokens are written to `model_usage` as `local` and to `token_ledger` in a `local` lane that no limit counts. In Hybrid
only the cloud portion counts against the cloud limits.

`tests/test_routing.py` has the whole table and fails on any silent fallback; `tests/test_privacy_modes.py` fails if a Local-mode request
reaches a cloud host. The review engine's container never reaches a model itself: its batch gateway, in this process, calls the local
model at its own address.

## Security engine

**Choosing it per scan.** Adding a repository and re-scanning offer two choices: **Code Review only** and **Code Review + Security**.
The security engine needs a provider that takes large requests (see above) and uses many tokens per scan, so free tiers
often run out. `SECURITY_ENGINE_ENABLED=false` turns it off everywhere: the dialogs offer Code Review only
(`GET /scan-options`), a request that asks for Security queues Code Review only (or is refused with 409 if it asked for
Security alone), a scan queued with Security before the switch runs without it (the stage says it was turned off), and
the model chain serves no provider for the `security` role. `tests/test_engine_choice.py` proves a review-only scan
never starts the security engine.

The `security` stage runs [Strix](https://github.com/usestrix/strix) (Apache-2.0; `engines/strix/`, credited in
`CREDITS.md`) as a locked-down, non-interactive process on a masked copy of the clone, in its own Docker sandbox.
How it runs, the gateway that holds the keys and fails over between providers, the sandbox and network trade-off,
limits, the evidence tiers and every failure state are in [engines/strix/README.md](../engines/strix/README.md).

```bash
cd backend
.venv/Scripts/python -m app.security install   # once: the engine (Python 3.12+) and its sandbox image
.venv/Scripts/python -m app.security check
```

| Variable | Default | Meaning |
|---|---|---|
| `SECURITY_LLM_INTERVAL` | `2` | Minimum seconds between model requests (pace) |
| `SECURITY_MAX_TURNS` | `40` | Model rounds per agent: the step cap |
| `SECURITY_TIMEOUT_MINUTES` | `25` | Wall clock for the whole stage |
| `SECURITY_MAX_FILES` / `SECURITY_MAX_BYTES` | `150` / `1500000` | What is handed to the engine, most important first |
| `SECURITY_SANDBOX_MEMORY` / `_CPUS` / `_PIDS` | `2g` / `2` / `512` | The sandbox container's limits |
| `SECURITY_SANDBOX_NETWORK` | (empty) | Optional internal Docker network for the sandbox (Linux hosts) |
| `SECURITY_CLI` | (engine venv) | Path to the `strix` executable |

### The engine (Lead, Workers, coverage)

The engine is one engine with three Workers (reviewer, attacker, auditor) behind a Lead and a Verifier; see
[docs/engine-architecture.md](../docs/engine-architecture.md). Each Worker can be turned off by name, and a kill switch
stops every engine job at once (the deterministic rules still run). Names only — no value here is a model or provider.

| Variable | Default | Meaning |
|---|---|---|
| `ENGINE_KILL_SWITCH` | `false` | `true` refuses to start any engine Worker on this server |
| `ENGINE_REVIEWER_ENABLED` | `true` | the reviewer (line-by-line review) |
| `ENGINE_ATTACKER_ENABLED` | `true` | the attacker (the security engine; `SECURITY_ENGINE_ENABLED` also gates it) |
| `ENGINE_AUDITOR_ENABLED` | `false` | the auditor (build-then-audit-offline); off by default (needs Docker and a build) |
| `ENGINE_AUDITOR_BUILD` | `true` | `false` skips the build phase and audits the plain checkout (the only place a container gets network) |
| `ENGINE_MAX_PARALLEL` | `1` | how many Workers the Lead runs at once |
| `ENGINE_AUDITOR_MAX_STEPS` | `30` | the auditor's structured-action step cap per scan |
| `ENGINE_AUDITOR_TOKEN_BUDGET` | `120000` | tokens one auditor run may spend |
| `ENGINE_AUDITOR_BUILD_MINUTES` | `20` | wall clock for the auditor's build phase |
| `ENGINE_AUDITOR_TIMEOUT_MINUTES` | `15` | wall clock for the auditor's offline audit |
| `ENGINE_SANDBOX_CPUS` / `_MEMORY` / `_PIDS` / `_DISK` | `2` / `2g` / `512` / (empty) | the engine sandbox's caps (disk needs a storage driver that supports it) |
| `ENGINE_SANDBOX_TIMEOUT_SECONDS` | `1500` | a Worker's wall clock when the Lead schedules it |
| `ENGINE_GATEWAY_BIND` | `127.0.0.1` | where the job gateways listen; Linux needs the Docker bridge address (e.g. `172.17.0.1`) so the job gate can reach them |

A per-repository **threat model** (optional) scopes the auditor and the severity rubric: set it in the repository
overview, or commit `.codevision/threat_model.md` in the repo (its sections follow
[engines/oss-scanner/templates/threat_model.md](../engines/oss-scanner/templates/threat_model.md)). It is stored masked
and size-limited. `GET /scans/{id}/engine` returns the coverage map and each Worker's state (counts and kinds only).
`python -m app.engine.benchmark` measures the engine against the seeded fixtures ([docs/engine-benchmark.md](../docs/engine-benchmark.md)).

**Evidence tiers.** *Validated* only when the engine's recorded history shows its proof of concept ran in its
sandbox, exited with code 0 and printed no error (and it reported high confidence); everything else it reports is an
*AI suggestion*; Code Review findings are never Validated. **Cancel** kills the engine's process tree and removes
its sandbox container within seconds; the worker also removes leftover scratch folders and sandboxes when it
starts. **Masking:** the engine only ever sees a masked copy; reports, proof-of-concept text and logs are masked
again before they are stored, and keys never reach the engine, its config file or its sandbox.

**De-duplication.** A Code Review finding in the security category that overlaps a security finding's lines is the
same issue seen twice: the security finding stays and keeps the review engine's wording as a second view; other
review findings at the same place stay. Dismissals are remembered by fingerprint across re-scans for both engines.

## Chat assistant (Beta)

`app/agent/` (mounted under `/agent`) is a coding assistant in the chat panel. Each step the model answers with one JSON
object (`protocol.py`): an action (a tool and its arguments), a plan, or the final answer; anything else is retried once
with the reason, then the turn stops and says so. It uses the same provider chain as everything else (role `review`), with
the session's privacy mode applied to every model call the turn makes, including the reused fix and re-check flows
(`providers.mode_floor`). Tokens come from each answer's usage and count against the session's budget and the Usage page.

**Tools** (`tools.py`, the only ones that exist): read-only and always automatic: `list_findings`, `get_finding`,
`read_file` (inside the clone, no symlinks, at most 200 lines, masked), `search_repo` (plain text, capped, masked),
`get_report_summary`, `list_fixes`; gated by the approval mode: `recheck_finding`, `propose_fix` (the existing fix flow and
its checks), `fix_findings` (the one-shot fix, below), `open_pull_request` (the existing approve flow: a `codevision/fix-*`
branch and its pull request) and `undo_fix` (the existing undo, never automatic). Arguments are validated against a schema and scoped to the session's
repository; an unknown tool or bad argument is refused and nothing runs. There is no merge, shell, network, deletion,
settings or outside-the-clone tool.

**Approval modes** (`policy.py`): Manual (the default for every session: every costly or writing step waits for a click),
Assisted auto (read-only, re-check and fix proposals run without asking; pull requests and undo still ask) and Full auto
(also works through a fix-all plan by itself and prepares every pull request, but queues each one as a one-click card: it
never opens one by itself; the pull-request cap limits how many it prepares; it never undoes, merges or closes anything,
and stops and asks after two failures in a row). Opening any pull request needs the developer's approval record
(`app/approvals.py`: `POST /approvals`, then the approve call carrying `approvalId`; see docs/03-TECHNICAL.md). Raising the mode needs the confirmation text and is audited. Every tool call is stored and
audit-logged (`agent.tool`, with `approval: auto | manual | none`).

| Variable | Default | Meaning |
|---|---|---|
| `AGENT_BETA_ENABLED` | `true` | `false` turns the assistant off for everyone |
| `AGENT_AUTO_APPROVE_ENABLED` | `true` | `false` keeps every session in Manual (`.env.production.example` sets `false`) |
| `AGENT_MAX_STEPS` / `AGENT_MAX_STEPS_FULL_AUTO` | `6` / `20` | Model steps per message |
| `AGENT_TOKEN_BUDGET` | `30000` | Tokens one session may spend |
| `AGENT_PR_CAP` | `3` | Pull requests one session may open (a session can set 1–10) |
| `AGENT_TURN_TIMEOUT_SECONDS` | `180` | Wall clock for one message |
| `AGENT_MODEL_TIMEOUT_SECONDS` | `30` | How long one model endpoint may stay silent before the next one is tried (the rest of the app keeps 60 s) |
| `AGENT_MAX_OPEN_SESSIONS` | `5` | Open sessions per user |

**The one-shot fix** (`agent/changeset.py`, tool `fix_findings`): "fix everything high and above", "fix this file" or "fix
the SQL injection in app.py" becomes ONE change set the developer approves once. The scope (severity, file or folder,
finding ids, words the findings must mention) picks open findings of the latest scan; the planner sees the repository map
(file tree, and for the files with findings their imports and the symbols they define) and only the code around each
finding (within a budget), and answers which findings it fixes and which it skips and why (`broader`, `out_of_scope`,
`too_large`; an unusable plan twice falls back to fixing everything in scope, said so). Each finding then gets one edit
through `assist.suggest` (structured `{old, new}` edits, the cosmetic-edit refusal, the scratch-copy rule re-run, one retry
with the reason), against the file as the set's earlier edits left it; the Verifier step drops an edit after which any rule
matches more often than before. A failed edit is listed in `dropped` with its reason; past 25 files (`MAX_FILES`) the rest
is `leftover`, for a second run. Verification per edit: "Rule X no longer matches the patched copy", or "Not verified,
because no rule speaks for this finding and the repository's tests can't run in CodeVision's sandbox yet" (there is no
sandbox test runner). Progress streams as `progress` events (`reading`, `planning`, `editing`, `checking`) and the change set
as `changeset` events. The approval modes apply up to the change set (Manual asks before the plan, then it runs in the turn
that carries on so its progress streams; the auto modes build it without asking); the change set itself needs the one
approval (`POST /agent/change-sets/{id}/approve`) in every mode. The session's limits all apply: Stop and the token budget
and the wall clock (checked before every model call), the pull-request cap (a change set is one pull request); when every
key is resting it ends with "AI unavailable until <time>" and never retries in a loop. Planning and edits try the most
capable provider the privacy mode allows first (`LLM_<NAME>_CAPABILITY`, a whole number, higher first; ties keep the
configured order). Table `change_sets` (migration 0017), masked, exported and deleted with the account; each edit is also a
`fix_suggestions` row (`validation.changeSet`), so Refresh from GitHub, Re-check and the fixes list follow it, and undoing
one of its fixes removes the whole pull request. `tests/test_oneshot.py` covers it with a scripted model and a faked GitHub.

Each user can also turn the assistant off, or forbid its auto modes, in Settings → Analysis (`assistantEnabled`,
`assistantAutoModes`). Sessions, messages, tool calls and plans (migration 0015) are stored masked, are part of Export my
data and go with the account. `tests/test_agent.py` covers the loop, the limits, every approval mode, prompt injection,
Local mode against a local server, masking and isolation, with a scripted model and a faked GitHub.

GitHub failures come back as `{"detail": {kind, title, message, request, status, statusText}}`, the shape the
UI's error states render. Rate limits → `429` "try again in about N minutes". A rejected token → `502` with
`kind: "github-auth"` (the UI offers Reconnect). Calls use the user's own token when GitHub is linked, else
GitHub's anonymous limit (60/hour).

**Clones are untrusted data, never executed.** One folder per repository under `CLONES_DIR` (default
`~/.codevision/clones`, outside the project). `git clone --depth=1 --single-branch` runs with system/global git
config, hooks, templates, credential helpers and prompts, LFS filters and symlinks all disabled, over https
only, with a 3-minute timeout. Cancelling kills git with its whole process tree. After checkout, `.git`,
`node_modules`, `vendor`, `dist`, `build` (and similar), binaries, minified files and files over 1 MB are
deleted. What's left must be at most 5,000 files / 200 MB, or the job fails with that reason. GitHub's
reported size is checked before cloning. "own" is recorded only when GitHub confirms push access; anything
else is treated as pasted.

**Private repositories** clone with the owner's token, passed to git only through environment variables
(`GIT_CONFIG_COUNT`/`KEY`/`VALUE`: an `Authorization` header scoped to `https://github.com/`). It is never on the
command line, never written to a config file, and never in logs or responses. git's own error output is never
logged. Pasted repositories never get a token.

**Secrets** in served files are masked, keeping the same length so lines don't shift. Covered: AWS keys,
GitHub/Slack/Stripe/Google tokens, JWTs, PEM private keys, and `password = "…"`-style assignments.

Failed or cancelled sign-in redirects to `FRONTEND_URL/login?error=<provider>`.
The frontend's callback screen reads `/auth/me` and routes to `/onboarding` (not onboarded yet) or `/home`.

**Security.** The session cookie `cv_session` is `HttpOnly`, `SameSite=Lax`, and `Secure` when `BACKEND_URL` is
https. It holds a random token; the database stores only its SHA-256, so logout really revokes it. OAuth
`state`/PKCE live in a separate signed 10-minute cookie (`cv_oauth`). CORS allows only `FRONTEND_URL`,
with credentials. Cookie-authenticated POSTs must carry `Origin: FRONTEND_URL` (CSRF guard). GitHub tokens are
encrypted at rest with `FERNET_KEY` and never sent to the frontend.

## Run it locally

Prerequisites: Docker Desktop, Python 3.12, Node 20+.

**0. One-time setup**

`backend/.env.local` is git-ignored and never committed. Copy `.env.example` to it and fill in `SESSION_SECRET`
and `FERNET_KEY` (the generator commands are in the file). Then add your OAuth apps (see below).

```bash
cd backend
py -3.12 -m venv .venv                 # macOS/Linux: python3.12 -m venv .venv
.venv/Scripts/pip install -r requirements.txt   # macOS/Linux: .venv/bin/pip
```

**1. Database and Redis** (from the repo root)

```bash
docker compose up -d
```

Postgres is published on **5433**, so a natively installed Postgres on 5432 doesn't clash. Redis (6379) holds
the scan queue and the live events.

**2. Create or update the tables** (`dev.ps1` does this on every start; after pulling new code it is not optional: the API says
"Database schema is out of date" and answers 503 until it has been run; in production it refuses to start on a database that is
behind or ahead of the code)

```bash
cd backend
.venv/Scripts/alembic upgrade head
```

**3. Start the API** on http://localhost:8000 (from `backend/`)

```bash
.venv/Scripts/uvicorn app.main:app --reload --port 8000
```

Check it: http://localhost:8000/healthz → `{"status":"ok"}`.

**4. Start the scan worker** (optional: by default the API runs scans itself)

```bash
# Optional: start a dedicated worker process (from backend/)
.venv/Scripts/python -m app.worker
```

One process runs one scan at a time. It's RQ's in-process `SimpleWorker` with timer-based timeouts, because
RQ's default worker forks, which Windows can't do. On startup it marks jobs a crash or restart interrupted as
failed ("Interrupted by a worker restart") and re-queues queued jobs Redis lost, so nothing stays stuck.

**Without a separate worker** (`EMBEDDED_WORKER=true`, the default) the API runs scans itself, two ways. It starts the
same worker in a background thread (`app/worker.py`, `start_embedded_worker`), which takes a job at once. And it runs any
job no worker has taken within 5 seconds on its own event loop (`app/runner.py`): the backstop when that thread is busy
or has died. A job is claimed in one statement (`queued` → `cloning`), so it never runs twice. Restarting the API
(`--reload`) stops the scan it was running, which is then marked failed ("Interrupted by a server restart"); with no
worker registered, any scan still shown as running is marked failed at API startup too, so a repository is never blocked
by a scan nobody is running. `EMBEDDED_WORKER=false` leaves scans to `python -m app.worker` only.

**5. Start the frontend** on http://localhost:3000 (new terminal)

```bash
cd frontend
npm run dev
```

`frontend/.env.local` must contain `NEXT_PUBLIC_API_URL=http://localhost:8000`. Open http://localhost:3000
(not 127.0.0.1: the cookie is set for `localhost`).

## One account per person

A GitHub or Google sign-in is a row in `user_identities` (provider, provider user id, email and whether the provider verified
it, GitHub login, linked time). Signing in finds the account by that row; failing that, an account whose **verified** email
matches gets the new sign-in method linked (`account.link` in the audit log); an unverified email never links anything.
Settings → Connections lists the methods, connects the other provider and disconnects one (never the last). The GitHub
token stays encrypted on the account and belongs to its GitHub link: disconnecting GitHub deletes it.

Accounts that were created separately before this are merged by an administrator:

```bash
.venv/Scripts/python -m app.merge_accounts <keep-user-id> <merge-user-id>                    # dry run: what would move
.venv/Scripts/python -m app.merge_accounts <keep-user-id> <merge-user-id> --apply --confirm  # one transaction
```

It moves repositories (with their scans, findings, fixes, reports and logs), sign-in methods, consents, unset settings and
audit rows, deletes the merged account and its sessions, refuses when both own the same repository, writes `account.merge`
to the audit log and never prints a token.

## OAuth apps

**GitHub**: Settings → Developer settings → OAuth Apps → New OAuth App.
- Homepage URL: `http://localhost:3000`
- Authorization callback URL: `http://localhost:8000/auth/github/callback`
- Copy the Client ID and a new Client Secret into `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.

**Google**: Google Cloud Console → APIs & Services → Credentials → Create credentials → OAuth client ID →
Web application. (Configure the OAuth consent screen first, and add yourself as a test user.)
- Authorised JavaScript origins: `http://localhost:3000`
- Authorised redirect URIs: `http://localhost:8000/auth/google/callback`
- Copy the values into `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.

Restart the API after editing `.env.local`. A provider with a blank client ID sends you back to the login page
with an error, and the API logs `github sign-in is not configured`.

## Frontend modes

| `NEXT_PUBLIC_API_URL` | Sign-in | Everything else |
|---|---|---|
| set (e.g. `http://localhost:8000`) | Real GitHub/Google OAuth through this API | Real: My Repos (incl. private), Paste Any Repo, the live queue (status, progress, activity over WebSocket), Cancel / Re-scan / Remove, real scan logs in Terminal / Review Log / Security Log, workspace files, **findings from both engines** (editor squiggles, Problems, AI panel with an engine filter, counts, Security Center, security report, scan overview, Dismiss), History from real scans, notifications, your settings saved to your account, and your real account in Settings. Reports built from the database (with a PDF download), History with a severity trend, compare and exports, the Revert AI changes panel and Re-check. Anything not built is shown as such and never with sample data |
| unset | Mock sign-in (UI prototype) | Mock data. Runs with no backend |

In mock mode every one of those screens shows sample data and says so (a banner, a "Sample data" badge, "(sample)" on a pull request): nothing is read from or written to GitHub.

The Playwright suite (`npm run test:e2e`) always runs in mock mode, on its own dev server (port 3100, its own build
folder): it never touches the server you develop against on port 3000 or any real data.

## Tests

```bash
cd backend
.venv/Scripts/python -m pytest
```

The tests **never touch your development data**: they create and migrate their own database (`<your database>_test`)
and use Redis database 15 and their own RQ queue; a guard refuses to run against anything else. They run the real
app, database and Redis, faking only GitHub's and Google's HTTP answers, the clone, Docker and the engines. They
cover:
- **Sign-in:** CSRF on `state`, PKCE, token encryption, cookie flags, onboarding, logout revocation, CORS.
- **Repos and files:** My Repos, Paste-Any-Repo, path traversal.
- **Scan queue:** the worker pipeline and its live WebSocket events, cancel (within 0.5 s, including a clone in
  progress), re-scan, remove, cross-user isolation, and worker restart recovery.
- **Private repos:** the token reaches git only through the environment.
- **Providers:** ordering from the environment, failover, cooldown and recovery, request-size and role filtering,
  rejected keys, key masking in logs and errors, the gateway's step-by-step failover (fake endpoints), the key
  helper and the self-test, and that no provider name, host, model or key reaches anything a browser can fetch.
- **Security engine:** parsing a recorded real Strix run (`tests/fixtures/strix_run`), evidence tiers (Validated only
  when the PoC ran cleanly in the sandbox), masking, anchors, cross-engine de-duplication, each failure message,
  timeout, cancel (process and sandbox), 429/413 handling, Docker unavailable, dismissal across a re-scan, the
  scripted-model guard, the delete audit log, settings, and stale-worker cleanup. `tests/test_security_live.py`
  (opt in with `CV_STRIX_INTEGRATION=1`) runs the real engine and sandbox against a scripted model, including cancel.
- **Undo and sync:** every state of a fix (discard, close and delete the branch, refuse a branch that is not `codevision/fix-…`, revert through GitHub's own revert, the reverse commit only when the file still equals the fixed text, refusal and the reverse diff when it changed), idempotent double undo, no write access, a missing scope and a rejected token keeping the record, rate limits, archived repositories, network errors, audit entries, another user refused; sync of merged, closed and branch-gone pull requests and of a revert pull request. GitHub is faked, statefully (`tests/ai_helpers.py`).
- **Re-check, reports, history, compare, exports, baseline, incremental scans:** a finding gone from the default branch becomes Resolved, one still there shows its new line, an engine that cannot answer changes nothing, a Resolved fingerprint seen again is reopened; reports built from stored data only (the test fails if anything reaches out), honest not-reviewed sections, no health score for a cancelled or failed scan, secrets masked, a valid PDF; compare buckets; SARIF structure, CSV columns, JSON, masking and dismissed/resolved marking; changed-file selection (real `git diff`), cache reuse, each fallback reason and the label text.
- **Code review:** a real `ocr --format json` fixture (`tests/fixtures/ocr_scan_result.json`) runs through the
  parser, anchors, storage, API and counts; no key (skipped, not clean), a rejected key (stage fails, no leak),
  429 backoff and retry, engine errors on a file (retried once, never counted as reviewed), nothing to review,
  dismissal persisting across a re-scan, and nothing ever "validated".

No test reaches a real LLM: engine containers are replaced by fakes, and the one opt-in live test uses a scripted model
(`tests/fake_llm.py`), whose answers the security stage always discards in a real scan.

## Configuration

Everything comes from environment variables. `backend/.env.local` is loaded for convenience, and real env vars
override it. See [.env.example](.env.example) for the full list; the `LLM_*` variables are explained under
*Model providers*, `REVIEW_*` under *Code Review engine* and `SECURITY_*` under *Security engine*.

| Variable | Default | What it is |
|---|---|---|
| `DATABASE_URL` | (required) | PostgreSQL connection URL, with the asyncpg driver |
| `REDIS_URL` | `redis://localhost:6379/0` | The scan queue and live events. In production it needs a password |
| `SESSION_SECRET` | (required) | Signs the short-lived OAuth state cookie |
| `FERNET_KEY` | (required) | Encrypts stored GitHub tokens |
| `FRONTEND_URL`, `BACKEND_URL` | (required) | Where the app and the API are served (CORS, cookies, OAuth redirects) |
| `APP_ENV` | `development` | `production` (or an https `BACKEND_URL`) turns on the production checks and turns off the API docs |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | (empty) | The GitHub OAuth app |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | (empty) | The Google OAuth client |
| `SECURITY_ENGINE_ENABLED` | `true` | `false` turns the security engine off for every scan |
| `SECURITY_ENGINE_ALLOWED_EMAILS` | (empty) | In production, the accounts that may run the security engine, besides the admins |
| `ADMIN_EMAILS` | (empty) | Verified emails that may open the admin pages |
| `KILL_SWITCH` | `false` | `true` stops new scans and every model call |
| `ANALYSIS_ENGINE` | `auto` | `auto` uses the engines' containers when Docker can run them; `builtin` always uses the built-in analysis |
| `BUILTIN_ANALYSIS` | `true` | Fall back to the built-in analysis when an engine's container can't run |
| `EMBEDDED_WORKER` | `true` | The API runs scans itself; `false` leaves them to `python -m app.worker` |
| `CLONES_DIR` | `~/.codevision/clones` | Where clones live, outside the project |

The web app reads one variable, `NEXT_PUBLIC_API_URL` in `frontend/.env.local`: the API's address (see *Frontend modes*).

## Database changes

Edit `app/models.py`, then:

```bash
.venv/Scripts/alembic revision --autogenerate -m "what changed"
.venv/Scripts/alembic upgrade head
```

Review the generated file before committing. For non-native enums, Alembic emits the same CHECK constraint more
than once: keep only the `op.f('ck_…')` one and set `create_constraint=False` on the `sa.Enum`.
