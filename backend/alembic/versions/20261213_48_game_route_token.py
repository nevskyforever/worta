"""Require explicit support for daily route token events on every registered reader."""
from alembic import op
import sqlalchemy as sa

revision = 'game_route_token'
down_revision = 'game_item_effect'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('sync_devices', sa.Column('account_game_route_token_events', sa.Boolean(),
                                           nullable=False, server_default=sa.false()))


def downgrade() -> None:
    # The server cannot distinguish daily route token events inside opaque game history.
    if op.get_bind().scalar(sa.text("SELECT EXISTS(SELECT 1 FROM sync_events WHERE entity_type='account_game')")):
        raise RuntimeError('Cannot remove daily route token reader support while account Game history exists')
    op.drop_column('sync_devices', 'account_game_route_token_events')
