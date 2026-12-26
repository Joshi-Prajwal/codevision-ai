"""Scans that wait for the local model: the scan status waiting_local, scan_jobs.cloud_override_at (the developer told this one Hybrid
scan to run in Cloud), and the token ledger's local lane. Downgrade cancels the scans still waiting and drops the ledger's local
rows, because the older lists have no word for them, and drops the column; model_usage keeps the local tokens per day.

Revision ID: 0031
Revises: 0030
Create Date: 2026-11-04 11:12:41.310522

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '0031'
down_revision: Union[str, Sequence[str], None] = '0030'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

BEFORE = "status IN ('queued', 'cloning', 'reviewing', 'security', 'validating', 'done', 'failed', 'cancelled')"
AFTER = "status IN ('queued', 'waiting_local', 'cloning', 'reviewing', 'security', 'validating', 'done', 'failed', 'cancelled')"


def upgrade() -> None:
    op.drop_constraint(op.f('ck_scan_jobs_scan_status'), 'scan_jobs', type_='check')
    op.create_check_constraint(op.f('ck_scan_jobs_scan_status'), 'scan_jobs', AFTER)
    op.add_column('scan_jobs', sa.Column('cloud_override_at', sa.DateTime(timezone=True), nullable=True))
    op.drop_constraint(op.f('ck_token_ledger_ledger_lane'), 'token_ledger', type_='check')
    op.create_check_constraint(op.f('ck_token_ledger_ledger_lane'), 'token_ledger', "lane IN ('scan', 'assistant', 'local')")


def downgrade() -> None:
    op.execute("delete from token_ledger where lane = 'local'")
    op.drop_constraint(op.f('ck_token_ledger_ledger_lane'), 'token_ledger', type_='check')
    op.create_check_constraint(op.f('ck_token_ledger_ledger_lane'), 'token_ledger', "lane IN ('scan', 'assistant')")
    op.drop_column('scan_jobs', 'cloud_override_at')
    op.execute("update scan_jobs set status = 'cancelled', finished_at = now() where status = 'waiting_local'")
    op.drop_constraint(op.f('ck_scan_jobs_scan_status'), 'scan_jobs', type_='check')
    op.create_check_constraint(op.f('ck_scan_jobs_scan_status'), 'scan_jobs', BEFORE)
