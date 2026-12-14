"""Keep one sequence index and avoid compressing opaque ciphertext twice."""
from alembic import op

revision = 'sync_storage'
down_revision = 'game_loss_v2'
branch_labels = None
depends_on = None

# Also applicable to a newer deployment with the same physical layout.
# Do not stamp a different Alembic lineage when applying these statements.
UPGRADE_SQL = """
LOCK TABLE public.sync_events, public.encrypted_objects IN ACCESS EXCLUSIVE MODE NOWAIT;
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint c JOIN pg_index i ON i.indexrelid = c.conindid
        WHERE c.conrelid = 'public.sync_events'::regclass
          AND c.conname = 'uq_sync_events_user_sequence'
          AND pg_get_constraintdef(c.oid) = 'UNIQUE (user_id, server_sequence)'
          AND c.convalidated AND i.indisunique AND i.indisvalid AND i.indisready
    ) THEN
        RAISE EXCEPTION 'Missing valid unique sync sequence index';
    END IF;
    IF pg_get_indexdef(to_regclass('public.ix_sync_events_user_sequence')) <>
        'CREATE INDEX ix_sync_events_user_sequence ON public.sync_events USING btree (user_id, server_sequence)'
    THEN
        RAISE EXCEPTION 'Unexpected sync sequence index definition';
    END IF;
END $$;
DROP INDEX IF EXISTS public.ix_sync_events_user_sequence;
ALTER TABLE public.encrypted_objects
    ALTER COLUMN ciphertext SET STORAGE EXTERNAL,
    -- Retain width estimates without a large histogram of random bytes.
    ALTER COLUMN ciphertext SET STATISTICS 1,
    SET (toast_tuple_target = 4080);
"""


def upgrade() -> None:
    # Metadata only. Existing rows need no rewrite or new encryption.
    op.execute(UPGRADE_SQL)


def downgrade() -> None:
    op.create_index('ix_sync_events_user_sequence', 'sync_events', ['user_id', 'server_sequence'])
    op.execute('ALTER TABLE public.encrypted_objects ALTER COLUMN ciphertext SET STORAGE EXTENDED, '
               'ALTER COLUMN ciphertext SET STATISTICS -1, RESET (toast_tuple_target)')
