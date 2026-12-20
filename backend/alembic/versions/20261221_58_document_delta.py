"""Explicit per-device document delta support and a retained-history barrier."""
from alembic import op
import sqlalchemy as sa

revision = 'document_delta'
down_revision = 'storage_quota'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('sync_user_state', sa.Column('document_delta_v1_required', sa.Boolean(),
                                             nullable=False, server_default=sa.false()))
    op.add_column('sync_devices', sa.Column('document_delta_v1', sa.Boolean(),
                                           nullable=False, server_default=sa.false()))


def downgrade() -> None:
    # Lock before checking. Even an admission with no upload yet can leave a
    # sealed, retryable delta on a disconnected device.
    op.execute('LOCK TABLE sync_user_state, sync_devices IN ACCESS EXCLUSIVE MODE NOWAIT')
    if op.get_bind().scalar(sa.text('SELECT EXISTS (SELECT 1 FROM sync_user_state WHERE document_delta_v1_required)')):
        raise RuntimeError('Downgrade would discard the retained document delta reader barrier')
    op.drop_column('sync_devices', 'document_delta_v1')
    op.drop_column('sync_user_state', 'document_delta_v1_required')
