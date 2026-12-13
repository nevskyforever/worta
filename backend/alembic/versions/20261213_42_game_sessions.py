"""Require explicit support for writing session events on every registered reader."""
from alembic import op
import sqlalchemy as sa

revision = 'game_sessions'
down_revision = 'game_weekly'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('sync_devices', sa.Column('account_game_sessions_events', sa.Boolean(),
                                           nullable=False, server_default=sa.false()))


def downgrade() -> None:
    # The server cannot distinguish writing session events inside opaque game history.
    if op.get_bind().scalar(sa.text("SELECT EXISTS(SELECT 1 FROM sync_events WHERE entity_type='account_game')")):
        raise RuntimeError('Cannot remove writing session reader support while account Game history exists')
    op.drop_column('sync_devices', 'account_game_sessions_events')
