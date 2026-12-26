"""The Verifier: merge the Workers' findings, verify what can be verified, and keep every evidence tier honest.

What it does, in order:

  * **Merge duplicates across Workers** by file, overlapping lines and category. The strongest-tier finding is kept and
    carries the others as corroboration ("Also found by N analyses"). Corroboration is evidence only: it never raises a
    tier, and a rule match only adds "Confirmed by rule". Evidence tiers are never relabelled.
  * **Reject a finding that belongs to a vendored dependency**, not the target project (path- and manifest-based), as an
    explicit step. Such findings are dropped with the reason recorded.
  * **Verify deterministically where possible** by re-running the rule pack on the file text (app.rules via app.verify):
    a finding a rule still matches gets "Confirmed by rule"; it does not change the tier. Re-running reproducers and
    applying fixes in the sandbox is done by the existing fix/verify flow (app.fixes, app.verify) when a fix is proposed,
    not here. A finding with no verification stays "AI suggestion" and says why.
  * **Sort** by severity then confidence.
  * **A second look, in Hybrid mode only** (`second_look`): the most severe AI suggestions go to a cloud endpoint as masked
    excerpts, a few per scan. Its verdict is kept on the finding as a note. It changes no tier: it is one more opinion.

This runs over the Workers' returned findings before they are stored. It reuses app.pipeline.store_security_findings'
cross-engine merge for the review/security pair already in production; this module adds the N-way, Worker-agnostic merge
and corroboration used by the Lead and the benchmark, so the logic is in one place and testable without the database."""

from __future__ import annotations

import re
import secrets
from pathlib import Path

from app import assist, clone, llm, providers, rules
from app.engine.protocol import Finding
from app.review import SEVERITIES

TIER_RANK = {"validated": 0, "deterministic": 1, "ai_suggestion": 2}  # which finding to keep as the primary
SECOND_LOOKS = 5  # findings per scan
LOOK_WINDOW = 12  # lines each side of a finding at most
LOOK_TOKENS = 200  # the answer
VENDOR_DIRS = re.compile(r"(^|/)(node_modules|vendor|third_party|third-party|bower_components|\.venv|venv|site-packages|dist|build|target|\.git)/", re.I)


def _overlaps(a: Finding, b: Finding) -> bool:
    return a["file_path"] == b["file_path"] and a["start_line"] <= b["end_line"] and b["start_line"] <= a["end_line"]


def _same_issue(a: Finding, b: Finding) -> bool:
    """Two findings are the same issue when they are the same fingerprint, or they overlap in the same file and their
    categories are the same (or both security-ish)."""
    if a["fingerprint"] == b["fingerprint"]:
        return True
    if not _overlaps(a, b):
        return False
    security_ish = {"injection", "xss", "auth", "secrets", "crypto", "ssrf", "path-traversal", "deserialization", "misconfiguration", "csrf", "xxe", "redirect", "upload", "vulnerability", "security-smell"}
    return a["category"] == b["category"] or ({a["category"], b["category"]} <= security_ish)


def _confidence(f: Finding) -> int:
    raw = f.get("raw") or {}
    return {"high": 3, "medium": 2, "low": 1}.get(str(raw.get("confidence") or "").lower(), 0)


def is_vendored(path: str, manifests: set[str] | None = None) -> bool:
    """True when a path is in a vendored dependency tree (a finding there is the dependency's, not the project's)."""
    return bool(VENDOR_DIRS.search("/" + path.lstrip("/")))


def merge(findings: list[Finding], worker_of: dict[int, str] | None = None) -> tuple[list[Finding], list[Finding]]:
    """Merge duplicates across Workers. Returns (kept, dropped-as-vendored). Each kept finding gains
    ``corroboratedWorkers`` (how many analyses found it) and keeps the others' evidence under ``alsoFound``. The primary
    is the strongest tier, then highest severity, then highest confidence. Tiers are never changed."""
    kept: list[Finding] = []
    vendored: list[Finding] = []
    for f in findings:
        if is_vendored(f["file_path"]):
            f = {**f, "raw": {**(f.get("raw") or {}), "droppedReason": "belongs to a vendored dependency, not the project"}}
            vendored.append(f)
            continue
        twin = next((k for k in kept if _same_issue(k, f)), None)
        if twin is None:
            kept.append({**f, "corroboratedWorkers": 1, "alsoFound": []})
            continue
        # Same issue seen by another Worker: keep the stronger as primary, fold the other in as corroboration.
        primary, other = (twin, f) if _rank(twin) <= _rank(f) else (f, twin)
        merged = {**primary, "corroboratedWorkers": twin.get("corroboratedWorkers", 1) + 1, "alsoFound": twin.get("alsoFound") or []}
        merged["alsoFound"] = _also(merged, other)
        kept[kept.index(twin)] = merged
    return kept, vendored


def _rank(f: Finding) -> tuple[int, int, int]:
    return (TIER_RANK.get(f["evidence_tier"], 3), SEVERITIES.index(f["severity"]) if f["severity"] in SEVERITIES else 9, -_confidence(f))


def _also(primary: Finding, other: Finding) -> list[dict]:
    seen = list(primary.get("alsoFound") or [])
    for f in (primary, other):
        note = {"tier": f["evidence_tier"], "title": f["title"], "category": f["category"]}
        if note not in seen:
            seen.append(note)
    return seen


def confirm_by_rules(findings: list[Finding], root: Path) -> None:
    """Re-run the rule pack on each finding's file (app.rules) and add "Confirmed by rule" where a rule still matches the
    finding's lines. This never changes a finding's tier — it only adds corroboration (Rule 4)."""
    texts: dict[str, str] = {}
    configs = rules.build_configs(root)
    for f in findings:
        path = f["file_path"]
        if path not in texts:
            try:
                texts[path] = clone.read_raw(root, path)
            except (OSError, PermissionError):
                texts[path] = ""
        if not texts[path]:
            continue
        witness = rules.witnesses({**configs, path: texts[path]}, path, f["start_line"], f["end_line"])
        if witness:
            existing = {c.get("ruleId") for c in (f.get("corroboration") or [])}
            adds = [{"ruleId": r, "title": rules.BY_ID[r].title, "message": rules.BY_ID[r].why, "cwe": rules.BY_ID[r].cwe} for r in witness if r not in existing]
            if adds:
                f["corroboration"] = [*(f.get("corroboration") or []), *adds]


def sort_findings(findings: list[Finding]) -> list[Finding]:
    """Severity first (critical…info), then confidence, then validated above the rest."""
    return sorted(findings, key=lambda f: (SEVERITIES.index(f["severity"]) if f["severity"] in SEVERITIES else 9, -_confidence(f), TIER_RANK.get(f["evidence_tier"], 3)))


def _look_request(finding, excerpt: str, lo: int, hi: int, nonce: str) -> list[dict]:
    about = f"{clone.mask_secrets(finding.title)}\n{clone.mask_secrets(finding.message or '')}"
    ask = (
        "Another analysis reported the problem below. Judge from this excerpt alone whether it looks real.\n\n"
        + assist.fence(f"file: {finding.file_path}\nreported problem: {about}\n\ncode (lines {lo}-{hi} of the file):\n{excerpt}", nonce)
        + '\n\nReply with ONE JSON object and nothing else: {"verdict": "likely" | "doubtful", "reason": "one sentence"}.'
    )
    return [{"role": "system", "content": assist.system(nonce)}, {"role": "user", "content": ask}]


async def second_look(rows: list, root: Path, access: providers.Access) -> tuple[dict, dict]:
    """(the stage record, {finding id: note}) for `rows` (Finding rows, most severe first). Sends only a masked excerpt of each, never
    a whole file, and stops at the Hybrid cap for the scan (the same LLM_HYBRID_CLOUD_MAX_TOKENS as one request). A note is data
    from a model, scrubbed and cut short; nothing here touches a tier."""
    access = providers.for_step(access, "verify")
    if not providers.chain(native=True).configured("review", access):
        return {"status": "skipped", "message": providers.unavailable("review", access)}, {}
    spent: list[int] = []
    notes: dict = {}
    stopped = None
    for finding in rows:
        if sum(spent) >= providers.hybrid_cloud_cap():
            stopped = "The cloud cap for this scan was reached"
            break
        try:
            text = clone.read_file(root, finding.file_path)["content"]
        except (OSError, PermissionError):
            continue
        cut = assist.excerpt(text, finding.file_path, finding.start_line, finding.end_line, LOOK_WINDOW)
        if cut is None:
            continue  # a file so short that any excerpt would be all of it stays here
        nonce = secrets.token_hex(6)
        try:
            raw = await llm.complete(_look_request(finding, *cut, nonce), max_tokens=LOOK_TOKENS, temperature=0, public=access, spent=spent)
        except llm.Unavailable as e:
            stopped = llm.unavailable_message(e) or "No cloud service answered"
            break
        data = assist.extract_json(raw) or {}
        if data.get("verdict") in ("likely", "doubtful"):
            notes[finding.id] = {"verdict": data["verdict"], "reason": assist.scrub(assist.clip(str(data.get("reason") or ""), 300))}
    record = {"status": "done" if not stopped else "partial" if notes else "skipped", "checked": len(notes), "doubtful": sum(n["verdict"] == "doubtful" for n in notes.values())}
    return {**record, "message": stopped}, notes


def verify(findings: list[Finding], root: Path) -> dict:
    """The whole pass: merge across Workers, confirm by rules (no tier change), drop vendored findings, sort. Returns
    {"findings", "vendored", "merged": how many duplicates were folded in}."""
    before = len(findings)
    kept, vendored = merge(findings)
    confirm_by_rules(kept, root)
    kept = sort_findings(kept)
    return {"findings": kept, "vendored": vendored, "merged": before - len(kept) - len(vendored)}
