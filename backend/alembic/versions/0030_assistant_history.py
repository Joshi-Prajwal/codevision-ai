"""Assistant history: agent_sessions.title (the developer's name for a conversation) and agent_sessions.effort (Fast /
Balanced / Thorough, default Balanced). Downgrade drops both columns; conversations stay, with their first message as title.

Revision ID: 0030
Revises: 0029
Create Date: 2026-10-29 16:18:11.977602

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '0030'
down_revision: Union[str, Sequence[str], None] = '0029'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('agent_sessions', sa.Column('effort', sa.Enum('fast', 'balanced', 'thorough', name='agent_effort', native_enum=False, create_constraint=True, length=32), server_default='balanced', nullable=False))
    op.add_column('agent_sessions', sa.Column('title', sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column('agent_sessions', 'title')
    op.drop_column('agent_sessions', 'effort')
