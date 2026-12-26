"""pre-scanned snapshots record which engines produced them

Revision ID: 0006
Revises: 0005
Create Date: 2026-10-01 18:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = '0006'
down_revision: Union[str, Sequence[str], None] = '0005'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('prescan_snapshots', sa.Column('engines', postgresql.JSONB(astext_type=sa.Text()), nullable=False, server_default='[]'))
    # Snapshots stored before this column: the engines that ran are the stages that finished.
    op.execute(
        """
        update prescan_snapshots set engines = coalesce((
            select jsonb_agg(name order by name)
            from jsonb_each(stages) as s(name, stage)
            where name in ('review', 'security') and stage->>'status' in ('done', 'partial')
        ), '[]'::jsonb)
        """
    )
    op.alter_column('prescan_snapshots', 'engines', server_default=None)


def downgrade() -> None:
    op.drop_column('prescan_snapshots', 'engines')
