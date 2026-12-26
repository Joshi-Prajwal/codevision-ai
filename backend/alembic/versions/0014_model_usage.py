"""Model tokens per account, day and kind of endpoint (model_usage), for the Usage page

Revision ID: 0014
Revises: 0013
Create Date: 2026-10-07 12:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = '0014'
down_revision: Union[str, Sequence[str], None] = '0013'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'model_usage',
        sa.Column('user_id', sa.UUID(), nullable=False),
        sa.Column('day', sa.Date(), nullable=False),
        sa.Column('kind', sa.Enum('cloud', 'local', name='model_kind', native_enum=False, create_constraint=False, length=32), nullable=False),
        sa.Column('tokens', sa.BigInteger(), nullable=False),
        sa.CheckConstraint("kind IN ('cloud', 'local')", name=op.f('ck_model_usage_model_kind')),
        sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_model_usage_user_id_users'), ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('user_id', 'day', 'kind', name=op.f('pk_model_usage')),
    )


def downgrade() -> None:
    op.drop_table('model_usage')
