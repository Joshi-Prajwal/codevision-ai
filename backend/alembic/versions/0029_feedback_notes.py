"""The admin panel: feedback_notes, an admin's internal notes on a report and the replies emailed to its sender. Downgrade
drops the table and every note in it.

Revision ID: 0029
Revises: 0028
Create Date: 2026-10-29 10:38:55.156960

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '0029'
down_revision: Union[str, Sequence[str], None] = '0028'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table('feedback_notes',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('feedback_id', sa.UUID(), nullable=False),
    sa.Column('author_id', sa.UUID(), nullable=True),
    sa.Column('kind', sa.Enum('note', 'reply', name='feedback_note_kind', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('text', sa.Text(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.CheckConstraint("kind IN ('note', 'reply')", name=op.f('ck_feedback_notes_feedback_note_kind')),
    sa.ForeignKeyConstraint(['author_id'], ['users.id'], name=op.f('fk_feedback_notes_author_id_users'), ondelete='SET NULL'),
    sa.ForeignKeyConstraint(['feedback_id'], ['feedback.id'], name=op.f('fk_feedback_notes_feedback_id_feedback'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_feedback_notes'))
    )
    op.create_index(op.f('ix_feedback_notes_feedback_id'), 'feedback_notes', ['feedback_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_feedback_notes_feedback_id'), table_name='feedback_notes')
    op.drop_table('feedback_notes')
