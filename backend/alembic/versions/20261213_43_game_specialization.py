"""Require explicit support for specialization events on every registered reader."""
from alembic import op
import sqlalchemy as sa

revision = 'game_specialization'
down_revision = 'game_sessions'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('sync_devices', sa.Column('account_game_specialization_events', sa.Boolean(),
                                           nullable=False, server_default=sa.false()))


def downgrade() -> None:
    # The server cannot distinguish specialization events inside opaque game history.
    if op.get_bind().scalar(sa.text("SELECT EXISTS(SELECT 1 FROM sync_events WHERE entity_type='account_game')")):
        raise RuntimeError('Cannot remove specialization reader support while account Game history exists')
    op.drop_column('sync_devices', 'account_game_specialization_events')
