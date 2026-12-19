"""Require explicit reader support for v22 automatic streak freezes."""
from alembic import op
import sqlalchemy as sa

revision = 'game_auto_freeze_events'
down_revision = 'game_reconcile_events'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('sync_devices', sa.Column('account_game_auto_freeze_events', sa.Boolean(),
                                           nullable=False, server_default=sa.false()))


def downgrade() -> None:
    # Encrypted account events cannot be inspected to rule out retained v22 actions.
    if op.get_bind().scalar(sa.text("SELECT EXISTS(SELECT 1 FROM sync_events WHERE entity_type='account_game')")):
        raise RuntimeError('Cannot remove version 22 auto-freeze reader support while account Game history exists')
    op.drop_column('sync_devices', 'account_game_auto_freeze_events')
