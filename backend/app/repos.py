"""GitHub repositories, Paste-Any-Repo, and cloned repositories (workspace files).

Responses use the frontend's camelCase shapes (frontend/src/lib/types.ts)."""

import asyncio
import hashlib
import logging
import time
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Annotated, Literal

from cryptography.fernet import InvalidToken
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app import allowance, clone, events, github, killswitch, local_model, providers
from app.auth import current_user, is_admin, same_origin
from app.config import settings
from app.db import get_db
from app.models import Finding, Repository, ScanJob, User
from app.schemas import Strict
from app.schemas import Strict

log = logging.getLogger("codevision.repos")
router = APIRouter()


def by_url(user_id: uuid.UUID, url: str):
    """The user's repository at this GitHub address. GitHub names are case-insensitive, and so is this (and the database's
    unique index on lower(url))."""
    return select(Repository).where(Repository.user_id == user_id, func.lower(Repository.url) == url.lower()).order_by(Repository.created_at).limit(1)


def token_of(user: User) -> str | None:
    if not user.github_token_encrypted:
        return None
    try:
        return settings.fernet.decrypt(user.github_token_encrypted).decode()
    except InvalidToken:  # FERNET_KEY changed: treat as not connected
        return None


def _check_repo_name(owner: str, name: str) -> None:
    if not github.OWNER.fullmatch(owner) or not github.NAME.fullmatch(name) or name in (".", ".."):
        raise HTTPException(422, "That isn't a valid GitHub repository.")


def _iso(dt: datetime | None) -> str | None:
    return dt.isoformat() if dt else None


def done_scans(repo: Repository):
    """The finished scans the workspace can show, newest first: those of the branch it is viewing (the branch switcher), or
    of any branch when none was picked. Every place that picks "the scan the workspace shows" starts from this."""
    q = select(ScanJob).where(ScanJob.repository_id == repo.id, ScanJob.status == "done")
    if repo.viewed_branch:
        q = q.where(ScanJob.branch == repo.viewed_branch)
    return q.order_by(ScanJob.finished_at.desc())


def clone_dir(repo: Repository, branch: str) -> Path:
    """Where a branch's scan keeps its clone: the default branch in the repository's own folder, every other branch in its
    own, so switching branches shows each branch's scanned files without cloning again."""
    if branch == repo.default_branch:
        return settings.clones_dir / str(repo.id)
    return settings.clones_dir / f"{repo.id}@{hashlib.sha256(branch.encode()).hexdigest()[:12]}"


def remove_clones(repo_id: uuid.UUID) -> None:
    clone.rmtree(settings.clones_dir / str(repo_id))
    for extra in settings.clones_dir.glob(f"{repo_id}@*") if settings.clones_dir.is_dir() else []:
        clone.rmtree(extra)


def repo_out(r: Repository, jobs: list[ScanJob]) -> dict:
    mine = [j for j in jobs if j.repository_id == r.id]
    done = [j for j in mine if j.status == "done" and j.commit_sha]
    viewing = r.viewed_branch or (done[-1].branch if done else r.default_branch)
    # The commit the files on screen are at: the clone's (a scan or a sync set it), else the latest scan's of this branch.
    commit = (r.clone_commits or {}).get(viewing) or next((j.commit_sha for j in reversed(done) if j.branch == viewing), None)
    return {
        "id": str(r.id),
        "owner": r.owner,
        "name": r.name,
        "fullName": f"{r.owner}/{r.name}",
        "url": r.url,
        "source": r.source,
        "description": r.description or "",
        "language": r.language or "Other",
        "defaultBranch": r.default_branch,
        "branches": list(dict.fromkeys([r.default_branch, *(j.branch for j in mine)])),
        "commit": (commit or "")[:7],
        "viewedBranch": viewing,
        "stars": r.stars or 0,
        "sizeKb": r.size_kb or 0,
        "isPrivate": r.is_private,
        "updatedAt": _iso(r.pushed_at or r.created_at),
        "addedAt": _iso(r.created_at),
        "privacyMode": r.privacy_mode,
        "cloudFallback": r.cloud_fallback,
        # A private repository nobody has chosen a mode for yet: the UI asks once before it is scanned again.
        "modeConfirmed": r.mode_confirmed,
    }


def job_out(j: ScanJob, counts: dict | None = None) -> dict:
    """`counts`: open findings by severity, only for a job where an engine actually ran."""
    out = {
        "id": str(j.id),
        "repoId": str(j.repository_id),
        "branch": j.branch,
        "commit": (j.commit_sha or "")[:7],
        "status": j.status,
        "progress": j.progress,
        "queuedAt": _iso(j.queued_at),
        "startedAt": _iso(j.started_at),
        "finishedAt": _iso(j.finished_at),
        "error": j.error,
        "engines": j.engines,
        # Live-URL testing isn't built; it stays off (Rule 6, off by default).
        "liveTargetPermission": False,
        "trigger": j.trigger,
        "analysis": analysis_label(j),
    }
    if j.scan_mode and j.scan_mode.get("label"):
        out["mode"] = {k: v for k, v in j.scan_mode.items() if k != "requested"}
    stages = j.stages or {}
    if review := stages.get("review"):
        out["review"] = {k: review.get(k) for k in ("status", "message", "files", "reviewed", "findings", "skipped", "failed", "filtered", "summary", "seconds")}
    if security := stages.get("security"):
        out["security"] = {k: security.get(k) for k in ("status", "message", "files", "findings", "validated", "turns", "seconds", "localContext")}
    if rules := stages.get("rules"):
        out["rules"] = {k: rules.get(k) for k in ("status", "message", "files", "findings", "covered", "corroborated", "rules", "version")}
    if routing := stages.get("routing"):
        out["routing"] = routing  # where its model steps ran: counts and the mode, never a name
    if verifier := stages.get("verifier"):
        out["verifier"] = {k: verifier.get(k) for k in ("status", "message", "checked", "doubtful")}
    if counts is not None:
        out["counts"] = counts
    return out


SEVERITY_ORDER = ("critical", "high", "medium", "low", "info")


def engine_ran(stage: dict | None) -> bool:
    """A stage produced a result worth counting: it finished, or stopped early with findings kept."""
    return bool(stage) and stage["status"] in ("done", "partial")


ENGINE_NAMES = {"review": "Code Review", "security": "Security"}


def analysis_label(job: ScanJob) -> str | None:
    """What analysed this scan, in words, the same everywhere: "Code Review", "Security", "Code Review + Security",
    "Rules only" (no engine ran, only the deterministic rules: never called Code Review), or "Nothing analysed"."""
    stages = job.stages or {}
    ran = [ENGINE_NAMES[n] for n in ("review", "security") if engine_ran(stages.get(n))]
    if ran:
        return " + ".join(ran)
    if (stages.get("rules") or {}).get("status") == "done":
        return "Rules only"
    return "Nothing analysed" if job.status in events.FINISHED else None


def any_engine_ran(job: ScanJob) -> bool:
    """The code review or the security engine ran. The small rule pack alone never makes a scan count as analysed."""
    stages = job.stages or {}
    return engine_ran(stages.get("review")) or engine_ran(stages.get("security"))


async def severity_counts(db: AsyncSession, job_ids: list) -> dict:
    """{job_id: {critical, high, medium, low, info}} of open findings, for jobs where at least one engine
    actually ran (no zero counts for a scan nothing analysed). Both engines' findings count together."""
    if not job_ids:
        return {}
    ran = (await db.scalars(select(ScanJob).where(ScanJob.id.in_(job_ids)))).all()
    counts = {j.id: dict.fromkeys(SEVERITY_ORDER, 0) for j in ran if any_engine_ran(j)}
    rows = await db.execute(
        select(Finding.scan_job_id, Finding.severity, func.count())
        .where(Finding.scan_job_id.in_(list(counts)), Finding.status == "open")
        .group_by(Finding.scan_job_id, Finding.severity)
    )
    for job_id, severity, n in rows:
        counts[job_id][severity] = n
    return counts


# ── The user's GitHub account ────────────────────────────────


# ponytail: per-process cache; move to Redis when the API runs more than one process.
_health: dict[tuple, tuple[float, dict]] = {}
HEALTH_TTL = 60


def forget_github_status(user_id: uuid.UUID) -> None:
    """Drop this user's cached GitHub checks (their account was deleted)."""
    for key in [k for k in _health if k[0] == user_id]:
        _health.pop(key, None)


@router.get("/github/status")
async def github_status(user: User = Depends(current_user)) -> dict:
    """Does GitHub still accept the saved token? One cheap call (GET /user), remembered for a minute per user and token, so
    Settings never says Connected for a token GitHub rejects. `state`: connected | reconnect | not_connected | unknown."""
    token = token_of(user)
    if not token:
        return {"state": "not_connected", "login": None, "checkedAt": None}
    key = (user.id, hashlib.sha256(token.encode()).hexdigest())  # a new token (reconnect) is a new entry
    if (hit := _health.get(key)) and hit[0] > time.monotonic():
        return hit[1]
    try:
        await github.get("/user", token, user.github_login)
        out = {"state": "connected", "login": user.github_login, "checkedAt": _iso(datetime.now(UTC))}
    except github.GitHubError as e:
        state = "reconnect" if e.detail["kind"] == "github-auth" else "unknown"  # rate limit or network: say so, don't guess
        out = {"state": state, "login": user.github_login, "checkedAt": _iso(datetime.now(UTC)), "message": e.detail["message"]}
    _health[key] = (time.monotonic() + HEALTH_TTL, out)
    return out


@router.get("/github/repos")
async def my_github_repos(user: User = Depends(current_user)) -> list[dict]:
    token = token_of(user)
    if not token:
        raise HTTPException(409, "Connect GitHub to list your repositories.")
    items = await github.get(
        "/user/repos", token, user.github_login,
        params={"per_page": 100, "sort": "pushed", "affiliation": "owner,collaborator,organization_member"},
        pages=10,
    )
    return [
        {
            "owner": r["owner"]["login"],
            "name": r["name"],
            "fullName": r["full_name"],
            "description": r.get("description") or "",
            "language": r.get("language") or "Other",
            "isPrivate": r["private"],
            "updatedAt": r.get("pushed_at") or r["updated_at"],
            "defaultBranch": r["default_branch"],
            "branches": [r["default_branch"]],  # the full list loads per repo, on demand
            "stars": r["stargazers_count"],
        }
        for r in items
    ]


@router.get("/github/repos/{owner}/{name}/branches")
async def branches(owner: str, name: str, user: User = Depends(current_user)) -> list[str]:
    _check_repo_name(owner, name)
    items = await github.get(f"/repos/{owner}/{name}/branches", token_of(user), user.github_login, params={"per_page": 100}, pages=3)
    return [b["name"] for b in items]


# ── Paste Any Repo ───────────────────────────────────────────


class PreviewIn(Strict):
    url: str = Field(max_length=500)


@router.post("/repos/preview", dependencies=[Depends(same_origin)])
async def preview(body: PreviewIn, user: User = Depends(current_user)) -> dict:
    try:
        owner, name = github.parse_repo_url(body.url)
    except ValueError as e:
        raise HTTPException(422, str(e)) from None
    return await github.repo_preview(owner, name, token_of(user))


# ── Repositories in the workspace ────────────────────────────


Mode = Literal["cloud", "hybrid", "local"]


class AddIn(Strict):
    owner: str = Field(max_length=39)
    name: str = Field(max_length=100)
    branch: str = Field(max_length=200)
    source: Literal["own", "pasted"]
    engines: list[Literal["review", "security"]] = Field(min_length=1)
    mode: Mode | None = None  # required for a private repository: there is no silent default
    cloudFallback: bool = False  # Hybrid only
    consent: bool = False  # "I own this code or have permission to scan it": required


SECURITY_NOTE = "The security engine needs a model endpoint that takes large requests and uses many tokens per scan; free tiers often run out."


def security_engine_allowed(user: User) -> bool:
    """On a public server the security engine is for the accounts listed in SECURITY_ENGINE_ALLOWED_EMAILS and admins only:
    it spends the most and runs model-driven tools in a sandbox. On a developer's machine anyone signed in may run it."""
    if not settings.security_engine_enabled:
        return False
    if not settings.production:
        return True
    return is_admin(user) or (bool(user.email) and user.email.lower() in settings.security_engine_users)


def allowed_engines(engines: list[str], user: User) -> list[str]:
    """The engines a new scan may run: Security only while SECURITY_ENGINE_ENABLED is on, and only for an account allowed to
    run it. Every path that queues a scan goes through here (and the pipeline checks again for a scan queued before the
    switch was turned off)."""
    kept = [e for e in ("review", "security") if e in engines and (e != "security" or security_engine_allowed(user))]
    if not kept:
        raise HTTPException(409, "The security engine is turned off on this server. Choose Code Review.")
    return kept


async def check_scan_caps(db: AsyncSession, user: User) -> None:
    """How many scans one account may start, and how many the server takes at once."""
    day_ago = datetime.now(UTC) - timedelta(days=1)
    today = await db.scalar(select(func.count()).select_from(ScanJob).where(ScanJob.user_id == user.id, ScanJob.queued_at > day_ago)) or 0
    if today >= settings.scans_per_user_per_day:
        raise HTTPException(429, f"You've started {settings.scans_per_user_per_day} scans in the last 24 hours, the most this server allows. Try again later.", headers={"Retry-After": "3600"})
    mine = await db.scalar(select(func.count()).select_from(ScanJob).where(ScanJob.user_id == user.id, ScanJob.status.not_in(events.FINISHED))) or 0
    if mine >= settings.scans_concurrent_per_user:
        raise HTTPException(429, "You already have a scan queued or running. Wait for it to finish, or cancel it.", headers={"Retry-After": "60"})
    everyone = await db.scalar(select(func.count()).select_from(ScanJob).where(ScanJob.status.not_in(events.FINISHED))) or 0
    if everyone >= settings.scans_global_queue:
        raise HTTPException(503, "This server is busy with other scans. Try again in a few minutes.", headers={"Retry-After": "300"})


@router.get("/scan-options")
async def scan_options(fresh: bool = False, user: User = Depends(current_user)) -> dict:
    """What the add and re-scan dialogs may offer: Code Review only, and Code Review + Security unless it is turned off; and
    which privacy modes can work here: the local model's state and context tier, and is any cloud provider configured. No provider
    is ever named."""
    chain = providers.chain()
    local = await asyncio.to_thread(local_model.status, fresh)
    connected = local["state"] == "connected"
    serves = local_serves_security(chain)
    return {
        "securityEngine": security_engine_allowed(user),
        "securityNote": SECURITY_NOTE,
        "modes": {
            "cloud": any(not p.local for p in chain.providers),
            "local": connected,
            "localConfigured": local["state"] != "not_configured",
            "localState": local["state"],
            "localTier": local["contextTier"],
            "localSecurity": connected and serves and local["contextTier"] == "large",
            "localSecurityNote": local_model.TOO_SMALL if connected and serves and local["contextTier"] != "large" else None,
            "hybridCloudMaxTokens": providers.hybrid_cloud_cap(),
        },
        "defaultMode": default_mode(user),
    }


def local_serves_security(chain: providers.Chain) -> bool:
    return settings.security_engine_enabled and any(p.local and "security" in p.roles for p in chain.providers)


def default_mode(user: User) -> Mode:
    from app import settings_registry

    mode = settings_registry.value(user, "privacy.defaultMode")
    return mode if mode in providers.MODES else "cloud"


def set_mode(repo: Repository, mode: str | None, fallback: bool | None) -> None:
    """Record the privacy mode the user chose for this repository (it is then confirmed)."""
    if mode is None:
        return
    repo.privacy_mode = mode
    repo.cloud_fallback = bool(fallback) and mode == "hybrid"
    repo.mode_confirmed = True


CONSENT_REQUIRED = "Confirm that you own this code or have permission to scan it."
MODE_REQUIRED = "Choose Cloud, Hybrid or Local for this private repository first: it decides where its code may be sent."


async def queue_scan(db: AsyncSession, repo: Repository, user: User, branch: str, engines: list[str], trigger: str = "manual", full: bool = False) -> ScanJob:
    """Create a `queued` job for the worker, unless this repository already has one waiting or running."""
    await killswitch.require_off()
    if repo.is_private and not repo.mode_confirmed:
        raise HTTPException(409, MODE_REQUIRED)
    busy = await db.scalar(
        select(ScanJob.id).where(ScanJob.repository_id == repo.id, ScanJob.status.not_in(events.FINISHED)).limit(1)
    )
    if busy:
        raise HTTPException(409, "A scan of this repository is already queued or running.")
    await check_scan_caps(db, user)
    engines = allowed_engines(engines, user)
    if "security" in engines and await asyncio.to_thread(local_model.too_small_for_security, providers.Access.of(repo)):
        raise HTTPException(409, f"{local_model.TOO_SMALL}. Choose Code Review.")
    if refused := await allowance.refuse_scan(providers.Access.of(repo), engines):
        raise HTTPException(409, f"{refused}.")
    # `full` asks for a full code review even when an incremental one would do (the scan's mode, see app.pipeline).
    job = ScanJob(repository_id=repo.id, user_id=user.id, branch=branch, status="queued", engines=list(engines), trigger=trigger, scan_mode={"requested": "full"} if full else None)
    db.add(job)
    await db.commit()
    await db.refresh(job)
    await db.refresh(repo)
    events.enqueue(job.id)
    await events.publish(user.id, {"type": "job", "job": job_out(job)})
    return job


@router.post("/repos", status_code=201, dependencies=[Depends(same_origin)])
async def add_repo(body: AddIn, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    if not body.consent:
        raise HTTPException(422, CONSENT_REQUIRED)
    _check_repo_name(body.owner, body.name)
    if not clone.BRANCH.fullmatch(body.branch):
        raise HTTPException(422, "That isn't a valid branch name.")
    token = token_of(user)
    try:
        # A pasted repository must be public, so a revoked token must not stop it being added.
        read = github.get_public if body.source == "pasted" else github.get
        meta = await read(f"/repos/{body.owner}/{body.name}", token, user.github_login)
    except github.GitHubError as e:
        if e.http_status == 404:
            raise HTTPException(404, f"GitHub has no public repository at github.com/{body.owner}/{body.name}.") from None
        raise
    if meta["size"] > clone.MAX_BYTES // 1024:
        raise HTTPException(413, f"This repository is over {clone.MAX_BYTES // 1024 // 1024} MB — too large to analyse.")
    owner, name = meta["owner"]["login"], meta["name"]
    perms = meta.get("permissions") or {}
    # "own" only when GitHub confirms write access; anything else is analysed as a pasted repo.
    source = "own" if body.source == "own" and (perms.get("push") or perms.get("admin")) else "pasted"
    if meta["private"] and source != "own":
        # Pasted repos must be public (Rule 5) and never get a token; private ones come from My Repos.
        raise HTTPException(403, "This repository is private — add it from My Repos (you need write access to it).")
    url = f"https://github.com/{owner}/{name}"
    fields = {
        "source": source,
        "owner": owner,
        "name": name,
        "default_branch": meta["default_branch"],
        "is_private": meta["private"],
        "language": meta.get("language"),
        "size_kb": meta["size"],
        "description": meta.get("description"),
        "stars": meta["stargazers_count"],
        "pushed_at": datetime.fromisoformat(meta["pushed_at"]) if meta.get("pushed_at") else None,
    }
    if meta["private"] and body.mode is None:
        raise HTTPException(422, MODE_REQUIRED)
    repo = await db.scalar(by_url(user.id, url))
    if repo:
        for k, v in {**fields, "url": url}.items():  # GitHub's own spelling of owner/name wins over what was stored
            setattr(repo, k, v)
    else:
        repo = Repository(user_id=user.id, url=url, **fields, privacy_mode=default_mode(user))
        db.add(repo)
        await db.flush()
    set_mode(repo, body.mode, body.cloudFallback)
    from app.account import record_scan_permission  # account builds on this module

    await record_scan_permission(db, request, user, f"{owner}/{name}")
    job = await queue_scan(db, repo, user, body.branch, body.engines, trigger="add")
    return {"repo": repo_out(repo, [job]), "job": job_out(job)}


class ModeIn(Strict):
    mode: Mode
    cloudFallback: bool = False


@router.put("/repos/{repo_id}/mode", dependencies=[Depends(same_origin)])
async def put_mode(repo_id: uuid.UUID, body: ModeIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The repository's privacy mode (its settings, the one-time prompt of an older private repository). Every model call
    for it after this follows the new mode, including a scan already queued."""
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    set_mode(repo, body.mode, body.cloudFallback)
    await db.commit()
    jobs = (await db.scalars(select(ScanJob).where(ScanJob.repository_id == repo.id).order_by(ScanJob.queued_at))).all()
    return repo_out(repo, list(jobs))


class ThreatModelIn(Strict):
    text: str = Field(max_length=40_000)  # the stored value is masked and capped to engine.threat_model.MAX_BYTES


@router.get("/repos/{repo_id}/threat-model")
async def get_threat_model(repo_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The repository's threat model (the Auditor reads it to scope a scan and rate severity). Plain text; empty when none."""
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    return {"text": repo.threat_model or ""}


@router.put("/repos/{repo_id}/threat-model", dependencies=[Depends(same_origin)])
async def put_threat_model(repo_id: uuid.UUID, body: ThreatModelIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Store the repository's threat model, masked and size-limited (engine.threat_model.clean). Empty text clears it."""
    from app.engine import threat_model as tm

    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    cleaned = tm.clean(body.text)
    repo.threat_model = cleaned or None
    await db.commit()
    return {"text": repo.threat_model or ""}


@router.get("/repos")
async def list_repos(user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    repos = (await db.scalars(select(Repository).where(Repository.user_id == user.id).order_by(Repository.created_at))).all()
    jobs = (await db.scalars(select(ScanJob).where(ScanJob.user_id == user.id).order_by(ScanJob.queued_at))).all()
    counts = await severity_counts(db, [j.id for j in jobs])
    return {"repos": [repo_out(r, jobs) for r in repos], "queue": [job_out(j, counts.get(j.id)) for j in jobs]}


async def _clone_root(repo_id: uuid.UUID, user: User, db: AsyncSession) -> Path:
    repo = await db.scalar(select(Repository).where(Repository.id == repo_id, Repository.user_id == user.id))
    if not repo:
        raise HTTPException(404, "Repository not found.")
    if not repo.clone_path or not Path(repo.clone_path).is_dir():
        if not await db.scalar(select(ScanJob.id).where(ScanJob.repository_id == repo.id).limit(1)):
            # Added but never scanned: its files were never fetched.
            raise HTTPException(409, "This repository's files aren't loaded: it hasn't been scanned here yet. Scan it to load them.")
        raise HTTPException(409, "This repository is still being cloned.")
    return Path(repo.clone_path)


@router.get("/repos/{repo_id}/tree")
async def repo_tree(repo_id: uuid.UUID, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> list[dict]:
    return await asyncio.to_thread(clone.tree, await _clone_root(repo_id, user, db))


@router.get("/repos/{repo_id}/file")
async def repo_file(repo_id: uuid.UUID, path: Annotated[str, Query(max_length=1024)], user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The file as scanned (masked), or, when the developer edited it in the source control view's working copy, their
    edited text (`edited: true`, and `scanned` holds the scanned text)."""
    from app import workingcopy

    root = await _clone_root(repo_id, user, db)
    try:
        file = await asyncio.to_thread(clone.read_file, root, path)
    except (PermissionError, ValueError):
        raise HTTPException(400, "That path isn't allowed.") from None
    except (FileNotFoundError, OSError):
        raise HTTPException(404, "File not found.") from None
    repo = await db.get(Repository, repo_id)
    edited = await workingcopy.edited_content(db, user, repo, path)
    return {**file, "content": edited, "edited": True, "scanned": file["content"]} if edited is not None else file
