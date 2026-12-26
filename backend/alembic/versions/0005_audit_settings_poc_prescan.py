"""audit log, per-user settings, finding proof of concept, pre-scanned snapshots

Revision ID: 0005
Revises: 0004
Create Date: 2026-10-01 11:30:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = '0005'
down_revision: Union[str, Sequence[str], None] = '0004'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('users', sa.Column('settings', postgresql.JSONB(astext_type=sa.Text()), nullable=True))
    op.add_column('findings', sa.Column('poc', postgresql.JSONB(astext_type=sa.Text()), nullable=True))
    op.create_table(
        'audit_log',
        sa.Column('id', sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column('ts', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('user_id', postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column('action', sa.Text(), nullable=False),
        sa.Column('target_id', sa.Text(), nullable=True),
        sa.Column('request_id', sa.Text(), nullable=True),
        sa.Column('origin', sa.Text(), nullable=True),
        sa.Column('detail', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_audit_log')),
    )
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
        sa.PrimaryKeyConstraint('id', name=op.f('pk_prescan_snapshots')),
        sa.UniqueConstraint('repo_full_name', 'branch', name=op.f('uq_prescan_snapshots_repo_full_name_branch')),
    )
    op.create_index(op.f('ix_prescan_snapshots_repo_full_name'), 'prescan_snapshots', ['repo_full_name'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_prescan_snapshots_repo_full_name'), table_name='prescan_snapshots')
    op.drop_table('prescan_snapshots')
    op.drop_table('audit_log')
    op.drop_column('findings', 'poc')
    op.drop_column('users', 'settings')
