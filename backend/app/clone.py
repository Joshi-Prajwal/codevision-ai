"""Shallow clones of GitHub repositories, kept as untrusted data.

Nothing from a repository is ever executed here. git runs with system/global config, hooks,
templates, credential helpers, LFS filters and symlinks all disabled, so a repository can't
make git run anything or point outside its own folder. After checkout `.git` is deleted and
dependency/build folders, binaries, minified and oversized files are removed; what's left
must fit the limits. Blocking work: call from a thread."""

import base64
import contextlib
import os
import re
import secrets
import shutil
import signal
import stat
import subprocess
import threading
import time
from pathlib import Path

MAX_FILES = 5_000
MAX_BYTES = 200 * 1024 * 1024
MAX_FILE_BYTES = 1024 * 1024  # larger files are dropped from the clone and never served
CLONE_TIMEOUT = 180
MAX_CLONE_DISK = 2 * MAX_BYTES  # what a clone may occupy while it arrives (before binaries and build folders are pruned)
SIZE_CHECK_SECONDS = 2
# All git inherits from the server's environment. Windows needs the first few to find its own tools.
GIT_ENV = {"PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"}
SKIP_DIRS = {".git", "node_modules", "vendor", "dist", "build", "out", ".next", "__pycache__", ".venv", "venv", "bower_components"}
MINIFIED = re.compile(r"\.min\.(js|css|mjs)$|\.map$", re.I)
BRANCH = re.compile(r"^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$")

class CloneError(Exception):
    """A user-facing reason the clone was refused or failed."""


class Stopped(CloneError):
    """The job was cancelled or its repository removed while cloning."""


def _auth_env(token: str | None) -> dict[str, str]:
    """A private repo's token reaches git only through the environment (never argv, never logs,
    never written to a config file): one extra HTTP header, scoped to https://github.com/."""
    if not token:
        return {}
    basic = base64.b64encode(f"x-access-token:{token}".encode()).decode()
    return {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "http.https://github.com/.extraheader", "GIT_CONFIG_VALUE_0": f"Authorization: Basic {basic}"}


def _kill_tree(proc: subprocess.Popen) -> None:
    """Kill git and its helpers (e.g. git-remote-https): killing only git leaves them holding
    the output pipes, and the stop would wait for the whole transfer. Only while git still runs: once it has exited, its PID
    can belong to another process, whose whole tree a kill by PID would take down. Waits briefly, so callers see it ended."""
    if proc.poll() is not None:
        pass
    elif os.name == "nt":
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], capture_output=True)
    else:
        with contextlib.suppress(ProcessLookupError):
            if os.getpgid(proc.pid) == proc.pid:  # it leads its own group (start_new_session): kill the whole group
                os.killpg(proc.pid, signal.SIGKILL)
            else:  # a group it merely joined may be ours: kill only the process
                proc.kill()
    with contextlib.suppress(subprocess.TimeoutExpired):
        proc.communicate(timeout=2)
    with contextlib.suppress(subprocess.TimeoutExpired):  # a helper that escaped the group can keep the pipes open
        proc.wait(timeout=2)


def disk_usage(root: Path) -> int:
    """Bytes under `root` right now. Files can vanish while git works: those count as nothing."""
    total = 0
    for dirpath, _, filenames in os.walk(root):
        for name in filenames:
            with contextlib.suppress(OSError):
                total += os.lstat(os.path.join(dirpath, name)).st_size
    return total


def _git(*args: str, cwd: Path | None = None, token: str | None = None, stop: threading.Event | None = None, watch: Path | None = None) -> str:
    # Only what git needs to run: never the server's own environment, which holds every key this process has.
    env = {
        **{k: v for k, v in os.environ.items() if k.upper() in GIT_ENV},
        "HOME": os.devnull,  # (no ~/.gitconfig, no ~/.netrc)
        "GIT_ASKPASS": "",
        "SSH_ASKPASS": "",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,  # no user config: no credential helpers, aliases or filters
        "GIT_TERMINAL_PROMPT": "0",
        "GCM_INTERACTIVE": "never",
        "GIT_LFS_SKIP_SMUDGE": "1",
        "GIT_CONFIG_COUNT": "0",  # ignore any inherited env config
        **_auth_env(token),
    }
    safe = [
        "-c", "credential.helper=",
        "-c", "core.symlinks=false",
        "-c", "core.hooksPath=" + os.devnull,
        "-c", "core.fsmonitor=false",
        "-c", "protocol.allow=never",
        "-c", "protocol.https.allow=always",
        "-c", "protocol.file.allow=never",
        "-c", "protocol.ext.allow=never",
        "-c", "http.followRedirects=false",
        "-c", "submodule.recurse=false",
        "-c", "fetch.recurseSubmodules=false",
        "-c", "core.sshCommand=false",
        "-c", "filter.lfs.smudge=",
        "-c", "filter.lfs.process=",
        "-c", "filter.lfs.required=false",
    ]
    proc = subprocess.Popen(
        ["git", *safe, *args], cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace",
        start_new_session=os.name != "nt",  # its own process group, so the whole tree can be killed
    )
    deadline = time.monotonic() + CLONE_TIMEOUT
    next_size_check = time.monotonic() + SIZE_CHECK_SECONDS
    while True:
        try:
            out, err = proc.communicate(timeout=0.25)
            break
        except subprocess.TimeoutExpired:
            stopped = bool(stop and stop.is_set())
            if stopped or time.monotonic() > deadline:
                _kill_tree(proc)
                if stopped:
                    raise Stopped("Stopped.") from None
                raise CloneError(f"Cloning took longer than {CLONE_TIMEOUT // 60} minutes and was stopped.") from None
            if watch is not None and time.monotonic() > next_size_check:  # GitHub's size hint can be wrong: the disk is the truth
                next_size_check = time.monotonic() + SIZE_CHECK_SECONDS
                if disk_usage(watch) > MAX_CLONE_DISK:
                    _kill_tree(proc)
                    raise CloneError(f"This repository is over {MAX_CLONE_DISK // 1024 // 1024} MB on disk — too large to analyse.") from None
    if proc.returncode != 0:
        # git's own output is never logged or shown: only these fixed messages leave here.
        if any("Remote branch" in line and "not found" in line for line in err.splitlines()):
            raise CloneError("That branch doesn't exist on GitHub.")
        raise CloneError("GitHub refused the clone — the repository may be private, renamed or deleted.")
    return out.strip()


def rmtree(path: Path) -> None:
    def unlock(fn, p, _exc):  # git marks pack files read-only; Windows won't delete those
        os.chmod(p, stat.S_IWRITE)
        fn(p)

    if path.exists():
        shutil.rmtree(path, onexc=unlock)


WEB_ASSETS = {".js", ".mjs", ".cjs", ".css", ".html", ".htm", ".svg", ".json", ".xml"}


def _is_binary_or_minified(path: Path) -> bool:
    if MINIFIED.search(path.name):
        return True
    with path.open("rb") as f:
        head = f.read(32 * 1024)
    # A long line means "minified" in web assets only; real source (a Python file with embedded HTML, say) keeps
    # lines of a few thousand characters, so elsewhere only an absurd line (a data blob) counts.
    limit = 2000 if path.suffix.lower() in WEB_ASSETS else 20_000
    return b"\0" in head[:8192] or any(len(line) > limit for line in head.split(b"\n"))


def prune(root: Path) -> tuple[int, int]:
    """Delete everything we don't keep; returns (files, bytes) left. Raises CloneError over the limits."""
    files = size = 0
    for dirpath, dirnames, filenames in os.walk(root):  # never follows symlinks
        here = Path(dirpath)
        for d in list(dirnames):
            if d in SKIP_DIRS or (here / d).is_symlink():
                dirnames.remove(d)
                p = here / d
                p.unlink() if p.is_symlink() else rmtree(p)
        for name in filenames:
            p = here / name
            if p.is_symlink() or not p.is_file() or p.stat().st_size > MAX_FILE_BYTES or _is_binary_or_minified(p):
                p.unlink()
                continue
            files += 1
            size += p.stat().st_size
            if files > MAX_FILES:
                raise CloneError(f"This repository has more than {MAX_FILES:,} source files — too large to analyse.")
            if size > MAX_BYTES:
                raise CloneError(f"This repository has more than {MAX_BYTES // 1024 // 1024} MB of source — too large to analyse.")
    return files, size


SHA = re.compile(r"^[0-9a-f]{7,64}$")


def changed_files(tmp: Path, base_sha: str, token: str | None, stop: threading.Event | None) -> list[str] | None:
    """The paths `git diff --name-only` reports between `base_sha` and HEAD in the fresh shallow clone `tmp`, or None when the
    comparison can't be made (the commit isn't there to fetch). Run before `.git` is removed. Only commits are fetched: no code
    from either side is executed."""
    if not SHA.fullmatch(base_sha):
        return None
    try:
        _git("fetch", "--depth=1", "--no-tags", "origin", base_sha, cwd=tmp, token=token, stop=stop)
        out = _git("-c", "core.quotepath=false", "diff", "--name-only", "--no-renames", "-z", base_sha, "HEAD", cwd=tmp)
    except Stopped:
        raise
    except CloneError:
        return None
    return [name for name in out.split("\0") if name]


def checkout(owner: str, name: str, branch: str, dest: Path, token: str | None = None, stop: threading.Event | None = None, base_sha: str | None = None) -> tuple:
    """Shallow-clone github.com/owner/name@branch into `dest` (replacing it). Returns
    (commit SHA, files kept, bytes kept), and with `base_sha` a fourth item: the files changed since that commit (or None when
    that can't be worked out). `token` is only for the owner's private repositories."""
    if not BRANCH.fullmatch(branch):
        raise CloneError("That isn't a valid branch name.")
    tmp = dest.with_name(f"{dest.name}.tmp-{secrets.token_hex(4)}")
    tmp.parent.mkdir(parents=True, exist_ok=True)
    try:
        _git("clone", "--depth=1", "--single-branch", "--no-tags", "--template=", f"--branch={branch}", "--", f"https://github.com/{owner}/{name}.git", str(tmp), token=token, stop=stop, watch=tmp)
        sha = _git("rev-parse", "HEAD", cwd=tmp)
        changed = changed_files(tmp, base_sha, token, stop) if base_sha else None
        rmtree(tmp / ".git")
        files, size = prune(tmp)
        if stop and stop.is_set():  # cancelled or removed meanwhile: don't (re)create its folder
            raise Stopped("Stopped.")
        rmtree(dest)
        tmp.rename(dest)
    finally:
        rmtree(tmp)
    return (sha, files, size, changed) if base_sha else (sha, files, size)


# ── Reading a clone ──────────────────────────────────────────

LANGUAGES = {
    ".py": "python", ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript",
    ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
    ".go": "go", ".rs": "rust", ".java": "java", ".kt": "kotlin", ".rb": "ruby", ".php": "php",
    ".cs": "csharp", ".c": "c", ".h": "c", ".cpp": "cpp", ".cc": "cpp", ".hpp": "cpp", ".swift": "swift",
    ".json": "json", ".yml": "yaml", ".yaml": "yaml", ".md": "markdown", ".html": "html", ".css": "css",
    ".scss": "scss", ".sql": "sql", ".sh": "shell", ".bash": "shell", ".xml": "xml", ".toml": "ini", ".ini": "ini",
    ".tf": "hcl", ".vue": "html", ".dart": "dart", ".lua": "lua", ".r": "r", ".scala": "scala",
}


def language_for(path: str) -> str:
    name = path.rsplit("/", 1)[-1]
    if name == "Dockerfile" or name.endswith(".dockerfile"):
        return "dockerfile"
    return LANGUAGES.get(Path(name).suffix.lower(), "plaintext")


def tree(root: Path) -> list[dict]:
    paths = sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file() and not p.is_symlink())
    return [{"path": p, "language": language_for(p)} for p in paths]


def read_file(root: Path, rel: str) -> dict:
    """One file inside `root`, secrets masked. Raises FileNotFoundError / PermissionError."""
    return {"path": rel, "language": language_for(rel), "content": mask_secrets(read_raw(root, rel), rel)}


def read_raw(root: Path, rel: str) -> str:
    """One file inside `root` as it is, secrets NOT masked: for server-side work that masks before anything leaves
    (checking a fix against the real text). Never return this to a client. Raises FileNotFoundError / PermissionError."""
    if not rel or "\0" in rel or "\\" in rel or rel.startswith("/") or ":" in rel or ".." in rel.split("/"):
        raise PermissionError(rel)
    base = root.resolve()
    target = (base / rel).resolve()
    if not target.is_relative_to(base):
        raise PermissionError(rel)
    if (base / rel).is_symlink() or not target.is_file():
        raise FileNotFoundError(rel)
    if target.stat().st_size > MAX_FILE_BYTES:
        raise PermissionError(rel)
    return target.read_bytes().decode("utf-8", errors="replace")


# ── Secrets (Rule 7: never shown in full) ────────────────────

_SECRETS = [
    re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"),  # AWS access key id
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{36,}\b"),  # GitHub tokens
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{22,}\b"),
    re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}\b"),  # Slack
    re.compile(r"\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b"),  # Stripe
    re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b"),  # Google API key
    re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b"),  # JWT
]
# password = "…", "apiKey": "…", SECRET_TOKEN='…' — the quoted value only.
_ASSIGNED = re.compile(
    r"""(?i)((?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|token|private[_-]?key|client[_-]?secret)\w*["']?\s*[:=]\s*["'])([^"'\s]{8,})(["'])"""
)
_PEM = re.compile(r"(-----BEGIN [A-Z ]*PRIVATE KEY-----)(.*?)(-----END [A-Z ]*PRIVATE KEY-----)", re.S)


def _mask(value: str) -> str:
    return value[:4] + "•" * (len(value) - 4)  # same length, so lines and columns don't move


# KEY=value in files made of such assignments (.env, ini, yaml, shell, compose...), where values are usually unquoted.
_CONFIG_FILE = re.compile(r"(^|/)(\.env[^/]*|[^/]*\.(ini|cfg|conf|properties|ya?ml|toml|sh|bash|env|tfvars)|Dockerfile[^/]*|docker-compose[^/]*)$", re.I)
_UNQUOTED = re.compile(
    r"""(?im)^(\s*(?:export\s+|-\s+)?[\w.-]*(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|token|private[_-]?key|client[_-]?secret)[\w.-]*\s*[:=]\s*)([^\s"'#(){}\[\],;]{8,})(\s*(?:\#.*)?)$"""
)


# NAME=value exactly as an env file writes it, wherever it was pasted (a README, a note, a prompt): upper case, no spaces around
# the =, so ordinary code (`token = next_token()`) is left alone.
_ENV_LINE = re.compile(r"""(?m)^(\s*(?:export\s+)?[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|APIKEY|ACCESS_KEY|AUTH_TOKEN|TOKEN|PRIVATE_KEY)[A-Z0-9_]*=)([^\s"'#(){}\[\],;]{8,})(\s*)$""")


def mask_secrets(text: str, path: str | None = None) -> str:
    """Mask secrets, keeping every line and column where it was. `path` (the file's name) additionally
    enables the unquoted KEY=value rule for config-style files."""
    text = _PEM.sub(lambda m: m[1] + re.sub(r"[^\s]", "•", m[2]) + m[3], text)
    for pattern in _SECRETS:
        text = pattern.sub(lambda m: _mask(m[0]), text)
    text = _ASSIGNED.sub(lambda m: m[1] + _mask(m[2]) + m[3], text)
    text = _ENV_LINE.sub(lambda m: m[1] + _mask(m[2]) + m[3], text)
    if path and _CONFIG_FILE.search(path):
        text = _UNQUOTED.sub(lambda m: m[1] + _mask(m[2]) + m[3], text)
    return text
