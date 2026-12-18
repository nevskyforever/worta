"""Require explicit support before publishing cross-device game merges."""
from alembic import op
import sqlalchemy as sa

revision = 'game_merge_events'
down_revision = 'merge_sync_game'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('sync_devices', sa.Column('account_game_merge_events', sa.Boolean(),
                                           nullable=False, server_default=sa.false()))


def downgrade() -> None:
    # Account actions are encrypted. The server cannot tell which are merges.
    if op.get_bind().scalar(sa.text("SELECT EXISTS(SELECT 1 FROM sync_events WHERE entity_type='account_game')")):
        raise RuntimeError('Cannot remove merge reader support while account Game history exists')
    op.drop_column('sync_devices', 'account_game_merge_events')
