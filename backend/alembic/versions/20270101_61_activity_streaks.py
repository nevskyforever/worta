"""Require readers for activity evidence and independently priced daily goals."""
from alembic import op
import sqlalchemy as sa

revision = 'activity_streaks'
down_revision = 'sync_profiles'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('sync_user_state', sa.Column('activity_required', sa.Boolean(),
                                              nullable=False, server_default=sa.false()))
    op.add_column('sync_devices', sa.Column('account_game_activity_events', sa.Boolean(),
                                           nullable=False, server_default=sa.false()))


def downgrade() -> None:
    # The opaque payload cannot be inspected on downgrade. The first accepted
    # v24 write sets the requirement atomically under the same account lock.
    op.execute('LOCK TABLE sync_devices, sync_user_state IN ACCESS EXCLUSIVE MODE NOWAIT')
    if op.get_bind().scalar(sa.text('SELECT EXISTS(SELECT 1 FROM sync_user_state WHERE activity_required)')):
        raise RuntimeError('Cannot remove version 24 activity reader support while encrypted activity history exists')
    op.drop_column('sync_devices', 'account_game_activity_events')
    op.drop_column('sync_user_state', 'activity_required')
