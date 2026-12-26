# Model provider keys

CodeVision's analysis engine runs on the model endpoints the server's owner configures. Nothing about them is shown in the
product: the UI only ever says Cloud, Hybrid or Local. This page is for the person running the server.

## The one rule

**Keys go only into `backend/.env.local`, typed by the owner.** That file is git-ignored. Never paste a key into a chat
(including an AI assistant), an issue, a pull request, a commit, a log or a screenshot. If a key was ever pasted anywhere
else, rotate it at the provider.

The quickest way, for one setting (it prints only the setting's name and the save time):

```powershell
.\scripts\set-provider-key.ps1 -Name LLM_INCEPTION_KEYS
.\scripts\set-provider-key.ps1 -Name LLM_INCEPTION_KEYS -FromClipboard   # copy the key first; the clipboard is cleared after
(Get-Item backend\.env.local).LastWriteTime                               # confirms the save landed
```

If the hidden prompt ends with "Nothing typed", the paste didn't reach it: use `-FromClipboard`.

Two other ways:

```bash
cd backend
.venv/Scripts/python -m app.setup_keys
```

asks for each provider's key with hidden input and writes only those lines. Or edit `backend/.env.local` by hand, using
the names in `backend/.env.example`.

## Where to get each key

Limits, free tiers and prices change often: check each provider's own site before relying on any of this.

| Provider (`LLM_PROVIDERS` name) | Where | What it serves | Notes |
|---|---|---|---|
| OpenRouter (`openrouter`) | openrouter.ai → Keys | everything (OpenAI-compatible) | One key for many models. Free models change and have small daily limits. |
| Google Gemini (`gemini`) | Google AI Studio (aistudio.google.com) → API key | everything (its OpenAI-compatible endpoint) | Free tier with per-minute and per-day limits. |
| Groq (`groq`) | console.groq.com → API Keys | everything; keep it to `review` on a free tier | Fast, but small requests on the free tier (`LLM_GROQ_MAX_REQUEST_TOKENS`). |
| Anthropic (`anthropic`) | Anthropic's Console → API keys | the assistant, fixes, explanations, chat, re-checks and the built-in review | Anthropic's own Messages API (the official SDK), not OpenAI-compatible, so the review engine's container and the security engine use the other providers. Paid API usage. |
| Inception (`inception`) | platform.inceptionlabs.ai → API Keys | everything (OpenAI-compatible) | Public repositories only: not approved for private code (see [known-limits.md](known-limits.md)). Effort, pace and lane shares: [providers.md](providers.md). |
| BluesMinds (`bluesminds`) | api.bluesminds.com | scans and reviews, for testing only | OpenAI-compatible gateway. Public repositories only, and kept out of `AGENT_PROVIDERS`. |
| APInex (`apinex`) | api.apinex.bond | scans and reviews, for testing only | OpenAI-compatible gateway. Public repositories only, and kept out of `AGENT_PROVIDERS`. |
| OpenAI (`openai`) | platform.openai.com → API keys | everything | Paid API usage. |
| NVIDIA NIM (`nvidia`, `kimi`) | build.nvidia.com → API key | everything | Public repositories only (`PUBLIC_ONLY`) until you confirm its data terms for private code. |
| Local (`local`) | a model server on this machine (for example Ollama) | everything it can; the only provider Local mode uses | No key needed. Set `LLM_LOCAL_MODEL`. |

For one key per provider set `LLM_<NAME>_API_KEY`. For several keys of the same provider (your own accounts, your team's,
paid credits), set `LLM_<NAME>_KEYS=key1,key2` and `LLM_<NAME>_STRATEGY=failover` (the first healthy key until it runs
out) or `round_robin`. Several free accounts made only to get around one provider's limits can break its terms and get
them all blocked: prefer adding a different provider, paid credits or a local model.

## Which lane

| Lane | Variables | Used by |
|---|---|---|
| Scans (default) | `LLM_PROVIDERS`, `LLM_<NAME>_API_KEY` / `_KEYS` | the code review engine, the security engine, explanations, fixes, chat, re-checks |
| Assistant (optional) | `AGENT_PROVIDERS`, `AGENT_<NAME>_KEYS` | the chat assistant only; blank means it uses the scan lane |

Give the assistant its own lane when you don't want it to use up what scans need: list its providers in
`AGENT_PROVIDERS` (each still uses its `LLM_<NAME>_*` base, model and flags) and, optionally, its own keys in
`AGENT_<NAME>_KEYS`. On a key both lanes share, scans keep a reserve (`AGENT_SCAN_RESERVE`).

## Ranking providers

`LLM_PROVIDERS` is the order of preference: the first is tried first, and the next takes over when a key is resting.
`LLM_<NAME>_CAPABILITY` (a whole number, higher is more capable) is for the assistant's one-shot fix: its plan and its
edits try the most capable provider first, among those the repository's privacy mode allows; ties keep the
`LLM_PROVIDERS` order. A blank capability is 0.

## Privacy flags

- `LLM_<NAME>_PUBLIC_ONLY=true`: the provider is only ever asked about public repositories.
- `LLM_<NAME>_PRIVATE_OK=true`: the provider may be the cloud fallback for a private repository in Hybrid mode. Set it only
  after checking the provider's data terms for private code; it is a claim you make, not something CodeVision verifies.
- Local mode uses only the local provider and never reaches a cloud host. Secrets in code are masked before any text
  reaches any provider.

## Checking

```bash
cd backend
.venv/Scripts/python -m app.check_providers
.venv/Scripts/python -m app.check_providers --lane assistant
```

Each sends one tiny request per key and prints, per provider, `OK`, `rate-limited`, `invalid-key`, `unreachable`,
`model-error` or `not-detected`, the roles it serves, its request cap, its privacy flags, whether tool calls work, its
token budget (used and left) and, for a pool, how many keys answered, naming keys by position only ("key 2"). It never
prints a key or any part of one. The requests count against each provider's token budget.
