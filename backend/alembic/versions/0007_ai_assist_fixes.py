"""AI explanations and fix suggestions: cache keys, validation results, and the branch / pull request they led to

Revision ID: 0007
Revises: 0006
Create Date: 2026-10-02 09:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = '0007'
down_revision: Union[str, Sequence[str], None] = '0006'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

OLD = "status IN ('proposed', 'approved', 'rejected', 'superseded')"
NEW = "status IN ('suggested', 'approved', 'pr_opened', 'rejected', 'failed', 'superseded', 'no_fix')"
JSONB = postgresql.JSONB(astext_type=sa.Text())


def upgrade() -> None:
    # Explanations: who wrote it (the scan's engine, or the assistant on request) and what it was written for.
    op.add_column('ai_explanations', sa.Column('source', sa.Text(), server_default='engine', nullable=False))
    op.add_column('ai_explanations', sa.Column('attacker_view', sa.Text(), nullable=True))
    op.add_column('ai_explanations', sa.Column('fingerprint', sa.Text(), nullable=True))
    op.add_column('ai_explanations', sa.Column('content_hash', sa.Text(), nullable=True))
    op.add_column('ai_explanations', sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False))
    op.create_index(op.f('ix_ai_explanations_fingerprint'), 'ai_explanations', ['fingerprint'], unique=False)

    op.add_column('fix_suggestions', sa.Column('summary', sa.Text(), server_default='', nullable=False))
    op.add_column('fix_suggestions', sa.Column('confidence', sa.Text(), nullable=True))
    op.add_column('fix_suggestions', sa.Column('validation', JSONB, nullable=True))
    op.add_column('fix_suggestions', sa.Column('base_commit', sa.Text(), nullable=True))
    op.add_column('fix_suggestions', sa.Column('content_hash', sa.Text(), nullable=True))
    op.add_column('fix_suggestions', sa.Column('branch', sa.Text(), nullable=True))
    op.add_column('fix_suggestions', sa.Column('pr_url', sa.Text(), nullable=True))
    op.add_column('fix_suggestions', sa.Column('pr_number', sa.Integer(), nullable=True))
    op.add_column('fix_suggestions', sa.Column('error', sa.Text(), nullable=True))
    op.add_column('fix_suggestions', sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False))
    op.drop_constraint(op.f('ck_fix_suggestions_fix_status'), 'fix_suggestions', type_='check')
    op.execute("update fix_suggestions set status = 'suggested' where status = 'proposed'")
    op.create_check_constraint(op.f('ck_fix_suggestions_fix_status'), 'fix_suggestions', NEW)


def downgrade() -> None:
    op.drop_constraint(op.f('ck_fix_suggestions_fix_status'), 'fix_suggestions', type_='check')
    op.execute("update fix_suggestions set status = 'proposed' where status = 'suggested'")
    op.execute("update fix_suggestions set status = 'approved' where status = 'pr_opened'")
    op.execute("update fix_suggestions set status = 'superseded' where status in ('failed', 'no_fix')")
    op.create_check_constraint(op.f('ck_fix_suggestions_fix_status'), 'fix_suggestions', OLD)
    for column in ('updated_at', 'error', 'pr_number', 'pr_url', 'branch', 'content_hash', 'base_commit', 'validation', 'confidence', 'summary'):
        op.drop_column('fix_suggestions', column)
    op.drop_index(op.f('ix_ai_explanations_fingerprint'), table_name='ai_explanations')
    for column in ('updated_at', 'content_hash', 'fingerprint', 'attacker_view', 'source'):
        op.drop_column('ai_explanations', column)
