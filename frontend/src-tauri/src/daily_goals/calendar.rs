//! Catch up standalone streaks without synthesizing Progress or Game rewards.
use super::*;
use crate::streaks::{date_from_days, start_day_time};
use std::collections::{BTreeMap, HashSet};

const MAX_GAP: i64 = 10_000;

// Progress is signed. Undo later edits (including deletions) instead of
// testing every historical target against the current manuscript size.
fn changes(
    db: &Connection,
    project: &str,
    stage: Option<&str>,
    entity: &Value,
    start_time: &str,
) -> Result<HashMap<i64, f64>, String> {
    let factor = crate::unit_factor(entity["unit"].as_str().unwrap_or("symbols")).unwrap_or(1.0);
    let aggregate = stage.is_none() && entity["stages_enabled"] == true;
    // Explicit writing dates survive a timezone change. Only native UTC
    // instants still need conversion; legacy local dates are already adjusted.
    let mut query = db
        .prepare_cached(
            "WITH entries AS (
             SELECT json_extract(payload_json,'$.writing_day') AS day,
                    COALESCE(created_at,json_extract(payload_json,'$.created_at')) AS stamp,
                    COALESCE(added_symbols,json_extract(payload_json,'$.added_symbols')) AS symbols,
                    json_extract(payload_json,'$.added') AS added
             FROM progress_entries WHERE project_id=?1 AND
                ((?3 AND stage_id IS NOT NULL) OR (NOT ?3 AND stage_id IS ?2))
         )
         SELECT COALESCE(day, CASE WHEN stamp GLOB '*Z'
                THEN date(substr(stamp,1,19),'localtime','-'||?4) ELSE substr(stamp,1,10) END),
                SUM(COALESCE(symbols/?5, added, 0.0))
         FROM entries GROUP BY 1",
        )
        .map_err(|e| e.to_string())?;
    let rows = query
        .query_map(
            params![project, stage, aggregate, start_time, factor],
            |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, f64>(1)?)),
        )
        .map_err(|e| e.to_string())?;
    let mut totals = HashMap::new();
    for row in rows {
        let (date, delta) = row.map_err(|e| e.to_string())?;
        if let Some(day) = date.as_deref().and_then(date_days) {
            totals.insert(day, delta);
        }
    }
    Ok(totals)
}

// A saved anchor is required to prove a day. Editing the settings clears
// planning_date, so today's new plan cannot retroactively credit old days.
fn earned_days(
    db: &Connection,
    project: &str,
    stage: Option<&str>,
    entity: &Value,
    last: i64,
    today: i64,
    start_time: &str,
) -> Result<HashSet<i64>, String> {
    let mut earned = HashSet::new();
    let Some(anchor) = entity["planning_date"].as_str().and_then(date_days) else {
        return Ok(earned);
    };
    if anchor > today
        || entity["today_goal"].as_f64().is_none()
        || number(entity, "plan_daily_goal") <= 0.0
    {
        return Ok(earned);
    }
    let changes = changes(db, project, stage, entity, start_time)?;
    // The writer calls us after inserting today's entry. Leave that entry
    // and its reward to record(); only work already done can cover today.
    let mut total = number(entity, "total")
        - changes
            .iter()
            .filter(|(d, _)| **d >= today)
            .map(|(_, n)| n)
            .sum::<f64>();
    for day in ((last + 1).max(anchor)..=today).rev() {
        if day < today - 1 {
            total -= changes.get(&(day + 1)).copied().unwrap_or_default();
        }
        let mut plan = entity.clone();
        project_goal(&mut plan, &date_from_days(day), 0.0);
        let target = number(&plan, "today_goal");
        if target > 0.0
            && total + 1e-9 >= target
            && (day != today || number(entity, "total") + 1e-9 >= target)
        {
            earned.insert(day);
        }
    }
    Ok(earned)
}

fn freeze(fields: &mut Value, global: bool) {
    let (history, maximum, status) = if global {
        (
            "global_streaks",
            "max_global_streak",
            "global_streak_status",
        )
    } else {
        ("streaks", "max_streak", "streak_status")
    };
    let Some(entries) = fields[history].as_array_mut() else {
        return;
    };
    entries.push(json!("freeze"));
    let length = entries.len() as u64;
    fields[maximum] = json!(fields[maximum].as_u64().unwrap_or(0).max(length));
    fields[status] = json!("Freeze");
    if !global {
        fields["freezes"] = json!(fields["freezes"].as_u64().unwrap_or(0) + 1);
    }
}

// A shorter global series can recover the history of a live primary source.
// Copy only dates, never that source's reward marker or personal record.
fn inherit_history(global: &mut Value, history: &Value, today: i64) -> bool {
    let (Some(last), length, frozen) = streak_summary(Some(history)) else {
        return false;
    };
    if last < today - 1
        || last > today
        || (last == today && frozen)
        || global["global_streak_status"] == "Off"
    {
        return false;
    }
    let (current, count, protected) = streak_summary(global.get("global_streaks"));
    if count >= length || current.is_some_and(|date| date > today || (date == today && protected)) {
        return false;
    }
    let mut dates = history.clone();
    let mut length = length;
    let credited = current == Some(today) || last == today;
    if current == Some(today) && last < today {
        let Some(entries) = dates.as_array_mut() else {
            return false;
        };
        entries.push(json!({"__type__":"date","value":date_from_days(today)}));
        length += 1;
    }
    global["global_streaks"] = dates;
    global["max_global_streak"] =
        json!(length.max(global["max_global_streak"].as_u64().unwrap_or_default() as usize));
    global["global_streak_status"] = json!(match (credited, length) {
        (false, _) => "Active",
        (true, 1) => "Start",
        _ => "Go",
    });
    global["last_global_streak_lost_date"] = Value::Null;
    global["last_global_streak_lose_len"] = json!(0);
    true
}

pub(crate) fn refresh_freezes(
    db: &Connection,
    state: &mut Value,
    day: &str,
) -> Result<bool, String> {
    if !setting(db, "global_streak")? || portable_account(db)? {
        return Ok(false);
    }
    let today = date_days(day).ok_or("invalid_game_payload")?;
    let preferences = crate::streak_preferences::read(db)?;
    let start_time = start_day_time(db);
    let mut global = global_fields(state);
    let mut global_days = BTreeMap::<i64, bool>::new();
    let mut unprotected = HashSet::new();
    let count = if setting(db, "game_mode")? {
        freeze_count(&state["gamer"])
    } else {
        0
    };
    let mut left = count;
    let mut paid = HashSet::new();
    let mut changed = false;
    // Independent stage streaks share a single expense per project/day.
    let mut query = db
        .prepare(
            "SELECT p.id,NULL,json_remove(p.payload_json,'$.stages','$.progress_entries'),NULL
         FROM projects p WHERE p.status IN ('активен','active')
           AND NOT EXISTS(SELECT 1 FROM cloud_sync_project_bindings b WHERE b.project_id=p.id)
         UNION ALL
         SELECT p.id,s.id,json_remove(s.payload_json,'$.progress_entries'),
                json_remove(p.payload_json,'$.stages','$.progress_entries')
         FROM stages s JOIN projects p ON p.id=s.project_id
         WHERE p.status IN ('активен','active') AND s.status IN ('активен','active')
           AND NOT EXISTS(SELECT 1 FROM cloud_sync_project_bindings b WHERE b.project_id=p.id)
         ORDER BY 1,2",
        )
        .map_err(|e| e.to_string())?;
    let rows = query
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (project, stage, raw, parent) = row.map_err(|e| e.to_string())?;
        let key = stage.as_ref().map_or_else(
            || format!("project:{project}"),
            |s| format!("stage:{project}:{s}"),
        );
        let entity: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        let parent = parent
            .as_deref()
            .map(serde_json::from_str::<Value>)
            .transpose()
            .map_err(|e| e.to_string())?;
        let fields = local_overlay(&entity, &state["project_game_state"][&key]);
        let history = fields.get("streaks").unwrap_or(&entity["streaks"]);
        let Some(last) = streak_summary(Some(history)).0 else {
            continue;
        };
        if fields["streak_status"] == "Off" || today - last > MAX_GAP {
            continue;
        }
        // Resolve ownership on the first day to settle, even if the user
        // has since switched back to goal mode.
        let shared = shared_activity_streak(parent.as_ref().unwrap_or(&entity))
            && crate::streak_preferences::threshold(
                &preferences,
                &date_from_days((last + 1).min(today)),
            )
            .is_some();
        let owns_streak = if shared {
            stage.is_none()
        } else {
            calendar_source(&entity, parent.as_ref())
        };
        if !owns_streak {
            continue;
        }
        let Some(end) = calendar_end(&entity, &preferences, last, today) else {
            continue;
        };
        if inherit_history(&mut global, history, today) {
            changed = true;
        }
        if last >= end {
            continue;
        }
        let earned = if has_own_plan(&entity) {
            earned_days(
                db,
                &project,
                stage.as_deref(),
                &entity,
                last,
                today,
                &start_time,
            )?
        } else {
            HashSet::new()
        };
        let due = last + 1..=end.min(today - 1);
        let missing: Vec<_> = due
            .filter(|d| !earned.contains(d))
            .map(|d| (project.clone(), d))
            .collect();
        let cost = missing.iter().filter(|key| !paid.contains(*key)).count() as u64;
        let cover = entity["auto_freeze"] != false && cost <= left;
        if cover {
            left -= cost;
            paid.extend(missing);
        }
        if fields["streaks"].is_null() {
            state["project_game_state"][&key]["streaks"] = history.clone();
            changed = true;
        }
        let fields = &mut state["project_game_state"][&key];
        for date in last + 1..=end {
            if earned.contains(&date) {
                complete(fields, false, &date_from_days(date));
                global_days.insert(date, true);
            } else if date == today {
                break;
            } else if cover {
                freeze(fields, false);
                global_days.entry(date).or_insert(false);
            } else {
                // A disabled or unaffordable source must not spend the same
                // item indirectly through the standalone global fallback.
                unprotected.insert(date);
                break;
            }
            changed = true;
        }
    }

    // Only fill a global gap when it can be covered in full. An unpaid gap
    // must reach the ordinary loss path before a new series can start.
    let last = streak_summary(global.get("global_streaks")).0;
    let first = last.map(|day| day + 1).or_else(|| {
        global_days
            .iter()
            .find_map(|(&d, &earned)| earned.then_some(d))
    });
    if let Some(first) =
        first.filter(|d| today - *d <= MAX_GAP && global["global_streak_status"] != "Off")
    {
        let missing: Vec<_> = (first..today)
            .filter(|d| !global_days.contains_key(d))
            .collect();
        let cover =
            missing.len() as u64 <= left && missing.iter().all(|d| !unprotected.contains(d));
        let mut updated = false;
        for date in first..=today {
            match global_days.get(&date) {
                Some(true) => {
                    complete(&mut global, true, &date_from_days(date));
                }
                Some(false) => freeze(&mut global, true),
                None if date < today && cover => {
                    freeze(&mut global, true);
                    left -= 1;
                }
                None => break,
            }
            updated = true;
        }
        changed |= updated;
    }
    if changed {
        state["global_streak"] = global;
    }
    if left < count {
        let items = &mut state["gamer"]["items"]["Предметы"];
        let key = if items["Заморозка"].as_u64() == Some(count) {
            "Заморозка"
        } else {
            "❄️Заморозка"
        };
        items[key] = json!(left);
    }
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(items: u64) -> (Connection, Value) {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(r#"
            CREATE TABLE settings(key TEXT,value_json TEXT);
            INSERT INTO settings VALUES ('global_streak','true'),('game_mode','true'),('start_day_time','"04:00:00"');
            CREATE TABLE cloud_sync_project_bindings(project_id TEXT);
            CREATE TABLE cloud_game_migrations(owner_key TEXT);
            CREATE TABLE projects(id TEXT,status TEXT,infinite INTEGER,payload_json TEXT);
            CREATE TABLE stages(project_id TEXT,id TEXT,status TEXT,infinite INTEGER,payload_json TEXT);
            CREATE TABLE progress_entries(project_id TEXT,stage_id TEXT,added_symbols REAL,created_at TEXT,payload_json TEXT);
            INSERT INTO projects VALUES('p','активен',0,'{"stages_enabled":true}');
        "#).unwrap();
        let state = json!({
            "gamer":{"items":{"Предметы":{"Заморозка":items}},"coins":13},
            "global_streak":{"global_streaks":["2026-12-01"],"max_global_streak":1}
        });
        (db, state)
    }

    fn stage(db: &Connection, state: &mut Value, id: &str, total: i64, auto: bool) {
        let entity = json!({"status":"активен","unit":"symbols","deadline":"2026-12-10","goal":1000,
            "planning_date":"2026-12-01","today_goal":100,"plan_daily_goal":100,
            "total":total,"auto_freeze":auto,"streak_enabled":true});
        db.execute(
            "INSERT INTO stages VALUES('p',?1,'активен',0,?2)",
            params![id, entity.to_string()],
        )
        .unwrap();
        state["project_game_state"][format!("stage:p:{id}")] =
            json!({"streaks":["2026-12-01"],"max_streak":8});
    }

    #[test]
    fn full_daily_increment_still_has_to_cover_yesterdays_shortfall() {
        let (db, _) = fixture(0);
        db.execute_batch(r#"
            UPDATE settings SET value_json='false' WHERE key='game_mode';
            CREATE TABLE game_state(id INTEGER,payload_json TEXT,updated_at TEXT);
            INSERT INTO game_state VALUES(1,'{}',NULL);
            UPDATE projects SET payload_json='{"status":"активен","unit":"symbols","goal":1000,"personal_goal":100,"streak_enabled":true}';
        "#).unwrap();
        for (day, total, added, length) in [
            ("2026-12-01", 50, 50, 0),
            ("2026-12-02", 150, 100, 0),
            ("2026-12-02", 200, 150, 1),
        ] {
            let entries = json!([{"writing_day":day,"added_symbols":added}]);
            db.execute(
                "UPDATE projects SET payload_json=json_set(payload_json,'$.total',?1,'$.progress_entries',json(?2))",
                params![total, entries.to_string()],
            )
            .unwrap();
            record_from_storage(&db, "p", None, day, day, added as f64).unwrap();
            let state = game_state(&db).unwrap();
            let local = &state["project_game_state"]["project:p"];
            assert_eq!(streak_summary(local.get("streaks")).1, length);
            assert_eq!(
                streak_summary(state["global_streak"].get("global_streaks")).1,
                length
            );
        }
    }

    #[test]
    fn shared_project_counts_its_sources_once_from_the_first_activity_day() {
        let (db, mut state) = fixture(1);
        state["global_streak"] = json!({});
        db.execute_batch(
            r#"
            INSERT INTO settings VALUES ('streak_mode','"activity"'),('streak_min_symbols','100'),
                ('streak_change_day','"2027-01-01"'),('streak_previous_threshold','0');
            CREATE TABLE game_state(id INTEGER,payload_json TEXT,updated_at TEXT);
        "#,
        )
        .unwrap();
        db.execute(
            "INSERT INTO game_state VALUES(1,?1,NULL)",
            [state.to_string()],
        )
        .unwrap();
        let source = |id: &str| {
            json!({"id":id,"status":"активен","unit":"symbols",
            "infinite":true,"work_method":"sync","streak_enabled":false,"progress_entries":[]})
        };
        let mut project = json!({"id":"p","name":"Общий проект","status":"активен","unit":"symbols",
            "infinite":true,"streak_enabled":true,"auto_freeze":true,"stages_enabled":true,
            "stages":[source("s")]});
        let write = |project: &mut Value, index: usize, day: &str, delta: i64| {
            let stage = &mut project["stages"][index];
            stage["progress_entries"]
                .as_array_mut()
                .unwrap()
                .push(json!({"writing_day":day,"added_symbols":delta}));
            let id = stage["id"].as_str().unwrap().to_owned();
            db.execute(
                "UPDATE projects SET infinite=1,payload_json=?1",
                [project.to_string()],
            )
            .unwrap();
            record_from_storage(&db, "p", Some(&id), day, day, delta as f64).unwrap()
        };
        assert!(write(&mut project, 0, "2027-01-01", 120).is_empty());
        let mut ordinary = project.clone();
        ordinary["name"] = json!("Book");
        assert!(write(&mut ordinary, 0, "2027-01-02", 120).is_empty());
        let mut disabled = project.clone();
        disabled["streak_enabled"] = json!(false);
        assert!(write(&mut disabled, 0, "2027-01-02", 120).is_empty());
        assert!(write(&mut project, 0, "2027-01-02", 99).is_empty());
        assert_eq!(game_state(&db).unwrap(), state);
        let rewards = write(&mut project, 0, "2027-01-02", 1);
        assert_eq!(
            rewards.iter().map(|reward| reward.kind).collect::<Vec<_>>(),
            vec!["local_streak_started", "global_streak_started"]
        );
        assert!(write(&mut project, 0, "2027-01-02", 100).is_empty());
        project["stages"].as_array_mut().unwrap().push(source("t"));
        assert!(write(&mut project, 0, "2027-01-03", 60).is_empty());
        assert_eq!(write(&mut project, 1, "2027-01-03", -40).len(), 2);
        let mut after = game_state(&db).unwrap();
        assert_eq!(after["project_game_state"].as_object().unwrap().len(), 1);
        let local = &after["project_game_state"]["project:p"]["streaks"];
        assert_eq!(local[0]["value"], "2027-01-02");
        assert_eq!(local[1]["value"], "2027-01-03");
        assert_eq!(&after["global_streak"]["global_streaks"], local);
        assert!(refresh_freezes(&db, &mut after, "2027-01-05").unwrap());
        assert_eq!(
            after["project_game_state"]["project:p"]["streaks"][2],
            "freeze"
        );
        assert_eq!(freeze_count(&after["gamer"]), 0);
    }

    #[test]
    fn calendar_respects_the_rule_on_each_side_of_a_mode_switch() {
        let activity = json!({"streak_mode":"activity", "streak_change_day":"2026-12-02",
            "streak_previous_threshold":0});
        let goal = json!({"streak_mode":"goal", "streak_change_day":"2026-12-02",
            "streak_previous_threshold":1});
        let day = |s| date_days(s).unwrap();
        let first = day("2026-12-01");
        let today = day("2026-12-04");
        let entity = json!({"infinite":true});
        assert_eq!(
            calendar_end(&entity, activity.as_object().unwrap(), first, today),
            None
        );
        assert_eq!(
            calendar_end(&entity, goal.as_object().unwrap(), first, today),
            Some(first + 1)
        );
        assert_eq!(
            calendar_end(&entity, activity.as_object().unwrap(), first + 1, today),
            Some(today)
        );
        assert!(!calendar_source(&json!({"stages_enabled":true}), None));
        assert!(!calendar_source(
            &entity,
            Some(&json!({"stages_enabled":false}))
        ));
        assert!(!calendar_source(
            &entity,
            Some(&json!({"personal_goal":10}))
        ));
        assert!(calendar_source(
            &entity,
            Some(&json!({"personal_goal":10, "streak_enabled":false}))
        ));
    }

    #[test]
    fn only_the_owner_advances_and_a_disabled_goal_cannot_be_replayed() {
        let (db, mut state) = fixture(0);
        stage(&db, &mut state, "s", 100, true);
        db.execute_batch(
            r#"
            UPDATE settings SET value_json='false' WHERE key='game_mode';
            CREATE TABLE game_state(id INTEGER,payload_json TEXT,updated_at TEXT);
            UPDATE projects SET payload_json=json_set((SELECT payload_json FROM stages),
                '$.stages_enabled',json('true'));
        "#,
        )
        .unwrap();
        db.execute(
            "INSERT INTO game_state VALUES(1,?1,NULL)",
            [state.to_string()],
        )
        .unwrap();
        let day = "2026-12-02";
        let mut project = json!({"id":"p","unit":"symbols","deadline":day,"goal":200,
            "personal_goal":100,"today_goal":200,"plan_daily_goal":100,"total":200,"added_today":100,
            "status":"активен","streak_enabled":true,"stages":[
                {"id":"s","unit":"symbols","status":"активен","deadline":day,"goal":200,
                 "today_goal":200,"plan_daily_goal":100,"total":200,"added_today":100,"streak_enabled":true}]});
        let write = |entity: &Value, day: &str| {
            record(&db, entity, "p", Some("s"), day, day, 100.0).unwrap()
        };
        assert!(write(&project, day).is_empty());
        let after = game_state(&db).unwrap();
        assert_eq!(
            after["project_game_state"]["stage:p:s"],
            state["project_game_state"]["stage:p:s"]
        );
        assert_eq!(
            streak_summary(after["project_game_state"]["project:p"].get("streaks")).1,
            1
        );
        db.execute(
            "UPDATE settings SET value_json='true' WHERE key='game_mode'",
            [],
        )
        .unwrap();
        assert!(write(&project, day).is_empty());
        assert_eq!(game_state(&db).unwrap()["gamer"]["coins"], 13);
        assert!(write(&project, "2026-12-03").is_empty());
        project["streak_enabled"] = json!(false);
        db.execute("UPDATE projects SET payload_json=?1", [project.to_string()])
            .unwrap();
        let rewards = write(&project, day);
        assert_eq!(
            rewards.iter().map(|reward| reward.kind).collect::<Vec<_>>(),
            vec!["local_streak_continued", "daily_goal"]
        );
        assert_eq!(rewards[1].coins, 20.0);
        assert!(write(&project, day).is_empty());
    }

    #[test]
    fn activity_only_inherits_a_longer_live_history_and_can_freeze_a_gap() {
        let (db, mut state) = fixture(1);
        db.execute_batch(r#"
            INSERT INTO settings VALUES ('streak_mode','"activity"');
            UPDATE projects SET infinite=1,payload_json='{"infinite":true,"streak_enabled":true,"auto_freeze":true}';
        "#).unwrap();
        let local = json!(["2026-11-29", "freeze", "2026-12-01"]);
        state["project_game_state"]["project:p"] = json!({"streaks":local,"max_streak":11});
        state["global_streak"]["last_global_streak_bonus"] = json!("2026-12-01");
        assert!(refresh_freezes(&db, &mut state, "2026-12-02").unwrap());
        assert_eq!(state["global_streak"]["global_streaks"], local);
        assert_eq!(state["global_streak"]["max_global_streak"], 3);
        assert_eq!(
            state["global_streak"]["last_global_streak_bonus"],
            "2026-12-01"
        );
        assert_eq!(freeze_count(&state["gamer"]), 1);
        assert!(refresh_freezes(&db, &mut state, "2026-12-03").unwrap());
        assert_eq!(state["global_streak"]["global_streaks"][3], "freeze");
        assert_eq!(
            state["project_game_state"]["project:p"]["streaks"][3],
            "freeze"
        );
        assert_eq!(freeze_count(&state["gamer"]), 0);
        assert!(!refresh_freezes(&db, &mut state, "2026-12-03").unwrap());
    }

    #[test]
    fn advance_covers_today_without_an_item_or_a_second_reward() {
        let (db, mut state) = fixture(0);
        stage(&db, &mut state, "s", 300, false);
        assert!(refresh_freezes(&db, &mut state, "2026-12-03").unwrap());
        let local = &state["project_game_state"]["stage:p:s"];
        assert_eq!(local["streaks"][2]["value"], "2026-12-03");
        assert_eq!(local["max_streak"], 8);
        assert_eq!(state["global_streak"]["global_streaks"], local["streaks"]);
        assert_eq!(state["global_streak"]["max_global_streak"], 3);
        assert_eq!(state["gamer"]["coins"], 13);
        assert!(!refresh_freezes(&db, &mut state, "2026-12-03").unwrap());
        assert!(!refresh_freezes(&db, &mut state, "2026-12-04").unwrap());
    }

    #[test]
    fn disabled_game_still_counts_earned_days_without_using_items() {
        let (db, mut state) = fixture(2);
        db.execute(
            "UPDATE settings SET value_json='false' WHERE key='game_mode'",
            [],
        )
        .unwrap();
        stage(&db, &mut state, "s", 200, true);
        assert!(refresh_freezes(&db, &mut state, "2026-12-04").unwrap());
        let local = &state["project_game_state"]["stage:p:s"];
        assert_eq!(local["streaks"][1]["value"], "2026-12-02");
        assert_eq!(local["streaks"].as_array().unwrap().len(), 2);
        assert_eq!(state["global_streak"]["global_streaks"], local["streaks"]);
        assert_eq!(freeze_count(&state["gamer"]), 2);
    }

    #[test]
    fn signed_edits_and_the_new_entry_cannot_rewrite_prior_days() {
        let (db, mut state) = fixture(1);
        stage(&db, &mut state, "s", 410, true);
        db.execute_batch(
            r#"
            INSERT INTO progress_entries VALUES('p','s',-110,'2026-12-03T02:00:00','{}'),
                ('p','s',300,'2026-12-03T22:00:00Z','{"writing_day":"2026-12-04"}');
        "#,
        )
        .unwrap();
        assert!(refresh_freezes(&db, &mut state, "2026-12-04").unwrap());
        let dates = &state["project_game_state"]["stage:p:s"]["streaks"];
        assert_eq!(
            *dates,
            json!(["2026-12-01",{"__type__":"date","value":"2026-12-02"},"freeze"])
        );
        assert_eq!(state["global_streak"]["global_streaks"], *dates);
        assert_eq!(freeze_count(&state["gamer"]), 0);
        assert!(!refresh_freezes(&db, &mut state, "2026-12-04").unwrap());
    }

    #[test]
    fn stages_share_a_charge_while_earned_work_takes_global_priority() {
        let (db, mut state) = fixture(1);
        stage(&db, &mut state, "a", 100, true);
        stage(&db, &mut state, "b", 100, true);
        stage(&db, &mut state, "c", 200, true);
        stage(&db, &mut state, "d", 100, false);
        assert!(refresh_freezes(&db, &mut state, "2026-12-03").unwrap());
        let series = &state["project_game_state"];
        for key in ["stage:p:a", "stage:p:b"] {
            assert_eq!(series[key]["streaks"][1], "freeze");
            assert_eq!(series[key]["freezes"], 1);
        }
        assert_eq!(series["stage:p:c"]["streaks"][1]["value"], "2026-12-02");
        assert_eq!(series["stage:p:d"]["streaks"], json!(["2026-12-01"]));
        assert_eq!(
            state["global_streak"]["global_streaks"],
            series["stage:p:c"]["streaks"]
        );
        assert_eq!(freeze_count(&state["gamer"]), 0);
        assert!(!refresh_freezes(&db, &mut state, "2026-12-03").unwrap());
    }

    #[test]
    fn parent_plan_accounts_for_stage_changes_but_charges_only_the_parent() {
        let (db, mut state) = fixture(1);
        stage(&db, &mut state, "s", 300, true);
        db.execute_batch(
            r#"
            UPDATE projects SET payload_json=json_set((SELECT payload_json FROM stages),
                '$.stages_enabled',json('true'));
            UPDATE stages SET payload_json=json_set(payload_json,
                '$.today_goal',20,'$.plan_daily_goal',20);
            INSERT INTO progress_entries VALUES('p','s',200,
                strftime('%Y-%m-%dT%H:%M:%SZ','2026-12-03T04:00:00','utc'),'{}');
        "#,
        )
        .unwrap();
        state["project_game_state"]["project:p"] = json!({"streaks":["2026-12-01"]});
        assert!(refresh_freezes(&db, &mut state, "2026-12-03").unwrap());
        let series = &state["project_game_state"];
        assert_eq!(
            series["project:p"]["streaks"],
            json!(["2026-12-01", "freeze"])
        );
        assert_eq!(series["stage:p:s"]["streaks"], json!(["2026-12-01"]));
        assert_eq!(
            state["global_streak"]["global_streaks"],
            series["project:p"]["streaks"]
        );
        assert_eq!(freeze_count(&state["gamer"]), 0);
    }

    #[test]
    fn no_partial_charge_or_global_bypass_of_disabled_auto_freeze() {
        for (auto, day) in [(false, "2026-12-03"), (true, "2026-12-04")] {
            let (db, mut state) = fixture(1);
            stage(&db, &mut state, "s", 100, auto);
            let before = state.clone();
            assert!(!refresh_freezes(&db, &mut state, day).unwrap());
            assert_eq!(state, before);
        }
        let (db, mut state) = fixture(1);
        assert!(refresh_freezes(&db, &mut state, "2026-12-03").unwrap());
        assert_eq!(state["global_streak"]["global_streaks"][1], "freeze");
        assert_eq!(freeze_count(&state["gamer"]), 0);
    }

    #[test]
    fn deadline_is_inclusive_and_prevents_endless_automatic_credit() {
        let (db, mut state) = fixture(0);
        stage(&db, &mut state, "s", 1000, true);
        assert!(refresh_freezes(&db, &mut state, "2026-12-12").unwrap());
        let local = &state["project_game_state"]["stage:p:s"];
        assert_eq!(local["streaks"].as_array().unwrap().len(), 10);
        assert_eq!(local["streaks"][9]["value"], "2026-12-10");
        assert_eq!(state["global_streak"]["global_streaks"], local["streaks"]);
    }
}
