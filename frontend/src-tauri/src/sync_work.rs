//! Read-only hints for a single desktop cycle. Use durable queue state, never
//! the size of the last pull (which misses interrupted applies).
use rusqlite::Connection;

pub(crate) fn game_conflicts(db: &Connection, account: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM cloud_game_migrations WHERE account_id=?1 AND lifecycle='conflict'
           UNION ALL SELECT 1 FROM cloud_game_blockers WHERE account_id=?1
             AND code IN ('game_noncommutative_conflict','game_unsupported_local_mutation'))",
        [account],
        |r| r.get(0),
    )
}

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
         UNION SELECT 'deferred_upload' WHERE EXISTS (
            SELECT 1 FROM cloud_sync_outbox o LEFT JOIN cloud_sync_note_intents n USING(event_id)
            WHERE o.account_id=?1 AND o.entity_type='note'
              AND (o.lifecycle='sealed' AND o.next_attempt_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
                OR o.lifecycle='unsealed' AND n.seal_state='retryable_error'
                  AND n.next_attempt_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
              AND NOT EXISTS (SELECT 1 FROM cloud_sync_project_bootstraps b WHERE b.account_id=?1
                AND b.project_id=o.project_id AND b.phase='paused'))
         UNION SELECT 'metadata_conflict' WHERE EXISTS (
            SELECT 1 FROM cloud_sync_metadata_tips t
            JOIN cloud_sync_project_bootstraps b USING(account_id,project_id)
            WHERE t.account_id=?1 AND b.phase!='paused' GROUP BY t.project_id HAVING COUNT(*)>1)
         UNION SELECT 'document_conflict' WHERE EXISTS (
            SELECT 1 FROM cloud_document_migrations m WHERE m.account_id=?1
              AND m.lifecycle='conflict' AND m.blocker IS NULL AND NOT EXISTS (
                SELECT 1 FROM cloud_sync_project_bootstraps b WHERE b.account_id=?1
                  AND b.project_id=m.project_id AND b.phase='paused'))
         UNION SELECT 'map_conflict' WHERE EXISTS (
            SELECT 1 FROM cloud_map_migrations m WHERE m.account_id=?1
              AND m.lifecycle='conflict' AND m.blocker IS NULL AND NOT EXISTS (
                SELECT 1 FROM cloud_sync_project_bootstraps b WHERE b.account_id=?1
                  AND b.project_id=m.project_id AND b.phase='paused'))
         UNION SELECT 'progress_conflict' WHERE EXISTS (
            SELECT 1 FROM cloud_progress_migrations m WHERE m.account_id=?1
              AND m.lifecycle='conflict' AND m.blocker IS NULL AND NOT EXISTS (
                SELECT 1 FROM cloud_sync_project_bootstraps b WHERE b.account_id=?1
                  AND b.project_id=m.project_id AND b.phase='paused'))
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
            SELECT 1 FROM cloud_game_events WHERE account_id=?1 AND receipt_sequence IS NULL AND state IN ('unsealed','sealed'))"
    };
    let mut statement = db.prepare(sql)?;
    let rows = statement.query_map([account], |row| row.get(0))?;
    let mut types = rows.collect::<rusqlite::Result<Vec<String>>>()?;
    if incoming && game_conflicts(db, account)? {
        types.push("game_conflict".into());
    }
    if incoming && crate::stage_sync::has_conflicts(db, account)? {
        types.push("stage_conflict".into());
    }
    if incoming && crate::account_catalog::has_conflicts(db, account)? {
        types.push("catalog_conflict".into());
    }
    Ok(types)
}
