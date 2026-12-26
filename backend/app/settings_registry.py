"""The settings registry as the API uses it: settings_registry.json, generated from frontend/src/lib/settings/registry.ts
(`npm run settings:sync`; `npm run check` and tests/test_settings_registry.py fail when it drifts). One rule set validates
what the settings editor, the settings JSON and every other screen save; `value()` is how the server reads a setting
(the saved value, else the registry's default)."""

import json
import re
from functools import cache
from pathlib import Path

from app.models import User

PATH = Path(__file__).with_name("settings_registry.json")
REPO = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$")
ABSOLUTE = re.compile(r"^(?:[A-Za-z]:[\\/]|/)")
COMMAND = re.compile(r"^[a-z0-9-]{1,60}$")


@cache
def registry() -> dict:
    return json.loads(PATH.read_text(encoding="utf-8"))


@cache
def by_key() -> dict[str, dict]:
    return {d["key"]: d for d in registry()["settings"]}


def renamed() -> dict[str, str]:
    return registry()["renamed"]


def default(key: str):
    return by_key()[key]["default"]


def value(user: User, key: str):
    saved = migrate_flat(user.settings or {})  # (a row the migration hasn't reached reads the same)
    return saved[key] if key in saved else default(key)


def path_problem(path) -> str | None:
    if not isinstance(path, str) or not path.strip():
        return "must be a folder path"
    if len(path) > 500:
        return "must be at most 500 characters"
    if re.search(r"[\x00-\x1f]", path):
        return "contains control characters"
    if not ABSOLUTE.match(path):
        return "must be absolute (like C:\\code\\repo or /home/you/repo)"
    return None


def invalid_reason(d: dict, v) -> str | None:
    """The same rules as invalidReason() in the frontend registry."""
    t = d["type"]
    if t == "boolean":
        return None if isinstance(v, bool) else "must be true or false"
    if t == "enum":
        return None if isinstance(v, str) and v in d["values"] else "must be one of " + ", ".join(f'"{x}"' for x in d["values"])
    if t == "integer":
        if d.get("oneOf"):
            ok = isinstance(v, int) and not isinstance(v, bool) and v in d["oneOf"]
            return None if ok else "must be one of " + ", ".join(str(x) for x in d["oneOf"])
        ok = isinstance(v, int) and not isinstance(v, bool) and d["min"] <= v <= d["max"]
        return None if ok else f"must be a whole number from {d['min']} to {d['max']}"
    if t == "string":
        if not isinstance(v, str) or not v.strip():
            return "must be a non-empty string"
        if len(v) > d["maxLength"]:
            return f"must be at most {d['maxLength']} characters"
        return "contains characters that aren't allowed" if d.get("pattern") and not re.search(d["pattern"], v) else None
    if t == "enumList":
        values = ", ".join(f'"{x}"' for x in d["values"])
        if not isinstance(v, list) or len(v) < d["minItems"]:
            return f"must be a list of at least {d['minItems']} of {values}"
        if not all(isinstance(x, str) and x in d["values"] for x in v):
            return f"may only contain {values}"
        return None if len(set(v)) == len(v) else "must not repeat a value"
    if t == "stringList":
        if not isinstance(v, list) or len(v) > d["maxItems"]:
            return f"must be a list of at most {d['maxItems']} strings"
        return None if all(isinstance(x, str) and len(x) <= d["maxLength"] for x in v) else f"may only contain strings of at most {d['maxLength']} characters"
    if t == "pathMap":
        if not isinstance(v, dict):
            return 'must be an object mapping "owner/name" to a folder path'
        if len(v) > d["maxItems"]:
            return f"must have at most {d['maxItems']} repositories"
        for repo, path in v.items():
            if not REPO.match(repo):
                return f'"{repo}" isn\'t an "owner/name" repository'
            if why := path_problem(path):
                return f"the path for {repo} {why}"
        return None
    if t == "keybindings":
        if not isinstance(v, list) or len(v) > 500:
            return "must be a list of at most 500 bindings"
        ok = all(isinstance(b, dict) and isinstance(b.get("command"), str) and COMMAND.match(b["command"]) and isinstance(b.get("keys"), str) and len(b["keys"]) <= 60 for b in v)
        return None if ok else 'every binding must be { "command": "...", "keys": "..." }'
    return "has an unknown type"


def problems(patch: dict) -> list[dict]:
    """Every key of a settings patch that is unknown or invalid, with the reason. `null` (reset) is always valid."""
    out = []
    for key, v in patch.items():
        d = by_key().get(key)
        if d is None:
            out.append({"key": key, "reason": "isn't a setting"})
        elif v is not None and (why := invalid_reason(d, v)):
            out.append({"key": key, "reason": why})
    return out


def migrate_flat(saved: dict) -> dict:
    """Settings saved before the registry (flat names, `notify` as one object) → registry keys. Unknown keys are kept."""
    out: dict = {}
    for k, v in saved.items():
        if k == "notify" and isinstance(v, dict):
            for n, b in v.items():
                out[f"notifications.{n}"] = b
        else:
            out[renamed().get(k, k)] = v
    return out


def flatten(saved: dict) -> dict:
    """The reverse, for a downgrade: registry keys back to the flat names; keys that had no flat name are dropped."""
    back = {new: old for old, new in renamed().items()}
    out: dict = {}
    notify = {}
    for k, v in saved.items():
        if k.startswith("notifications.") and k.split(".", 1)[1] in ("scanCompleted", "criticalFinding", "validationDone"):
            notify[k.split(".", 1)[1]] = v
        elif k in back:
            out[back[k]] = v
        elif "." not in k:
            out[k] = v
    if notify:
        out["notify"] = {"scanCompleted": True, "criticalFinding": True, "validationDone": True, **notify}
    return out
