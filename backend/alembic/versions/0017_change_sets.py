"""The assistant's one-shot fix: change_sets

Revision ID: 0017
Revises: 0016
Create Date: 2026-10-22 18:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '0017'
down_revision: Union[str, Sequence[str], None] = '0016'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

STATUSES = ('building', 'ready', 'empty', 'stopped', 'failed', 'pr_opened', 'patch', 'undone')


def upgrade() -> None:
    """Upgrade schema."""
    op.create_table('change_sets',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('session_id', sa.UUID(), nullable=False),
    sa.Column('repository_id', sa.UUID(), nullable=False),
    sa.Column('user_id', sa.UUID(), nullable=False),
    sa.Column('status', sa.Enum(*STATUSES, name='change_set_status', native_enum=False, create_constraint=False, length=32), server_default='building', nullable=False),
    sa.Column('scope', sa.Text(), nullable=False),
    sa.Column('plan', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
    sa.Column('items', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
    sa.Column('dropped', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
    sa.Column('note', sa.Text(), nullable=True),
    sa.Column('branch', sa.Text(), nullable=True),
    sa.Column('pr_url', sa.Text(), nullable=True),
    sa.Column('pr_number', sa.Integer(), nullable=True),
    sa.Column('base_sha', sa.Text(), nullable=True),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.CheckConstraint("status IN ('building', 'ready', 'empty', 'stopped', 'failed', 'pr_opened', 'patch', 'undone')", name=op.f('ck_change_sets_change_set_status')),
    sa.ForeignKeyConstraint(['repository_id'], ['repositories.id'], name=op.f('fk_change_sets_repository_id_repositories'), ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['session_id'], ['agent_sessions.id'], name=op.f('fk_change_sets_session_id_agent_sessions'), ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_change_sets_user_id_users'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_change_sets'))
    )
    op.create_index(op.f('ix_change_sets_repository_id'), 'change_sets', ['repository_id'], unique=False)
    op.create_index(op.f('ix_change_sets_session_id'), 'change_sets', ['session_id'], unique=False)
    op.create_index(op.f('ix_change_sets_user_id'), 'change_sets', ['user_id'], unique=False)


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_index(op.f('ix_change_sets_user_id'), table_name='change_sets')
    op.drop_index(op.f('ix_change_sets_session_id'), table_name='change_sets')
    op.drop_index(op.f('ix_change_sets_repository_id'), table_name='change_sets')
    op.drop_table('change_sets')
