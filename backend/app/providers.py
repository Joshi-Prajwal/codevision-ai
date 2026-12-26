"""The model endpoints the engines may use, in order of preference, with failover.

Configured from the environment only (backend/.env.local for local dev):

    LLM_PROVIDERS=nvidia,openrouter,gemini,groq    ordered; the first is preferred
    LLM_<NAME>_API_KEY / _API_BASE / _MODEL    one OpenAI-compatible endpoint each
    LLM_<NAME>_MAX_REQUEST_TOKENS              optional: the biggest request it can take
    LLM_<NAME>_ROLES                           optional: review, security. Blank = both; a list with no known role = not used
    LLM_<NAME>_TOKEN_BUDGET                    optional: total tokens this process may spend on it (counted from usage)
    LLM_<NAME>_PUBLIC_ONLY                     optional true/false: only ever used for public repositories
    LLM_<NAME>_PRIVATE_OK                      optional true/false: may be the cloud fallback for a private repository in Hybrid mode
    LLM_<NAME>_THINKING_REVIEW / _SECURITY     optional on/off: the endpoint's thinking switch, per role
    LLM_<NAME>_KEYS                            optional: several keys for one provider (comma separated), a key pool
    LLM_<NAME>_STRATEGY                        optional: failover (default: the first healthy key until it runs out) or round_robin
    LLM_<NAME>_KEY_TOKEN_BUDGET                optional: tokens this process may spend per key of the pool
    LLM_<NAME>_CAPABILITY                      optional: a whole number, higher = more capable. The assistant's one-shot fix
                                               (planning and edits) tries the most capable eligible provider first
    LLM_<NAME>_EFFORT_<FAST|BALANCED|THOROUGH|READ|VERIFY|FIX>   optional, with a profile (app.profiles): the reasoning effort
    LLM_<NAME>_MAX_CONCURRENCY / _PACE_PERCENT optional, with a profile: requests at once, and the share of its limits to stay under
    LLM_<NAME>_TOKEN_ALLOWANCE                 optional: the tokens this account has with the provider in total (app.allowance)
    LLM_<NAME>_SHARE_ASSISTANT / _SHARE_SCAN   the percentage of the allowance each lane may spend
    LLM_<NAME>_SHARE_BORROW                    optional true/false: a lane may use what the other leaves idle (default false)
    LLM_<NAME>_WARN_PERCENT / _STOP_PERCENT    of a lane's share: warn the admin, then stop new work

`anthropic` is Anthropic's own Messages API (app.anthropic_api): set LLM_ANTHROPIC_API_KEY or LLM_ANTHROPIC_KEYS; the base and
model have defaults. It serves app.llm (the assistant, fixes, explanations, chat, re-checks, the built-in review) and never the
engines' containers, which speak the OpenAI format.

Without LLM_PROVIDERS the single LLM_API_KEY / LLM_API_BASE / LLM_MODEL endpoint is the only provider.

The local provider ("local": LLM_LOCAL_MODEL set; LLM_LOCAL_API_BASE defaults to http://localhost:11434/v1, the key is
optional) runs on the user's own machine, so it is private-safe. Its host must be loopback, a private address or
host.docker.internal: a public one is refused (`base_allowed`), so "local" stays true. app.local_model is its status.

**Privacy modes** (per repository, `Access`), enforced here for every model path (review engine, security gateway,
explanations, fixes, chat). One function, `route`, decides per model step: `cloud` runs everything on cloud providers by the
rules above (public-only ones for public repositories only) and never the local one; `local` runs everything on the local
provider and never touches a cloud key; `hybrid` runs reading, explanations and the assistant's answers locally, and the
Verifier and fix proposals on a cloud provider, as masked excerpts within LLM_HYBRID_CLOUD_MAX_TOKENS. A private repository's
cloud steps need the repository's permission AND a private_ok provider, and a private repository in Cloud mode goes only to a
private_ok provider (`PRIVATE_NEEDS_APPROVAL` says so when there is none). Nothing ever moves to the other side by itself: a
step whose side can't answer fails, and the caller says so. A caller that names no mode gets cloud for a public repository
and never a public-only provider otherwise.

**Key pools.** Every key of a provider is its own slot in the chain (the first keeps the provider's name, the next ones
are "<name>#2", "<name>#3"...), with exactly the provider's settings: a pool never widens what a provider may see. The chain
walks provider by provider and, inside a provider, key by key (or round robin). A key whose answer was a rate limit, quota,
timeout or outage cools down (Retry-After is honoured); a rejected key (401/403) is dead until the process restarts. Keys are
only read from the environment; logs name a key by its position only ("groq key 2").

**Lanes.** The scan lane (code review, security gateway, explanations, fixes, re-check, chat) uses LLM_PROVIDERS. The chat
assistant runs in the assistant lane (`lane` below): AGENT_PROVIDERS and AGENT_<NAME>_KEYS when set, else the scan lane's
providers. The assistant lane has a daily token budget (AGENT_LANE_TOKEN_BUDGET), and on a key both lanes share it may not
spend the part of that key's budget reserved for scans (AGENT_SCAN_RESERVE).

A provider is *cooling down* after a failure that another provider might not share (rate limit, quota,
rejected key, outage, a request too big for it) and is skipped until it recovers. The state is kept in
this process only, and so is the token count of a provider that has a budget: once its budget is spent it is
skipped and the chain moves on. Names, hosts, models and keys never leave the server: the UI only ever hears
"the model endpoint"."""

import asyncio
import contextlib
import contextvars
import hashlib
import ipaddress
import logging
import os
import re
import socket
import threading
import time
import uuid
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime, timedelta
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from dotenv import dotenv_values

from app.config import settings
from app.profiles import PROFILES, Profile

log = logging.getLogger("codevision.providers")
ROLES = ("review", "security")
BACKEND = Path(__file__).resolve().parents[1]

# How long a provider sits out, by what went wrong (seconds; LLM_COOLDOWN_SECONDS sets the rate-limit one).
COOLDOWN_DEFAULT = 90
COOLDOWN_AUTH = 15 * 60  # a rejected key stays rejected until someone fixes it
COOLDOWN_MODEL = 15 * 60
COOLDOWN_OUTAGE = 60
COOLDOWN_CAP = 15 * 60

# Providers the app knows how to run, with the defaults for what the environment leaves blank. nvidia: OpenAI-compatible,
# a thinking switch (chat_template_kwargs), a small token budget, and public repositories only until its data terms are
# confirmed (LLM_NVIDIA_PUBLIC_ONLY=false lifts that).
DEFAULT_TOKEN_BUDGET = 50_000
LOCAL = "local"
LOCAL_BASE = "http://localhost:11434/v1"
HYBRID_CLOUD_MAX_TOKENS = 12_000  # the most a Hybrid-mode request may send to a cloud fallback (LLM_HYBRID_CLOUD_MAX_TOKENS)
MODES = ("cloud", "hybrid", "local")
# Hybrid's cloud side, by (lane, step kind). Every other step runs locally: reading, triage, the coverage map, explanations,
# the assistant's answers, and any step not named here.
CLOUD_STEPS = {("scan", "verify"), ("scan", "fix"), ("assistant", "fix")}
GEMINI_HOST = "generativelanguage.googleapis.com"
KNOWN = {
    LOCAL: {"base": LOCAL_BASE, "private_ok": True, "local": True},
    "kimi": {
        "base": "https://integrate.api.nvidia.com/v1",
        "model": "moonshotai/kimi-k3",
        "public_only": True,
        "token_budget": DEFAULT_TOKEN_BUDGET,
        "thinking": {"review": False, "security": False},
    },
    "nvidia": {
        "base": "https://integrate.api.nvidia.com/v1",
        "model": "nvidia/nemotron-3-ultra-550b-a55b",
        "public_only": True,
        "token_budget": DEFAULT_TOKEN_BUDGET,
        "thinking": {"review": False, "security": False},
    },
    "openai": {
        "base": "https://api.openai.com/v1",
        "model": "gpt-4o-mini",
        "private_ok": True,
    },
    "gemini": {
        "base": "https://generativelanguage.googleapis.com/v1beta/openai/",
        "model": "gemini-3.8-flash",
    },
    "groq": {
        "base": "https://api.groq.com/openai/v1",
        "model": "openai/gpt-oss-120b",
    },
    "openrouter": {
        "base": "https://openrouter.ai/api/v1",
        "model": "meta-llama/llama-3.3-70b-instruct:free",
    },
    # Anthropic's own Messages API (app.anthropic_api, the official SDK), not an OpenAI-compatible endpoint: it serves what
    # app.llm asks (the assistant, fixes, explanations, chat, re-checks, the built-in review), never the review engine's
    # container or the security engine, which speak the OpenAI wire format through the gateway.
    "anthropic": {
        "base": "https://api.anthropic.com",
        "model": "claude-opus-5-5",
        "api": "anthropic",
    },
}
for _profile in PROFILES.values():
    KNOWN[_profile.id] = {"base": _profile.base, "private_ok": _profile.private_ok, "profile": _profile}
PRIVATE_NEEDS_APPROVAL = "Cloud analysis for private repositories needs a provider approved for private code. Use Hybrid or Local mode"
QUOTA_OUT = "Cloud analysis quota is used up"
LANE_OUT = {"assistant": "Assistant allowance is used up", "scan": "Scanning allowance is used up"}


_dotenv: tuple[tuple[float, int], dict[str, str]] | None = None


def _env_file() -> dict[str, str]:
    """backend/.env.local, parsed again only when the file changes (it is read on every chain)."""
    global _dotenv
    path = BACKEND / ".env.local"
    try:
        st = path.stat()
        stamp = (st.st_mtime, st.st_size)
    except OSError:
        return {}
    if _dotenv is None or _dotenv[0] != stamp:
        _dotenv = (stamp, {k: v for k, v in dotenv_values(path).items() if v is not None})
    return _dotenv[1]


def _env() -> dict[str, str]:
    """The process environment over backend/.env.local (tests replace this)."""
    return {**_env_file(), **os.environ}


@dataclass(frozen=True)
class Provider:
    name: str  # internal label, e.g. "groq"; never shown to a user
    base: str
    key: str
    model: str
    max_request_tokens: int | None = None
    roles: frozenset[str] = frozenset(ROLES)
    public_only: bool = False  # only ever asked about public repositories
    token_budget: int | None = None  # total tokens this process may spend on it
    thinking: tuple[tuple[str, bool], ...] = ()  # (("review", False),): the thinking switch per role; a role not listed sends nothing
    roles_default: bool = False  # LLM_<NAME>_ROLES was blank, so it serves every role
    private_ok: bool = False  # may be the cloud fallback for a private repository in Hybrid mode
    local: bool = False  # runs on the user's own machine: the only provider Local mode uses
    pool: str = ""  # the provider this key belongs to ("" = `name`); slots of one pool share every setting
    slot: int = 1  # the key's position in the pool (1-based): the only way a key is ever named
    slots: int = 1  # how many keys the pool has
    strategy: str = "failover"  # failover | round_robin
    key_budget: int | None = None  # tokens this process may spend on this one key
    lane: str = "scan"  # scan | assistant
    shared: bool = False  # assistant lane: the scan lane uses this very key too (scans keep a reserve of its budget)
    capability: int = 0  # LLM_<NAME>_CAPABILITY: higher is tried first when the most capable provider is wanted (prefer_capable)
    api: str = "openai"  # the wire format: "openai" (chat/completions) or "anthropic" (Messages API, app.anthropic_api)
    profile: Profile | None = field(default=None, compare=False)  # what is known about it (app.profiles)
    efforts: tuple[tuple[str, str], ...] = ()  # (("fast", "instant"), ...): the profile's, with the environment's changes
    allowance: "Allowance | None" = None  # LLM_<NAME>_TOKEN_ALLOWANCE and its lane shares
    concurrency: int = 0  # requests at once (0: not paced)
    per_minute: tuple[int, int] = (0, 0)  # (requests, input tokens) this app stays under

    @property
    def provider(self) -> str:
        """The provider's name, the same for every key of the pool."""
        return self.pool or self.name

    @property
    def label(self) -> str:
        """How logs name this slot: the provider, and the key's position when it has several. Never the key."""
        return f"{self.provider} key {self.slot}" if self.slots > 1 else self.provider

    @property
    def kid(self) -> str:
        """An internal id for this endpoint and key: cooldowns, dead keys and counters are kept by it, so a key that
        both lanes use is one key. A hash, never logged or shown."""
        return hashlib.sha256(f"{self.base}|{self.key}".encode()).hexdigest()[:16]

    def headers(self) -> dict[str, str]:
        """The endpoint's auth header (a local endpoint may have no key)."""
        return {"Authorization": f"Bearer {self.key}"} if self.key else {}

    @property
    def host(self) -> str:
        return urlsplit(self.base).hostname or ""

    def supports(self, feature: str) -> bool:
        return self.profile is not None and feature in self.profile.features

    def temperature(self, wanted: float) -> float:
        """What to ask for: inside the range the endpoint takes (it silently resets one outside it)."""
        if self.profile is None:
            return wanted
        low, high = self.profile.temperature
        return min(high, max(low, wanted))

    def room(self, step: str = "read") -> int:
        """Answer tokens to add for this step's reasoning."""
        return self.profile.reasoning_room.get(dict(self.efforts)[effort_key(step)], 0) if self.profile else 0

    def body_extra(self, role: str, step: str = "read") -> dict:
        """Request fields for this role's thinking switch (OpenAI-compatible extra_body: chat_template_kwargs). Gemini's
        endpoint switches it with reasoning_effort instead, and it is off there unless asked for: its hidden thinking
        counts against max_tokens and can use them all up, leaving an answer cut off mid-sentence. A provider with a profile
        takes the reasoning effort of this step, or of the assistant's effort (`effort_key`)."""
        if self.profile is not None:
            return {"reasoning_effort": dict(self.efforts)[effort_key(step)]}
        state = dict(self.thinking).get(role)
        if self.host == GEMINI_HOST:
            return {} if state else {"reasoning_effort": "none"}
        return {} if state is None else {"chat_template_kwargs": {"enable_thinking": state}}

    def __repr__(self) -> str:  # never print the key
        return f"Provider({self.name})"


def effort_key(step: str) -> str:
    """Which entry of a profile's efforts a model step uses: the Verifier and fix proposals have their own, everything else
    the assistant's Fast / Balanced / Thorough when one is set here, else bulk reading."""
    return step if step in ("verify", "fix") else effort.get() or "read"


def route(mode: str, lane_name: str, step: str) -> str:
    """"local" or "cloud" for one model step: the one place that decides. There is no third answer and no fallback."""
    if mode == "local":
        return "local"
    if mode == "hybrid":
        return "cloud" if (lane_name, step) in CLOUD_STEPS else "local"
    return "cloud"


def base_allowed(url: str) -> bool:
    """May a local model live at this address? http or https on loopback, a private address or host.docker.internal only.
    Names are not resolved: what a public name points at can change. Link-local (cloud metadata) and 0.0.0.0 are refused."""
    try:
        parts = urlsplit(url)
        host = (parts.hostname or "").lower().rstrip(".")
    except ValueError:
        return False
    if parts.scheme not in ("http", "https") or not host:
        return False
    if host in ("localhost", "host.docker.internal") or host.endswith(".localhost"):
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    ip = getattr(ip, "ipv4_mapped", None) or ip
    return ip.is_loopback or (ip.is_private and not ip.is_link_local and not ip.is_unspecified)


_resolved: dict[str, tuple[float, bool]] = {}


def _resolves_outside(host: str) -> bool:
    """Every address `host` resolves to is a public one (remembered five minutes). A name that doesn't resolve can't be
    reached either, so it isn't refused here."""
    if (hit := _resolved.get(host)) and hit[0] > time.monotonic():
        return hit[1]
    try:
        found = {info[4][0] for info in socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)}
    except OSError:
        return True
    ok = all((ip := ipaddress.ip_address(a.split("%")[0])) and (getattr(ip, "ipv4_mapped", None) or ip).is_global for a in found)
    _resolved[host] = (time.monotonic() + 300, ok)
    return ok


def cloud_base_refused(url: str) -> str | None:
    """Why this endpoint can't be a cloud provider's: it must be plain https to a public host, with no credentials in the URL.
    Endpoints come only from the server's environment; this stops a mistake there from pointing a key at an internal address
    (a metadata service, say). Only the local lane may use a private address, and base_allowed() holds it to that."""
    try:
        parts = urlsplit(url)
        host = (parts.hostname or "").lower().rstrip(".")
    except ValueError:
        return "isn't a valid URL"
    if not host or parts.username or parts.password:
        return "must name a host, with no credentials"
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None:
        ip = getattr(ip, "ipv4_mapped", None) or ip
    if not settings.production and parts.scheme in ("http", "https") and (host == "localhost" or (ip is not None and ip.is_loopback)):
        return None  # a stand-in on a developer's own machine; never on a server
    if parts.scheme != "https":
        return "must be https"
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal")) or (ip is not None and not ip.is_global):
        return "must be a public host"
    if settings.production and not _resolves_outside(host):
        return "resolves to a private address"
    return None


def _flag(raw: str | None) -> bool | None:
    raw = (raw or "").strip().lower()
    return True if raw in ("1", "true", "on", "yes") else False if raw in ("0", "false", "off", "no") else None


_warned: set[str] = set()


def _warn_once(message: str) -> None:
    if message not in _warned:
        _warned.add(message)
        log.warning(message)  # positions and variable names only, never a key


def _pool(env: dict[str, str], name: str, var_prefix: str, lane: str) -> list[str]:
    """The keys of one provider, in order: `<prefix>API_KEY` (if set) then `<prefix>KEYS`, duplicates and empty entries
    dropped (with one warning each, by position)."""
    raw = [env.get(var_prefix + "API_KEY", "").strip()] if env.get(var_prefix + "API_KEY", "").strip() else []
    listed = env.get(var_prefix + "KEYS", "")
    if listed.strip():
        parts = [k.strip() for k in listed.split(",")]
        if any(not k for k in parts):
            _warn_once(f"{var_prefix}KEYS has empty entries (positions {', '.join(str(i) for i, k in enumerate(parts, 1) if not k)}); they are ignored")
        raw += [k for k in parts if k]
    keys: list[str] = []
    for i, k in enumerate(raw, 1):
        if k in keys:
            _warn_once(f"{name} ({lane} lane): key {i} repeats key {keys.index(k) + 1}; the duplicate is ignored")
            continue
        keys.append(k)
    return keys


def _names(env: dict[str, str], var: str) -> list[str]:
    return [n.strip().lower() for n in (env.get(var) or "").split(",") if n.strip()]


def _whole(env: dict[str, str], name: str) -> int:
    raw = env.get(name, "").strip()
    return int(raw) if raw.isdigit() else 0


@dataclass(frozen=True)
class Allowance:
    """A provider's total tokens and how the two lanes divide them. Every number is configuration."""

    total: int
    shares: tuple[tuple[str, int], ...]  # (("assistant", 80), ("scan", 20)): percentages
    borrow: bool = False
    warn: int = 100
    stop: int = 100

    def share(self, lane_name: str) -> int:
        """This lane's tokens."""
        return self.total * dict(self.shares).get(lane_name, 0) // 100

    def line(self, lane_name: str) -> int:
        """Where this lane stops."""
        return self.share(lane_name) * self.stop // 100


def _allowance(env: dict[str, str], prefix: str) -> Allowance | None:
    """None without a total. The shares must be set then: a lane with no share has nothing to spend, so a typo can only stop
    spending, never start it."""
    total = _whole(env, prefix + "TOKEN_ALLOWANCE")
    if not total:
        return None
    shares = (("assistant", _whole(env, prefix + "SHARE_ASSISTANT")), ("scan", _whole(env, prefix + "SHARE_SCAN")))
    if sum(s for _, s in shares) > 100:
        _warn_once(f"{prefix}SHARE_ASSISTANT and {prefix}SHARE_SCAN add up to more than 100: no lane may spend until that is fixed")
        shares = (("assistant", 0), ("scan", 0))
    return Allowance(total, shares, bool(_flag(env.get(prefix + "SHARE_BORROW"))), min(100, _whole(env, prefix + "WARN_PERCENT") or 100), min(100, _whole(env, prefix + "STOP_PERCENT") or 100))


def load(lane_name: str | None = None) -> list[Provider]:
    """Every fully configured provider of a lane, in order, one slot per key. Incomplete ones (no key, base or model) are
    left out. `lane_name`: "scan" (LLM_PROVIDERS) or "assistant" (AGENT_PROVIDERS and AGENT_<NAME>_KEYS when set, else the
    scan lane's); default: the current lane."""
    lane_name = lane_name or lane.get()
    env = _env()
    names = _names(env, "LLM_PROVIDERS")
    if lane_name == "assistant" and _names(env, "AGENT_PROVIDERS"):
        names = _names(env, "AGENT_PROVIDERS")
    if (env.get("LLM_LOCAL_MODEL") or "").strip() and LOCAL not in names:
        names.append(LOCAL)  # configured but not placed in LLM_PROVIDERS: the last resort in Cloud mode
    scan_kids = {p.kid for p in load("scan")} if lane_name == "assistant" else set()
    found = []
    for name in dict.fromkeys(names):
        ident = re.sub(r"[^A-Z0-9]", "_", name.upper())
        prefix = f"LLM_{ident}_"
        known = KNOWN.get(name, {})
        keys = _pool(env, name, prefix, "scan")
        if lane_name == "assistant" and (env.get(f"AGENT_{ident}_KEYS") or "").strip():
            keys = [k for k in _pool(env, name, f"AGENT_{ident}_", "assistant") if k]
        base = env.get(prefix + "API_BASE", "").strip() or known.get("base", "")
        profile = known.get("profile")
        model = env.get(prefix + "MODEL", "").strip() or (profile.models[lane_name] if profile else known.get("model", ""))
        if known.get("local") and not keys:
            keys = [""]  # a local endpoint may have no key
        if not (keys and base and model):
            continue
        if known.get("local") and not base_allowed(base):
            _warn_once("LLM_LOCAL_API_BASE is refused: a local model must be on loopback, a private address or host.docker.internal")
            continue
        if not known.get("local") and (why := cloud_base_refused(base)):
            _warn_once(f"{prefix}API_BASE is refused: it {why}")
            continue
        cap = env.get(prefix + "CONTEXT_TOKENS" if known.get("local") else prefix + "MAX_REQUEST_TOKENS", "").strip()
        listed = [r.strip().lower() for r in env.get(prefix + "ROLES", "").split(",") if r.strip()]
        roles = frozenset(listed) & frozenset(ROLES)
        if listed and not roles:  # a list with only unknown words (a typo) serves nothing; only a blank list means every role
            log.warning("%sROLES has no known role (%s); %s is not used", prefix, ", ".join(ROLES), name)
        budget = env.get(prefix + "TOKEN_BUDGET", "").strip()
        public_only = _flag(env.get(prefix + "PUBLIC_ONLY"))
        thinking = {**known.get("thinking", {}), **{r: v for r in ROLES if (v := _flag(env.get(f"{prefix}THINKING_{r.upper()}"))) is not None}}
        strategy = (env.get(prefix + "STRATEGY") or "failover").strip().lower().replace("-", "_")
        if strategy not in STRATEGIES:
            _warn_once(f"{prefix}STRATEGY must be failover or round_robin; using failover")
            strategy = "failover"
        key_budget = env.get(prefix + "KEY_TOKEN_BUDGET", "").strip()
        capability = env.get(prefix + "CAPABILITY", "").strip()
        efforts: tuple[tuple[str, str], ...] = ()
        concurrency, per_minute = 0, (0, 0)
        if profile:
            efforts = tuple(sorted({**profile.efforts, **{k: w for k in profile.efforts if (w := env.get(f"{prefix}EFFORT_{k.upper()}", "").strip().lower()) in profile.effort_words}}.items()))
            concurrency = _whole(env, prefix + "MAX_CONCURRENCY") or profile.max_concurrency
            percent = min(100, _whole(env, prefix + "PACE_PERCENT") or profile.pace_percent)
            per_minute = (profile.per_minute.get("requests", 0) * percent // 100, profile.per_minute.get("input_tokens", 0) * percent // 100)
        allowance = _allowance(env, prefix)
        for slot, key in enumerate(keys, 1):
            p = Provider(
                name if slot == 1 else f"{name}#{slot}", base, key, model, int(cap) if cap.isdigit() else None, roles if listed else frozenset(ROLES),
                known.get("public_only", False) if public_only is None else public_only,
                int(budget) if budget.isdigit() else known.get("token_budget"),
                tuple(sorted(thinking.items())),
                roles_default=not listed,
                private_ok=bool(known.get("private_ok")) if (ok := _flag(env.get(prefix + "PRIVATE_OK"))) is None else ok,
                local=bool(known.get("local")),
                pool=name, slot=slot, slots=len(keys), strategy=strategy,
                key_budget=int(key_budget) if key_budget.isdigit() else None, lane=lane_name,
                capability=int(capability) if capability.isdigit() else profile.quality_tier if profile else 0,
                api=known.get("api", "openai"), profile=profile, efforts=efforts, allowance=allowance,
                concurrency=concurrency, per_minute=per_minute,
            )
            found.append(replace(p, shared=lane_name == "assistant" and p.kid in scan_kids))
    if not names and settings.llm_api_key and settings.llm_api_base and settings.llm_model and not cloud_base_refused(settings.llm_api_base):
        found.append(Provider("default", settings.llm_api_base, settings.llm_api_key, settings.llm_model, lane=lane_name))
    return found


# ── Cooldowns and token counts (shared by every Chain in this process) ────────

_lock = threading.Lock()
_cooling: dict[str, tuple[float, str]] = {}  # key id -> (until, reason)
_dead: set[str] = set()  # key ids an endpoint rejected (401/403): not used again until the process restarts
_learned: dict[str, int] = {}  # provider -> biggest request (tokens) seen to work / the limit it reported
_used: dict[str, int] = {}  # provider -> tokens spent so far (prompt + completion, from each response's usage)
_used_key: dict[str, int] = {}  # key id -> tokens spent so far
_daily: dict[tuple[str, date], list[int]] = {}  # (key id, day) -> [tokens, requests]
_lane_daily: dict[tuple[str, date], int] = {}  # (lane, day) -> tokens
_rr: dict[str, int] = {}  # round-robin pools: provider -> picks so far
_context: dict[str, int] = {}  # key id -> the context length a local server reports for its model
_lane_used: dict[tuple[str, str], int] = {}  # (provider, lane) -> tokens spent of its allowance (app.allowance reads the ledger into it)
_health: dict[str, dict] = {}  # provider -> {"errors": {class: n}, "lastSuccess": when, "latencyMs": n}: this process's view
_gates: dict[str, "Gate"] = {}
_switches = 0
# Which lane the model calls made in this context belong to: "scan" (the default) or "assistant" (the chat assistant).
lane: contextvars.ContextVar[str] = contextvars.ContextVar("cv_lane", default="scan")
# The assistant's effort for this turn (fast | balanced | thorough); unset outside the assistant.
effort: contextvars.ContextVar[str | None] = contextvars.ContextVar("cv_effort", default=None)
# Which lane's allowance a call draws on when that isn't its provider's lane: a fix proposed from the chat is scan work.
allowance_lane: contextvars.ContextVar[str | None] = contextvars.ContextVar("cv_allowance_lane", default=None)
STRATEGIES = ("failover", "round_robin")
LANE_BUDGET_DEFAULT = 300_000  # tokens per day the assistant lane may spend (AGENT_LANE_TOKEN_BUDGET)
SCAN_RESERVE_DEFAULT = 0.3  # the share of a shared key's budget only scans may spend (AGENT_SCAN_RESERVE)
# Whose behalf a model request is made on (the scan's or the request's account), and the tokens spent per
# (account, day, "cloud" | "local") not yet written to model_usage (app.usage.flush). Only the kind, never a name.
owner: contextvars.ContextVar[uuid.UUID | None] = contextvars.ContextVar("cv_usage_owner", default=None)
_pending: dict[tuple[uuid.UUID, date, str], int] = {}
# The same tokens per (account, lane) with the time they were spent, not yet written to token_ledger (app.limits). Local tokens
# go in a lane of their own, which no cloud limit counts. The last field is the provider of a call that draws on an allowance
# (internal, never in an answer), and such a call is written without an account too.
_ledger: list[tuple[uuid.UUID | None, str, datetime, int, str | None]] = []
LOCAL_LANE = "local"
LOCAL_DOWN = "Local model not responding. Check that it is running"
# Where this scan's model steps ran: {"local": n, "cloud": m}, set by the pipeline. Counts only, never a name.
steps: contextvars.ContextVar[dict | None] = contextvars.ContextVar("cv_scan_steps", default=None)


def take_pending() -> dict[tuple[uuid.UUID, date, str], int]:
    """The tokens spent since the last call, emptied (app.usage writes them)."""
    with _lock:
        out = dict(_pending)
        _pending.clear()
    return out


def take_ledger() -> list[tuple[uuid.UUID | None, str, datetime, int, str | None]]:
    """The tokens spent since the last call per (account, lane, when), emptied (app.usage writes them)."""
    with _lock:
        out = list(_ledger)
        _ledger.clear()
    return out


def reset() -> None:
    global _switches
    with _lock:
        for state in (_cooling, _dead, _learned, _used, _used_key, _daily, _lane_daily, _rr, _warned, _context, _lane_used, _health, _gates):
            state.clear()
        _switches = 0


def _today() -> date:
    return datetime.now(UTC).date()


def note_context(p: "Provider", tokens: int | None) -> None:
    with _lock:
        if tokens:
            _context[p.kid] = tokens
        else:
            _context.pop(p.kid, None)


def reported_context(p: "Provider") -> int | None:
    return _context.get(p.kid)


def count_step(p: "Provider", counter: dict | None = None) -> None:
    """One model step answered, on the local or the cloud side. `counter`: for a thread that doesn't see `steps`."""
    counter = counter if counter is not None else steps.get()
    if counter is not None:
        with _lock:
            kind = "local" if p.local else "cloud"
            counter[kind] = counter.get(kind, 0) + 1


def lane_budget() -> int:
    raw = _env().get("AGENT_LANE_TOKEN_BUDGET", "").strip()
    return int(raw) if raw.isdigit() else LANE_BUDGET_DEFAULT


def scan_reserve() -> float:
    raw = _env().get("AGENT_SCAN_RESERVE", "").strip()
    try:
        return min(0.9, max(0.0, float(raw))) if raw else SCAN_RESERVE_DEFAULT
    except ValueError:
        return SCAN_RESERVE_DEFAULT


def retry_after(headers) -> float | None:
    """Seconds from a Retry-After header (a number of seconds, or an HTTP date), or None."""
    raw = (headers.get("retry-after") or "").strip() if headers is not None else ""
    if not raw:
        return None
    if raw.replace(".", "", 1).isdigit():
        return float(raw)
    try:
        when = parsedate_to_datetime(raw)
    except (TypeError, ValueError):
        return None
    return max(0.0, (when - datetime.now(UTC)).total_seconds()) if when.tzinfo else None


def switches() -> int:
    return _switches


def estimate_tokens(text_or_bytes: str | bytes | int) -> int:
    """A conservative token estimate for a request body (code and JSON run ~3.5 characters per token)."""
    n = text_or_bytes if isinstance(text_or_bytes, int) else len(text_or_bytes)
    return int(n / 3.5) + 1


def usage_of(body: object) -> tuple[int, int] | None:
    """(prompt tokens, completion tokens) from an OpenAI-style response or stream chunk, or None if it carries no usage."""
    usage = body.get("usage") if isinstance(body, dict) else None
    if not isinstance(usage, dict):
        return None
    prompt, completion, total = (usage.get(k) for k in ("prompt_tokens", "completion_tokens", "total_tokens"))
    if isinstance(prompt, int) and isinstance(completion, int):
        return max(0, prompt), max(0, completion)
    return (max(0, total), 0) if isinstance(total, int) else None


@dataclass(frozen=True)
class Access:
    """Who may be asked about one repository: its visibility and its privacy mode (cloud | hybrid | local)."""

    public: bool = False
    mode: str = "cloud"
    fallback: bool = False  # hybrid only: this private repository lets Hybrid's cloud steps see masked excerpts of it
    step: str = "read"  # what the model is asked to do (see `route`)

    @classmethod
    def of(cls, repo, job=None) -> "Access":
        """`job`: a scan the developer told to run in Cloud this once. The repository's own mode doesn't change."""
        mode = repo.privacy_mode if repo.privacy_mode in MODES else "cloud"
        if job is not None and job.cloud_override_at is not None:
            mode = "cloud"
        return cls(public=not repo.is_private, mode=mode, fallback=bool(repo.cloud_fallback) and mode == "hybrid")


# A stricter privacy mode for every model call made in this context (the chat assistant's session can be stricter than its
# repository: Cloud -> Hybrid -> Local, never looser). Applied in Chain.eligible, so the functions it reuses (fix suggestions,
# re-check) obey it too without knowing about it.
mode_floor: contextvars.ContextVar[str | None] = contextvars.ContextVar("cv_mode_floor", default=None)
# The most capable provider first (LLM_<NAME>_CAPABILITY, highest first; ties keep the configured order): set by the assistant's
# one-shot fix for its planning and edits. It only reorders what the privacy mode already allows; it never widens it.
prefer_capable: contextvars.ContextVar[bool] = contextvars.ContextVar("cv_prefer_capable", default=False)
STRICTNESS = {"cloud": 0, "hybrid": 1, "local": 2}


def access_of(public: "bool | Access") -> Access:
    a = public if isinstance(public, Access) else Access(public=bool(public))
    floor = mode_floor.get()
    if floor in STRICTNESS and STRICTNESS[floor] > STRICTNESS.get(a.mode, 0):
        # Cloud -> Hybrid keeps a cloud fallback (the repository allowed the cloud); Local allows none.
        a = Access(public=a.public, mode=floor, fallback=floor == "hybrid" and (a.mode == "cloud" or a.fallback), step=a.step)
    return a


def for_step(public: "bool | Access", step: str) -> Access:
    """This repository's access for one kind of model step."""
    return replace(public if isinstance(public, Access) else Access(public=bool(public)), step=step)


def hybrid_cloud_cap() -> int:
    raw = _env().get("LLM_HYBRID_CLOUD_MAX_TOKENS", "").strip()
    return int(raw) if raw.isdigit() else HYBRID_CLOUD_MAX_TOKENS


class Chain:
    """A view of the configured providers plus the shared cooldown and token-count state."""

    def __init__(self, providers: list[Provider] | None = None, clock=time.monotonic, native: bool = False):
        self.providers = load() if providers is None else providers
        self.clock = clock
        # native: providers with their own wire format (api != "openai") may be picked. Only app.llm speaks them; the
        # engines' gateway and containers speak OpenAI chat/completions, so they never see such a provider.
        self.native = native

    def eligible(self, role: str, public: bool | Access = False) -> list[Provider]:
        """Providers with the role that this repository's privacy mode allows, in the order they are tried. `public`: a bool
        (the repository is public, Cloud mode) or the repository's Access. The default is the safe one: a caller that
        doesn't say gets no public-only provider."""
        if role == "security" and not settings.security_engine_enabled:
            return []  # SECURITY_ENGINE_ENABLED=false: no path can start the security engine
        a = access_of(public)
        side = route(a.mode, lane.get(), a.step)
        out = []
        for p in self.providers:
            if role not in p.roles or (p.public_only and not a.public):
                continue
            if p.api != "openai" and not self.native:
                continue
            if p.local != (side == "local"):
                continue
            if a.mode == "hybrid" and not p.local and not (a.public or (a.fallback and p.private_ok)):
                continue
            if a.mode == "cloud" and isinstance(public, Access) and not a.public and not p.private_ok and not p.local:
                continue
            out.append(p)
        out = self._rotated(out)
        return sorted(out, key=lambda p: -p.capability) if prefer_capable.get() else out

    def _rotated(self, slots: list[Provider]) -> list[Provider]:
        """Round-robin pools start at their next key; failover pools keep their order (the first healthy key until it runs out)."""
        out: list[Provider] = []
        i = 0
        while i < len(slots):
            j = i
            while j < len(slots) and slots[j].provider == slots[i].provider:
                j += 1
            group = slots[i:j]
            if group[0].strategy == "round_robin" and len(group) > 1:
                start = _rr.get(group[0].provider, 0) % len(group)
                group = group[start:] + group[:start]
            out += group
            i += len(group)
        return out

    def configured(self, role: str, public: bool | Access = False) -> bool:
        return bool(self.eligible(role, public))

    def local_only(self, role: str, public: bool | Access = False) -> bool:
        """This request can only run on the local model: no cloud limit applies to it."""
        eligible = self.eligible(role, public)
        return bool(eligible) and all(p.local for p in eligible)

    def cap(self, p: Provider) -> int | None:
        caps = [c for c in (p.max_request_tokens, _learned.get(p.provider)) if c]
        return min(caps) if caps else None

    # Token budgets: counted from the usage each response reports; a slot whose budget can't cover a request is skipped.
    def budget_left(self, p: Provider) -> int | None:
        """What this slot may still spend: the least of the provider's budget (shared by its keys), the key's own budget,
        and, in the assistant lane, the lane's daily budget and (on a key scans use too) everything above the scan reserve."""
        lefts = []
        if p.token_budget is not None:
            lefts.append(p.token_budget - _used.get(p.provider, 0))
        if p.key_budget is not None:
            lefts.append(p.key_budget - _used_key.get(p.kid, 0))
        if p.lane == "assistant" and not p.local:
            lefts.append(lane_budget() - _lane_daily.get(("assistant", _today()), 0))
            if p.shared:
                reserve = scan_reserve()
                if p.token_budget is not None:
                    lefts.append(p.token_budget - _used.get(p.provider, 0) - int(reserve * p.token_budget))
                if p.key_budget is not None:
                    lefts.append(p.key_budget - _used_key.get(p.kid, 0) - int(reserve * p.key_budget))
        if p.allowance is not None:
            lefts.append(self.lane_left(p, spend_lane(p)))
        return max(0, min(lefts)) if lefts else None

    def lane_left(self, p: Provider, lane_name: str) -> int:
        """What this lane may still spend of the provider's allowance: up to its own stop line, plus (only with borrowing on)
        what the other lane leaves idle. One lane running out never takes from the other."""
        a = p.allowance
        left = a.line(lane_name) - _lane_used.get((p.provider, lane_name), 0)
        if a.borrow:
            other = "scan" if lane_name == "assistant" else "assistant"
            left += max(0, a.line(other) - _lane_used.get((p.provider, other), 0))
        return max(0, left)

    def spend(self, p: Provider, prompt: int, completion: int = 0, who: uuid.UUID | None = None) -> None:
        """Count tokens against the provider's and the key's budgets and the day's per-key and per-lane counters, and for the
        Usage page against `who` (default: the current `owner`)."""
        who = who or owner.get()
        n = prompt + completion
        today = _today()
        with _lock:
            _used[p.provider] = _used.get(p.provider, 0) + n
            _used_key[p.kid] = _used_key.get(p.kid, 0) + n
            day = _daily.setdefault((p.kid, today), [0, 0])
            day[0] += n
            day[1] += 1
            _lane_daily[(p.lane, today)] = _lane_daily.get((p.lane, today), 0) + n
            total = _used[p.provider]
            lane_name = spend_lane(p)
            if p.allowance is not None:
                _lane_used[(p.provider, lane_name)] = _lane_used.get((p.provider, lane_name), 0) + n
            if who and n > 0:
                key = (who, today, "local" if p.local else "cloud")
                _pending[key] = _pending.get(key, 0) + n
            if n > 0 and (who or p.allowance is not None):
                _ledger.append((who, LOCAL_LANE if p.local else lane_name, datetime.now(UTC), n, p.provider if p.allowance is not None else None))
            _health.setdefault(p.provider, _blank_health())["lastSuccess"] = datetime.now(UTC)
        if p.token_budget is None:
            return
        left = max(0, p.token_budget - total)
        log.info("provider %s token budget: %d used of %d, %d left", p.provider, total, p.token_budget, left)  # counts only
        if left == 0:
            log.warning("provider %s token budget is spent: skipping it from now on", p.provider)

    def today(self, p: Provider) -> tuple[int, int]:
        """(tokens, requests) this key spent today, in this process."""
        tokens, requests = _daily.get((p.kid, _today()), [0, 0])
        return tokens, requests

    def usage(self) -> list[dict]:
        """One entry per provider that has a budget: {"name", "used", "budget", "left"} (counts only)."""
        seen: dict[str, Provider] = {}
        for p in self.providers:
            if p.token_budget is not None:
                seen.setdefault(p.provider, p)
        return [{"name": name, "used": _used.get(name, 0), "budget": p.token_budget, "left": max(0, p.token_budget - _used.get(name, 0))} for name, p in seen.items()]

    def dead(self, p: Provider) -> bool:
        return p.kid in _dead

    def cooling_reason(self, p: Provider) -> str | None:
        entry = _cooling.get(p.kid)
        return entry[1] if entry and entry[0] > self.clock() else None

    def cooling(self, p: Provider) -> bool:
        """Out of rotation right now: a dead key, or one still cooling down."""
        with _lock:
            if p.kid in _dead:
                return True
            entry = _cooling.get(p.kid)
            if entry and entry[0] <= self.clock():
                del _cooling[p.kid]  # recovered
                return False
            return entry is not None

    def available(self, p: Provider) -> bool:
        """Could serve a request now: not dead, not cooling, and with budget left."""
        left = self.budget_left(p)
        return not self.cooling(p) and (left is None or left > 0)

    def pick(self, role: str, tokens: int = 0, exclude: frozenset[str] | set[str] = frozenset(), public: bool | Access = False) -> Provider | None:
        """The most preferred provider that has the role (and may see this repository: see `eligible`), isn't cooling down,
        isn't excluded, can fit `tokens` and has the token budget for them. In Hybrid mode a cloud fallback never gets a
        request bigger than the Hybrid cap."""
        hybrid = access_of(public).mode == "hybrid"
        for p in self.eligible(role, public):
            if p.name in exclude or self.cooling(p):
                continue
            if hybrid and not p.local and tokens > hybrid_cloud_cap():
                continue
            cap = self.cap(p)
            if cap and tokens > cap:
                continue
            left = self.budget_left(p)
            if left is not None and (left <= 0 or tokens > left):
                continue
            if p.strategy == "round_robin" and p.slots > 1:
                with _lock:
                    _rr[p.provider] = _rr.get(p.provider, 0) + 1  # the next pick starts at the following key
            return p
        return None

    def cool(self, p: Provider, reason: str, seconds: float | None = None) -> None:
        """Take this key out of rotation. reason: rate_limit | auth | model | outage | quota. A rejected key (auth) is dead
        until the process restarts; the others cool down (`seconds`: e.g. the endpoint's Retry-After)."""
        with _lock:
            errors = _health.setdefault(p.provider, _blank_health())["errors"]
            errors[reason] = errors.get(reason, 0) + 1
        if reason == "auth":
            with _lock:
                _dead.add(p.kid)
            log.warning("provider %s rejected: not used again until the server restarts", p.label)  # server log, position only
            return
        if reason == "quota":  # billing or quota: every key of this pool is out, and asking again would not help
            with _lock:
                for slot in [*self.providers, p]:
                    if slot.provider == p.provider:
                        _cooling[slot.kid] = (self.clock() + COOLDOWN_CAP, "quota")
            log.warning("provider %s is out of quota", p.provider)  # server log only
            return
        default = {"model": COOLDOWN_MODEL, "outage": COOLDOWN_OUTAGE}.get(reason, _rate_limit_cooldown())
        seconds = min(COOLDOWN_CAP, max(1.0, default if seconds is None else seconds))
        with _lock:
            _cooling[p.kid] = (self.clock() + seconds, reason)
        log.warning("provider %s cooling down for %.0fs (%s)", p.label, seconds, reason)  # server log only

    def recover(self, p: Provider) -> None:
        with _lock:
            _cooling.pop(p.kid, None)

    def learn_cap(self, p: Provider, tokens: int) -> None:
        """The endpoint refused a request as too large: don't send it (any key of it) anything that big again."""
        with _lock:
            _learned[p.provider] = min(tokens, _learned.get(p.provider, tokens))
        log.warning("provider %s can't take requests over ~%d tokens", p.provider, tokens)

    def note_switch(self, frm: Provider, to: Provider) -> None:
        global _switches
        with _lock:
            _switches += 1
        log.warning("switched model endpoint %s -> %s", frm.label, to.label)  # server log only; the UI never names a provider

    def wait_for(self, role: str, public: bool | Access = False) -> float | None:
        """Seconds until the soonest eligible key recovers (None if none will: nothing configured, every key dead, or all
        too small)."""
        until = []
        now = self.clock()
        with _lock:
            for p in self.eligible(role, public):
                if p.kid in _cooling and p.kid not in _dead:
                    until.append(_cooling[p.kid][0] - now)
        return max(0.0, min(until)) if until else None

    def resume_at(self, role: str, public: bool | Access = False) -> datetime | None:
        """When every eligible key is cooling down or dead but one will recover: that instant in UTC, rounded up to the minute.
        None when a key can answer now, or none ever will (nothing configured, every key rejected)."""
        eligible = self.eligible(role, public)
        if not eligible or any(not self.cooling(p) for p in eligible):
            return None
        wait = self.wait_for(role, public)
        if wait is None:
            return None
        return (datetime.now(UTC) + timedelta(seconds=wait + 59)).replace(second=0, microsecond=0)  # rounded up to the next minute

    def used_up(self, role: str, public: bool | Access = False, tokens: int = 1) -> str | None:
        """Why no eligible provider will answer a request of this size for a long while, in plain words: its allowance for this
        lane or its quota is used up. None when something else stands in the way, or nothing does."""
        eligible = self.eligible(role, public)
        if not eligible or any(p.local for p in eligible):
            return None
        if all(p.allowance is not None and self.lane_left(p, spend_lane(p)) < tokens for p in eligible):
            return LANE_OUT[spend_lane(eligible[0])]
        with _lock:
            quota = all(_cooling.get(p.kid, (0.0, ""))[1] == "quota" for p in eligible)
        return QUOTA_OUT if quota else None

    def unavailable_until(self, role: str, public: bool | Access = False) -> str | None:
        """"AI unavailable until 2026-10-08T14:05Z (first key available again)", the instant in UTC (ISO 8601; the UI shows it in
        the viewer's time zone), when `resume_at` knows one. A used-up allowance or quota says so instead: no wait helps."""
        if out := self.used_up(role, public):
            return out
        when = self.resume_at(role, public)
        if when and self.local_only(role, public):
            return LOCAL_DOWN
        return f"AI unavailable until {when:%Y-%m-%dT%H:%M}Z (first key available again)" if when else None

    def keys_available(self) -> dict[str, dict[str, int]]:
        """{"cloud": {"available", "total"}, "local": {...}}: keys that could answer now, of all configured, by kind only."""
        out = {"cloud": {"available": 0, "total": 0}, "local": {"available": 0, "total": 0}}
        seen: set[str] = set()
        for p in [*self.providers, *load("assistant" if self.providers and self.providers[0].lane == "scan" else "scan")]:
            if p.kid in seen:
                continue
            seen.add(p.kid)
            kind = out["local" if p.local else "cloud"]
            kind["total"] += 1
            kind["available"] += int(self.available(p))
        return out

    # Everything a log line, error or response must never contain: every key of every lane.
    def secrets(self) -> list[str]:
        keys = {p.key for p in self.providers if p.key}
        keys |= {p.key for name in ("scan", "assistant") for p in load(name) if p.key}
        keys |= {secret for p in self.providers if p.local and (secret := urlsplit(p.base).password)}  # a password in the local server's address
        return sorted(keys, key=len, reverse=True)

    def hidden_names(self) -> list[str]:
        out = []
        for p in self.providers:
            out += [p.model, p.host]
        return [n for n in out if len(n) > 3]


def _blank_health() -> dict:
    return {"errors": {}, "lastSuccess": None, "latencyMs": None, "promptTokens": 0, "cachedTokens": 0}


def note_latency(p: Provider, seconds: float) -> None:
    with _lock:
        _health.setdefault(p.provider, _blank_health())["latencyMs"] = round(seconds * 1000)


def health_of(provider: str) -> dict:
    """This process's view of a provider: {"errors", "lastSuccess", "latencyMs"}. Kept in memory, so counted since it started."""
    with _lock:
        h = _health.get(provider) or _blank_health()
        return {**h, "errors": dict(h["errors"])}


def note_cached(p: Provider, body: object) -> None:
    """Keep what an answer says about the vendor's prompt cache (measured, for the admin panel)."""
    usage = body.get("usage") if isinstance(body, dict) else None
    details = usage.get("prompt_tokens_details") if isinstance(usage, dict) else None
    if isinstance(details, dict) and isinstance(usage.get("prompt_tokens"), int):
        with _lock:
            h = _health.setdefault(p.provider, _blank_health())
            h["promptTokens"] += usage["prompt_tokens"]
            h["cachedTokens"] += details.get("cached_tokens") or 0


def spend_lane(p: Provider) -> str:
    return allowance_lane.get() or p.lane


def lane_used(provider: str, lane_name: str) -> int:
    return _lane_used.get((provider, lane_name), 0)


def set_lane_used(rows: dict[tuple[str, str], int]) -> None:
    """The ledger's totals, which every process writes to (app.allowance)."""
    with _lock:
        _lane_used.clear()
        _lane_used.update(rows)


class Gate:
    """Keeps one provider well under its limits: requests at once, and requests and input tokens per minute. One at a time for
    a while after a 429. `enter` never blocks; the callers wait in their own way (`pace`, `apace`)."""

    def __init__(self, concurrency: int, requests: int, tokens: int, clock=time.monotonic):
        self.concurrency, self.requests, self.tokens, self.clock = concurrency, requests, tokens, clock
        self.active = 0
        self.lowered_until = 0.0
        self._recent: list[tuple[float, int]] = []
        self._lock = threading.Lock()

    def enter(self, tokens: int) -> bool:
        with self._lock:
            now = self.clock()
            self._recent = [(t, n) for t, n in self._recent if t > now - 60]
            spent = sum(n for _, n in self._recent)
            over = (self.requests and len(self._recent) >= self.requests) or (self.tokens and self._recent and spent + tokens > self.tokens)
            if self.active >= (1 if now < self.lowered_until else self.concurrency) or over:
                return False
            self.active += 1
            self._recent.append((now, tokens))
            return True

    def leave(self) -> None:
        with self._lock:
            self.active -= 1

    def lower(self, seconds: float = 60) -> None:
        with self._lock:
            self.lowered_until = self.clock() + seconds


def _gate(p: Provider) -> Gate | None:
    if not p.concurrency:
        return None
    with _lock:
        return _gates.setdefault(p.provider, Gate(p.concurrency, *p.per_minute))


def lower_pace(p: Provider) -> None:
    if gate := _gate(p):
        gate.lower()


@contextlib.contextmanager
def pace(p: Provider, tokens: int, stop: threading.Event | None = None):
    """Blocks a thread until the provider's pace allows this request (the gateway's request threads). Not paced: goes straight on."""
    gate = _gate(p)
    if gate is None:
        yield
        return
    stop = stop or threading.Event()
    while not gate.enter(tokens):
        if stop.wait(0.05):
            raise httpx.ReadTimeout("stopped while waiting for a turn")
    try:
        yield
    finally:
        gate.leave()


@contextlib.asynccontextmanager
async def apace(p: Provider, tokens: int):
    """The same for a coroutine; polled, so a cancelled request never leaves a turn taken."""
    gate = _gate(p)
    if gate is None:
        yield
        return
    while not gate.enter(tokens):
        await asyncio.sleep(0.05)
    try:
        yield
    finally:
        gate.leave()


def _rate_limit_cooldown() -> float:
    raw = _env().get("LLM_COOLDOWN_SECONDS", "")
    return float(raw) if raw.replace(".", "", 1).isdigit() else COOLDOWN_DEFAULT


def chain(native: bool = False) -> Chain:
    """The providers of the current lane (see `lane`). `native`: include providers with their own wire format (app.llm only)."""
    return Chain(native=native)


def unavailable(role: str, access: Access, what: str | None = None) -> str:
    """Why no provider may serve `role` for this repository, in plain words (no provider is named). `what` names the
    feature when it isn't the engine of that role (e.g. "assistant")."""
    engine = what or ("code review engine" if role == "review" else "security engine")
    if access.mode == "local":
        local = next((p for p in Chain().providers if p.local), None)
        if local is None:
            return f"Local mode: no local model is set up on this server, so the {engine} can't run"
        return f"Local mode: the local model isn't set up to serve the {engine}, so it stays off"
    if access.mode == "hybrid":
        if route("hybrid", lane.get(), access.step) == "cloud":
            return "Hybrid mode: no cloud service approved for this repository is set up for this step, so it can't run"
        return f"Hybrid mode: no local model can serve the {engine}, so it can't run"
    if access.mode == "cloud" and not access.public and any(not p.local and role in p.roles for p in Chain().providers):
        return PRIVATE_NEEDS_APPROVAL
    return f"{engine[0].upper()}{engine[1:]} not configured"


@dataclass
class Status:
    """What `python -m app.check_providers` reports per provider."""

    name: str
    roles: list[str]
    result: str = ""
    cap: int | None = None
    detail: list[str] = field(default_factory=list)
