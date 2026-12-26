"""Feedback and bug reports: feedback (masked text, masked diagnostics, status, email state) and its screenshots
(feedback_attachments, re-encoded by the server). Downgrade drops both tables and every report in them.

Revision ID: 0028
Revises: 0027
Create Date: 2026-10-29 10:24:29.517736

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '0028'
down_revision: Union[str, Sequence[str], None] = '0027'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table('feedback',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('user_id', sa.UUID(), nullable=False),
    sa.Column('type', sa.Enum('bug', 'feature', 'account', 'general', name='feedback_type', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('status', sa.Enum('new', 'in_review', 'planned', 'done', 'closed', name='feedback_status', native_enum=False, create_constraint=False, length=32), server_default='new', nullable=False),
    sa.Column('description', sa.Text(), nullable=False),
    sa.Column('steps', sa.Text(), nullable=True),
    sa.Column('diagnostics', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
    sa.Column('email', sa.Text(), nullable=True),
    sa.Column('email_status', sa.Enum('not_configured', 'queued', 'sent', 'failed', name='feedback_email', native_enum=False, create_constraint=False, length=32), server_default='not_configured', nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.CheckConstraint("email_status IN ('not_configured', 'queued', 'sent', 'failed')", name=op.f('ck_feedback_feedback_email')),
    sa.CheckConstraint("status IN ('new', 'in_review', 'planned', 'done', 'closed')", name=op.f('ck_feedback_feedback_status')),
    sa.CheckConstraint("type IN ('bug', 'feature', 'account', 'general')", name=op.f('ck_feedback_feedback_type')),
    sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_feedback_user_id_users'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_feedback'))
    )
    op.create_index('ix_feedback_status_created_at', 'feedback', ['status', 'created_at'], unique=False)
    op.create_index(op.f('ix_feedback_user_id'), 'feedback', ['user_id'], unique=False)
    op.create_table('feedback_attachments',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('feedback_id', sa.UUID(), nullable=False),
    sa.Column('content_type', sa.Enum('image/png', 'image/jpeg', 'image/webp', name='attachment_type', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('data', sa.LargeBinary(), nullable=False),
    sa.Column('size', sa.Integer(), nullable=False),
    sa.Column('width', sa.Integer(), nullable=False),
    sa.Column('height', sa.Integer(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.CheckConstraint("content_type IN ('image/png', 'image/jpeg', 'image/webp')", name=op.f('ck_feedback_attachments_attachment_type')),
    sa.ForeignKeyConstraint(['feedback_id'], ['feedback.id'], name=op.f('fk_feedback_attachments_feedback_id_feedback'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_feedback_attachments'))
    )
    op.create_index(op.f('ix_feedback_attachments_feedback_id'), 'feedback_attachments', ['feedback_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_feedback_attachments_feedback_id'), table_name='feedback_attachments')
    op.drop_table('feedback_attachments')
    op.drop_index(op.f('ix_feedback_user_id'), table_name='feedback')
    op.drop_index('ix_feedback_status_created_at', table_name='feedback')
    op.drop_table('feedback')
