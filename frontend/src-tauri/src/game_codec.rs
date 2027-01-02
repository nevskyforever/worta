//! Draft C18.5.06 codec boundary. No writer/reader capability is advertised here.
use crate::{document_codec::canonical, progress_codec, project_metadata_sync as metadata};
use serde_json::{json, Value};
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;
pub const PROJECT_CODEC: u8 = 12;
pub const ACCOUNT_CODEC: u8 = 13;
type Result<T> = std::result::Result<T, String>;
fn bad<T>() -> Result<T> {
    Err("invalid_game_payload".into())
}
fn exact(v: &Value, keys: &[&str]) -> Result<()> {
    let o = v.as_object().ok_or("invalid_game_payload")?;
    if o.len() != keys.len() || keys.iter().any(|k| !o.contains_key(*k)) {
        return bad();
    }
    Ok(())
}
fn id(v: &Value) -> bool {
    v.as_str()
        .is_some_and(|s| !s.is_empty() && s.len() <= 512 && !s.contains('\0'))
}
fn uuid(v: &Value) -> bool {
    v.as_str().is_some_and(metadata::uuid)
}
fn integer(v: &Value, max: u64) -> bool {
    v.as_u64().is_some_and(|n| n <= max)
}
fn time(v: &Value) -> bool {
    v.as_str().is_some_and(metadata::timestamp)
}
fn day(v: &Value) -> bool {
    v.as_str()
        .is_some_and(|s| s.len() == 10 && metadata::timestamp(&format!("{s}T00:00:00.000000Z")))
}
fn amount(v: &Value, signed: bool) -> Result<i128> {
    let n = progress_codec::micros(v.as_str().ok_or("invalid_game_payload")?)
        .map_err(|_| "invalid_game_payload")?;
    if !signed && n < 0 {
        return bad();
    }
    Ok(n)
}
fn heads(v: &Value, nonempty: bool) -> Result<()> {
    let a = v.as_array().ok_or("invalid_game_payload")?;
    if a.len() > 64
        || nonempty && a.is_empty()
        || a.iter().any(|s| !uuid(s))
        || a.windows(2).any(|w| w[0].as_str() >= w[1].as_str())
    {
        return bad();
    }
    Ok(())
}
fn reward(v: &Value, signed: bool) -> Result<()> {
    exact(v, &["coins", "experience"])?;
    amount(&v["coins"], signed)?;
    amount(&v["experience"], signed)?;
    Ok(())
}
fn streak(v: &Value) -> Result<()> {
    exact(
        v,
        &[
            "history",
            "maximum",
            "freezes",
            "enabled",
            "last_reward_day",
            "lost_day",
            "lost_length",
        ],
    )?;
    let days = v["history"].as_array().ok_or("game_resource_limit")?;
    if days.len() > 4096 {
        return Err("game_resource_limit".into());
    }
    let mut previous = "";
    for d in days {
        exact(d, &["day", "frozen"])?;
        if !day(&d["day"]) || !d["frozen"].is_boolean() || d["day"].as_str().unwrap() <= previous {
            return bad();
        }
        previous = d["day"].as_str().unwrap();
    }
    if !integer(&v["maximum"], 1_000_000)
        || !integer(&v["freezes"], 1_000_000)
        || !integer(&v["lost_length"], 1_000_000)
        || !v["enabled"].is_boolean()
        || !v["last_reward_day"].is_null() && !day(&v["last_reward_day"])
        || !v["lost_day"].is_null() && !day(&v["lost_day"])
    {
        return bad();
    }
    Ok(())
}
pub(crate) fn account_version(base: &Value) -> u8 {
    if base["legacy"]["savings"].get("closed").is_some() {
        19
    } else if base.get("legacy").is_some() {
        18
    } else if base.get("item_effects").is_some() {
        16
    } else if base.get("equipment").is_some() {
        15
    } else if base.get("ideas").is_some() {
        14
    } else if base.get("daily").is_some() {
        13
    } else if base.get("specialty").is_some() {
        12
    } else if base.get("sessions").is_some() {
        11
    } else if base.get("weekly").is_some() {
        10
    } else if base.get("bank").is_some() {
        9
    } else if base.get("active_quests").is_some() {
        8
    } else if base.get("awards").is_some() {
        7
    } else if base.get("cabinet").is_some() {
        5
    } else {
        1
    }
}

pub(crate) fn draw_total(value: &Value) -> Result<i128> {
    let draws = value.as_array().ok_or("invalid_game_payload")?;
    if draws.len() > 10000 {
        return bad();
    }
    let mut coins = 0;
    for draw in draws {
        exact(
            draw,
            &["player_numbers", "winning_numbers", "matches", "prize"],
        )?;
        for field in ["player_numbers", "winning_numbers"] {
            let ns = draw[field].as_array().ok_or("invalid_game_payload")?;
            if ns.len() != 5
                || ns.iter().any(|n| !integer(n, 30) || *n == 0)
                || ns.windows(2).any(|p| p[0].as_u64() >= p[1].as_u64())
            {
                return bad();
            }
        }
        let winning = draw["winning_numbers"].as_array().unwrap();
        let hits = draw["player_numbers"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|n| winning.contains(n))
            .count();
        let prize = match hits {
            2 => 20,
            3 => 100,
            4 => 2500,
            5 => 100000,
            _ => 0,
        };
        if draw["matches"] != hits || draw["prize"] != prize {
            return bad();
        }
        coins += i128::from(prize) * 1_000_000;
    }
    Ok(coins)
}

fn idea(row: &Value) -> bool {
    matches!(row["choice"].as_str(), Some("safe" | "risk"))
        && row["success"].is_boolean()
        && (row["choice"] != "safe" || row["success"] == true)
        && session_time(&row["resolved_at"])
}
fn daily_id(v: &Value) -> bool {
    v.as_str()
        .and_then(|id| id.split_once(':'))
        .is_some_and(|(kind, difficulty)| {
            matches!(kind, "symbols" | "sessions" | "editing")
                && matches!(difficulty, "easy" | "normal" | "hard")
        })
}
fn daily_option(row: &Value) -> Result<()> {
    exact(
        row,
        &[
            "date",
            "option_id",
            "type",
            "difficulty",
            "target",
            "progress",
            "completed",
            "reward_coins",
            "reward_exp",
        ],
    )?;
    if !daily_id(&row["option_id"])
        || !day(&row["date"])
        || !row["completed"].is_boolean()
        || !row["target"]
            .as_u64()
            .is_some_and(|n| (1..=1_000_000_000).contains(&n))
        || row["option_id"]
            != format!(
                "{}:{}",
                row["type"].as_str().unwrap_or(""),
                row["difficulty"].as_str().unwrap_or("")
            )
    {
        return bad();
    }
    for k in ["progress", "reward_coins", "reward_exp"] {
        amount(&row[k], false)?;
    }
    Ok(())
}
fn specialty(v: &Value) -> bool {
    matches!(
        v.as_str(),
        Some("marathoner" | "ritualist" | "finisher" | "explorer" | "editor")
    )
}
fn session_time(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() == 20
            && s.ends_with('Z')
            && metadata::timestamp(&format!("{}.000000Z", s.trim_end_matches('Z')))
    })
}

fn session_row(v: &Value, history: bool) -> Result<()> {
    let mut keys = vec![
        "mode",
        "duration_minutes",
        "target_symbols",
        "intention",
        "progress",
    ];
    let mode = v["mode"].as_str().ok_or("invalid_game_payload")?;
    let duration = v["duration_minutes"]
        .as_i64()
        .ok_or("invalid_game_payload")?;
    if !matches!(duration, 15 | 25 | 45 | 60)
        || !matches!(mode, "sprint" | "flow" | "editing" | "deep")
        || mode == "sprint" && duration != 15
        || mode == "deep" && duration < 45
        || !v["target_symbols"]
            .as_u64()
            .is_some_and(|n| (1..=100_000_000).contains(&n))
        || !v["intention"]
            .as_str()
            .is_some_and(|s| s.chars().count() <= 200)
        || mode == "editing" && v["intention"] != "Отредактировать текст"
    {
        return bad();
    }
    amount(&v["progress"], false)?;
    if history {
        keys.extend(["finished_at", "successful", "grade", "coins", "exp"]);
        if !session_time(&v["finished_at"])
            || !v["successful"].is_boolean()
            || !matches!(
                v["grade"].as_str(),
                Some("bronze" | "silver" | "gold" | "failed")
            )
            || (v["grade"] == "failed") != (v["successful"] == false)
        {
            return bad();
        }
        amount(&v["coins"], false)?;
        amount(&v["exp"], false)?;
    } else {
        keys.push("started_at");
        if !session_time(&v["started_at"]) {
            return bad();
        }
    }
    exact(v, &keys)
}

fn weekly(v: &Value) -> Result<()> {
    let start = &v["week_start"];
    if !matches!(
        v["key"].as_str(),
        Some("symbols" | "days" | "sessions" | "editing")
    ) || !day(start)
        || crate::game::iso_epoch_seconds(&format!("{}T00:00:00Z", start.as_str().unwrap()))
            .is_none_or(|t| (t.div_euclid(86400) + 3).rem_euclid(7) != 0)
    {
        return bad();
    }
    Ok(())
}
// Debt is derived only by replay. A legacy snapshot cannot introduce it.
pub(crate) fn validate_projection(v: &Value) -> Result<()> {
    base(v, account_version(v).into(), true)
}
fn base(v: &Value, version: u64, signed_balance: bool) -> Result<()> {
    let mut keys = vec![
        "coins",
        "experience",
        "level",
        "available_skill_points",
        "skill_points_awarded_for_level",
        "skills",
        "inspiration",
        "inventory",
        "completion_claims",
        "global_streak",
        "health",
        "max_health",
        "coin_coefficient",
        "experience_coefficient",
        "health_recovery_coefficient",
        "writing_bonus",
        "productive_actions",
        "creative_event_pending",
    ];
    if (version == 19) != v["legacy"]["savings"].get("closed").is_some() {
        return Err("invalid_game_payload".into());
    }
    if version >= 18 {
        keys.push("legacy");
        crate::game_legacy::validate(v)?;
    }
    if version == 16 || version >= 18 && v.get("item_effects").is_some() {
        keys.push("item_effects");
        let p = &v["item_effects"];
        exact(p, &["potions", "draws"])?;
        draw_total(&p["draws"])?;
        let rows = p["potions"].as_array().ok_or("invalid_game_payload")?;
        if rows.len() > 10000 || rows.is_empty() && p["draws"] == json!([]) {
            return bad();
        }
        for row in rows {
            if row.as_array().map(Vec::len) != Some(2)
                || !session_time(&row[1])
                || crate::game::timed_buff(row[0].as_str().unwrap_or(""), row[1].as_str().unwrap())
                    .is_none()
            {
                return bad();
            }
        }
    }
    if version == 15 || version > 15 && v.get("equipment").is_some() {
        keys.push("equipment");
        let p = &v["equipment"];
        exact(p, &["shields", "medal", "ink", "compass", "mastery"])?;
        if !integer(&p["shields"], 3)
            || !integer(&p["medal"], 1)
            || !integer(&p["ink"], 3)
            || !integer(&p["compass"], 4)
            || !integer(&p["mastery"], 1_000_000)
            || (p["ink"] != 0 && v["sessions"]["spark"] != true)
            || p.as_object().unwrap().values().all(|n| n == 0)
        {
            return bad();
        }
    }
    if version == 14 || version > 14 && v.get("ideas").is_some() {
        keys.push("ideas");
        let rows = v["ideas"].as_array().ok_or("invalid_game_payload")?;
        if rows.len() > 20 {
            return bad();
        }
        for row in rows {
            exact(row, &["event", "choice", "success", "resolved_at"])?;
            if row["event"] != "unexpected_idea" || !idea(row) {
                return bad();
            }
        }
    }
    if version == 13 || version > 13 && v.get("daily").is_some() {
        keys.push("daily");
        let d = &v["daily"];
        exact(d, &["current", "options", "history", "focus"])?;
        if !d["focus"].is_boolean() {
            return bad();
        }
        let choices = d["options"].as_array().ok_or("invalid_game_payload")?;
        let history = d["history"].as_array().ok_or("invalid_game_payload")?;
        let mut ids = std::collections::BTreeSet::new();
        if choices.len() > 9 || history.len() > 14 || history.iter().any(|id| !daily_id(id)) {
            return bad();
        }
        for option in choices {
            daily_option(option)?;
            if !ids.insert(option["option_id"].as_str()) {
                return bad();
            }
        }
        if !d["current"].is_null() {
            daily_option(&d["current"])?;
        }
    }
    if version == 12 || version > 12 && v.get("specialty").is_some() {
        keys.push("specialty");
        let s = &v["specialty"];
        exact(
            s,
            &["selected", "changed", "mastery", "activated", "effects"],
        )?;
        if !s["selected"].is_null() && !specialty(&s["selected"])
            || !s["changed"].is_null() && !session_time(&s["changed"])
        {
            return bad();
        }
        for key in ["mastery", "activated", "effects"] {
            for (id, value) in s[key].as_object().ok_or("invalid_game_payload")? {
                if !specialty(&json!(id))
                    || !match key {
                        "mastery" => value.as_u64().is_some_and(|n| n <= 1_000_000_000),
                        "activated" => session_time(value),
                        _ => value.is_boolean(),
                    }
                {
                    return bad();
                }
            }
        }
    }
    if version == 11 || version > 11 && v.get("sessions").is_some() {
        keys.push("sessions");
        let s = &v["sessions"];
        exact(s, &["active", "streak", "history", "spark"])?;
        let rows = s["history"].as_array().ok_or("invalid_game_payload")?;
        if rows.len() > 20
            || !s["spark"].is_boolean()
            || !s["streak"].as_u64().is_some_and(|n| n <= 1_000_000)
        {
            return bad();
        }
        if !s["active"].is_null() {
            session_row(&s["active"], false)?;
        }
        for row in rows {
            session_row(row, true)?;
        }
    }
    if version == 10 || version > 10 && v.get("weekly").is_some() {
        keys.push("weekly");
        let w = &v["weekly"];
        exact(
            w,
            &["key", "week_start", "progress", "completed", "writing_days"],
        )?;
        weekly(w)?;
        amount(&w["progress"], false)?;
        if !w["completed"].is_boolean()
            || !w["writing_days"]
                .as_array()
                .is_some_and(|days| days.len() <= 7 && days.iter().all(day))
        {
            return bad();
        }
    }
    if version == 9 || version > 9 && v.get("bank").is_some() {
        keys.push("bank");
        crate::game_bank::validate(&v["bank"])?;
    }
    if version == 8 || version >= 9 && v.get("active_quests").is_some() {
        keys.push("active_quests");
        let quests = v["active_quests"]
            .as_object()
            .ok_or("invalid_game_payload")?;
        if quests.is_empty() || quests.len() > 65 {
            return bad();
        }
        let catalog = crate::game_projection::defaults();
        for (key, started) in quests {
            if !time(started)
                || !catalog["quests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|q| q["fields"]["quest_id"] == key.as_str())
            {
                return bad();
            }
        }
    }
    if version == 7 || version >= 8 && v.get("awards").is_some() {
        keys.push("awards");
        crate::game_awards::validate(&v["awards"])?;
    }
    if version == 5 || version >= 7 && v.get("cabinet").is_some() {
        keys.push("cabinet");
        let cabinet = &v["cabinet"];
        exact(cabinet, &["relics", "journeys"])?;
        let relics = cabinet["relics"].as_array().ok_or("invalid_game_payload")?;
        let journeys = cabinet["journeys"]
            .as_array()
            .ok_or("invalid_game_payload")?;
        if relics.len() > 8 || journeys.len() > 1000 || (relics.is_empty() && journeys.is_empty()) {
            return bad();
        }
        let mut unique = std::collections::BTreeSet::new();
        for relic in relics {
            let key = relic.as_str().ok_or("invalid_game_payload")?;
            if !crate::game::is_cabinet_relic(key) || !unique.insert(key) {
                return bad();
            }
        }
        let mut previous = "";
        for row in journeys {
            exact(row, &["owner", "milestones"])?;
            let owner = row["owner"].as_str().ok_or("invalid_game_payload")?;
            if !id(&row["owner"]) || owner <= previous {
                return bad();
            }
            previous = owner;
            let marks = row["milestones"].as_array().ok_or("invalid_game_payload")?;
            if marks.len() > 6
                || marks.iter().enumerate().any(|(i, mark)| {
                    !matches!(mark.as_u64(), Some(10 | 25 | 50 | 75 | 90 | 100))
                        || marks[..i].contains(mark)
                })
            {
                return bad();
            }
        }
    }
    exact(v, &keys)?;
    amount(&v["coins"], signed_balance)?;
    amount(&v["experience"], false)?;
    if !integer(&v["level"], 99)
        || v["level"] == 0
        || !integer(&v["available_skill_points"], 1_000_000)
        || !integer(&v["skill_points_awarded_for_level"], 99)
        || v["skill_points_awarded_for_level"] == 0
        || amount(&v["inspiration"], false)? > 100_000_000
    {
        return bad();
    }
    for key in [
        "health",
        "max_health",
        "coin_coefficient",
        "experience_coefficient",
        "health_recovery_coefficient",
        "writing_bonus",
    ] {
        amount(&v[key], false)?;
    }
    if amount(&v["health"], false)? > amount(&v["max_health"], false)?
        || !integer(&v["productive_actions"], 1_000_000)
        || !matches!(
            v["creative_event_pending"].as_str(),
            Some("absent" | "none" | "unexpected_idea")
        )
    {
        return bad();
    }
    exact(
        &v["skills"],
        &["productivity", "profitability", "endurance"],
    )?;
    if v["skills"]
        .as_object()
        .unwrap()
        .values()
        .any(|n| !integer(n, 1_000_000))
    {
        return bad();
    }
    let inventory = v["inventory"].as_array().ok_or("game_resource_limit")?;
    let claims = v["completion_claims"]
        .as_array()
        .ok_or("game_resource_limit")?;
    if inventory.len() > 512 || claims.len() > 4096 {
        return Err("game_resource_limit".into());
    }
    let mut previous = String::new();
    for i in inventory {
        exact(i, &["category", "item_id", "count"])?;
        if !id(&i["category"]) || !id(&i["item_id"]) || !integer(&i["count"], 10000) {
            return bad();
        }
        let key = format!(
            "{}\0{}",
            i["category"].as_str().unwrap(),
            i["item_id"].as_str().unwrap()
        );
        if key.encode_utf16().cmp(previous.encode_utf16()) != std::cmp::Ordering::Greater {
            return bad();
        }
        previous = key;
    }
    if claims.iter().any(|v| !id(v))
        || claims.windows(2).any(|w| {
            w[0].as_str()
                .unwrap()
                .encode_utf16()
                .cmp(w[1].as_str().unwrap().encode_utf16())
                != std::cmp::Ordering::Less
        })
    {
        return bad();
    }
    streak(&v["global_streak"])
}
/// A loss consumes the prior series. Its identity/day is the first day on which
/// the missed writing day is final, independent of when a device notices it.
/// engine.apply_global_streak_freeze: only the history half of the atomic
/// item/history operation. The caller must prove project/group eligibility and
/// consume exactly one inventory item in the same owner transaction.
pub fn global_freeze_after(before: &Value, writing_day: &str) -> Result<Value> {
    streak(before)?;
    let today = crate::streaks::date_days(writing_day).ok_or("invalid_game_payload")?;
    let history = before["history"].as_array().ok_or("invalid_game_payload")?;
    let last = history
        .last()
        .and_then(|v| v["day"].as_str())
        .and_then(crate::streaks::date_days)
        .ok_or("game_invalid_rule")?;
    if before["enabled"] != true || last + 1 != today {
        return Err("game_invalid_rule".into());
    }
    let mut after = before.clone();
    after["history"]
        .as_array_mut()
        .ok_or("invalid_game_payload")?
        .push(json!({"day":writing_day,"frozen":true}));
    after["freezes"] = json!(history.iter().filter(|v| v["frozen"] == true).count() + 1);
    // The Python command does not award a day bonus or change maximum/loss
    // markers. Status rendering/reconciliation remains a separate operation.
    streak(&after)?;
    Ok(after)
}

fn project_day(action: &Value, header: &Value) -> Result<()> {
    if action["kind"] == "auto_freeze" {
        exact(
            action,
            &[
                "kind",
                "writing_day",
                "project_id",
                "targets",
                "before_count",
                "after_count",
            ],
        )?;
        if !integer(&action["before_count"], 10_000)
            || action["before_count"] == 0
            || action["after_count"].as_u64() != Some(action["before_count"].as_u64().unwrap() - 1)
        {
            return bad();
        }
    } else {
        exact(action, &["kind", "writing_day", "project_id", "targets"])?;
    }
    let targets = action["targets"].as_array().ok_or("invalid_game_payload")?;
    if !id(&action["project_id"])
        || !day(&action["writing_day"])
        || targets.is_empty()
        || targets.len() > 512
    {
        return bad();
    }
    let mut previous = "";
    let mut sources = std::collections::HashSet::new();
    for target in targets {
        exact(target, &["stage_id", "project_event_id"])?;
        let source = &target["project_event_id"];
        if !uuid(source)
            || *source == header["event_id"]
            || *source == header["parents"][0]
            || !sources.insert(source.as_str().unwrap())
        {
            return bad();
        }
        if target["stage_id"].is_null() && targets.len() == 1 {
            continue;
        }
        let stage = target["stage_id"].as_str().ok_or("invalid_game_payload")?;
        if !id(&target["stage_id"]) || stage.encode_utf16().cmp(previous.encode_utf16()).is_le() {
            return bad();
        }
        previous = stage;
    }
    Ok(())
}

pub fn loss_after(before: &Value, writing_day: &str) -> Result<Value> {
    streak(before)?;
    let history = before["history"].as_array().ok_or("invalid_game_payload")?;
    let last = history
        .last()
        .and_then(|v| v["day"].as_str())
        .and_then(crate::streaks::date_days)
        .ok_or("game_invalid_rule")?;
    let today = crate::streaks::date_days(writing_day).ok_or("invalid_game_payload")?;
    if before["enabled"] != true || last + 2 > today {
        return Err("game_invalid_rule".into());
    }
    if before["lost_day"]
        .as_str()
        .and_then(crate::streaks::date_days)
        .is_some_and(|d| d >= last)
    {
        return Err("game_invalid_rule".into());
    }
    let mut after = before.clone();
    after["history"] = json!([]);
    after["lost_day"] = json!(crate::streaks::date_from_days(last + 2));
    after["lost_length"] = json!(history.len());
    after["freezes"] = json!(0);
    after["maximum"] = json!(before["maximum"]
        .as_u64()
        .unwrap_or(0)
        .max(history.len() as u64));
    Ok(after)
}
pub fn validate(e: &Value) -> Result<()> {
    exact(e, &["version", "header", "action"])?;
    let h = &e["header"];
    let project = h["scope"] == "project";
    let mut keys = vec![
        "account_id",
        "device_id",
        "event_id",
        "entity_id",
        "parents",
        "revision",
        "updated_at",
        "rule",
        "scope",
    ];
    if project {
        keys.extend([
            "project_id",
            "stage_id",
            "bootstrap_id",
            "metadata_event_id",
            "stage_event_ids",
        ]);
    } else {
        keys.push("entity_type");
    }
    exact(h, &keys)?;
    if !(e["version"] == 1
        || (!project
            && e["version"] == 25
            && h["rule"] == "native-game-v1"
            && e["action"]["kind"] == "local_activity_day")
        || (project
            && e["version"] == 24
            && h["rule"] == "native-game-v1"
            && e["action"]["kind"] == "writing")
        || (matches!(e["version"].as_u64(), Some(23 | 24))
            && !project
            && matches!(
                e["action"]["kind"].as_str(),
                Some("reward" | "global_streak")
            )
            && h["rule"] == "native-game-v1")
        || (e["version"] == 22
            && !project
            && matches!(
                e["action"]["kind"].as_str(),
                Some("auto_freeze" | "planned_day")
            )
            && h["rule"] == "native-game-v1")
        || (matches!(e["version"].as_u64(), Some(20 | 21))
            && !project
            && e["action"]["kind"] == "merge"
            && h["rule"] == "native-game-v1")
        || (e["version"] == 5
            && !project
            && matches!(
                e["action"]["kind"].as_str(),
                Some("genesis" | "adopt_local")
            ))
        || ((e["version"] == 15 || e["version"] == 16 || e["version"] == 18)
            && !project
            && matches!(
                e["action"]["kind"].as_str(),
                Some("genesis" | "adopt_local")
            ))
        || (e["version"] == 14
            && !project
            && (matches!(
                e["action"]["kind"].as_str(),
                Some("genesis" | "adopt_local")
            ) || e["action"]["kind"] == "creative" && h["rule"] == "native-game-v1"))
        || (e["version"] == 13
            && !project
            && (matches!(
                e["action"]["kind"].as_str(),
                Some("genesis" | "adopt_local")
            ) || matches!(
                e["action"]["kind"].as_str(),
                Some("daily" | "challenge_focus")
            ) && h["rule"] == "native-game-v1"))
        || (e["version"] == 12
            && !project
            && (matches!(
                e["action"]["kind"].as_str(),
                Some("genesis" | "adopt_local")
            ) || e["action"]["kind"] == "specialization" && h["rule"] == "native-game-v1"))
        || (e["version"] == 11
            && !project
            && (matches!(
                e["action"]["kind"].as_str(),
                Some("genesis" | "adopt_local")
            ) || matches!(
                e["action"]["kind"].as_str(),
                Some("session_start" | "session_finish" | "session_cancel" | "session_spark")
            ) && h["rule"] == "native-game-v1"))
        || (e["version"] == 10
            && !project
            && (matches!(
                e["action"]["kind"].as_str(),
                Some("genesis" | "adopt_local")
            ) || e["action"]["kind"] == "weekly" && h["rule"] == "native-game-v1"))
        || ((e["version"] == 9 || e["version"] == 19)
            && !project
            && (matches!(
                e["action"]["kind"].as_str(),
                Some("genesis" | "adopt_local")
            ) || e["action"]["kind"] == "bank" && h["rule"] == "native-game-v1"))
        || (e["version"] == 8
            && !project
            && (matches!(
                e["action"]["kind"].as_str(),
                Some("genesis" | "adopt_local")
            ) || e["action"]["kind"] == "quest" && h["rule"] == "native-game-v1"))
        || (e["version"] == 7
            && !project
            && (matches!(
                e["action"]["kind"].as_str(),
                Some("genesis" | "adopt_local")
            ) || e["action"]["kind"] == "award" && h["rule"] == "native-game-v1"))
        || (e["version"] == 6
            && !project
            && e["action"]["kind"] == "creative_surge"
            && h["rule"] == "native-game-v1")
        || (e["version"] == 4 || e["version"] == 15 || e["version"] == 16 || e["version"] == 17)
            && !project
            && e["action"]["kind"] == "inventory"
            && e["action"]["operation"] == "use"
            && h["rule"] == "native-game-v1"
        || e["version"] == 3
            && !project
            && e["action"]["kind"] == "skill"
            && h["rule"] == "native-game-v1"
        || e["version"] == 2
            && !project
            && e["action"]["kind"] == "global_streak"
            && h["rule"] == "native-game-v1")
        || !uuid(&h["account_id"])
        || !uuid(&h["device_id"])
        || !uuid(&h["event_id"])
        || !id(&h["entity_id"])
        || !time(&h["updated_at"])
        || !integer(&h["revision"], 9007199254740991)
        || h["revision"] == 0
        || !matches!(
            h["rule"].as_str(),
            Some("legacy-game-v1" | "native-game-v1" | "python-game-v1")
        )
    {
        return bad();
    }
    heads(&h["parents"], false)?;
    let parents = h["parents"].as_array().unwrap();
    if parents.contains(&h["event_id"]) {
        return bad();
    }
    if project {
        heads(&h["stage_event_ids"], false)?;
        let owner = if h["stage_id"].is_null() {
            "project".into()
        } else {
            format!("stage:{}", h["stage_id"].as_str().unwrap_or(""))
        };
        if !id(&h["project_id"])
            || !h["stage_id"].is_null() && !id(&h["stage_id"])
            || !uuid(&h["bootstrap_id"])
            || !uuid(&h["metadata_event_id"])
            || h["stage_id"].is_null() != h["stage_event_ids"].as_array().unwrap().is_empty()
            || h["entity_id"] != format!("game:{owner}:{}", h["event_id"].as_str().unwrap())
        {
            return bad();
        }
    } else if h["scope"] != "account"
        || h["entity_type"] != "account_game"
        || h["entity_id"] != format!("game:{}", h["event_id"].as_str().unwrap())
    {
        return bad();
    }
    let a = &e["action"];
    let kind = a["kind"].as_str().ok_or("invalid_game_payload")?;
    let genesis = kind == "genesis";
    let adoption = kind == "adopt_local";
    let merge = kind == "merge";
    if merge && (!matches!(e["version"].as_u64(), Some(20 | 21)) || parents.len() < 2) {
        return bad();
    }
    let resolution = kind == "resolution" || merge;
    if if genesis {
        !parents.is_empty() || h["revision"] != 1
    } else {
        parents.is_empty() || h["revision"].as_u64().unwrap() < 2
    } {
        return bad();
    }
    if (genesis || adoption) != (h["rule"] == "legacy-game-v1") {
        return bad();
    }
    if !genesis && !adoption && !resolution && parents.len() != 1 {
        return bad();
    }
    if resolution {
        exact(a, &["kind", "selected_event_id"])?;
        if !uuid(&a["selected_event_id"]) || !parents.contains(&a["selected_event_id"]) {
            return bad();
        }
        return Ok(());
    }
    if kind == "compensation" {
        exact(a, &["kind", "target_action_id", "reward"])?;
        if !uuid(&a["target_action_id"]) {
            return bad();
        }
        return reward(&a["reward"], true);
    }
    match (project, kind) {
        (false, "local_activity_day") if e["version"] == 25 => {
            exact(
                a,
                &[
                    "kind",
                    "writing_day",
                    "rewards_enabled",
                    "utc_offset_minutes",
                ],
            )?;
            if !day(&a["writing_day"])
                || !a["rewards_enabled"].is_boolean()
                || !a["utc_offset_minutes"]
                    .as_i64()
                    .is_some_and(|n| (-840..=840).contains(&n))
            {
                return bad();
            }
            // The configured start of a writing day can move the date back
            // by one day relative to the device's local wall clock.
            let at = h["updated_at"].as_str().ok_or("invalid_game_payload")?;
            let writing_day = a["writing_day"].as_str().ok_or("invalid_game_payload")?;
            let offset = a["utc_offset_minutes"]
                .as_i64()
                .ok_or("invalid_game_payload")?;
            let epoch = crate::game::iso_epoch_seconds(at).ok_or("invalid_game_payload")?;
            let today = (epoch + offset * 60).div_euclid(86400);
            let date = crate::streaks::date_days(writing_day).ok_or("invalid_game_payload")?;
            if at.starts_with("0000-")
                || writing_day.starts_with("0000-")
                || !(0..=1).contains(&(today - date))
            {
                return bad();
            }
        }
        (true, "genesis" | "adopt_local") => {
            exact(a, &["kind", "base", "completion_claimed"])?;
            streak(&a["base"])?;
            if !a["completion_claimed"].is_boolean() {
                return bad();
            }
        }
        (false, "genesis" | "adopt_local") => {
            exact(a, &["kind", "base"])?;
            base(
                &a["base"],
                e["version"].as_u64().ok_or("invalid_game_payload")?,
                false,
            )?;
        }
        (true, "writing") => {
            let activity = e["version"] == 24;
            let mut keys = vec![
                "kind",
                "progress_event_id",
                "progress_entity_id",
                "fact",
                "inspiration",
                "writing_bonus",
                "coin_coefficient",
                "experience_coefficient",
                "reward",
            ];
            if activity {
                keys.extend(["activity_threshold", "rewards_enabled"]);
                let threshold = &a["activity_threshold"];
                if !a["rewards_enabled"].is_boolean()
                    || (!threshold.is_null()
                        && (!integer(threshold, 1_000_000_000) || threshold == 0))
                {
                    return bad();
                }
            }
            if !uuid(&a["progress_event_id"]) {
                return bad();
            }
            if activity && a.get("stage_progress").is_some() {
                keys.push("stage_progress");
                let Some(refs) = a["stage_progress"].as_array() else {
                    return bad();
                };
                if !h["stage_id"].is_null() || refs.is_empty() || refs.len() > 512 {
                    return bad();
                }
                let mut previous = "";
                let mut current = false;
                for item in refs {
                    exact(item, &["stage_id", "progress_event_id"])?;
                    let stage = item["stage_id"].as_str().unwrap_or_default();
                    if !id(&item["stage_id"])
                        || !uuid(&item["progress_event_id"])
                        || stage.encode_utf16().cmp(previous.encode_utf16()).is_le()
                    {
                        return bad();
                    }
                    previous = stage;
                    if a["progress_entity_id"] == progress_codec::scope_id(Some(stage))
                        && a["progress_event_id"] == item["progress_event_id"]
                    {
                        current = true;
                    }
                }
                if !current {
                    return bad();
                }
            } else if a["progress_entity_id"] != progress_codec::scope_id(h["stage_id"].as_str()) {
                return bad();
            }
            exact(a, &keys)?;
            let f = &a["fact"];
            let mut fields = vec![
                "entry_id",
                "new_total",
                "delta",
                "unit",
                "occurred_at",
                "writing_time",
                "writing_day",
            ];
            let delta = amount(&f["delta"], activity)?;
            let edited = activity && f.get("edited_symbols").is_some();
            if edited {
                fields.push("edited_symbols");
                if !integer(&f["edited_symbols"], 1_000_000_000)
                    || f["edited_symbols"] == 0
                    || i128::from(f["edited_symbols"].as_u64().unwrap_or(0)) * 1_000_000
                        < delta.abs()
                {
                    return bad();
                }
            }
            exact(f, &fields)?;
            if !id(&f["entry_id"])
                || !matches!(
                    f["unit"].as_str(),
                    Some("symbols" | "A4" | "author_list" | "ficbook_pages")
                )
                || !day(&f["writing_day"])
                || !time(&f["occurred_at"])
                || !f["writing_time"].is_null()
                || (delta == 0 && !edited)
            {
                return bad();
            }
            amount(&f["new_total"], false)?;
            if amount(&a["inspiration"], false)? > 100_000_000 {
                return bad();
            }
            for k in [
                "writing_bonus",
                "coin_coefficient",
                "experience_coefficient",
            ] {
                amount(&a[k], false)?;
            }
            reward(&a["reward"], false)?;
        }
        (true, "completion") => {
            exact(
                a,
                &[
                    "kind",
                    "completion_id",
                    "progress_event_id",
                    "progress_entity_id",
                    "total_symbols",
                    "reward",
                ],
            )?;
            if !uuid(&a["progress_event_id"])
                || a["progress_entity_id"] != progress_codec::scope_id(h["stage_id"].as_str())
                || a["completion_id"]
                    != format!(
                        "completion:{}",
                        canonical(&json!([h["project_id"], h["stage_id"]]))
                    )
            {
                return bad();
            }
            amount(&a["total_symbols"], false)?;
            reward(&a["reward"], false)?;
        }
        (true, "streak") | (false, "global_streak") => {
            let refs = if project {
                "progress_event_ids"
            } else {
                "project_action_ids"
            };
            exact(
                a,
                &["kind", "writing_day", refs, "before", "after", "reward"],
            )?;
            if !day(&a["writing_day"]) {
                return bad();
            }
            heads(&a[refs], e["version"] != 2)?;
            if matches!(e["version"].as_u64(), Some(23 | 24))
                && a[refs].as_array().is_none_or(|v| v.len() != 1)
            {
                return bad();
            }
            if e["version"] == 2 {
                if a[refs] != json!([])
                    || a["reward"] != json!({"coins":"0.000000","experience":"0.000000"})
                {
                    return bad();
                }
                let expected = loss_after(
                    &a["before"],
                    a["writing_day"].as_str().ok_or("invalid_game_payload")?,
                )?;
                if a["after"] != expected {
                    return bad();
                }
            }
            streak(&a["before"])?;
            streak(&a["after"])?;
            reward(&a["reward"], false)?;
        }
        (true, "freeze") => {
            exact(
                a,
                &[
                    "kind",
                    "writing_day",
                    "account_action_id",
                    "before",
                    "after",
                ],
            )?;
            if !day(&a["writing_day"]) || !uuid(&a["account_action_id"]) {
                return bad();
            }
            streak(&a["before"])?;
            streak(&a["after"])?;
        }
        (false, "reward") => {
            let mut keys = vec![
                "kind",
                "reward_id",
                "project_id",
                "project_action_id",
                "reward",
            ];
            if matches!(e["version"].as_u64(), Some(23 | 24)) {
                if e["version"] == 24 {
                    keys.push("goal_symbols");
                    amount(&a["goal_symbols"], false)?;
                }
                keys.extend(["streak_days", "utc_offset_minutes"]);
                if !integer(&a["streak_days"], 4096)
                    || !a["utc_offset_minutes"]
                        .as_i64()
                        .is_some_and(|n| (-840..=840).contains(&n))
                {
                    return bad();
                }
            }
            exact(a, &keys)?;
            if !id(&a["project_id"])
                || !uuid(&a["project_action_id"])
                || a["reward_id"] != format!("reward:{}", a["project_action_id"].as_str().unwrap())
            {
                return bad();
            }
            reward(&a["reward"], false)?;
        }
        (false, "creative") if e["version"] == 14 => {
            exact(a, &["kind", "choice", "success", "resolved_at"])?;
            if !idea(a) {
                return bad();
            }
        }
        (false, "challenge_focus") if e["version"] == 13 => exact(a, &["kind"])?,
        (false, "daily") if e["version"] == 13 => {
            exact(a, &["kind", "id"])?;
            if !daily_id(&a["id"]) {
                return bad();
            }
        }
        (false, "specialization") if e["version"] == 12 => {
            exact(a, &["kind", "id", "at", "activate"])?;
            if !specialty(&a["id"]) || !session_time(&a["at"]) || !a["activate"].is_boolean() {
                return bad();
            }
        }
        (false, "session_start") if e["version"] == 11 => {
            exact(a, &["kind", "session"])?;
            session_row(&a["session"], false)?;
            if a["session"]["progress"] != "0.000000" {
                return bad();
            }
        }
        (false, "session_cancel" | "session_spark") if e["version"] == 11 => exact(a, &["kind"])?,
        (false, "session_finish") if e["version"] == 11 => {
            exact(a, &["kind", "at"])?;
            if !session_time(&a["at"]) {
                return bad();
            }
        }
        (false, "weekly") if e["version"] == 10 => {
            exact(a, &["kind", "key", "week_start"])?;
            weekly(a)?;
        }
        (false, "bank") if e["version"] == 9 || e["version"] == 19 => crate::game_bank::action(a)?,
        (false, "quest") if e["version"] == 8 => {
            exact(a, &["kind", "id", "start", "started_at"])?;
            if !id(&a["id"])
                || !a["start"].is_boolean()
                || if a["start"] == true {
                    !time(&a["started_at"])
                } else {
                    !a["started_at"].is_null()
                }
            {
                return bad();
            }
        }
        (false, "award") if e["version"] == 7 => crate::game_awards::action(a)?,
        (false, "creative_surge") => {
            exact(a, &["kind", "before_inspiration"])?;
            if e["version"] != 6 || amount(&a["before_inspiration"], false)? < 30_000_000 {
                return bad();
            }
        }
        (false, "skill") => {
            exact(a, &["kind", "skill_id", "points", "before_available"])?;
            if e["version"] != 3
                || !matches!(
                    a["skill_id"].as_str(),
                    Some("productivity" | "profitability" | "endurance")
                )
                || !integer(&a["points"], 10_000)
                || a["points"] == 0
                || !integer(&a["before_available"], 1_000_000)
            {
                return bad();
            }
        }
        (false, "inventory") => {
            let mut keys = vec![
                "kind",
                "operation",
                "category",
                "item_id",
                "count",
                "unit_price",
                "before_count",
                "after_count",
                "coins_delta",
            ];
            if e["version"] == 17
                && (a["operation"] != "use"
                    || a["category"] != "Предметы"
                    || a["item_id"] != "Жетон новой цели"
                    || a["count"] != 1)
            {
                return bad();
            }
            if e["version"] == 16 {
                keys.push("result");
                if a["category"] == "Предметы" && a["item_id"] == "Лотерейный билет"
                {
                    draw_total(&a["result"])?;
                    if a["count"] != a["result"].as_array().unwrap().len() {
                        return bad();
                    }
                } else if a["category"] != "Зелья"
                    || !session_time(&a["result"])
                    || crate::game::timed_buff(
                        a["item_id"].as_str().unwrap_or(""),
                        a["result"].as_str().unwrap(),
                    )
                    .is_none()
                {
                    return bad();
                }
            }
            exact(a, &keys)?;
            if !matches!(a["operation"].as_str(), Some("buy" | "sell" | "use"))
                || (a["operation"] == "use"
                    && e["version"] != 4
                    && e["version"] != 15
                    && e["version"] != 16
                    && e["version"] != 17)
                || !id(&a["category"])
                || !id(&a["item_id"])
                || !integer(&a["count"], 10000)
                || a["count"] == 0
                || !integer(&a["before_count"], 10000)
                || !integer(&a["after_count"], 10000)
            {
                return bad();
            }
            let delta = a["count"].as_i64().unwrap() * if a["operation"] == "buy" { 1 } else { -1 };
            if a["after_count"].as_i64().unwrap() != a["before_count"].as_i64().unwrap() + delta {
                return bad();
            }
            amount(&a["unit_price"], false)?;
            amount(&a["coins_delta"], true)?;
        }
        (false, "auto_freeze" | "planned_day") if e["version"] == 22 => project_day(a, h)?,
        (false, "freeze") => {
            exact(
                a,
                &[
                    "kind",
                    "writing_day",
                    "project_id",
                    "project_action_id",
                    "before_count",
                    "after_count",
                    "before",
                    "after",
                ],
            )?;
            if !day(&a["writing_day"])
                || !integer(&a["before_count"], 10000)
                || a["before_count"] == 0
                || a["after_count"].as_u64() != Some(a["before_count"].as_u64().unwrap() - 1)
            {
                return bad();
            }
            if a["project_id"].is_null() {
                if !a["project_action_id"].is_null()
                    || a["before"].is_null()
                    || a["after"].is_null()
                {
                    return bad();
                }
                streak(&a["before"])?;
                streak(&a["after"])?;
            } else if !id(&a["project_id"])
                || !uuid(&a["project_action_id"])
                || !a["before"].is_null()
                || !a["after"].is_null()
            {
                return bad();
            }
        }
        _ => return Err("game_action_unsupported".into()),
    }
    Ok(())
}
pub fn frame(e: &Value) -> Result<Vec<u8>> {
    validate(e)?;
    let bytes = canonical(e).into_bytes();
    if bytes.len() + 20 > MAX_FRAME_BYTES {
        return Err("game_resource_limit".into());
    }
    let codec = if e["header"]["scope"] == "project" {
        PROJECT_CODEC
    } else {
        ACCOUNT_CODEC
    };
    let mut out = b"WORTA-C1".to_vec();
    out.extend([1, codec, 1, 0]);
    out.extend((bytes.len() as u32).to_be_bytes());
    out.extend((bytes.len() as u32).to_be_bytes());
    out.extend(bytes);
    Ok(out)
}
pub fn unframe(f: &[u8], project: bool) -> Result<Value> {
    let normalized;
    let f = if f.len() >= 20
        && f[11] != 0
        && [if project { 12 } else { 13 }].contains(&f[9])
        && [1].contains(&f[10])
    {
        normalized = crate::frame_compression::normalize_authenticated_frame(
            f,
            &[if project { 12 } else { 13 }],
            &[1],
            MAX_FRAME_BYTES - 20,
        )
        .map_err(str::to_string)?;
        normalized.as_slice()
    } else {
        f
    };

    if f.len() > MAX_FRAME_BYTES {
        return Err("game_resource_limit".into());
    }
    let codec = if project {
        PROJECT_CODEC
    } else {
        ACCOUNT_CODEC
    };
    if f.len() < 20 || &f[..8] != b"WORTA-C1" || f[8..12] != [1, codec, 1, 0] {
        return Err("game_codec_unsupported".into());
    }
    if u32::from_be_bytes(f[12..16].try_into().unwrap()) as usize != f.len() - 20
        || f[12..16] != f[16..20]
    {
        return bad();
    }
    let e: Value = serde_json::from_slice(&f[20..]).map_err(|_| "invalid_game_payload")?;
    validate(&e)?;
    if (e["header"]["scope"] == "project") != project || canonical(&e).as_bytes() != &f[20..] {
        return bad();
    }
    Ok(e)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn examples() -> Vec<Value> {
        let f: Value = serde_json::from_str(include_str!(
            "../../src/cloud/__fixtures__/gameCodecV1.json"
        ))
        .unwrap();
        f["examples"].as_array().unwrap().clone()
    }
    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }
    #[test]
    fn game_codec_cross_language_vectors() {
        for v in examples() {
            let e = &v["event"];
            let project = e["header"]["scope"] == "project";
            let f = frame(e).unwrap();
            assert_eq!(
                canonical(e),
                v["canonical_json"].as_str().unwrap(),
                "{}",
                v["name"]
            );
            assert_eq!(hex(&f), v["frame_hex"].as_str().unwrap(), "{}", v["name"]);
            assert_eq!(&unframe(&f, project).unwrap(), e);
            assert_eq!(unframe(&f, !project).unwrap_err(), "game_codec_unsupported");
            for id in 1..=11 {
                let mut bad = f.clone();
                bad[9] = id;
                assert!(unframe(&bad, project).is_err());
            }
            for path in [None, Some("header"), Some("action")] {
                let mut e = e.clone();
                let node = if let Some(p) = path {
                    &mut e[p]
                } else {
                    &mut e
                };
                node["extra"] = json!({"raw_snapshot": true});
                assert!(validate(&e).is_err());
            }
            let mut wrong = e.clone();
            wrong["header"]["entity_id"] = json!("foreign");
            assert!(validate(&wrong).is_err());
        }
    }
    #[test]
    fn game_codec_malformed_resource_negatives() {
        let mut e = examples()[0]["event"].clone();
        let f = frame(&e).unwrap();
        for offset in [8, 10, 11, 12, 16, 21] {
            let mut bad = f.clone();
            bad[offset] ^= 255;
            assert!(unframe(&bad, true).is_err());
        }
        assert_eq!(
            unframe(&vec![0; MAX_FRAME_BYTES + 1], true).unwrap_err(),
            "game_resource_limit"
        );
        e["action"]["base"]["history"] =
            json!(vec![json!({"day":"2026-10-01","frozen":false}); 4097]);
        assert_eq!(validate(&e).unwrap_err(), "game_resource_limit");
        let mut writing = examples()[2]["event"].clone();
        writing["action"]["fact"]["delta"] = json!("-0.000000");
        assert!(validate(&writing).is_err());
        writing["action"]["fact"]["delta"] = json!("1000000000001.000000");
        assert!(validate(&writing).is_err());
        let deep = format!("{}0{}", "[".repeat(129), "]".repeat(129));
        let body = deep.as_bytes();
        let mut f = b"WORTA-C1".to_vec();
        f.extend([1, 12, 1, 0]);
        f.extend((body.len() as u32).to_be_bytes());
        f.extend((body.len() as u32).to_be_bytes());
        f.extend(body);
        assert!(unframe(&f, true).is_err());
    }
    #[test]
    fn game_codec_inventory_claim_order_and_scope() {
        let mut e = examples()
            .into_iter()
            .find(|v| v["name"] == "account-genesis")
            .unwrap()["event"]
            .clone();
        // Ordering is UTF-16 in both runtimes, including non-BMP identities.
        e["action"]["base"]["completion_claims"] = json!(["😀", "\u{e000}"]);
        assert!(validate(&e).is_ok());
        e["action"]["base"]["completion_claims"] = json!(["\u{e000}", "😀"]);
        assert!(validate(&e).is_err());
        let mut e = examples()
            .into_iter()
            .find(|v| v["name"] == "stage-completion")
            .unwrap()["event"]
            .clone();
        e["header"]["stage_id"] = json!("project");
        e["action"]["progress_entity_id"] = json!("stage:project");
        e["header"]["entity_id"] = json!(format!(
            "game:stage:project:{}",
            e["header"]["event_id"].as_str().unwrap()
        ));
        e["action"]["completion_id"] = json!("completion:[\"p\",null]");
        assert!(validate(&e).is_err());
        e["action"]["completion_id"] = json!("completion:[\"p\",\"project\"]");
        assert!(validate(&e).is_ok());
    }
}

#[cfg(test)]
mod global_freeze_parity_tests {
    use super::*;
    #[test]
    fn global_freeze_extends_yesterday_once_without_rewards_or_marker_rewrite() {
        let before = json!({"history":[{"day":"2026-11-04","frozen":false},{"day":"2026-11-05","frozen":true}],"maximum":2,"freezes":1,"enabled":true,"last_reward_day":"2026-11-04","lost_day":null,"lost_length":0});
        let after = global_freeze_after(&before, "2026-11-06").unwrap();
        assert_eq!(
            after["history"][2],
            json!({"day":"2026-11-06","frozen":true})
        );
        assert_eq!(after["freezes"], 2);
        for key in [
            "maximum",
            "last_reward_day",
            "lost_day",
            "lost_length",
            "enabled",
        ] {
            assert_eq!(after[key], before[key]);
        }
        assert!(global_freeze_after(&after, "2026-11-06").is_err());
        assert!(global_freeze_after(&before, "2026-11-07").is_err());
        let mut off = before.clone();
        off["enabled"] = json!(false);
        assert!(global_freeze_after(&off, "2026-11-06").is_err());
        assert_eq!(before["history"].as_array().unwrap().len(), 2);
    }
}
