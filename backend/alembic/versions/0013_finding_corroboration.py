"""Rules that corroborate an engine's finding (findings.corroboration)

Revision ID: 0013
Revises: 0012
Create Date: 2026-10-03 12:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = '0013'
down_revision: Union[str, Sequence[str], None] = '0012'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # [{"ruleId", "title", "message", "cwe"}]: deterministic rules that matched the same finding. The finding keeps its tier.
    op.add_column('findings', sa.Column('corroboration', postgresql.JSONB(astext_type=sa.Text()), nullable=True))


def downgrade() -> None:
    op.drop_column('findings', 'corroboration')
