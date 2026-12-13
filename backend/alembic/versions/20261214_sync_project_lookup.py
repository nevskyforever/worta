"""Narrow project history scans without indexing unbounded combinations of IDs."""
from alembic import op

revision = 'sync_project_lookup'
down_revision = 'sync_storage'
branch_labels = None
depends_on = None

# Keep server_sequence and entity_id out of this key. Repeated project/type
# prefixes can share B-tree posting lists, and two 512-character UTF-8 IDs
# together could exceed PostgreSQL's index tuple size limit.
UPGRADE_SQL = """
LOCK TABLE public.sync_events IN SHARE MODE NOWAIT;
CREATE INDEX IF NOT EXISTS ix_sync_events_project_type
    ON public.sync_events (user_id, project_id, entity_type);
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_index i
        WHERE i.indrelid = 'public.sync_events'::regclass
          AND i.indexrelid = 'public.ix_sync_events_project_type'::regclass
          AND i.indisvalid AND i.indisready
          AND pg_get_indexdef(i.indexrelid) =
            'CREATE INDEX ix_sync_events_project_type ON public.sync_events USING btree (user_id, project_id, entity_type)'
    ) THEN
        RAISE EXCEPTION 'Unexpected sync project index definition';
    END IF;
END $$;
"""


def upgrade() -> None:
    op.execute(UPGRADE_SQL)


def downgrade() -> None:
    op.drop_index('ix_sync_events_project_type', table_name='sync_events', schema='public')
