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

pub(crate) struct Inputs {
    pub base: Value,
    pub versions: Vec<Value>,
}

impl Family {
    // Visit descendants before parents. Each bit represents a branch that
    // reaches this revision. A draft also pins the last projected revision,
    // which can already have been removed from the current server frontier.
    pub fn merge_inputs(
        &self,
        tx: &Transaction<'_>,
        a: &str,
        c: &Choice,
    ) -> Result<Option<Inputs>, String> {
        use std::collections::BTreeMap;
        let family = match self {
            Self::Document => "document",
            Self::Map => "map",
        };
        let invalid = || format!("{family}_exact_replay_mismatch");
        let storage = |_: rusqlite::Error| format!("{family}_storage_unavailable");
        let limit = || format!("{family}_merge_ambiguous");
        let (user, boot): (String, String) = tx
            .query_row(
                "SELECT b.canonical_user_id,p.bootstrap_id FROM cloud_account_bindings b
             JOIN cloud_sync_project_bootstraps p ON p.account_id=b.local_account_id
             WHERE p.account_id=?1 AND p.project_id=?2 AND p.phase!='paused'",
                params![a, c.project],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(storage)?;
        let mut branches = c.tips.clone();
        let mut versions = Vec::new();
        if let Some((raw, at)) = &c.draft {
            let head:Option<String>=tx.query_row(&format!(
                "SELECT head_event_id FROM cloud_{family}_projection WHERE account_id=?1 AND project_id=?2 AND entity_id=?3"),
                params![a,c.project,c.entity],|r|r.get(0)).optional().map_err(storage)?;
            let Some(head) = head else { return Ok(None) };
            let snapshot = match self {
                Self::Document => document_sync::parse(raw).map_err(|e| e.to_string())?,
                Self::Map => map_sync::parse(raw).map_err(|e| e.to_string())?,
            };
            let at = document_sync::timestamp(at).map_err(|e| e.to_string())?;
            versions.push((at, 0, snapshot));
            branches.push(head);
        }
        if branches.len() < 2 {
            return Ok(None);
        }
        let all = (1u128 << branches.len()) - 1;
        let owner=format!("FROM cloud_{family}_events WHERE account_id=?1 AND project_id=?2 AND entity_id=?3 AND event_id=?4 AND state IN ('applied','conflict_preserved')");
        let mut rev = tx
            .prepare(&format!("SELECT revision {owner}"))
            .map_err(storage)?;
        let mut revision = |id: &str| {
            rev.query_row(params![a, c.project, c.entity, id], |r| r.get::<_, i64>(0))
                .map_err(|_| invalid())
        };
        let mut read = tx
            .prepare(&format!(
                "SELECT canonical_frame,server_sequence,stage_id,parents_json {owner}"
            ))
            .map_err(storage)?;
        let mut frontier = BTreeMap::new();
        for (i, id) in branches.iter().enumerate() {
            *frontier.entry((revision(id)?, id.clone())).or_insert(0u128) |= 1u128 << i;
        }
        // Two replicas may have independently published identical resolutions
        // of the same parents. Their next edits share the resolved content,
        // not an arbitrary one of the older branches.
        let mut joins = std::collections::HashMap::<(Vec<String>, Value), u128>::new();
        let mut level = 0;
        let mut bytes = 64usize * 1024 * 1024;
        let mut remaining = 65536usize;
        while let Some(((r, id), bits)) = frontier.pop_last() {
            let (raw, seq, stage, edges): (Vec<u8>, i64, Option<String>, String) = read
                .query_row(params![a, c.project, c.entity, id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .map_err(storage)?;
            bytes = bytes.checked_sub(raw.len()).ok_or_else(limit)?;
            macro_rules! verified {
                ($event:expr,$payload:ident,$sync:ident) => {{
                    let event = $event?;
                    let h = event.header;
                    if h.account_id != user
                        || h.bootstrap_id != boot
                        || h.event_id != id
                        || h.project_id != c.project
                        || h.entity_id != c.entity
                        || h.revision != r
                        || h.stage_id != stage
                        || json!(h.parents).to_string() != edges
                        || !$sync::ack_proven(tx, a, seq).map_err(storage)?
                    {
                        return Err(invalid());
                    }
                    (h.parents, h.updated_at, event.$payload)
                }};
            }
            let (parents, time, snapshot) = match self {
                Self::Document => {
                    verified!(crate::document_codec::decode(&raw), document, document_sync)
                }
                Self::Map => verified!(crate::map_codec::decode(&raw), map, map_sync),
            };
            if r != level {
                joins.clear();
                level = r;
            }
            let equivalent = if parents.len() > 1 && bits != all {
                let proof = joins
                    .entry((parents.clone(), snapshot.clone()))
                    .or_default();
                *proof |= bits;
                *proof == all
            } else {
                false
            };
            if bits == all || equivalent {
                if versions.is_empty() {
                    return Ok(None);
                }
                versions.sort_by(|l, r| (&l.0, l.1).cmp(&(&r.0, r.1)));
                return Ok(Some(Inputs {
                    base: snapshot,
                    versions: versions.into_iter().map(|(_, _, s)| s).collect(),
                }));
            }
            if c.tips.contains(&id) && !(c.draft.is_some() && branches.last() == Some(&id)) {
                // A new local draft may have extended our own upload while
                // its echo was in flight. Its contents supersede that upload,
                // but the decision must still name both confirmed parents.
                let extended=c.draft.is_some() && parents.len()==1
                    && branches.last()==parents.first() && versions[0].0>time
                    && tx.query_row(&format!(
                        "SELECT EXISTS(SELECT 1 FROM cloud_sync_outbox o
                         JOIN cloud_sync_state s ON s.account_id=o.account_id AND s.device_id=o.device_id
                         WHERE o.account_id=?1 AND o.event_id=?2 AND o.project_id=?3 AND o.entity_id=?4
                          AND o.entity_type='{family}' AND o.lifecycle='accepted'
                          AND NOT EXISTS(SELECT 1 FROM cloud_{family}_decisions d
                            WHERE d.account_id=o.account_id AND d.event_id=o.event_id))"),
                        params![a,id,c.project,c.entity],|r|r.get::<_,bool>(0)).map_err(storage)?;
                if !extended {
                    versions.push((time, seq, snapshot));
                }
            }
            let mut max = 0;
            for parent in parents {
                remaining = remaining.checked_sub(1).ok_or_else(limit)?;
                let pr = revision(&parent)?;
                if pr >= r {
                    return Err(invalid());
                }
                max = max.max(pr);
                *frontier.entry((pr, parent)).or_insert(0) |= bits;
            }
            if r != max + 1 {
                return Err(invalid());
            }
        }
        // Independent create events have no proven common state.
        Ok(None)
    }
}

impl Family {
    pub fn reconcile<E>(
        &self,
        db: &mut Connection,
        scope: &metadata::MetadataScope,
        mut enqueue: impl FnMut(&Transaction<'_>, Choice) -> Result<(), E>,
    ) -> Result<Value, E>
    where
        E: From<rusqlite::Error> + From<metadata::MetadataError> + From<String> + std::fmt::Display,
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
             ORDER BY m.project_id,m.entity_id"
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
            if queued == 8 {
                break;
            }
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
            let result = enqueue(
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
            );
            match result {
                Ok(()) => queued += 1,
                // Both mergers return ambiguity before creating any decision.
                Err(e)
                    if matches!(
                        e.to_string().as_str(),
                        "map_merge_ambiguous" | "document_merge_ambiguous"
                    ) =>
                {
                    continue
                }
                Err(e) => return Err(e),
            }
        }
        tx.commit()?;
        Ok(json!({"queued":queued,"pending":pending}))
    }
}
