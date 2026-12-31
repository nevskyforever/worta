//! Build a C17 manual_merge from the same immutable direct parent as all
//! current tips. The writer still verifies the local row and generation twice.
use super::{notes, wire_note};
use crate::content_merge;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

mod html;

const MISSING: &str = "note_resolution_missing_proof";
const INVALID: &str = "invalid_note_payload";
pub(super) const AMBIGUOUS: &str = "note_merge_ambiguous";

fn parent(
    db: &mut Connection,
    account: &str,
    project: &str,
    group: &Value,
    revision: i64,
) -> Result<Value, String> {
    let tx = db.transaction().map_err(|e| e.to_string())?;
    let note = group["note_id"].as_str().ok_or(INVALID)?;
    let id: String = tx
        .query_row(
            "SELECT common_parent_event_id FROM cloud_sync_note_conflict_groups
         WHERE account_id=?1 AND project_id=?2 AND entity_id=?3 AND group_id=?4
           AND lifecycle='open' AND generation=?5 AND tip_revision=?6",
            params![
                account,
                project,
                note,
                group["group_id"].as_str(),
                group["generation"].as_i64(),
                revision + 1
            ],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or("stale_note_resolution")?;
    let raw: Option<String> = tx.query_row(
        "SELECT h.snapshot_json FROM cloud_sync_note_causal_history h
         JOIN cloud_sync_inbox i USING(account_id,project_id,entity_id,entity_type,event_id,server_sequence)
         WHERE h.account_id=?1 AND h.project_id=?2 AND h.entity_id=?3 AND h.event_id=?4
           AND h.revision=?5 AND h.operation='upsert' AND i.state='applied' AND i.sync_revision=h.revision",
        params![account,project,note,id,revision], |r|r.get(0),
    ).optional().map_err(|e|e.to_string())?;
    if let Some(raw) = raw {
        return wire_note(serde_json::from_str(&raw).map_err(|_| INVALID)?);
    }
    // A previous resolution can own either the original or the retained ID.
    // Never use a draft or an unconfirmed local resolution as the ancestor.
    if notes::applied_resolution_parent_revision(&tx, account, project, note, &id)
        .map_err(|_| MISSING)?
        != Some(revision)
    {
        return Err(MISSING.into());
    }
    let raw: Vec<u8> = tx
        .query_row(
            "SELECT canonical_payload FROM cloud_sync_note_applied_resolutions
         WHERE account_id=?1 AND project_id=?2 AND resolution_event_id=?3 AND lifecycle='applied'",
            params![account, project, id],
            |r| r.get(0),
        )
        .map_err(|_| MISSING)?;
    let prior: Value = serde_json::from_slice(&raw).map_err(|_| INVALID)?;
    if prior["result"]["note"]["id"] == note && prior["result"]["operation"] == "upsert" {
        Ok(prior["result"]["note"].clone())
    } else if prior["resolution"]["strategy"] == "keep_both"
        && prior["resolution"]["retained_note"]["id"] == note
    {
        Ok(prior["resolution"]["retained_note"].clone())
    } else {
        Err(MISSING.into())
    }
}

pub(super) fn resolve(
    db: &mut Connection,
    account: &str,
    project: &str,
    group: &Value,
    now: &str,
) -> Result<Value, String> {
    let tips = group["versions"].as_array().ok_or(INVALID)?;
    if tips.len() < 2 {
        return Err(INVALID.into());
    }
    let revision = tips[0]["revision"]
        .as_i64()
        .filter(|r| *r >= 2)
        .ok_or(MISSING)?;
    if tips
        .iter()
        .any(|tip| tip["operation"] != "upsert" || tip["revision"] != revision)
    {
        return Err(MISSING.into());
    }
    let visible = wire_note(group["local"].clone())?;
    if !tips.iter().any(|tip| tip["note"] == visible) {
        return Err("stale_note_resolution".into());
    }
    let base = parent(db, account, project, group, revision - 1)?;
    let mut ranked: Vec<_> = tips.iter().collect();
    ranked.sort_by_key(|t| (t["note"]["updated_at"].as_str(), t["event_id"].as_str()));
    let versions: Vec<_> = ranked.iter().map(|t| &t["note"]).collect();
    for key in [
        "id",
        "project_id",
        "stage_id",
        "source_type",
        "source_map_id",
        "source_node_id",
        "content_format",
        "created_at",
    ] {
        if versions.iter().any(|v| v.get(key) != base.get(key)) {
            return Err("content_note_scope_mismatch".into());
        }
    }
    if tips.len() > 64 {
        return Err(AMBIGUOUS.into());
    }
    combine(&base, &versions, now).ok_or_else(|| AMBIGUOUS.into())
}

fn field(base: &Value, versions: &[&Value], key: &str) -> Value {
    content_merge::field(
        &base[key],
        &versions.iter().map(|v| &v[key]).collect::<Vec<_>>(),
    )
}

fn text(base: &Value, versions: &[&Value], key: &str, html: bool) -> Option<String> {
    let initial = base[key].as_str()?;
    let parts = versions
        .iter()
        .map(|v| v[key].as_str())
        .collect::<Option<Vec<_>>>()?;
    let mut changes = parts.iter().copied().filter(|v| *v != initial);
    let Some(first) = changes.next() else {
        return Some(initial.into());
    };
    if changes.all(|v| v == first) {
        if html && !html::valid(first) {
            return None;
        }
        return Some(first.into());
    }
    if html {
        html::merge(initial, &parts)
    } else {
        content_merge::text(initial, &parts)
    }
}

// Stable membership: remove deleted IDs, keep each new ID once. Preserve
// independent reorders and insertion positions where the sequences allow it.
fn members<'a>(base: &[&'a str], versions: &[&[&'a str]]) -> Option<Vec<&'a str>> {
    let original: HashSet<_> = base.iter().copied().collect();
    if original.len() != base.len() {
        return None;
    }
    let mut retained = original.clone();
    for version in versions {
        let ids: HashSet<_> = version.iter().copied().collect();
        if ids.len() != version.len() {
            return None;
        }
        retained.retain(|id| ids.contains(id));
    }
    let order = content_merge::sequence(base, versions)?;
    let mut seen = HashSet::new();
    Some(
        order
            .into_iter()
            .chain(versions.iter().flat_map(|v| v.iter().copied()))
            .filter(|id| (!original.contains(id) || retained.contains(id)) && seen.insert(*id))
            .collect(),
    )
}

fn checklist(base: &Value, versions: &[&Value]) -> Option<Value> {
    let mut indexes = Vec::new();
    let mut orders = Vec::new();
    for note in std::iter::once(base).chain(versions.iter().copied()) {
        let mut order = Vec::new();
        let mut index = BTreeMap::new();
        for row in note["checklist"].as_array()? {
            let id = row["id"].as_str()?;
            index.insert(id, row);
            order.push(id);
        }
        indexes.push(index);
        orders.push(order);
    }
    let rest = orders[1..].iter().map(Vec::as_slice).collect::<Vec<_>>();
    let mut items = Vec::new();
    for id in members(&orders[0], &rest)? {
        let rows: Vec<_> = indexes[1..]
            .iter()
            .filter_map(|m| m.get(id).copied())
            .collect();
        if let Some(prior) = indexes[0].get(id) {
            items.push(json!({"id":id, "text":text(prior, &rows,"text",false)?,
                "checked":field(prior,&rows,"checked")}));
        } else {
            // Independent additions should have independent IDs.
            if rows.iter().any(|v| *v != rows[0]) {
                return None;
            }
            items.push(rows[0].clone());
        }
    }
    Some(Value::Array(items))
}

fn combine(base: &Value, versions: &[&Value], now: &str) -> Option<Value> {
    let mut merged = base.clone();
    for key in ["pinned", "archived", "sort_order", "color"] {
        merged[key] = field(base, versions, key);
    }
    merged["title"] = json!(text(base, versions, "title", false)?);
    merged["content"] = json!(text(
        base,
        versions,
        "content",
        base["content_format"] == "html"
    )?);
    merged["checklist"] = checklist(base, versions)?;
    let tags = std::iter::once(base)
        .chain(versions.iter().copied())
        .map(|v| {
            v["tags"]
                .as_array()?
                .iter()
                .map(Value::as_str)
                .collect::<Option<Vec<_>>>()
        })
        .collect::<Option<Vec<_>>>()?;
    let rest = tags[1..].iter().map(Vec::as_slice).collect::<Vec<_>>();
    merged["tags"] = json!(members(&tags[0], &rest)?);
    let original = base["metadata"].as_object()?;
    let metadata = merged["metadata"].as_object_mut()?;
    for note in versions {
        let map = note["metadata"].as_object()?;
        for key in original.keys().filter(|k| !map.contains_key(*k)) {
            metadata.remove(key);
        }
        for (key, value) in map {
            if original.get(key) != Some(value) {
                metadata.insert(key.clone(), value.clone());
            }
        }
    }
    merged["updated_at"] = json!(now);
    Some(merged)
}
