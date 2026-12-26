"""The rolling summary of a long assistant conversation (agent_sessions.summary, and the newest message it covers). Downgrade
drops both: the sliding window alone carries the conversation again, as before.

Revision ID: 0034
Revises: 0033

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '0034'
down_revision: Union[str, Sequence[str], None] = '0033'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('agent_sessions', sa.Column('summary', sa.Text(), nullable=True))
    op.add_column('agent_sessions', sa.Column('summary_upto', sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    op.drop_column('agent_sessions', 'summary_upto')
    op.drop_column('agent_sessions', 'summary')
