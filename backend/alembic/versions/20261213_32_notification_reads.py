"""Per-account receipts for notifications derived from encrypted events."""
from alembic import op
import sqlalchemy as sa

revision = 'notification_reads'
down_revision = 'game_loss_v2'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'notification_reads',
        sa.Column('user_id', sa.Uuid(), primary_key=True),
        sa.Column('event_id', sa.Uuid(), primary_key=True),
        sa.ForeignKeyConstraint(['user_id', 'event_id'], ['sync_events.user_id', 'sync_events.event_id'],
                                ondelete='CASCADE'),
    )


def downgrade() -> None:
    if op.get_bind().scalar(sa.text('SELECT EXISTS (SELECT 1 FROM notification_reads)')):
        raise RuntimeError('Downgrade would lose notification receipts')
    op.drop_table('notification_reads')
