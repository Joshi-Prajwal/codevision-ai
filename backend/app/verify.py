"""Deterministic re-checks: is a finding still in the code, decided by the rule pack alone (no model, no container).

Used where a re-check must be cheap and certain: right after GitHub reports a fix merged (Refresh from GitHub), when a
re-scan finishes, and first in the Re-check button. Only findings a rule speaks for can be judged here: a Deterministic
finding (its own rule) or one a rule corroborated. The rules run on the file as it is now together with the repository's
build configs (a secret a build config bundles is only a finding with the config in view).

* A witness rule still matches the file: **present** (the line is given). The finding stays Open.
* No witness rule matches, the finding is Deterministic and its flagged code is gone: **resolved**.
* Anything else (a model finding no rule matches any more) can't be decided without the engines: None, so the caller
  shows "Merged, not verified yet: Re-check" and changes nothing. Resolved is never set without a re-check that says so."""

import base64
from datetime import UTC, datetime
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import clone, rules
from app.github import GitHubError, get
from app.models import Finding, FixSuggestion, Repository, ScanJob, User


def _iso(at: datetime) -> str:
    return at.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _norm(text: str) -> str:
    return "\n".join(line.strip() for line in text.replace("\r\n", "\n").split("\n")).strip()


def flagged_present(text: str, snippet: str | None) -> int | None:
    """The line where the finding's flagged code is in `text` (whitespace-insensitive per line), or None."""
    want = _norm(snippet or "")
    if not want:
        return None
    lines = text.replace("\r\n", "\n").split("\n")
    first = want.split("\n")[0]
    size = want.count("\n") + 1
    for i, line in enumerate(lines):
        if line.strip() == first and _norm("\n".join(lines[i:i + size])) == want:
            return i + 1
    return None


def witness_rules(finding: Finding) -> list[str]:
    """The rules that speak for this finding: its own rule and the rules that corroborated it."""
    own = [finding.rule_id] if finding.rule_id in rules.BY_ID else []
    corroborated = [c["ruleId"] for c in finding.corroboration or [] if isinstance(c, dict) and c.get("ruleId") in rules.BY_ID]
    return sorted({*own, *corroborated})


def judge(finding: Finding, witness: list[str], texts: dict[str, str], before: dict[str, list[int]] | None = None) -> dict | None:
    """{"result": "present", "line", "rules"} or {"result": "resolved"} for `texts` (the file and the build configs now),
    or None when the rules can't decide."""
    if not witness:
        return None
    text = texts.get(finding.file_path)
    if text is None:
        return {"result": "resolved", "why": "file removed"} if finding.rule_id in witness else None
    still = rules.still_matches(texts, finding.file_path, witness, before)
    if still:
        lines = next(iter(still.values()))
        return {"result": "present", "line": lines[0], "rules": sorted(still)}
    if finding.rule_id in witness and flagged_present(text, finding.code_snippet) is None:
        return {"result": "resolved", "rules": witness}
    return None


def scanned_hits(finding: Finding, root: Path | None) -> tuple[dict[str, str], dict[str, list[int]] | None]:
    """The build configs of the clone, and the witness rules' hits on the file as scanned (when the clone still holds the
    scanned text): with them a rule that matches the same file elsewhere doesn't count as the flagged occurrence."""
    if root is None or not root.is_dir():
        return {}, None
    configs = rules.build_configs(root)
    try:
        text = clone.read_raw(root, finding.file_path)
    except (OSError, PermissionError):
        return configs, None
    if flagged_present(clone.mask_secrets(text, finding.file_path), finding.code_snippet) is None:
        return configs, None  # the clone is newer than the finding's scan
    return configs, rules.hits({**configs, finding.file_path: text}, finding.file_path)


async def _read_head(repo: Repository, paths: list[str], token: str | None, login: str | None) -> tuple[str, str, dict[str, str]]:
    """(default branch, head commit, {path: text}) read from GitHub (read-only); a missing file is left out."""
    info = await get(f"/repos/{repo.owner}/{repo.name}", token, login)
    branch = info["default_branch"]  # type: ignore[index,call-overload]
    ref = await get(f"/repos/{repo.owner}/{repo.name}/git/ref/heads/{branch}", token, login)
    sha = ref["object"]["sha"]  # type: ignore[index,call-overload]
    texts: dict[str, str] = {}
    for path in paths:
        try:
            data = await get(f"/repos/{repo.owner}/{repo.name}/contents/{path}", token, login, params={"ref": sha})
        except GitHubError as e:
            if e.http_status == 404:
                continue
            raise
        if isinstance(data, dict) and data.get("type") == "file" and data.get("encoding") == "base64" and data.get("size", 0) <= clone.MAX_FILE_BYTES:
            texts[path] = base64.b64decode(data["content"]).decode("utf-8", errors="replace")
    return branch, sha, texts


def record(finding: Finding, verdict: dict, branch: str, commit: str, by: str) -> dict:
    """Store a verdict on the finding (the caller commits): present keeps it Open, resolved sets Resolved with the time."""
    now = datetime.now(UTC)
    names = ", ".join(verdict.get("rules") or witness_rules(finding))
    base = {"at": _iso(now), "branch": branch, "commit": commit[:7], "checked": [f"rule {names}", "the flagged code"], "by": by}
    if verdict["result"] == "present":
        finding.recheck = {**base, "result": "present", "line": verdict["line"], "note": f"Rule {names} still matches line {verdict['line']} of {branch} (commit {commit[:7]})."}
    else:
        finding.status, finding.resolved_at = "resolved", now
        gone = f"{finding.file_path} no longer exists on {branch}" if verdict.get("why") == "file removed" else f"rule {names} no longer matches and the flagged code is gone from {branch}"
        finding.recheck = {**base, "result": "resolved", "note": f"Resolved: {gone} (commit {commit[:7]})."}
    return finding.recheck


async def by_rules(finding: Finding, repo: Repository, user: User, token: str | None, by: str) -> dict | None:
    """Re-check by the rules against the default branch's head, when the rules can decide (`by`: what asked, "merge" or
    "recheck"). Returns the stored re-check, or None (not verified: only the full re-check can say). Raises GitHubError."""
    witness = witness_rules(finding)
    if finding.status != "open" or not witness:
        return None
    configs, before = scanned_hits(finding, Path(repo.clone_path) if repo.clone_path else None)
    branch, sha, texts = await _read_head(repo, [finding.file_path, *sorted(configs)], token, user.github_login)
    verdict = judge(finding, witness, texts, before)
    return record(finding, verdict, branch, sha, by) if verdict else None


async def after_rescan(db: AsyncSession, job_id, repo_id, branch: str, commit: str, root: Path) -> dict[str, int]:
    """When a re-scan finishes: every Open finding of an earlier scan of this repository whose fix was merged is checked
    against the new scan. Found again (same fingerprint): present. Not found, and the rules can decide on the new clone:
    present or resolved. Otherwise nothing changes. The caller commits."""
    merged = (
        await db.execute(
            select(Finding, FixSuggestion)
            .join(FixSuggestion, FixSuggestion.finding_id == Finding.id)
            .join(ScanJob, ScanJob.id == Finding.scan_job_id)
            .where(ScanJob.repository_id == repo_id, ScanJob.id != job_id, Finding.status == "open", FixSuggestion.merged.is_(True))
        )
    ).all()
    if not merged:
        return {"present": 0, "resolved": 0}
    again = set(await db.scalars(select(Finding.fingerprint).where(Finding.scan_job_id == job_id, Finding.status == "open")))
    configs = rules.build_configs(root) if root.is_dir() else {}
    counts = {"present": 0, "resolved": 0}
    for finding, _fix in merged:
        if finding.fingerprint and finding.fingerprint in again:
            finding.recheck = {
                "at": _iso(datetime.now(UTC)), "branch": branch, "commit": commit[:7], "checked": ["the re-scan"], "by": "rescan", "result": "present",
                "note": f"The re-scan of {branch} (commit {commit[:7]}) reports this finding again.",
            }
            counts["present"] += 1
            continue
        witness = witness_rules(finding)
        if not witness:
            continue
        try:
            text = clone.read_raw(root, finding.file_path)
        except (OSError, PermissionError):
            text = None
        texts = {**configs, **({finding.file_path: text} if text is not None else {})}
        if verdict := judge(finding, witness, texts):
            record(finding, verdict, branch, commit, "rescan")
            counts[verdict["result"]] += 1
    return counts

