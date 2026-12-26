"""engine_runs.scan_job_id: the unique index the model declares, instead of a unique constraint

Migration 0016 made scan_job_id unique with a constraint (uq_engine_runs_scan_job_id) and no index, while the model declares
it like every other foreign key: an index named ix_<table>_<column>, here unique (one engine run per scan). Same rule, so the
data is untouched; this only makes the database what the model says, so `alembic check` reports no drift.

Revision ID: 0018
Revises: 0017
Create Date: 2026-10-23 10:00:00

"""
from typing import Sequence, Union

from alembic import op

# revision identifiers, used by Alembic.
revision: str = '0018'
down_revision: Union[str, Sequence[str], None] = '0017'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.drop_constraint(op.f('uq_engine_runs_scan_job_id'), 'engine_runs', type_='unique')
    op.create_index(op.f('ix_engine_runs_scan_job_id'), 'engine_runs', ['scan_job_id'], unique=True)


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_index(op.f('ix_engine_runs_scan_job_id'), table_name='engine_runs')
    op.create_unique_constraint(op.f('uq_engine_runs_scan_job_id'), 'engine_runs', ['scan_job_id'])
