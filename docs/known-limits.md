# Known limits

What CodeVision.ai does not do, or does only partly. Each item says where it shows in the product and what would
change it.

## Analysis

- **The AI code review is not exhaustive and not exactly repeatable.** It is a model's reading of the most important
  files (`REVIEW_MAX_FILES`, 12 by default, a few per request), under a per-scan token budget. Two scans of the same
  commit can report different findings: the model is sampled, a busy or rate-limited provider hands the batch to the
  next one in the chain (a different model), and the engine skips tests and similar files on its own rules. Every such
  finding is tier **AI suggestion**, and a scan that skipped or failed files says so (the report's **Not reviewed**
  section). An incremental scan reviews only changed files and carries the rest over.
- **The deterministic rules cover a few patterns only.** 28 rules for JavaScript/TypeScript and Python
  ([rules.md](rules.md)). No hit is not a clean result. On the three repositories checked so far every hit was a true
  positive (19 of 19), and they still miss real issues there (reflected XSS in DSVW, for example). Other languages get
  no rules.
- **A scan where only the rules ran is not an analysis.** It is labelled **Rules only** everywhere, has no counts or
  health score.
- **The security engine is expensive.** Its first request is about 54,000 tokens (instructions and tool definitions),
  so it needs a provider that takes large requests and calls tools, and a scan uses many tokens; free tiers often run
  out part-way (the stage then says *partial* and keeps what it found). Each scan offers **Code Review only** or
  **Code Review + Security**, and `SECURITY_ENGINE_ENABLED=false` turns the engine off for every scan.
- **The security engine's sandbox can reach the internet.** The engine starts its own container and needs Docker's default network to talk to it, so that
  container has outbound access and two extra network capabilities. It holds only a masked copy of the source and no key, is limited in CPU, memory and
  time, and is removed after the scan. On a Linux host, `SECURITY_SANDBOX_NETWORK` can put it on an internal network
  ([engines/strix/README.md](../engines/strix/README.md)).
- **On a public server the security engine is for approved accounts.** With an https address (or `APP_ENV=production`) it runs only for the accounts in
  `SECURITY_ENGINE_ALLOWED_EMAILS` and the admins. On your own machine anyone who signs in can use it.
- **The built-in analysis is a lighter review.** When an engine's container can't run (no Docker, the security engine
  not installed, an endpoint too small for it), that stage asks the model directly about a few of the most important
  files (12 for the review, 10 for security) instead of failing. It has no tools, no sandbox and no proof of concept, so
  its findings are AI suggestions only and it misses what needs following code across many files. The logs say when it
  was used, and its findings show **built-in** (the finding's details and the Security Center's Engine column).
- **A suggested fix is checked against the code, not proven.** A change that rewrites the flagged line but keeps the
  expression the finding names is refused, and a rule that matched the flagged lines is re-run on the patched copy. Both
  are pattern checks: a finding no rule matches and whose wording names no expression on its lines is checked only by the
  safety checks, and a change can still be wrong in ways no pattern sees. A guard added above the flagged line is allowed.
- **Some findings can't be fixed in one file.** A key read by browser code, a problem that spans the build configuration
  or several files: the panel says **Needs a broader change** and shows a short plan and the files involved instead of a
  diff. The rules decide this for browser code reading a secret-named variable; for other findings it is the review
  engine's assessment (labelled so) and can be wrong either way. CodeVision does not carry the plan out.
- **A merged fix is not a resolved finding.** After a merge the finding shows **Merged, not verified yet** until a
  re-check, or **Fix merged, finding still present** when a re-check or a later scan still finds it. The rules re-check
  it automatically only when a rule speaks for the finding; a model finding needs Re-check (which runs the review engine)
  or a re-scan.
- **Validated means a proof ran in the sandbox**, nothing more: a finding without a proof of concept is not proven
  false, and a validated one is proven only for the code that was scanned.

## The engine (Lead, Workers, coverage)

- **The engine is one engine with three Workers.** The UI shows one "CodeVision Engine" and the mode (Cloud / Hybrid /
  Local); inside, a Lead schedules the reviewer (line-by-line review), the attacker (sandboxed proof-of-concept testing)
  and the auditor (build-then-audit-offline), and a Verifier merges their findings. The architecture, events, coverage
  map, model gateway, sandbox policy and threat-model format are in [engine-architecture.md](engine-architecture.md).
- **The auditor and the attacker need Docker.** The attacker runs an engine in a sandbox; the auditor builds the project
  in a container, then audits it offline. **Hosted platforms without Docker cannot run them live**: they report
  "unavailable: sandbox not available" and the deterministic rules still run (nothing is faked). The reviewer falls back
  to the built-in review without Docker (`BUILTIN_ANALYSIS`). The **auditor is off by default** (`ENGINE_AUDITOR_ENABLED`);
  it needs a build, and its build phase is the only place a container is given network (turn it off with
  `ENGINE_AUDITOR_BUILD=false`, which audits the plain, uncompiled checkout).
- **Without Docker there is no security scan, and nothing stands in for one.** On a host without Docker the security
  engine, and any worker that needs the sandbox, is unavailable and says so on the scan. There is no pre-scanned
  fallback and no sample result: you see your own scan or none.
- **The hosted OSS Scanner service is not used.** The auditor is CodeVision's own implementation of the
  build-then-audit-offline idea, built on the vendored oss-scanner build harness and threat-model format; Anthropic's
  hosted scanner (its agents, prompts and models) is not part of that repository and is not reproduced, used, contacted
  or affiliated with CodeVision ([engines/oss-scanner/VENDORED.md](../engines/oss-scanner/VENDORED.md)).
- **Coverage is never overstated.** The coverage map (`GET /scans/{id}/engine`, the report) lists every file and line
  range a Worker examined, out of what it planned, with excluded paths (vendored, generated, lock, binary, build output)
  and parts not reached named with the reason. A Worker that failed or was unavailable contributes its planned files as
  "not covered", never as examined. The reviewer's examined lines are the files it reviewed; the auditor's are the files
  it opened — so an auditor that only reported findings without opening files shows low coverage honestly.
- **The auditor's findings are AI suggestions.** It keeps the reproducer the model proposes, but it does not re-run that
  reproducer to prove exploitation, so an auditor finding is never labelled **Validated** on its own (a rule that
  matches it still only adds "Confirmed by rule", never a tier). **Validated** stays reserved for the attacker, whose
  own recorded history shows a proof of concept that ran in its sandbox and exited cleanly (Rule 4). Upgrading a
  free-form reproducer to Validated by its exit code alone would wrongly claim proof, so it is not done.
- **No accuracy claim beyond the fixtures.** The benchmark ([engine-benchmark.md](engine-benchmark.md)) measures recall,
  false positives, time and coverage against the seeded-bug fixtures only. The default run uses fake model servers and
  tests the pipeline, not model quality. The deterministic layer is held to an acceptance gate (every planted bug in its
  covered classes, zero false positives on the clean files); nothing in the product or the docs states a general accuracy.

## The cloud provider

Checked against the vendor's public documentation and two tiny live requests on 2026-11-05.

- **It is not approved for private code.** Its privacy policy lists prompts among the personal data it holds and names training
  and refining its models among the purposes, gives no retention period for prompts, and the FAQ says zero-retention terms are
  arranged case by case. So `PRIVATE_OK` stays false and a private repository in Cloud mode gets a plain refusal.
- **A private repository in Cloud mode now needs an approved provider, whichever providers are configured.** This is stricter
  than before: providers that aren't marked `PRIVATE_OK` no longer see private code in Cloud mode.
- **Attached files are capped per turn.** Half of `AGENT_TURN_INPUT_TOKENS`, and at most 5 files. What's left out is said.
- **A lane's stop is checked before a call.** A call already running finishes, and the stop line sits below the share to allow for
  that. Two processes starting a call in the same instant can each pass the check.
- **Provider health is per process.** Error counts and latency on the admin panel start from zero when the server restarts and
  don't include a separate `python -m app.worker`. The lane totals come from the database and are complete.
- **Output tokens are not paced.** The pace covers requests at once, requests per minute and input tokens per minute. A burst of
  long answers can reach the output limit; that comes back as a 429, which is handled.
- **Only the first tool call of an answer runs.** The assistant takes one step at a time, so the model asks again for the next.
- **The reasoning room is an estimate.** Reasoning counts against the answer's limit, so a few thousand tokens are added for higher
  efforts (`reasoning_room` in `app/profiles.py`).
- **The engine container's findings are not schema-checked by the endpoint.** Only the built-in analysis asks for a JSON schema.
  The containers keep their own formats, which are validated here as before.
- **Confirmed live:** streaming (a final chunk with empty `choices` carries `usage`), JSON-schema output, tool calls (`tool_choice`
  required, `content` an empty string beside `tool_calls`), and `prompt_tokens_details.cached_tokens` and
  `completion_tokens_details.reasoning_tokens` in `usage`. Cached tokens were 0 on one request and 9 on another, so the field is real;
  no saving has been measured. No rate-limit headers came back, so the pace can't read them and relies on the published limits.
- **Most of the benchmark's misses were files it never read.** The built-in analysis reads a capped list of files (12 for review, 10
  for security), and the seeded fixtures have more. On the fixtures, the live review found 8 of the 10 planted bugs in the files it
  read, missing a hard-coded secret in `python/secret.py` and weak crypto in `javascript/weakcrypto.js`; the live security pass found
  all 8 in the files it read. This describes these fixtures only and is no accuracy claim. A scan of a larger repository leaves
  files out the same way, and says which.
- **Tool calls can use up a message's steps.** The model reaches for tools readily, so on the last allowed step it is told to answer
  and may not call another (`tool_choice` none). That answer can be partial, and it says what it didn't get to.
- **A short answer may not stream visibly.** The 4 chunks of one tiny answer all arrived at once, after about 1.6 s.
- **Not measured yet:** reasoning at low and high effort. The live requests ran at instant, which reported 0 reasoning tokens.

- **The assistant has no fallback.** `AGENT_PROVIDERS` names the primary provider alone, so when it is out, the assistant says so
  instead of moving to another provider.
- **Two testing gateways sit behind it for scans.** They are only tried when the primary can't answer, see public repositories only
  and have no allowance of their own, so a scan that has used up its lane can go on through them. They have no pace or effort settings.

## Model providers and privacy

- **Anthropic serves only the features that ask the model directly.** It is reached through Anthropic's own Messages API, so
  it answers the assistant, fixes, explanations, chat, re-checks and the built-in review, but not the review engine's
  container or the security engine, which speak the OpenAI format: those need one of the other providers. Thinking can't be
  turned off on its current model, so each answer may use more output tokens than the same request elsewhere (counted
  against the budgets like any other). Where to get keys and how to rank providers: [api-keys.md](api-keys.md).

- **Free tiers are small.** Request-size caps, tokens per minute and per day, and per-process token budgets
  (`LLM_<NAME>_TOKEN_BUDGET`) all apply. When every provider is busy or out of quota the stage stops and says why;
  nothing is shown as clean.
- **Key pools spread load, not entitlement.** `LLM_<NAME>_KEYS` gives a provider several keys, each resting on its own
  after a 429, quota error, timeout or outage; a rejected key is not used again until the server restarts. Use keys you are entitled to (your own account, your team's, or paid/credit plans). Several free accounts of the
  same provider created to get around its limits can violate that provider's terms and can get all of them blocked, so
  prefer spreading across different providers, using paid credits, or a local/rented model server.
- **When every key is resting,** the AI features say "AI unavailable until <time> (first key available again)", in your own time zone, and
  the deterministic rules still run. Cooldowns, dead keys, budgets and per-key counters live in each process's memory:
  a restart clears them, and the API and the worker each keep their own.
- **The assistant has its own lane** (`AGENT_PROVIDERS`, `AGENT_<NAME>_KEYS`, a daily budget). On a key scans use too,
  it stops at the scans' reserve, so it can't use up what scans need.
- **Provider roles:** a blank `LLM_<NAME>_ROLES` means the provider serves **both** review and security. List
  `review` only to keep a small provider out of the security engine. `python -m app.check_providers` prints the roles
  each provider really serves.
- **Private code goes only to providers allowed to see it.** A provider marked `PUBLIC_ONLY` (NVIDIA by default, until
  its data terms are confirmed) is asked about public repositories only. Secrets are masked before any text reaches a
  model, and pasted repositories are cloned without a token.
- **Local mode is only as good as the local model.** It needs a model server running next to CodeVision. A small local model
  reviews less well, can be far slower than a cloud one, and its findings stay AI suggestions. The security engine needs
  ~54,000-token requests and tool calls: with a smaller context the app says "The security engine needs a larger local model
  context" and offers Code Review only, never a quiet downgrade. The review engine's container never calls a model itself:
  its batch gateway, in the worker, calls the local model at its own address, and the container reaches that gateway through
  the job gate (`host.docker.internal`: Docker Desktop forwards it to this machine; on Linux set `ENGINE_GATEWAY_BIND` to the
  Docker bridge address). The automated tests use a fake local server, not a real model.
- **A local model's context is only known if something says so.** Many servers don't report it. Without
  `LLM_LOCAL_CONTEXT_TOKENS` CodeVision assumes a small one: scans use the built-in analysis and small requests, and the security
  engine stays off, even on a model that could take more.
- **"Can it run tools?" is known only after Test connection.** Until then a model is treated as able to; a model that can't then
  fails the review engine's stage with its reason. The answer is kept for 7 days, per model.
- **The local model runs one request at a time, per process.** `LLM_LOCAL_MAX_CONCURRENCY` is counted in each process: a separate
  worker and the API each have their own count.
- **Hybrid's verifier is a second opinion, in Hybrid only.** It looks at the 5 most severe AI suggestions of a scan, from an excerpt
  alone, within `LLM_HYBRID_CLOUD_MAX_TOKENS` for the whole scan. Its verdict is kept with the finding and its counts are shown on the
  scan, but no screen shows the verdict per finding yet, and it changes no tier. Cloud and Local scans don't run it.
- **A short file can't go to the cloud in Hybrid.** An excerpt is at most half the file, so a file too short for that gets no
  second look and no fix proposal, and the app says why.
- **Hybrid's cloud steps on a private repository need your permission.** Without "Allow cloud steps for private code" it has no
  verifier and no fix proposals: it reads and answers locally only.
- **A held scan waits for you.** A scan waiting for the local model doesn't resume by itself once the model is back: Retry starts it
  from the top, and what the stopped run had stored is cleared first. The tokens it spent stay counted. While it waits, no other scan
  of that repository can start.
- **"Private-OK" is a configuration claim.** Hybrid sends masked, size-capped excerpts of a private repository to a cloud
  provider only when the server marks it `PRIVATE_OK`; checking that provider's data terms is the operator's job.

## GitHub

- **A revoked token is only noticed when GitHub is asked.** Settings asks once when it opens (cached for a minute) and
  shows **Reconnect needed**; other screens notice on their next GitHub call. GitHub's answer is the same
  ("Bad credentials") whether the token was revoked by the user, revoked by GitHub, or pushed out by newer tokens, so
  CodeVision cannot say which. GitHub documents that it keeps at most ten OAuth tokens per user, app and scope set and
  revokes the oldest beyond that, so frequent sign-ins (for example to two CodeVision accounts with the same GitHub
  account) can revoke an older token. The server log records each rejection with GitHub's message, request id and the
  scope headers, never the token.
- **Accounts created before sign-in methods were linked can be duplicates.** New sign-ins join the account that has the
  same *verified* email, and Connect GitHub refuses a GitHub account that already signs in to another CodeVision account.
  Two accounts made earlier (for example one with GitHub, one with Google that connected GitHub) stay separate until an
  administrator merges them with `python -m app.merge_accounts` (dry run first). Accounts whose emails differ are never
  joined automatically.
- **Public data keeps working with a dead token** (adding and previewing a public repository, cloning it); private
  repositories, fix pull requests, Refresh and Undo need a working connection.
- **The source control view keeps one working copy per repository, for the branch on screen.** Switching branches is
  refused while it holds changes. It commits only to a new `codevision/fix-*` branch from the default branch's head; a
  file that changed on GitHub since the scan stops the commit (`file_changed`) rather than merging. At most 50 files.
  CodeVision never writes a GitHub Actions workflow (it doesn't ask for the `workflow` permission).
- **The pull requests panel shows the 30 most recently updated open pull requests and the 10 most recently closed.**
  Older ones are on GitHub. A pull request's files stop at 300, and a file's diff at 20,000 characters (it says so).
  It is read-only: no merge, approve, request changes or close.
- **Line history follows the selected lines through each commit's diff,** renumbering them for lines added or removed
  above. A line moved by a larger rewrite (or a rename) may be followed approximately or not at all; the history stops at
  a rename, at a commit GitHub sends no diff for, and after 15 commits, and says which. Blame is GitHub's own, at the
  scanned commit; edits not yet committed are not in it.
- **Each scanned branch keeps its own clone** so switching shows it at once; a repository with many scanned branches uses
  that much more disk. A branch whose files are no longer kept is offered for scanning again.
- **Review comments go only on lines a pull request adds or changes** (from its diff); a finding elsewhere is listed and
  skipped. The finding's line is the scanned commit's: if the pull request moved the code, the finding may be skipped.
- **Code scanning on a private repository needs GitHub Advanced Security** (GitHub's rule). Without it the upload is
  refused and nothing is recorded. Only open findings are uploaded; dismissing an alert happens on GitHub.
- **Mock mode shows samples for all of these** (labelled Sample); nothing is written to GitHub.

## Chat assistant (Beta)

- **Answer quality depends on the configured models.** The assistant's plans, edits and answers are only as good as the
  model endpoints the server has (and the privacy mode allows): a small or free model plans worse, fixes fewer findings and
  drops more edits at the checks. `LLM_<NAME>_CAPABILITY` makes the one-shot fix try the strongest allowed endpoint first;
  it never widens what the privacy mode allows.
- **It is a Beta, bounded on purpose.** A message gets at most 6 model steps (20 in Full auto), a session a small token
  budget (30,000 by default) and at most 3 pull requests (up to 10 if you raise it); free model tiers often run out sooner,
  and the assistant then stops and says so. Its answers are a model's reading of the code: check them.
- **It can't do everything a person can.** There is no merge, no shell, no network access of its own, no reading outside the
  scanned copy and no settings change, in any mode. Pull requests go only through CodeVision's approve flow onto
  `codevision/fix-*` branches; undo is always yours to approve.
- **Auto modes are opt-in and capped.** Every session starts in Manual. Assisted and Full auto need a confirmation each
  session, and can be forbidden per user (Settings → Analysis) or for the whole server (`AGENT_AUTO_APPROVE_ENABLED=false`,
  the production example's setting).
- **No mode opens a pull request without your click.** Full auto plans, builds, checks and prepares fixes and change sets by
  itself and works through a fix-all plan, but each prepared pull request waits as a one-click "Approve and open pull
  request" card; the session's pull-request cap limits how many it prepares. The server enforces it: opening a pull request
  needs an approval record that only your click creates, for exactly that fix's diff or that change set's accepted hunks,
  used once and expiring after 15 minutes. If a change set's hunks change after you approve, approve it again.
- **A silent model endpoint costs up to 30 seconds.** The assistant says it is still waiting every few seconds, then
  skips the endpoint for the next one. If the connection to the app drops mid-answer, the answer is still saved: the panel
  reads it back (Reload conversation), and a reload of the page restores the session for that browser tab.
- **Local mode needs a model server you run.** Without one, Local says it needs a local model. With one that stops, the picker says
  "Local model not responding", and a Local session says so too, instead of falling back to the cloud.
- **A local model without tools only chats.** The assistant says "This local model can't run tools; answering without them" and
  answers from the repository's file list, without reading files, proposing fixes or remembering the conversation's earlier turns.
- **One approval per change set.** "Fix everything high and above" (or "fix this file") builds ONE change set: one edit per
  finding, each checked, reviewed per hunk, and approved once, in every approval mode, before anything reaches GitHub; then
  one branch, one commit per finding and one pull request. Undo removes that whole pull request (every fix in it goes
  together). An edit that fails its checks is dropped and listed with the reason, a finding that needs a broader change is
  skipped with the plan, and a change set touches at most 25 files: the rest is listed for a second run.
- **A change set is verified by the rules, not by tests.** CodeVision has no sandbox test runner for a repository's own
  tests yet, so an edit says "Rule X no longer matches the patched copy" where a rule speaks for its finding, and "Not
  verified, because ..." otherwise; "tests passed" is never claimed. Rejecting part of an edit makes it "Not verified".
- **Each edit is made against the scanned copy.** The pull request is built from the files at the default branch's head; a
  file that changed there since the scan stops the approval before anything is written ("Update to latest", then ask again).
  The in-editor preview places hunks by their text, so it shows nothing for a file you edited locally since.
- **Repository text is data, but models can still be misled.** Instructions hidden in code can't add tools, widen
  arguments or change the approval mode, but they can make an answer wrong; the approval cards show exactly what will run.

- **Effort only divides what the server allows.** Fast halves the session's token budget and step cap; Thorough may use the
  server's whole budget and the Full auto step cap. Neither goes above `AGENT_TOKEN_BUDGET` or `AGENT_MAX_STEPS_FULL_AUTO`,
  and neither changes which model answers. Changing the privacy mode or the effort starts a new conversation.
- **History keeps conversations, not drafts.** A conversation shows in History once it has a message. Deleting one is
  permanent, except that a conversation which opened a pull request is kept so the pull request can still be undone from it.
  Reopening a closed conversation opens it again in Manual and may close your oldest open one (`AGENT_MAX_OPEN_SESSIONS`).
- **Mentions are references, not uploads.** A mentioned file, folder, finding, symbol, branch or pull request is sent as its
  name or path (masked); the assistant reads the scanned copy itself. A selection is sent as the selected text, masked.
- **Dictation is the browser's.** The microphone button shows only where the browser has speech recognition (Chromium-based
  browsers); the browser asks for the microphone, and some browsers send the audio to their own speech service. CodeVision
  records and stores nothing.
- **Apply to editor puts code where the cursor is.** A code block from an answer replaces the selected lines, or goes after
  the cursor's line, in the open file as an unsaved edit. It is not checked like a suggested fix: review it, then save and
  commit it in Source Control, where a pull request still needs your approval.
- **Hybrid and Local need a local model server.** Without one configured they can't be chosen and say "Needs a local model",
  with a link to how to connect one; one that is configured but down says "Local model not responding" and can't be chosen until it
  answers. The state is checked when a dialog opens and on "Check again", remembered 15 seconds per process.
## Keeping up with GitHub

- **The workspace follows the branch head, with a delay of one poll.** While a tab is visible, the API asks GitHub for the head
  every `HEAD_POLL_SECONDS` (default 4 s, jittered, ETag-conditional) and the workbench moves to a new commit by itself, with no scan.
  So a merge shows up within about one poll plus the time to fetch it, not instantly. Freshness, the watcher and its rate-limit wait
  are kept in each API process's memory: with more than one API process each would poll.
- **A move to a new commit is a fresh shallow clone, not a patch.** The server's copy is replaced as a whole (`.git` is never kept),
  so the time from GitHub's change to the screen is dominated by that clone and grows with the repository. There is a brief moment
  while the folder is swapped when a file read can fail and the screen retries on the next sync. Nothing is moved while a scan runs;
  the scan's end brings the screen to its commit.
- **Timings: what is measured and what is not.** Detection: a change on GitHub is noticed within one poll, 4 s by default with up
  to 20 % jitter (so at most 4.8 s), and slower when the rate limit is nearly used. Applying it: with the simulated network time
  removed, the app's own work from the event to the new commit on screen is asserted under 300 ms (mock mode, every test run). On a
  live server the path adds the server's shallow clone and the reads, and **that was not measured**: the live check was not run, so
  the 300 ms target for the whole path is unverified, and it will not hold for a large repository, because the move is a fresh clone.
- **Webhooks are a future option for a deployed app only.** They need a public URL, which a laptop does not have, and no new GitHub
  scope or webhook is added: polling is the design here.
- **Pinned is this tab's choice, not a frozen copy.** A pinned tab keeps what it has loaded and never moves by itself, but files it
  opens later are read from the server's copy, which a tab that follows may have moved on. Pinning a commit that is not the branch
  head is not offered: "Pin this commit" keeps the view where it is.
- **Findings come from the last scan.** After a move to a new commit they stay the latest scan's, marked "From an earlier commit"
  where their file changed since. No scan starts by itself (it costs model tokens): "Update to latest" is still the way to re-review.
- **A renamed or removed file with unsaved edits is kept, not merged.** CodeVision never merges your edits with GitHub's text: it
  asks (Reload, Keep mine, Compare), and Source Control says its base changed and keeps every edit.
- **Burst checks run on the server.** After a CodeVision action that can change GitHub the head is checked at once and again at 2, 4
  and 8 seconds (not at 1 s), then the normal pace.
- **"Update to latest" doesn't re-run the security engine.** It reviews only the changed files and carries the security
  findings of the scan it builds on over, labelled so: in a changed file only a finding a rule corroborated is re-checked; the
  others say they weren't. A full scan (Re-scan → Full) runs the security engine again. Nothing is marked Resolved by an
  update or a merge, only by a re-check.
- **"Includes fix PR #n" is read from the commits.** A fix pull request counts when a new commit's message names it (GitHub's
  merge and squash messages do) or its recorded merge commit is among them; a rebase-merge that rewrote both can miss it.

## Usage limits

- **Every account is on the free beta, with token limits per lane.** Code review and security (scans, explanations, fixes,
  re-checks, chat about code) and the assistant each have a rolling 5-hour and a rolling 7-day limit
  (`USAGE_LIMIT_<LANE>_<5H|7D>`; an admin can set others per account). There is no billing and nothing to buy.
- **A limit can end one call over.** Each model call is checked, and held, before it starts; a call already running when
  the limit is reached finishes, so a window can end at most one call above its limit. A used-up lane makes no model
  calls until it resets ("It resets at HH:MM", your time); the deterministic rules still run.
- **Counts are what the endpoints report.** Tokens are counted from each answer's usage, the same numbers as the per-day
  chart; an answer without usage is counted from the size of the request and the answer. A process that dies mid-call
  leaves its reservation counting for up to 30 minutes.
- **The limits count from this version on.** Tokens spent before migration 0027 are in the per-day chart only (it keeps
  days, not times), so an account starts with its whole limits left and "nothing used yet".
- **Rolling windows reset gradually.** "Resets at" is when a used-up window is under its limit again (or, when it isn't
  used up, when its oldest tokens leave it), not a fixed daily or weekly time.
## Feedback

- **Email needs SMTP.** Without `SMTP_HOST` and `SMTP_FROM` feedback is stored and shown in the admin panel only; the form
  says there is no confirmation email, and admins are told why. With SMTP, the worker sends the admin a notification and the
  sender a confirmation (three retries over about two and a half minutes); a send that still fails is marked failed on the
  report. The mail queue is taken before the next scan, but a worker busy with a long scan sends after it.
- **What is sent is masked, not reviewed.** Secrets, bearer tokens, JWTs and cookie or password values in the text and the
  diagnostics are replaced by dots by pattern; something secret that matches no pattern is stored as written. Diagnostics are
  a fixed set of fields (app version, browser, page path, time, recent error messages and request ids), never a query string.
- **Screenshots are re-encoded.** PNG, JPEG or WebP only, at most two of 5 MB each; the server re-encodes them, dropping their
  metadata, and keeps them in the database. They are never emailed.
- **At most five reports an hour per account.**
## Accounts and sharing

- **No SSO, organisations or roles yet, apart from the admin list.** Sign-in is GitHub or Google OAuth; every account sees only its
  own repositories, scans and reports. There is no team workspace and no shared findings. Accounts whose verified email is
  in `ADMIN_EMAILS` can open `/admin`: feedback, accounts (with usage and limit overrides) and the audit log. They can't
  see anyone's repositories, code, findings, tokens or sessions there. Changing the list needs a restart of the API.
- **The admin panel audits changes and opened reports, not every list it shows.** Status changes, notes, replies, limit
  overrides and each report an admin opens are written to the audit log; browsing the lists is not.

## Repositories added before the demo features were removed

- **They are ordinary repositories now.** A repository a demo project created is a real repository in your GitHub
  account, and one a sample added is a normal entry in your list: both stay, and removing either from CodeVision doesn't
  delete anything on GitHub. One that was never scanned here has no files in the workspace until you scan it.

## Guided tour

- **The tour points; it doesn't act.** It opens the Add repository dialog and pages to show where things are, but adds,
  scans, explains and approves nothing. It uses your own repositories; until one has been scanned, the steps that need
  findings (findings, Explain, Suggest fix, Approve) say where they appear instead of outlining them.

## Legal and data

- **The legal pages have not been reviewed by a lawyer.** Terms, Privacy, Acceptable Use and Security
  describe what the software does, checked against the code, and name the project's GitHub issues page as the contact.
  They make no claim of legal review or compliance. If you run CodeVision.ai for other people, have them reviewed for your
  situation. Changing the Terms means bumping `TERMS_VERSION` in both places so everyone accepts the new version.
- **Deleting an account does not reach GitHub or backups.** Branches and pull requests CodeVision opened stay on
  GitHub, and the GitHub authorisation stays listed in the user's GitHub settings until they revoke it. A database backup
  taken before the deletion still holds the data until it expires (no backup schedule is set up yet). One audit row with
  counts only is kept.
- **Scan consent is a declaration.** "I own this code or have permission to scan it" is recorded, not verified.

## Accessibility

- **Colour contrast:** every text colour reaches 4.5:1 on every surface and on its own badge tint in both themes, with and
  without Increase contrast, and the axe audit finds no failing element at Glass 0, 40 and 100 %
  ([contrast-audit.md](contrast-audit.md)). axe still lists text over translucent or blurred surfaces as "needs review"; the
  contrast model covers those. The command palette's text field shows focus with its caret, not a ring.
- **The system font is Apple's only on Apple devices.** SF Pro and SF Mono are never bundled; Windows, Linux and Android show
  Inter and JetBrains Mono, so the type looks slightly different there.
- **Increase contrast needs the browser to report it.** Safari and Chromium on macOS report `prefers-contrast: more`; browsers
  that don't can't tell CodeVision. Windows high-contrast themes are handled as forced colours instead.
- **Hit areas are invisible.** Icon buttons keep their visible size; the 28 px (desktop) and 44 px (below 640 px) targets come
  from an invisible area around them. Where two icon buttons sit close on a phone their areas may touch.
- **Text scaling is by the browser's font size.** Text sizes are in rem, so the browser's font-size setting enlarges them;
  spacing and control heights stay in px, so very large settings make some rows tighter (no clipping or sideways scroll at a
  20 px default and at 200 % zoom on the main screens).

## Security audit

The findings, residual risks and what was not verified are in [security/audit-report.md](security/audit-report.md).

## Dependencies

- **The code editor's HTML sanitizer is replaced when the app is built.** monaco-editor carries its own copy of DOMPurify
  inside its prebuilt files, and its newest release (0.58.0) still carries 3.4.17, which has a high advisory
  (GHSA-hrxw-jjj6-2g2j, fixed in 3.5.0). `frontend/scripts/copy-monaco.mjs` puts the installed `dompurify` package (the
  version in `overrides` in `frontend/package.json`) in its place, so what `npm audit` checks is what the browser runs. If a
  new monaco-editor release is built differently, the script stops the build instead of serving the old copy: look at the new
  build, then adjust the script, or drop both once Monaco carries a fixed version.
- **Dev-only advisories are reported, not gated.** Advisories in build and test tooling never ship to the browser or the server; CI prints them as a warning.

## Editor workbench

- **Some keys can't be shortcuts in a browser.** The browser keeps `Ctrl/⌘ + T`, `N`, `W`, `Shift + T`, `Shift + N`, `Q`, `Ctrl + Tab`, `Ctrl + Shift + Tab` and `Ctrl/⌘ + 1`–`9` for itself, so a web page never receives them. CodeVision uses `Ctrl/⌘ + Alt + T` (symbols in the repository), `Alt + 1`–`3` (editor groups), `Alt + W` (close tab) and `Alt + ]` / `Alt + [` (tabs) instead. The shortcuts editor explains this when you try one of them, and `Escape`, `Enter` and `Tab` on their own can't be bound because dialogs and fields need them.
- **The layout is saved per account.** The top bar's toggles, Customize layout (sides, maximised bottom panel, presets) and a
  panel dragged shut are account settings (`workbench.layout.*`), so another device shows the same layout on its next load.
  Moving a panel to the other side lays the panel group out anew, so panel widths go back to their defaults (open files and
  tabs stay). At phone width the side panels are drawers over the editor: opening one there is not saved as your layout.
- **The assistant's shortcuts use Ctrl/⌘ + Alt.** Ctrl+L, Ctrl+N and Ctrl+H are kept by the browser, so focus the input is
  Ctrl+Alt+A, a new conversation Ctrl+Alt+N, History Ctrl+Alt+Y and Customize layout Ctrl+Alt+L. The shortcuts page lists every
  command in sections (Recommended, Navigation, Editor, Assistant, Panels, Review) and says which browser keys it can't use.
- **Search looks at the scanned copy, not at GitHub.** It shows the branch and commit it searched. It returns at most 2,000 matches, skips files over 512 KB, binary files and vendored or minified files (and says how many), and stops after 5 seconds. A regular expression that takes too long (such as `(a+)+$`) is stopped and the answer says so; shorten the pattern or narrow it with an include glob.
- **Symbols are found with line patterns, not a full parser.** Python, JavaScript/TypeScript, Go and Java only; unusual formatting (a declaration split over several lines, code generated into strings) can be missed or mis-nested. Other languages show "No symbols found". The repository index is built the first time it is asked for, cached per commit, and holds at most 50,000 symbols.
- **Open in VS Code needs a local clone.** The `vscode://` link opens a folder on your computer, so it needs the path of your own clone (set once per repository in Settings → Git, never sent to GitHub). Without it the menu says so instead of guessing. The github.dev and GitHub links need nothing.
- **Compare with another commit reads GitHub on demand** with your own connection, so it needs GitHub to be reachable and the commit to be on the repository.
- **The split editor keeps three groups at most.** On a phone the groups stack instead of sitting side by side.
- **Layout, settings and shortcuts are per account.** They sync across devices, so a change on one device shows up on the next load of another.
- **"AI unavailable until HH:MM" is the server's best estimate.** It is when the first resting key is due back, rounded up to the minute and shown in your time zone; a key can be rejected again after it returns.
- **The untrusted-code notice is remembered per repository** in the account's settings. Once dismissed, its banner doesn't come back, but the status bar's Sandbox item opens the same text at any time.

## Glass

- **The light theme's glass is restrained.** White is already the lightest surface and the text colours just reach WCAG AA on
  it, so translucency can only darken a surface: the light theme keeps higher minimum opacities and white-ish glows.
- **Docked panels are translucent without a blur.** Nothing moves behind them, so a blur would look the same and cost a re-blur
  on every repaint; only dialogs and popovers blur. Content cards are never glass.
- **The scroll edge needs scroll-driven animations for its exact fade.** Browsers without `animation-timeline: scroll()` get the
  same fade switched on by an IntersectionObserver once content is under the bar, rather than following the scroll.
- **No view transitions between pages.** React's `<ViewTransition>` needs React 19.3; pages fade in with a 4 px rise instead.
- **Not every selector slides.** The tab lists share one sliding indicator; the Security Center's status filter and the
  settings segmented controls switch in place.
- **axe can't measure text on glass.** Over a translucent or blurred surface axe reports "needs review" rather than a ratio; the
  contrast model (`frontend/scripts/glass-contrast.mts`, enforced by `npm run check`) covers those with a worst-case backdrop.
- **Monaco's own context menu stays solid.** Monaco draws it inside its own shadow DOM, where our glass classes can't reach.
- **Reduced transparency is read from the OS until you choose.** Browsers that don't report `prefers-reduced-transparency` can't
  tell CodeVision about it; choose 0 % in Settings → Appearance for solid surfaces.

## Times

- **Times are shown in your browser's time zone; the API and the database keep UTC.** Exports (CSV, JSON, SARIF, PDF), the
  data export and the audit log stay in UTC with the offset written (`Z` or `+00:00`, or "UTC"); error details show your
  local time with its offset, so they can be matched with server logs.
- **The Usage page counts per UTC day.** Scans and model tokens are counted per calendar day in UTC (tokens are stored
  that way), so a day's bar there can start a few hours before or after your midnight. The page says so under the charts.

## Running it

- **Scans run inside the API by default.** The API starts a worker thread and runs any scan no worker took within
  5 seconds itself, so `python -m app.worker` is optional. Restarting the API (`--reload` after an edit, Ctrl+C) stops
  the scan it was running; that scan is marked failed ("Interrupted by a server restart") and has to be re-scanned. A
  separate worker process keeps its scans through API restarts. Worker registrations are checked by process id on this
  machine only: a worker on another machine that died keeps its scan "running" until its registration expires
  (about 7 minutes).
- **Some caches are per process** (the Paste preview, the GitHub connection check). Running more than one API process
  needs them moved to Redis.
- **Counts in History, stored reports and notifications are as of when they were made.** History shows the count at
  scan time with the number open now beside it; a stored report says its counts are as of when it was built until it
  is regenerated.

## Editor

- **Shortcuts are single presses, never two in a row.** The usual two-step form starts with Ctrl+K, and here Ctrl+K opens
  the command palette, so the editor's commands use Ctrl+Alt+<letter>, as the assistant's do.
- **Ctrl+Alt+<letter> is AltGr on many keyboards.** A press that types a symbol or an accented letter is left as text, so
  a Ctrl+Alt shortcut on such a key does not run on that layout: rebind it in Settings → Keyboard shortcuts.
- **Alt+Left and Alt+Right are the browser's Back and Forward too.** The app takes them in the workspace; on macOS they
  stay the code editor's word moves there, so use the toolbar or rebind them.
- **Where the cursor was comes back only through Go Back, Go Forward and Reopen Closed Editor.** Going to a tab by hand
  shows the file from its top, and after a reload the open file does too. Reopen's list is kept for the session.
- **The layout is this browser's.** Groups, their tabs, preview and pinned marks and Lock Group are saved per repository in
  this browser, not to the account, as the split layout has always been. Two people sharing a browser share them.
- **Three locked groups leave nowhere to open a file.** The app says so and opens nothing; the file's text still loads, so a
  finding's line numbers stay right.
- **Undo after Close All finds the group by its position.** If groups were added or closed in the 8 seconds in between, the
  tabs come back in the group now at that position.
