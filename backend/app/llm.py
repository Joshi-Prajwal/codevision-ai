"""One model call for the assistant (explanations, fixes, chat), through the same provider chain the engines use.

The chain decides who is asked: the first provider that is configured for the review role, may see this
repository (public-only providers are for public repositories), isn't cooling down, can take a request this
size and has the token budget for it. A failure another provider might not share (rate limit, quota, rejected
key, outage, too big) puts that provider on the shared cooldown and the next one is tried. When none is left the
caller gets Unavailable, never a made-up answer. Keys, hosts and model names stay in this module's process.

Each answer's tokens (from its usage) are counted against the provider's budget. A model's reasoning (the
`reasoning_content` field, or <think> blocks inside the text) is never kept, stored, logged or shown.

Secrets are masked here too, the last step before anything leaves this process, whichever side it goes to. A local model is
asked by streaming, one request at a time (app.local_model), and its tokens count against no cloud limit."""

import asyncio
import json
import logging
import random
import re
import time
from collections.abc import Callable

import anthropic
import httpx

from app import anthropic_api, clone, local_model, providers
from app.gateway import BAD_KEY, QUOTA

log = logging.getLogger("codevision.llm")
ROLE = "review"
TIMEOUT = 60
# Tests swap this for httpx.MockTransport.
transport: httpx.AsyncBaseTransport | None = None
# A provider with a profile (app.profiles): how a busy or failing endpoint is asked again before its key rests.
RETRIES = 3
BACKOFF_FIRST, BACKOFF_CAP = 1.0, 30.0
RETRY_STATUS = (429, 500, 502, 503, 504)
PLAN_TOOL = "make_plan"
NATIVE_NOTE = "\n\nThis endpoint takes tool calls directly: call the tools you are offered instead of writing the JSON object (make_plan for a checklist), and write your final answer to the developer as plain markdown."
TRIMMED = "Some of the context was left out to fit the model's limit"

_TOO_BIG = re.compile(r"too large|too long|context.{0,12}(length|window)|maximum context|reduce the length|request entity|tokens? per (request|minute).{0,40}(limit|exceed)", re.I)
_THINK = re.compile(r"<think>.*?</think>\s*", re.S | re.I)


class Unavailable(Exception):
    """No model endpoint could answer right now."""


class LimitReached(Unavailable):
    """The account's usage limit for this lane is used up (app.limits): no endpoint was asked. `message` says which and when
    it resets."""

    def __init__(self, message: str):
        self.message = message
        super().__init__(message)


def unavailable_message(e: Unavailable) -> str | None:
    """The usage-limit message when that is why, else None (the caller says the endpoints are unavailable)."""
    return e.message if isinstance(e, LimitReached) else None


def strip_reasoning(text: str) -> str:
    """The answer without any inline reasoning: closed <think> blocks, and an unclosed one to the end."""
    text = _THINK.sub("", text)
    return re.sub(r"<think>.*\Z", "", text, flags=re.S | re.I).strip()


def _body_text(r: httpx.Response) -> str:
    try:
        return r.text[:600]
    except Exception:  # noqa: BLE001
        return ""


async def complete(
    messages: list[dict], max_tokens: int = 900, temperature: float = 0.2, public: "bool | providers.Access" = False, role: str = ROLE, spent: list[int] | None = None, timeout: float = TIMEOUT,
    tools: list[dict] | None = None, schema: dict | None = None, on_text: Callable[[str], None] | None = None, notes: list[str] | None = None, answer_only: bool = False,
) -> str:
    """The assistant's reply text for `messages` (OpenAI chat format). `public`: the repository's providers.Access, so
    only the providers its privacy mode allows are asked (a bool: it is public, Cloud mode); `role`: whose providers; `timeout`: how
    long one endpoint may take before the next is tried. Raises Unavailable (LimitReached when the account's usage limit for
    this lane is used up: then no endpoint is asked).

    What a provider's profile says it supports, it gets; any other provider ignores these and answers as before. `tools`: its
    tool calls come back as one step of app.agent.protocol, and plain text as a final answer; `answer_only`: it may not call one
    this time. `schema`: {"name", "schema"}, the
    JSON it must answer with (the caller still validates). `on_text`: called with each piece of a streamed answer. `notes`: gets
    a plain sentence when something was left out to fit."""
    from app import allowance, killswitch, limits, usage  # (imports the database layer; llm itself is used by command-line tools too)

    if await killswitch.engaged():
        raise LimitReached(killswitch.STOPPED)
    await allowance.sync()
    scan_work = providers.allowance_lane.set("scan") if providers.access_of(public).step == "fix" else None  # a fix asked for in the chat too
    messages = [{**m, "content": clone.mask_secrets(m["content"])} for m in messages]
    estimate = providers.estimate_tokens(sum(len(m["content"]) for m in messages)) + max_tokens
    try:
        held = None if providers.chain(native=True).local_only(role, public) else await limits.reserve(providers.owner.get(), providers.lane.get(), estimate)
    except limits.Exhausted as e:
        raise LimitReached(str(e)) from None
    try:
        return await _complete(messages, max_tokens, temperature, public, role, spent, timeout, tools, schema, on_text, notes, answer_only)
    finally:
        if scan_work is not None:
            providers.allowance_lane.reset(scan_work)
        await usage.flush()  # the tokens just spent, on the Usage page and in the usage limits
        await limits.release(held)


async def _anthropic(chain: "providers.Chain", provider: "providers.Provider", messages: list[dict], max_tokens: int, role: str, timeout: float, tokens: int) -> tuple[str | None, tuple[int, int] | None]:
    """One request to Anthropic's own API (app.anthropic_api). Returns (text, usage); (None, usage) for a refusal; (None, None)
    for a failure, which rests this key exactly as the OpenAI-compatible path does (rejected key, missing model, too big, rate
    limit, outage)."""
    try:
        message = await anthropic_api.complete(provider, messages, max_tokens, role, timeout)
    except (anthropic.AuthenticationError, anthropic.PermissionDeniedError):
        chain.cool(provider, "auth")
        log.warning("assistant request to provider %s was refused: the key was rejected", provider.label)  # position only, never the key
        return None, None
    except anthropic.NotFoundError:
        chain.cool(provider, "model")
        return None, None
    except anthropic.RateLimitError as e:
        chain.cool(provider, "rate_limit", providers.COOLDOWN_CAP if QUOTA.search(str(e.message)) else providers.retry_after(e.response.headers))
        return None, None
    except anthropic.APIStatusError as e:
        if e.status_code == 413 or (e.status_code == 400 and _TOO_BIG.search(str(e.message))):
            chain.learn_cap(provider, max(1, tokens - 1))
        elif e.status_code >= 500:  # 500, and 529 overloaded
            chain.cool(provider, "outage")
        elif e.status_code == 400 and BAD_KEY.search(str(e.message)):
            chain.cool(provider, "auth")
        else:
            chain.cool(provider, "model", 120)
        log.warning("assistant request to provider %s answered %d", provider.label, e.status_code)
        return None, None
    except anthropic.APIConnectionError:  # unreachable, or silent past the timeout (APITimeoutError)
        chain.cool(provider, "outage")
        return None, None
    used = anthropic_api.usage_of(message)
    if message.stop_reason == "refusal":  # the whole fallback chain declined this request: another provider may answer it
        return None, used
    return anthropic_api.text_of(message), used


async def _streamed(client: httpx.AsyncClient, provider: "providers.Provider", body: dict, seconds: float, on_text: Callable[[str], None] | None = None) -> httpx.Response:
    """One streamed request, collected into a response like any other (its text, tool calls and usage). A server that answers
    without streaming comes back as it is. Closing the stream (a cancelled turn) ends the request upstream."""
    async with client.stream("POST", provider.base.rstrip("/") + "/chat/completions", headers=provider.headers(), json=body, timeout=seconds) as r:
        if r.status_code != 200 or "text/event-stream" not in r.headers.get("content-type", ""):
            await r.aread()
            return r
        text, usage = [], None
        calls: dict[int, dict] = {}
        async for line in r.aiter_lines():
            if not line.startswith("data:") or line.endswith("[DONE]"):
                continue
            try:
                event = json.loads(line[5:])
            except ValueError:
                continue
            usage = event.get("usage") or usage
            for choice in event.get("choices") or []:
                delta = choice.get("delta") or {}
                if piece := delta.get("content"):
                    text.append(piece)
                    if on_text:
                        on_text(piece)
                for part in delta.get("tool_calls") or []:
                    call = calls.setdefault(part.get("index", 0), {"name": "", "arguments": ""})
                    call["name"] += (part.get("function") or {}).get("name") or ""
                    call["arguments"] += (part.get("function") or {}).get("arguments") or ""
    message: dict = {"content": "".join(text)}
    if calls:
        message["tool_calls"] = [{"function": calls[i]} for i in sorted(calls)]
    return httpx.Response(200, json={"choices": [{"message": message}], **({"usage": usage} if usage else {})})


async def _local(client: httpx.AsyncClient, provider: "providers.Provider", messages: list[dict], max_tokens: int, temperature: float, role: str) -> httpx.Response:
    """One streamed request to the local model, in its queue and within its time."""
    body = {"model": provider.model, "messages": messages, "max_tokens": max_tokens, "temperature": temperature, "stream": True, "stream_options": {"include_usage": True}, **provider.body_extra(role)}
    seconds = local_model.timeout()
    async with local_model.aslot():
        try:
            async with asyncio.timeout(seconds):
                return await _streamed(client, provider, body, seconds)
        except TimeoutError:
            raise httpx.ReadTimeout("the local model took too long") from None


def _smaller(messages: list[dict]) -> list[dict]:
    """The same request with its longest part cut to half, keeping both ends. Never the system prompt."""
    i = max(range(len(messages)), key=lambda n: -1 if messages[n]["role"] == "system" else len(messages[n]["content"]))
    text = messages[i]["content"]
    keep = len(text) // 4
    return [*messages[:i], {**messages[i], "content": f"{text[:keep]}\n[...left out to fit...]\n{text[-keep:]}"}, *messages[i + 1:]]


async def _remote(
    client: httpx.AsyncClient, provider: "providers.Provider", messages: list[dict], max_tokens: int, temperature: float, role: str, step: str, tokens: int, timeout: float,
    tools: list[dict] | None, schema: dict | None, on_text: Callable[[str], None] | None, notes: list[str] | None, answer_only: bool = False,
) -> httpx.Response:
    """One answer from a cloud endpoint, in its pace. A provider with a profile is asked again here after a 429 or an outage (with
    backoff and jitter, never sooner than Retry-After) and once with a smaller request after context_length_exceeded. httpx does
    not follow redirects, so the Authorization header only ever goes to the configured base."""
    attempt, trimmed = 0, False
    offered = tools if provider.supports("tools") else None
    while True:
        sent = [{**messages[0], "content": messages[0]["content"] + NATIVE_NOTE}, *messages[1:]] if offered else messages
        body = {"model": provider.model, "messages": sent, "max_tokens": max_tokens + provider.room(step), "temperature": provider.temperature(temperature), "stream": False, **provider.body_extra(role, step)}
        if offered:
            body["tools"] = offered
            if answer_only:
                body["tool_choice"] = "none"
        if schema and provider.supports("structured"):
            body["response_format"] = {"type": "json_schema", "json_schema": {**schema, "strict": True}}
        started = time.monotonic()
        async with providers.apace(provider, tokens):
            if on_text and provider.supports("streaming"):
                r = await _streamed(client, provider, {**body, "stream": True, "stream_options": {"include_usage": True}}, timeout, on_text)
            else:
                r = await client.post(provider.base.rstrip("/") + "/chat/completions", headers=provider.headers(), json=body)
        providers.note_latency(provider, time.monotonic() - started)
        if provider.profile is None:
            return r
        if r.status_code == 400 and not trimmed and _TOO_BIG.search(_body_text(r)):
            trimmed, messages = True, _smaller(messages)
            if notes is not None:
                notes.append(TRIMMED)
            continue
        asked = providers.retry_after(r.headers) or 0
        if r.status_code not in RETRY_STATUS or attempt >= RETRIES or asked > BACKOFF_CAP:
            return r
        if r.status_code == 429:
            providers.lower_pace(provider)
        await asyncio.sleep(max(asked, min(BACKOFF_CAP, BACKOFF_FIRST * 2**attempt) * random.uniform(0.75, 1.25)))
        attempt += 1


def _step_of(message: dict) -> str | None:
    """A message from an endpoint that was offered tools, as one step of app.agent.protocol: its first tool call (the loop runs
    one step at a time), or its text as the final answer. A step the model wrote out as JSON stays as it is."""
    calls = message.get("tool_calls") or []
    if calls:
        function = calls[0].get("function") or {}
        try:
            args = json.loads(function.get("arguments") or "{}")
        except ValueError:
            args = None
        if function.get("name") == PLAN_TOOL:
            return json.dumps({"thought_summary": "", "plan": args.get("steps") if isinstance(args, dict) else None})
        return json.dumps({"thought_summary": "", "action": {"tool": function.get("name"), "args": args}})
    text = message.get("content")
    if not isinstance(text, str) or not text.strip():
        return None
    try:
        data = json.loads(text)
    except ValueError:
        data = None
    if isinstance(data, dict) and {"action", "plan", "final"} & set(data):
        return text
    return json.dumps({"thought_summary": "", "final": text})


async def _complete(
    messages: list[dict], max_tokens: int, temperature: float, public: "bool | providers.Access", role: str, spent: list[int] | None, timeout: float,
    tools: list[dict] | None = None, schema: dict | None = None, on_text: Callable[[str], None] | None = None, notes: list[str] | None = None, answer_only: bool = False,
) -> str:
    chain = providers.chain(native=True)
    step = providers.access_of(public).step
    prompt = providers.estimate_tokens(sum(len(m["content"]) for m in messages))
    tokens = prompt + max_tokens
    tried: set[str] = set()
    previous = None
    async with httpx.AsyncClient(transport=transport, timeout=timeout) as client:
        while (provider := chain.pick(role, tokens, tried, public=public)) is not None:
            tried.add(provider.name)
            if previous is not None:
                chain.note_switch(previous, provider)
            previous = provider
            if provider.api == "anthropic":
                text, used = await _anthropic(chain, provider, messages, max_tokens, role, timeout, tokens)
                if used is None:
                    continue
                chain.spend(provider, *used)
                providers.count_step(provider)
                if spent is not None:
                    spent.append(sum(used))
                if text is None:
                    continue  # a refusal: not this key's fault, the next provider is asked
                if text.strip():
                    return text
                chain.cool(provider, "outage", 30)  # an empty answer: let another endpoint try
                continue
            try:
                if provider.local:
                    r = await _local(client, provider, messages, max_tokens, temperature, role)
                else:
                    r = await _remote(client, provider, messages, max_tokens, temperature, role, step, tokens, timeout, tools, schema, on_text, notes, answer_only)
            except httpx.HTTPError:  # unreachable, or silent past the timeout: this key sits out, the next one is tried
                chain.cool(provider, "outage")
                continue
            if r.status_code == 200:
                try:
                    data = r.json()
                    message = data["choices"][0]["message"]
                    text = _step_of(message) if tools and provider.supports("tools") else message["content"]
                except (ValueError, KeyError, IndexError, TypeError, AttributeError):
                    data, text = None, None
                used = providers.usage_of(data) or (prompt, providers.estimate_tokens(len(text or "")))  # no usage in the answer: the estimate
                if isinstance(text, str):
                    text = strip_reasoning(text)
                chain.spend(provider, *used)
                providers.note_cached(provider, data)
                if spent is not None:
                    spent.append(sum(used))  # the caller's own count (the assistant's session budget)
                if isinstance(text, str) and text.strip():
                    providers.count_step(provider)
                    return text
                chain.cool(provider, "outage", 30)  # an empty or malformed answer: let another endpoint try
                continue
            body = _body_text(r)
            if r.status_code in (401, 403) or (r.status_code == 400 and BAD_KEY.search(body)):
                chain.cool(provider, "auth")
            elif r.status_code == 402:  # billing or quota: never asked again for now, and no other key of this pool either
                chain.cool(provider, "quota")
            elif r.status_code == 404:
                chain.cool(provider, "model")
            elif r.status_code == 413 or (r.status_code == 400 and _TOO_BIG.search(body)):
                chain.learn_cap(provider, max(1, tokens - 1))
            elif r.status_code == 429:
                # Out of quota: it won't be back soon. Busy: as long as the endpoint asks (Retry-After), else the default.
                chain.cool(provider, "rate_limit", providers.COOLDOWN_CAP if QUOTA.search(body) else providers.retry_after(r.headers))
            elif r.status_code >= 500:
                chain.cool(provider, "outage")
            else:
                chain.cool(provider, "model", 120)  # a 400 we don't understand: this endpoint can't do this request
            log.warning("assistant request to provider %s answered %d", provider.label, r.status_code)  # server log only, key by position
    if out := chain.used_up(role, public, tokens):
        raise LimitReached(out)
    raise Unavailable
