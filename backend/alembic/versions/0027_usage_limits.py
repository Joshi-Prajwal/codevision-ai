"""Usage limits: a token ledger per account and lane with the time each count was made (the rolling 5-hour and 7-day
windows), and an admin's per-account overrides. Downgrade drops both tables; the counts per day stay in model_usage.

Revision ID: 0027
Revises: 0026
Create Date: 2026-10-29 10:01:31.446833

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '0027'
down_revision: Union[str, Sequence[str], None] = '0026'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table('token_ledger',
    sa.Column('id', sa.BigInteger(), autoincrement=True, nullable=False),
    sa.Column('user_id', sa.UUID(), nullable=False),
    sa.Column('lane', sa.Enum('scan', 'assistant', name='ledger_lane', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('tokens', sa.BigInteger(), nullable=False),
    sa.Column('settled', sa.Boolean(), server_default='true', nullable=False),
    sa.Column('at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.CheckConstraint("lane IN ('scan', 'assistant')", name=op.f('ck_token_ledger_ledger_lane')),
    sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_token_ledger_user_id_users'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_token_ledger'))
    )
    op.create_index('ix_token_ledger_user_lane_at', 'token_ledger', ['user_id', 'lane', 'at'], unique=False)
    op.create_table('usage_limit_overrides',
    sa.Column('user_id', sa.UUID(), nullable=False),
    sa.Column('scan_5h', sa.BigInteger(), nullable=True),
    sa.Column('scan_7d', sa.BigInteger(), nullable=True),
    sa.Column('assistant_5h', sa.BigInteger(), nullable=True),
    sa.Column('assistant_7d', sa.BigInteger(), nullable=True),
    sa.Column('reason', sa.Text(), nullable=False),
    sa.Column('set_by', sa.UUID(), nullable=True),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_usage_limit_overrides_user_id_users'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('user_id', name=op.f('pk_usage_limit_overrides'))
    )


def downgrade() -> None:
    op.drop_table('usage_limit_overrides')
    op.drop_index('ix_token_ledger_user_lane_at', table_name='token_ledger')
    op.drop_table('token_ledger')
