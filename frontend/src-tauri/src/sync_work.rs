//! Read-only hints for a single desktop cycle. Use durable queue state, never
//! wall clocks or the size of the last pull (which misses interrupted applies).
use rusqlite::Connection;

pub(crate) fn families(
    db: &Connection,
    account: &str,
    incoming: bool,
) -> rusqlite::Result<Vec<String>> {
    // Include drafts that the pending commands promote before listing events.
    // Tombstones use the same queues. Paused rows may cause an extra check,
    // but the existing typed writers/readers still enforce eligibility.
    let sql = if incoming {
        "SELECT DISTINCT entity_type FROM cloud_sync_inbox
         WHERE account_id=?1 AND state IN ('received','orphan')
         UNION SELECT 'project_game' WHERE EXISTS (
            SELECT 1 FROM cloud_sync_account_inbox i
            WHERE i.account_id=?1 AND i.entity_type='account_game'
            AND NOT EXISTS (SELECT 1 FROM cloud_game_apply_ledger l
                            WHERE l.account_id=?1 AND l.event_id=i.event_id))"
    } else {
        "SELECT DISTINCT entity_type FROM cloud_sync_outbox
         WHERE account_id=?1 AND lifecycle IN ('unsealed','sealed')
         UNION SELECT 'document' WHERE EXISTS (
            SELECT 1 FROM cloud_document_local_drafts WHERE account_id=?1)
         UNION SELECT 'map' WHERE EXISTS (
            SELECT 1 FROM cloud_map_local_drafts WHERE account_id=?1)
         UNION SELECT 'progress' WHERE EXISTS (
            SELECT 1 FROM cloud_progress_migrations WHERE account_id=?1
            AND lifecycle IN ('publication_pending','self_echo_pending'))
         UNION SELECT 'note' WHERE EXISTS (
            SELECT 1 FROM cloud_content_note_pending_local_changes WHERE account_id=?1
            UNION ALL SELECT 1 FROM cloud_sync_note_resolution_outbox
            WHERE account_id=?1 AND lifecycle IN ('local_pending','sealed_local'))
         UNION SELECT 'project_game' WHERE EXISTS (
            SELECT 1 FROM cloud_game_events WHERE account_id=?1 AND state IN ('unsealed','sealed')
            UNION ALL SELECT 1 FROM cloud_game_migrations WHERE account_id=?1 AND lifecycle='conflict')"
    };
    let mut statement = db.prepare(sql)?;
    let rows = statement.query_map([account], |row| row.get(0))?;
    rows.collect()
}
