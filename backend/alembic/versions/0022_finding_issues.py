"""Issues from findings: finding_issues

Revision ID: 0022
Revises: 0021
Create Date: 2026-10-24 09:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = '0022'
down_revision: Union[str, Sequence[str], None] = '0021'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'finding_issues',
        sa.Column('id', sa.UUID(), nullable=False),
        sa.Column('user_id', sa.UUID(), nullable=False),
        sa.Column('repository_id', sa.UUID(), nullable=False),
        sa.Column('fingerprint', sa.Text(), nullable=False),
        sa.Column('number', sa.Integer(), nullable=False),
        sa.Column('url', sa.Text(), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.ForeignKeyConstraint(['repository_id'], ['repositories.id'], name=op.f('fk_finding_issues_repository_id_repositories'), ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_finding_issues_user_id_users'), ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_finding_issues')),
        sa.UniqueConstraint('repository_id', 'fingerprint', name=op.f('uq_finding_issues_repository_id_fingerprint')),
    )
    op.create_index(op.f('ix_finding_issues_repository_id'), 'finding_issues', ['repository_id'], unique=False)
    op.create_index(op.f('ix_finding_issues_user_id'), 'finding_issues', ['user_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_finding_issues_user_id'), table_name='finding_issues')
    op.drop_index(op.f('ix_finding_issues_repository_id'), table_name='finding_issues')
    op.drop_table('finding_issues')
