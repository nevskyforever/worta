"""Preserve the application version and format profile of new encrypted writes."""
from alembic import op
import sqlalchemy as sa

revision = 'sync_profiles'
down_revision = 'game_streak_reward_events'
branch_labels = None
depends_on = None

_TABLES = ('sync_events', 'web_preferences', 'work_positions', 'encrypted_blobs')


def upgrade() -> None:
    # No default or backfill. The originating build of a legacy record is unknown.
    for table in _TABLES:
        op.add_column(table, sa.Column('producer_app_version', sa.String(19), nullable=True))
        op.add_column(table, sa.Column('format_profile', sa.SmallInteger(), nullable=True))
    op.create_index('ix_sync_events_unsupported_profile', 'sync_events',
                    ['user_id', 'entity_type', 'server_sequence'],
                    postgresql_where=sa.text('format_profile IS NOT NULL AND format_profile <> 1'))


def downgrade() -> None:
    # Prevent any writer from publishing marked data between the check and DDL.
    op.execute(f"LOCK TABLE {', '.join(_TABLES)} IN ACCESS EXCLUSIVE MODE NOWAIT")
    for table in _TABLES:
        if op.get_bind().scalar(sa.text(
            f'SELECT EXISTS(SELECT 1 FROM {table} WHERE format_profile IS NOT NULL OR producer_app_version IS NOT NULL)'
        )):
            raise RuntimeError(f'Downgrade would discard sync provenance or format requirements in {table}')
    op.drop_index('ix_sync_events_unsupported_profile', table_name='sync_events')
    for table in _TABLES:
        op.drop_column(table, 'format_profile')
        op.drop_column(table, 'producer_app_version')
