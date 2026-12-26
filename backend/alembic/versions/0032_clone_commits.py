"""The commit each of a repository's clones is at, per branch (repositories.clone_commits). A scan sets it, and so does a sync that moves
the files to the branch head without a scan; the workbench shows that commit. Downgrade drops the column: the commit shown is then the
latest scan's again, as before.

Revision ID: 0032
Revises: 0031
Create Date: 2026-11-05 10:20:41.118204

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


# revision identifiers, used by Alembic.
revision: str = '0032'
down_revision: Union[str, Sequence[str], None] = '0031'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('repositories', sa.Column('clone_commits', postgresql.JSONB(astext_type=sa.Text()), nullable=True))


def downgrade() -> None:
    op.drop_column('repositories', 'clone_commits')
