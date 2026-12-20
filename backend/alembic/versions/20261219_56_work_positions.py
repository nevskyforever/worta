"""One optional, opaque work position per account and material event."""
from alembic import op
import sqlalchemy as sa

revision = 'work_positions'
down_revision = 'game_auto_freeze_events'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'work_positions',
        sa.Column('user_id', sa.Uuid(), primary_key=True),
        sa.Column('event_id', sa.Uuid(), primary_key=True),
        sa.Column('nonce', sa.LargeBinary(), nullable=False),
        sa.Column('ciphertext', sa.LargeBinary(), nullable=False),
        sa.ForeignKeyConstraint(['user_id', 'event_id'], ['sync_events.user_id', 'sync_events.event_id'],
                                ondelete='CASCADE'),
        sa.CheckConstraint('octet_length(nonce) = 24 AND octet_length(ciphertext) = 2064',
                           name='ck_work_positions_envelope'),
    )


def downgrade() -> None:
    # Keep a concurrent first PUT from committing between the check and DROP.
    op.execute('LOCK TABLE work_positions IN ACCESS EXCLUSIVE MODE NOWAIT')
    if op.get_bind().scalar(sa.text('SELECT EXISTS (SELECT 1 FROM work_positions)')):
        raise RuntimeError('Downgrade would lose encrypted work positions')
    op.drop_table('work_positions')
