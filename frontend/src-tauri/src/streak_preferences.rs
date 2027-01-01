//! The global on/off switch is independent of the local day's earning rule.
use crate::streaks::{date_days, date_from_days, logical_writing_day};
use rusqlite::Connection;
use serde_json::{json, Map, Value};

const MAX_THRESHOLD: u64 = 1_000_000_000;
pub(crate) type Values = Map<String, Value>;

pub(crate) fn read(db: &Connection) -> Result<Values, String> {
    let mut statement = db
        .prepare(
            "SELECT key,value_json FROM settings WHERE key IN
         ('streak_mode','streak_min_symbols','streak_change_day','streak_previous_threshold')",
        )
        .map_err(|e| e.to_string())?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    let mut values = Values::new();
    for row in rows {
        let (key, raw) = row.map_err(|e| e.to_string())?;
        values.insert(key, serde_json::from_str(&raw).map_err(|e| e.to_string())?);
    }
    Ok(values)
}

pub(crate) fn threshold(values: &Values, day: &str) -> Option<u64> {
    if values
        .get("streak_change_day")
        .and_then(Value::as_str)
        .is_some_and(|last| day <= last)
    {
        return values
            .get("streak_previous_threshold")?
            .as_u64()
            .filter(|n| (1..=MAX_THRESHOLD).contains(n));
    }
    if values.get("streak_mode")?.as_str()? != "activity" {
        return None;
    }
    Some(
        values
            .get("streak_min_symbols")
            .and_then(Value::as_u64)
            .filter(|n| (1..=MAX_THRESHOLD).contains(n))
            .unwrap_or(1),
    )
}

pub(crate) fn effective(db: &Connection, day: &str) -> Result<Option<u64>, String> {
    Ok(threshold(&read(db)?, day))
}

// Called within the same transaction as the settings patch. The day boundary
// has already been updated, but the prior streak rule is still in SQLite.
pub(crate) fn prepare(db: &Connection, patch: &mut Values) -> Result<(), String> {
    let mode = patch.get("streak_mode");
    let minimum = patch.get("streak_min_symbols");
    if mode.is_some_and(|v| !matches!(v.as_str(), Some("goal" | "activity")))
        || minimum.is_some_and(|v| !v.as_u64().is_some_and(|n| (1..=MAX_THRESHOLD).contains(&n)))
    {
        return Err("invalid_preference".into());
    }
    // A verified, synchronized schedule must keep its original effective
    // date. A later sync must never defer an already effective choice.
    if patch.contains_key("streak_change_day") || patch.contains_key("streak_previous_threshold") {
        let day = patch
            .get("streak_change_day")
            .and_then(Value::as_str)
            .ok_or("invalid_preference")?;
        if !patch.contains_key("cloud_preferences_v1")
            || mode.is_none()
            || minimum.is_none()
            || !date_days(day).is_some_and(|date| date_from_days(date) == day)
            || !patch
                .get("streak_previous_threshold")
                .and_then(Value::as_u64)
                .is_some_and(|n| n <= MAX_THRESHOLD)
        {
            return Err("invalid_preference".into());
        }
        return Ok(());
    }
    if mode.is_none() && minimum.is_none() {
        return Ok(());
    }
    let previous = read(db)?;
    let day = logical_writing_day(db)?;
    let prior = threshold(&previous, &day).unwrap_or(0);
    let next_mode = mode
        .or_else(|| previous.get("streak_mode"))
        .cloned()
        .unwrap_or(json!("goal"));
    let next_min = minimum
        .or_else(|| previous.get("streak_min_symbols"))
        .cloned()
        .unwrap_or(json!(1));
    patch.insert("streak_mode".into(), next_mode);
    patch.insert("streak_min_symbols".into(), next_min);
    patch.insert("streak_change_day".into(), json!(day));
    patch.insert("streak_previous_threshold".into(), json!(prior));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_today_across_repeated_saves_and_rejects_bad_thresholds() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE settings(key TEXT PRIMARY KEY, value_json TEXT NOT NULL)")
            .unwrap();
        let today = logical_writing_day(&db).unwrap();
        let tomorrow = date_from_days(date_days(&today).unwrap() + 1);
        let save = |db: &mut Connection, value: Value| {
            crate::commit_settings(db, value.as_object().unwrap().clone(), None)
        };
        assert_eq!(effective(&db, &today).unwrap(), None);
        save(&mut db, json!({"streak_mode":"activity"})).unwrap();
        assert_eq!(effective(&db, &tomorrow).unwrap(), Some(1));
        save(&mut db, json!({"streak_min_symbols":50})).unwrap();
        assert_eq!(effective(&db, &today).unwrap(), None);
        assert_eq!(effective(&db, &tomorrow).unwrap(), Some(50));
        for value in [
            json!(0),
            json!(-1),
            json!(1.5),
            json!(MAX_THRESHOLD + 1),
            json!("5"),
        ] {
            assert!(save(&mut db, json!({"streak_min_symbols":value})).is_err());
        }
        assert!(save(&mut db, json!({"streak_mode":"other"})).is_err());
        assert_eq!(effective(&db, &tomorrow).unwrap(), Some(50));
        let yesterday = date_from_days(date_days(&today).unwrap() - 1);
        save(
            &mut db,
            json!({"streak_mode":"activity","streak_min_symbols":22,"streak_change_day":yesterday,
            "streak_previous_threshold":0,"cloud_preferences_v1":{}}),
        )
        .unwrap();
        assert_eq!(effective(&db, &today).unwrap(), Some(22));
        save(&mut db, json!({"streak_mode":"goal"})).unwrap();
        assert_eq!(effective(&db, &today).unwrap(), Some(22));
        assert_eq!(effective(&db, &tomorrow).unwrap(), None);
    }
}
