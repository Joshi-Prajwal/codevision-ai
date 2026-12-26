"""Turning a model's suggested change into a diff that is safe to show and to apply.

A model does not write a diff: it returns edits, a list of {old, new} pairs for the one named file, where `old` is
an exact snippet copied from the file. Each `old` must occur in the file exactly once; this module replaces it
with `new` itself, builds the unified diff (difflib) from the before/after text, and that diff is what is stored
and shown. Then it is checked: one file, size, no secrets, balanced brackets, only changes near the finding, and
`git apply --check` on a scratch copy (never the clone). Anything that does not pass is rejected with a reason the
model can be shown on the one retry. A stored diff is later applied to the file by content (`apply_stored`).

Secrets: the file text shown to a model and stored in a diff is masked (clone.mask_secrets keeps every line and
column in place). The *real* file is what gets patched, so matching treats a mask character as a wildcard and the
real text of untouched lines is kept."""

import difflib
import hashlib
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

from app import clone

MASK = "•"
MAX_FILE_BYTES = 200_000  # bigger files are left to a person
MAX_CHANGED_LINES = 60  # added + removed
MAX_HUNKS = 6
MAX_DIFF_CHARS = 12_000
NEAR_FINDING = 30  # a hunk this close to the finding's lines (or an import) counts as related
CONTEXT = 3


class DiffRejected(Exception):
    """Why a suggested change can't be used. The message is shown to nobody but the model (retry) and the log."""


# ── Text helpers ──────────────────────────────────────────────────────────────


def content_hash(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()[:32]


def normalize_eol(text: str) -> tuple[str, str]:
    """(text with LF line ends, the file's own line end). A file with mixed endings is left alone."""
    crlf, lf = text.count("\r\n"), text.count("\n")
    if crlf and crlf == lf:
        return text.replace("\r\n", "\n"), "\r\n"
    return text, "\n"


def restore_eol(text: str, eol: str) -> str:
    return text.replace("\n", eol) if eol != "\n" else text


def masked(text: str, path: str) -> str:
    return clone.mask_secrets(text, path)


# ── Parsing ───────────────────────────────────────────────────────────────────


@dataclass
class Hunk:
    old_start: int  # as the model wrote it (a hint only)
    lines: list[tuple[str, str]] = field(default_factory=list)  # (" " | "-" | "+", text)

    @property
    def old_block(self) -> list[str]:
        return [t for op, t in self.lines if op != "+"]


_HEADER = re.compile(r"^@@\s*-(\d+)(?:,(\d+))?\s+\+\d+(?:,\d+)?\s*@@")
_FILE_A = re.compile(r"^---\s+(?:a/)?(\S.*?)(?:\t.*)?$")
_FILE_B = re.compile(r"^\+\+\+\s+(?:b/)?(\S.*?)(?:\t.*)?$")


def _strip_fences(text: str) -> str:
    text = text.strip("\n")
    m = re.search(r"```[a-zA-Z]*\n(.*?)\n```", text, re.S)
    return m.group(1) if m else text


def parse(diff: str, path: str) -> list[Hunk]:
    """The hunks of a stored unified diff for exactly `path`. Anything else (another file, a created, deleted or renamed
    file, a binary patch, no hunks) is rejected."""
    seen: list[str] = []
    hunks: list[Hunk] = []
    cur: Hunk | None = None
    rows = [r.rstrip("\r") for r in _strip_fences(diff).split("\n")]
    for i, line in enumerate(rows):
        starts_file = line.startswith("--- ") and i + 2 < len(rows) and rows[i + 1].startswith("+++ ") and rows[i + 2].startswith("@@")
        second_half = line.startswith("+++ ") and i > 0 and rows[i - 1].startswith("--- ") and i + 1 < len(rows) and rows[i + 1].startswith("@@")
        if starts_file:
            a, b = _FILE_A.match(line), _FILE_B.match(rows[i + 1])
            if not a or not b:
                raise DiffRejected("Its file header is malformed.")
            if "/dev/null" in (a[1], b[1]):
                raise DiffRejected("It creates or deletes a file.")
            seen += [a[1], b[1]]
            cur = None
        elif second_half:
            continue
        elif line.startswith("diff --git"):
            parts = line.split()
            seen += [p.removeprefix("a/").removeprefix("b/") for p in parts[2:4]]
            cur = None
        elif line.startswith(("rename ", "copy ", "new file", "deleted file", "GIT binary patch", "Binary files")):
            raise DiffRejected("It creates, deletes, renames or copies a file, or is a binary patch.")
        elif m := _HEADER.match(line):
            cur = Hunk(int(m[1]))
            hunks.append(cur)
        elif cur is not None:
            if line.startswith("\\"):
                continue  # "\ No newline at end of file"
            if line[:1] in (" ", "+", "-"):
                cur.lines.append((line[0], line[1:]))
            elif line == "":
                cur.lines.append((" ", ""))  # an empty context line that lost its space
            else:
                raise DiffRejected("It has lines that are not part of a unified diff.")
    if any(s != path for s in seen):
        raise DiffRejected(f"It touches a file other than {path}.")
    if not hunks or not any(op != " " for h in hunks for op, _ in h.lines):
        raise DiffRejected("It is not a unified diff that changes anything.")
    return hunks


# ── Edits (what a model returns) ──────────────────────────────────────────────

MAX_EDITS = 6
MAX_SNIPPET = 8_000  # characters in one `old` or `new`
_NUMBERED = re.compile(r"^ *\d+ \| ?")  # the line numbers the model is shown, when it copies them along by mistake


@dataclass
class Edit:
    old: str
    new: str


def read_edits(reply: dict | None, path: str) -> list[Edit]:
    """The {old, new} pairs of a model's reply, for exactly `path`. Raises DiffRejected for anything else: no edits,
    too many, a wrong shape, or a mention of another file."""
    raw = reply.get("edits") if isinstance(reply, dict) else None
    if not isinstance(raw, list) or not raw:
        raise DiffRejected('It has no edits. Reply with an "edits" list of {"old": "<exact snippet from the file>", "new": "<its replacement>"} objects.')
    if len(raw) > MAX_EDITS:
        raise DiffRejected(f"It has {len(raw)} edits; a fix must be small (at most {MAX_EDITS}).")
    edits = []
    for n, e in enumerate(raw, 1):
        if not isinstance(e, dict) or not isinstance(e.get("old"), str) or not isinstance(e.get("new"), str):
            raise DiffRejected(f'Edit {n} is not an {{"old": "...", "new": "..."}} object with text values.')
        if any(h.get(k) not in (None, path) for h in (reply, e) for k in ("file", "path")):
            raise DiffRejected(f"It touches a file other than {path}.")
        old, new = e["old"].replace("\r\n", "\n"), e["new"].replace("\r\n", "\n")
        if not old.strip():
            raise DiffRejected(f"Edit {n} has an empty `old`: copy the exact lines to replace (to insert, copy a neighbouring line and repeat it in `new` with the addition).")
        if len(old) > MAX_SNIPPET or len(new) > MAX_SNIPPET:
            raise DiffRejected(f"Edit {n} is too large. A fix must be small.")
        edits.append(Edit(old, new))
    return edits


def _occurrences(text: str, old: str) -> list[int]:
    """Where `old` occurs in `text` (overlaps counted). A mask character in it stands for any one character: a model
    is shown masked secrets and copies them as it saw them."""
    pattern = "".join("." if c == MASK else re.escape(c) for c in old)
    return [m.start() for m in re.finditer(f"(?=(?:{pattern}))", text, re.S)]


def _unnumbered(text: str) -> str | None:
    lines = text.split("\n")
    return "\n".join(_NUMBERED.sub("", ln) for ln in lines) if all(_NUMBERED.match(ln) for ln in lines) else None


def apply_edits(text: str, edits: list[Edit]) -> str:
    """`text` (LF endings) with every edit's `old` replaced by its `new`. Each `old` must occur exactly once and no two
    may overlap, or DiffRejected says which and why. Never a fuzzy match: a snippet that is not there is not guessed."""
    spans: list[tuple[int, int, str]] = []
    for n, e in enumerate(edits, 1):
        old, new = e.old, e.new
        hits = _occurrences(text, old)
        if not hits and (plain := _unnumbered(old)) is not None:  # copied together with the line numbers it was shown
            old, new = plain, _unnumbered(new) or new
            hits = _occurrences(text, old)
        if not hits:
            first = old.split("\n")[0].strip()
            hint = " Its first line is not in the file at all." if first and not _occurrences(text, old.split("\n")[0]) else " Its first line is there, but the lines after it differ."
            raise DiffRejected(f"Edit {n}: its `old` text is not in the file. `old` must be copied exactly (every space, quote and character) from the code shown, without the line numbers.{hint}")
        if len(hits) > 1:
            raise DiffRejected(f"Edit {n}: its `old` text occurs {len(hits)} times in the file. Include the unchanged lines next to it so it occurs exactly once.")
        spans.append((hits[0], hits[0] + len(old), new))
    spans.sort()
    for (_, end, _), (start, _, _) in zip(spans, spans[1:]):
        if end > start:
            raise DiffRejected("Two edits overlap. Merge them into one edit.")
    out, pos = [], 0
    for start, end, new in spans:
        out += [text[pos:start], new]
        pos = end
    return "".join(out) + text[pos:]


# ── Applying a stored diff ────────────────────────────────────────────────────


def _same(real: str, wanted: str, loose: bool) -> bool:
    if loose:
        real, wanted = real.strip(), wanted.strip()
    if real == wanted:
        return True
    if MASK in wanted and len(real) == len(wanted):  # a masked secret in the diff stands for any text of that length
        return all(w == MASK or w == r for r, w in zip(real, wanted, strict=True))
    return False


def _find(lines: list[str], block: list[str], after: int, hint: int, loose: bool) -> int | None:
    hits = [i for i in range(after, len(lines) - len(block) + 1) if all(_same(lines[i + k], b, loose) for k, b in enumerate(block))]
    return min(hits, key=lambda i: abs(i - hint)) if hits else None


def apply(text: str, hunks: list[Hunk]) -> str:
    """`text` (LF endings) with the hunks applied, matching their old lines by content. Raises DiffRejected."""
    lines = text.split("\n")
    out: list[str] = []
    pos = 0
    for n, h in enumerate(hunks, 1):
        block = h.old_block
        if not block:
            raise DiffRejected(f"Hunk {n} has no surrounding lines to place it by.")
        at = _find(lines, block, pos, h.old_start - 1, False)
        if at is None:
            at = _find(lines, block, pos, h.old_start - 1, True)
        if at is None:
            raise DiffRejected(f"Hunk {n} does not match the file: its unchanged or removed lines are not there.")
        out += lines[pos:at]
        i = at
        for op, t in h.lines:
            if op == " ":
                out.append(lines[i])  # keep the file's own text (it may hold a secret the diff only shows masked)
                i += 1
            elif op == "-":
                i += 1
            else:
                out.append(t)
        pos = i
    out += lines[pos:]
    return "\n".join(out)


def canonical(path: str, old: str, new: str, context: int = CONTEXT) -> str:
    """The unified diff of old -> new (LF text), well-formed, with git's missing-newline markers."""
    a, b = old.splitlines(keepends=True), new.splitlines(keepends=True)
    out = []
    for line in difflib.unified_diff(a, b, f"a/{path}", f"b/{path}", n=context):
        out.append(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n")
    return "".join(out)


def _body(diff: str):
    """The lines of a diff after its file header: hunk headers, context, and the +/- lines."""
    started = False
    for line in diff.split("\n"):
        started = started or line.startswith("@@")
        if started:
            yield line


def hunk_text(diff: str) -> str:
    """A canonical diff without its file header: the hunks, as a reviewer reads them."""
    return "\n".join(_body(diff)).rstrip("\n")


def changed(diff: str) -> tuple[list[str], list[str]]:
    """(added lines, removed lines) of a canonical diff."""
    body = list(_body(diff))
    return [ln[1:] for ln in body if ln.startswith("+")], [ln[1:] for ln in body if ln.startswith("-")]


def before_after(diff: str) -> tuple[str, str]:
    """The removed and the added text of a diff, hunk by hunk: what the UI's small before/after shows."""
    added, removed = changed(diff)
    return "\n".join(removed), "\n".join(added)


def regions(diff: str) -> list[tuple[int, int, list[str]]]:
    """(first old line, last old line, the changed lines) of each hunk of a canonical diff."""
    out: list[tuple[int, int, list[str]]] = []
    for line in _body(diff):
        if m := _HEADER.match(line):
            count = int(m[2]) if m[2] is not None else 1
            out.append((int(m[1]), int(m[1]) + max(count, 1) - 1, []))
        elif line[:1] in ("+", "-") and out:
            out[-1][2].append(line[1:])
    return out


def git_check(path: str, text: str, diff: str) -> None:
    """`git apply --check` of `diff` against `text` in a scratch folder (never the clone). Raises DiffRejected."""
    git = shutil.which("git")
    if not git:
        raise DiffRejected("git is not available here to check that the change applies.")
    with tempfile.TemporaryDirectory(prefix="cv-fix-") as tmp:
        root = Path(tmp)
        target = root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(text.encode())
        (root / "fix.patch").write_bytes(diff.encode())
        try:
            r = subprocess.run([git, "apply", "--check", "--whitespace=nowarn", "fix.patch"], cwd=root, capture_output=True, text=True, timeout=30)
        except subprocess.TimeoutExpired:
            raise DiffRejected("Checking that the change applies took too long.") from None
    if r.returncode != 0:
        raise DiffRejected("git apply --check failed: " + (r.stderr.strip().splitlines() or ["it does not apply"])[0][:200])


# ── Checks ────────────────────────────────────────────────────────────────────

_NETWORK = re.compile(
    r"\b(requests\.(get|post|put|delete|patch|head|request|Session)|urllib\.request|urlopen|http\.client|httpx\.|aiohttp|socket\.(socket|create_connection)"
    r"|fetch\(|axios|XMLHttpRequest|new WebSocket|http\.(Get|Post|NewRequest)|HttpClient|curl_exec|fsockopen|Net::HTTP|reqwest|ureq)"
)
_SECURITY_WORD = re.compile(
    r"(?i)(verify|csrf|xsrf|authenticat|authoriz|permission|sanitiz|escape|validat|is_admin|login_required|signature|rate.?limit|encrypt|tls|ssl|cert|allowlist|whitelist|check_)"
)
_IMPORT = re.compile(
    r"""^\s*(?:import\s+([\w.]+)|from\s+([\w.]+)\s+import\b|(?:import|export)\b[^'"]*\bfrom\s+['"]([^'"]+)['"]|(?:const|let|var)\b[^=]*=\s*require\(\s*['"]([^'"]+)['"]\s*\)|use\s+([\w:]+)|using\s+([\w.]+)\s*;|#include\s*[<"]([^>"]+)[>"])"""
)
_NODE_BUILTINS = {"fs", "path", "os", "http", "https", "crypto", "util", "url", "stream", "events", "child_process", "buffer", "net", "zlib", "assert", "querystring", "readline", "process", "timers"}


def _import_root(line: str) -> str | None:
    m = _IMPORT.match(line)
    if not m:
        return None
    name = next(g for g in m.groups() if g)
    if name.startswith((".", "/")):
        return None  # relative: a file of the project
    name = name.removeprefix("node:")
    if name.startswith("@"):
        return "/".join(name.split("/")[:2])
    return re.split(r"[./:]", name, maxsplit=1)[0]


def _is_import(line: str) -> bool:
    return bool(_IMPORT.match(line))


def flags_for(original: str, added: list[str], removed: list[str]) -> list[str]:
    """Things a reviewer must look at, noticed in the change itself. They don't reject a fix; they are shown with it."""
    flags = []
    removed_set = {r.strip() for r in removed}
    if any(_NETWORK.search(a) and a.strip() not in removed_set for a in added):
        flags.append("It adds a new network call. Check where it connects and what it sends.")
    known = {r for line in original.split("\n") if (r := _import_root(line))}
    new = sorted({r for a in added if (r := _import_root(a)) and r not in known and r not in sys.stdlib_module_names and r not in _NODE_BUILTINS})
    if new:
        flags.append(f"It adds a new dependency or import ({', '.join(new[:4])}). Check it is already a project dependency.")
    removed_words = {w.lower() for r in removed for w in _SECURITY_WORD.findall(r)}
    added_words = {w.lower() for a in added for w in _SECURITY_WORD.findall(a)}
    if removed_words - added_words:
        flags.append("It removes or weakens a line that looks like a security check. Confirm the protection is kept.")
    return flags


_STRINGS = re.compile(r"""("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)""")
_COMMENT = re.compile(r"(//.*|#.*)$")


def brackets(lines: list[str]) -> tuple[int, int, int]:
    """Net (open minus close) of braces, parentheses and square brackets in `lines`, ignoring string contents and trailing comments."""
    text = "\n".join(_COMMENT.sub("", _STRINGS.sub('""', line)) for line in lines)
    return tuple(text.count(o) - text.count(c) for o, c in ("{}", "()", "[]"))  # type: ignore[return-value]


# A code expression on a flagged line: a member chain (process.env.API_KEY, request.args.get) or an UPPER_SNAKE name.
_EXPRESSION = re.compile(r"[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b")
_WORD = re.compile(r"[A-Za-z_$][\w$]{3,}")


def flagged_expressions(text: str, start: int, end: int, title: str, message: str) -> list[str]:
    """The expressions on the finding's lines that the finding itself names (its title or message mentions them, or a part
    of them of 4+ characters). This is what a fix has to change: rewriting the line around it changes nothing."""
    about = f"{title}\n{message}"
    lines = text.split("\n")[max(0, start - 1):end]
    out: list[str] = []
    for line in lines:
        for m in _EXPRESSION.finditer(_COMMENT.sub("", _STRINGS.sub('""', line))):
            expr = m.group(0)
            named = expr in about or any(w in about for w in _WORD.findall(expr) if w not in ("this", "self", "window", "document"))
            if named and expr not in out:
                out.append(expr)
    return out


def kept_expression(original: str, new_text: str, start: int, end: int, expressions: list[str]) -> str | None:
    """The flagged expression a change leaves in place while rewriting the flagged lines around it (a cosmetic edit), or None.
    A change that adds code without touching the flagged lines (a guard above them) is not judged here."""
    if not expressions:
        return None
    flagged = [line.strip() for line in original.split("\n")[max(0, start - 1):end] if line.strip()]
    new_lines = {line.strip() for line in new_text.split("\n")}
    rewritten = [line for line in flagged if line not in new_lines]
    if not rewritten:
        return None
    added = [line for line in new_text.split("\n") if line.strip() and line.strip() not in {o.strip() for o in original.split("\n")}]
    for expr in expressions:
        if any(expr in line for line in rewritten) and any(expr in _COMMENT.sub("", a) for a in added):
            return expr
    return None


@dataclass
class Checked:
    diff: str  # canonical, secrets masked
    new_text: str  # the real file after the change (LF endings)
    added: int
    removed: int
    checks: list[dict]
    flags: list[str]
    confidence_cap: str  # high | medium | low


def check(path: str, original: str, reply: dict | None, finding_start: int, finding_end: int, secrets: list[str] = (), expressions: list[str] = ()) -> Checked:
    """Validate a model's edits against the real file text (LF). Raises DiffRejected with the first reason they can't be used.
    `expressions`: what the finding is about on its lines (flagged_expressions); a change that only rewrites around them is refused."""
    checks: list[dict] = []

    def passed(id: str, label: str) -> None:
        checks.append({"id": id, "label": label, "passed": True})

    if len(original.encode()) > MAX_FILE_BYTES:
        raise DiffRejected("The file is too large for an automatic fix.")
    edits = read_edits(reply, path)
    passed("format", "Edits to this one file only")
    new_text = apply_edits(original, edits)
    if new_text == original:
        raise DiffRejected("It does not change the file.")
    passed("applies", "Each snippet to replace is in the file exactly once")

    a_masked, b_masked = masked(original, path), masked(new_text, path)
    diff = canonical(path, a_masked, b_masked)
    # What the change adds, in real text (not masked): any secret in it is a reason to refuse.
    added_real, removed_real = changed(canonical(path, original, new_text))
    joined = "\n".join(added_real)
    if added_real and (masked(joined, path) != joined or any(s and s in joined for s in secrets)):
        raise DiffRejected("It adds something that looks like a secret or key.")
    if any(MASK in line for line in added_real):
        raise DiffRejected("It adds a masked placeholder where a secret was hidden.")
    passed("secrets", "Adds no secrets or keys")

    added, removed = changed(diff)
    found = regions(diff)
    if len(added) + len(removed) > MAX_CHANGED_LINES or len(found) > MAX_HUNKS or len(diff) > MAX_DIFF_CHARS:
        raise DiffRejected(f"It is too large: {len(added) + len(removed)} changed lines in {len(found)} places. A fix must be small.")
    passed("size", f"Small: {len(added)} lines added, {len(removed)} removed")

    # A change that removes or adds a bracket without its partner leaves the file broken: the lines it removes and the
    # lines it adds must open and close the same number of braces, parentheses and brackets.
    if brackets(added_real) != brackets(removed_real):
        raise DiffRejected("It leaves brackets unbalanced: the lines it removes and adds don't open and close the same number of { } ( ) [ ]. Every bracket it removes must be matched in what it adds.")
    passed("balanced", "Keeps every bracket matched")

    for start, end, edits in found:
        near = start - CONTEXT <= finding_end + NEAR_FINDING and end + CONTEXT >= finding_start - NEAR_FINDING
        if not near and not all(_is_import(e) or not e.strip() for e in edits):
            raise DiffRejected(f"It changes lines {start}-{end}, far from the finding (lines {finding_start}-{finding_end}). Change only what the finding needs.")
    passed("related", "Changes only code at the finding (and imports it needs)")

    if kept := kept_expression(original, new_text, finding_start, finding_end, list(expressions)):
        raise DiffRejected(
            f"It rewrites the flagged line but keeps `{kept}`, the code the finding is about, so the problem is still there. "
            "Change that code itself, or, if no edit in this file can fix it, reply with the broader-change form instead."
        )
    if expressions:
        passed("pattern", "Changes the flagged code itself, not just the line around it")

    git_check(path, a_masked, diff)
    passed("git", "Passes git apply --check on a scratch copy")

    flags = flags_for(original, added_real, removed_real)
    cap = "low" if len(added) + len(removed) > 30 else "medium" if flags or len(found) > 2 else "high"
    return Checked(diff, new_text, len(added), len(removed), checks, flags, cap)


def apply_stored(diff: str, path: str, current: str) -> str:
    """The real file text (LF) after the stored (masked, canonical) diff, for a file that may have changed since.
    Raises DiffRejected when the diff no longer applies."""
    new_text = apply(current, parse(diff, path))
    git_check(path, masked(current, path), diff)
    return new_text
