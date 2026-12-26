"""Which provider's allowance a token_ledger row drew on (internal, never in an answer), and rows that outlive their account: a
call on no account's behalf has none, and deleting an account must not hand back tokens already spent. Downgrade removes the
rows that have no account and puts the old column back.

Revision ID: 0033
Revises: 0032

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '0033'
down_revision: Union[str, Sequence[str], None] = '0032'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('token_ledger', sa.Column('provider', sa.Text(), nullable=True))
    op.create_index('ix_token_ledger_provider_lane', 'token_ledger', ['provider', 'lane'])
    op.alter_column('token_ledger', 'user_id', nullable=True)
    op.drop_constraint('fk_token_ledger_user_id_users', 'token_ledger', type_='foreignkey')
    op.create_foreign_key('fk_token_ledger_user_id_users', 'token_ledger', 'users', ['user_id'], ['id'], ondelete='SET NULL')


def downgrade() -> None:
    op.execute('delete from token_ledger where user_id is null')
    op.drop_constraint('fk_token_ledger_user_id_users', 'token_ledger', type_='foreignkey')
    op.create_foreign_key('fk_token_ledger_user_id_users', 'token_ledger', 'users', ['user_id'], ['id'], ondelete='CASCADE')
    op.alter_column('token_ledger', 'user_id', nullable=False)
    op.drop_index('ix_token_ledger_provider_lane', table_name='token_ledger')
    op.drop_column('token_ledger', 'provider')
