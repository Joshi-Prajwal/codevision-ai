"""Sessions record when they were last used (the idle limit), and the audit log only ever grows.

The trigger refuses UPDATE and DELETE on audit_log. Three maintenance jobs may change it, and each says so inside its own
transaction by setting `codevision.audit_maintenance` locally: deleting an account (its rows go, one minimal row is written),
the retention job, and the account merge (rows move to the kept account). No HTTP route writes anything but a new row.
The downgrade drops the trigger, its function and the column.

Revision ID: 0035
Revises: 0034
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0035"
down_revision: Union[str, Sequence[str], None] = "0034"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("sessions", sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=True))
    op.execute(
        """
        create function audit_log_append_only() returns trigger language plpgsql as $$
        begin
            if current_setting('codevision.audit_maintenance', true) = 'on' then
                return case when tg_op = 'DELETE' then old else new end;
            end if;
            raise exception 'audit_log is append-only';
        end $$
        """
    )
    op.execute(
        "create trigger audit_log_append_only before update or delete on audit_log "
        "for each row execute function audit_log_append_only()"
    )


def downgrade() -> None:
    op.execute("drop trigger audit_log_append_only on audit_log")
    op.execute("drop function audit_log_append_only()")
    op.drop_column("sessions", "last_seen_at")
