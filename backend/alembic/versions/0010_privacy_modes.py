"""Privacy modes per repository (Cloud, Hybrid, Local)

Revision ID: 0010
Revises: 0009
Create Date: 2026-10-02 21:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = '0010'
down_revision: Union[str, Sequence[str], None] = '0009'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('repositories', sa.Column('privacy_mode', sa.Enum('cloud', 'hybrid', 'local', name='privacy_mode', native_enum=False, create_constraint=False, length=32), server_default='cloud', nullable=False))
    op.create_check_constraint(op.f('ck_repositories_privacy_mode'), 'repositories', "privacy_mode IN ('cloud', 'hybrid', 'local')")
    op.add_column('repositories', sa.Column('cloud_fallback', sa.Boolean(), server_default='false', nullable=False))
    op.add_column('repositories', sa.Column('mode_confirmed', sa.Boolean(), server_default='true', nullable=False))
    # Existing repositories get the user's default mode (Cloud unless the user saved another one); a private one is asked once.
    op.execute(
        """
        update repositories r set privacy_mode = u.settings->>'privacyMode'
        from users u where u.id = r.user_id and u.settings->>'privacyMode' in ('cloud', 'hybrid', 'local')
        """
    )
    op.execute("update repositories set mode_confirmed = false where is_private")


def downgrade() -> None:
    op.drop_column('repositories', 'mode_confirmed')
    op.drop_column('repositories', 'cloud_fallback')
    op.drop_constraint(op.f('ck_repositories_privacy_mode'), 'repositories', type_='check')
    op.drop_column('repositories', 'privacy_mode')
