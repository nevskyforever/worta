//! Local metadata for optional sync negotiation. The 6.2 reader can still open
//! schema 39 and sees only a complete prefix in cloud_sync_state.pull_cursor.
use crate::note_sync::{
    validate_pull_scope, CommitMixedSyncInboundPageCommand as Page, InboundSyncItem, NoteSyncError,
};
use crate::project_metadata_sync::{uuid, MetadataScope};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};

type Result<T> = std::result::Result<T, NoteSyncError>;

/// Only this connection knows its application version. A persistent capture
/// trigger would falsely attribute events created later by a previous binary.
/// Do not infer the origin of existing rows from the current database version.
pub(crate) fn configure(db: &Connection, version: &str) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS cloud_sync_event_sources (
            device_id TEXT NOT NULL, event_id TEXT NOT NULL, account_id TEXT NOT NULL,
            app_version TEXT NOT NULL CHECK(length(app_version) BETWEEN 1 AND 64),
            PRIMARY KEY(device_id,event_id)
         ) WITHOUT ROWID;
         CREATE TRIGGER IF NOT EXISTS sync_source_immutable BEFORE UPDATE ON cloud_sync_event_sources
         BEGIN SELECT RAISE(ABORT,'immutable sync event source'); END;
         CREATE TABLE IF NOT EXISTS cloud_sync_selective_scan (
            account_id TEXT PRIMARY KEY REFERENCES cloud_sync_state(account_id) ON DELETE CASCADE,
            device_id TEXT NOT NULL, blocked TEXT NOT NULL,
            prefix INTEGER NOT NULL CHECK(prefix >= 0),
            cursor INTEGER NOT NULL CHECK(cursor >= prefix)
         );
         CREATE TABLE IF NOT EXISTS cloud_sync_deferred (
            account_id TEXT NOT NULL REFERENCES cloud_sync_selective_scan(account_id) ON DELETE CASCADE,
            server_sequence INTEGER NOT NULL CHECK(server_sequence > 0),
            PRIMARY KEY(account_id,server_sequence)
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS cloud_sync_replay (
            account_id TEXT PRIMARY KEY REFERENCES cloud_sync_state(account_id) ON DELETE CASCADE,
            device_id TEXT NOT NULL, blocked TEXT NOT NULL,
            previous_cursor INTEGER NOT NULL CHECK(previous_cursor >= 0)
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS cloud_sync_replay_end (
            account_id TEXT PRIMARY KEY REFERENCES cloud_sync_replay(account_id) ON DELETE CASCADE,
            cursor INTEGER NOT NULL CHECK(cursor >= 0)
         ) WITHOUT ROWID;",
    )?;
    // A project game event also enters the ordinary outbox. Its ledger is
    // authoritative, including for automatic merge and initial migration.
    // Stage order IDs can be reserved long before their outbox entry. Leave
    // reservations made without version capture unknown even after upgrade.
    for (table, guard, event, device) in [
        (
            "cloud_sync_outbox",
            "NEW.lifecycle='unsealed' AND NEW.entity_type!='project_game'
             AND (NEW.entity_type!='stage_order' OR (
                NOT EXISTS(SELECT 1 FROM cloud_sync_structural_migrations m
                    WHERE m.account_id=NEW.account_id AND m.project_id=NEW.project_id
                        AND json_extract(m.manifest_json,'$.order_event_id')=NEW.event_id)
                AND NOT EXISTS(SELECT 1 FROM cloud_sync_structural_order_intents i
                    WHERE i.account_id=NEW.account_id AND i.project_id=NEW.project_id
                        AND json_extract(i.order_event_json,'$.header.event_id')=NEW.event_id)))",
            "NEW.event_id",
            "NEW.device_id",
        ),
        (
            "cloud_sync_structural_migrations",
            "json_type(NEW.manifest_json,'$.order_event_id')='text'
             AND json_type(NEW.manifest_json,'$.order_header.device_id')='text'",
            "json_extract(NEW.manifest_json,'$.order_event_id')",
            "json_extract(NEW.manifest_json,'$.order_header.device_id')",
        ),
        (
            "cloud_sync_structural_order_intents",
            "json_type(NEW.order_event_json,'$.header.event_id')='text'
             AND json_type(NEW.order_event_json,'$.header.device_id')='text'",
            "json_extract(NEW.order_event_json,'$.header.event_id')",
            "json_extract(NEW.order_event_json,'$.header.device_id')",
        ),
        (
            "cloud_sync_note_pending_resolutions",
            "NEW.lifecycle='prepared'",
            "NEW.resolution_event_id",
            "NEW.device_id",
        ),
        (
            "cloud_catalog_events",
            "NEW.state='unsealed'",
            "NEW.event_id",
            "(SELECT device_id FROM cloud_sync_state WHERE account_id=NEW.account_id)",
        ),
        (
            "cloud_game_events",
            "NEW.state='unsealed'",
            "NEW.event_id",
            "(SELECT device_id FROM cloud_sync_state WHERE account_id=NEW.account_id)",
        ),
        (
            "cloud_cover_intents",
            "NEW.state='captured'",
            "'cover/' || NEW.intent_id",
            "NEW.device_id",
        ),
    ] {
        db.execute_batch(&format!(
            "CREATE TEMP TRIGGER record_source_{table} AFTER INSERT ON main.{table}
             WHEN {guard}
             BEGIN
               INSERT INTO cloud_sync_event_sources(device_id,event_id,account_id,app_version)
               VALUES({device},{event},NEW.account_id,'{}')
               ON CONFLICT(device_id,event_id) DO NOTHING;
             END;",
            version.replace('\'', "''")
        ))?;
    }
    Ok(())
}

/// A cover upload can precede the event referencing it by several releases.
/// Keep its local intent ID in a namespace separate from event IDs.
pub(crate) fn cover_source(
    db: &Connection,
    scope: &MetadataScope,
    intent: &str,
) -> Result<Option<String>> {
    if !uuid(intent) {
        return Err(NoteSyncError::InvalidOutboxRead("invalid cover intent"));
    }
    Ok(db.query_row(
        "SELECT src.app_version FROM cloud_cover_intents c
         JOIN cloud_sync_state s USING(account_id,device_id)
         JOIN cloud_account_bindings b ON b.local_account_id=s.account_id
         LEFT JOIN cloud_sync_event_sources src ON src.account_id=c.account_id
            AND src.device_id=c.device_id AND src.event_id='cover/' || c.intent_id
         WHERE c.account_id=?1 AND c.device_id=?2 AND b.canonical_user_id=?3 AND c.intent_id=?4",
        params![
            scope.account_id,
            scope.device_id,
            scope.canonical_user_id,
            intent
        ],
        |r| r.get(0),
    )?)
}

pub(crate) fn source_versions(
    db: &Connection,
    device: &str,
    events: &[String],
) -> Result<Vec<Option<String>>> {
    if !uuid(device) || events.len() > 200 || events.iter().any(|id| !uuid(id)) {
        return Err(NoteSyncError::InvalidOutboxRead(
            "invalid event source request",
        ));
    }
    let mut query = db.prepare(
        "SELECT src.app_version FROM cloud_sync_event_sources src
         JOIN cloud_sync_state s USING(account_id,device_id)
         JOIN cloud_account_bindings b ON b.local_account_id=s.account_id
         WHERE src.device_id=?1 AND src.event_id=?2",
    )?;
    events
        .iter()
        .map(|id| Ok(query.query_row([device, id], |r| r.get(0)).optional()?))
        .collect()
}

fn profile(blocked: &[String]) -> Result<String> {
    if blocked.len() > 4
        || blocked
            .iter()
            .any(|name| !matches!(name.as_str(), "note" | "document" | "map" | "activity"))
    {
        return Err(NoteSyncError::InvalidEnvelope("invalid sync profile"));
    }
    let mut names = blocked.to_vec();
    names.sort_unstable();
    if names.windows(2).any(|p| p[0] == p[1]) {
        return Err(NoteSyncError::InvalidEnvelope("duplicate sync family"));
    }
    Ok(names.join(","))
}

fn current_scan(
    tx: &Transaction<'_>,
    account: &str,
    device: &str,
    blocked: &str,
    prefix: i64,
) -> Result<Option<i64>> {
    Ok(tx
        .query_row(
            "SELECT cursor FROM cloud_sync_selective_scan
         WHERE account_id=?1 AND device_id=?2 AND blocked=?3 AND prefix=?4",
            params![account, device, blocked, prefix],
            |r| r.get(0),
        )
        .optional()?)
}

// Do not lose the old scan's high-water mark if the profile changes again
// while filling gaps. Adding restrictions alone does not require a replay.
fn replay_target(
    tx: &Transaction<'_>,
    scope: &MetadataScope,
    blocked: &str,
) -> Result<Option<i64>> {
    let active: Option<i64> = tx
        .query_row(
            "SELECT previous_cursor FROM cloud_sync_replay WHERE account_id=?1 AND device_id=?2",
            params![scope.account_id, scope.device_id],
            |r| r.get(0),
        )
        .optional()?;
    let scan: Option<(String, i64)> = tx
        .query_row(
            "SELECT blocked,cursor FROM cloud_sync_selective_scan WHERE account_id=?1 AND device_id=?2",
            params![scope.account_id, scope.device_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((previous, cursor)) = scan {
        let removed = previous
            .split(',')
            .any(|old| !blocked.split(',').any(|new| new == old));
        if removed || active.is_some() {
            return Ok(active.max(Some(cursor)));
        }
    }
    Ok(active)
}

/// Check before any publication. Only resume() starts the durable replay.
/// The caller completes it after pulling and applying the final page.
pub(crate) fn replay(
    db: &mut Connection,
    scope: &MetadataScope,
    blocked: &[String],
    completed: Option<i64>,
) -> Result<bool> {
    let blocked = profile(blocked)?;
    let tx = db.transaction_with_behavior(if completed.is_some() {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    })?;
    validate_pull_scope(
        &tx,
        &scope.account_id,
        &scope.device_id,
        &scope.canonical_user_id,
    )?;
    let Some(cursor) = completed else {
        return Ok(replay_target(&tx, scope, &blocked)?.is_some());
    };
    let cleared = tx.execute(
        "DELETE FROM cloud_sync_replay
         WHERE account_id=?1 AND device_id=?2 AND blocked=?3 AND previous_cursor<=?4
           AND EXISTS (SELECT 1 FROM cloud_sync_replay_end WHERE account_id=?1 AND cursor=?4)
           AND EXISTS (
               SELECT 1 FROM cloud_sync_state c
               LEFT JOIN cloud_sync_selective_scan s ON s.account_id=c.account_id
               WHERE c.account_id=?1 AND c.device_id=?2 AND (
                 (?3='' AND s.account_id IS NULL AND c.pull_cursor=?4)
                 OR (s.device_id=?2 AND s.blocked=?3 AND s.prefix=c.pull_cursor AND s.cursor=?4)
               )
           )",
        params![scope.account_id, scope.device_id, blocked, cursor],
    )?;
    if cleared != 1 {
        return Err(NoteSyncError::InvalidEnvelope("stale sync replay"));
    }
    tx.commit()?;
    Ok(false)
}

/// A changed profile or a previous binary advancing the regular cursor
/// invalidates only scheduling information. Retain all inbox and ACK proofs.
pub(crate) fn resume(
    db: &mut Connection,
    scope: &MetadataScope,
    blocked: &[String],
) -> Result<i64> {
    let blocked = profile(blocked)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let account = &scope.account_id;
    validate_pull_scope(&tx, account, &scope.device_id, &scope.canonical_user_id)?;
    let prefix = tx.query_row(
        "SELECT pull_cursor FROM cloud_sync_state WHERE account_id=?1",
        [account],
        |r| r.get(0),
    )?;
    if let Some(cursor) = current_scan(&tx, account, &scope.device_id, &blocked, prefix)? {
        tx.commit()?;
        return Ok(cursor);
    }
    if let Some(target) = replay_target(&tx, scope, &blocked)? {
        tx.execute(
            "DELETE FROM cloud_sync_replay_end WHERE account_id=?1",
            [account],
        )?;
        tx.execute(
            "INSERT INTO cloud_sync_replay(account_id,device_id,blocked,previous_cursor)
             VALUES(?1,?2,?3,?4)
             ON CONFLICT(account_id) DO UPDATE SET device_id=excluded.device_id,
                blocked=excluded.blocked,previous_cursor=excluded.previous_cursor",
            params![account, scope.device_id, blocked, target],
        )?;
    }
    tx.execute(
        "DELETE FROM cloud_sync_selective_scan WHERE account_id=?1",
        [account],
    )?;
    if !blocked.is_empty() {
        tx.execute(
            "INSERT INTO cloud_sync_selective_scan(account_id,device_id,blocked,prefix,cursor)
             VALUES(?1,?2,?3,?4,?4)",
            params![account, scope.device_id, blocked, prefix],
        )?;
    }
    tx.commit()?;
    Ok(prefix)
}

/// Reaching the previous high-water mark is not sufficient when the server
/// has more history. Bind completion to the last page in this transaction,
/// including an empty final pull after a restart. A retried earlier page
/// cannot change whether the scan reached the end.
pub(crate) fn record_page(
    tx: &Transaction<'_>,
    page: &Page,
    selective: Option<&SelectivePage<'_>>,
    exact_replay: bool,
) -> Result<()> {
    // Schema 39 can also be opened without the optional sync tables.
    if !tx.table_exists(Some("main"), "cloud_sync_replay")? {
        return Ok(());
    }
    if selective.is_none()
        && tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM cloud_sync_selective_scan WHERE account_id=?1)",
            [&page.account_id],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Err(NoteSyncError::InvalidEnvelope("stale sync profile"));
    }
    let active: Option<(String, String)> = tx
        .query_row(
            "SELECT device_id,blocked FROM cloud_sync_replay WHERE account_id=?1",
            [&page.account_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((device, blocked)) = active {
        if device != page.device_id || blocked != selective.map_or("", |s| s.blocked.as_str()) {
            return Err(NoteSyncError::InvalidEnvelope("stale sync replay"));
        }
        if exact_replay {
            return Ok(());
        }
        if page.has_more {
            tx.execute(
                "DELETE FROM cloud_sync_replay_end WHERE account_id=?1",
                [&page.account_id],
            )?;
        } else {
            tx.execute(
                "INSERT INTO cloud_sync_replay_end(account_id,cursor) VALUES(?1,?2)
                 ON CONFLICT(account_id) DO UPDATE SET cursor=excluded.cursor",
                params![page.account_id, page.next_cursor],
            )?;
        }
    }
    Ok(())
}

fn withheld(blocked: &str, kind: &str) -> bool {
    let family = match kind {
        "progress" | "project_game" | "account_game" => "activity",
        other => other,
    };
    blocked.split(',').any(|name| name == family)
}

pub(crate) struct SelectivePage<'a> {
    blocked: String,
    deferred: &'a [i64],
}

impl<'a> SelectivePage<'a> {
    pub(crate) fn new(page: &Page, blocked: &[String], deferred: &'a [i64]) -> Result<Self> {
        let blocked = profile(blocked)?;
        let invalid = NoteSyncError::InvalidEnvelope("invalid selective page");
        if blocked.is_empty()
            || page.items.len() + deferred.len() > 200
            || deferred.windows(2).any(|p| p[0] >= p[1])
            || page.next_cursor.checked_sub(page.expected_cursor)
                != Some((page.items.len() + deferred.len()) as i64)
        {
            return Err(invalid);
        }
        let mut positions = deferred.to_vec();
        for item in &page.items {
            let (kind, seq) = match item {
                InboundSyncItem::Project(item) => (&item.entity_type, item.server_sequence),
                InboundSyncItem::Account(item) => (&item.entity_type, item.server_sequence),
            };
            if withheld(&blocked, kind) {
                return Err(invalid);
            }
            positions.push(seq);
        }
        positions.sort_unstable();
        if positions
            .iter()
            .enumerate()
            .any(|(i, seq)| page.expected_cursor.checked_add(i as i64 + 1) != Some(*seq))
        {
            return Err(invalid);
        }
        Ok(Self { blocked, deferred })
    }

    pub(crate) fn cursor(&self, tx: &Transaction<'_>, page: &Page, prefix: i64) -> Result<i64> {
        let cursor = current_scan(tx, &page.account_id, &page.device_id, &self.blocked, prefix)?
            .ok_or(NoteSyncError::InvalidEnvelope("stale sync profile"))?;
        if cursor == page.next_cursor && cursor > page.expected_cursor {
            let mut query = tx.prepare(
                "SELECT server_sequence FROM cloud_sync_deferred
                 WHERE account_id=?1 AND server_sequence>?2 AND server_sequence<=?3 ORDER BY server_sequence",
            )?;
            let saved = query
                .query_map(
                    params![page.account_id, page.expected_cursor, cursor],
                    |r| r.get(0),
                )?
                .collect::<rusqlite::Result<Vec<i64>>>()?;
            if saved != self.deferred {
                return Err(NoteSyncError::InvalidEnvelope(
                    "conflicting deferred replay",
                ));
            }
        }
        Ok(cursor)
    }

    pub(crate) fn advance(&self, tx: &Transaction<'_>, page: &Page, prefix: i64) -> Result<i64> {
        // Once a gap exists, the ordinary cursor cannot pass it. A profile
        // change will rescan from this prefix and validate the retained rows.
        let safe = if prefix < page.expected_cursor {
            prefix
        } else {
            self.deferred.first().map_or(page.next_cursor, |n| n - 1)
        };
        let mut insert = tx.prepare("INSERT INTO cloud_sync_deferred VALUES(?1,?2)")?;
        // A profile change can hide a retained row, but must never omit a
        // previously seen, still supported event during the verification pass.
        let mut known = tx.prepare(
            "SELECT entity_type FROM cloud_sync_inbox WHERE account_id=?1 AND server_sequence=?2
             UNION ALL
             SELECT entity_type FROM cloud_sync_account_inbox WHERE account_id=?1 AND server_sequence=?2",
        )?;
        for seq in self.deferred {
            let kind: Option<String> = known
                .query_row(params![page.account_id, seq], |r| r.get(0))
                .optional()?;
            if kind.is_some_and(|kind| !withheld(&self.blocked, &kind)) {
                return Err(NoteSyncError::InvalidEnvelope("unexpected deferred event"));
            }
            insert.execute(params![page.account_id, seq])?;
        }
        tx.execute(
            "UPDATE cloud_sync_selective_scan SET prefix=?1,cursor=?2 WHERE account_id=?3",
            params![safe, page.next_cursor, page.account_id],
        )?;
        Ok(safe)
    }
}

#[cfg(test)]
mod tests;
