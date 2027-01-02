"""Protect account history containing a streak earned on an unbound project."""
from alembic import op
import sqlalchemy as sa

revision = 'local_streak_events'
down_revision = 'activity_streaks'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('sync_user_state', sa.Column('local_streak_required', sa.Boolean(),
                                              nullable=False, server_default=sa.false()))
    op.add_column('sync_devices', sa.Column('account_game_local_streak_events', sa.Boolean(),
                                           nullable=False, server_default=sa.false()))


def downgrade() -> None:
    # History is opaque. Never remove the only evidence that it requires v25.
    op.execute('LOCK TABLE sync_devices, sync_user_state IN ACCESS EXCLUSIVE MODE NOWAIT')
    if op.get_bind().scalar(sa.text('SELECT EXISTS(SELECT 1 FROM sync_user_state WHERE local_streak_required)')):
        raise RuntimeError('Cannot remove version 25 local streak reader support while encrypted history exists')
    op.drop_column('sync_devices', 'account_game_local_streak_events')
    op.drop_column('sync_user_state', 'local_streak_required')
