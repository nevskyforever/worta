"""Require explicit reader support before publishing v21 Game reconciliation."""
from alembic import op
import sqlalchemy as sa

revision = 'game_reconcile_events'
down_revision = 'game_merge_events'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('sync_devices', sa.Column('account_game_reconcile_events', sa.Boolean(),
                                           nullable=False, server_default=sa.false()))


def downgrade() -> None:
    # Account actions are encrypted. The server cannot distinguish v21 from earlier history.
    if op.get_bind().scalar(sa.text("SELECT EXISTS(SELECT 1 FROM sync_events WHERE entity_type='account_game')")):
        raise RuntimeError('Cannot remove version 21 merge reader support while account Game history exists')
    op.drop_column('sync_devices', 'account_game_reconcile_events')
