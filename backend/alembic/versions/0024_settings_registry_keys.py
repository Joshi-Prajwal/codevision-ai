"""Settings use the registry's keys (editor.fontSize, analysis.severityToShow, ...) instead of flat names

Revision ID: 0024
Revises: 0023
Create Date: 2026-10-24 15:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from app.settings_registry import flatten, migrate_flat

# revision identifiers, used by Alembic.
revision: str = '0024'
down_revision: Union[str, Sequence[str], None] = '0023'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

users = sa.table('users', sa.column('id', sa.UUID()), sa.column('settings', postgresql.JSONB()))


def _rewrite(convert) -> None:
    conn = op.get_bind()
    for row in conn.execute(sa.select(users.c.id, users.c.settings).where(users.c.settings.is_not(None))).all():
        new = convert(dict(row.settings))
        if new != row.settings:
            conn.execute(users.update().where(users.c.id == row.id).values(settings=new))


def upgrade() -> None:
    _rewrite(migrate_flat)


def downgrade() -> None:
    # Settings that had no flat name (added with the registry) are dropped; every older one keeps its value.
    _rewrite(flatten)
