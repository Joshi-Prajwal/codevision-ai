"""The Code Review engine: Alibaba Open Code Review (`ocr`, Apache-2.0), run in Docker.

Each run: the masked copy mounted READ-ONLY at /repo, a per-job output folder at /out, read-only root FS, no Linux
capabilities, CPU/memory/PID limits, a hard timeout, and no network except the job's model gateway. The container never
holds a provider key: it is told the gateway's address (through a one-port gate on an isolated network) and a
short-lived token that only that gateway accepts and that dies with the batch. The gateway (app.gateway), in this
process, holds the key and talks to the provider. Repository content is data: it is only read by the engine, and
everything the engine says is parsed as data too.

Blocking helpers here run in worker threads; `app.pipeline` drives them."""

import contextlib
import hashlib
import json
import os
import queue
import re
import subprocess
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

from app import clone, providers
from app.providers import Provider

VERSION = "vendored-2026-10-22"  # built from engines/open-code-review/src (commit 375f64c, see VENDORED.md)
IMAGE = f"codevision/open-code-review:{VERSION}"
ENGINES = Path(__file__).resolve().parents[2] / "engines"
BATCH_TIMEOUT = 10 * 60
BACKOFF = (15, 30, 60)  # seconds to wait before retrying a rate-limited batch
MODEL_PLACEHOLDER = "codevision-review"  # what the engine is told its model is; the gateway swaps in the provider's

# ── Choosing what to review (most important source files first) ──────────────

REVIEWABLE = {
    "python", "typescript", "javascript", "go", "rust", "java", "kotlin", "ruby", "php", "csharp",
    "c", "cpp", "swift", "scala", "dart", "lua", "shell", "sql",
}
LOCKFILES = {"package-lock.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "pipfile.lock", "cargo.lock", "go.sum", "composer.lock", "gemfile.lock"}
GENERATED = re.compile(r"(^|/)(generated|__generated__|migrations|fixtures?|testdata|mocks?)/|\.d\.ts$|\.pb\.|_pb2\.py$|\.g\.dart$", re.I)
TESTS = re.compile(r"(^|/)(tests?|__tests__|spec|e2e)/|[._-](test|spec)\.[a-z]+$|(^|/)test_[^/]+$", re.I)
CORE_DIRS = re.compile(r"(^|/)(src|app|lib|server|api|internal|pkg|cmd|core|services?|routes?|controllers?|handlers?)/", re.I)
ENTRYPOINT = re.compile(r"(^|/)(main|index|app|server|api|handler|routes?|auth|db|models?)\.[a-z]+$", re.I)
MAX_REVIEW_BYTES = 60_000  # one file must fit a small model's context comfortably


def pick_files(root: Path, limit: int) -> tuple[list[str], int, list[str]]:
    """(files to review, how many were eligible, source files skipped as too large). Skips lock,
    generated, vendored/minified (already pruned from the clone), binary (pruned) and tiny files;
    ranks the rest, most important first."""
    scored, too_large = [], []
    for f in clone.tree(root):
        path = f["path"]
        size = (root / path).stat().st_size
        if f["language"] not in REVIEWABLE or path.rsplit("/", 1)[-1].lower() in LOCKFILES or GENERATED.search(path):
            continue
        if size > MAX_REVIEW_BYTES:
            too_large.append(path)
            continue
        if size < 120:
            continue
        score = min(size, 20_000) / 1000  # more code, more to review (capped)
        score += 8 if CORE_DIRS.search(path) else 0
        score += 5 if ENTRYPOINT.search(path) else 0
        score -= 12 if TESTS.search(path) else 0  # ranked last; the engine itself often filters these out (see filtered_files)
        score -= path.count("/") * 0.5  # shallower first
        scored.append((score, path))
    scored.sort(key=lambda s: (-s[0], s[1]))
    return [p for _, p in scored[:limit]], len(scored), too_large


def masked_copy(root: Path, dest: Path) -> Path:
    """Every file of the clone with its secrets masked (same length, so lines and columns match the clone): the only
    copy the engine's container, and so the model endpoint, ever sees. The caller deletes it after the stage."""
    for f in clone.tree(root):
        target = dest / f["path"]
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(clone.mask_secrets(clone.read_raw(root, f["path"]), f["path"]), encoding="utf-8", newline="")
    dest.mkdir(parents=True, exist_ok=True)
    return dest


# ── Docker plumbing ───────────────────────────────────────────────────────────


class ReviewError(Exception):
    """A user-facing reason the review stage stopped (never contains the key)."""

    def __init__(self, message: str, kind: str = "failed"):
        super().__init__(message)
        self.kind = kind  # "failed" | "skipped"


def _docker(*args: str, timeout: int = 120) -> subprocess.CompletedProcess:
    return subprocess.run(["docker", *args], capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)


def ensure_runtime(hosts: list[str] | None = None) -> None:
    """Docker running, and the engine image and the job-gate image built. (`hosts` is no longer used: the container
    reaches only the job's gateway, whichever providers are configured.)"""
    from app.engine import sandbox

    try:
        if _docker("version", "--format", "{{.Server.Version}}", timeout=30).returncode != 0:
            raise ReviewError("Docker isn't running — the code review engine runs in a container. Start Docker Desktop and re-scan.")
    except FileNotFoundError:
        raise ReviewError("Docker isn't installed — the code review engine runs in a container.") from None
    if _docker("image", "inspect", IMAGE).returncode != 0:
        if _docker("build", "-t", IMAGE, str(ENGINES / "open-code-review"), timeout=900).returncode != 0:
            raise ReviewError("The code review engine image couldn't be built. See backend/README.md → Code Review engine.")
    try:
        sandbox.ensure_gate_image()
    except sandbox.GateError as e:
        raise ReviewError(str(e)) from None


def purge_stale_containers() -> int:
    """Remove review-engine containers a killed worker left running (they are named cv-review-*). Returns how many."""
    ids = _docker("ps", "-aq", "--filter", "name=cv-review-", timeout=30).stdout.split()
    if ids:
        _docker("rm", "-f", *ids, timeout=60)
    return len(ids)


# What the docker CLI process itself needs from our environment: nothing else of this process (no database URL, OAuth
# secret or provider key) is handed to it, and `-e NAME` forwards only the OCR_* names below into the container.
_DOCKER_ENV = ("PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
               "DOCKER_HOST", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "DOCKER_CONTEXT", "DOCKER_CONFIG")
ENGINE_VARS = ("OCR_LLM_URL", "OCR_LLM_TOKEN", "OCR_LLM_MODEL", "OCR_LLM_PROTOCOL")


def engine_env(gateway_url: str, token: str) -> dict[str, str]:
    """The `docker` CLI's environment for one batch: what it needs to run, plus the engine's settings, which `-e NAME`
    forwards into the container without the values ever appearing on a command line. The engine is told the job
    gateway's address and the job's token — never a provider's address, model or key."""
    env = {k: os.environ[k] for k in _DOCKER_ENV if k in os.environ}
    env.update(OCR_LLM_URL=gateway_url, OCR_LLM_TOKEN=token, OCR_LLM_MODEL=MODEL_PLACEHOLDER, OCR_LLM_PROTOCOL="openai")
    return env


_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_URL = re.compile(r"https?://\S+")
# Provider and product names that an endpoint's own error text may carry: never shown (Rule 2).
_BRANDS = re.compile(r"\b(gemini|groq|openrouter|openai|anthropic|google(?: ai)?|vertex|mistral|deepseek|qwen|nvidia)\b", re.I)
_IDENTIFIER = re.compile(r"\b(?:org|req|key|proj|project|user|acct)_[A-Za-z0-9]{8,}\b")  # ids a provider's error message carries (organisation, request...)


def sanitize(line: str) -> str:
    """Engine output shown in the Review Log: no ANSI, no key, no endpoint or model name (Rule 2), secrets masked."""
    line = _ANSI.sub("", line).strip()
    chain = providers.chain()
    for secret in chain.secrets():
        line = line.replace(secret, "•••")
    line = _URL.sub("the model endpoint", line)
    line = _IDENTIFIER.sub("•••", line)
    for name in sorted(chain.hidden_names(), key=len, reverse=True):  # exact configured names first ("vendor/model-1" whole)
        line = line.replace(name, "the model")
    line = _BRANDS.sub("the model", line)
    return clone.mask_secrets(line.removeprefix("[ocr] "))


@dataclass
class Batch:
    exit_code: int
    stderr: list[str] = field(default_factory=list)
    result: dict | None = None
    stopped: bool = False
    counted: bool = False  # the batch's gateway already counted its tokens against the provider's budget


# The pipeline chose the batch's provider under the repository's privacy mode (providers.Chain.pick); the batch's gateway is
# a chain of that one provider, and this lets it through the gateway's own eligibility check unchanged.
PINNED = providers.Access(public=True, mode="cloud")


def run_batch(root: Path, paths: list[str], out_dir: Path, name: str, token_budget: int, stop: threading.Event, lines: queue.Queue, provider: Provider) -> Batch:
    """One `ocr scan` over `paths`, behind the batch's own model gateway. The gateway (in this process) holds `provider`'s
    key; the container is told only the gateway's address, through a one-port gate on an isolated network, and a token
    that works for this gateway alone and dies when the batch ends. Streams sanitized progress to `lines`; kills the
    container on `stop`; removes the gate and the network afterwards."""
    from app.engine import sandbox
    from app.gateway import Gateway

    with Gateway(lines, stop, chain=providers.Chain([provider]), interval=0, role="review", public=PINNED) as gateway:
        try:
            network, url = sandbox.open_gate(name, gateway.port)
        except sandbox.GateError as e:
            return Batch(exit_code=-1, stderr=[str(e)])
        try:
            batch = _run_container(root, paths, out_dir, name, token_budget, stop, lines, network, url, gateway.token)
        finally:
            sandbox.cleanup(name)
        batch.counted = gateway.tokens > 0
        return batch


def _run_container(root: Path, paths: list[str], out_dir: Path, name: str, token_budget: int, stop: threading.Event, lines: queue.Queue, network: str, gateway_url: str, token: str) -> Batch:
    """The `ocr scan` container itself, on the job's isolated network, with the gateway's address and the job's token."""
    out_dir.mkdir(parents=True, exist_ok=True)
    result_file = out_dir / "result.json"
    result_file.unlink(missing_ok=True)
    cmd = [
        "docker", "run", "--rm", "--name", name,
        "--network", network,
        "--read-only", "--tmpfs", "/tmp", "--tmpfs", "/home/ocr:uid=1000,gid=1000",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--cpus", "1", "--memory", "1g", "--pids-limit", "256",
        "-v", f"{root}:/repo:ro", "-v", f"{out_dir}:/out",
        *[a for var in ENGINE_VARS for a in ("-e", var)],
        IMAGE, "scan", "--repo", "/repo", "--path", ",".join(paths),
        "--format", "json", "--output", "/out/result.json", "--color", "never",
        "--concurrency", "1", "--no-plan", "--no-summary", "--timeout", str(BATCH_TIMEOUT // 60 - 1),
        "--max-tokens-budget", str(max(1, token_budget)),
    ]
    proc = subprocess.Popen(cmd, env=engine_env(gateway_url, token), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace")
    batch = Batch(exit_code=-1)

    def pump():
        in_body = False  # an endpoint's error answer is pretty-printed JSON over many lines: summarised, not echoed
        for raw in proc.stderr:
            batch.stderr.append(raw)
            text = raw.strip()
            if not text:
                continue
            if in_body and re.match(r'^[\[\]{}",]', text):
                continue
            in_body = False
            if text.startswith("Scan subtask error") or ("POST" in text and re.search(r"\b[45]\d\d\b", text) and text.endswith(("[{", "{", ":"))):
                status = re.search(r"\b([45]\d\d)\b", text)
                head = text.split(":")[0]
                lines.put(sanitize(f"{head}: the model endpoint answered {status[1] if status else 'with an error'}"))
                in_body = True
                continue
            lines.put(sanitize(raw))

    reader = threading.Thread(target=pump, daemon=True)
    reader.start()
    deadline = time.monotonic() + BATCH_TIMEOUT
    while proc.poll() is None:
        if stop.is_set() or time.monotonic() > deadline:
            batch.stopped = stop.is_set()
            _docker("kill", name, timeout=30)
            with contextlib.suppress(subprocess.TimeoutExpired):
                proc.wait(timeout=15)
            if not batch.stopped:
                batch.stderr.append("timed out")
            break
        time.sleep(0.25)
    reader.join(timeout=5)
    batch.exit_code = proc.returncode if proc.returncode is not None else -1
    if result_file.exists():
        with contextlib.suppress(ValueError, OSError):
            batch.result = json.loads(result_file.read_text(encoding="utf-8"))
    return batch


_SUBTASK_ERROR = re.compile(r"Scan subtask error for (\S+) \(batch")


_FILTERED = re.compile(r"Skipping (\S+) [—-] filtered by")


def filtered_files(batch: Batch, paths: list[str]) -> list[str]:
    """Files the engine skipped on its own include/exclude rules (e.g. tests): never counted as reviewed."""
    skipped = {m[1] for line in batch.stderr if (m := _FILTERED.search(line))}
    return [p for p in paths if p in skipped]


def failed_files(batch: Batch, paths: list[str]) -> list[str]:
    """Files the engine errored on inside an otherwise successful run (e.g. the model returned an
    invalid tool call). ocr still exits 0 and writes results for the other files, so these must not be
    counted as reviewed."""
    errored = {m[1] for line in batch.stderr if (m := _SUBTASK_ERROR.search(line))}
    return [p for p in paths if p in errored]


def classify(batch: Batch) -> str | None:
    """None when the batch worked; else auth | model | quota | rate_limit | too_large | timeout | error."""
    if batch.exit_code == 0 and batch.result is not None:
        return None
    text = "".join(batch.stderr)
    if re.search(r"\b(401|403)\b|invalid_api_key|Invalid API Key|unauthori[sz]ed|API key not valid|valid API key|API_KEY_INVALID", text, re.I):
        return "auth"
    if re.search(r"model_not_found|model .* (does not exist|not found)|decommissioned", text, re.I):
        return "model"
    if re.search(r"\b413\b|request too large|context_length|maximum context", text, re.I):
        return "too_large"
    if re.search(r"exceeded your current quota|RESOURCE_EXHAUSTED|insufficient_quota|per day|daily (limit|quota)|out of credits", text, re.I):
        return "quota"  # used up for the day (or the plan): it will not be back soon
    if re.search(r"\b429\b|rate.?limit|too many requests|tokens per (minute|day)", text, re.I):
        return "rate_limit"
    if "timed out" in text:
        return "timeout"
    return "error"


def check_endpoint(provider: Provider) -> None:
    """Fail fast (and cheaply) on a bad key or a missing model before starting any container."""
    import httpx

    try:
        r = httpx.get(provider.base.rstrip("/") + "/models", headers=provider.headers(), timeout=20)
    except httpx.HTTPError:
        raise ReviewError("The code review engine couldn't reach its model endpoint. Check the network and re-scan.") from None
    if r.status_code in (401, 403) or (r.status_code == 400 and re.search(r"api[ _-]?key (is )?(not valid|invalid)|valid api key|API_KEY_INVALID", r.text, re.I)):
        raise ReviewError("The code review engine's API key was rejected (invalid or expired). Update the key in backend/.env.local and re-scan.")
    if r.status_code == 429:
        return  # rate-limited even here: the batches back off
    if r.status_code != 200:
        raise ReviewError(f"The code review engine's model endpoint answered {r.status_code}. Try again later.")
    models = {str(m.get("id", "")).removeprefix("models/") for m in r.json().get("data", [])}
    if provider.model not in models:
        raise ReviewError("The configured review model isn't available on the model endpoint. Update the model in backend/.env.local and re-scan.")


# ── Turning engine output into findings ───────────────────────────────────────

SEVERITIES = ("critical", "high", "medium", "low", "info")
# ocr categories → CodeVision's review categories.
CATEGORIES = {
    "bug": "bug",
    "security": "security-smell",
    "performance": "performance",
    "maintainability": "maintainability",
    "documentation": "maintainability",
    "test": "code-smell",
    "style": "code-smell",
    "other": "code-smell",
}
WHY = {
    "bug": "Left as is, this can make the code behave incorrectly at runtime.",
    "security-smell": "Patterns like this often turn into security vulnerabilities — confirm whether it is exploitable before relying on it.",
    "performance": "It can waste time or memory, and the cost grows with the input.",
    "maintainability": "It makes the code harder to understand, change and test safely.",
    "code-smell": "It is a sign of code that tends to cause problems later.",
}
_SENTENCE = re.compile(r"(?<=[.!?])\s+")


def _text(value) -> str:
    """Engine-written finding text: secrets masked, and the key (never expected there) redacted."""
    if not isinstance(value, str):
        return ""
    for secret in providers.chain().secrets():
        value = value.replace(secret, "•••")
    return clone.mask_secrets(value)


def _first_sentence(text: str, limit: int) -> str:
    head = _SENTENCE.split(text.strip(), maxsplit=1)[0] if text.strip() else ""
    # Drop markdown decoration only (headings, quotes, bullets, bold) — never underscores in identifiers.
    head = re.sub(r"^[#>*\-\s]+", "", head).replace("**", "").strip()
    if len(head) <= limit:
        return head
    cut = head[: limit - 1]
    if " " in cut[limit // 2 :]:  # end on a whole word, not mid-word
        cut = cut[: cut.rindex(" ")]
    return cut.rstrip(" ,;:") + "…"


def fingerprint(path: str, category: str, anchor: str) -> str:
    """What identifies a finding across scans (dismissals and Resolved follow it): file, category and the anchored
    source text with whitespace normalised, so a finding keeps its identity when its lines move."""
    return hashlib.sha256(f"{path}\n{category}\n{' '.join(anchor.split())}".encode()).hexdigest()


def _unique_anchor(content: str, lines: list[str], start: int, end: int) -> tuple[str, int, int] | None:
    """The source text at start..end, widened by up to 4 neighbouring lines until it occurs exactly
    once in the file (the frontend places findings by their anchor text)."""
    for step in range(5):
        text = "\n".join(lines[start - 1 : end]).rstrip("\r")
        if text.strip() and content.count(text) == 1:
            return text, start, end
        # Widen below first (the finding keeps its first line), then above, alternating.
        if end < len(lines) and (step % 2 == 0 or start == 1):
            end += 1
        elif start > 1:
            start -= 1
        else:
            break
    return None


def _how_to_fix(comment: dict, start: int, end: int) -> str:
    suggestion = _text(comment.get("suggestion_code") or "").strip("\n")
    if not suggestion:
        advice = [s for s in _SENTENCE.split(_text(comment.get("content"))) if re.search(r"\b(should|consider|use|replace|avoid|instead|add|remove|check|validate)\b", s, re.I)]
        return advice[0].strip() if advice else "Apply the change described above, then re-scan to confirm."
    code = suggestion.splitlines()
    where = f"line {start}" if start == end else f"lines {start}–{end}"
    if len(code) == 1 and len(code[0]) <= 160:
        return f"Change {where} to `{code[0].strip()}`."
    return f"Replace {where} with the suggested version, which starts `{code[0].strip()[:120]}` ({len(code)} lines). It is an AI suggestion — review it before applying."


def parse(result: dict, root: Path) -> list[dict]:
    """ocr JSON → finding rows (without ids). Drops findings whose file or lines don't exist in the
    clone, de-duplicates, and masks secrets. Every finding is the model's reasoning: tier ai_suggestion."""
    drafts: dict[tuple, dict] = {}
    for c in result.get("comments") or []:
        if not isinstance(c, dict):
            continue
        path = str(c.get("path") or "").replace("\\", "/").removeprefix("/repo/").removeprefix("./")
        try:
            content = clone.read_file(root, path)["content"]  # masked: the same text the editor shows
        except (PermissionError, FileNotFoundError, OSError):
            continue
        lines = content.split("\n")
        try:
            start, end = int(c.get("start_line") or 0), int(c.get("end_line") or c.get("start_line") or 0)
        except (TypeError, ValueError):
            continue
        start, end = min(start, end), max(start, end)
        if start < 1 or end > len(lines):
            # No usable line (e.g. a file-level comment on line 0): locate the code it quotes, if it
            # occurs exactly once; otherwise the finding can't be placed and is dropped.
            quoted = _text(c.get("existing_code") or "").strip("\n")
            if not quoted.strip() or content.count(quoted) != 1:
                continue
            start = content[: content.index(quoted)].count("\n") + 1
            end = start + quoted.count("\n")
        anchored = _unique_anchor(content, lines, start, end)
        if not anchored:
            continue
        anchor, start, end = anchored
        category = CATEGORIES.get(str(c.get("category") or "").lower(), "code-smell")
        severity = str(c.get("severity") or "").lower()
        severity = severity if severity in SEVERITIES else "medium"
        if category in ("code-smell", "maintainability") and severity == "low" and str(c.get("category")).lower() in ("style", "documentation"):
            severity = "info"
        body = _text(c.get("content"))
        if not body.strip():
            continue
        title = _first_sentence(body, 90)
        rest = body.strip()[len(_SENTENCE.split(body.strip(), maxsplit=1)[0]) :].strip()
        thinking = _text(c.get("thinking"))
        why = " ".join(_SENTENCE.split(thinking.strip())[:2]).strip()[:400] if thinking.strip() else WHY[category]
        draft = {
            "engine": "review",
            "category": category,
            "severity": severity,
            "evidence_tier": "ai_suggestion",  # model reasoning; never "validated" (only sandbox proof is)
            "title": title,
            "message": _first_sentence(body, 300),
            "file_path": path,
            "start_line": start,
            "end_line": end,
            "start_col": 1,
            "end_col": len(lines[end - 1].rstrip("\r")) + 1,
            "code_snippet": anchor,
            "fingerprint": fingerprint(path, category, anchor),
            "raw": {"category": c.get("category"), "severity": c.get("severity"), "start_line": c.get("start_line"), "end_line": c.get("end_line")},
            "explanation": {"what": rest[:1200], "why": why, "impact": "", "how_to_fix": _how_to_fix(c, start, end)},
        }
        key = (path, start, end, category)
        kept = drafts.get(key)
        if not kept or SEVERITIES.index(severity) < SEVERITIES.index(kept["severity"]):
            drafts[key] = draft
    return list(drafts.values())
