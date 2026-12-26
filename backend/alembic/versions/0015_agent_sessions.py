"""The chat assistant (Beta): agent_sessions, agent_messages, agent_actions and agent_plans

Revision ID: 0015
Revises: 0014
Create Date: 2026-10-07 23:20:37.552507

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '0015'
down_revision: Union[str, Sequence[str], None] = '0014'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.create_table('agent_sessions',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('user_id', sa.UUID(), nullable=False),
    sa.Column('repository_id', sa.UUID(), nullable=False),
    sa.Column('finding_id', sa.UUID(), nullable=True),
    sa.Column('mode', sa.Enum('cloud', 'hybrid', 'local', name='agent_mode', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('approval_mode', sa.Enum('manual', 'assisted', 'full', name='agent_approval_mode', native_enum=False, create_constraint=False, length=32), server_default='manual', nullable=False),
    sa.Column('token_budget', sa.Integer(), nullable=False),
    sa.Column('tokens_used', sa.Integer(), server_default='0', nullable=False),
    sa.Column('pr_cap', sa.Integer(), nullable=False),
    sa.Column('prs_opened', sa.Integer(), server_default='0', nullable=False),
    sa.Column('failures', sa.Integer(), server_default='0', nullable=False),
    sa.Column('status', sa.Enum('idle', 'running', 'waiting', 'stopped', 'closed', name='agent_status', native_enum=False, create_constraint=False, length=32), server_default='idle', nullable=False),
    sa.Column('stop_requested', sa.Boolean(), server_default='false', nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.CheckConstraint("approval_mode IN ('manual', 'assisted', 'full')", name=op.f('ck_agent_sessions_agent_approval_mode')),
    sa.CheckConstraint("mode IN ('cloud', 'hybrid', 'local')", name=op.f('ck_agent_sessions_agent_mode')),
    sa.CheckConstraint("status IN ('idle', 'running', 'waiting', 'stopped', 'closed')", name=op.f('ck_agent_sessions_agent_status')),
    sa.ForeignKeyConstraint(['finding_id'], ['findings.id'], name=op.f('fk_agent_sessions_finding_id_findings'), ondelete='SET NULL'),
    sa.ForeignKeyConstraint(['repository_id'], ['repositories.id'], name=op.f('fk_agent_sessions_repository_id_repositories'), ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_agent_sessions_user_id_users'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_agent_sessions'))
    )
    op.create_index(op.f('ix_agent_sessions_finding_id'), 'agent_sessions', ['finding_id'], unique=False)
    op.create_index(op.f('ix_agent_sessions_repository_id'), 'agent_sessions', ['repository_id'], unique=False)
    op.create_index(op.f('ix_agent_sessions_user_id'), 'agent_sessions', ['user_id'], unique=False)
    op.create_table('agent_actions',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('session_id', sa.UUID(), nullable=False),
    sa.Column('tool', sa.Text(), nullable=False),
    sa.Column('args', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
    sa.Column('status', sa.Enum('proposed', 'approved', 'auto_approved', 'rejected', 'running', 'done', 'failed', name='agent_action_status', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('approval_required', sa.Boolean(), nullable=False),
    sa.Column('approved_by', sa.UUID(), nullable=True),
    sa.Column('summary', sa.Text(), nullable=True),
    sa.Column('result', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.Column('decided_at', sa.DateTime(timezone=True), nullable=True),
    sa.Column('finished_at', sa.DateTime(timezone=True), nullable=True),
    sa.CheckConstraint("status IN ('proposed', 'approved', 'auto_approved', 'rejected', 'running', 'done', 'failed')", name=op.f('ck_agent_actions_agent_action_status')),
    sa.ForeignKeyConstraint(['approved_by'], ['users.id'], name=op.f('fk_agent_actions_approved_by_users'), ondelete='SET NULL'),
    sa.ForeignKeyConstraint(['session_id'], ['agent_sessions.id'], name=op.f('fk_agent_actions_session_id_agent_sessions'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_agent_actions'))
    )
    op.create_index(op.f('ix_agent_actions_session_id'), 'agent_actions', ['session_id'], unique=False)
    op.create_table('agent_messages',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('session_id', sa.UUID(), nullable=False),
    sa.Column('role', sa.Enum('user', 'assistant', name='agent_role', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('content', sa.Text(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.CheckConstraint("role IN ('user', 'assistant')", name=op.f('ck_agent_messages_agent_role')),
    sa.ForeignKeyConstraint(['session_id'], ['agent_sessions.id'], name=op.f('fk_agent_messages_session_id_agent_sessions'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_agent_messages'))
    )
    op.create_index(op.f('ix_agent_messages_session_id'), 'agent_messages', ['session_id'], unique=False)
    op.create_table('agent_plans',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('session_id', sa.UUID(), nullable=False),
    sa.Column('steps', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.ForeignKeyConstraint(['session_id'], ['agent_sessions.id'], name=op.f('fk_agent_plans_session_id_agent_sessions'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_agent_plans'))
    )
    op.create_index(op.f('ix_agent_plans_session_id'), 'agent_plans', ['session_id'], unique=False)


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_index(op.f('ix_agent_plans_session_id'), table_name='agent_plans')
    op.drop_table('agent_plans')
    op.drop_index(op.f('ix_agent_messages_session_id'), table_name='agent_messages')
    op.drop_table('agent_messages')
    op.drop_index(op.f('ix_agent_actions_session_id'), table_name='agent_actions')
    op.drop_table('agent_actions')
    op.drop_index(op.f('ix_agent_sessions_user_id'), table_name='agent_sessions')
    op.drop_index(op.f('ix_agent_sessions_repository_id'), table_name='agent_sessions')
    op.drop_index(op.f('ix_agent_sessions_finding_id'), table_name='agent_sessions')
    op.drop_table('agent_sessions')
