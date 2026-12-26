"""Which GitHub permission (OAuth scope) each feature needs, and why, in plain words. The single source the UI reads before
it sends anyone to GitHub to grant more ("Reconnect GitHub" says the reason first), and docs/03-TECHNICAL.md lists.

Sign-in asks only for BASE: who you are, which is all that scanning a public repository needs. Everything else is asked for the
first time it is used, through `/auth/github/connect?feature=<id>`, which requests BASE plus that feature's scopes (GitHub
replaces a token's scopes with what the newest authorization asked for, so the request always carries everything already
needed). Writing to a public repository asks for `public_repo`; only reaching a private one asks for `repo`, which covers every
repository the person can reach. The token stays Fernet-encrypted; only the granted scope list is stored beside it."""

from fastapi import APIRouter, Depends

from app.auth import GITHUB_SCOPES, current_user
from app.models import Repository, User
from app.repos import token_of

router = APIRouter()

BASE = GITHUB_SCOPES.split()

# id -> (scopes the feature needs; plain-words reason; asked at sign-in?)
FEATURES: dict[str, tuple[list[str], str, bool]] = {
    "sign_in": (["read:user"], "Your GitHub name and avatar, so you can sign in with GitHub.", True),
    "email": (["user:email"], "Your verified email address, so your account can be found and recovered.", True),
    "public_write": (
        ["public_repo"],
        "Only after you approve each one, create codevision/fix-* branches, pull requests, issues and pull request review comments on "
        "public repositories. CodeVision never pushes to a default branch, merges, approves or closes anyone's pull request. "
        "Asked the first time you open one.",
        False,
    ),
    "repositories": (
        ["repo"],
        "Reach your private repositories: list and clone them to scan, show their pull requests, branches, blame and line history, and, "
        "only after you approve each one, create codevision/fix-* branches, pull requests, issues and pull request review comments. "
        "GitHub has no narrower permission for this: it covers every repository you can reach. CodeVision never pushes to a default "
        "branch, merges, approves or closes anyone's pull request. Asked the first time you add a private repository.",
        False,
    ),
    "code_scanning": (
        ["security_events"],
        "Upload CodeVision's findings to your repository's code scanning alerts (the Security tab on GitHub), and read back whether "
        "GitHub processed them. Asked only the first time you upload.",
        False,
    ),
}


COVERED_BY = {"public_write": {"repo"}}  # `repo` includes what `public_repo` allows


def has(user: User, feature: str) -> bool:
    granted = {s for s in (user.github_scopes or "").replace(" ", "").split(",") if s}
    return bool((set(FEATURES[feature][0]) | COVERED_BY.get(feature, set())) & granted)


def write_feature(repo: Repository) -> str:
    """The permission a write to this repository needs: the narrow one unless the repository is private."""
    return "repositories" if repo.is_private else "public_write"


def can_write(user: User, repo: Repository) -> bool:
    """GitHub is connected, with a permission that allows writing to this repository."""
    return token_of(user) is not None and has(user, write_feature(repo))


def request_for(feature: str | None, user: User) -> str:
    """The scope list to ask GitHub for: the sign-in scopes, the extra ones this user already granted (so a reconnect never
    takes a permission away), and the feature's own."""
    granted = {s for s in (user.github_scopes or "").replace(" ", "").split(",") if s}
    kept = [sc for _, (scs, _, at_sign_in) in FEATURES.items() if not at_sign_in for sc in scs if sc in granted]
    new = FEATURES[feature][0] if feature and not has(user, feature) else []  # (`repo` already covers `public_repo`)
    return " ".join(dict.fromkeys([*BASE, *kept, *new]))


@router.get("/github/permissions")
async def permissions(user: User = Depends(current_user)) -> dict:
    """What the GitHub connection allows, feature by feature, with the reason each permission is asked for."""
    connected = token_of(user) is not None
    return {
        "connected": connected,
        "login": user.github_login,
        "granted": sorted({s for s in (user.github_scopes or "").replace(" ", "").split(",") if s}) if connected else [],
        "features": [
            {"id": fid, "scopes": scopes, "why": why, "atSignIn": at_sign_in, "granted": connected and has(user, fid)}
            for fid, (scopes, why, at_sign_in) in FEATURES.items()
        ],
    }
