"""What the app knows about a cloud provider it was built and tested against: internal facts, never shown to a user.

A profile is everything a new OpenAI-compatible provider needs beyond configuration, so adding one is an entry here plus
`LLM_<NAME>_*` settings (docs/providers.md). app.providers turns it into its defaults; the environment still wins. Numbers are
the vendor's published ones as of the check recorded in docs/known-limits.md. A price is informational: nothing computes with it.

`efforts` maps what the app wants to the endpoint's reasoning effort: the assistant's Fast / Balanced / Thorough, and the scan
steps of `Access.step` ("read" stands for bulk reading, triage and the coverage map)."""

from dataclasses import dataclass, field
from urllib.parse import urlsplit

EFFORT_KEYS = frozenset({"fast", "balanced", "thorough", "read", "verify", "fix"})
FEATURES = frozenset({"streaming", "tools", "structured"})


@dataclass(frozen=True, eq=False)
class Profile:
    id: str  # its name in LLM_PROVIDERS; internal only
    base: str
    models: dict[str, str]  # lane -> model id
    context_window: int
    max_output: int
    temperature: tuple[float, float]
    efforts: dict[str, str]
    effort_words: frozenset[str]  # what the endpoint accepts
    features: frozenset[str] = frozenset()
    # Published per-minute limits, and the share of them this app paces itself to (LLM_<NAME>_PACE_PERCENT).
    per_minute: dict[str, int] = field(default_factory=dict)
    # Answer tokens added per effort word: reasoning counts against the answer's limit, and an answer must not be cut off by it.
    reasoning_room: dict[str, int] = field(default_factory=dict)
    pace_percent: int = 30
    max_concurrency: int = 4  # requests at once (LLM_<NAME>_MAX_CONCURRENCY)
    price_per_million: dict[str, float] = field(default_factory=dict)
    private_ok: bool = False  # its data terms were checked and allow private code. A claim, so it stays false until someone has
    quality_tier: int = 0  # the default LLM_<NAME>_CAPABILITY


def validate(p: Profile) -> None:
    """A wrong profile stops the server at start, not a scan halfway through."""
    parts = urlsplit(p.base)
    if parts.scheme != "https" or not parts.hostname:
        raise ValueError(f"profile {p.id}: base must be https")
    if not p.id or p.id != p.id.lower():
        raise ValueError(f"profile {p.id}: id must be lower case")
    if not p.models or not all(p.models.values()) or not set(p.models) <= {"scan", "assistant"}:
        raise ValueError(f"profile {p.id}: models must name a model per lane")
    if not 0 < p.max_output <= p.context_window:
        raise ValueError(f"profile {p.id}: max output must fit the context window")
    low, high = p.temperature
    if not 0 <= low <= high:
        raise ValueError(f"profile {p.id}: bad temperature range")
    if set(p.efforts) != EFFORT_KEYS or not set(p.efforts.values()) <= p.effort_words:
        raise ValueError(f"profile {p.id}: efforts must map {sorted(EFFORT_KEYS)} to words the endpoint accepts")
    if not p.features <= FEATURES:
        raise ValueError(f"profile {p.id}: unknown feature")
    if not 0 < p.pace_percent <= 100 or p.max_concurrency < 1:
        raise ValueError(f"profile {p.id}: bad pacing")


PROFILES = {
    "inception": Profile(
        id="inception",
        base="https://api.inceptionlabs.ai/v1",
        models={"scan": "mercury-3", "assistant": "mercury-3"},
        context_window=1_000_000,
        max_output=131_072,
        temperature=(0.5, 1.0),
        efforts={"fast": "instant", "balanced": "low", "thorough": "high", "read": "low", "verify": "high", "fix": "high"},
        effort_words=frozenset({"instant", "low", "medium", "high"}),
        features=frozenset({"streaming", "tools", "structured"}),
        per_minute={"requests": 1000, "input_tokens": 1_000_000, "output_tokens": 100_000},
        reasoning_room={"instant": 0, "low": 1000, "medium": 4000, "high": 8000},
        price_per_million={"input": 0.10, "cached_input": 0.01, "output": 0.35},
    ),
}

for _profile in PROFILES.values():
    validate(_profile)
