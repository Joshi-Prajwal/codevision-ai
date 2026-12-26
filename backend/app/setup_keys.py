"""`python -m app.setup_keys`: put provider API keys into backend/.env.local without echoing them.

Asks for each provider's key with hidden input (Enter keeps what's there or skips) and its model id,
and writes only those lines: other lines, comments and their order are left alone. Nothing secret is
ever printed. You can also edit backend/.env.local by hand; see backend/.env.example."""

import getpass
import re
import sys
from pathlib import Path

from dotenv import dotenv_values

ENV_FILE = Path(__file__).resolve().parents[1] / ".env.local"
DEFAULT_PROVIDERS = ("nvidia", "openrouter", "gemini", "groq")  # nvidia only ever sees public repositories (providers.KNOWN)
DEFAULT_BASES = {
    "nvidia": "https://integrate.api.nvidia.com/v1",
    "groq": "https://api.groq.com/openai/v1",
    "gemini": "https://generativelanguage.googleapis.com/v1beta/openai/",
    "openrouter": "https://openrouter.ai/api/v1",
    "anthropic": "https://api.anthropic.com",  # Anthropic's own Messages API (app.anthropic_api), not OpenAI-compatible
    "inception": "https://api.inceptionlabs.ai/v1",
}


def set_env_value(path: Path, name: str, value: str) -> None:
    """Set NAME=value in an env file: replaces the existing line (not a comment), else appends. Other lines are untouched."""
    raw = path.read_bytes().decode("utf-8") if path.exists() else ""
    newline = "\r\n" if "\r\n" in raw else "\n"
    lines = raw.split(newline) if raw else []
    pattern = re.compile(rf"^\s*{re.escape(name)}\s*=")
    for i, line in enumerate(lines):
        if pattern.match(line):
            lines[i] = f"{name}={value}"
            break
    else:
        if lines and lines[-1] == "":
            lines.insert(len(lines) - 1, f"{name}={value}")
        else:
            lines.append(f"{name}={value}")
            lines.append("")
    path.write_bytes(newline.join(lines).encode("utf-8"))


def _prefix(name: str) -> str:
    return f"LLM_{re.sub(r'[^A-Z0-9]', '_', name.upper())}_"


def main(path: Path = ENV_FILE) -> None:
    if not sys.stdin.isatty():
        raise SystemExit("Run this in a terminal: it asks for keys with hidden input.")
    current = {k: v or "" for k, v in dotenv_values(path).items()}
    names = [n.strip().lower() for n in current.get("LLM_PROVIDERS", "").split(",") if n.strip()] or list(DEFAULT_PROVIDERS)
    set_env_value(path, "LLM_PROVIDERS", ",".join(names))
    print(f"Providers, in order of preference: {', '.join(names)}  (edit LLM_PROVIDERS in {path.name} to change)\n")
    for name in names:
        prefix = _prefix(name)
        have_key, have_model = bool(current.get(prefix + "API_KEY")), current.get(prefix + "MODEL", "")
        key = getpass.getpass(f"{name} API key ({'set — Enter keeps it' if have_key else 'not set — Enter skips'}; hidden): ").strip()
        if key:
            set_env_value(path, prefix + "API_KEY", key)
        if key or have_key:
            if not current.get(prefix + "API_BASE") and name in DEFAULT_BASES:
                set_env_value(path, prefix + "API_BASE", DEFAULT_BASES[name])
            model = input(f"{name} model id ({have_model or 'none yet'}; Enter keeps it): ").strip()
            if model:
                set_env_value(path, prefix + "MODEL", model)
        print()
    print(f"Saved to {path} (git-ignored). Check them with: python -m app.check_providers")


if __name__ == "__main__":
    main()
