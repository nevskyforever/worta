"""Require explicit support for equipment events on every registered reader."""
from alembic import op
import sqlalchemy as sa

revision = 'game_equipment'
down_revision = 'game_creative'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('sync_devices', sa.Column('account_game_equipment_events', sa.Boolean(),
                                           nullable=False, server_default=sa.false()))


def downgrade() -> None:
    # The server cannot distinguish equipment events inside opaque game history.
    if op.get_bind().scalar(sa.text("SELECT EXISTS(SELECT 1 FROM sync_events WHERE entity_type='account_game')")):
        raise RuntimeError('Cannot remove equipment reader support while account Game history exists')
    op.drop_column('sync_devices', 'account_game_equipment_events')
