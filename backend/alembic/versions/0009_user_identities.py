"""Sign-in methods linked to one account (user_identities)

Revision ID: 0009
Revises: 0008
Create Date: 2026-10-02 20:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = '0009'
down_revision: Union[str, Sequence[str], None] = '0008'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'user_identities',
        sa.Column('id', postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column('user_id', postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column('provider', sa.Enum('github', 'google', name='identity_provider', native_enum=False, create_constraint=False, length=32), nullable=False),
        sa.Column('provider_user_id', sa.Text(), nullable=False),
        sa.Column('email', sa.Text(), nullable=True),
        sa.Column('email_verified', sa.Boolean(), server_default='false', nullable=False),
        sa.Column('login', sa.Text(), nullable=True),
        sa.Column('linked_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.CheckConstraint("provider IN ('github', 'google')", name=op.f('ck_user_identities_identity_provider')),
        sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_user_identities_user_id_users'), ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_user_identities')),
        sa.UniqueConstraint('provider', 'provider_user_id', name=op.f('uq_user_identities_provider_provider_user_id')),
    )
    op.create_index(op.f('ix_user_identities_user_id'), 'user_identities', ['user_id'], unique=False)
    # Every existing account keeps the sign-in it was created with. Its email was stored only when verified (Google's
    # email_verified claim; GitHub's primary verified email, or the public profile email, which GitHub only offers from verified ones).
    op.execute(
        """
        insert into user_identities (id, user_id, provider, provider_user_id, email, email_verified, login, linked_at)
        select gen_random_uuid(), id, provider, provider_user_id, email, email is not null,
               case when provider = 'github' then github_login end, created_at
        from users
        """
    )


def downgrade() -> None:
    op.drop_index(op.f('ix_user_identities_user_id'), table_name='user_identities')
    op.drop_table('user_identities')
