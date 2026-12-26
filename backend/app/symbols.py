"""Go to symbol in the repository (Ctrl+Alt+T): classes, functions, methods, interfaces and types across the scanned copy
the workspace shows, from an index built the first time it is asked for and cached per commit (a commit never changes).

The parser is line patterns for Python, JavaScript/TypeScript, Go and Java (symbol_rules.json, generated from
frontend/src/lib/symbols.ts, which parses the open file the same way): fast, and it never runs anything. Files are
masked before parsing, so no secret can become a symbol name. Other languages have no symbols here, said honestly."""

import asyncio
import json
import re
import uuid
from collections import OrderedDict
from functools import cache
from pathlib import Path

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app import clone
from app.auth import current_user
from app.db import get_db
from app.models import User

router = APIRouter()

MAX_FILE_BYTES = 512 * 1024
MAX_SYMBOLS = 50_000
MAX_RESULTS = 200
CACHED_COMMITS = 32
VENDORED = re.compile(r"(^|/)(node_modules|vendor|third_party|bower_components|dist|build|\.venv|venv)/|\.min\.(js|css|mjs)$", re.I)
CONTAINERS = {"class", "interface", "struct", "enum"}

_index: OrderedDict[tuple[str, str], dict] = OrderedDict()


@cache
def rules() -> dict[str, list[dict]]:
    raw = json.loads(Path(__file__).with_name("symbol_rules.json").read_text(encoding="utf-8"))["rules"]
    return {lang: [{**r, "re": re.compile(r["pattern"])} for r in rs] for lang, rs in raw.items()}


def language(path: str) -> str | None:
    ext = path.rsplit(".", 1)[-1].lower() if "." in path else ""
    if ext in ("py", "pyi"):
        return "python"
    if ext in ("js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"):
        return "javascript"
    return {"go": "go", "java": "java"}.get(ext)


def parse(path: str, text: str) -> list[dict]:
    """The same algorithm as parseSymbols() in frontend/src/lib/symbols.ts."""
    lang = language(path)
    if not lang:
        return []
    out: list[dict] = []
    open_: list[tuple[str, int]] = []
    for i, line in enumerate(text.split("\n")):
        for r in rules()[lang]:
            m = r["re"].search(line)
            if not m:
                continue
            indent = len(m.group(r["indent"]).replace("\t", "    ")) if r.get("indent") else 0
            while open_ and open_[-1][1] >= indent:
                open_.pop()
            container = m.group(r["container"]) if r.get("container") else (open_[-1][0] if open_ else None)
            name = m.group(r["name"])
            kind = "method" if r["kind"] == "function" and container and lang != "go" else r["kind"]
            out.append({"name": name, "kind": kind, "line": i + 1, "column": line.find(name, indent) + 1, "container": container})
            if kind in CONTAINERS:
                open_.append((name, indent))
            break
    return out


def build(root: Path) -> dict:
    """Every symbol in the clone (masked text), with what was left out."""
    symbols: list[dict] = []
    files = skipped = 0
    for f in clone.tree(root):
        path = f["path"]
        if not language(path) or VENDORED.search(path):
            continue
        target = root / path
        try:
            if target.is_symlink() or target.stat().st_size > MAX_FILE_BYTES:
                skipped += 1
                continue
            text = clone.mask_secrets(target.read_bytes().decode("utf-8", errors="replace"), path)
        except OSError:
            skipped += 1
            continue
        files += 1
        symbols.extend({**s, "path": path} for s in parse(path, text))
        if len(symbols) >= MAX_SYMBOLS:
            return {"symbols": symbols[:MAX_SYMBOLS], "files": files, "skipped": skipped, "truncated": True}
    return {"symbols": symbols, "files": files, "skipped": skipped, "truncated": False}


def rank(symbols: list[dict], q: str) -> list[dict]:
    """Symbols whose name contains `q` (case-insensitive): exact names first, then prefixes, then the rest, shortest first."""
    q = q.strip().lower()
    hits = [s for s in symbols if q in s["name"].lower()] if q else list(symbols)
    order = lambda s: (s["name"].lower() != q, not s["name"].lower().startswith(q), len(s["name"]), s["path"], s["line"])  # noqa: E731
    return sorted(hits, key=order)[:MAX_RESULTS]


async def index_for(repo_id: uuid.UUID, user: User, db: AsyncSession) -> tuple[dict, str, str]:
    """(index, branch, commit) for the scanned copy the workspace shows; built once per commit."""
    from app.freshness import _own_repo, shown_scan
    from app.repos import _clone_root

    root = await _clone_root(repo_id, user, db)
    repo = await _own_repo(db, user, repo_id)
    scan = await shown_scan(db, repo)
    commit = scan.commit_sha if scan and scan.commit_sha else ""
    key = (str(repo_id), commit or f"unscanned:{root.stat().st_mtime_ns}")
    if key not in _index:
        _index[key] = await asyncio.to_thread(build, root)
        while len(_index) > CACHED_COMMITS:
            _index.popitem(last=False)
    _index.move_to_end(key)
    return _index[key], scan.branch if scan else repo.viewed_branch or repo.default_branch, commit[:7]


@router.get("/repos/{repo_id}/symbols")
async def repo_symbols(repo_id: uuid.UUID, q: str = Query("", max_length=200), user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    idx, branch, commit = await index_for(repo_id, user, db)
    return {
        "symbols": rank(idx["symbols"], q),
        "total": len(idx["symbols"]),
        "files": idx["files"],
        "skipped": idx["skipped"],
        "truncated": idx["truncated"],
        "branch": branch,
        "commit": commit,
        "languages": ["Python", "JavaScript", "TypeScript", "Go", "Java"],
    }
