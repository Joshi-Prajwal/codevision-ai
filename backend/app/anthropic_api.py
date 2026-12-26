"""Claude through Anthropic's own Messages API, with the official `anthropic` SDK (POST /v1/messages).

Used by app.llm for a provider whose `api` is "anthropic" (LLM_PROVIDERS lists `anthropic`), through the same key pools,
lanes, budgets, privacy modes and cooldowns as every other provider: this module only translates one request and its answer.

* The chat-format messages app.llm builds become the Messages API's shape: the system text goes in `system`, the rest are
  alternating user / assistant turns (consecutive turns of one role are joined).
* Thinking can't be turned off on the current models, so its depth is set with `output_config.effort` ("low" unless the
  provider's thinking switch for the role is on), and `max_tokens` gets room for it. No sampling parameters are sent
  (the API rejects them).
* A refusal by the model is answered by the API's own server-side fallback (`fallbacks: "default"`, beta
  server-side-fallback-2026-07-01); if the whole chain still refuses, app.llm moves on to the next provider.
* The SDK never retries (max_retries=0): a rate limit, a rejected key, a timeout or an outage is handed to the chain, which
  rests that key and tries the next one. Keys stay in this process; logs name a key by its position only."""

import anthropic
import httpx2

from app import providers

# Tests swap this for httpx2.MockTransport (the SDK talks httpx2, the maintained fork of httpx).
transport: httpx2.AsyncBaseTransport | None = None
FALLBACK_BETA = "server-side-fallback-2026-07-01"
THINKING_ROOM = 4096  # output tokens thinking may use on top of what the caller asked for


def request(messages: list[dict]) -> tuple[str, list[dict]]:
    """(system text, Messages API turns) from chat-format messages. The first turn is always the user's."""
    system = "\n\n".join(str(m["content"]) for m in messages if m["role"] == "system")
    turns: list[dict] = []
    for m in messages:
        if m["role"] == "system":
            continue
        role = "assistant" if m["role"] == "assistant" else "user"
        if turns and turns[-1]["role"] == role:
            turns[-1]["content"] += "\n\n" + str(m["content"])
        else:
            turns.append({"role": role, "content": str(m["content"])})
    if not turns or turns[0]["role"] != "user":
        turns.insert(0, {"role": "user", "content": "Go on."})
    return system, turns


def text_of(message) -> str:
    """The answer's text blocks, joined (thinking and fallback blocks are never kept)."""
    return "".join(block.text for block in message.content if getattr(block, "type", None) == "text")


def usage_of(message) -> tuple[int, int]:
    """(prompt tokens, completion tokens) from the answer's usage, cache reads and writes included."""
    u = message.usage
    prompt = (u.input_tokens or 0) + (getattr(u, "cache_creation_input_tokens", 0) or 0) + (getattr(u, "cache_read_input_tokens", 0) or 0)
    return prompt, u.output_tokens or 0


async def complete(provider: "providers.Provider", messages: list[dict], max_tokens: int, role: str, timeout: float):
    """One Messages API request. Returns the SDK's message. Raises the SDK's typed errors (anthropic.RateLimitError,
    AuthenticationError, PermissionDeniedError, NotFoundError, APIStatusError, APITimeoutError, APIConnectionError) for
    app.llm to turn into a cooldown."""
    system, turns = request(messages)
    thinking_on = dict(provider.thinking).get(role)
    client = anthropic.AsyncAnthropic(
        api_key=provider.key, base_url=provider.base, max_retries=0, timeout=timeout,
        http_client=anthropic.DefaultAsyncHttpxClient(transport=transport) if transport is not None else None,
    )
    async with client:
        return await client.beta.messages.create(
            model=provider.model,
            max_tokens=max_tokens + THINKING_ROOM,
            system=system or anthropic.NOT_GIVEN,
            messages=turns,
            output_config={"effort": "medium" if thinking_on else "low"},
            betas=[FALLBACK_BETA],
            fallbacks="default",
        )
