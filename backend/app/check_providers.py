"""`python -m app.check_providers`: one tiny request to each configured provider, and one tiny tool-calling request.

Prints, per provider, only OK / rate-limited / invalid-key / unreachable (or model-error when the
endpoint answered but refused the model; not-detected for a local model that isn't running), the roles it serves, its request cap, whether it takes only public
repositories, whether tool calls work, and its token budget (used / left, counts only). With a key pool it asks every key
once and prints how many keys are configured, answered and were rejected, naming keys by position only ("key 2"). Never a
key or any part of one. The requests count against the provider's token budget, and a provider whose budget is spent is not
called. `--lane assistant` checks the assistant's lane (AGENT_PROVIDERS) instead of the scan lane."""

import json

import httpx

from app import providers
from app.config import settings

OK, LIMITED, INVALID, UNREACHABLE, MODEL, NOT_DETECTED = "OK", "rate-limited", "invalid-key", "unreachable", "model-error", "not-detected"
TOOLS_WORK, TOOLS_NOT_USED, TOOLS_REFUSED, TOOLS_UNKNOWN = "work", "answered-without-calling", "not-supported", "unknown"
NEEDS = 400  # tokens one check may spend (prompt and answer, generously)
STATUS_TOOL = {
    "type": "function",
    "function": {
        "name": "report_status",
        "description": "Report the status word.",
        "parameters": {"type": "object", "properties": {"word": {"type": "string"}}, "required": ["word"]},
    },
}


def _post(provider: providers.Provider, body: dict, transport: httpx.BaseTransport | None) -> httpx.Response | None:
    try:
        with httpx.Client(timeout=45, transport=transport) as client:
            r = client.post(provider.base.rstrip("/") + "/chat/completions", headers=provider.headers(), json={"model": provider.model, "stream": False, **provider.body_extra("review"), **body})
    except httpx.HTTPError:
        return None
    if r.status_code == 200:
        try:
            if used := providers.usage_of(r.json()):
                providers.Chain([provider]).spend(provider, *used)
        except ValueError:
            pass
    return r


def check_anthropic(provider: providers.Provider) -> str:
    """One tiny request through Anthropic's own Messages API (app.anthropic_api), mapped to the same statuses."""
    import asyncio

    import anthropic

    from app import anthropic_api

    try:
        message = asyncio.run(anthropic_api.complete(provider, [{"role": "user", "content": "Reply with OK."}], 16, "review", 45))
    except (anthropic.AuthenticationError, anthropic.PermissionDeniedError):
        return INVALID
    except anthropic.RateLimitError:
        return LIMITED
    except anthropic.APIStatusError as e:
        return UNREACHABLE if e.status_code >= 500 else MODEL
    except anthropic.APIConnectionError:
        return UNREACHABLE
    providers.Chain([provider], native=True).spend(provider, *anthropic_api.usage_of(message))
    return OK


def check(provider: providers.Provider, transport: httpx.BaseTransport | None = None) -> str:
    if provider.api == "anthropic":
        return check_anthropic(provider)
    r = _post(provider, {"messages": [{"role": "user", "content": "Reply with OK."}], "max_tokens": 4 + provider.room(), "temperature": provider.temperature(0.2)}, transport)
    if r is None:
        return NOT_DETECTED if provider.local else UNREACHABLE  # the local model isn't running on this machine
    if r.status_code == 200:
        return OK
    if r.status_code in (401, 403):
        return INVALID
    if r.status_code == 429:
        return LIMITED
    if r.status_code >= 500:
        return UNREACHABLE
    return MODEL


def check_tools(provider: providers.Provider, transport: httpx.BaseTransport | None = None) -> str:
    """Does the endpoint take a tool definition and answer with a tool call? (The security engine depends on it.)"""
    r = _post(
        provider,
        {
            "messages": [{"role": "user", "content": "Call the report_status tool with word set to ok."}],
            "tools": [STATUS_TOOL], "tool_choice": "auto", "max_tokens": 120 + provider.room(), "temperature": provider.temperature(0),
        },
        transport,
    )
    if r is None or r.status_code >= 500 or r.status_code in (401, 403, 429):
        return TOOLS_UNKNOWN
    if r.status_code != 200:
        return TOOLS_REFUSED  # 400 / 404 / 422: it did not accept the tool definition
    try:
        calls = r.json()["choices"][0]["message"].get("tool_calls") or []
        return TOOLS_WORK if calls and calls[0]["function"]["name"] == "report_status" and isinstance(json.loads(calls[0]["function"].get("arguments") or "{}"), dict) else TOOLS_NOT_USED
    except (ValueError, KeyError, IndexError, TypeError, AttributeError):
        return TOOLS_NOT_USED


def line(chain: providers.Chain, p: providers.Provider, status: str, tools: str | None) -> str:
    cap = chain.cap(p)
    roles = ", ".join(sorted(p.roles)) or "none (no known role listed)"
    if p.roles_default:
        roles += " (ROLES blank: all)"
    parts = [f"{p.provider:<12} {status:<13} roles: {roles:<34} request cap: {cap if cap else 'none set'}"]
    if "security" in p.roles and not settings.security_engine_enabled:
        parts.append("security role unused: SECURITY_ENGINE_ENABLED=false")
    if p.public_only:
        parts.append("public repositories only")
    if p.local:
        parts.append("local: private-safe, used by Hybrid and Local modes")
    elif p.private_ok:
        parts.append("private_ok: may be the Hybrid cloud fallback for private repositories")
    if p.api == "anthropic":
        parts.append("Anthropic's own API: serves the assistant, fixes, explanations, chat and re-checks, not the engines' containers")
    elif tools is not None:
        parts.append(f"tool calls: {tools}")
    if p.token_budget is not None:
        used, left = p.token_budget - (chain.budget_left(p) or 0), chain.budget_left(p)
        parts.append(f"tokens: {used} used, {left} left of {p.token_budget}")
    return "  |  ".join(parts)


def pool_summary(results: list[tuple[int, str]]) -> str:
    """"keys: 3 configured, 2 answered, 1 rejected (key 2)" from [(position, status)]: positions only, never a key."""
    answered = [n for n, st in results if st == OK]
    rejected = [n for n, st in results if st == INVALID]
    other = [f"key {n} {st}" for n, st in results if st not in (OK, INVALID)]
    text = f"keys: {len(results)} configured, {len(answered)} answered, {len(rejected)} rejected"
    if rejected:
        text += f" ({', '.join(f'key {n}' for n in rejected)})"
    if other:
        text += f"; {', '.join(other)}"
    return text


def main(argv: list[str] = ()) -> None:
    import argparse

    parser = argparse.ArgumentParser(description="Check each configured model provider (and each key of a pool), by position only.")
    parser.add_argument("--lane", choices=("scan", "assistant"), default="scan")
    lane = parser.parse_args(list(argv)).lane
    chain = providers.Chain(providers.load(lane), native=True)
    if not chain.providers:
        raise SystemExit("No provider is configured: set LLM_PROVIDERS and each LLM_<NAME>_API_KEY (or _KEYS) / _MODEL in backend/.env.local (python -m app.setup_keys).")
    pools: dict[str, list[providers.Provider]] = {}
    for p in chain.providers:
        pools.setdefault(p.provider, []).append(p)
    for slots in pools.values():
        first = slots[0]
        if (left := chain.budget_left(first)) is not None and left < NEEDS:
            print(line(chain, first, "not-called", None) + "  |  token budget too low for a check")
            continue
        results = [(p.slot, check(p)) for p in slots]
        ok = next((p for p, (_, st) in zip(slots, results) if st == OK), None)
        status = OK if ok else results[0][1]
        text = line(chain, first, status, check_tools(ok) if ok and ok.api == "openai" else None)
        if len(slots) > 1:
            text += "  |  " + pool_summary(results) + f"  |  strategy: {first.strategy}"
        print(text)


if __name__ == "__main__":
    import sys

    main(sys.argv[1:])
