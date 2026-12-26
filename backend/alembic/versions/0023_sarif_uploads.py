"""SARIF uploads to GitHub code scanning: sarif_uploads

Revision ID: 0023
Revises: 0022
Create Date: 2026-10-24 12:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '0023'
down_revision: Union[str, Sequence[str], None] = '0022'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'sarif_uploads',
        sa.Column('id', sa.UUID(), nullable=False),
        sa.Column('user_id', sa.UUID(), nullable=False),
        sa.Column('repository_id', sa.UUID(), nullable=False),
        sa.Column('scan_job_id', sa.UUID(), nullable=True),
        sa.Column('github_id', sa.Text(), nullable=False),
        sa.Column('commit_sha', sa.Text(), nullable=False),
        sa.Column('ref', sa.Text(), nullable=False),
        sa.Column('results', sa.Integer(), nullable=False),
        sa.Column('status', sa.Text(), server_default='pending', nullable=False),
        sa.Column('errors', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.ForeignKeyConstraint(['repository_id'], ['repositories.id'], name=op.f('fk_sarif_uploads_repository_id_repositories'), ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['scan_job_id'], ['scan_jobs.id'], name=op.f('fk_sarif_uploads_scan_job_id_scan_jobs'), ondelete='SET NULL'),
        sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_sarif_uploads_user_id_users'), ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_sarif_uploads')),
    )
    op.create_index(op.f('ix_sarif_uploads_repository_id'), 'sarif_uploads', ['repository_id'], unique=False)
    op.create_index(op.f('ix_sarif_uploads_scan_job_id'), 'sarif_uploads', ['scan_job_id'], unique=False)
    op.create_index(op.f('ix_sarif_uploads_user_id'), 'sarif_uploads', ['user_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_sarif_uploads_user_id'), table_name='sarif_uploads')
    op.drop_index(op.f('ix_sarif_uploads_scan_job_id'), table_name='sarif_uploads')
    op.drop_index(op.f('ix_sarif_uploads_repository_id'), table_name='sarif_uploads')
    op.drop_table('sarif_uploads')
