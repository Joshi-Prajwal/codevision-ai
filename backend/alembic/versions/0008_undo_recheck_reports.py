"""Undo and revert AI fixes, re-checking findings, scan modes and summaries, repository baselines

Revision ID: 0008
Revises: 0007
Create Date: 2026-10-02 18:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = '0008'
down_revision: Union[str, Sequence[str], None] = '0007'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

JSONB = postgresql.JSONB(astext_type=sa.Text())
FIX_OLD = "status IN ('suggested', 'approved', 'pr_opened', 'rejected', 'failed', 'superseded', 'no_fix')"
FIX_NEW = "status IN ('suggested', 'approved', 'pr_opened', 'merged', 'closed', 'reverted', 'discarded', 'rejected', 'failed', 'superseded', 'no_fix')"
FINDING_OLD = "status IN ('open', 'fixed', 'dismissed')"
FINDING_NEW = "status IN ('open', 'fixed', 'dismissed', 'resolved')"


def upgrade() -> None:
    # Fixes: what GitHub says became of the pull request, and of the pull request that reverts it.
    op.add_column('fix_suggestions', sa.Column('base_sha', sa.Text(), nullable=True))  # default-branch head the fix branch was cut from
    op.add_column('fix_suggestions', sa.Column('merged', sa.Boolean(), server_default='false', nullable=False))
    op.add_column('fix_suggestions', sa.Column('merge_sha', sa.Text(), nullable=True))
    op.add_column('fix_suggestions', sa.Column('closed_at', sa.DateTime(timezone=True), nullable=True))  # closed, or discarded
    op.add_column('fix_suggestions', sa.Column('reverted_at', sa.DateTime(timezone=True), nullable=True))  # when GitHub merged the revert
    op.add_column('fix_suggestions', sa.Column('revert_pr_url', sa.Text(), nullable=True))
    op.add_column('fix_suggestions', sa.Column('revert_pr_number', sa.Integer(), nullable=True))
    op.add_column('fix_suggestions', sa.Column('revert_state', sa.Text(), nullable=True))  # open | merged | closed (as GitHub last said)
    op.add_column('fix_suggestions', sa.Column('branch_exists', sa.Boolean(), nullable=True))  # null: not looked at yet
    op.add_column('fix_suggestions', sa.Column('synced_at', sa.DateTime(timezone=True), nullable=True))  # last read from GitHub
    op.drop_constraint(op.f('ck_fix_suggestions_fix_status'), 'fix_suggestions', type_='check')
    op.create_check_constraint(op.f('ck_fix_suggestions_fix_status'), 'fix_suggestions', FIX_NEW)
    # Pull requests opened before pr_number was kept everywhere: take the number from the address.
    op.execute(
        r"""
        update fix_suggestions set pr_number = substring(pr_url from '/pull/([0-9]+)')::int
        where pr_url is not null and pr_number is null and pr_url ~ '/pull/[0-9]+'
        """
    )

    # Findings: Resolved (confirmed by a re-check), when it was re-checked, and when it came back.
    op.add_column('findings', sa.Column('resolved_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('findings', sa.Column('reopened_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('findings', sa.Column('recheck', JSONB, nullable=True))
    op.drop_constraint(op.f('ck_findings_finding_status'), 'findings', type_='check')
    op.create_check_constraint(op.f('ck_findings_finding_status'), 'findings', FINDING_NEW)

    # Scans: why it ran, how it ran (full or incremental), and its final numbers.
    op.add_column('scan_jobs', sa.Column('trigger', sa.Text(), server_default='manual', nullable=False))
    op.add_column('scan_jobs', sa.Column('scan_mode', JSONB, nullable=True))
    op.add_column('scan_jobs', sa.Column('summary', JSONB, nullable=True))
    op.create_index(op.f('ix_scan_jobs_repository_id_finished_at'), 'scan_jobs', ['repository_id', 'finished_at'], unique=False)

    op.add_column('repositories', sa.Column('baseline', JSONB, nullable=True))


def downgrade() -> None:
    op.drop_column('repositories', 'baseline')
    op.drop_index(op.f('ix_scan_jobs_repository_id_finished_at'), table_name='scan_jobs')
    for column in ('summary', 'scan_mode', 'trigger'):
        op.drop_column('scan_jobs', column)
    op.drop_constraint(op.f('ck_findings_finding_status'), 'findings', type_='check')
    op.execute("update findings set status = 'fixed' where status = 'resolved'")
    op.create_check_constraint(op.f('ck_findings_finding_status'), 'findings', FINDING_OLD)
    for column in ('recheck', 'reopened_at', 'resolved_at'):
        op.drop_column('findings', column)
    op.drop_constraint(op.f('ck_fix_suggestions_fix_status'), 'fix_suggestions', type_='check')
    op.execute("update fix_suggestions set status = 'pr_opened' where status in ('merged', 'closed', 'reverted')")
    op.execute("update fix_suggestions set status = 'rejected' where status = 'discarded'")
    op.create_check_constraint(op.f('ck_fix_suggestions_fix_status'), 'fix_suggestions', FIX_OLD)
    for column in ('synced_at', 'branch_exists', 'revert_state', 'revert_pr_number', 'revert_pr_url', 'reverted_at', 'closed_at', 'merge_sha', 'merged', 'base_sha'):
        op.drop_column('fix_suggestions', column)
