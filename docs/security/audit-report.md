# Security audit report

Audit date 2026-11-06. The findings, counts and versions below are of that date; dependencies have been updated since (see [CHANGELOG.md](../../CHANGELOG.md)).
CodeVision.ai is audited, not certified.

This report says what was checked, what was found, what was fixed and what remains. It doesn't say the product is secure. The claim it supports is:
**audited against OWASP Top 10:2025, OWASP Top 10 for LLM Applications 2025, OWASP API Security Top 10 2023 and OWASP ASVS 5.0 (Level 2 as the target); the findings below were fixed, and the risks below remain.**

## Summary

**What could go wrong.** CodeVision.ai holds people's GitHub tokens, reads hostile code, and spends shared AI keys. So the main dangers are: someone reads another user's data, someone gets a token or key, hostile code talks the AI into doing something, a sandboxed engine breaks out, or someone burns through the shared keys or takes the service down.

**What the audit found.** Access control was already sound: when every route was tested as a second user, none gave anything away. The weak side was abuse and operations. There was no general rate limit or request-size limit, and no cap on scans, so one account could exhaust the shared keys or the server. Two libraries had known holes, including one in the code that checks Google sign-in tokens. The development database and an unprotected Redis were open to the local network. The usage limit switched itself off when the database failed. A sandboxed engine could use the real provider key on any provider path, not only for model calls.

**What was done.** All of these were fixed, each with a regression test: a central rate limiter that fails closed, body-size limits, scan caps, a kill switch that stops scans and AI calls at once, session idle timeouts, an append-only audit log, secret redaction in every log line, security headers with a strict Content-Security-Policy, and a startup check that refuses to run in production on a default secret. A new test walks every route as a second user, so a route added later is covered automatically.

**What remains.** The real sandbox engines were not run, because that needs real model calls. A kernel-level container escape is possible in principle. Prompt injection can't be removed, only contained: a tricked model still can't call a tool that doesn't exist, leave the repository or open a pull request without your click. What a public deployment needs on top is in [production-hardening.md](production-hardening.md).

## Scope and method

In scope: `frontend/`, `backend/` (API, worker, gateway, engine wrappers), `engines/job-gate` and the engine Dockerfile, scripts, `docker-compose.yml`, CI, docs and the git history. Vendored upstream engine source was read for how it is run, not audited line by line.

Method: code reading of every route and of the auth, clone, gateway, sandbox and model paths; automated scanning; a new security test suite; black-box probes and a passive scan on localhost.

Rules kept: no real model calls, nothing outside this repository and localhost was scanned, and no real key was used.

| Tool | Version | Used for |
|---|---|---|
| gitleaks | 8.30.1 (digest pinned) | Secrets: tracked files and all history |
| pip-audit | 2.10.1 | Python dependencies |
| npm audit | npm with Node 24.13.1 | Node dependencies |
| Trivy | 0.76.2 | Images and filesystem |
| OWASP ZAP | stable (`sha256:9624669d…`) | Passive baseline, localhost |
| GitHub Advisory Database | via `gh api`, 2026-11-06 | Advisory verification |
| CycloneDX | 1.5 and 1.6 | SBOMs (`sbom-backend.cdx.json`, `sbom-frontend.cdx.json`) |
| pytest, Playwright | repository versions | Regression tests |

osv-scanner was not run locally (CI keeps it as the fallback when the npm audit service is down). It would have repeated the advisory sources above.

## Findings

Severity is the risk in a public deployment before the fix. Status: **fixed** (with a regression test), **accepted** (reason given).

| Id | Severity | Finding | Where | Fix | Test | Status |
|---|---|---|---|---|---|---|
| INF-1 | High | Postgres (default password) and an unauthenticated Redis published on every interface. RQ jobs are pickled, so anyone on the same network could write a job and run code on the machine, or read the database | `docker-compose.yml:12,23` | Loopback only, digests, `no-new-privileges` | `scripts/check-pinning.mjs` (CI) | fixed |
| DEP-1 | High | Authlib 1.8.0: 8 advisories, including a JWS signature bypass (CVE-2026-96760) in the library that verifies Google ID tokens | `backend/requirements.txt:6` | 1.9.5 | `test_accounts.py`, `test_auth.py`, pip-audit gate | fixed |
| DEP-2 | High | Pillow 12.3.0: 39 advisories, reachable through the feedback screenshot upload | `backend/requirements.txt:17` | 13.0.0 | `test_feedback.py`, pip-audit gate | fixed |
| RL-1 | High | No rate limit on most routes; the few that had one failed open without Redis | `app/fixes.py:78` | `app/ratelimit.py`: sliding window per session and per address, 429 with Retry-After, fails closed | `security/test_rate_limits.py` | fixed |
| RL-2 | High | No cap on scans per account or on the server: shared provider keys could be burnt by one account | `app/repos.py:354` | 30 a day, 1 at a time, 40 on the server | `security/test_sessions_audit_caps.py` | fixed |
| DOS-1 | High | No request body limit, and bodies are read before authentication: anyone could fill the API's memory | `app/main.py` | `app/hardening.py` `BodyLimit`, counted as it arrives | `security/test_input_and_files.py` | fixed |
| GW-1 | High | The model gateway forwarded any path with the real provider key, so code in the sandbox could use the key on the account's other APIs | `app/gateway.py:145` | Only the model API; 32 MiB limit; constant-time token check; token expiry | `security/test_input_and_files.py` | fixed |
| RL-3 | Medium | Usage limits failed open on a database error | `app/limits.py:125` | Refuses the call | `security/test_rate_limits.py`; `test_limits.py` | fixed |
| ABU-1 | Medium | No single switch to stop scans and model calls | new | `app/killswitch.py`, admin route, environment, reads as engaged on outage | `security/test_sessions_audit_caps.py` | fixed |
| SEC-1 | Medium | The security engine was open to every account on a public server | `app/repos.py:295` | Allow-list and admins only in production | `security/test_sessions_audit_caps.py` | fixed |
| SES-1 | Medium | Sessions had no idle timeout, a session the browser arrived with wasn't ended at sign-in, removing a sign-in method left other sessions alive, and there was no "sign out everywhere" | `app/auth.py:170` | 7-day idle limit, rotation, `__Host-` cookies on https, logout everywhere | `security/test_sessions_audit_caps.py` | fixed |
| WS-1 | Medium | Live sockets: no connection limit, no message limit, and they outlived logout | `app/scans.py:209` | Slots per account and address, 1 KiB messages, re-checked every minute | `security/test_rate_limits.py` | fixed |
| HDR-1 | Medium | No security headers on the API or the frontend, no Content-Security-Policy, framework banner on | `app/main.py`, `next.config.ts` | `hardening.Headers`, `src/proxy.ts` with a per-request nonce | `security/test_headers_and_config.py`, `e2e/security-headers.spec.ts` | fixed |
| CFG-1 | Medium | No production check: a default secret or http URL would start silently. `/docs` and `/openapi.json` always public. Any Host header accepted | `app/main.py:68` | `app/startup_checks.py`, docs off, trusted hosts | `security/test_headers_and_config.py` | fixed |
| LOG-1 | Medium | No redaction: only one query string was masked, and httpx logged every URL at INFO | `app/main.py:23` | `app/redact.py`: a record factory on every logger, line-injection escaped | `security/test_redaction.py` (29) | fixed |
| AUD-1 | Medium | The audit log could be edited, and sign-ins, sign-outs, failed sign-ins, admin denials and setting changes weren't in it | `app/models.py:342` | Trigger in migration 0035, new events | `security/test_sessions_audit_caps.py` | fixed |
| APR-1 | Medium | The approval of a commit didn't cover its message, though its documentation said so: the text could change after the click | `app/workingcopy.py:165` | The digest includes the message | `security/test_sessions_audit_caps.py` | fixed |
| KEY-1 | Medium | `FERNET_KEY` couldn't be rotated without disconnecting everyone | `app/config.py:136` | `MultiFernet`, `FERNET_OLD_KEYS`, `python -m app.rotate_keys` | `security/test_input_and_files.py` | fixed |
| MAIL-1 | Medium | Mail was sent, with the SMTP password, in the clear when a server (or someone in between) didn't offer STARTTLS | `app/mail.py:51` | Refused unless local | `security/test_input_and_files.py` | fixed |
| GIT-1 | Medium | git inherited the server's whole environment, keys included. No size limit while a clone arrives, and redirects were followed | `app/clone.py:68` | Allow-listed environment, disk watchdog, more protocol settings | `security/test_input_and_files.py` | fixed |
| LLM-1 | Medium | `KEY=value` lines were masked only in files named like config, so one in a README went to a model unmasked (found by the injection corpus) | `app/clone.py:277` | A strict env-line rule in every file | `security/test_injection_corpus.py` | fixed |
| SC-1 | Medium | Actions and images used floating tags, Python's transitive dependencies weren't locked, pip-audit was report only | `ci.yml` | Commit and digest pins, `requirements.lock` with hashes, gating audit, Dependabot, `.dockerignore` | `scripts/check-pinning.mjs` (CI) | fixed |
| SSRF-1 | Low | Provider base URLs weren't checked (they come only from the server's environment) | `app/providers.py` | `cloud_base_refused`: https, public host, resolved address checked in production | `security/test_input_and_files.py` | fixed |
| INP-1 | Low | Request bodies ignored unknown fields; a few strings had no length limit | various | `app/schemas.py` `Strict` | `security/test_input_and_files.py` | fixed |
| DB-1 | Low | No limit on database connections or query time | `app/db.py` | Pool limits, statement timeout | existing suite | fixed |
| MISC-1 | Low | Each search starts a process with no budget; `X-Request-ID` took any printable text; unexpected errors weren't logged with their request id; admin list views weren't audited | various | Budget, strict format, handler, audit rows | `security/` suite | fixed |
| TEST-1 | Low | `playwright.prod.config.ts` skipped the editor copy, so a fresh checkout's production e2e failed | `frontend/playwright.prod.config.ts` | Runs `copy-monaco.mjs` first | e2e | fixed |
| RL-4 | Medium | **Introduced and fixed during this audit.** The limiter's 2-second check killed every first connection where `localhost` tries IPv6 first, so all protected routes answered 503. The fake Redis couldn't show it; the dynamic probes did | `app/ratelimit.py` | IPv6 loopback also published, 5-second check | `test_the_limiter_works_on_a_real_redis_connection`, `scripts/dynamic-probes.py` | fixed |
| KS-1 | Medium | **Introduced and fixed during this audit.** The kill switch read Redis with the API's client from the scan worker's event loop; the error counted as "engaged", so scans in the embedded worker stopped themselves. Found by the existing `test_direct.py` | `app/killswitch.py` | Read on a connection of its own, from any loop | `test_the_kill_switch_is_off_when_read_from_another_event_loop` | fixed |
| TOK-1 | Medium | Sign-in asked GitHub for `repo`, full access to every repository the user can reach, even for users who only scan public code | `app/auth.py` | Sign-in asks only for `read:user user:email`. Writing to a public repository asks for `public_repo`, and only a private repository asks for `repo`, each with the reason shown first. A plain sign-in never replaces a wider stored token | `tests/test_scopes.py` | fixed |
| RQ-1 | Medium | RQ stores jobs as pickles in Redis, so write access to Redis means code execution in the worker | `app/events.py` | Redis on a private network with a password (the startup check requires one) | `security/test_headers_and_config.py` | accepted |
| CSP-1 | Low | `style-src 'unsafe-inline'` remains: React style attributes and the code editor's runtime styles need it | `src/proxy.ts` | None without replacing the editor. Scripts stay nonce-only | e2e | accepted |
| DISK-1 | Low | Clones hold real secrets on disk (masked only when read), for up to 30 days unused | `app/clone.py` | Retention job. Disk encryption on the host | `security/test_sessions_audit_caps.py` | accepted |
| OAUTH-1 | Info | The OAuth state cookie is signed, not encrypted, so a browser can read its own PKCE verifier. Only that browser holds it, for 10 minutes | `app/main.py` | None needed | | accepted |
| LINK-1 | Info | A provider account with the same verified email links to an existing account. If an email provider reassigns an address, the new owner gets the account | `app/auth.py:130` | The alternative is asking every time; recorded in the audit log | `test_accounts.py` | accepted |
| HLT-1 | Info | `/healthz/details` shows any signed-in user each part's state (no secret or address) | `app/usage.py:179` | Rate limited | | accepted |

**Counts:** Critical 0, High 7, Medium 19, Low 7, Info 3 (36 in all). Fixed 30, accepted 6. RL-4 and KS-1 were this audit's own bugs, caught before commit; they are listed because a report that hides them would be less useful.

Secrets: gitleaks found **no real secret** in the tracked tree or in the history (379 commits). With its allow-list removed it reports 44 made-up keys, all under `backend/tests` (the fixtures that prove masking works), plus one prose line in a vendored document. They weren't validated against any service. Image history and environment of the local images hold no secret name or value.

## Access-matrix results

`tests/security/test_access_matrix.py` reads the route table from the running app (131 endpoints), so new routes are covered without touching the test.

| Check | Result |
|---|---|
| User B against every route that takes one of A's ids | 403 or 404 on all, none of A's data. `DELETE /repos/{id}` answers 204 by design (idempotent) and A's repository stays |
| Ids in request bodies (scan, approval, assistant session) | 404 |
| List endpoints, export, search | No row of A's |
| WebSockets (B on A's job, A's cookie from another site) | Closed; `watch` on A's repository ignored |
| Admin routes as a normal user | 403 on all, each audited |
| No session | 401 on every protected route. The 5 public routes are listed with a reason |
| Writes without a valid Origin (none, `null`, another site, a look-alike suffix) | 403 on all |
| Response bodies | No token, key or secret field |

The first run reported 7 routes as not refusing. None was a leak: 6 were the test's incomplete samples, stopped by validation before the ownership check, and were corrected so ownership is really exercised.

Fix pull requests: approval records are bound to one user, target and content digest, used once, expire in 15 minutes, and are consumed before anything is written. Branches are allow-listed to `codevision/fix-*` and `codevision/revert-*`. The default branch is never written. Covered by `tests/test_pr_approvals.py` and the access matrix.

## Standards coverage

| Category | Where it applies | Findings | Status |
|---|---|---|---|
| A01 Broken Access Control | Every route with an id | none | Pass: access matrix |
| A02 Security Misconfiguration | Headers, docs, compose, CORS | INF-1, HDR-1, CFG-1 | Fixed |
| A03 Software Supply Chain | npm, pip, images, actions | DEP-1, DEP-2, SC-1 | Fixed; exceptions recorded |
| A04 Cryptographic Failures | Tokens, cookies, TLS to SMTP | KEY-1, MAIL-1, DISK-1 | Fixed; one accepted |
| A05 Injection | SQL, shell, templates, HTML | none; LLM-1 for prompts | Pass: no shell, parameterised SQL, escaped PDF, React text only |
| A06 Insecure Design | Budgets, approvals | RL-2, APR-1, ABU-1 | Fixed |
| A07 Authentication Failures | OAuth, sessions | SES-1, WS-1, DEP-1, TOK-1 | Fixed |
| A08 Integrity Failures | Pins, approvals, pickled jobs | SC-1, APR-1, RQ-1 | Fixed; one accepted |
| A09 Logging and Alerting | Logs, audit | LOG-1, AUD-1 | Fixed; alerts documented, not deployed |
| A10 Exceptional Conditions | Fail-open paths | RL-1, RL-3, ABU-1 | Fixed |
| LLM01 Prompt Injection | All model calls | LLM-1 | Contained, not removable |
| LLM02 Sensitive Disclosure | Prompts, answers | LLM-1, GW-1 | Fixed |
| LLM03 Supply Chain | Engines | exceptions.md | Accepted, with a review date |
| LLM04 Data Poisoning | Repository content as input | none | Fenced as data; no training or shared memory across users |
| LLM05 Improper Output Handling | Answers, diffs | none | Pass: schema-checked, cleaned, rendered as text |
| LLM06 Excessive Agency | Assistant tools | APR-1 | Pass: allow-listed tools, approval click |
| LLM07 System Prompt Leakage | API answers | none | Pass by test; a model may still paraphrase its prompt, which holds no secret |
| LLM08 Vector and Embedding | None used | none | Not applicable |
| LLM09 Misinformation | Findings | none | Evidence tiers kept; a model's opinion stays AI suggestion |
| LLM10 Unbounded Consumption | Keys, tokens | RL-1, RL-2, RL-3, ABU-1 | Fixed |
| API1 BOLA | Ids | none | Pass |
| API2 Broken Authentication | Sessions | SES-1 | Fixed |
| API3 Object Property Authorization | Bodies, responses | INP-1 | Fixed |
| API4 Resource Consumption | Bodies, connections | RL-1, DOS-1, WS-1, DB-1 | Fixed |
| API5 Function Authorization | Admin | none | Pass |
| API6 Sensitive Business Flows | Scans, key pool | RL-2 | Fixed |
| API7 SSRF | Repository URLs, endpoints | SSRF-1 | Fixed |
| API8 Misconfiguration | As A02 | HDR-1, CFG-1 | Fixed |
| API9 Inventory | Routes | CFG-1 | Fixed: generated inventory, test gate |
| API10 Unsafe Consumption | GitHub, model answers | none | Pass: statuses mapped, answers validated |
| ASVS 5.0 Level 2 | Used as the checklist for areas 1 to 11 | as above | Not a formal attestation. Items needing a deployment (TLS, host) are not verified. ASVS doesn't cover AI risks, so the LLM list does |

## Area results

| Area | Result |
|---|---|
| 1 Authentication | PASS. Real Google and GitHub sign-in NOT VERIFIED (faked in tests) |
| 2 Authorization | PASS |
| 3 Rate limits and abuse | PASS |
| 4 Input, injection, SSRF, files | PASS. There is no archive extraction anywhere, so zip-slip doesn't apply |
| 5 LLM | PASS with fakes. Behaviour of real models NOT VERIFIED |
| 6 Secrets | PASS |
| 7 Dependencies and supply chain | PASS, with exceptions |
| 8 HTTP, CORS, headers, crypto | PASS. TLS NOT VERIFIED (no deployment) |
| 9 DoS | PASS in tests. Slow-loris NOT VERIFIED: it needs the proxy settings |
| 10 Containers and sandbox | PARTLY: checks pass on a stand-in; real engines NOT VERIFIED |
| 11 Logging, audit, privacy | PASS. Alerts documented, NOT VERIFIED in production |
| 12 Dynamic testing | PASS: 68 probes on localhost (`scripts/dynamic-probes.py`), and the ZAP baseline with 0 failures on both origins. API: 66 passed, 2 warnings. Frontend: 63 passed, 5 warnings. The warnings are expected: `no-store` flagged as non-storable, `style-src 'unsafe-inline'` (CSP-1), a modern-app notice, no `Cross-Origin-Embedder-Policy` (it would block the avatar images) and `same-site` rather than `same-origin` on the API, which the frontend calls from another origin. One "big redirect" notice on the mock build's root page carries no data |
| 13 Regression tests and CI | PASS |

## Advisories checked

From the GitHub Advisory Database, 2026-11-06.

| Advisory | Affects | Fixed in | Installed | Result |
|---|---|---|---|---|
| GHSA-673q-mjm6-r5xr (`use cache` RCE) | next 16.0.0 to 16.4.0 | 16.4.1 | 16.4.2 | Fixed; `use cache` isn't used |
| GHSA-2464-fhr4-w9xw (Image Optimization RCE) | next to 16.4.0 | 16.4.1 | 16.4.2 | Fixed; optimizer now closed |
| GHSA-wq5f-xc86-pv6w, from CVE-2026-96889 (librsvg) | sharp < 0.35.5 | 0.35.5 | 0.35.5 | Fixed. A librsvg CVE reaching sharp |
| GHSA-p3m5-59mp-jv5r / CVE-2026-94482 (Server Actions DoS) | next to 16.4.0 | 16.4.1 | 16.4.2 | Fixed; no Server Actions |
| CVE-2026-64641 to 64649 (nine advisories, July) | next < 16.2.11 | 16.2.11 | 16.4.2 | Fixed; no request-derived rewrites, no custom server |
| GHSA-h694-7cp9-m8p3, GHSA-3w37-wq28-93x7, GHSA-4jqv-mc3x-m676, GHSA-39w2-rjm5-chcv, GHSA-f87g-xv8r-7p7x, GHSA-mcj8-r9mp-w47p, GHSA-cjq9-62q9-8jv4 | next < 16.3.8 | 16.3.8 | 16.4.2 | Fixed |
| GHSA-vcvr-r3jv-pc5j, GHSA-2xp9-vwfh-vxw4, GHSA-p293-qw3h-jr36 | next < 16.3.6 / 16.3.3 | those | 16.4.2 | Fixed |
| Anything newer for Next.js | | | | None published after 2026-10-22 |
| CVE-2026-54283 / GHSA-82w8-qh3p-5jfq (form limits) | starlette < 1.3.1 | 1.3.1 | 1.10.0 | Fixed; no form parsing used, `python-multipart` not installed |
| CVE-2026-48710 / GHSA-86qp-5c8j-p5mr (Host header) | starlette <= 1.0.0 | 1.0.1 | 1.10.0 | Fixed; hosts also restricted in production |
| GHSA-jp82-jpqv-5vv3, GHSA-wqp7-x3pw-xc5r, GHSA-x746-7m8f-x49c | starlette < 1.3.0 / 1.1.0 | those | 1.10.0 | Fixed |
| FastAPI | | | 0.141.1 | Nothing current |
| Authlib, 8 advisories | < 1.9.0 / 1.9.1 | 1.9.1 | 1.9.5 | **Upgraded** (DEP-1) |
| Pillow, 39 advisories | < 13.0.0 | 13.0.0 | 13.0.0 | **Upgraded** (DEP-2) |

Frontend facts: no Server Actions, no route handlers, no `use cache`, no SVG optimisation, no `dangerouslySetInnerHTML`, no markdown library (answers render as text, with no links or images). `src/proxy.ts` sets a header and authorizes nothing.

After the upgrades: pip-audit finds nothing. npm audit (production) found five DOMPurify advisories inside the code editor's prebuilt files, accepted at the time. They have been fixed since: the build puts a current DOMPurify in their place ([known-limits.md](../known-limits.md), Dependencies). Trivy: `job-gate` clean, `redis:7` clean, `postgres:16` has only the `gosu` advisories in exceptions.md.

Licences: Python packages are all permissive (MIT, BSD, Apache-2.0, PSF, one MPL-2.0). Node packages are mostly MIT, Apache-2.0 and ISC; the LGPL-3.0 entries are the optional libvips binaries of `sharp`, loaded as a library and unused now that the image optimizer is closed. Packages all come from the npm registry, and the only one with an install script is `unrs-resolver` (dev, a lint dependency). No typosquat turned up in the direct dependencies. Vendored engine source is unchanged, apart from the new `.dockerignore` and the pinned `FROM` in our own wrapper Dockerfile. Production bundles hold no server setting name and no source map.

## What the Content-Security-Policy had to allow

`script-src 'self' 'nonce-…' 'strict-dynamic'`, no `unsafe-eval` or `unsafe-inline` in production. Allowed, and why: `style-src 'unsafe-inline'` (React style attributes, the editor's runtime styles), `worker-src blob:` (editor workers), `img-src data:` and the two avatar hosts (admin screenshots, profile pictures), `font-src data:` (editor icons), and the API and its socket in `connect-src`. Every page now renders per request so it can carry a nonce: slower than static pages by the render time, and measured by the existing perf specs.

## Tests added

`backend/tests/security/` is new and runs in CI: access matrix, rate limits, headers and configuration, redaction, input and files, injection corpus (with `corpus/`: hidden unicode, fake secrets, beacons, forged markers, tool injection), sessions, audit, caps, kill switch, retention, sandbox escape. `frontend/e2e/security-headers.spec.ts`, `scripts/dynamic-probes.py`, `scripts/check-pinning.mjs`, `scripts/security-check.ps1` and its bash twin.

| Suite | Before | After |
|---|---|---|
| Backend (`pytest`) | 1183 passed, 4 skipped | 1464 passed, 5 skipped (279 of them in `tests/security`) |
| End-to-end (production build) | not run for this audit | 616 passed, 0 failed, 2 opt-in skipped |
| Contrast audit (`CV_CONTRAST_AUDIT=1`) | 0 failing | 0 failing |

Four skips were there before this audit (opt-in tests that need the real engine). The fifth, `test_a_symlink_inside_a_clone_is_never_followed`, needs a privilege Windows doesn't give by default; CI on Linux runs it.

One new test failed once along the way, and the cause was found: the gateway refuses an oversized body without reading it, so a client sees the 413 or a connection reset depending on timing. Both are a refusal, and the test now accepts both while still requiring that nothing goes upstream. The counts above are from the final code.

### Changed assertions

| Test | Change | Why |
|---|---|---|
| `test_accounts.py::test_connect_and_disconnect_keep_one_way_in` | The expected audit trail now starts with `auth.login` | Sign-ins are audited now. Stricter |
| `test_agent.py::test_every_turn_is_framed_event_by_event_and_ends_with_done` | The stream's `Cache-Control` is expected to be `no-store`, not `no-cache` | Every API answer is `no-store` now. Stricter |
| `test_fixes.py::test_chat_is_rate_limited_per_user` | The clock is pinned through `ratelimit.clock`, and "the next minute" is 61 seconds later | The limiter is a sliding window now. The same 10-then-429 is asserted |
| `test_auth.py::test_github_round_trip` | Sign-in asks for `read:user user:email`, without `repo` | TOK-1. Narrower |
| `test_scopes.py` (two tests) | `repositories` is no longer asked at sign-in, and a reconnect keeps a `repo` already granted | TOK-1 |
| `tests/conftest.py` | The rate-limit middleware and scan caps off for the general suite | A test runs faster than a person and starts many scans. Proven on, with their real values, in `tests/security`. The per-account budgets stay on everywhere |
| `test_accounts.py`, `test_account_data.py` cleanup | Say they are maintenance before deleting audit rows | The table is append-only now. No assertion changed |

No test was skipped, disabled or loosened. Environment-only skips: `test_sandbox_escape.py` when Docker is missing.

## Migrations

`0035_session_idle_and_audit_append_only`: adds `sessions.last_seen_at` and the append-only trigger on `audit_log`. The downgrade drops the trigger, its function and the column.

## New settings (names only)

`APP_ENV`, `KILL_SWITCH`, `RATE_LIMIT_ENABLED`, `RATE_LIMIT_SCALE`, `TRUSTED_PROXIES`, `SCANS_PER_USER_PER_DAY`, `SCANS_CONCURRENT_PER_USER`, `SCANS_GLOBAL_QUEUE`, `SECURITY_ENGINE_ALLOWED_EMAILS`, `RETENTION_CLONE_DAYS`, `RETENTION_LOG_DAYS`, `RETENTION_AUDIT_DAYS`, `FERNET_OLD_KEYS`.

## Behaviour changes to expect

- One scan at a time per account: adding a second repository while one scans answers 429 with a plain message. Raise `SCANS_CONCURRENT_PER_USER` if that is too strict.
- In production, Security is offered only to listed accounts and admins.
- With Redis down, sign-in and writes refuse (503). Reads go on.
- Sign-in no longer grants repository access. Someone who wants a private repository clicks "Allow private repositories", and the first pull request on a public repository asks for `public_repo`. Accounts that already granted `repo` keep it.
- A live scan can't start, and models aren't called, while the usage database is unreachable.

## Residual risks: what an attacker could still try

- **Prompt injection** that makes a model write a misleading explanation or a wrong fix. It can't run code or open a pull request, but a developer could approve a bad diff. The diff is shown in full for that reason.
- **Abuse from many addresses**: per-address budgets don't stop a botnet. Per-account budgets and a proxy-level limit help.
- **Fake accounts**: GitHub and Google accounts are free, so usage budgets are per account, not per person. Keep the shared keys' own spending caps on.
- **DNS rebinding** of a provider host between the check and the connection (the operator sets the base URL, so this needs a compromised provider or DNS).
- **A container or kernel escape** from the sandbox.
- **A compromised dependency**: pins and hashes stop silent changes, not a malicious release you accept.
- **A compromised operator machine or GitHub account**: everything here assumes those hold.
- **Sessions** stolen from a user's own browser, by an extension for example.

## What was not verified

- Real model behaviour; real provider requests.
- Real OAuth sign-in with GitHub and Google. That includes what GitHub really does when a returning user signs in with fewer scopes: the code handles both a narrower token and an unchanged one, against a fake.
- A clone of a renamed repository. One real clone of this repository (private, with a token) passed through the hardened path, but with `http.followRedirects=false` a renamed repository now fails with the existing "may be renamed" message until it is re-added.
- The security engine's own image, and the job gate end to end.
- TLS, HSTS in a browser, the reverse proxy, the firewall, backups.
- Slow-loris handling (it depends on the proxy).
- Load: limits are tested for correctness, not under production traffic.
- OWASP ASVS item by item: it was the checklist, not a formal attestation.
