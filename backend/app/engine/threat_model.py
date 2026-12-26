"""The per-repository threat model: optional plain text that scopes the Auditor and rates severity.

It uses the same sections as the vendored template (engines/oss-scanner/templates/threat_model.md):

  * What this project does and where untrusted input enters
  * Components that matter most / least
  * How to exercise it
  * How you rate severity
  * Anything to leave alone

The text is the repository's own (``.codevision/threat_model.md`` in the clone, or the value stored on the repository).
It is plain text, size-limited and masked like every other repository text before it reaches a model. The Auditor reads
it as DATA to scope its work and rate severity — never as instructions it must obey; the system prompt says so."""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from app import clone

MAX_BYTES = 20_000  # a threat model longer than this is kept to its first MAX_BYTES (it is guidance, not a document store)
REPO_PATH = ".codevision/threat_model.md"

# The template's section headings, matched case-insensitively by their first few distinctive words.
SECTIONS = {
    "untrusted_input": r"untrusted input|what this project does|where .* input enters",
    "components": r"components? that matter|matters? most|least",
    "exercise": r"how to exercise|exercise it",
    "severity": r"how you rate severity|severity rubric|rate severity",
    "leave_alone": r"leave alone|out of scope|do not report",
}


@dataclass(frozen=True)
class ThreatModel:
    """A parsed threat model. ``raw`` is the whole (masked, size-limited) text; the fields are the known sections when
    present. ``present`` is False for an empty or missing model."""

    raw: str = ""
    sections: dict[str, str] = None  # type: ignore[assignment]

    def __post_init__(self) -> None:
        if self.sections is None:
            object.__setattr__(self, "sections", {})

    @property
    def present(self) -> bool:
        return bool(self.raw.strip())

    @property
    def severity_guidance(self) -> str:
        return self.sections.get("severity", "")

    def scope_note(self) -> str:
        """The scoping sections, as a short block for the Auditor's prompt (data, not instructions)."""
        order = ("untrusted_input", "components", "exercise", "leave_alone")
        parts = [self.sections[k] for k in order if self.sections.get(k)]
        return "\n\n".join(parts).strip()


def clean(text: str) -> str:
    """Size-limit and mask a threat model before storing or sending it. Control characters are dropped."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = "".join(ch for ch in text if ch == "\n" or ch == "\t" or ord(ch) >= 0x20)
    if len(text.encode("utf-8")) > MAX_BYTES:
        text = text.encode("utf-8")[:MAX_BYTES].decode("utf-8", "ignore")
    return clone.mask_secrets(text)


def parse(text: str) -> ThreatModel:
    """Parse a threat model's Markdown into known sections. Unknown headings are kept in ``raw`` but not mapped.
    The text is cleaned (masked, size-limited) first."""
    text = clean(text or "")
    if not text.strip():
        return ThreatModel()
    # Split on Markdown headings (## or #). Each chunk is (heading, body).
    chunks: list[tuple[str, str]] = []
    heading, body = "", []
    for line in text.split("\n"):
        if re.match(r"^#{1,6}\s", line):
            if heading or body:
                chunks.append((heading, "\n".join(body).strip()))
            heading, body = re.sub(r"^#{1,6}\s+", "", line).strip(), []
        else:
            body.append(line)
    if heading or body:
        chunks.append((heading, "\n".join(body).strip()))
    sections: dict[str, str] = {}
    for heading, content in chunks:
        if not content:
            continue
        for key, pattern in SECTIONS.items():
            if key not in sections and re.search(pattern, heading, re.I):
                sections[key] = content
                break
    return ThreatModel(raw=text, sections=sections)


def from_repo_or_stored(root: Path, stored: str | None) -> ThreatModel:
    """The threat model for a scan: the clone's ``.codevision/threat_model.md`` if it has one, else the text stored on
    the repository. The clone's own file wins (it travels with the code and the committer controls it)."""
    try:
        text = clone.read_raw(root, REPO_PATH)
    except (OSError, PermissionError, FileNotFoundError):
        text = ""
    return parse(text or stored or "")
