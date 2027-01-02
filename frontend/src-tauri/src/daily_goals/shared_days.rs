//! An unsynced «Общий проект» owns its series on this device. Only the day
//! it earned belongs to the portable account. Retain the day across an
//! interrupted account migration or a pending local reward reconciliation.
use super::*;
use crate::{game, game_projection, game_sync, game_writer};

struct Day {
    id: String,
    date: String,
    at: String,
    rewards: bool,
    offset: i64,
    retry_later: bool,
}

fn pending(db: &Connection, today: &str) -> Result<Vec<Day>, String> {
    let mut q = db
        .prepare_cached(
            "SELECT d.event_id,d.effective_date,d.created_at,
                json_extract(d.context_json,'$.rewards'),json_extract(d.context_json,'$.offset'),
                COALESCE(datetime(d.failed_at,'+30 seconds') > datetime('now'),0)
         FROM domain_events d JOIN cloud_game_migrations m
           ON m.account_id=json_extract(d.context_json,'$.account') AND m.owner_key='account'
         WHERE d.consumer='account_streak' AND d.status='pending' AND d.processed_at IS NULL
           AND d.event_type='LocalActivityDay' AND d.effective_date<=?1
         ORDER BY d.effective_date",
        )
        .map_err(|e| e.to_string())?;
    let rows = q
        .query_map([today], |r| {
            Ok(Day {
                id: r.get(0)?,
                date: r.get(1)?,
                at: r.get(2)?,
                rewards: r.get(3)?,
                offset: r.get(4)?,
                retry_later: r.get(5)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<_>>()
        .map_err(|e| e.to_string())
}

pub(super) fn record(
    db: &Connection,
    project: &str,
    fields: &Value,
    day: &str,
    now: &str,
) -> Result<(), String> {
    // This project never travels with the account. Store its own series
    // alongside its totals even when another project already won the day.
    // Updating project_game_state alone would block the account writer.
    db.execute(
        "UPDATE projects SET payload_json=json_set(payload_json,
            '$.streaks',json_extract(?1,'$.streaks'),
            '$.max_streak',json_extract(?1,'$.max_streak'),
            '$.streak_status',json_extract(?1,'$.streak_status'),
            '$.last_streak_lost_date',NULL,'$.last_streak_lose_len',0)
         WHERE id=?2",
        params![fields.to_string(), project],
    )
    .map_err(|e| e.to_string())?;
    let account: String = db
        .query_row(
            "SELECT account_id FROM cloud_game_migrations WHERE owner_key='account'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let clock = game::GameApplicationService::configured_now(db);
    let at = match clock {
        Some(local) => format!("{}.000000Z", local.get(..19).ok_or("invalid_game_payload")?),
        None => crate::document_sync::timestamp(now).map_err(|_| "invalid_game_payload")?,
    };
    let context = json!({"account":account, "rewards":game::GameApplicationService::enabled(db), "offset":game::reward_offset(db,&at)?});
    let id = format!("local-activity-day:{account}:{day}");
    db.execute(
        "INSERT INTO domain_events(event_id,event_type,consumer,project_id,effective_date,context_json,created_at)
         VALUES(?1,'LocalActivityDay','account_streak',?2,?3,?4,?5)
         ON CONFLICT(event_id) DO NOTHING",
        params![id,project,day,context.to_string(),at]
    ).map_err(|e|e.to_string())?;
    settle_shared_days(db, day).map(|_| ())
}

fn settle(db: &Connection, day: &Day) -> Result<(), String> {
    game::refresh_global_loss_with_mode(db, &day.date, &day.at, day.rewards)?;
    let mut state = game_state(db)?;
    let global = game_projection::streak_base(&state["global_streak"], true)?;
    if game_sync::local_day_due(&global, &day.date) {
        let change = game_writer::CalendarChange::LocalActivity {
            rewards: day.rewards,
            offset: day.offset,
        };
        let date = date_days(&day.date).ok_or("invalid_game_payload")?;
        cloud_calendar::apply(db, &mut state, date, &day.at, change)?;
    }
    db.execute(
        "UPDATE domain_events SET status='processed',processed_at=strftime('%Y-%m-%dT%H:%M:%SZ','now'),
            last_error=NULL,failed_at=NULL WHERE event_id=?1",
        [&day.id],
    ).map_err(|e|e.to_string())?;
    Ok(())
}

// Settle oldest first. Do not spend a freeze or record a loss for a later
// day while an earlier credit is waiting for its authenticated parents.
pub(crate) fn settle_shared_days(db: &Connection, today: &str) -> Result<bool, String> {
    let days = pending(db, today)?;
    if days.is_empty() || !setting(db, "global_streak")? {
        return Ok(true);
    }
    if ready_calendar_account(db)?.is_none() {
        return Ok(false);
    }
    for day in days {
        if day.retry_later {
            return Ok(false);
        }
        db.execute_batch("SAVEPOINT local_activity_day")
            .map_err(|e| e.to_string())?;
        let result = settle(db, &day);
        if result.is_err() {
            db.execute_batch("ROLLBACK TO local_activity_day")
                .map_err(|e| e.to_string())?;
        }
        db.execute_batch("RELEASE local_activity_day")
            .map_err(|e| e.to_string())?;
        if let Err(code) = result {
            // Profile conflicts are recoverable independently of the local
            // progress transaction. Never mask a storage failure.
            if !matches!(
                code.as_str(),
                "game_scope_mismatch"
                    | "game_noncommutative_conflict"
                    | "game_legacy_local_conflict"
                    | "game_parent_unknown"
                    | "game_legacy_extension_unsupported"
            ) {
                return Err(code);
            }
            db.execute(
                "UPDATE domain_events SET attempt_count=attempt_count+1,last_error=?1,
                    failed_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE event_id=?2",
                params![code, day.id],
            )
            .map_err(|e| e.to_string())?;
            return Ok(false);
        }
    }
    Ok(true)
}

// Local credit remains visible while the account writer waits. Do not touch
// account balances, spend inventory or issue a second forecast in this view.
pub(crate) fn pending_global(
    db: &Connection,
    confirmed: &Value,
    today: &str,
) -> Result<Option<Value>, String> {
    let mut fields = if confirmed.is_null() {
        json!({})
    } else {
        confirmed.clone()
    };
    if !fields.is_object() || fields["global_streak_status"] == "Off" {
        return Ok(None);
    }
    let mut changed = false;
    for day in pending(db, today)? {
        // The account can still be waiting for migration of older fields.
        // Use the display reader here, keeping strict validation for settle().
        let date = date_days(&day.date);
        if crate::streaks::streak_date_days(&fields["last_global_streak_bonus"]) < date
            && crate::streaks::streak_date_days(&fields["last_global_streak_lost_date"]) <= date
        {
            changed |= complete(&mut fields, true, &day.date).is_some();
        }
    }
    Ok(changed.then_some(fields))
}
