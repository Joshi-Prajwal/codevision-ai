"""GitHub + Google OAuth sign-in (Rule 1) and server-side sessions (docs/03-TECHNICAL.md §7).

OAuth `state` and the PKCE verifier live in a short-lived signed cookie (Starlette
SessionMiddleware, managed by Authlib). The login session is a random token in an
httpOnly cookie; only its SHA-256 is stored in `sessions`, so logout revokes it."""

import hashlib
import hmac
import logging
import re
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import Literal
from urllib.parse import urlencode

import httpx
from authlib.integrations.starlette_client import OAuth, OAuthError
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from pydantic import BaseModel
from sqlalchemy import and_, delete, func, or_, select, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.db import SessionLocal, get_db
from app import audit, providers
from app.models import Session, User, UserIdentity

log = logging.getLogger("codevision.auth")
router = APIRouter(prefix="/auth")

Provider = Literal["github", "google"]
NAMES = {"github": "GitHub", "google": "Google"}
# With https the cookies carry the __Host- prefix: browsers then refuse them unless they are Secure, host-only and on path /.
SESSION_COOKIE = "__Host-cv_session" if settings.secure_cookies else "cv_session"
OAUTH_COOKIE = "__Host-cv_oauth" if settings.secure_cookies else "cv_oauth"
SESSION_TTL = timedelta(days=30)  # the absolute limit: a session never outlives this, however active
SESSION_IDLE = timedelta(days=7)  # unused for this long, it ends
SESSION_TOUCH = timedelta(minutes=5)  # how often `last_seen_at` is written while a session is in use

oauth = OAuth()
# Profile and verified email, nothing else: that is enough to sign in and to scan public repositories. Writing to a public
# repository and reaching private ones are asked for when they are first needed (app.scopes), through Connect GitHub.
GITHUB_SCOPES = "read:user user:email"
oauth.register(
    "github",
    client_id=settings.github_client_id,
    client_secret=settings.github_client_secret,
    authorize_url="https://github.com/login/oauth/authorize",
    access_token_url="https://github.com/login/oauth/access_token",
    api_base_url="https://api.github.com/",
    client_kwargs={"scope": GITHUB_SCOPES, "code_challenge_method": "S256"},
)


def has_private_access(user: User) -> bool:
    """Tokens granted before the `repo` scope was requested can't see private repos: reconnect."""
    return user.github_token_encrypted is not None and "repo" in (user.github_scopes or "").replace(" ", "").split(",")
oauth.register(
    "google",
    client_id=settings.google_client_id,
    client_secret=settings.google_client_secret,
    server_metadata_url="https://accounts.google.com/.well-known/openid-configuration",
    client_kwargs={"scope": "openid email profile", "code_challenge_method": "S256"},
)


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _login_failed(provider: str) -> RedirectResponse:
    """One answer for every failure, whatever the reason: it says nothing about accounts."""
    return RedirectResponse(f"{settings.frontend_url}/login?error={provider}", status_code=302)


async def _github_profile(client, token: dict) -> dict:
    gh = (await client.get("user", token=token)).raise_for_status().json()
    try:  # needs user:email; GitHub says which addresses are verified
        emails = (await client.get("user/emails", token=token)).raise_for_status().json()
    except httpx.HTTPError:
        emails = []
    verified = {e["email"].lower() for e in emails if isinstance(e, dict) and e.get("verified") and e.get("email")}
    email = gh.get("email") or next((e["email"] for e in emails if e.get("primary") and e.get("verified")), None)
    return {
        "provider_user_id": str(gh["id"]),
        "name": gh.get("name") or gh["login"],
        "email": email,
        "email_verified": bool(email) and email.lower() in verified,
        "avatar_url": gh.get("avatar_url"),
        "github_login": gh["login"],
        "github_token_encrypted": settings.fernet.encrypt(token["access_token"].encode()),
        "github_scopes": token.get("scope") or "",  # what GitHub actually granted
    }


async def _google_profile(client, token: dict) -> dict:
    info = token.get("userinfo")  # claims from the verified ID token (signature, aud, nonce)
    if not info:
        raise OAuthError(description="Google returned no ID token")
    return {
        "provider_user_id": info["sub"],
        "name": info.get("name") or (info.get("email") if info.get("email_verified") else None) or "Google user",
        "email": info.get("email"),
        "email_verified": info.get("email_verified") is True,
        "avatar_url": info.get("picture"),
    }


GITHUB_FIELDS = ("github_login", "github_token_encrypted", "github_scopes")


async def _identity(db: AsyncSession, provider: str, provider_user_id: str) -> UserIdentity | None:
    return await db.scalar(select(UserIdentity).where(UserIdentity.provider == provider, UserIdentity.provider_user_id == provider_user_id))


async def _account_with_email(db: AsyncSession, email: str) -> User | None:
    """The oldest account that has this address as a verified email (users.email holds verified emails only)."""
    email = email.lower()
    return await db.scalar(
        select(User)
        .outerjoin(UserIdentity, UserIdentity.user_id == User.id)
        .where(or_(func.lower(User.email) == email, and_(func.lower(UserIdentity.email) == email, UserIdentity.email_verified)))
        .order_by(User.created_at)
        .limit(1)
    )


def _scope_set(scopes: str | None) -> set[str]:
    return {s for s in (scopes or "").replace(" ", ",").split(",") if s}


def _remember(identity: UserIdentity, profile: dict) -> None:
    identity.email, identity.email_verified = profile["email"], profile["email_verified"]
    identity.login = profile.get("github_login")


async def sign_in_account(db: AsyncSession, provider: str, profile: dict) -> tuple[User, str | None]:
    """The account this provider sign-in belongs to: (user, how it was linked when it was linked just now).

    1. The provider account is already a sign-in method of an account: that one.
    2. An account created with this provider before sign-in methods were linked (no identity row yet): that one.
    3. Its email is VERIFIED by the provider and an account has that verified email: the provider is linked to it.
       An unverified email never links anything.
    4. Otherwise a new account."""
    pid = profile["provider_user_id"]
    verified_email = profile["email"] if profile["email_verified"] else None
    linked = None
    identity = await _identity(db, provider, pid)
    user = await db.get(User, identity.user_id) if identity else None
    if user is None:
        user = await db.scalar(select(User).where(User.provider == provider, User.provider_user_id == pid))
        if user is None and verified_email:
            user = await _account_with_email(db, verified_email)
            linked = "verified email" if user else None
        if user is None:
            user = User(provider=provider, provider_user_id=pid, name=profile["name"], email=verified_email, avatar_url=profile["avatar_url"])
            db.add(user)
            await db.flush()
        identity = UserIdentity(user_id=user.id, provider=provider, provider_user_id=pid)
        db.add(identity)
    _remember(identity, profile)
    if provider == user.provider:  # name, picture and email follow the account's first sign-in method, so they don't flip
        user.name = profile["name"]
        user.avatar_url = profile["avatar_url"]
        user.email = verified_email or user.email
    elif verified_email and not user.email:
        user.email = verified_email
    if provider == "github":  # the token belongs to the account's GitHub link
        # A plain sign-in asks for less than Connect may have granted: it must not swap a wider token for a narrower one.
        if user.github_token_encrypted is None or not _scope_set(user.github_scopes) - _scope_set(profile["github_scopes"]):
            for k in GITHUB_FIELDS:
                setattr(user, k, profile[k])
        else:
            user.github_login = profile["github_login"]
    user.last_login_at = func.now()
    await db.flush()
    await db.refresh(user)
    return user, linked


async def _start_session(db: AsyncSession, user_id: uuid.UUID, response: Response, replaced: str | None = None) -> None:
    """A new random session. Any session the browser arrived with ends here, so a planted cookie is never what signs in."""
    token = secrets.token_urlsafe(32)
    now = datetime.now(UTC)
    await db.execute(delete(Session).where(or_(Session.expires_at < now, Session.last_seen_at < now - SESSION_IDLE)))
    if replaced:
        await db.execute(delete(Session).where(Session.id == _hash(replaced)))
    db.add(Session(id=_hash(token), user_id=user_id, expires_at=now + SESSION_TTL, last_seen_at=now))
    await db.commit()
    response.set_cookie(
        SESSION_COOKIE,
        token,
        max_age=int(SESSION_TTL.total_seconds()),
        path="/",
        httponly=True,
        samesite="lax",
        secure=settings.secure_cookies,
    )


async def _session_user(request: Request, db: AsyncSession) -> User | None:
    """The account of a live session: not past its absolute limit, and used within the idle limit."""
    token = request.cookies.get(SESSION_COOKIE)
    if not token:
        return None
    now = datetime.now(UTC)
    row = (
        await db.execute(
            select(User, Session).join(Session, Session.user_id == User.id)
            .where(Session.id == _hash(token), Session.expires_at > now, or_(Session.last_seen_at.is_(None), Session.last_seen_at > now - SESSION_IDLE))
        )
    ).first()
    if row is None:
        return None
    user, session = row
    if session.last_seen_at is None or session.last_seen_at < now - SESSION_TOUCH:
        async with SessionLocal() as own:  # its own transaction: the route's stays untouched
            await own.execute(update(Session).where(Session.id == session.id).values(last_seen_at=now))
            await own.commit()
    return user


async def current_user(request: Request, db: AsyncSession = Depends(get_db)) -> User:
    if user := await _session_user(request, db):
        providers.owner.set(user.id)  # model tokens this request spends count for this account (the Usage page)
        return user
    raise HTTPException(401, "Not signed in")


def same_origin(request: Request) -> None:
    """CSRF guard for cookie-authenticated POSTs: browsers always send Origin on them."""
    if not hmac.compare_digest(request.headers.get("origin") or "", settings.frontend_url):
        raise HTTPException(403, "Cross-origin request refused")


class Me(BaseModel):
    id: uuid.UUID
    name: str
    email: str | None
    avatar_url: str | None
    provider: Provider
    github_login: str | None
    github_connected: bool
    # False when the GitHub token predates the `repo` scope: the UI offers "Reconnect for private access".
    github_private_access: bool
    onboarded: bool
    # The Terms version in force and the one this user last accepted (None: never): the app asks when they differ.
    terms: dict | None = None
    # The account's verified email is in ADMIN_EMAILS: the UI shows the Admin link (every admin API checks again).
    admin: bool = False

    @classmethod
    def of(cls, u: User) -> "Me":
        return cls(
            id=u.id, name=u.name, email=u.email, avatar_url=u.avatar_url, provider=u.provider, github_login=u.github_login,
            github_connected=u.github_token_encrypted is not None, github_private_access=has_private_access(u), onboarded=u.onboarded,
            admin=is_admin(u),
        )


def is_admin(u: User) -> bool:
    return bool(u.email) and u.email.lower() in settings.admins


def _local_path(path: str) -> str:
    """Only same-site paths are redirect targets (no //host, no scheme)."""
    return path if re.fullmatch(r"/(?!/)[\w\-./?=&%]*", path) else "/home"


def _back(next_path: str, **params: str) -> RedirectResponse:
    """Back to a frontend page, with a short status in the query (e.g. linked=github or link_error=in_use)."""
    sep = "&" if "?" in next_path else "?"
    return RedirectResponse(settings.frontend_url + next_path + (sep + urlencode(params) if params else ""), status_code=302)


@router.get("/{provider}/connect")
async def connect(provider: Provider, request: Request, next: str = "/home", feature: str | None = None, db: AsyncSession = Depends(get_db)):
    """Add a sign-in method to the signed-in account (Connect GitHub / Connect Google in Settings), or refresh a revoked
    GitHub token. Same scopes as sign-in, plus, with `feature`, that feature's own GitHub permission (app.scopes: asked only
    when the feature is first used, after the UI has said why); returns to `next` on the frontend."""
    user = await _session_user(request, db)
    if not user:
        return RedirectResponse(f"{settings.frontend_url}/login", status_code=302)
    if not getattr(settings, f"{provider}_client_id"):
        return _back(_local_path(next), link_error="not_configured")
    request.session["link"] = {"user": str(user.id), "next": _local_path(next), "provider": provider}
    extra = {}
    if provider == "github":
        from app import scopes

        if feature and feature not in scopes.FEATURES:
            return _back(_local_path(next), link_error="unknown_feature")
        extra["scope"] = scopes.request_for(feature, user)
        if feature:
            await audit.record(request, user.id, "github.permission.requested", user.id, feature=feature, scopes=extra["scope"])
    return await oauth.create_client(provider).authorize_redirect(request, f"{settings.backend_url}/auth/{provider}/callback", **extra)


@router.get("/{provider}/login")
async def login(provider: Provider, request: Request):
    if not getattr(settings, f"{provider}_client_id"):
        log.warning("%s sign-in is not configured: set %s_CLIENT_ID/SECRET", provider, provider.upper())
        return _login_failed(provider)
    request.session.pop("link", None)  # a plain sign-in; a Connect started earlier and never finished must not take it over
    client = oauth.create_client(provider)
    return await client.authorize_redirect(request, f"{settings.backend_url}/auth/{provider}/callback")


async def _link(request: Request, db: AsyncSession, user: User, provider: str, profile: dict) -> str | None:
    """Connect: make this provider account a sign-in method of `user`. Returns why it was refused, or None.
    A provider account that already signs in to another CodeVision account is never moved (merge the accounts instead)."""
    identity = await _identity(db, provider, profile["provider_user_id"])
    if identity and identity.user_id != user.id:
        await audit.record(request, user.id, "account.link.refused", user.id, provider=provider, reason="signs in to another account")
        return "in_use"
    if identity is None:
        identity = UserIdentity(user_id=user.id, provider=provider, provider_user_id=profile["provider_user_id"])
        db.add(identity)
        await audit.record(request, user.id, "account.link", user.id, provider=provider, how="connected in Settings")
    _remember(identity, profile)
    if provider == "github":
        for k in GITHUB_FIELDS:
            setattr(user, k, profile[k])
    await db.commit()
    return None


@router.get("/{provider}/callback")
async def callback(provider: Provider, request: Request, db: AsyncSession = Depends(get_db)):
    client = oauth.create_client(provider)
    link = request.session.pop("link", None)
    if link and link.get("provider", "github") != provider:
        link = None
    try:
        token = await client.authorize_access_token(request)
        profile = await (_github_profile if provider == "github" else _google_profile)(client, token)
    except (OAuthError, httpx.HTTPError, KeyError, ValueError, AttributeError, TypeError) as e:
        log.warning("%s sign-in failed: %s", provider, type(e).__name__)
        await _note_failure(request, provider, type(e).__name__)
        return _back(link["next"], link_error="cancelled") if link else _login_failed(provider)
    try:
        return await _finish(request, db, provider, profile, link)
    except (SQLAlchemyError, OSError) as e:
        # The database is down (Docker stopped, say): the login page's error instead of a raw 500. The code was used up,
        # so signing in again once it is back starts a fresh flow.
        log.warning("%s sign-in failed: the database is unavailable (%s)", provider, type(e).__name__)
        return _back(link["next"], link_error="cancelled") if link else _login_failed(provider)


async def _note_failure(request: Request, provider: str, reason: str) -> None:
    """A failed sign-in goes to the audit log (a burst of them is what an alert watches). Never stops the answer."""
    try:
        await audit.record(request, None, "auth.login.failed", None, provider=provider, reason=reason)
    except (SQLAlchemyError, OSError):
        log.warning("a failed sign-in could not be audited")


async def _finish(request: Request, db: AsyncSession, provider: str, profile: dict, link: dict | None) -> RedirectResponse:
    if link:
        user = await _session_user(request, db)
        if not user or str(user.id) != link["user"]:
            return _back(link["next"], link_error="signed_out")
        refused = await _link(request, db, user, provider, profile)
        return _back(link["next"], link_error=refused) if refused else _back(link["next"], linked=provider)
    user, linked = await sign_in_account(db, provider, profile)
    if linked:
        await audit.record(request, user.id, "account.link", user.id, provider=provider, how=linked)
    # The frontend's callback screen reads /auth/me and routes to /onboarding or /home.
    response = RedirectResponse(f"{settings.frontend_url}/auth/callback?provider={provider}", status_code=302)
    await _start_session(db, user.id, response, request.cookies.get(SESSION_COOKIE))
    await audit.record(request, user.id, "auth.login", user.id, provider=provider)
    return response


async def _methods(db: AsyncSession, user: User) -> list[UserIdentity]:
    return list((await db.scalars(select(UserIdentity).where(UserIdentity.user_id == user.id).order_by(UserIdentity.linked_at))).all())


@router.get("/identities")
async def identities(user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """The account's sign-in methods (Settings → Connections). Never a token."""
    rows = await _methods(db, user)
    return {
        "methods": [
            {"provider": i.provider, "email": i.email, "emailVerified": i.email_verified, "login": i.login, "linkedAt": i.linked_at.isoformat()}
            for i in rows
        ],
        # A GitHub connection used for repositories (its token) can exist without GitHub being a sign-in method.
        "githubToken": user.github_token_encrypted is not None,
    }


@router.delete("/identities/{provider}", dependencies=[Depends(same_origin)])
async def disconnect(provider: Provider, request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> dict:
    """Remove a sign-in method. Refused when it is the last one: an account always keeps a way to sign in. Disconnecting
    GitHub also deletes the stored GitHub token (it belongs to the GitHub link). Audited."""
    rows = await _methods(db, user)
    mine = [i for i in rows if i.provider == provider]
    if mine and len(rows) == len(mine):
        await audit.record(request, user.id, "account.unlink.refused", user.id, provider=provider, reason="last sign-in method")
        raise HTTPException(409, f"{NAMES[provider]} is your only way to sign in. Connect another sign-in method first.")
    for i in mine:
        await db.delete(i)
    if provider == "github":
        user.github_token_encrypted = None
        user.github_scopes = None
        user.github_login = None
    if mine or provider == "github":
        await audit.record(request, user.id, "account.unlink", user.id, provider=provider, signInMethod=bool(mine))
        await _end_other_sessions(db, request, user)  # what the removed method signed in, anywhere else, ends with it
    await db.commit()
    return await identities(user, db)


async def _end_other_sessions(db: AsyncSession, request: Request, user: User) -> None:
    keep = _hash(request.cookies.get(SESSION_COOKIE) or "")
    await db.execute(delete(Session).where(Session.user_id == user.id, Session.id != keep))


@router.post("/logout-everywhere", status_code=204, dependencies=[Depends(same_origin)])
async def logout_everywhere(request: Request, response: Response, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> None:
    """Ends every session of this account, this one included (a lost device, a token that may have leaked)."""
    await db.execute(delete(Session).where(Session.user_id == user.id))
    await db.commit()
    await audit.record(request, user.id, "auth.logout.everywhere", user.id)
    response.delete_cookie(SESSION_COOKIE, path="/", httponly=True, samesite="lax", secure=settings.secure_cookies)


@router.get("/me")
async def me(user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> Me:
    from app.account import TERMS_VERSION, accepted_terms  # account builds on this module

    return Me.of(user).model_copy(update={"terms": {"current": TERMS_VERSION, "accepted": await accepted_terms(db, user)}})


@router.post("/me/onboarded", dependencies=[Depends(same_origin)])
async def complete_onboarding(user: User = Depends(current_user), db: AsyncSession = Depends(get_db)) -> Me:
    user.onboarded = True
    await db.commit()
    return Me.of(user)


@router.post("/logout", status_code=204, dependencies=[Depends(same_origin)])
async def logout(request: Request, response: Response, db: AsyncSession = Depends(get_db)) -> None:
    if token := request.cookies.get(SESSION_COOKIE):
        user_id = await db.scalar(select(Session.user_id).where(Session.id == _hash(token)))
        await db.execute(delete(Session).where(Session.id == _hash(token)))
        await db.commit()
        if user_id:
            await audit.record(request, user_id, "auth.logout", user_id)
    response.delete_cookie(SESSION_COOKIE, path="/", httponly=True, samesite="lax", secure=settings.secure_cookies)
