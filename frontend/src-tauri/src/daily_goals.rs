//! Desktop writing plans and streak views. Only standalone projects settle here.
mod cloud_calendar;
mod shared_days;
pub(crate) use cloud_calendar::{ready_calendar_account, settle_cloud_calendar};
pub(crate) use shared_days::{pending_global, settle_shared_days};
use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::streaks::{date_days, streak_summary};

pub(crate) fn local_project(db: &Connection, project_id: &str) -> Result<bool, String> {
    db.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM cloud_sync_project_bindings WHERE project_id=?1)",
        [project_id],
        |row| row.get(0),
    )
    .map_err(|error| error.to_string())
}

fn number(value: &Value, field: &str) -> f64 {
    value[field].as_f64().unwrap_or_default()
}

fn deadline(entity: &Value) -> Option<i64> {
    entity["deadline"].as_str().and_then(date_days)
}

pub(crate) fn has_own_plan(entity: &Value) -> bool {
    entity["infinite"] != true
        && (deadline(entity).is_some() || number(entity, "personal_goal") > 0.0)
}

// Desktop creates the built-in project's sources with their own streaks off.
// Only the standalone project can own their combined daily activity.
fn shared_activity_streak(project: &Value) -> bool {
    project["name"] == "Общий проект"
        && project["infinite"] == true
        && project["streak_enabled"] != false
}

// A pre-link overlay may still hold yesterday's series. Once the device
// earns a newer local day, use the project's own history for reads and writes.
fn local_overlay<'a>(entity: &Value, overlay: &'a Value) -> &'a Value {
    if shared_activity_streak(entity)
        && streak_summary(entity.get("streaks")).0 > streak_summary(overlay.get("streaks")).0
    {
        &Value::Null
    } else {
        overlay
    }
}

fn calendar_source(entity: &Value, parent: Option<&Value>) -> bool {
    if entity["streak_enabled"] == false
        || parent.is_some_and(|p| {
            p["stages_enabled"] == false || (p["streak_enabled"] != false && has_own_plan(p))
        })
    {
        return false;
    }
    has_own_plan(entity) || parent.is_some() || entity["stages_enabled"] != true
}

// Evaluate the missed writing days themselves. Newly enabling activity must
// not retroactively spend freezes, and a switch back keeps yesterday's rule.
fn calendar_end(
    entity: &Value,
    preferences: &crate::streak_preferences::Values,
    last: i64,
    today: i64,
) -> Option<i64> {
    let end = deadline(entity).unwrap_or(today).min(today);
    if has_own_plan(entity) {
        return Some(end);
    }
    let first = (last + 1).min(today);
    crate::streak_preferences::threshold(preferences, &crate::streaks::date_from_days(first))?;
    let change = preferences
        .get("streak_change_day")
        .and_then(Value::as_str)
        .and_then(date_days);
    if let Some(boundary) = change.filter(|day| first <= *day && *day < end) {
        if crate::streak_preferences::threshold(preferences, &crate::streaks::date_from_days(end))
            .is_none()
        {
            return Some(boundary);
        }
    }
    Some(end)
}

struct WritingDay<'a> {
    date: &'a str,
    utc_start: String,
    utc_end: String,
}

impl<'a> WritingDay<'a> {
    fn new(db: &Connection, date: &'a str) -> Result<Self, String> {
        let start = crate::streaks::start_day_time(db);
        let tomorrow =
            crate::streaks::date_from_days(date_days(date).expect("validated writing day") + 1);
        db.query_row(
            "SELECT strftime('%Y-%m-%dT%H:%M:%S',?1,'utc'), strftime('%Y-%m-%dT%H:%M:%S',?2,'utc')",
            params![format!("{date}T{start}"), format!("{tomorrow}T{start}")],
            |row| {
                Ok(Self {
                    date,
                    utc_start: row.get(0)?,
                    utc_end: row.get(1)?,
                })
            },
        )
        .map_err(|error| error.to_string())
    }

    fn contains(&self, entry: &Value) -> bool {
        if let Some(date) = entry["writing_day"].as_str() {
            return date == self.date;
        }
        let Some(timestamp) = entry["created_at"].as_str() else {
            return false;
        };
        // Old native entries have a UTC instant. Migrated legacy entries have
        // an already-adjusted local date and must not be shifted a second time.
        if timestamp.ends_with('Z') {
            return timestamp.get(..19).is_some_and(|time| {
                self.utc_start.as_str() <= time && time < self.utc_end.as_str()
            });
        }
        timestamp.get(..10) == Some(self.date)
    }
}

fn activity_symbols<'a>(entries: impl Iterator<Item = &'a Value>, unit: &str) -> f64 {
    let factor = crate::unit_factor(unit).unwrap_or(1.0);
    entries
        .map(|entry| {
            let delta = entry["added_symbols"]
                .as_f64()
                .unwrap_or_else(|| number(entry, "added") * factor);
            // Edited symbols already include the net change. Never add it twice.
            entry["edited_symbols"]
                .as_u64()
                .or_else(|| entry["progress_fact"]["edited_symbols"].as_u64())
                .map_or(delta.abs(), |edited| delta.abs().max(edited as f64))
        })
        .sum()
}

fn added_today(entity: &mut Value, day: &WritingDay<'_>, activity: bool) -> f64 {
    let entries = entity["progress_entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|entry| day.contains(entry));
    let unit = entity["unit"].as_str().unwrap_or("symbols");
    let activity = activity.then(|| activity_symbols(entries.clone(), unit));
    let added = sum_in_unit(entries, unit);
    if let Some(value) = activity {
        entity["activity_today"] = json!(value);
    }
    added
}

fn sum_in_unit<'a>(entries: impl Iterator<Item = &'a Value>, unit: &str) -> f64 {
    let factor = crate::unit_factor(unit).unwrap_or(1.0);
    entries
        .map(|entry| {
            entry["added_symbols"]
                .as_f64()
                .map_or_else(|| number(entry, "added"), |symbols| symbols / factor)
        })
        .sum()
}

fn project_goal(entity: &mut Value, day: &str, added: f64) {
    let today = date_days(day).expect("validated writing day");
    let total = number(entity, "total");
    let personal = number(entity, "personal_goal");
    let goal = entity["goal"].as_f64();
    let deadline = deadline(entity);
    let baseline = (total - added).max(0.0);
    // The migrated snapshot is also the anchor for subsequent days. Advancing
    // its target by the original rate carries missed volume into the next day.
    let anchor = entity["planning_date"]
        .as_str()
        .and_then(date_days)
        .filter(|date| *date <= today)
        .zip(entity["today_goal"].as_f64())
        .zip(
            entity["plan_daily_goal"]
                .as_f64()
                .filter(|rate| *rate > 0.0),
        );

    let plan = if matches!(entity["status"].as_str(), Some("активен" | "active"))
        && (deadline.is_some() || personal > 0.0)
    {
        let rate = anchor.map(|(_, rate)| rate).unwrap_or_else(|| {
            if personal > 0.0 {
                personal
            } else {
                let remaining = (goal.unwrap_or(total) - baseline).max(0.0);
                remaining / (deadline.unwrap_or(today) - today + 1).max(1) as f64
            }
        });
        let target = match (deadline, goal) {
            (Some(end), Some(goal)) if today >= end => goal,
            _ => {
                let target = anchor.map_or(baseline + rate, |((date, target), _)| {
                    target + (today - date) as f64 * rate
                });
                if deadline.is_some() {
                    target.min(goal.unwrap_or(target))
                } else {
                    target
                }
            }
        };
        Some((target, rate))
    } else {
        None
    };
    entity["planning_date"] = json!(day);
    entity["added_today"] = json!(added);
    entity["today_goal"] = json!(plan.map(|(target, _)| target));
    entity["plan_daily_goal"] = json!(plan.map(|(_, rate)| rate));
}

pub(crate) fn project(db: &Connection, entity: &mut Value, day: &str) -> Result<(), String> {
    // Project creation persists the planning anchor. Activity is computed
    // solely for a current view or a progress action, never a metadata field.
    project_for_day(entity, &WritingDay::new(db, day)?, false);
    Ok(())
}

fn project_for_day(entity: &mut Value, day: &WritingDay<'_>, activity: bool) {
    let added = added_today(entity, day, activity);
    let mut stages = StageTotals::default();
    for stage in entity["stages"].as_array_mut().into_iter().flatten() {
        let stage_added = added_today(stage, day, activity);
        project_goal(stage, day.date, stage_added);
        stages.include(stage);
    }
    project_parent(entity, day.date, added, &stages);
}

#[derive(Default)]
struct StageTotals {
    count: usize,
    added: f64,
    activity: f64,
    target: f64,
    rate: f64,
}

impl StageTotals {
    fn include(&mut self, stage: &Value) {
        self.count += 1;
        self.added += number(stage, "added_today");
        self.activity += number(stage, "activity_today");
        if stage["status"] != "в архиве" {
            self.target += stage["today_goal"]
                .as_f64()
                .unwrap_or_else(|| number(stage, "total"));
            self.rate += number(stage, "plan_daily_goal");
        }
    }
}

fn project_parent(entity: &mut Value, day: &str, added: f64, stages: &StageTotals) {
    if stages.count > 0 && entity.get("activity_today").is_some() {
        entity["activity_today"] = json!(stages.activity);
    }
    project_goal(
        entity,
        day,
        if stages.count == 0 {
            added
        } else {
            stages.added
        },
    );
    if matches!(entity["status"].as_str(), Some("активен" | "active"))
        && !has_own_plan(entity)
        && stages.rate > 0.0
    {
        entity["today_goal"] = json!(stages.target);
        entity["plan_daily_goal"] = json!(stages.rate);
    }
}

pub(crate) fn reset_if_changed(previous: &Value, next: &mut Value) {
    if [
        "deadline",
        "personal_goal",
        "goal",
        "infinite",
        "unit",
        "total",
    ]
    .iter()
    .any(|key| previous[*key] != next[*key])
    {
        next["planning_date"] = Value::Null;
    }
}

pub(crate) fn game_state(db: &Connection) -> Result<Value, String> {
    let raw: Option<String> = db
        .query_row(
            "SELECT payload_json FROM game_state WHERE id=1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    raw.map(|raw| serde_json::from_str(&raw).map_err(|error| error.to_string()))
        .transpose()
        .map(|state| state.unwrap_or(Value::Null))
}

fn overlay_streak(entity: &mut Value, fields: &Value, day: &str) {
    let Some(payload) = entity.as_object_mut() else {
        return;
    };
    let empty = serde_json::Map::new();
    let streak = fields.as_object().unwrap_or(&empty);
    let status = crate::streaks::canonical_local_status(streak, day, payload);
    for field in [
        "streaks",
        "max_streak",
        "last_streak_bonus",
        "last_streak_lost_date",
        "freezes",
    ] {
        if let Some(value) = streak.get(field) {
            payload.insert(field.into(), value.clone());
        }
    }
    let length = streak_summary(payload.get("streaks")).1;
    if length > 0 || !streak.is_empty() || payload.contains_key("streak_length") {
        let max = payload
            .get("max_streak")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        payload.insert("max_streak".into(), json!(max.max(length as u64)));
        payload.insert(
            "streak_length".into(),
            json!(crate::streaks::current_length(&status, length)),
        );
    }
    payload.insert("streak_status".into(), json!(status));
}

// Use the same read-only projection for command responses and the SQLite list.
// In particular, never persist a reconstructed streak in the Game ledger.
struct ProjectView<'a> {
    db: &'a Connection,
    state: Value,
    day: WritingDay<'a>,
    bindings: HashMap<String, String>,
    calendars: HashMap<String, crate::game_sync::FreezeHistory>,
}

impl<'a> ProjectView<'a> {
    fn new(db: &'a Connection, date: &'a str) -> Result<Self, String> {
        let mut query = db
            .prepare("SELECT project_id,account_id FROM cloud_sync_project_bindings")
            .map_err(|e| e.to_string())?;
        let bindings: HashMap<String, String> = query
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<_, _>>()
            .map_err(|e| e.to_string())?;
        let mut calendars = HashMap::new();
        for account in bindings.values() {
            if !calendars.contains_key(account) {
                match crate::game_sync::FreezeHistory::current(db, account) {
                    Ok(history) => {
                        calendars.insert(account.clone(), history);
                    }
                    Err(code) if code == "game_storage_error" => return Err(code),
                    Err(_) => continue,
                }
            }
        }
        Ok(Self {
            db,
            calendars,
            state: game_state(db)?,
            day: WritingDay::new(db, date)?,
            bindings,
        })
    }

    fn apply(
        &self,
        project_id: &str,
        stage_id: Option<&str>,
        entity: &mut Value,
        rows: Option<&[Value]>,
        stages: &StageTotals,
    ) -> Result<(), String> {
        let entries = rows
            .or_else(|| entity["progress_entries"].as_array().map(Vec::as_slice))
            .unwrap_or_default()
            .iter()
            .filter(|e| self.day.contains(e));
        let unit = entity["unit"].as_str().unwrap_or("symbols");
        let activity = activity_symbols(entries.clone(), unit);
        let key = match stage_id {
            Some(id) => format!("stage:{project_id}:{id}"),
            None => format!("project:{project_id}"),
        };
        let mut fields = &self.state["project_game_state"][&key];
        let display;
        let account = self.bindings.get(project_id);
        let added = if let Some(account) = account {
            // The portable plan has a deadline and a rate, but no anchor. An
            // old standalone anchor can belong to a different plan or device.
            let symbols = entries
                .map(|entry| {
                    entry["progress_fact"]["delta"]
                        .as_str()
                        .and_then(|v| crate::progress_codec::micros(v).ok())
                        .unwrap_or_else(|| (number(entry, "added_symbols") * 1e6).round() as i128)
                })
                .sum();
            let added = crate::progress_sync::display(symbols, unit)?;
            entity["planning_date"] = Value::Null;
            if let Some(heads) = crate::progress_sync::local_heads(self.db, project_id, stage_id)? {
                entity["progress_heads"] = json!(heads);
            }
            if let Some(history) = self.calendars.get(account) {
                display = match history.display(self.db, account, project_id, stage_id) {
                    Ok(view) => view,
                    Err(code) if code == "game_storage_error" => return Err(code),
                    // One unresolved history must not hide the rest of the library.
                    Err(_) => None,
                };
                if let Some(view) = &display {
                    fields = &view.fields;
                    view.plan.anchor(entity);
                }
            }
            added
        } else {
            sum_in_unit(entries, unit)
        };
        if stage_id.is_none() && shared_activity_streak(entity) {
            entity["shared_activity_streak"] = json!(account.is_none());
            if account.is_none() {
                fields = local_overlay(entity, fields);
            }
        }
        entity["activity_today"] = json!(activity);
        project_parent(entity, self.day.date, added, stages);
        overlay_streak(entity, fields, self.day.date);
        Ok(())
    }
}

pub(crate) fn project_view(
    db: &Connection,
    project_id: &str,
    entity: &mut Value,
) -> Result<(), String> {
    let date = crate::streaks::logical_writing_day(db)?;
    let view = ProjectView::new(db, &date)?;
    let mut totals = StageTotals::default();
    for stage in entity["stages"].as_array_mut().into_iter().flatten() {
        let id = stage["id"]
            .as_str()
            .ok_or("progress_scope_mismatch")?
            .to_owned();
        view.apply(project_id, Some(&id), stage, None, &StageTotals::default())?;
        totals.include(stage);
    }
    view.apply(project_id, None, entity, None, &totals)
}

pub(crate) fn project_rows(
    db: &Connection,
    projects: &mut [crate::SqliteEntityRow],
    stages: &mut [crate::SqliteEntityRow],
    progress: &[crate::SqliteProgressRow],
) -> Result<(), String> {
    let date = crate::streaks::logical_writing_day(db)?;
    let view = ProjectView::new(db, &date)?;
    let mut entries = HashMap::<(&str, Option<&str>), Vec<Value>>::new();
    for entry in progress {
        let mut value = serde_json::from_str::<Value>(&entry.payload_json)
            .ok()
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        value["added_symbols"] = json!(entry.added_symbols.or(value["added_symbols"].as_f64()));
        value["created_at"] = json!(entry.created_at.as_deref().or(value["created_at"].as_str()));
        if view.day.contains(&value) {
            entries
                .entry((&entry.project_id, entry.stage_id.as_deref()))
                .or_default()
                .push(value);
        }
    }
    let mut totals = HashMap::<&str, StageTotals>::new();
    let empty_totals = StageTotals::default();
    for row in stages {
        let Some(parent) = row.project_id.as_deref() else {
            continue;
        };
        let mut stage: Value =
            serde_json::from_str(&row.payload_json).map_err(|e| e.to_string())?;
        let today = entries.remove(&(parent, Some(&row.id))).unwrap_or_default();
        view.apply(
            parent,
            Some(&row.id),
            &mut stage,
            Some(&today),
            &empty_totals,
        )?;
        totals.entry(parent).or_default().include(&stage);
        row.payload_json = stage.to_string();
    }
    for row in projects {
        let mut project: Value =
            serde_json::from_str(&row.payload_json).map_err(|e| e.to_string())?;
        let today = entries.remove(&(&row.id, None)).unwrap_or_default();
        view.apply(
            &row.id,
            None,
            &mut project,
            Some(&today),
            totals.get(row.id.as_str()).unwrap_or(&empty_totals),
        )?;
        row.payload_json = project.to_string();
    }
    Ok(())
}

pub(crate) fn record_from_storage(
    db: &Connection,
    project_id: &str,
    stage_id: Option<&str>,
    day: &str,
    now: &str,
    delta: f64,
) -> Result<Vec<crate::game::ProgressReward>, String> {
    // The transaction has already updated the entity, its entries and, for a
    // stage write, the parent's aggregate. Read that snapshot before commit.
    let raw: String = db
        .query_row(
            "SELECT payload_json FROM projects WHERE id=?1",
            [project_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let mut payload: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    project_for_day(&mut payload, &WritingDay::new(db, day)?, true);
    record(db, &payload, project_id, stage_id, day, now, delta)
}

// Only the portion of the daily rate still due at the start of the day
// qualifies. A backlog never increases the award, and an advance covering
// the whole day cannot be paid out by deleting and retyping text.
fn goal_reward_symbols(entity: &Value, delta: f64) -> Option<f64> {
    deadline(entity)?;
    let factor = crate::unit_factor(entity["unit"].as_str().unwrap_or("symbols"))?;
    let goal = number(entity, "today_goal");
    let total = number(entity, "total");
    let due = goal - (total - number(entity, "added_today")).max(0.0);
    let rate = number(entity, "plan_daily_goal");
    (delta > 0.0 && total - delta / factor + 1e-9 < goal && due > 1e-9 && rate > 0.0)
        .then_some(rate.min(due) * factor)
}

fn store_plan(db: &Connection, table: &str, id: &str, entity: &Value) -> Result<(), String> {
    db.execute(
        &format!("UPDATE {table} SET payload_json=json_set(payload_json,'$.planning_date',json(?1),'$.today_goal',json(?2),'$.plan_daily_goal',json(?3)) WHERE id=?4 AND (json_extract(payload_json,'$.planning_date') IS NULL OR json_extract(payload_json,'$.plan_daily_goal') IS NULL OR json_extract(payload_json,'$.plan_daily_goal') <= 0)"),
        params![entity["planning_date"].to_string(), entity["today_goal"].to_string(), entity["plan_daily_goal"].to_string(), id],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

fn record(
    db: &Connection,
    project: &Value,
    project_id: &str,
    stage_id: Option<&str>,
    day: &str,
    now: &str,
    delta: f64,
) -> Result<Vec<crate::game::ProgressReward>, String> {
    let mut rewards = Vec::new();
    // An aggregate of stage plans is not a plan anchor for the parent.
    if stage_id.is_none() || has_own_plan(project) {
        store_plan(db, "projects", project_id, project)?;
    }
    let stage = stage_id.and_then(|id| {
        project["stages"]
            .as_array()?
            .iter()
            .find(|stage| stage["id"] == id)
    });
    if let (Some(id), Some(stage)) = (stage_id, stage) {
        store_plan(db, "stages", id, stage)?;
    }

    if !setting(db, "global_streak")? {
        return Ok(rewards);
    }
    let threshold = crate::streak_preferences::effective(db, day)?;
    if delta <= 0.0 && threshold.is_none() {
        return Ok(rewards);
    }
    let mut state = game_state(db)?;
    if state.is_null() {
        return Ok(rewards);
    }
    let before = state.clone();
    let portable_account = portable_account(db)?;
    let game_mode = !portable_account && setting(db, "game_mode")?;
    if !portable_account {
        refresh_freezes(db, &mut state, day)?;
    }
    let rates = game_mode
        .then(|| crate::game::RewardRates::current(db, &state["gamer"]))
        .transpose()?;
    let mut global = global_fields(&state);
    // Exactly one owner can advance for an entry, including activity-only
    // actions. A project's cumulative target combines all of its stages.
    let project_owns_streak = (has_own_plan(project) && project["streak_enabled"] != false)
        || (threshold.is_some() && stage.is_some() && shared_activity_streak(project));
    let (key, entity) = match stage_id {
        Some(id) if !project_owns_streak => (
            format!("stage:{project_id}:{id}"),
            stage.ok_or("progress_scope_mismatch")?,
        ),
        _ => (format!("project:{project_id}"), project),
    };
    let goal_met = delta > 0.0
        && has_own_plan(entity)
        && deadline(entity).is_none_or(|end| date_days(day).is_some_and(|today| today <= end))
        && entity["today_goal"]
            .as_f64()
            .is_some_and(|target| target > 0.0 && number(entity, "total") + 1e-9 >= target);
    let active =
        threshold.is_some_and(|minimum| number(entity, "activity_today") + 1e-9 >= minimum as f64);
    let mut completed = false;
    if matches!(entity["status"].as_str(), Some("активен" | "active"))
        && entity["streak_enabled"] != false
        && (goal_met || active)
    {
        let mut fields = local_overlay(entity, &state["project_game_state"][&key]).clone();
        if fields.is_null() {
            fields = json!({});
        }
        for field in [
            "streaks",
            "max_streak",
            "last_streak_bonus",
            "streak_status",
            "last_streak_lost_date",
            "last_streak_lose_len",
            "freezes",
        ] {
            if fields[field].is_null() && !entity[field].is_null() {
                fields[field] = entity[field].clone();
            }
        }
        if fields["streak_status"] == "Off" && entity["streak_enabled"] == true {
            fields["streak_status"] = json!("No");
        }
        if fields["streak_status"] != "Off" {
            if let (Some((length, lost)), Some(rates)) =
                (complete(&mut fields, false, day), rates.as_ref())
            {
                rewards.extend(crate::game::award_desktop_streak(
                    rates,
                    &mut state["gamer"],
                    &mut fields,
                    &format!("local:{key}"),
                    day,
                    length,
                    lost,
                ));
            }
            if let Some(symbols) =
                goal_reward_symbols(entity, delta).filter(|_| !portable_account && goal_met)
            {
                rewards.extend(crate::game::award_desktop_daily_goal(
                    rates.as_ref(),
                    &mut state["gamer"],
                    &key,
                    day,
                    symbols,
                ));
            }
            completed = streak_summary(fields.get("streaks")).0 == date_days(day);
            if completed
                && portable_account
                && project_owns_streak
                && shared_activity_streak(project)
                && local_project(db, project_id)?
            {
                shared_days::record(db, project_id, &fields, day, now)?;
                return Ok(rewards);
            }
            state["project_game_state"][&key] = fields;
        }
    }

    if completed && !portable_account {
        if game_mode {
            let last = streak_summary(global.get("global_streaks")).0;
            if last
                .zip(date_days(day))
                .is_some_and(|(last, today)| today - last >= 2)
            {
                state["global_streak"] = global;
                crate::game::apply_desktop_global_loss(&mut state, day, now)?;
                global = state["global_streak"].clone();
            }
        }
        if let Some((length, lost)) = complete(&mut global, true, day) {
            if let Some(rates) = rates.as_ref() {
                rewards.extend(crate::game::award_desktop_streak(
                    rates,
                    &mut state["gamer"],
                    &mut global,
                    "global",
                    day,
                    length,
                    lost,
                ));
            }
        }
        state["global_streak"] = global;
    }
    if state != before {
        db.execute(
            "UPDATE game_state SET payload_json=?1,updated_at=?2 WHERE id=1",
            params![state.to_string(), now],
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(rewards)
}

pub(crate) fn global_fields(state: &Value) -> Value {
    if state["global_streak"].is_object() {
        return state["global_streak"].clone();
    }
    let mut fields = json!({});
    for key in [
        "global_streaks",
        "max_global_streak",
        "global_streak_status",
        "last_global_streak_bonus",
        "last_global_streak_lost_date",
        "last_global_streak_lose_len",
    ] {
        if let Some(value) = state["game"].get(key) {
            fields[key] = value.clone();
        }
    }
    fields
}

pub(crate) fn portable_account(db: &Connection) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM cloud_game_migrations WHERE owner_key='account')",
        [],
        |row| row.get(0),
    )
    .map_err(|error| error.to_string())
}

mod calendar;
pub(crate) use calendar::refresh_freezes;

fn freeze_count(gamer: &Value) -> u64 {
    let items = &gamer["items"]["Предметы"];
    items["Заморозка"]
        .as_u64()
        .unwrap_or(0)
        .max(items["❄️Заморозка"].as_u64().unwrap_or(0))
}

pub(crate) fn setting(db: &Connection, key: &str) -> Result<bool, String> {
    db.query_row(
        "SELECT value_json FROM settings WHERE key=?1",
        [key],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map(|value| value.as_deref() == Some("true"))
    .map_err(|error| error.to_string())
}

pub(crate) fn complete(fields: &mut Value, global: bool, day: &str) -> Option<(usize, usize)> {
    let [history, maximum, status, lost_date, lost_length] = if global {
        [
            "global_streaks",
            "max_global_streak",
            "global_streak_status",
            "last_global_streak_lost_date",
            "last_global_streak_lose_len",
        ]
    } else {
        [
            "streaks",
            "max_streak",
            "streak_status",
            "last_streak_lost_date",
            "last_streak_lose_len",
        ]
    };
    let today = date_days(day)?;
    let (last, length, _) = streak_summary(fields.get(history));
    if last.is_some_and(|last| last >= today) {
        return None;
    }
    let continuing = last == Some(today - 1);
    let lost = if last.is_some() && !continuing {
        length
    } else if crate::streaks::streak_date_days(&fields[lost_date]) == Some(today) {
        fields[lost_length].as_u64().unwrap_or(0) as usize
    } else {
        0
    };
    if !continuing {
        fields[history] = json!([]);
    }
    fields[history]
        .as_array_mut()?
        .push(json!({"__type__":"date","value":day}));
    let next_length = if continuing { length + 1 } else { 1 };
    fields[maximum] = json!(fields[maximum]
        .as_u64()
        .unwrap_or(0)
        .max(length.max(next_length) as u64));
    fields[status] = json!(if continuing {
        "Go".to_owned()
    } else if lost > 0 && last.is_none_or(|date| date + 2 == today) {
        format!("Lose {lost} Start")
    } else {
        "Start".to_owned()
    });
    fields[lost_date] = Value::Null;
    fields[lost_length] = json!(0);
    Some((next_length, lost))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn daily_goal_prices_only_the_due_part_of_the_rate_in_symbols() {
        let mut entity = json!({"unit":"A4","deadline":"2027-01-31","plan_daily_goal":2,
            "today_goal":10,"total":11,"added_today":6});
        // A backlog, a partial advance, and an advance covering the whole day.
        assert_eq!(goal_reward_symbols(&entity, 10800.0), Some(3600.0));
        entity["added_today"] = json!(2);
        assert_eq!(goal_reward_symbols(&entity, 3600.0), Some(1800.0));
        entity["added_today"] = json!(1);
        assert_eq!(goal_reward_symbols(&entity, 3600.0), None);
        entity["added_today"] = json!(3);
        assert_eq!(goal_reward_symbols(&entity, 1800.0), None);
        entity["deadline"] = Value::Null;
        assert_eq!(goal_reward_symbols(&entity, 5400.0), None);
    }

    #[test]
    fn stage_activity_uses_absolute_changes_and_explicit_edits_once() {
        let db = Connection::open_in_memory().unwrap();
        let mut project = json!({"status":"активен","unit":"A4","stages":[
            {"unit":"A4","progress_entries":[
                {"writing_day":"2027-01-02","added":1},
                {"writing_day":"2027-01-02","added_symbols":-1800.0,"edited_symbols":1825},
                {"writing_day":"2027-01-01","added_symbols":3000.0}]},
            {"unit":"A4","progress_entries":[
                {"writing_day":"2027-01-02","added_symbols":0.0,"edited_symbols":200}]}]});
        project_for_day(
            &mut project,
            &WritingDay::new(&db, "2027-01-02").unwrap(),
            true,
        );
        assert_eq!(project["added_today"], 0.0);
        assert_eq!(project["activity_today"], 3825.0);
        assert_eq!(project["stages"][0]["activity_today"], 3625.0);
        assert_eq!(project["stages"][1]["activity_today"], 200.0);
    }

    #[test]
    fn streak_local_loss_expires_even_when_old_entries_remain_until_completion() {
        let mut fields = json!({"streaks":["2026-10-01","freeze"],"streak_status":"Freeze"});
        let mut entity = json!({"streak_enabled":true,"max_streak":8});
        overlay_streak(&mut entity, &fields, "2026-10-04");
        assert_eq!(entity["streak_status"], "Lose 2");
        assert_eq!(entity["streak_length"], 0);
        overlay_streak(&mut entity, &fields, "2026-10-05");
        assert_eq!(entity["streak_status"], "No");
        assert_eq!(entity["streak_length"], 0);
        assert_eq!(entity["max_streak"], 8);
        assert_eq!(complete(&mut fields, false, "2026-10-05"), Some((1, 2)));
        overlay_streak(&mut entity, &fields, "2026-10-05");
        assert_eq!(entity["streak_status"], "Start");
        assert_eq!(entity["streak_length"], 1);
        overlay_streak(&mut entity, &fields, "2026-10-06");
        assert_eq!(entity["streak_status"], "Active");
        assert_eq!(entity["streak_length"], 1);
    }

    #[test]
    fn legacy_timestamps_and_explicit_writing_days_use_the_correct_boundary() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE settings(key TEXT PRIMARY KEY,value_json TEXT);
            INSERT INTO settings VALUES('start_day_time','\"04:00:00\"');",
        )
        .unwrap();
        let day = WritingDay::new(&db, "2026-09-20").unwrap();
        assert!(day.contains(&json!({"created_at":format!("{}.001Z", day.utc_start)})));
        assert!(!day.contains(&json!({"created_at":format!("{}Z", day.utc_end)})));
        assert!(day.contains(&json!({"created_at":"2026-09-20T02:00:00"})));
        assert!(
            !day.contains(&json!({"created_at":"2026-09-20T02:00:00","writing_day":"2026-09-19"}))
        );

        let previous_second: String = db
            .query_row(
                "SELECT strftime('%Y-%m-%dT%H:%M:%SZ',?1,'-1 second')",
                [&day.utc_start],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!day.contains(&json!({"created_at":previous_second})));
        assert_eq!(
            crate::streaks::logical_writing_day_at(&db, &previous_second).unwrap(),
            "2026-09-19"
        );
        assert_eq!(
            crate::streaks::logical_writing_day_at(&db, &day.utc_start).unwrap(),
            day.date
        );
    }

    #[test]
    fn deadline_only_plan_keeps_its_original_rate_after_a_missed_day() {
        let db = Connection::open_in_memory().unwrap();
        let mut stage = json!({"unit":"symbols","status":"активен","total":10,"goal":100,"deadline":"2026-09-22"});
        project(&db, &mut stage, "2026-09-20").unwrap();
        assert_eq!(stage["plan_daily_goal"], 30.0);
        assert_eq!(stage["today_goal"], 40.0);
        project(&db, &mut stage, "2026-09-21").unwrap();
        assert_eq!(stage["plan_daily_goal"], 30.0);
        assert_eq!(stage["today_goal"], 70.0);
        project(&db, &mut stage, "2026-09-22").unwrap();
        assert_eq!(stage["today_goal"], 100.0);
    }
}
