"""Merge two CodeVision accounts of the same person into one (admin command, run on the server).

    python -m app.merge_accounts <keep-user-id> <merge-user-id>                    dry run: prints the plan, changes nothing
    python -m app.merge_accounts <keep-user-id> <merge-user-id> --apply --confirm  does it, in one transaction

Everything the merged account owns moves to the kept one: repositories (with their scans, findings, fixes, reports and
logs, which hang off them), sign-in methods, consents, settings the kept account has not set, and its audit rows. The merged
account and its sessions are then deleted. Refused when both accounts have the same repository (decide which to remove
first). A GitHub token moves only when the kept account has none; nothing here ever prints a token. The merge itself is
written to the audit log."""

import argparse
import asyncio
import uuid
from dataclasses import dataclass, field

from sqlalchemy import delete, func, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app import audit, settings_registry
from app.config import settings
from app.models import AgentAction, AuditLog, Base, Finding, FixSuggestion, Report, Repository, ScanJob, ScanLog, Session, User, UserIdentity


class Refused(Exception):
    """Why the merge can't run."""


# Tables whose rows belong to a user through a `user_id` column that points at users (found from the schema, so a new
# per-user table is moved too). Sessions are not moved: the merged account is signed out everywhere.
def _owned_tables():
    # model_usage is keyed by account, day and kind: its counts are added together (apply), not moved. An admin's limit override
    # is keyed by account: the kept account keeps its own, and the merged one's goes with it.
    return [t for t in Base.metadata.sorted_tables if "user_id" in t.c and t.name not in ("sessions", "model_usage", "usage_limit_overrides") and any(fk.column.table.name == "users" for fk in t.c.user_id.foreign_keys)]


@dataclass
class Plan:
    keep: User
    merge: User
    moves: dict[str, int] = field(default_factory=dict)  # table -> rows that change owner
    contained: dict[str, int] = field(default_factory=dict)  # rows that move with their repository / scan
    settings_keys: list[str] = field(default_factory=list)
    github: str = ""
    sessions: int = 0
    conflicts: list[str] = field(default_factory=list)


def _describe(u: User) -> str:
    how = {"github": "GitHub", "google": "Google"}.get(u.provider, u.provider)
    login = f", GitHub @{u.github_login}" if u.github_login else ""
    return f"{u.id} (created with {how} on {u.created_at:%Y-%m-%d}{login})"


async def plan(db: AsyncSession, keep_id: uuid.UUID, merge_id: uuid.UUID) -> Plan:
    if keep_id == merge_id:
        raise Refused("The two accounts are the same.")
    keep, merge = await db.get(User, keep_id), await db.get(User, merge_id)
    if keep is None or merge is None:
        raise Refused(f"No account with id {keep_id if keep is None else merge_id}.")
    p = Plan(keep, merge)
    for table in _owned_tables():
        p.moves[table.name] = await db.scalar(select(func.count()).select_from(table).where(table.c.user_id == merge.id)) or 0
    jobs = select(ScanJob.id).where(ScanJob.user_id == merge.id)
    findings = select(Finding.id).where(Finding.scan_job_id.in_(jobs))
    p.contained = {
        "findings": await db.scalar(select(func.count()).select_from(Finding).where(Finding.scan_job_id.in_(jobs))) or 0,
        "fixes": await db.scalar(select(func.count()).select_from(FixSuggestion).where(FixSuggestion.finding_id.in_(findings))) or 0,
        "reports": await db.scalar(select(func.count()).select_from(Report).where(Report.scan_job_id.in_(jobs))) or 0,
        "scan log lines": await db.scalar(select(func.count()).select_from(ScanLog).where(ScanLog.scan_job_id.in_(jobs))) or 0,
    }
    p.moves["fix decisions"] = await db.scalar(select(func.count()).select_from(FixSuggestion).where(FixSuggestion.decided_by == merge.id)) or 0
    p.moves["audit rows"] = await db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.user_id == merge.id)) or 0
    p.settings_keys = sorted(set(settings_registry.migrate_flat(merge.settings or {})) - set(settings_registry.migrate_flat(keep.settings or {})))
    if merge.github_token_encrypted is None:
        p.github = "the merged account has no GitHub connection"
    elif keep.github_token_encrypted is None:
        p.github = f"the merged account's GitHub connection (@{merge.github_login}) moves to the kept account"
    else:
        p.github = "the kept account keeps its own GitHub connection; the merged account's stored token is deleted"
    p.sessions = await db.scalar(select(func.count()).select_from(Session).where(Session.user_id == merge.id)) or 0
    shared = await db.scalars(  # GitHub names are case-insensitive: Octo/Tiny and octo/tiny are the same repository
        select(Repository.url).where(Repository.user_id == merge.id, func.lower(Repository.url).in_(select(func.lower(Repository.url)).where(Repository.user_id == keep.id)))
    )
    p.conflicts = sorted(shared.all())
    return p


def report(p: Plan, applied: bool) -> str:
    out = [
        "Account merge " + ("(applied)" if applied else "(dry run: nothing was changed)"),
        f"  keep : {_describe(p.keep)}",
        f"  merge: {_describe(p.merge)}",
        "Moves to the kept account:" if applied else "Would move to the kept account:",
    ]
    names = {"repositories": "repositories", "scan_jobs": "scans", "user_identities": "sign-in methods", "consents": "consents and terms acceptances"}
    for table, n in p.moves.items():
        out.append(f"  {names.get(table, table):<32}{n}")
    for what, n in p.contained.items():
        out.append(f"  {what:<32}{n}  (with their scans)")
    out.append(f"  {'settings':<32}{len(p.settings_keys)} the kept account has not set" + (f": {', '.join(p.settings_keys)}" if p.settings_keys else ""))
    out.append(f"  GitHub: {p.github}")
    out.append(f"{'Deleted' if applied else 'Would delete'}: the merged account and its {p.sessions} session{'s' * (p.sessions != 1)} (signed out)")
    if p.conflicts:
        out.append("Refused: both accounts have these repositories. Remove one copy first:")
        out += [f"  {url}" for url in p.conflicts]
    elif not applied:
        out.append("No conflicts. Run again with --apply --confirm to merge.")
    return "\n".join(out)


async def apply(db: AsyncSession, keep_id: uuid.UUID, merge_id: uuid.UUID) -> Plan:
    """Do it in one transaction (the caller's session is committed here, or nothing is)."""
    p = await plan(db, keep_id, merge_id)
    if p.conflicts:
        raise Refused("Both accounts have the same repositories: " + ", ".join(p.conflicts))
    keep, merge = p.keep, p.merge
    for table in _owned_tables():
        await db.execute(update(table).where(table.c.user_id == merge.id).values(user_id=keep.id))
    await db.execute(update(FixSuggestion).where(FixSuggestion.decided_by == merge.id).values(decided_by=keep.id))
    await audit.allow_maintenance(db)
    await db.execute(update(AuditLog).where(AuditLog.user_id == merge.id).values(user_id=keep.id))
    await db.execute(update(AgentAction).where(AgentAction.approved_by == merge.id).values(approved_by=keep.id))
    await db.execute(
        text("insert into model_usage (user_id, day, kind, tokens) select :k, day, kind, tokens from model_usage where user_id = :m "
             "on conflict (user_id, day, kind) do update set tokens = model_usage.tokens + excluded.tokens"),
        {"k": keep.id, "m": merge.id},
    )
    keep.settings = {**settings_registry.migrate_flat(merge.settings or {}), **settings_registry.migrate_flat(keep.settings or {})}
    if keep.github_token_encrypted is None and merge.github_token_encrypted is not None:
        keep.github_token_encrypted, keep.github_scopes, keep.github_login = merge.github_token_encrypted, merge.github_scopes, merge.github_login
    keep.onboarded = keep.onboarded or merge.onboarded
    keep.email = keep.email or merge.email
    await db.execute(delete(Session).where(Session.user_id == merge.id))
    await db.delete(merge)
    db.add(AuditLog(user_id=keep.id, action="account.merge", target_id=str(merge_id), detail={
        "merged": str(merge_id), "moved": p.moves, "withScans": p.contained, "settings": p.settings_keys, "github": p.github,
    }))
    await db.commit()
    return p


async def _main(args: argparse.Namespace) -> None:
    engine = create_async_engine(settings.database_url, poolclass=NullPool)
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    try:
        keep, merge = uuid.UUID(args.keep), uuid.UUID(args.merge)
        async with sessions() as db:
            try:
                if args.apply:
                    print(report(await apply(db, keep, merge), applied=True))
                else:
                    p = await plan(db, keep, merge)
                    print(report(p, applied=False))
                    if p.conflicts:
                        raise SystemExit(1)
            except Refused as e:
                raise SystemExit(f"Refused: {e}") from None
    finally:
        await engine.dispose()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("keep", help="id of the account to keep")
    parser.add_argument("merge", help="id of the account merged into it (deleted afterwards)")
    parser.add_argument("--dry-run", action="store_true", help="print the plan only (the default)")
    parser.add_argument("--apply", action="store_true", help="merge (needs --confirm too)")
    parser.add_argument("--confirm", action="store_true", help="confirms --apply: the merged account is deleted")
    args = parser.parse_args()
    if args.apply and (args.dry_run or not args.confirm):
        parser.error("--apply needs --confirm (and not --dry-run): the merged account is deleted after its data moves")
    try:
        asyncio.run(_main(args))
    except ValueError as e:
        raise SystemExit(f"Refused: {e}") from None


if __name__ == "__main__":
    main()
