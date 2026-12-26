"""What is kept, and for how long: python -m app.retention (daily, from cron or a systemd timer).

Removes a repository's clones when nothing has scanned it for RETENTION_CLONE_DAYS (they come back with the next scan), scan logs
older than RETENTION_LOG_DAYS, audit rows older than RETENTION_AUDIT_DAYS, and expired sessions. Findings, reports and the
repositories themselves stay until the account owner removes them. docs/security/data-inventory.md lists everything."""

import asyncio
import logging
from datetime import UTC, datetime, timedelta
from pathlib import Path

from sqlalchemy import delete, func, or_, select, update

from app import audit, redact, repos
from app.config import settings
from app.db import SessionLocal
from app.models import AuditLog, Repository, ScanJob, ScanLog, Session

log = logging.getLogger("codevision.retention")


async def run(now: datetime | None = None) -> dict:
    now = now or datetime.now(UTC)
    out = {"clones": 0, "logs": 0, "audit": 0, "sessions": 0}
    async with SessionLocal() as db:
        last = select(ScanJob.repository_id, func.max(ScanJob.queued_at).label("at")).group_by(ScanJob.repository_id).subquery()
        cutoff = now - timedelta(days=settings.retention_clone_days)
        stale = (
            await db.scalars(
                select(Repository).outerjoin(last, last.c.repository_id == Repository.id)
                .where(Repository.clone_path.is_not(None), or_(last.c.at < cutoff, last.c.at.is_(None)))
            )
        ).all()
        busy = set(await db.scalars(select(ScanJob.repository_id).where(ScanJob.finished_at.is_(None))))
        for repo in stale:
            if repo.id in busy or not Path(repo.clone_path).exists():
                continue
            await asyncio.to_thread(repos.remove_clones, repo.id)
            await db.execute(update(Repository).where(Repository.id == repo.id).values(clone_path=None))
            out["clones"] += 1
        out["logs"] = (await db.execute(delete(ScanLog).where(ScanLog.ts < now - timedelta(days=settings.retention_log_days)))).rowcount
        await audit.allow_maintenance(db)
        out["audit"] = (await db.execute(delete(AuditLog).where(AuditLog.ts < now - timedelta(days=settings.retention_audit_days)))).rowcount
        out["sessions"] = (await db.execute(delete(Session).where(Session.expires_at < now))).rowcount
        await db.commit()
    await audit.record(None, None, "retention.run", None, **out)
    return out


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    redact.install()
    print(asyncio.run(run()))  # counts only
