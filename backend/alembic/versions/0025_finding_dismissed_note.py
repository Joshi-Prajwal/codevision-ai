"""Findings keep the developer's reason for ignoring them (dismissed_note)

Revision ID: 0025
Revises: 0024
Create Date: 2026-10-24 18:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = '0025'
down_revision: Union[str, Sequence[str], None] = '0024'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('findings', sa.Column('dismissed_note', sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column('findings', 'dismissed_note')
