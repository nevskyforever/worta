//! Documents and maps use the same immutable snapshots and full-tip decisions.
//! Choose under the same write lock as the outbox insert. The local projection
//! stays untouched until the encrypted decision comes back through normal apply.
use crate::{document_sync, map_sync, project_metadata_sync as metadata};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};

pub(crate) enum Family {
    Document,
    Map,
}

pub(crate) struct Choice {
    pub project: String,
    pub entity: String,
    pub stage: Option<String>,
    pub tips: Vec<String>,
    pub selected: String,
    pub updated_at: String,
    pub draft: Option<(String, String)>,
}

impl Family {
    pub fn reconcile<E>(
        &self,
        db: &mut Connection,
        scope: &metadata::MetadataScope,
        mut enqueue: impl FnMut(&Transaction<'_>, Choice) -> Result<(), E>,
    ) -> Result<Value, E>
    where
        E: From<rusqlite::Error> + From<metadata::MetadataError> + From<String>,
    {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let a = &scope.account_id;
        metadata::assert_runtime_scope(&tx, a, &scope.canonical_user_id, &scope.device_id)?;
        // Only these two fixed table prefixes share the snapshot schema.
        let family = match self {
            Self::Document => "document",
            Self::Map => "map",
        };
        let conflicts = format!(
            "FROM cloud_{family}_migrations m
             WHERE m.account_id=?1 AND m.lifecycle='conflict' AND m.blocker IS NULL
             AND m.project_id NOT IN (SELECT project_id FROM cloud_sync_project_bootstraps
               WHERE account_id=?1 AND phase='paused')"
        );
        let pending: bool =
            tx.query_row(&format!("SELECT EXISTS(SELECT 1 {conflicts})"), [a], |r| {
                r.get(0)
            })?;
        // Do not race an earlier publication, a waiting dependency, a partial
        // inbox, or an already queued decision after a restart.
        let mut q = tx.prepare(&format!(
            "SELECT m.project_id,m.entity_id,m.stage_id {conflicts}
             AND NOT EXISTS(SELECT 1 FROM cloud_{family}_events e
               WHERE e.account_id=?1 AND e.project_id=m.project_id AND e.entity_id=m.entity_id
               AND e.state IN ('unsealed','sealed','waiting'))
             AND NOT EXISTS(SELECT 1 FROM cloud_sync_inbox i
               WHERE i.account_id=?1 AND i.project_id=m.project_id AND i.entity_id=m.entity_id
               AND i.entity_type='{family}' AND i.state IN ('received','orphan'))
             ORDER BY m.project_id,m.entity_id LIMIT 8"
        ))?;
        let owners = q
            .query_map([a], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(q);
        let mut queued = 0;
        for (project, entity, stage) in owners {
            // Validate every participating tip against the authenticated apply
            // ledger. Missing proof must never turn a partial set into a winner.
            let mut q = tx.prepare(&format!(
                "SELECT t.event_id,i.updated_at,i.server_sequence
                 FROM cloud_{family}_tips t LEFT JOIN cloud_sync_inbox i
                 ON i.account_id=t.account_id AND i.event_id=t.event_id
                 AND i.project_id=t.project_id AND i.entity_id=t.entity_id AND i.entity_type='{family}'
                 WHERE t.account_id=?1 AND t.project_id=?2 AND t.entity_id=?3
                 ORDER BY t.event_id LIMIT 65"
            ))?;
            let mut rows = q.query(params![a, project, entity])?;
            let mut tips = Vec::new();
            let mut latest = None;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                let time: String = row.get(1)?;
                let seq: i64 = row.get(2)?;
                let proven = match self {
                    Self::Document => document_sync::ack_proven(&tx, a, seq)?,
                    Self::Map => map_sync::ack_proven(&tx, a, seq)?,
                };
                if !proven || !metadata::timestamp(&time) {
                    return Err(format!("{family}_exact_replay_mismatch").into());
                }
                tips.push(id.clone());
                latest = latest.max(Some((time, seq, id)));
            }
            drop(rows);
            drop(q);
            let Some((updated_at, _, selected)) = latest else {
                continue;
            };
            if tips.len() > 64 {
                return Err(format!("{family}_resource_limit").into());
            }
            let draft = tx
                .query_row(
                    &format!(
                        "SELECT snapshot_json,updated_at FROM cloud_{family}_local_drafts
                 WHERE account_id=?1 AND project_id=?2 AND entity_id=?3"
                    ),
                    params![a, project, entity],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            enqueue(
                &tx,
                Choice {
                    project,
                    entity,
                    stage,
                    tips,
                    selected,
                    updated_at,
                    draft,
                },
            )?;
            queued += 1;
        }
        tx.commit()?;
        Ok(json!({"queued":queued,"pending":pending}))
    }
}
