"""Require explicit reader support for v23 streak and completion rewards."""
from alembic import op
import sqlalchemy as sa

revision = 'game_streak_reward_events'
down_revision = 'document_delta'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('sync_devices', sa.Column('account_game_streak_reward_events', sa.Boolean(),
                                           nullable=False, server_default=sa.false()))


def downgrade() -> None:
    # Opaque account events cannot be inspected to rule out retained v23 credits.
    op.execute('LOCK TABLE sync_devices, sync_events IN ACCESS EXCLUSIVE MODE NOWAIT')
    if op.get_bind().scalar(sa.text("SELECT EXISTS(SELECT 1 FROM sync_events WHERE entity_type='account_game')")):
        raise RuntimeError('Cannot remove version 23 streak reward reader support while account Game history exists')
    op.drop_column('sync_devices', 'account_game_streak_reward_events')
