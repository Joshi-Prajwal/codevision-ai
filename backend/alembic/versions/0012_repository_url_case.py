"""One repository row per user whatever the spelling of its GitHub name (unique on lower(url))

Revision ID: 0012
Revises: 0011
Create Date: 2026-10-03 10:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = '0012'
down_revision: Union[str, Sequence[str], None] = '0011'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # Two rows that differ only in case are the same GitHub repository. Their scans can't be merged automatically, so the
    # migration stops and names them: remove one copy in the app (Remove repository), then run it again.
    dupes = op.get_bind().execute(sa.text(
        "select user_id, lower(url) as url, count(*) from repositories group by user_id, lower(url) having count(*) > 1"
    )).all()
    if dupes:
        listed = ", ".join(f"{u} {url} ({n} rows)" for u, url, n in dupes)
        raise RuntimeError(f"Repositories stored twice under different capitals; remove one copy of each first: {listed}")
    op.create_index('uq_repositories_user_id_lower_url', 'repositories', ['user_id', sa.text('lower(url)')], unique=True)


def downgrade() -> None:
    op.drop_index('uq_repositories_user_id_lower_url', table_name='repositories')
