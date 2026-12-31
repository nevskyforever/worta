//! Typed legacy admission and compatibility projection. Recovery JSON stays local.
use crate::{game_codec, progress_codec};
use serde_json::{json, Map, Value};
type Result<T> = std::result::Result<T, String>;
fn unsupported<T>() -> Result<T> {
    Err("game_legacy_extension_unsupported".into())
}
pub(crate) fn defaults() -> Value {
    serde_json::from_str(include_str!(
        "../../src/cloud/__fixtures__/gameLegacyDefaultsV1.json"
    ))
    .expect("audited static Game defaults")
}
fn number(v: &Value) -> Result<String> {
    fixed(v, false)
}
fn fixed(v: &Value, signed: bool) -> Result<String> {
    let n = v.as_f64().ok_or("game_legacy_extension_unsupported")?;
    if !n.is_finite() || (!signed && n < 0.0) || n.abs() > 1e12 {
        return Err("game_resource_limit".into());
    }
    let raw = if n == 0.0 {
        "0.000000".into()
    } else {
        format!("{n:.6}")
    };
    progress_codec::micros(&raw).map_err(|_| "game_resource_limit")?;
    // The frozen contract has six decimal places. Do not silently change a
    // legacy coefficient/balance whose actual float needs greater precision.
    if raw.parse::<f64>().map_err(|_| "game_resource_limit")? != n {
        return unsupported();
    }
    Ok(raw)
}
fn integer(v: &Value) -> Result<u64> {
    v.as_u64()
        .filter(|n| *n <= 1_000_000)
        .ok_or("game_legacy_extension_unsupported".into())
}
fn date(v: &Value) -> Result<Option<String>> {
    if v.is_null() {
        return Ok(None);
    }
    let raw = if let Some(s) = v.as_str() {
        s
    } else if matches!(v["__type__"].as_str(), Some("date" | "datetime")) {
        v["value"]
            .as_str()
            .ok_or("game_legacy_extension_unsupported")?
    } else {
        return unsupported();
    };
    let raw = raw.get(..10).ok_or("game_legacy_extension_unsupported")?;
    if !crate::project_metadata_sync::timestamp(&format!("{raw}T00:00:00.000000Z")) {
        return unsupported();
    }
    Ok(Some(raw.to_string()))
}
pub fn streak_base(source: &Value, global: bool) -> Result<Value> {
    let empty = Map::new();
    let o = if source.is_null() {
        &empty
    } else {
        source
            .as_object()
            .ok_or("game_legacy_extension_unsupported")?
    };
    let fields = if global {
        [
            "global_streaks",
            "max_global_streak",
            "global_streak_status",
            "last_global_streak_bonus",
            "last_global_streak_lost_date",
            "last_global_streak_lose_len",
        ]
    } else {
        [
            "streaks",
            "max_streak",
            "streak_status",
            "last_streak_bonus",
            "last_streak_lost_date",
            "last_streak_lose_len",
        ]
    };
    if o.keys().any(|k| {
        !fields.contains(&k.as_str()) && !(!global && matches!(k.as_str(), "freezes" | "name"))
    }) {
        return unsupported();
    }
    let mut days = Vec::new();
    let mut previous: Option<String> = None;
    let entries = match o.get(fields[0]) {
        Some(v) => v
            .as_array()
            .ok_or("game_legacy_extension_unsupported")?
            .as_slice(),
        None => &[],
    };
    if entries.len() > 4096 {
        return Err("game_resource_limit".into());
    }
    for entry in entries {
        let frozen = entry == "freeze";
        let day = if frozen {
            let old = previous
                .as_deref()
                .ok_or("game_legacy_extension_unsupported")?;
            crate::streaks::date_from_days(
                crate::streaks::date_days(old).ok_or("game_legacy_extension_unsupported")? + 1,
            )
        } else {
            date(entry)?.ok_or("game_legacy_extension_unsupported")?
        };
        if previous.as_ref().is_some_and(|p| p >= &day) {
            return unsupported();
        }
        previous = Some(day.clone());
        days.push(json!({"day":day,"frozen":frozen}));
    }
    let maximum = o
        .get(fields[1])
        .map(integer)
        .transpose()?
        .unwrap_or(days.len() as u64);
    let freezes = if global {
        days.iter().filter(|v| v["frozen"] == true).count() as u64
    } else {
        o.get("freezes").map(integer).transpose()?.unwrap_or(0)
    };
    Ok(
        json!({"history":days,"maximum":maximum,"freezes":freezes,"enabled":o.get(fields[2]).is_none_or(|v|v!="Off"),"last_reward_day":date(o.get(fields[3]).unwrap_or(&Value::Null))?,"lost_day":date(o.get(fields[4]).unwrap_or(&Value::Null))?,"lost_length":o.get(fields[5]).map(integer).transpose()?.unwrap_or(0)}),
    )
}
/// A pending UI estimate can read these three inputs even when unrelated
/// legacy fields prevent account admission. Never use this as a snapshot.
pub(crate) fn streak_estimate_inputs(gamer: &Value) -> Option<Value> {
    let level = gamer["level"].as_u64().filter(|v| (1..=99).contains(v))?;
    let coefficient = |key: &str| {
        let value = &gamer["cf"][key];
        number(value.get("value").unwrap_or(value)).ok()
    };
    Some(json!({
        "level": level,
        "coin_coefficient": coefficient("coins")?,
        "experience_coefficient": coefficient("exp")?,
    }))
}

/// Default template objects are admitted only by exact comparison to the frozen
/// source definitions. Any nondefault deferred family is retained and blocked.
pub fn account_base(source: &Value) -> Result<Value> {
    let d = defaults();
    if source.as_object().is_none_or(|o| {
        o.keys().any(|k| {
            !matches!(
                k.as_str(),
                "gamer"
                    | "notifications"
                    | "global_streak"
                    | "project_game_state"
                    | "extensions"
                    | "dto_version"
                    | "state_schema_version"
            )
        })
    }) {
        return unsupported();
    }
    let g = source["gamer"]
        .as_object()
        .ok_or("game_legacy_extension_unsupported")?;
    let admitted = [
        "coins",
        "exp",
        "level",
        "health",
        "max_health",
        "skills",
        "available_skill_points",
        "skill_points_awarded_for_level",
        "cf",
        "inspiration",
        "items",
        "complete_bonus_projects",
        "specialization",
        "specialization_changed_at",
        "specialization_mastery",
        "specialization_ability_ready_at",
        "specialization_ability_effects",
        "daily_challenge",
        "daily_challenge_options",
        "daily_challenge_history",
        "challenge_reward_bonus",
        "writing_session_streak",
        "writing_session_history",
        "buffs",
        "lottery_history",
        "session_reward_bonus",
        "session_grade_boosts",
        "session_streak_shields",
        "manuscript_reward_bonus",
        "specialization_mastery_book_bonus",
        "weekly_challenge",
        "bank_account",
        "quests",
        "custom_awards",
        "custom_awards_inventory",
        "cabinet_relics",
        "manuscript_journeys",
        "productive_actions_since_event",
        "pending_creative_event",
        "creative_event_history",
        "writing_reward_bonus",
    ];
    let local = [
        "last_health_recovery_at",
        "writing_session",
        "notifications",
        "api_streak_reward_days",
        "last_lose_global_streak_damage",
        "inflation",
        "economy_rebalanced_v1",
    ];
    for (k, v) in g {
        if (k == "global_streak_len_bonus" && v == 0)
            || (k == "pending_quest_item_migration_notification" && v.is_null())
            || admitted.contains(&k.as_str())
            || local.contains(&k.as_str())
        {
            continue;
        }
        if d.get(k).is_none_or(|default| {
            crate::document_codec::canonical(default) != crate::document_codec::canonical(v)
        }) {
            return unsupported();
        }
    }
    if let Some(ext) = source.get("extensions").and_then(Value::as_object) {
        if ext
            .keys()
            .any(|k| !matches!(k.as_str(), "progress_deletions" | "lifecycle_events"))
        {
            return unsupported();
        }
    }
    let get = |key: &str| g.get(key).unwrap_or(&d[key]);
    let cf = get("cf")
        .as_object()
        .ok_or("game_legacy_extension_unsupported")?;
    if cf
        .keys()
        .any(|k| !matches!(k.as_str(), "coins" | "exp" | "health_recovery"))
    {
        return unsupported();
    }
    let coefficient = |key: &str| -> Result<String> {
        let v = cf.get(key).unwrap_or(&d["cf"][key]);
        if let Some(o) = v.as_object() {
            if o.keys()
                .any(|k| !matches!(k.as_str(), "value" | "base_value" | "name" | "description"))
            {
                return unsupported();
            }
            for field in ["name", "description"] {
                if o.get(field).is_some_and(|v| {
                    crate::document_codec::canonical(v)
                        != crate::document_codec::canonical(&d["cf"][key][field])
                }) {
                    return unsupported();
                }
            }
            number(&v["value"])
        } else {
            number(v)
        }
    };
    let mut inventory = Vec::new();
    for (category, items) in get("items")
        .as_object()
        .ok_or("game_legacy_extension_unsupported")?
    {
        for (item, count) in items
            .as_object()
            .ok_or("game_legacy_extension_unsupported")?
        {
            let count = integer(count)?;
            if count > 0 {
                inventory.push(json!({"category":category,"item_id":item,"count":count}));
            }
        }
    }
    inventory.sort_by(|a, b| {
        format!(
            "{}\0{}",
            a["category"].as_str().unwrap(),
            a["item_id"].as_str().unwrap()
        )
        .encode_utf16()
        .cmp(
            format!(
                "{}\0{}",
                b["category"].as_str().unwrap(),
                b["item_id"].as_str().unwrap()
            )
            .encode_utf16(),
        )
    });
    let mut claims = get("complete_bonus_projects")
        .as_array()
        .ok_or("game_legacy_extension_unsupported")?
        .clone();
    if claims.iter().any(|v| !v.is_string()) {
        return unsupported();
    }
    claims.sort_by(|a, b| {
        a.as_str()
            .unwrap()
            .encode_utf16()
            .cmp(b.as_str().unwrap().encode_utf16())
    });
    claims.dedup();
    let pending = match g.get("pending_creative_event") {
        None => "absent",
        Some(Value::Null) => "none",
        Some(v) if v == "unexpected_idea" => "unexpected_idea",
        _ => return unsupported(),
    };
    let mut coefficients = Vec::new();
    let mut migrated = false;
    for key in ["coins", "exp", "health_recovery"] {
        let default = &d["cf"][key]["base_value"];
        let value = number(
            cf.get(key)
                .and_then(|v| v.get("base_value"))
                .unwrap_or(default),
        )?;
        migrated |= value != number(default)?;
        coefficients.push(value);
    }
    let mut legacy =
        json!({"buffs":[],"coefficients":coefficients,"completed":{},"receipts":{},"savings":null});
    // Old Python saves accumulated small binary drift over many rewards.
    let xp = get("exp")
        .as_f64()
        .ok_or("game_legacy_extension_unsupported")?;
    let cents = (xp * 100.).round() / 100.;
    let experience = if xp >= 0. && (xp - cents).abs() <= 1e-8 {
        number(&json!(cents))?
    } else {
        number(get("exp"))?
    };
    let mut base = json!({"coins":fixed(get("coins"),true)?,"experience":experience,"level":integer(get("level"))?,"health":number(get("health"))?,"max_health":number(get("max_health"))?,"available_skill_points":integer(get("available_skill_points"))?,"skill_points_awarded_for_level":integer(get("skill_points_awarded_for_level"))?,"skills":get("skills"),"coin_coefficient":coefficient("coins")?,"experience_coefficient":coefficient("exp")?,"health_recovery_coefficient":coefficient("health_recovery")?,"inspiration":number(get("inspiration"))?,"inventory":inventory,"completion_claims":claims,"productive_actions":integer(get("productive_actions_since_event"))?,"creative_event_pending":pending,"writing_bonus":number(get("writing_reward_bonus"))?,"global_streak":streak_base(&source["global_streak"],true)?});
    if get("creative_event_history") != &json!([]) {
        base["ideas"] = get("creative_event_history").clone();
    }
    let mut current = get("daily_challenge").clone();
    let mut options = get("daily_challenge_options").clone();
    let history = get("daily_challenge_history");
    let focus = number(get("challenge_reward_bonus"))?;
    if !matches!(focus.as_str(), "0.000000" | "0.250000") {
        return unsupported();
    }
    if focus == "0.250000" || !current.is_null() || options != json!([]) || history != &json!([]) {
        for row in options
            .as_array_mut()
            .ok_or("invalid_game_payload")?
            .iter_mut()
            .chain(std::iter::once(&mut current))
        {
            if row.is_null() {
                continue;
            }
            for k in ["progress", "reward_coins", "reward_exp"] {
                row[k] = json!(number(&row[k])?);
            }
        }
        base["daily"] = json!({"current":current,"options":options,"history":history,"focus":focus=="0.250000"});
    }
    // Current session and specialization clocks have second precision.
    let seconds = |value: &Value| -> Result<Value> {
        let stamp = crate::game_legacy::clock(value)?;
        Ok(json!(format!("{}Z", &stamp[..19])))
    };
    let mut specialty = json!({"selected":get("specialization"),"changed":get("specialization_changed_at"),
        "mastery":get("specialization_mastery"),"activated":get("specialization_ability_ready_at"),
        "effects":get("specialization_ability_effects")});
    if specialty != json!({"selected":null,"changed":null,"mastery":{},"activated":{},"effects":{}})
    {
        if let Some(day) = specialty["changed"].as_str().filter(|s| s.len() == 10) {
            specialty["changed"] = json!(format!("{day}T00:00:00Z"));
        }
        if !specialty["changed"].is_null() {
            specialty["changed"] = seconds(&specialty["changed"])?;
        }
        for at in specialty["activated"]
            .as_object_mut()
            .ok_or("game_legacy_extension_unsupported")?
            .values_mut()
        {
            *at = seconds(at)?;
        }
        base["specialty"] = specialty;
    }
    let mut active = Value::Null;
    let session = get("writing_session");
    if session["portable"] == true {
        active = session.clone();
        let fields = active.as_object_mut().ok_or("invalid_game_payload")?;
        fields.remove("portable");
        if fields.remove("clock_source") != Some(json!("wall")) {
            return unsupported();
        }
        active["progress"] = json!(number(&session["progress"])?);
    }
    let mut history = get("writing_session_history").clone();
    for row in history
        .as_array_mut()
        .ok_or("game_legacy_extension_unsupported")?
    {
        row["finished_at"] = seconds(&row["finished_at"])?;
        for k in ["progress", "coins", "exp"] {
            let value = number(&row[k])?;
            row[k] = json!(value);
        }
    }
    let mut potions = Vec::new();
    for row in get("buffs").as_array().ok_or("invalid_game_payload")? {
        let key = row["fields"]["name"]
            .as_str()
            .ok_or("invalid_game_payload")?;
        let at = crate::game_legacy::clock(&row["fields"]["start_time"])?;
        if let Some(mut canonical) = crate::game::timed_buff(key, &at) {
            if row["fields"]["end_time"].is_null() {
                canonical["fields"]["end_time"] = Value::Null;
            }
            // Canonical JSON serializes integral potion multipliers as 10 instead of 10.0.
            if canonical["fields"]["value"].as_f64() == row["fields"]["value"].as_f64() {
                canonical["fields"]["value"] = row["fields"]["value"].clone();
            }
            if &canonical != row {
                return unsupported();
            }
            potions.push(json!([key, at]));
        } else {
            legacy["buffs"]
                .as_array_mut()
                .unwrap()
                .push(crate::game_legacy::capture_buff(
                    row,
                    number(&row["fields"]["value"])?,
                )?);
            migrated = true;
        }
    }
    let draws = g
        .get("lottery_history")
        .cloned()
        .unwrap_or_else(|| json!([]));
    if !potions.is_empty() || draws != json!([]) {
        base["item_effects"] = json!({"potions":potions,"draws":draws});
    }
    let streak = integer(get("writing_session_streak"))?;
    let bonus = number(get("session_reward_bonus"))?;
    let quarters = |value: &str| match value {
        "0.000000" => Ok(0u64),
        "0.250000" => Ok(1),
        "0.500000" => Ok(2),
        "0.750000" => Ok(3),
        "1.000000" => Ok(4),
        _ => unsupported(),
    };
    let ink = quarters(&bonus)?;
    if !active.is_null() || history != json!([]) || streak > 0 || ink > 0 {
        base["sessions"] = json!({"active":active,"history":history,"streak":streak,"spark":ink>0});
    }
    let equipment = json!({
        "ink": ink.saturating_sub(1),
        "shields": integer(get("session_streak_shields"))?,
        "medal": integer(get("session_grade_boosts"))?,
        "compass": quarters(&number(get("manuscript_reward_bonus"))?)?,
        "mastery": integer(g.get("specialization_mastery_book_bonus").unwrap_or(&json!(0)))?
    });
    if equipment.as_object().unwrap().values().any(|n| n != 0) {
        base["equipment"] = equipment;
    }
    if !get("weekly_challenge").is_null() {
        let mut weekly = get("weekly_challenge").clone();
        let progress = number(&weekly["progress"])?;
        weekly["progress"] = json!(progress);
        base["weekly"] = weekly;
    }
    if let Some((saved, current)) =
        crate::game_legacy::split_archive(get("bank_account"), &d["bank_account"])?
    {
        legacy["savings"] = saved;
        migrated = true;
        if let Some(bank) = crate::game_bank::project(&current, &d["bank_account"])? {
            base["bank"] = bank;
        }
    } else {
        match crate::game_bank::project(get("bank_account"), &d["bank_account"]) {
            Ok(Some(bank)) => base["bank"] = bank,
            Ok(None) => (),
            Err(_) => {
                legacy["savings"] = crate::game_legacy::capture_bank(get("bank_account"))?;
                migrated = true;
            }
        }
    }
    // Only the active state and start time are portable. Compare every other
    // quest field (including rewards and requirements) with the audited catalog.
    if get("quests") != &d["quests"] {
        let mut active = serde_json::Map::new();
        let mut normalized = get("quests").clone();
        for row in normalized
            .as_array_mut()
            .ok_or("game_legacy_extension_unsupported")?
        {
            let f = &mut row["fields"];
            let key = f["quest_id"]
                .as_str()
                .ok_or("game_legacy_extension_unsupported")?
                .to_owned();
            if f.get("reward_items_received").is_some_and(|v| v != false) {
                legacy["receipts"][&key] = f["reward_items_received"].clone();
                f["reward_items_received"] = json!(false);
                migrated = true;
            }
            if f["status"] == "completed" {
                legacy["completed"][&key] = json!([
                    crate::game_legacy::clock(&f["start_date"].take())?,
                    crate::game_legacy::clock(&f["end_date"].take())?
                ]);
                f["status"] = json!("available");
                migrated = true;
            } else if f["status"] == "Active" || f["status"] == "active" {
                let at = crate::game_legacy::clock(&f["start_date"].take())?;
                active.insert(
                    key,
                    json!(if at.ends_with('Z') {
                        at
                    } else {
                        format!("{at}Z")
                    }),
                );
                f["status"] = json!("available");
            } else if f["status"] == "Available" {
                f["status"] = json!("available");
            }
        }
        if crate::document_codec::canonical(&normalized)
            != crate::document_codec::canonical(&d["quests"])
        {
            return unsupported();
        }
        if !active.is_empty() {
            base["active_quests"] = Value::Object(active);
        }
    }
    if let Some(awards) =
        crate::game_awards::project(get("custom_awards"), get("custom_awards_inventory"))?
    {
        base["awards"] = awards;
    }
    let relics = get("cabinet_relics")
        .as_array()
        .ok_or("game_legacy_extension_unsupported")?;
    let journeys = get("manuscript_journeys")
        .as_object()
        .ok_or("game_legacy_extension_unsupported")?;
    if !relics.is_empty() || !journeys.is_empty() {
        let mut rows: Vec<_> = journeys
            .iter()
            .map(|(owner, marks)| json!({"owner":owner,"milestones":marks}))
            .collect();
        rows.sort_by(|a, b| a["owner"].as_str().cmp(&b["owner"].as_str()));
        base["cabinet"] = json!({"relics":relics,"journeys":rows});
    }
    if migrated {
        base["legacy"] = legacy;
    }
    game_codec::validate_projection(&base)?;
    Ok(base)
}
fn numeric(v: &Value) -> Result<Value> {
    Ok(json!(
        progress_codec::micros(v.as_str().ok_or("invalid_game_payload")?)
            .map_err(|_| "invalid_game_payload")? as f64
            / 1_000_000.0
    ))
}
pub(crate) fn streak_fields(base: &Value, global: bool) -> Result<Value> {
    let history = base["history"].as_array().ok_or("invalid_game_payload")?;
    let mut entries = Vec::new();
    let mut previous: Option<&str> = None;
    for entry in history {
        let day = entry["day"].as_str().ok_or("invalid_game_payload")?;
        if entry["frozen"] == true {
            if previous
                .and_then(crate::streaks::date_days)
                .zip(crate::streaks::date_days(day))
                .is_none_or(|(p, d)| d != p + 1)
            {
                return Err("game_invalid_rule".into());
            }
            entries.push(json!("freeze"));
        } else {
            entries.push(json!({"__type__":"date","value":day}));
        }
        previous = Some(day);
    }
    let date = |v: &Value| {
        if v.is_null() {
            Value::Null
        } else {
            json!({"__type__":"date","value":v})
        }
    };
    let fields = if global {
        [
            "global_streaks",
            "max_global_streak",
            "global_streak_status",
            "last_global_streak_bonus",
            "last_global_streak_lost_date",
            "last_global_streak_lose_len",
        ]
    } else {
        [
            "streaks",
            "max_streak",
            "streak_status",
            "last_streak_bonus",
            "last_streak_lost_date",
            "last_streak_lose_len",
        ]
    };
    let mut o = Map::new();
    o.insert(fields[0].into(), json!(entries));
    o.insert(fields[1].into(), base["maximum"].clone());
    o.insert(
        fields[2].into(),
        json!(if base["enabled"] == false {
            "Off".to_string()
        } else if history.is_empty()
            && !base["lost_day"].is_null()
            && base["lost_length"].as_u64().unwrap_or(0) > 0
        {
            format!("Lose {}", base["lost_length"].as_u64().unwrap_or(0))
        } else if history.is_empty() {
            "No".to_string()
        } else {
            "Active".to_string()
        }),
    );
    o.insert(fields[3].into(), date(&base["last_reward_day"]));
    o.insert(fields[4].into(), date(&base["lost_day"]));
    o.insert(fields[5].into(), base["lost_length"].clone());
    if !global {
        o.insert("freezes".into(), base["freezes"].clone());
    }
    Ok(Value::Object(o))
}
/// Replace only admitted compatibility fields; notifications/execution stay local.
pub fn materialize_account(source: &Value, base: &Value) -> Result<Value> {
    game_codec::validate_projection(base)?;
    let mut out = source.clone();
    let root = out.as_object_mut().ok_or("invalid_game_payload")?;
    let mut g = root.get("gamer").cloned().unwrap_or_else(defaults);
    let gmap = g.as_object_mut().ok_or("invalid_game_payload")?;
    let (items, inventory) = match base.get("awards") {
        Some(awards) => crate::game_awards::restore(awards)?,
        None => (json!([]), json!({})),
    };
    gmap.insert("custom_awards".into(), items);
    gmap.insert("custom_awards_inventory".into(), inventory);
    if let Some(cabinet) = base.get("cabinet") {
        let mut journeys = serde_json::Map::new();
        for row in cabinet["journeys"]
            .as_array()
            .ok_or("invalid_game_payload")?
        {
            journeys.insert(
                row["owner"]
                    .as_str()
                    .ok_or("invalid_game_payload")?
                    .to_owned(),
                row["milestones"].clone(),
            );
        }
        gmap.insert("manuscript_journeys".into(), Value::Object(journeys));
        gmap.insert("cabinet_relics".into(), cabinet["relics"].clone());
    } else {
        gmap.insert("manuscript_journeys".into(), json!({}));
        gmap.insert("cabinet_relics".into(), json!([]));
    }
    for (to, from) in [
        ("coins", "coins"),
        ("exp", "experience"),
        ("health", "health"),
        ("max_health", "max_health"),
        ("inspiration", "inspiration"),
        ("writing_reward_bonus", "writing_bonus"),
    ] {
        gmap.insert(to.into(), numeric(&base[from])?);
    }
    for (to, from) in [
        ("level", "level"),
        ("skills", "skills"),
        ("available_skill_points", "available_skill_points"),
        (
            "skill_points_awarded_for_level",
            "skill_points_awarded_for_level",
        ),
        ("complete_bonus_projects", "completion_claims"),
        ("productive_actions_since_event", "productive_actions"),
    ] {
        gmap.insert(to.into(), base[from].clone());
    }
    if let Some(history) = base.get("ideas") {
        gmap.insert("creative_event_history".into(), history.clone());
    }
    match base["creative_event_pending"].as_str() {
        Some("absent") => {
            gmap.remove("pending_creative_event");
        }
        Some("none") => {
            gmap.insert("pending_creative_event".into(), Value::Null);
        }
        Some("unexpected_idea") => {
            gmap.insert("pending_creative_event".into(), json!("unexpected_idea"));
        }
        _ => return Err("invalid_game_payload".into()),
    }
    let d = defaults();
    let sessions = &base["sessions"];
    let saved = &base["item_effects"];
    let mut buffs = if let Some(v) = base.get("legacy") {
        crate::game_legacy::buffs(&v["buffs"])?
    } else {
        Vec::new()
    };
    if let Some(rows) = saved["potions"].as_array() {
        for row in rows {
            buffs.push(
                crate::game::timed_buff(
                    row[0].as_str().ok_or("invalid_game_payload")?,
                    row[1].as_str().ok_or("invalid_game_payload")?,
                )
                .ok_or("invalid_game_payload")?,
            );
        }
    }
    gmap.insert("buffs".into(), Value::Array(buffs));
    if gmap.contains_key("lottery_history")
        || saved["draws"].as_array().is_some_and(|a| !a.is_empty())
    {
        gmap.insert(
            "lottery_history".into(),
            saved.get("draws").cloned().unwrap_or_else(|| json!([])),
        );
    }
    let equipment = &base["equipment"];
    for (field, key) in [
        ("session_streak_shields", "shields"),
        ("session_grade_boosts", "medal"),
        ("specialization_mastery_book_bonus", "mastery"),
    ] {
        if gmap.contains_key(field) || equipment[key].as_u64().unwrap_or(0) > 0 {
            gmap.insert(field.into(), json!(equipment[key].as_u64().unwrap_or(0)));
        }
    }
    gmap.insert(
        "manuscript_reward_bonus".into(),
        json!(equipment["compass"].as_f64().unwrap_or(0.0) * 0.25),
    );
    if let Some(d) = base.get("daily") {
        let mut options = d["options"].clone();
        let mut current = d["current"].clone();
        for row in options
            .as_array_mut()
            .ok_or("invalid_game_payload")?
            .iter_mut()
            .chain(std::iter::once(&mut current))
        {
            if row.is_null() {
                continue;
            }
            for k in ["progress", "reward_coins", "reward_exp"] {
                row[k] = numeric(&row[k])?;
            }
        }
        gmap.insert(
            "challenge_reward_bonus".into(),
            json!(if d["focus"] == true { 0.25 } else { 0.0 }),
        );
        gmap.insert("daily_challenge".into(), current);
        gmap.insert("daily_challenge_options".into(), options);
        gmap.insert("daily_challenge_history".into(), d["history"].clone());
    }
    if let Some(s) = base.get("specialty") {
        for (src, dest) in [
            ("selected", "specialization"),
            ("changed", "specialization_changed_at"),
            ("mastery", "specialization_mastery"),
            ("activated", "specialization_ability_ready_at"),
            ("effects", "specialization_ability_effects"),
        ] {
            gmap.insert(dest.into(), s[src].clone());
        }
    }
    let local = &gmap.get("writing_session").unwrap_or(&Value::Null);
    if !sessions["active"].is_null() {
        if !local.is_null() && local["portable"] != true {
            return Err("game_legacy_local_conflict".into());
        }
        let mut row = sessions["active"].clone();
        row["progress"] = numeric(&row["progress"])?;
        row["portable"] = json!(true);
        row["clock_source"] = json!("wall");
        gmap.insert("writing_session".into(), row);
    } else if local["portable"] == true {
        gmap.remove("writing_session");
    }
    if !sessions.is_null() || gmap.contains_key("writing_session_history") {
        let mut history = sessions["history"].as_array().cloned().unwrap_or_default();
        for row in &mut history {
            for k in ["progress", "coins", "exp"] {
                row[k] = numeric(&row[k])?;
            }
        }
        gmap.insert("writing_session_history".into(), json!(history));
        gmap.insert(
            "writing_session_streak".into(),
            json!(sessions["streak"].as_u64().unwrap_or(0)),
        );
        gmap.insert(
            "session_reward_bonus".into(),
            json!(if sessions["spark"] == true {
                0.25 * (1.0 + equipment["ink"].as_f64().unwrap_or(0.0))
            } else {
                0.0
            }),
        );
    }
    if let Some(weekly) = base.get("weekly") {
        let mut restored = weekly.clone();
        restored["progress"] = numeric(&weekly["progress"])?;
        gmap.insert("weekly_challenge".into(), restored);
    } else if gmap.contains_key("weekly_challenge") {
        gmap.insert("weekly_challenge".into(), Value::Null);
    }
    if base["legacy"]["savings"].get("closed").is_some() {
        let template = d["bank_account"].clone();
        let current = match base.get("bank") {
            Some(b) => crate::game_bank::restore(b, template)?,
            None => template,
        };
        gmap.insert(
            "bank_account".into(),
            crate::game_legacy::archived(&base["legacy"]["savings"], current)?,
        );
    } else if !base["legacy"]["savings"].is_null() {
        gmap.insert(
            "bank_account".into(),
            crate::game_legacy::bank(&base["legacy"]["savings"])?,
        );
    } else if let Some(bank) = base.get("bank") {
        gmap.insert(
            "bank_account".into(),
            crate::game_bank::restore(bank, d["bank_account"].clone())?,
        );
    } else if gmap.contains_key("bank_account") {
        gmap.insert("bank_account".into(), d["bank_account"].clone());
    }
    if base.get("legacy").is_some()
        || base.get("active_quests").is_some()
        || gmap.contains_key("quests")
    {
        let mut rows = d["quests"].clone();
        for row in rows.as_array_mut().ok_or("invalid_game_payload")? {
            let fields = &mut row["fields"];
            let key = fields["quest_id"].as_str().unwrap_or_default().to_owned();
            if let Some(v) = base["legacy"]["receipts"].get(&key) {
                fields["reward_items_received"] = v.clone();
            }
            if let Some(v) = base["legacy"]["completed"].get(&key) {
                fields["status"] = json!("completed");
                fields["start_date"] = v[0].clone();
                fields["end_date"] = v[1].clone();
            }
            if let Some(started) =
                base["active_quests"].get(fields["quest_id"].as_str().unwrap_or_default())
            {
                fields["status"] = json!("Active");
                fields["start_date"] = started.clone();
            }
        }
        gmap.insert("quests".into(), rows);
    }
    let cf = gmap
        .entry("cf")
        .or_insert_with(|| d["cf"].clone())
        .as_object_mut()
        .ok_or("invalid_game_payload")?;
    for (key, field) in [
        ("coins", "coin_coefficient"),
        ("exp", "experience_coefficient"),
        ("health_recovery", "health_recovery_coefficient"),
    ] {
        let v = cf.entry(key).or_insert_with(|| d["cf"][key].clone());
        if let Some(coefficients) = base["legacy"]["coefficients"].as_array() {
            if !v.is_object() {
                *v = d["cf"][key].clone();
            }
            let index = match key {
                "coins" => 0,
                "exp" => 1,
                _ => 2,
            };
            v["base_value"] = numeric(&coefficients[index])?;
        }
        if v.is_object() {
            v["value"] = numeric(&base[field])?;
        } else {
            *v = numeric(&base[field])?;
        }
    }
    let mut items = Map::new();
    for entry in base["inventory"].as_array().ok_or("invalid_game_payload")? {
        items
            .entry(entry["category"].as_str().unwrap().to_string())
            .or_insert_with(|| json!({}))[entry["item_id"].as_str().unwrap()] =
            entry["count"].clone();
    }
    gmap.insert("items".into(), json!(items));
    root.insert("gamer".into(), g);
    root.insert(
        "global_streak".into(),
        streak_fields(&base["global_streak"], true)?,
    );
    Ok(out)
}
pub fn materialize_project(
    source: &Value,
    project: &str,
    stage: Option<&str>,
    snapshot: &Value,
) -> Result<Value> {
    let mut out = source.clone();
    let root = out.as_object_mut().ok_or("invalid_game_payload")?;
    let key = stage
        .map(|s| format!("stage:{project}:{s}"))
        .unwrap_or_else(|| format!("project:{project}"));
    let owners = root
        .entry("project_game_state")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or("invalid_game_payload")?;
    let old = owners
        .entry(key)
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or("invalid_game_payload")?;
    old.extend(
        streak_fields(&snapshot["streak"], false)?
            .as_object()
            .unwrap()
            .clone(),
    );
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn game_projection_retains_merged_debt_and_zero_health_only_for_valid_fields() {
        let mut source = json!({"gamer": defaults()});
        source["gamer"]["coins"] = json!(-0.125);
        source["gamer"]["health"] = json!(0);
        source["gamer"]["items"] = json!({"Парфюм":{"Lavender Margins":2}});
        let base = account_base(&source).unwrap();
        assert_eq!(base["coins"], "-0.125000");
        assert_eq!(base["health"], "0.000000");
        assert_eq!(base["inventory"][0]["count"], 2);
        let restored = materialize_account(&json!({}), &base).unwrap();
        assert_eq!(account_base(&restored).unwrap(), base);

        for (field, invalid) in [
            ("coins", -1.0000001),
            ("coins", -1.1e12),
            ("health", -1.0),
            ("exp", -1.0),
        ] {
            let mut bad = source.clone();
            bad["gamer"][field] = json!(invalid);
            assert!(account_base(&bad).is_err());
        }
    }

    #[test]
    fn game_legacy_buffs_survive_repeated_capture_without_restarting_or_paying() {
        let start = "2026-09-04T04:06:31.149420";
        let end = "2026-09-11T05:06:31.149420";
        let mut saved = crate::game_legacy::buffs(&json!([
            [
                "⭐️ Квестовая специализация: опыт",
                start,
                null,
                "0.465000",
                null,
                "permanent"
            ],
            [
                "🧪⚡️ Супер бустер опыта",
                start,
                end,
                "10.000000",
                60,
                "extended"
            ]
        ]))
        .unwrap();
        saved[0]["fields"]["start_time"] = json!({"__type__":"datetime","value":start});
        let mut potion =
            crate::game::timed_buff("Часовое зелье просвещения", "2026-11-22T12:43:03Z").unwrap();
        potion["fields"]["end_time"] = Value::Null;
        // The compatibility JSON writer emits integral floats as integer tokens.
        potion["fields"]["value"] = json!(10);
        saved.push(potion);
        let mut source = json!({"gamer":defaults()});
        source["gamer"]["buffs"] = json!(saved);
        source["gamer"]["cf"]["exp"]["base_value"] = json!(10.875);
        source["gamer"]["exp"] = json!(440804.23999999615);
        let base = account_base(&source).unwrap();
        assert_eq!(game_codec::account_version(&base), 18);
        let restored = materialize_account(&json!({}), &base).unwrap();
        assert_eq!(restored["gamer"]["exp"], 440804.24);
        assert_eq!(restored["gamer"]["cf"]["exp"]["base_value"], 10.875);
        let buffs = &restored["gamer"]["buffs"];
        assert_eq!(buffs[1]["fields"]["end_time"], end);
        assert_eq!(buffs[2]["fields"]["end_time"], "2026-11-22T13:43:03Z");
        assert_eq!(account_base(&restored).unwrap(), base);
        source["gamer"]["buffs"][0]["fields"]["target_cf"] = json!("coins");
        assert!(account_base(&source).is_err());
    }
    #[test]
    fn game_cabinet_preserves_earned_milestones_and_rejects_bad_keys() {
        let mut source = json!({"gamer":defaults()});
        source["gamer"]["cabinet_relics"] = json!(["ink_candle"]);
        source["gamer"]["manuscript_journeys"] = json!({"project:one":[10,25]});
        let base = account_base(&source).unwrap();
        assert_eq!(game_codec::account_version(&base), 5);
        let restored = materialize_account(&json!({"gamer":defaults()}), &base).unwrap();
        assert_eq!(account_base(&restored).unwrap(), base);
        source["gamer"]["cabinet_relics"] = json!(["fake"]);
        assert!(account_base(&source).is_err());
        source["gamer"]["cabinet_relics"] = json!([]);
        source["gamer"]["manuscript_journeys"] = json!({"project:one":[10,10]});
        assert!(account_base(&source).is_err());
    }

    #[test]
    fn game_legacy_admission_preserves_base_and_blocks_unknown_or_nondefault_extensions() {
        let source = json!({"gamer":defaults(),"notifications":{"read":["local"]},"global_streak":{"global_streaks":[{"__type__":"date","value":"2026-10-01"},"freeze"],"max_global_streak":20}});
        let base = account_base(&source).unwrap();
        assert_eq!(
            base["global_streak"]["history"][1],
            json!({"day":"2026-10-02","frozen":true})
        );
        let projected = materialize_account(&source, &base).unwrap();
        assert_eq!(account_base(&projected).unwrap(), base);
        assert_eq!(projected["notifications"], source["notifications"]);
        for (key, value) in [
            ("unknown", json!({"secret":"local"})),
            ("bank_account", json!({"credit":10})),
            ("daily_challenge", json!({"active":true})),
        ] {
            let mut bad = source.clone();
            bad["gamer"][key] = value;
            assert_eq!(
                account_base(&bad).unwrap_err(),
                "game_legacy_extension_unsupported"
            );
        }
        let mut bad = source.clone();
        bad["gamer"]["quests"][0]["fields"]["reward_coins"] = json!(999);
        assert_eq!(
            account_base(&bad).unwrap_err(),
            "game_legacy_extension_unsupported"
        );
        let mut precise = source.clone();
        precise["gamer"]["cf"]["coins"]["value"] = json!(1.0000001);
        assert_eq!(
            account_base(&precise).unwrap_err(),
            "game_legacy_extension_unsupported"
        );
    }
    #[test]
    fn game_legacy_projection_is_idempotent_and_preserves_portable_fields_and_local_session() {
        let mut source =
            json!({"gamer":defaults(),"notifications":{"new":["notice"]},"global_streak":{}});
        source["gamer"]["coins"] = json!(765.4);
        source["gamer"]["exp"] = json!(555);
        source["gamer"]["items"] = json!({"Предметы":{"Заморозка":2}});
        source["gamer"]["writing_session"] = json!({"started_at":"local","progress":30});
        source["gamer"]["complete_bonus_projects"] = json!(["project:P"]);
        let base = account_base(&source).unwrap();
        let projected = materialize_account(&source, &base).unwrap();
        assert_eq!(projected["gamer"]["coins"], 765.4);
        assert_eq!(projected["gamer"]["items"], source["gamer"]["items"]);
        assert_eq!(
            projected["gamer"]["writing_session"],
            source["gamer"]["writing_session"]
        );
        assert_eq!(materialize_account(&projected, &base).unwrap(), projected);
        assert_eq!(base["completion_claims"], json!(["project:P"]));
        assert_eq!(base["experience"], "555.000000");
        let mut cloud = base.clone();
        cloud["sessions"] = json!({"active":{"started_at":"2026-12-13T10:00:00Z",
            "duration_minutes":25,"target_symbols":100,"mode":"flow","progress":"20.000000",
            "intention":"Написать новую сцену"},"streak":0,"history":[],"spark":false});
        assert_eq!(
            materialize_account(&source, &cloud).unwrap_err(),
            "game_legacy_local_conflict"
        );
        let synced = materialize_account(&json!({}), &cloud).unwrap();
        assert_eq!(synced["gamer"]["writing_session"]["portable"], true);
        assert_eq!(
            account_base(&synced).unwrap()["sessions"],
            cloud["sessions"]
        );
    }
}
