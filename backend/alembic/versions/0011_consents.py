"""Consents: Terms acceptance with its version, and permission to scan each repository added

Revision ID: 0011
Revises: 0010
Create Date: 2026-10-02 22:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = '0011'
down_revision: Union[str, Sequence[str], None] = '0010'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'consents',
        sa.Column('id', postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column('user_id', postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column('kind', sa.Enum('terms', 'scan_permission', name='consent_kind', native_enum=False, create_constraint=False, length=32), nullable=False),
        sa.Column('subject', sa.Text(), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.CheckConstraint("kind IN ('terms', 'scan_permission')", name=op.f('ck_consents_consent_kind')),
        sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_consents_user_id_users'), ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_consents')),
    )
    op.create_index(op.f('ix_consents_user_id'), 'consents', ['user_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_consents_user_id'), table_name='consents')
    op.drop_table('consents')
