"""Drop the pre-scanned snapshots (prescan_snapshots): the sample results they held are gone with the demo features.
No user data lives there: repositories, scans and findings are in their own tables and are untouched.

Revision ID: 0026
Revises: 0025
Create Date: 2026-10-29 12:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '0026'
down_revision: Union[str, Sequence[str], None] = '0025'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.drop_index(op.f('ix_prescan_snapshots_repo_full_name'), table_name='prescan_snapshots')
    op.drop_table('prescan_snapshots')


def downgrade() -> None:
    # The table as 0005 and 0006 left it (empty: the snapshots themselves are not restored).
    op.create_table(
        'prescan_snapshots',
        sa.Column('id', postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column('repo_full_name', sa.Text(), nullable=False),
        sa.Column('branch', sa.Text(), nullable=False),
        sa.Column('commit_sha', sa.Text(), nullable=False),
        sa.Column('label', sa.Text(), nullable=False),
        sa.Column('scanned_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('stages', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column('findings', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('engines', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_prescan_snapshots')),
        sa.UniqueConstraint('repo_full_name', 'branch', name=op.f('uq_prescan_snapshots_repo_full_name_branch')),
    )
    op.create_index(op.f('ix_prescan_snapshots_repo_full_name'), 'prescan_snapshots', ['repo_full_name'], unique=False)
