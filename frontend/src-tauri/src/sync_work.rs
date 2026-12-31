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

fn work_query(db: &Connection, incoming: bool) -> rusqlite::Result<rusqlite::Statement<'_>> {
    // The existing index starts with (account_id, device_id, lifecycle).
    // Seek once per distinct device instead of visiting all accepted events.
    // Include earlier device IDs so pending work survives a device change.
    const DEVICES: &str = "WITH RECURSIVE devices(id) AS (
        SELECT MIN(device_id) FROM cloud_sync_outbox WHERE account_id=?1
        UNION ALL
        SELECT (SELECT MIN(device_id) FROM cloud_sync_outbox
                WHERE account_id=?1 AND device_id > devices.id)
        FROM devices WHERE devices.id IS NOT NULL
    )";
    // Include drafts that the pending commands promote before listing events.
    // Tombstones use the same queues. Paused rows may cause an extra check,
    // but the existing typed writers/readers still enforce eligibility.
    let sql = if incoming {
        "SELECT DISTINCT entity_type FROM cloud_sync_inbox
         WHERE account_id=?1 AND state IN ('received','orphan')
         UNION SELECT 'note_conflict' WHERE EXISTS (
            SELECT 1 FROM cloud_sync_note_conflict_groups g
            WHERE g.account_id=?1 AND g.lifecycle='open' AND NOT EXISTS (
                SELECT 1 FROM cloud_sync_project_bootstraps b WHERE b.account_id=?1
                  AND b.project_id=g.project_id AND b.phase='paused'))
         UNION SELECT 'note_conflict' WHERE EXISTS (
            SELECT 1 FROM cloud_content_note_local_candidates c
            JOIN cloud_content_note_receipts r USING(account_id,event_id)
            JOIN cloud_sync_inbox i USING(account_id,event_id)
            WHERE c.account_id=?1 AND r.outcome='waiting' AND i.entity_type='note'
              AND i.state='conflict' AND i.error_code='content_note_local_candidate'
              AND NOT EXISTS (SELECT 1 FROM cloud_sync_project_bootstraps b
                WHERE b.account_id=c.account_id AND b.project_id=c.project_id AND b.phase='paused'))
         UNION SELECT 'deferred_upload' WHERE EXISTS (
            SELECT 1 FROM cloud_sync_outbox o LEFT JOIN cloud_sync_note_intents n USING(event_id)
            WHERE o.account_id=?1 AND o.entity_type='note'
              AND o.device_id IN (SELECT id FROM devices) AND o.lifecycle IN ('sealed','unsealed')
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
         WHERE account_id=?1 AND device_id IN (SELECT id FROM devices)
           AND lifecycle IN ('unsealed','sealed')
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
    db.prepare(&format!("{DEVICES} {sql}"))
}

pub(crate) fn families(
    db: &Connection,
    account: &str,
    incoming: bool,
) -> rusqlite::Result<Vec<String>> {
    let mut statement = work_query(db, incoming)?;
    let rows = statement.query_map([account], |row| row.get(0))?;
    let mut types = rows.collect::<rusqlite::Result<Vec<String>>>()?;
    if incoming
        && (game_conflicts(db, account)? || crate::game::has_resumable_rewards(db, account)?)
    {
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

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::StatementStatus;

    #[test]
    fn scan_cost_tracks_pending_work_not_accepted_history() {
        let db = Connection::open_in_memory().unwrap();
        crate::sqlite::apply_migrations(&db).unwrap();
        // Keep pending rows on two devices, including a deferred note.
        db.execute_batch(
            "INSERT INTO cloud_sync_outbox(event_id,account_id,device_id,project_id,entity_id,
                entity_type,operation,revision,updated_at,created_at,lifecycle,next_attempt_at)
             VALUES(printf('%036d',1),'a',printf('%036d',1),'p','n','note','upsert',1,'now','now','sealed','9999'),
                   (printf('%036d',2),'a',printf('%036d',2),'p','m','map','event',1,'now','now','unsealed',NULL);"
        ).unwrap();
        let steps = |incoming| {
            let mut query = work_query(&db, incoming).unwrap();
            let result = query
                .query_map(["a"], |row| row.get::<_, String>(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap();
            if incoming {
                assert_eq!(result, ["deferred_upload"]);
            } else {
                assert_eq!(result, ["map", "note"]);
            }
            query.get_status(StatementStatus::VmStep)
        };
        let baseline = [steps(false), steps(true)];
        db.execute_batch(
            "WITH RECURSIVE history(i) AS (SELECT 3 UNION ALL SELECT i+1 FROM history WHERE i<5002)
             INSERT INTO cloud_sync_outbox(event_id,account_id,device_id,project_id,entity_id,
                entity_type,operation,revision,updated_at,created_at,lifecycle,local_ordinal)
             SELECT printf('%036d',i),'a',printf('%036d',1),'p',printf('n%d',i),
                'note','upsert',1,'now','now','accepted',i FROM history;",
        )
        .unwrap();
        // Use SQLite instruction counts rather than timers or a specific query plan.
        assert!(steps(false) < 2 * baseline[0]);
        assert!(steps(true) < 2 * baseline[1]);
        assert!(families(&db, "other", false).unwrap().is_empty());
        assert!(families(&db, "other", true).unwrap().is_empty());
    }
}
