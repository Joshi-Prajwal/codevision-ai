"""The engine run record per scan (engine_runs) and a per-repository threat model

Revision ID: 0016
Revises: 0015
Create Date: 2026-10-22 19:30:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = '0016'
down_revision: Union[str, Sequence[str], None] = '0015'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # The threat model the Auditor reads to scope a scan and rate severity (plain text, masked, size-limited). Null = none.
    op.add_column('repositories', sa.Column('threat_model', sa.Text(), nullable=True))
    # One row per scan that ran the engine: each Worker's state, the coverage map and timings. Counters only, no names.
    op.create_table(
        'engine_runs',
        sa.Column('id', sa.UUID(), nullable=False),
        sa.Column('scan_job_id', sa.UUID(), nullable=False),
        sa.Column('workers', postgresql.JSONB(), nullable=True),   # {kind: {status, message, findings, seconds, ...}}
        sa.Column('coverage', postgresql.JSONB(), nullable=True),  # merged coverage summary (counts, not line lists)
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.ForeignKeyConstraint(['scan_job_id'], ['scan_jobs.id'], name=op.f('fk_engine_runs_scan_job_id_scan_jobs'), ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_engine_runs')),
        sa.UniqueConstraint('scan_job_id', name=op.f('uq_engine_runs_scan_job_id')),
    )


def downgrade() -> None:
    op.drop_table('engine_runs')
    op.drop_column('repositories', 'threat_model')
