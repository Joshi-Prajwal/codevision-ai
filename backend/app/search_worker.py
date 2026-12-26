"""The child-process side of app.search: kept to the standard library and app.clone, so a search process starts quickly
(it is spawned per search and killed at the deadline)."""

import multiprocessing
import re
from pathlib import Path

from app import clone

MAX_RESULTS = 2_000
MAX_FILE_BYTES = 512 * 1024
PREVIEW_CHARS = 200


def _preview(line: str, start: int, end: int) -> tuple[str, int, int]:
    """The line around one match, at most PREVIEW_CHARS long, and the match's place in it."""
    if len(line) <= PREVIEW_CHARS:
        return line, start, end
    left = max(0, min(start - 40, len(line) - PREVIEW_CHARS))
    text = line[left : left + PREVIEW_CHARS]
    prefix = "…" if left else ""
    return prefix + text, start - left + len(prefix), min(end, left + PREVIEW_CHARS) - left + len(prefix)


def run(root: str, paths: list[str], pattern: str, flags: int) -> dict:
    """The search itself (in the child process): every file in `paths` under `root`, masked, matched line by line."""
    rx = re.compile(pattern, flags)
    files: list[dict] = []
    total, skipped = 0, {"binary": 0, "tooLarge": [], "unreadable": 0}
    truncated = False
    base = Path(root)
    for rel in paths:
        target = base / rel
        try:
            if target.is_symlink() or not target.is_file():
                continue
            if target.stat().st_size > MAX_FILE_BYTES:
                skipped["tooLarge"].append(rel)
                continue
            data = target.read_bytes()
        except OSError:
            skipped["unreadable"] += 1
            continue
        if b"\0" in data[:8192]:
            skipped["binary"] += 1
            continue
        text = clone.mask_secrets(data.decode("utf-8", errors="replace"), rel)
        matches = []
        for n, line in enumerate(text.split("\n"), start=1):
            for m in rx.finditer(line):
                if m.end() == m.start():
                    continue  # an empty match (a pattern like a*) marks nothing
                preview, s, e = _preview(line.rstrip("\r"), m.start(), m.end())
                matches.append({"line": n, "column": m.start() + 1, "length": m.end() - m.start(), "preview": preview, "start": s, "end": e})
                total += 1
                if total >= MAX_RESULTS:
                    truncated = True
                    break
            if truncated:
                break
        if matches:
            files.append({"path": rel, "language": clone.language_for(rel), "count": len(matches), "matches": matches})
        if truncated:
            break
    return {"files": files, "total": total, "truncated": truncated, "skipped": skipped}


def _child(conn, root: str, paths: list[str], pattern: str, flags: int) -> None:
    try:
        conn.send(("ok", run(root, paths, pattern, flags)))
    except Exception as e:  # noqa: BLE001 - reported to the parent, which answers honestly
        conn.send(("error", type(e).__name__))
    finally:
        conn.close()


def search_with_deadline(root: str, paths: list[str], pattern: str, flags: int, deadline: float) -> dict | None:
    """`run` in a separate process, killed at the deadline (None then). Blocking: call from a thread."""
    ctx = multiprocessing.get_context("spawn")
    parent, child = ctx.Pipe(duplex=False)
    proc = ctx.Process(target=_child, args=(child, root, paths, pattern, flags), daemon=True)
    proc.start()
    child.close()
    try:
        if not parent.poll(deadline):
            return None
        status, result = parent.recv()
    finally:
        if proc.is_alive():
            proc.kill()
        proc.join(1)
        parent.close()
    if status != "ok":
        raise RuntimeError(result)
    return result
