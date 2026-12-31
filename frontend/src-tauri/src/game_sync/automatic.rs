//! Only reconcile complete, authenticated game histories. An automatic decision
//! follows the same encrypted outbox and self-echo path as a manual one.
use super::*;
use crate::game_migration;

/// Compare the last real action. A later sync of an older branch must not
/// make it newer just because a device wrapped it in a resolution.
fn action_order(
    db: &Connection,
    scope: &metadata::MetadataScope,
    key: &str,
    tip: &str,
) -> Result<(String, i64, String)> {
    let a = &scope.account_id;
    let mut id = tip.to_owned();
    for _ in 0..MAX_ANCESTRY {
        // Rank the acknowledged envelope. Two devices can observe the
        // same streak loss at different local times under one event ID.
        let (frame, sequence): (Vec<u8>, i64) = db
            .query_row(
                "SELECT l.canonical_frame, l.server_sequence FROM cloud_game_apply_ledger l
                 JOIN cloud_game_events e USING(account_id,event_id,server_sequence)
                 WHERE l.account_id=?1 AND e.owner_key=?2 AND l.event_id=?3",
                params![a, key, id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(sql)?
            .ok_or("game_parent_unknown")?;
        let e = codec::unframe(&frame, key != "account")?;
        let h = &e["header"];
        if owner(&e) != key || h["account_id"] != scope.canonical_user_id || h["event_id"] != id {
            return Err("game_scope_mismatch".into());
        }
        if !ack_proven(db, a, sequence).map_err(sql)? {
            return Err("game_exact_replay_mismatch".into());
        }
        if !matches!(e["action"]["kind"].as_str(), Some("resolution" | "merge")) {
            return Ok((text(h, "updated_at")?.to_owned(), sequence, id));
        }
        id = text(&e["action"], "selected_event_id")?.to_owned();
    }
    Err("game_resource_limit".into())
}

fn queue_latest(
    db: &Connection,
    scope: &metadata::MetadataScope,
    key: &str,
    local_marker: bool,
    now: &str,
    current: &Value,
) -> Result<Option<usize>> {
    let a = &scope.account_id;
    let heads = tips(db, a, key)?;
    if heads.is_empty() || heads.len() > 64 {
        return Ok(None);
    }
    let merge = key == "account" && heads.len() > 1;
    let compare_series = key != "account"
        && heads.len() > 1
        && crate::game_control::current_local(db, a, key)?.is_null();
    let mut ranked = Vec::new();
    for tip in &heads {
        let order = action_order(db, scope, key, tip)?;
        let completed = if merge {
            false // Account snapshots are verified together inside the savepoint.
        } else {
            let state = rebuild_chain(db, a, key, tip)?;
            verify_snapshot(db, a, tip, &state)?;
            // A later writing action cannot unclaim a completed project.
            key != "account" && state["completion_claimed"] == true
        };
        let day = if compare_series {
            let e = event(db, a, tip)?;
            let h = &e["header"];
            let Some(series) = FreezeHistory::recovered_series(
                db,
                a,
                text(h, "project_id")?,
                h["stage_id"].as_str(),
                tip,
            )?
            else {
                return Ok(None);
            };
            series_choice::latest_day(&series)
        } else {
            None
        };
        ranked.push(((completed, day, order), tip));
    }
    let (_, selected) = ranked.into_iter().max().ok_or("game_parent_unknown")?;
    let prior = event(db, a, selected)?;
    let matches = local_matches(db, a, &prior, current)?;
    if !matches && !local_marker {
        match recovery::choose(db, a, key, selected, current)? {
            // Merge all authenticated branches first. If the local loss is
            // still outstanding after echo, it will have one verified parent.
            Some(_) if merge => {}
            Some(recovery::Choice::Adopt(snapshot)) => {
                for other in heads.iter().filter(|id| *id != selected) {
                    if !matches!(recovery::choose(db,a,key,other,current)?,Some(recovery::Choice::Adopt(value)) if value==snapshot)
                    {
                        return Ok(None);
                    }
                }
                recovery::queue_adoption(db, scope, &prior, &heads, &snapshot, now)?;
                return Ok(Some(0));
            }
            Some(recovery::Choice::Loss(snapshot)) => {
                recovery::queue_loss(db, scope, &heads, &snapshot, now)?;
                return Ok(Some(0));
            }
            Some(recovery::Choice::Remote) => {} // Normal full-tip resolution below.
            None => return Ok(None),
        }
    }
    let local_edits = if local_marker && !matches {
        let Some(LocalEvidence::PortableAction(at, changes)) =
            verified_local_evidence(db, a, current)?
        else {
            return Ok(None);
        };
        Some((at, changes))
    } else {
        if local_marker && !verified_local_equivalent(db, a, current)? {
            return Ok(None);
        }
        None
    };
    let local = crate::game_control::current_local(db, a, key)?;
    let id = metadata::new_event_id().map_err(|_| "game_storage_error")?;
    // A verified local suffix is new work even if another device synced
    // later. Consolidate concurrent remote tips first, retaining that suffix
    // until we can attach it to a single authenticated parent.
    let archived = if let Some((at, changes)) = local_edits.filter(|_| !merge) {
        let (base, count) = merge::rebase_local(db, a, current, selected, &changes)?;
        let h = game_migration::header(db, scope, None, None, &id, &heads, "legacy-game-v1", &at)?;
        let e = json!({"version":codec::account_version(&base),"header":h,
            "action":{"kind":"adopt_local","base":base}});
        retain_decision(db, a, &e, &heads, &local)?;
        count
    } else {
        let h = game_migration::header(
            db,
            scope,
            prior["header"]["project_id"].as_str(),
            prior["header"]["stage_id"].as_str(),
            &id,
            &heads,
            "native-game-v1",
            now,
        )?;
        let (version, kind) = if merge {
            (21, "merge")
        } else {
            (1, "resolution")
        };
        let e = json!({"version":version,"header":h,"action":{"kind":kind,"selected_event_id":selected}});
        let count = queue_resolution(db, a, &e, &heads, &local)?;
        if h["scope"] == "project" {
            game_migration::queue_project(db, a, &e)?;
        }
        count
    };
    Ok(Some(archived))
}

#[derive(Default)]
pub struct Reconciliation {
    pub queued: usize,
    pub archived: usize,
}

pub fn reconcile_latest(
    db: &mut Connection,
    scope: &metadata::MetadataScope,
    now: &str,
) -> Result<Reconciliation> {
    if !metadata::timestamp(now) {
        return Err("invalid_game_payload".into());
    }
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(sql)?;
    crate::game_control::assert_scope(&tx, scope)?;
    let a = &scope.account_id;
    // A partially read inbox cannot establish which branch is newest. This
    // also covers a restart after a successful pull but before local apply.
    let pending: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM cloud_game_local_restrictions
          UNION ALL SELECT 1 FROM cloud_game_decisions d JOIN cloud_game_events e USING(account_id,event_id)
            WHERE d.account_id=?1 AND e.state IN ('unsealed','sealed','waiting')
          UNION ALL SELECT 1 FROM cloud_sync_account_inbox i
            WHERE i.account_id=?1 AND i.entity_type='account_game'
            AND NOT EXISTS(SELECT 1 FROM cloud_game_apply_ledger l WHERE l.account_id=?1 AND l.event_id=i.event_id)
          UNION ALL SELECT 1 FROM cloud_sync_inbox i WHERE i.account_id=?1 AND i.entity_type='project_game'
            AND i.state IN ('received','orphan') AND NOT EXISTS(SELECT 1 FROM cloud_sync_project_bootstraps b
              WHERE b.account_id=?1 AND b.project_id=i.project_id AND b.phase='paused'))",
        [a],|r|r.get(0)).map_err(sql)?;
    if pending {
        return Ok(Reconciliation::default());
    }
    retry_local_recheck(&tx, scope)?;
    let mut q = tx.prepare(
        "SELECT DISTINCT m.owner_key,b.code='game_unsupported_local_mutation'
         FROM cloud_game_migrations m LEFT JOIN cloud_game_blockers b
           ON b.account_id=m.account_id AND b.owner_key=m.owner_key AND b.event_id=''
         WHERE m.account_id=?1 AND m.owner_key>?2 AND (m.lifecycle='conflict'
            OR (m.lifecycle='blocked' AND m.blocker='game_unsupported_local_mutation'
                AND EXISTS (SELECT 1 FROM cloud_game_blockers x WHERE x.account_id=?1
                    AND x.owner_key=m.owner_key AND x.code='game_noncommutative_conflict'))
            OR (m.owner_key='account' AND b.code='game_unsupported_local_mutation'
                AND NOT (m.lifecycle='self_echo_pending' AND m.blocker IS 'game_unsupported_local_mutation')))
           AND NOT EXISTS(SELECT 1 FROM cloud_game_events e WHERE e.account_id=?1 AND e.owner_key=m.owner_key
             AND (e.state IN ('unsealed','sealed','waiting') OR EXISTS(
               SELECT 1 FROM cloud_sync_project_bootstraps p
               WHERE p.project_id=e.project_id AND p.account_id=?1 AND p.phase='paused')))
           AND NOT EXISTS(SELECT 1 FROM cloud_game_blockers other WHERE other.account_id=?1
             AND other.owner_key=m.owner_key AND other.code!='game_noncommutative_conflict'
             AND NOT (m.owner_key='account' AND other.event_id='' AND other.code='game_unsupported_local_mutation'))
         ORDER BY m.owner_key LIMIT 8").map_err(sql)?;
    // An ambiguous first page must not prevent a later, independent decision.
    // Still freeze only one decision against the common save per transaction.
    let mut result = Reconciliation::default();
    let mut after = String::new();
    let mut saved = None;
    'pages: loop {
        let owners = q
            .query_map(params![a, after], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<bool>>(1)?.unwrap_or(false),
                ))
            })
            .map_err(sql)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql)?;
        let Some((last, _)) = owners.last() else {
            break;
        };
        after.clone_from(last);
        if saved.is_none() {
            saved = Some(local_source(&tx)?.1);
        }
        let current = saved.as_ref().ok_or("game_storage_error")?;
        for (key, marker) in owners {
            match queue_latest(&tx, scope, &key, marker, now, current) {
                Ok(Some(archived)) => {
                    // A decision freezes the complete local save. Applying its echo
                    // can change the local evidence needed by another owner.
                    result = Reconciliation {
                        queued: 1,
                        archived,
                    };
                    break 'pages;
                }
                // The original tips and diagnostic blocker remain durable.
                // Keep processing independent owners in this same cycle.
                Ok(None) => continue,
                Err(code) if code == "game_noncommutative_conflict" => continue,
                Err(code) => return Err(code),
            }
        }
    }
    drop(q);
    tx.commit().map_err(sql)?;
    Ok(result)
}
