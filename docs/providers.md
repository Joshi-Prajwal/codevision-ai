# Cloud providers (for developers)

Everything on this page is internal. The product only ever says Cloud, Hybrid, Local and "CodeVision Engine"; it never shows a
provider, model, key or address. Where to get keys: [api-keys.md](api-keys.md).

## Adding the next provider

An OpenAI-compatible provider is one entry in `backend/app/profiles.py` plus settings. No other code changes.

1. Add a `Profile`: its id (its name in `LLM_PROVIDERS`), base URL, model per lane, context window, max output, temperature
   range, the reasoning effort for each app step, the efforts it accepts, its features (`streaming`, `tools`, `structured`), its
   published per-minute limits, its price (informational) and `quality_tier`. `validate` refuses a wrong profile at start.
2. Leave `private_ok=False` unless you have read its data terms.
3. Add names, without values, to `backend/.env.example`, and its row to [api-keys.md](api-keys.md).
4. Save the key: `.\scripts\set-provider-key.ps1 -Name LLM_<NAME>_KEYS` (add `-FromClipboard` to read it from the clipboard).
5. Add its id to `LLM_PROVIDERS`, and to `AGENT_PROVIDERS` if the assistant has its own list.
6. Check it: `python -m app.check_providers` and `python -m app.check_providers --lane assistant`.

A feature the profile doesn't list is simply not used: without `tools` the assistant uses its JSON steps, without `streaming` an
answer arrives whole, without `structured` findings are parsed from plain JSON.

## Private code

A private repository in Cloud mode goes only to a provider marked `private_ok`. With none, every path says "Cloud analysis for
private repositories needs a provider approved for private code" and nothing is sent. Allowing a provider is one line of
configuration, `LLM_<NAME>_PRIVATE_OK=true`, and it is a claim you make after reading that provider's terms. Note what you read
in [known-limits.md](known-limits.md). Local mode never uses a cloud provider, whatever is configured.

## Which step uses which effort

| Step | Setting | Default for the current profile |
|---|---|---|
| Assistant, Fast / Balanced / Thorough | `LLM_<NAME>_EFFORT_FAST`, `_BALANCED`, `_THOROUGH` | instant, low, high |
| Bulk reading, triage, coverage map | `LLM_<NAME>_EFFORT_READ` | low |
| The Verifier | `LLM_<NAME>_EFFORT_VERIFY` | high |
| Fix proposals | `LLM_<NAME>_EFFORT_FIX` | high |

The engine's Workers go through the per-job gateway as before: no real key in a sandbox and no direct network. The gateway sets
the model, effort and temperature on the way through.

## Error mapping

| Answer | What happens |
|---|---|
| 429 | Backoff with jitter on the same key, never sooner than `Retry-After`, one request at a time for a minute. A long `Retry-After` rests the key at once |
| 500, 502, 503, 504 | A few retries with a wait, then the key rests |
| 400 `context_length_exceeded` | Once more with the longest part cut in half, and the assistant says something was left out. Then the provider learns the limit |
| 401, 403 | That key is dead until the server restarts and is never retried. The other keys go on. The admin panel shows "Cloud key rejected" |
| 402 | The whole pool is out for now, with no retries. Users see "Cloud analysis quota is used up" |
| 404 | The key rests as a configuration problem. The admin panel shows "Needs configuration"; users see only that the service is unavailable |
| A redirect | Never followed and never passed on, so the Authorization header goes only to the configured base |

## Lane shares

`LLM_<NAME>_TOKEN_ALLOWANCE` is the provider's total, and `LLM_<NAME>_SHARE_ASSISTANT` and `LLM_<NAME>_SHARE_SCAN` divide it. Every
number is configuration; a lane with no share set has nothing to spend. Scan covers code scanning, code review, the Verifier, fix
proposals (from the chat too) and the engine Workers.

- Real usage is written per provider and lane to `token_ledger`, by every process, and read back before each cloud call.
- `LLM_<NAME>_WARN_PERCENT` marks a lane as running low on the admin panel. `LLM_<NAME>_STOP_PERCENT` stops new work with
  "Assistant allowance is used up" or "Scanning allowance is used up".
- Each lane stops on its own. `LLM_<NAME>_SHARE_BORROW=true` lets a lane use what the other leaves idle; it is off by default.
- A scan is refused up front when the scan lane has less left than its estimate (`allowance.scan_estimate`).
- The guard only refuses work. The per-account limits (`USAGE_LIMIT_*`) stay in force on top of it.

`LLM_<NAME>_MAX_CONCURRENCY` and `LLM_<NAME>_PACE_PERCENT` keep a profiled provider under its per-minute limits.

## Long conversations

A turn sends at most `AGENT_TURN_INPUT_TOKENS`, however large the provider's context window is. Context comes from retrieval: files
named with `@path` or picked in the composer (read from the scanned copy, framed as data, at most half of the turn), selected
lines, and the assistant's own search and read tools. What can't be included is said in the conversation. Past the sliding window,
a rolling summary (`agent_sessions.summary`) stands in for older messages. It is regenerated after `AGENT_SUMMARY_EVERY` of them,
costs assistant tokens, and shows as "Earlier messages summarised".

The system prompt's only per-turn part, its data marker, comes last, so everything before it can be cached by the vendor. The
admin status keeps the prompt and cached token counts it is told about; no saving is claimed from them.
