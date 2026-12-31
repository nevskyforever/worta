//! Date a recovered save by the game facts themselves. The SQLite row is
//! shared by every owner and its write time can be just an import or a retry.
use super::*;

pub(super) enum Choice {
    Remote,
    Adopt(Value),
    Loss(Value),
}

use super::series_choice::latest_day;

// A legacy save can include an observed loss without a portable event. Only
// recognize it if the existing rule (including resurrection) reproduces the
// *entire* local account from the verified starting point.
fn loss_since(before: &Value, after: &Value) -> Result<Option<u64>> {
    let old = &before["global_streak"];
    let new = &after["global_streak"];
    let (Some(day), Some(length)) = (new["lost_day"].as_str(), new["lost_length"].as_u64()) else {
        return Ok(None);
    };
    if length == 0
        || before["coins"] != after["coins"]
        || before["experience"] != after["experience"]
        || latest_day(new) <= latest_day(old)
        || latest_day(new) != crate::streaks::date_days(day)
        || old["enabled"] != true
    {
        return Ok(None);
    }
    let mut expected = before.clone();
    if old["history"].as_array().is_some_and(Vec::is_empty) {
        // Old snapshots only keep the last loss once the series has reset.
        expected["global_streak"]["lost_day"] = json!(day);
        expected["global_streak"]["lost_length"] = json!(length);
    } else if let Ok(lost) = codec::loss_after(old, day) {
        expected["global_streak"] = lost;
    } else {
        return Ok(None);
    }
    loss_health(&mut expected, length)?;
    Ok((expected == *after).then_some(length))
}

// Observe the replay already used to validate the head. Never use a cached
// balance as proof, or borrow a discarded branch's reward or loss. The trace
// holds only the selected IDs and the last matching starting series.
pub(super) struct AccountTrail<'a> {
    local: &'a Value,
    path: HashSet<String>,
    matched: bool,
    loss: Option<(Value, u64)>,
    charged: bool,
    calendar: bool,
}

impl<'a> AccountTrail<'a> {
    fn new(local: &'a Value) -> Self {
        Self {
            local,
            path: HashSet::new(),
            matched: false,
            loss: None,
            charged: false,
            calendar: false,
        }
    }

    pub(super) fn select(
        &mut self,
        db: &Connection,
        account: &str,
        events: &HashMap<String, Value>,
        head: &str,
    ) -> Result<()> {
        let mut sequence = db
            .prepare_cached(
                "SELECT server_sequence FROM cloud_game_apply_ledger
            WHERE account_id=?1 AND event_id=?2",
            )
            .map_err(sql)?;
        let mut id = head;
        loop {
            if !self.path.insert(id.to_owned()) {
                return Err("game_parent_unknown".into());
            }
            let e = events.get(id).ok_or("game_parent_unknown")?;
            let seq: Option<i64> = sequence
                .query_row(params![account, id], |r| r.get(0))
                .optional()
                .map_err(sql)?;
            if !ack_proven(db, account, seq.ok_or("game_parent_unknown")?).map_err(sql)? {
                return Err("game_exact_replay_mismatch".into());
            }
            let parents = e["header"]["parents"]
                .as_array()
                .ok_or("invalid_game_payload")?;
            id = match e["action"]["kind"].as_str() {
                Some("merge" | "resolution") => text(&e["action"], "selected_event_id")?,
                _ if parents.len() == 1 => parents[0].as_str().ok_or("game_parent_unknown")?,
                _ => break,
            };
        }
        Ok(())
    }

    pub(super) fn observe(&mut self, e: &Value, state: &Value) -> Result<()> {
        if !self.path.contains(text(&e["header"], "event_id")?) {
            return Ok(());
        }
        match e["action"]["kind"].as_str() {
            Some("adopt_local") => self.calendar = false,
            Some("planned_day" | "auto_freeze") => self.calendar = true,
            _ => {}
        }
        if state == self.local || loss_since(self.local, state)?.is_some() {
            self.matched = true;
        }
        let here = &self.local["global_streak"];
        let series = &state["global_streak"];
        if here["lost_day"].is_string()
            && series["lost_day"] == here["lost_day"]
            && series["lost_length"] == here["lost_length"]
        {
            self.charged = true;
        }
        if !self.matched {
            if let Some(length) = loss_since(state, self.local)? {
                self.loss = Some((series.clone(), length));
            }
        }
        Ok(())
    }

    fn decide(self, remote: &Value) -> Result<Option<Choice>> {
        if self.matched {
            return Ok(Some(Choice::Remote));
        }
        let Some((before, length)) = self.loss else {
            return Ok(None);
        };
        let here = &self.local["global_streak"];
        let series = &remote["global_streak"];
        if self.charged || latest_day(series) > latest_day(here) {
            return Ok(Some(Choice::Remote));
        }
        if *series != before {
            return Ok(None);
        }
        // Apply just the proved loss to the new balance, preserving level
        // changes, trades and rewards. A native loss keeps prior paid days.
        let mut next = remote.clone();
        next["global_streak"] = here.clone();
        loss_health(&mut next, length)?;
        codec::validate_projection(&next)?;
        if codec::loss_after(series, text(here, "lost_day")?).as_ref() == Ok(here) {
            return Ok(Some(Choice::Loss(next)));
        }
        // A legacy snapshot without a live streak cannot manufacture a v2
        // loss. Adoption resets calendar ancestry, so never cut off paid days.
        Ok((!self.calendar).then_some(Choice::Adopt(next)))
    }
}

pub(super) fn choose(
    db: &Connection,
    a: &str,
    key: &str,
    tip: &str,
    current: &Value,
) -> Result<Option<Choice>> {
    // The first conflict saved this device's unmodified payload. Its original
    // import boundary survives the ACK and a restart between owner decisions.
    let proof: Option<(String, i64, String)> = db.query_row(
        "SELECT e.event_id,e.server_sequence,c.source_json
         FROM cloud_game_migrations m
         JOIN cloud_game_candidates c USING(account_id,owner_key,candidate_id)
         JOIN cloud_game_events e ON e.account_id=m.account_id AND e.owner_key=m.owner_key AND e.event_id=m.candidate_id
         WHERE m.account_id=?1 AND m.owner_key=?2 AND m.lifecycle='conflict'
           AND c.base_json IS NULL AND e.revision=1 AND e.state='conflict_preserved'
           AND e.receipt_sequence IS NULL
           AND NOT EXISTS(SELECT 1 FROM cloud_game_projection WHERE account_id=?1 AND owner_key=?2)
           AND NOT EXISTS(SELECT 1 FROM cloud_game_local_restrictions)
           AND NOT EXISTS(SELECT 1 FROM cloud_game_blockers WHERE account_id=?1 AND
             (code='game_unsupported_local_mutation' OR (owner_key=?2 AND code!='game_noncommutative_conflict')))
           AND EXISTS(SELECT 1 FROM cloud_sync_project_bootstraps b
             JOIN cloud_sync_metadata_imports i USING(account_id,project_id,bootstrap_id)
             JOIN cloud_sync_state s USING(account_id,device_id)
             WHERE b.account_id=?1 AND (e.scope='account' OR e.project_id=b.project_id)
               AND b.mode='import_remote' AND b.phase IN ('captured','ready') AND b.remote_state='active'
               AND b.initial_max_server_sequence IS NOT NULL AND i.state='complete' AND i.event_count>0
               AND e.server_sequence BETWEEN 1 AND b.remote_high_water
               AND i.cursor=b.remote_high_water AND s.pull_cursor>=i.cursor)",
        params![a,key],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))
    ).optional().map_err(sql)?;
    let Some((root, seq, raw)) = proof else {
        return Ok(None);
    };
    if !ack_proven(db, a, seq).map_err(sql)? || !covers_history(db, a, key, tip, &root, true)? {
        return Ok(None);
    }
    let origin = event(db, a, &root)?;
    if origin["action"]["kind"] != "genesis" {
        return Ok(None);
    }
    let frozen: Value = serde_json::from_str(&raw).map_err(|_| "invalid_game_payload")?;
    let Some(local) = local_snapshot(db, key, &origin, current)? else {
        return Ok(None);
    };
    if local_snapshot(db, key, &origin, &frozen)?.as_ref() != Some(&local) {
        return Ok(None);
    }
    if key == "account" {
        let mut trace = AccountTrail::new(&local);
        let (remote, _) = rebuild_verified(db, a, key, tip, None, Some(&mut trace))?;
        verify_snapshot(db, a, tip, &remote)?;
        if !trace.path.contains(&root) {
            return Ok(None);
        }
        return trace.decide(&remote);
    }
    let remote = rebuild_chain(db, a, key, tip)?;
    verify_snapshot(db, a, tip, &remote)?;
    let h = &origin["header"];
    let p = text(h, "project_id")?;
    let s = h["stage_id"].as_str();
    let overlay = s.map_or_else(|| format!("project:{p}"), |s| format!("stage:{p}:{s}"));
    // A fallback to a mutable legacy stage row is not a frozen game save.
    if frozen["project_game_state"].get(&overlay).is_none()
        || current["project_game_state"].get(&overlay).is_none()
        || local["completion_claimed"] != remote["completion_claimed"]
    {
        return Ok(None);
    }
    let Some(series) = FreezeHistory::recovered_series(db, a, p, s, tip)? else {
        return Ok(None);
    };
    Ok(
        series_choice::prefer_local(&local["streak"], &series).map(|use_local| {
            if use_local {
                Choice::Adopt(local)
            } else {
                Choice::Remote
            }
        }),
    )
}

pub(super) fn queue_loss(
    db: &Connection,
    scope: &metadata::MetadataScope,
    heads: &[String],
    snapshot: &Value,
    now: &str,
) -> Result<()> {
    let a = &scope.account_id;
    let base = rebuild_chain(db, a, "account", &heads[0])?;
    let before = &base["global_streak"];
    let id = loss_id(&scope.canonical_user_id, before);
    let known: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM cloud_game_events WHERE account_id=?1 AND event_id=?2)",
            params![a, id],
            |r| r.get(0),
        )
        .map_err(sql)?;
    if known {
        return Err("game_noncommutative_conflict".into());
    }
    let header =
        crate::game_migration::header(db, scope, None, None, &id, heads, "native-game-v1", now)?;
    let after = &snapshot["global_streak"];
    let e = json!({"version":2,"header":header,"action":{"kind":"global_streak",
        "writing_day":after["lost_day"],"project_action_ids":[],"before":before,"after":after,
        "reward":{"coins":"0.000000","experience":"0.000000"}}});
    dependencies(db, a, &scope.canonical_user_id, &e)?;
    if transition(&e, &BTreeMap::from([(heads[0].clone(), base)]))? != *snapshot {
        return Err("game_exact_replay_mismatch".into());
    }
    retain_decision(db, a, &e, heads, &Value::Null)?;
    Ok(())
}

pub(super) fn queue_adoption(
    db: &Connection,
    scope: &metadata::MetadataScope,
    prior: &Value,
    heads: &[String],
    snapshot: &Value,
    now: &str,
) -> Result<()> {
    let h = &prior["header"];
    let a = &scope.account_id;
    let project = h["project_id"].as_str();
    let id = metadata::new_event_id().map_err(|_| "game_storage_error")?;
    let header = crate::game_migration::header(
        db,
        scope,
        project,
        h["stage_id"].as_str(),
        &id,
        heads,
        "legacy-game-v1",
        now,
    )?;
    let e = if project.is_some() {
        json!({"version":1,"header":header,"action":{"kind":"adopt_local",
            "base":snapshot["streak"],"completion_claimed":snapshot["completion_claimed"]}})
    } else {
        json!({"version":codec::account_version(snapshot),"header":header,
            "action":{"kind":"adopt_local","base":snapshot}})
    };
    dependencies(db, a, &scope.canonical_user_id, &e)?;
    retain_decision(db, a, &e, heads, &Value::Null)?;
    if project.is_some() {
        crate::game_migration::queue_project(db, a, &e)?;
    }
    Ok(())
}

pub(super) fn confirms(
    db: &Connection,
    a: &str,
    key: &str,
    e: &Value,
    current: &Value,
    snapshot: &Value,
) -> Result<bool> {
    let parents = ids(e)?;
    if parents.is_empty() || tips(db, a, key)? != parents {
        return Ok(false);
    }
    let action = &e["action"];
    if action["kind"] == "merge" && e["version"] == 21 && key == "account" {
        // If a proved local loss is still outstanding, keep the merged proof
        // without replacing the save. Rebase that loss onto this one head next.
        return Ok(matches!(
            choose(db, a, key, text(action, "selected_event_id")?, current)?,
            Some(Choice::Remote)
        ));
    }
    if key == "account" && parents.len() != 1 {
        return Ok(false);
    }
    for parent in &parents {
        match choose(db, a, key, parent, current)? {
            Some(Choice::Adopt(value)) if action["kind"] == "adopt_local" && value == *snapshot => {
            }
            Some(Choice::Loss(value))
                if e["version"] == 2 && action["kind"] == "global_streak" && value == *snapshot => {
            }
            _ => return Ok(false),
        }
    }
    Ok(true)
}
