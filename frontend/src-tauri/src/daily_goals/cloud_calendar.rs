//! Decide on missed days from the same series used by the project view.
//! Only the account writer may change portable inventory or global history.
use super::*;
use crate::{game_writer::CalendarChange, streaks::date_from_days};
use std::collections::{BTreeMap, BTreeSet};

type Groups = BTreeMap<(i64, bool, String), Vec<Value>>;

// Loss is dated two days after the last credit. Only a proven planned
// day in the intervening gap can reconnect that series (display_global_streak).
// Replaying older credits would create a second loss for the same dates.
fn already_settled(next: i64, loss: Option<i64>, earned: bool) -> bool {
    loss.is_some_and(|lost| next < lost && (next < lost - 1 || !earned))
}

fn collect(
    db: &Connection,
    account: &str,
    today: i64,
    stock: u64,
    loss: Option<i64>,
) -> Result<(Groups, BTreeSet<i64>), String> {
    let history = crate::game_sync::FreezeHistory::current(db, account)?;
    let preferences = crate::streak_preferences::read(db)?;
    let mut query = db.prepare(
        "SELECT p.id, NULL, p.payload_json, p.payload_json FROM projects p
         JOIN cloud_sync_project_bindings b ON b.project_id=p.id
         WHERE b.account_id=?1 AND p.status IN ('активен','active')
         UNION ALL
         SELECT p.id,s.id,s.payload_json,json_remove(p.payload_json,'$.stages','$.progress_entries') FROM stages s
         JOIN projects p ON p.id=s.project_id JOIN cloud_sync_project_bindings b ON b.project_id=p.id
         WHERE b.account_id=?1 AND p.status IN ('активен','active')
         AND s.status IN ('активен','active')"
    ).map_err(|e|e.to_string())?;
    let rows = query
        .query_map([account], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut groups = Groups::new();
    let mut sources = BTreeSet::new();
    for row in rows {
        let (project, stage, raw, parent) = row.map_err(|e| e.to_string())?;
        let entity: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        let parent: Value = serde_json::from_str(&parent).map_err(|e| e.to_string())?;
        if !calendar_source(&entity, stage.is_some().then_some(&parent)) {
            continue;
        }
        let Some(view) = history.display(db, account, &project, stage.as_deref())? else {
            continue;
        };
        if view.fields["streak_status"] == "Off" {
            continue;
        }
        let Some(last) = streak_summary(view.fields.get("streaks")).0 else {
            continue;
        };
        let Some(end) = calendar_end(&entity, &preferences, last, today) else {
            continue;
        };
        if last >= end || today - last > 10_000 {
            continue;
        }
        let next = last + 1;
        let planned = has_own_plan(&entity);
        let mut missed = next;
        while missed <= end && planned && view.plan.earned(&entity, missed) {
            missed += 1;
        }
        if already_settled(next, loss, missed > next) {
            continue;
        }
        sources.insert(next);
        let target = json!({"stage_id":stage,"project_event_id":view.head});
        // Don't manufacture progress. Each planned day has to be proved by
        // text already present on that date, before considering inventory.
        for day in next..missed {
            groups
                .entry((day, false, project.clone()))
                .or_default()
                .push(target.clone());
        }
        let through = end.min(today - 1);
        if missed > through {
            continue;
        }
        sources.insert(missed);
        if entity["auto_freeze"] == false || (through + 1 - missed) as u64 > stock {
            continue;
        }
        for day in missed..=through {
            groups
                .entry((day, true, project.clone()))
                .or_default()
                .push(target.clone());
        }
    }
    Ok((groups, sources))
}

// Reserve the entire gap on the first missed day. If another project uses
// the last item, a later day must not be purchased across an unfunded gap.
fn reserve_stock(groups: &mut Groups, mut remaining: u64) {
    let mut cost = HashMap::<String, u64>::new();
    for (_, frozen, project) in groups.keys() {
        if *frozen {
            *cost.entry(project.clone()).or_default() += 1;
        }
    }
    let mut funded = HashMap::new();
    groups.retain(|(_, frozen, project), _| {
        if !frozen {
            return true;
        }
        *funded.entry(project.clone()).or_insert_with(|| {
            let needed = cost[project];
            if needed > remaining {
                return false;
            }
            remaining -= needed;
            true
        })
    });
}

fn last_global(state: &Value) -> Option<i64> {
    streak_summary(state["global_streak"].get("global_streaks")).0
}

pub(super) fn apply(
    db: &Connection,
    state: &mut Value,
    day: i64,
    now: &str,
    change: CalendarChange<'_>,
) -> Result<(), String> {
    let next =
        crate::game_writer::capture_streak_change(db, state, &date_from_days(day), now, change)?
            .ok_or("game_scope_mismatch")?;
    // Each subsequent action proves its parent against this exact row.
    db.execute(
        "UPDATE game_state SET payload_json=?1,updated_at=?2 WHERE id=1",
        params![next.to_string(), now],
    )
    .map_err(|e| e.to_string())?;
    *state = next;
    Ok(())
}

pub(crate) fn ready_calendar_account(db: &Connection) -> Result<Option<String>, String> {
    db.query_row(
        "SELECT account_id FROM cloud_game_migrations m WHERE owner_key='account' AND lifecycle='active'
         AND NOT EXISTS (SELECT 1 FROM cloud_game_migrations x WHERE x.account_id=m.account_id AND x.lifecycle<>'active')
         AND NOT EXISTS (SELECT 1 FROM cloud_game_blockers WHERE account_id=m.account_id)
         AND NOT EXISTS (SELECT 1 FROM cloud_game_events WHERE account_id=m.account_id AND state='waiting')",
        [],|r|r.get(0)).optional().map_err(|e|e.to_string())
}

pub(crate) fn settle_cloud_calendar(
    db: &Connection,
    state: &mut Value,
    day: &str,
    now: &str,
    game_mode: bool,
) -> Result<bool, String> {
    if !setting(db, "global_streak")? {
        return Ok(true);
    }
    let Some(account) = ready_calendar_account(db)? else {
        // Never settle a loss while a project may still supply a covered day.
        return Ok(false);
    };
    let today = date_days(day).ok_or("invalid_game_payload")?;
    let stock = if game_mode {
        freeze_count(&state["gamer"])
    } else {
        0
    };
    let global = crate::game_projection::streak_base(&state["global_streak"], true)?;
    let enabled = global["enabled"] == true;
    let loss = if enabled && global["history"][0].is_null() {
        global["lost_day"].as_str().and_then(date_days)
    } else {
        None
    };
    let (mut groups, sources) = collect(db, &account, today, stock, loss)?;
    reserve_stock(&mut groups, if enabled { stock } else { 0 });
    let mut deferred = BTreeSet::new();
    for ((date, frozen, project), mut targets) in groups {
        if !frozen && enabled && last_global(state).is_some_and(|last| last + 1 < date) {
            // A real, earlier gap must be resolved separately. Do not spend
            // an item on a series whose preceding credit is still pending.
            deferred.insert(project);
            continue;
        }
        if deferred.contains(&project) {
            continue;
        }
        targets.sort_by(|a, b| {
            a["stage_id"]
                .as_str()
                .unwrap_or("")
                .encode_utf16()
                .cmp(b["stage_id"].as_str().unwrap_or("").encode_utf16())
        });
        apply(
            db,
            state,
            date,
            now,
            CalendarChange::Project {
                project: &project,
                targets: &targets,
                frozen,
            },
        )?;
    }
    if let Some(last) = last_global(state) {
        if game_mode
            && enabled
            && last + 1 < today
            && (today - last - 1) as u64 <= freeze_count(&state["gamer"])
            && sources.range(last + 1..today).next().is_none()
        {
            for missed in last + 1..today {
                apply(db, state, missed, now, CalendarChange::GlobalFreeze)?;
            }
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn closed_series_only_allows_a_proven_gap_or_a_new_start() {
        for day in 18..=21 {
            assert!(already_settled(day, Some(23), true));
            assert!(already_settled(day, Some(23), false));
        }
        assert!(already_settled(22, Some(23), false));
        assert!(!already_settled(22, Some(23), true));
        assert!(!already_settled(23, Some(23), false));
        assert!(!already_settled(24, Some(23), true));
        assert!(!already_settled(18, None, true));
    }

    #[test]
    fn insufficient_stock_never_buys_only_the_last_day_of_a_gap() {
        let mut groups = Groups::new();
        for project in ["a", "b"] {
            for day in [1, 2] {
                groups.insert(
                    (day, true, project.to_owned()),
                    vec![json!({"stage_id":"s"})],
                );
            }
        }
        groups.insert((2, false, "b".into()), vec![json!({"stage_id":"earned"})]);
        reserve_stock(&mut groups, 3);
        assert!(groups.contains_key(&(1, true, "a".into())));
        assert!(groups.contains_key(&(2, true, "a".into())));
        assert!(groups.contains_key(&(2, false, "b".into())));
        assert_eq!(groups.len(), 3);
    }
}
