"""Every pull request needs the developer's approval: pr_approvals

Revision ID: 0019
Revises: 0018
Create Date: 2026-10-23 12:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = '0019'
down_revision: Union[str, Sequence[str], None] = '0018'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.create_table('pr_approvals',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('user_id', sa.UUID(), nullable=False),
    sa.Column('kind', sa.Enum('fix', 'change_set', 'working_copy', name='pr_approval_kind', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('target_id', sa.UUID(), nullable=False),
    sa.Column('digest', sa.Text(), nullable=False),
    sa.Column('via', sa.Text(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
    sa.Column('used_at', sa.DateTime(timezone=True), nullable=True),
    sa.CheckConstraint("kind IN ('fix', 'change_set', 'working_copy')", name=op.f('ck_pr_approvals_pr_approval_kind')),
    sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_pr_approvals_user_id_users'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_pr_approvals'))
    )
    op.create_index(op.f('ix_pr_approvals_user_id'), 'pr_approvals', ['user_id'], unique=False)


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_index(op.f('ix_pr_approvals_user_id'), table_name='pr_approvals')
    op.drop_table('pr_approvals')
