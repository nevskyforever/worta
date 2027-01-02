//! C18.5.06 immutable Game history. Runtime activation is gated separately.
//! No compatibility snapshot can manufacture authenticated source history.
use crate::{
    document_codec::canonical, game_codec as codec, progress_codec,
    project_metadata_sync as metadata,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
mod automatic;
mod display_streak;
pub(crate) use display_streak::{display_global_streak, validate_calendar_day, FreezeHistory};
mod merge;
mod recovery;
mod series_choice;
mod streak_rewards;
pub use automatic::reconcile_latest;
pub(crate) use streak_rewards::price_credit;
type Result<T> = std::result::Result<T, String>;
pub const MAX_ANCESTRY: usize = 65536;
pub const MAX_HISTORY_BYTES: usize = 64 * 1024 * 1024;
fn sql(_: rusqlite::Error) -> String {
    "game_storage_error".into()
}
fn text<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key].as_str().ok_or("invalid_game_payload".into())
}
fn ids(e: &Value) -> Result<Vec<String>> {
    e["header"]["parents"]
        .as_array()
        .ok_or("invalid_game_payload")?
        .iter()
        .map(|v| {
            v.as_str()
                .map(str::to_owned)
                .ok_or("invalid_game_payload".into())
        })
        .collect()
}
pub fn owner(e: &Value) -> String {
    if e["header"]["scope"] == "account" {
        "account".into()
    } else {
        canonical(&json!([e["header"]["project_id"], e["header"]["stage_id"]]))
    }
}
/// Length-delimited canonical tuple and a fixed domain avoid ambiguous concatenation.
/// Identity depends only on authenticated semantic source, never insertion or retry time.
pub fn stable_action_id(account: &str, kind: &str, source: &Value) -> String {
    let material = canonical(&json!(["WORTA/C18/game/action/1", account, kind, source]));
    let hash = Sha256::digest(material.as_bytes());
    let mut b: [u8; 16] = hash[..16].try_into().unwrap();
    b[6] = (b[6] & 0x0f) | 0x50;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|v| format!("{v:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &h[..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..]
    )
}
pub fn loss_id(account: &str, before: &Value) -> String {
    stable_action_id(account, "global_streak_loss", before)
}

fn calendar_action_id(e: &Value) -> Option<String> {
    let h = &e["header"];
    let a = &e["action"];
    let user = h["account_id"].as_str()?;
    if h["scope"] != "account" || h["rule"] != "native-game-v1" {
        return None;
    }
    match (e["version"].as_u64()?, a["kind"].as_str()?) {
        (25, "local_activity_day") => Some(local_day_id(
            user,
            h["device_id"].as_str()?,
            h["parents"][0].as_str()?,
            a["writing_day"].as_str()?,
        )),
        (2, "global_streak") => Some(loss_id(user, &a["before"])),
        (1, "freeze") if a["project_id"].is_null() => Some(stable_action_id(
            user,
            "global_freeze",
            &json!([a["writing_day"], a["before"], a["before_count"]]),
        )),
        (22, kind @ ("auto_freeze" | "planned_day")) => Some(stable_action_id(
            user,
            kind,
            &json!([
                h["parents"][0],
                a["writing_day"],
                a["project_id"],
                a["targets"]
            ]),
        )),
        _ => None,
    }
}
pub(crate) fn local_day_id(user: &str, device: &str, parent: &str, day: &str) -> String {
    stable_action_id(user, "local_activity_day", &json!([device, parent, day]))
}
pub fn tips(db: &Connection, account: &str, key: &str) -> Result<Vec<String>> {
    let mut q = db.prepare("SELECT event_id FROM cloud_game_tips WHERE account_id=?1 AND owner_key=?2 ORDER BY event_id").map_err(sql)?;
    let rows = q
        .query_map(params![account, key], |r| r.get(0))
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
    Ok(rows)
}
fn event(db: &Connection, account: &str, id: &str) -> Result<Value> {
    let (frame, scope): (Vec<u8>, String) = db
        .prepare_cached("SELECT canonical_frame,scope FROM cloud_game_events WHERE account_id=?1 AND event_id=?2")
        .map_err(sql)?
        .query_row(params![account, id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional().map_err(sql)?.ok_or("game_parent_unknown")?;
    codec::unframe(&frame, scope == "project")
}
/// Caller supplies a transaction. An existing identity is reusable only with exact bytes.
pub fn preserve(db: &Connection, account: &str, e: &Value, state: &str) -> Result<bool> {
    if !matches!(state, "unsealed" | "waiting") {
        return Err("game_scope_mismatch".into());
    }
    let frame = codec::frame(e)?;
    let h = &e["header"];
    let id = text(h, "event_id")?;
    let prior: Option<Vec<u8>> = db
        .query_row(
            "SELECT canonical_frame FROM cloud_game_events WHERE account_id=?1 AND event_id=?2",
            params![account, id],
            |r| r.get(0),
        )
        .optional()
        .map_err(sql)?;
    if let Some(prior) = prior {
        return if prior == frame {
            Ok(false)
        } else {
            Err("game_exact_replay_mismatch".into())
        };
    }
    db.execute("INSERT INTO cloud_game_events(account_id,event_id,scope,owner_key,project_id,stage_id,entity_id,canonical_frame,parents_json,revision,state) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",params![account,id,text(h,"scope")?,owner(e),h["project_id"].as_str(),h["stage_id"].as_str(),text(h,"entity_id")?,frame,canonical(&h["parents"]),h["revision"].as_i64().ok_or("invalid_game_payload")?,state]).map_err(sql)?;
    Ok(true)
}
fn amount(v: &Value) -> Result<i128> {
    progress_codec::micros(v.as_str().ok_or("invalid_game_payload")?)
        .map_err(|_| "game_invalid_rule".into())
}
fn change(v: &mut Value, field: &str, delta: i128) -> Result<()> {
    let n = amount(&v[field])?
        .checked_add(delta)
        .ok_or("game_resource_limit")?;
    // Already committed purchases may create debt. A new spend still needs funds.
    let minimum = if field == "coins" && delta >= 0 {
        -progress_codec::MAX_AMOUNT
    } else {
        0
    };
    if !(minimum..=progress_codec::MAX_AMOUNT).contains(&n) {
        return Err("game_invalid_rule".into());
    }
    v[field] = json!(progress_codec::decimal(n));
    Ok(())
}
fn float(v: &Value) -> Result<f64> {
    Ok(amount(v)? as f64 / 1_000_000.0)
}
fn decimal(n: f64) -> Result<Value> {
    if !n.is_finite() || n < 0.0 || n > 1e12 {
        return Err("game_resource_limit".into());
    }
    // Ceil with a rounding tolerance can yield -0.0. The canonical
    // decimal grammar has exactly one representation of zero.
    let raw = if n == 0.0 {
        "0.000000".to_owned()
    } else {
        format!("{n:.6}")
    };
    amount(&json!(raw))?;
    Ok(json!(raw))
}
fn tenth(n: f64) -> f64 {
    (((n - 1e-9) * 10.0).ceil() / 10.0).max(0.0)
}
/// Legacy loss damage and GUI revival semantics, in the replayable account state.
pub fn loss_health(state: &mut Value, length: u64) -> Result<()> {
    let health = amount(&state["health"])?;
    let max = amount(&state["max_health"])?;
    let remaining = (health.min(max) - i128::from(length) * 5_000_000).max(0);
    state["health"] = json!(progress_codec::decimal(remaining));
    if remaining == 0 {
        let inventory = state["inventory"]
            .as_array_mut()
            .ok_or("invalid_game_payload")?;
        if let Some(i) = inventory.iter().position(|v| {
            v["category"] == "Зелья"
                && v["item_id"] == "Зелье воскрешения"
                && v["count"].as_u64().is_some_and(|n| n > 0)
        }) {
            let count = inventory[i]["count"]
                .as_u64()
                .ok_or("invalid_game_payload")?;
            if count == 1 {
                inventory.remove(i);
            } else {
                inventory[i]["count"] = json!(count - 1);
            }
            state["health"] = state["max_health"].clone();
        }
    }
    Ok(())
}
// A writing action is tied to the plan in effect at that revision. The
// display and global reward use the same threshold, but separate histories.
struct WritingPlan {
    settings: Value,
    aggregate_only: bool,
}

pub(crate) fn aggregate_owner(project: &Value) -> bool {
    project["stages_enabled"] == true
        && project["streak_enabled"] != false
        && crate::daily_goals::has_own_plan(project)
}

pub(crate) fn owner_settings(db: &Connection, account: &str, h: &Value) -> Result<Value> {
    Ok(source_plan(db, account, h)?
        .map(|plan| plan.settings)
        .unwrap_or_default())
}

fn source_plan(db: &Connection, account: &str, h: &Value) -> Result<Option<WritingPlan>> {
    let raw: String = db.prepare_cached(
        "SELECT payload_json FROM cloud_sync_metadata_events WHERE account_id=?1 AND event_id=?2 AND project_id=?3",
    ).map_err(sql)?.query_row(params![account,text(h,"metadata_event_id")?,text(h,"project_id")?],|r|r.get(0)).map_err(sql)?;
    let project: Value = serde_json::from_str(&raw).map_err(|_| "invalid_game_payload")?;
    let aggregate_plan = project["personal_goal"].as_f64().unwrap_or(0.0) > 0.0
        || project["deadline"].as_str().is_some();
    let settings = if let Some(stage) = h["stage_id"].as_str() {
        if project["stages_enabled"] != true {
            return Ok(None);
        }
        let refs = h["stage_event_ids"]
            .as_array()
            .ok_or("invalid_game_payload")?;
        if refs.len() != 1 {
            return Err("game_stage_authority_unresolved".into());
        }
        let bytes:Vec<u8>=db.query_row("SELECT canonical_frame FROM cloud_sync_structural_events WHERE account_id=?1 AND project_id=?2 AND entity_id=?3 AND event_id=?4",params![account,text(h,"project_id")?,stage,refs[0].as_str()],|r|r.get(0)).map_err(sql)?;
        crate::stage_sync::unframe(&bytes)
            .map_err(|_| "game_stage_authority_unresolved")?
            .stage
    } else {
        project
    };
    Ok(Some(WritingPlan {
        settings,
        aggregate_only: h["stage_id"].is_string() && aggregate_plan,
    }))
}

fn writing_plan(db: &Connection, account: &str, h: &Value) -> Result<Option<WritingPlan>> {
    Ok(source_plan(db, account, h)?.filter(|plan| {
        let settings = &plan.settings;
        settings["infinite"] != true
            && settings["streak_enabled"] != false
            && matches!(settings["status"].as_str(), Some("active" | "активен"))
    }))
}

impl WritingPlan {
    fn reached(&self, days: i64, total: f64, added: f64) -> Result<bool> {
        let settings = &self.settings;
        let aggregate_plan = self.aggregate_only;
        let base = total - added;
        let factor = match settings["unit"].as_str() {
            Some("symbols") => 1.0,
            Some("A4") => 1800.0,
            Some("author_list") => 40000.0,
            Some("ficbook_pages") => 4500.0,
            _ => return Err("game_invalid_rule".into()),
        };
        let personal = settings["personal_goal"].as_f64().unwrap_or(0.0) * factor;
        let deadline = settings["deadline"]
            .as_str()
            .and_then(crate::streaks::date_days);
        let goal = settings["goal"].as_f64().unwrap_or(0.0) * factor;
        if personal == 0.0 && deadline.is_none() && aggregate_plan {
            // The aggregate root needs all contributing Stage facts. A single
            // writing action cannot certify that full group threshold.
            return Err("game_unsupported_local_mutation".into());
        }
        let target = if let Some(end) = deadline {
            if days >= end {
                goal
            } else if personal > 0.0 {
                (base + personal).min(goal)
            } else {
                base + (goal - base).max(0.0) / (end - days + 1) as f64
            }
        } else if personal > 0.0 {
            base + personal
        } else {
            return Ok(false);
        };
        Ok(target > 0.0 && total >= target)
    }
}

/// Recompute eligibility from the exact introducing Progress chain and its
/// structural references. No current mutable total is an authority.
pub fn growth_effect(
    db: &Connection,
    account: &str,
    source: &Value,
    before: &Value,
    pricing: Option<(&Value, u64)>,
) -> Result<Option<(Value, Value)>> {
    let h = &source["header"];
    let a = &source["action"];
    if h["scope"] != "project" || a["kind"] != "writing" || h["rule"] != "native-game-v1" {
        return Err("game_scope_mismatch".into());
    }
    let day = text(&a["fact"], "writing_day")?;
    let days = crate::streaks::date_days(day).ok_or("invalid_game_payload")?;
    let mut after = before["global_streak"].clone();
    if after["enabled"] != true {
        return Ok(None);
    }
    let credited = after["last_reward_day"].as_str();
    if credited.is_some_and(|v| v > day || (v == day && source["version"] != 24)) {
        return Ok(None);
    }
    if (source["version"] == 24) != pricing.is_some_and(|(credit, _)| credit["version"] == 24) {
        return Err("game_invalid_rule".into());
    }
    if let Some((credit, _)) = pricing {
        if credit["version"] == 24 {
            let Some(claim) = FreezeHistory::activity(
                db,
                account,
                source,
                streak_rewards::parent(credit)?,
                true,
            )?
            else {
                return Ok(None);
            };
            let history = claim.previous["history"]
                .as_array()
                .ok_or("invalid_game_payload")?;
            let recent = history
                .last()
                .and_then(|v| v["day"].as_str())
                .and_then(crate::streaks::date_days);
            let global = after["history"].as_array().ok_or("invalid_game_payload")?;
            if global.last().is_some_and(|row| row["day"] == day) {
                // A different local series, or an advance, may have already
                // covered today. Inherit a newly extended longer series once,
                // without paying for today again or disturbing a freeze.
                if global.last().is_some_and(|row| row["frozen"] == true)
                    || recent != Some(days - 1)
                    || history.len() + 1 <= global.len()
                {
                    return Ok(None);
                }
                let mut longer = history.clone();
                longer.push(json!({"day":day,"frozen":false}));
                after["maximum"] = json!(after["maximum"]
                    .as_u64()
                    .unwrap_or_default()
                    .max(longer.len() as u64));
                after["freezes"] = json!(longer.iter().filter(|v| v["frozen"] == true).count());
                after["history"] = Value::Array(longer);
                after["lost_day"] = Value::Null;
                after["lost_length"] = json!(0);
                return Ok(Some((
                    after,
                    json!({"coins":"0.000000","experience":"0.000000"}),
                )));
            }
            if credited == Some(day) {
                return Ok(None);
            }
            if recent.is_some_and(|last| (days - 1..=days).contains(&last))
                && history.len() > after["history"].as_array().map_or(0, Vec::len)
            {
                after["history"] = json!(history);
                after["freezes"] = json!(history.iter().filter(|v| v["frozen"] == true).count());
            }
        } else if FreezeHistory::reward_days(
            db,
            account,
            source,
            streak_rewards::parent(credit)?,
            true,
        )?
        .is_none()
        {
            return Ok(None);
        }
    } else {
        // Preserve the exact eligibility and longer-series import of v1.
        let Some(plan) = writing_plan(db, account, h)? else {
            return Ok(None);
        };
        let chain = crate::progress_sync::chain(
            db,
            account,
            text(h, "project_id")?,
            text(a, "progress_entity_id")?,
            text(a, "progress_event_id")?,
        )?;
        if !chain.migration_complete() {
            return Err("game_dependency_progress_missing".into());
        }
        let total = chain.total()? as f64 / 1e6;
        let added = chain
            .entries
            .iter()
            .filter(|v| v.writing_day == day)
            .try_fold(0i128, |sum, v| {
                Ok::<_, String>(sum + crate::progress_codec::micros(&v.delta)?)
            })? as f64
            / 1e6;
        if !plan.reached(days, total, added)? {
            return Ok(None);
        }
        let project_state = rebuild_chain(db, account, &owner(source), text(h, "event_id")?)?;
        if project_state["streak"]["enabled"] != true {
            return Ok(None);
        }
        let source_last = project_state["streak"]["history"]
            .as_array()
            .and_then(|v| v.last())
            .and_then(|v| v["day"].as_str())
            .and_then(crate::streaks::date_days);
        if source_last.is_some_and(|v| v >= days - 1 && v <= days)
            && project_state["streak"]["history"]
                .as_array()
                .map_or(0, Vec::len)
                > after["history"].as_array().map_or(0, Vec::len)
        {
            after["history"] = project_state["streak"]["history"].clone();
        }
    }
    let rewards = a["rewards_enabled"] != false;
    if !rewards
        && after["history"]
            .as_array()
            .and_then(|rows| rows.last())
            .and_then(|v| v["day"].as_str())
            .and_then(crate::streaks::date_days)
            .is_some_and(|last| last < days - 1)
    {
        after["history"] = json!([]);
        after["freezes"] = json!(0);
    }
    let history = after["history"]
        .as_array_mut()
        .ok_or("invalid_game_payload")?;
    let last = history
        .last()
        .and_then(|v| v["day"].as_str())
        .and_then(crate::streaks::date_days);
    if last.is_some_and(|v| v > days) {
        return Ok(None);
    }
    if last == Some(days) && history.last().is_some_and(|v| v["frozen"] == true) {
        return Ok(None);
    }
    // Loss is its own admitted action. Never erase damage by bridging a gap.
    if last.is_some_and(|v| v < days - 1) {
        return if pricing.is_some() {
            Ok(None)
        } else {
            Err("game_invalid_rule".into())
        };
    }
    if last != Some(days) {
        history.push(json!({"day":day,"frozen":false}));
    }
    let length = history.len() as u64;
    after["maximum"] = json!(after["maximum"].as_u64().unwrap_or(0).max(length));
    after["last_reward_day"] = json!(day);
    after["lost_day"] = Value::Null;
    after["lost_length"] = json!(0);
    let (coins, xp) = if !rewards {
        (0., 0.)
    } else if let Some((credit, level)) = pricing {
        let mut original = before.clone();
        original["level"] = json!(level);
        let bonus = crate::game::portable_rewards(
            &original,
            text(h, "updated_at")?,
            streak_rewards::offset(credit)?,
            "global",
            length as usize,
            None,
        )?
        .pop()
        .ok_or("game_invalid_rule")?;
        (bonus.coins, bonus.experience)
    } else {
        global_streak_reward(before, length)?
    };
    Ok(Some((
        after,
        json!({"coins":decimal(coins)?,"experience":decimal(xp)?}),
    )))
}

pub(crate) fn global_streak_reward(before: &Value, length: u64) -> Result<(f64, f64)> {
    let coins = float(&before["coin_coefficient"])?;
    let (level, experience) = if length == 1 {
        (1, 0.0)
    } else {
        (
            before["level"].as_u64().ok_or("invalid_game_payload")?,
            float(&before["experience_coefficient"])?,
        )
    };
    Ok(global_streak_amounts(length, level, coins, experience))
}

/// Quote unrounded coefficients without persisting a reader's temporary effects.
pub(crate) fn global_streak_amounts(
    length: u64,
    level: u64,
    coin_cf: f64,
    experience_cf: f64,
) -> (f64, f64) {
    let coins = if length == 1 {
        50.0 * coin_cf
    } else {
        10.0 * length as f64 * coin_cf * (1.0 + (level - 1) as f64 * 0.15)
    };
    let xp = if length == 1 {
        0.0
    } else {
        1000.0 * length as f64 * experience_cf
    };
    (tenth(coins), tenth(xp))
}

/// Derive both inputs from the account immediately before the writing reward.
/// The inventory stays in account history, never in the project event.
pub(crate) fn writing_coefficients(state: &Value) -> Result<(String, String)> {
    let inventory = state["inventory"]
        .as_array()
        .ok_or("invalid_game_payload")?;
    let coefficient = |field: &str, key: &str| -> Result<String> {
        let bonus = crate::game::perfume_bonus(key, |name| {
            inventory.iter().any(|row| {
                row["category"] == "Парфюм"
                    && row["item_id"] == name
                    && row["count"].as_u64().is_some_and(|count| count > 0)
            })
        });
        let micros = amount(&state[field])? + (bonus * 1_000_000.0).round() as i128;
        if micros > progress_codec::MAX_AMOUNT {
            return Err("game_resource_limit".into());
        }
        Ok(progress_codec::decimal(micros))
    };
    Ok((
        coefficient("coin_coefficient", "coins")?,
        coefficient("experience_coefficient", "exp")?,
    ))
}

/// Frozen native v1 inputs, including its historical float rounding convention.
pub fn writing_reward(a: &Value, rule: &str) -> Result<Value> {
    let delta = float(&a["fact"]["delta"])?;
    if delta <= 0. || a["rewards_enabled"] == false {
        return Ok(json!({"coins":"0.000000","experience":"0.000000"}));
    }
    let multiplier =
        (1.0 + float(&a["inspiration"])? / 100.0 * 0.1) * (1.0 + float(&a["writing_bonus"])?);
    let coins = delta / 100.0 * 10.0 * float(&a["coin_coefficient"])? * multiplier;
    let xp = delta / 100.0 * 500.0 * float(&a["experience_coefficient"])? * multiplier;
    match rule {
        "native-game-v1" | "python-game-v1" => {
            Ok(json!({"coins":decimal(tenth(coins))?,"experience":decimal(tenth(xp))?}))
        }
        _ => Err("game_invalid_rule".into()),
    }
}
fn verify_effect(e: &Value) -> Result<()> {
    let a = &e["action"];
    let h = &e["header"];
    match a["kind"].as_str() {
        Some("auto_freeze" | "planned_day" | "local_activity_day") => {
            if calendar_action_id(e).as_deref() != Some(text(h, "event_id")?) {
                return Err("game_reward_duplicate_mismatch".into());
            }
        }
        Some("writing") => {
            if a["reward"] != writing_reward(a, text(h, "rule")?)? {
                return Err("game_invalid_rule".into());
            }
        }
        Some("completion") => {
            if !matches!(
                h["rule"].as_str(),
                Some("native-game-v1" | "python-game-v1")
            ) {
                return Err("game_invalid_rule".into());
            }
            let factor = if h["stage_id"].is_null() { 1.0 } else { 0.25 };
            let input = float(&a["total_symbols"])? / 1000.0 + 0.5;
            let rounded = if h["rule"] == "python-game-v1" {
                input.round_ties_even()
            } else {
                input.round()
            };
            let coins = rounded * 100.0 * factor;
            if a["reward"] != json!({"coins":decimal(coins)?,"experience":decimal(coins*100.0)?}) {
                return Err("game_invalid_rule".into());
            }
        }
        _ => {}
    }
    Ok(())
}
/// Dependency proof uses authenticated ledgers, never a mutable Progress projection.
pub fn dependencies(db: &Connection, account: &str, user: &str, e: &Value) -> Result<()> {
    codec::validate(e)?;
    let h = &e["header"];
    let a = &e["action"];
    if h["account_id"] != user {
        return Err("game_scope_mismatch".into());
    }
    let identity = match a["kind"].as_str() {
        Some("writing") => Some(stable_action_id(
            user,
            "writing",
            &json!([
                h["project_id"],
                text(a, "progress_entity_id")?.strip_prefix("stage:"),
                a["progress_event_id"],
                a["fact"]["entry_id"]
            ]),
        )),
        Some("completion") => Some(stable_action_id(
            user,
            "completion",
            &json!([h["project_id"], h["stage_id"], a["completion_id"]]),
        )),
        Some("reward") => Some(stable_action_id(user, "reward", &a["project_action_id"])),
        Some("freeze") if a["project_id"].is_null() => Some(stable_action_id(
            user,
            "global_freeze",
            &json!([a["writing_day"], a["before"], a["before_count"]]),
        )),
        Some("global_streak")
            if e["version"] == 1 || matches!(e["version"].as_u64(), Some(23 | 24)) =>
        {
            Some(stable_action_id(
                user,
                "global_streak",
                &json!([a["writing_day"], a["project_action_ids"]]),
            ))
        }
        Some("global_streak") if e["version"] == 2 => Some(loss_id(user, &a["before"])),
        Some("compensation") => Some(stable_action_id(
            user,
            "compensation",
            &a["target_action_id"],
        )),
        _ => None,
    };
    if identity.as_ref().is_some_and(|id| h["event_id"] != *id) {
        return Err("game_reward_duplicate_mismatch".into());
    }
    if h["scope"] == "project" {
        let p = text(h, "project_id")?;
        crate::account_catalog::project_reference_ready(
            db,
            account,
            p,
            text(h, "bootstrap_id")?,
            text(h, "metadata_event_id")?,
        )
        .map_err(|_| "game_project_authority_unresolved")?;
        if let Some(s) = h["stage_id"].as_str() {
            let refs: Vec<String> = serde_json::from_value(h["stage_event_ids"].clone())
                .map_err(|_| "invalid_game_payload")?;
            crate::stage_sync::content_reference_ready(db, account, p, s, &refs)
                .map_err(|_| "game_stage_authority_unresolved")?;
        }
        if matches!(a["kind"].as_str(), Some("writing" | "completion")) {
            let eid = text(a, "progress_event_id")?;
            let entity = text(a, "progress_entity_id")?;
            let frame: Vec<u8> = db.query_row("SELECT e.canonical_frame FROM cloud_progress_events e JOIN cloud_progress_apply_ledger l USING(account_id,event_id) WHERE e.account_id=?1 AND e.project_id=?2 AND e.entity_id=?3 AND e.event_id=?4 AND e.state=l.outcome AND l.outcome IN ('applied','conflict_preserved') AND e.server_sequence=l.server_sequence",params![account,p,entity,eid],|r|r.get(0)).optional().map_err(sql)?.ok_or("game_dependency_progress_missing")?;
            let source =
                progress_codec::decode(&frame).map_err(|_| "game_dependency_progress_missing")?;
            if source.header.account_id != user
                || source.header.stage_id.as_deref() != entity.strip_prefix("stage:")
            {
                return Err("game_scope_mismatch".into());
            }
            let c = crate::progress_sync::chain(db, account, p, entity, eid)
                .map_err(|_| "game_dependency_progress_missing")?;
            if !c.migration_complete() {
                return Err("game_dependency_progress_missing".into());
            }
            if a["kind"] == "writing" {
                if let Some(refs) = a["stage_progress"].as_array() {
                    let plan = source_plan(db, account, h)?.ok_or("game_scope_mismatch")?;
                    if !aggregate_owner(&plan.settings) {
                        return Err("game_scope_mismatch".into());
                    }
                    for item in refs {
                        let entity = progress_codec::scope_id(Some(text(item, "stage_id")?));
                        let chain = crate::progress_sync::chain(
                            db,
                            account,
                            p,
                            &entity,
                            text(item, "progress_event_id")?,
                        )?;
                        if !chain.migration_complete() {
                            return Err("game_dependency_progress_missing".into());
                        }
                    }
                }
                let fact: progress_codec::Fact = serde_json::from_value(a["fact"].clone())
                    .map_err(|_| "invalid_game_payload")?;
                // Prove the exact introducing action, not merely a similar later value.
                if source.header.operation != "append"
                    || source.entries != vec![fact.clone()]
                    || !c.entries.contains(&fact)
                {
                    return Err("game_dependency_progress_missing".into());
                }
            } else {
                if c.total().map_err(|_| "game_dependency_progress_missing")?
                    != amount(&a["total_symbols"])?
                {
                    return Err("game_dependency_progress_missing".into());
                }
                // Completion status belongs to the authenticated structural source,
                // independently of the mutable current Progress total or card.
                let completed = if let Some(s) = h["stage_id"].as_str() {
                    let refs = h["stage_event_ids"]
                        .as_array()
                        .ok_or("invalid_game_payload")?;
                    if refs.len() != 1 {
                        return Err("game_stage_authority_unresolved".into());
                    }
                    let raw: Vec<u8> = db.query_row("SELECT canonical_frame FROM cloud_sync_structural_events WHERE account_id=?1 AND project_id=?2 AND entity_type='stage' AND entity_id=?3 AND event_id=?4 AND state='applied'", params![account,p,s,refs[0].as_str()], |r|r.get(0)).map_err(|_| "game_stage_authority_unresolved")?;
                    crate::stage_sync::unframe(&raw)
                        .map_err(|_| "game_stage_authority_unresolved")?
                        .stage["status"]
                        == "завершен"
                } else {
                    let raw: String = db.query_row("SELECT payload_json FROM cloud_sync_metadata_events WHERE account_id=?1 AND project_id=?2 AND event_id=?3 AND state='applied'",params![account,p,h["metadata_event_id"].as_str()], |r|r.get(0)).map_err(|_| "game_project_authority_unresolved")?;
                    serde_json::from_str::<Value>(&raw)
                        .map_err(|_| "game_project_authority_unresolved")?["status"]
                        == "завершен"
                };
                if !completed {
                    return Err("game_invalid_rule".into());
                }
            }
        }
    } else if matches!(a["kind"].as_str(), Some("auto_freeze" | "planned_day")) {
        verify_effect(e)?;
        return validate_calendar_day(db, account, e, false);
    } else if a["kind"] == "reward" {
        let source_id = text(a, "project_action_id")?;
        let source =
            event(db, account, source_id).map_err(|_| "game_dependency_project_action_missing")?;
        let proven: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM cloud_game_apply_ledger l JOIN cloud_game_events e USING(account_id,event_id) WHERE l.account_id=?1 AND l.event_id=?2 AND l.outcome='applied' AND e.state=l.outcome AND e.server_sequence=l.server_sequence AND e.canonical_frame=l.canonical_frame AND e.nonce=l.nonce AND e.ciphertext=l.ciphertext)",params![account,source_id],|r|r.get(0)).map_err(sql)?;
        if !proven {
            return Err("game_dependency_project_action_missing".into());
        }
        if source["header"]["scope"] != "project"
            || source["header"]["account_id"] != user
            || source["header"]["project_id"] != a["project_id"]
            || source["header"]["rule"] != h["rule"]
            || (e["version"] == 24) != (source["version"] == 24)
            || (!matches!(e["version"].as_u64(), Some(23 | 24))
                && source["action"]["reward"] != a["reward"])
            || !matches!(
                source["action"]["kind"].as_str(),
                Some("writing" | "completion" | "streak")
            )
        {
            return Err("game_reward_duplicate_mismatch".into());
        }
        verify_effect(&source)?;
        if matches!(e["version"].as_u64(), Some(23 | 24)) {
            streak_rewards::verify_credit(db, account, e, &source, false)?;
        }
    } else if a["kind"] == "global_streak"
        && (e["version"] == 1 || matches!(e["version"].as_u64(), Some(23 | 24)))
    {
        let refs = a["project_action_ids"]
            .as_array()
            .ok_or("invalid_game_payload")?;
        if refs.len() != 1 {
            return Err("game_unsupported_local_mutation".into());
        }
        let id = refs[0].as_str().ok_or("invalid_game_payload")?;
        let source = event(db, account, id)?;
        let proven:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM cloud_game_apply_ledger l JOIN cloud_game_events e USING(account_id,event_id) WHERE l.account_id=?1 AND l.event_id=?2 AND l.outcome='applied' AND e.state=l.outcome AND e.server_sequence=l.server_sequence AND e.canonical_frame=l.canonical_frame AND e.nonce=l.nonce AND e.ciphertext=l.ciphertext)",params![account,id],|r|r.get(0)).map_err(sql)?;
        if !proven {
            return Err("game_dependency_project_action_missing".into());
        }
        dependencies(db, account, user, &source)?;
        let base = rebuild_chain(
            db,
            account,
            "account",
            h["parents"][0].as_str().ok_or("game_parent_unknown")?,
        )?;
        let parent = event(db, account, streak_rewards::parent(e)?)?;
        let pricing = if matches!(e["version"].as_u64(), Some(23 | 24)) {
            streak_rewards::verify_parent(e, &parent, &source)?;
            let previous = rebuild_chain(db, account, "account", streak_rewards::parent(&parent)?)?;
            Some((
                &parent,
                previous["level"].as_u64().ok_or("invalid_game_payload")?,
            ))
        } else {
            if matches!(parent["version"].as_u64(), Some(23 | 24))
                && parent["action"]["kind"] == "reward"
                && parent["action"]["project_action_id"] == id
            {
                return Err("game_invalid_rule".into());
            }
            None
        };
        let (after, reward) =
            growth_effect(db, account, &source, &base, pricing)?.ok_or("game_invalid_rule")?;
        if a["before"] != base["global_streak"]
            || a["after"] != after
            || a["reward"] != reward
            || a["writing_day"] != source["action"]["fact"]["writing_day"]
        {
            return Err("game_invalid_rule".into());
        }
    } else if a["kind"] == "compensation" {
        let target = text(a, "target_action_id")?;
        let proven:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM cloud_game_apply_ledger l JOIN cloud_game_events e USING(account_id,event_id) WHERE l.account_id=?1 AND l.event_id=?2 AND e.scope='account' AND e.state='applied' AND l.outcome=e.state AND e.server_sequence=l.server_sequence AND e.canonical_frame=l.canonical_frame AND e.nonce=l.nonce AND e.ciphertext=l.ciphertext)",params![account,target],|r|r.get(0)).map_err(sql)?;
        if !proven
            || !covers(
                db,
                account,
                "account",
                h["parents"][0].as_str().ok_or("invalid_game_payload")?,
                target,
            )?
        {
            return Err("game_parent_unknown".into());
        }
    }
    verify_effect(e)
}
// Only immediate effects whose entire result is represented in the account
// projection. Timed buffs, random effects and other categories remain local.
pub fn consumable_effect(item: &str, health: i128) -> Option<(&'static str, i128, i128)> {
    Some(match item {
        "Микро зелье здоровья" => ("health", 5_000_000, health),
        "Малое зелье здоровья" => ("health", 10_000_000, health),
        "Среднее зелье здоровья" => ("health", 25_000_000, health),
        "Большое зелье здоровья" => ("health", 50_000_000, health),
        "Зелье воскрешения" => ("health", health, health),
        "Зелье вдохновения" => ("inspiration", 25_000_000, 100_000_000),
        "Искра вдохновения" => ("inspiration", 10_000_000, 100_000_000),
        "Большое зелье вдохновения" => {
            ("inspiration", 50_000_000, 100_000_000)
        }
        "Эликсир вдохновения" => ("inspiration", 100_000_000, 100_000_000),
        _ => return None,
    })
}

fn apply_consumable(state: &mut Value, action: &Value) -> Result<()> {
    if action["category"] != "Зелья"
        || amount(&action["unit_price"])? != 0
        || amount(&action["coins_delta"])? != 0
    {
        return Err("game_invalid_rule".into());
    }
    let (field, gain, cap) = consumable_effect(
        action["item_id"].as_str().ok_or("invalid_game_payload")?,
        amount(&state["max_health"])?,
    )
    .ok_or("game_unsupported_local_mutation")?;
    let count = action["count"].as_i64().ok_or("invalid_game_payload")?;
    let next = (amount(&state[field])? + gain * i128::from(count)).min(cap);
    state[field] = json!(progress_codec::decimal(next));
    Ok(())
}

/// Pure causal transition. Deferred action families fail closed until their complete
/// semantic effects (including health/challenges) have an admitted typed projection.
pub fn transition(e: &Value, parents: &BTreeMap<String, Value>) -> Result<Value> {
    transition_with_source(e, parents, None)
}
fn apply_levels(state: &mut Value) -> Result<()> {
    loop {
        let level = state["level"].as_u64().ok_or("invalid_game_payload")?;
        let threshold = 8000 * level * level * 1_000_000;
        if level >= 99 || amount(&state["experience"])? < threshold as i128 {
            break;
        }
        change(state, "experience", -(threshold as i128))?;
        change(
            state,
            "coins",
            (level * 250 * (100 + (level - 1) * 15) * 10_000) as i128,
        )?;
        state["level"] = json!(level + 1);
        state["available_skill_points"] = json!(
            state["available_skill_points"]
                .as_u64()
                .ok_or("invalid_game_payload")?
                + 2
        );
        state["max_health"] = json!(progress_codec::decimal(
            ((100 + level / 5 * 10) * 1_000_000) as i128
        ));
        state["health"] = state["max_health"].clone();
    }
    Ok(())
}

pub(crate) fn transition_with_source(
    e: &Value,
    parents: &BTreeMap<String, Value>,
    source: Option<&Value>,
) -> Result<Value> {
    transition_checked(e, parents, source, false)
}

fn completion_claim(source: &Value) -> Result<Value> {
    let h = &source["header"];
    let project = text(h, "project_id")?;
    Ok(json!(match h["stage_id"].as_str() {
        Some(stage) => format!("stage:{project}:{stage}"),
        None => format!("project:{project}"),
    }))
}

// The codec verifies after_count == before_count - 1. Always compare against
// the actual inventory of the causal parent, including during replay.
fn consume_freeze(state: &mut Value, action: &Value) -> Result<()> {
    let items = state["inventory"]
        .as_array_mut()
        .ok_or("invalid_game_payload")?;
    let index = items
        .iter()
        .position(|v| v["category"] == "Предметы" && v["item_id"] == "Заморозка")
        .ok_or("game_invalid_rule")?;
    if items[index]["count"] != action["before_count"] {
        return Err("game_invalid_rule".into());
    }
    if action["after_count"] == 0 {
        items.remove(index);
    } else {
        items[index]["count"] = action["after_count"].clone();
    }
    Ok(())
}

// A local document has no portable project owner. The originating device
// attests only the writing day. Neither a balance nor a streak length travels.
pub(crate) fn local_day_due(streak: &Value, day: &str) -> bool {
    streak["enabled"] == true
        && streak["history"]
            .as_array()
            .and_then(|v| v.last())
            .and_then(|row| row["day"].as_str())
            .is_none_or(|last| last < day)
        && streak["last_reward_day"]
            .as_str()
            .is_none_or(|last| last < day)
        && streak["lost_day"].as_str().is_none_or(|loss| loss <= day)
}

pub(crate) fn local_day_reward(
    base: &Value,
    e: &Value,
    length: usize,
) -> Result<Option<crate::game::ProgressReward>> {
    let a = &e["action"];
    if a["rewards_enabled"] != true {
        return Ok(None);
    }
    let offset = a["utc_offset_minutes"]
        .as_i64()
        .ok_or("invalid_game_payload")?;
    Ok(crate::game::portable_rewards(
        base,
        text(&e["header"], "updated_at")?,
        offset,
        "global",
        length,
        None,
    )?
    .pop())
}

fn local_activity_day(state: &mut Value, e: &Value) -> Result<()> {
    let a = &e["action"];
    let day = text(a, "writing_day")?;
    let streak = &mut state["global_streak"];
    if !local_day_due(streak, day) {
        return Err("game_invalid_rule".into());
    }
    let date = crate::streaks::date_days(day).ok_or("invalid_game_payload")?;
    let history = streak["history"]
        .as_array_mut()
        .ok_or("invalid_game_payload")?;
    if let Some(last) = history.last() {
        let last = crate::streaks::date_days(text(last, "day")?).ok_or("invalid_game_payload")?;
        if last + 1 < date {
            if a["rewards_enabled"] == true {
                return Err("game_invalid_rule".into()); // Requires a separate loss first.
            }
            history.clear();
        }
    }
    let length = history.len() + 1;
    if length > 4096 {
        return Err("game_resource_limit".into());
    }
    let reward = local_day_reward(state, e, length)?;
    let streak = &mut state["global_streak"];
    if length == 1 {
        streak["freezes"] = json!(0);
    }
    streak["history"]
        .as_array_mut()
        .ok_or("invalid_game_payload")?
        .push(json!({"day":day,"frozen":false}));
    streak["maximum"] = json!(streak["maximum"]
        .as_u64()
        .unwrap_or_default()
        .max(length as u64));
    streak["last_reward_day"] = json!(day);
    streak["lost_day"] = Value::Null;
    streak["lost_length"] = json!(0);
    if let Some(reward) = reward {
        change(state, "coins", amount(&decimal(reward.coins)?)?)?;
        change(state, "experience", amount(&decimal(reward.experience)?)?)?;
        apply_levels(state)?;
    }
    Ok(())
}

fn transition_checked(
    e: &Value,
    parents: &BTreeMap<String, Value>,
    source: Option<&Value>,
    replay_reward: bool,
) -> Result<Value> {
    codec::validate(e)?;
    verify_effect(e)?;
    let a = &e["action"];
    let h = &e["header"];
    let kind = text(a, "kind")?;
    if matches!(kind, "genesis" | "adopt_local") {
        return Ok(if h["scope"] == "project" {
            json!({"streak":a["base"],"completion_claimed":a["completion_claimed"]})
        } else {
            a["base"].clone()
        });
    }
    let parent_ids = ids(e)?;
    if kind == "merge" {
        // This transition requires the complete authenticated graph.
        return Err("game_parent_unknown".into());
    }
    let selected = if kind == "resolution" {
        text(a, "selected_event_id")?
    } else {
        &parent_ids[0]
    };
    let mut state = parents.get(selected).ok_or("game_parent_unknown")?.clone();
    if kind == "resolution" {
        return Ok(state);
    }
    if h["scope"] == "project" {
        match kind {
            "writing" => {}
            "completion" => {
                if state["completion_claimed"] != false {
                    return Err("game_invalid_rule".into());
                }
                state["completion_claimed"] = json!(true);
            }
            _ => return Err("game_unsupported_local_mutation".into()),
        }
    } else {
        match kind {
            "reward" => {
                let source = source.ok_or("game_dependency_project_action_missing")?;
                if source["header"]["scope"] != "project"
                    || source["header"]["event_id"] != a["project_action_id"]
                    || source["header"]["project_id"] != a["project_id"]
                    || source["header"]["account_id"] != h["account_id"]
                    || source["header"]["rule"] != h["rule"]
                    || (e["version"] == 24) != (source["version"] == 24)
                    || (!matches!(e["version"].as_u64(), Some(23 | 24))
                        && source["action"]["reward"] != a["reward"])
                {
                    return Err("game_reward_duplicate_mismatch".into());
                }
                verify_effect(source)?;
                if matches!(e["version"].as_u64(), Some(23 | 24)) {
                    streak_rewards::verify_amount(&state, e, source)?;
                    if source["action"]["kind"] == "completion"
                        && state["specialty"]["selected"] == "finisher"
                    {
                        let mastery = &mut state["specialty"]["mastery"]["finisher"];
                        *mastery = json!((mastery.as_u64().unwrap_or(0) + 3).min(1_000_000_000));
                    }
                }
                let writing = source["action"]["kind"] == "writing";
                if !matches!(
                    h["rule"].as_str(),
                    Some("native-game-v1" | "python-game-v1")
                ) || !writing && source["action"]["kind"] != "completion"
                {
                    return Err("game_invalid_rule".into());
                }
                if writing {
                    // Replay only after the original parent and reward were verified.
                    if !replay_reward {
                        let (coins, experience) = writing_coefficients(&state)?;
                        if source["action"]["inspiration"] != state["inspiration"]
                            || source["action"]["writing_bonus"] != state["writing_bonus"]
                            || source["action"]["coin_coefficient"] != coins
                            || source["action"]["experience_coefficient"] != experience
                        {
                            return Err("game_invalid_rule".into());
                        }
                    }
                    if source["action"]["rewards_enabled"] == false {
                        return Ok(state);
                    }
                    if source["version"] == 24 && amount(&source["action"]["fact"]["delta"])? <= 0 {
                        change(&mut state, "coins", amount(&a["reward"]["coins"])?)?;
                        change(
                            &mut state,
                            "experience",
                            amount(&a["reward"]["experience"])?,
                        )?;
                        apply_levels(&mut state)?;
                        return Ok(state);
                    }
                    let coins = float(&state["coins"])? + float(&a["reward"]["coins"])?;
                    state["coins"] = if coins < 0.0 {
                        let micros = amount(&state["coins"])? + amount(&a["reward"]["coins"])?;
                        json!(progress_codec::decimal(
                            -(-micros).div_euclid(100_000) * 100_000
                        ))
                    } else {
                        decimal(tenth(coins))?
                    };
                    state["writing_bonus"] = json!("0.000000");
                    if h["rule"] == "native-game-v1" {
                        let productive = state["productive_actions"]
                            .as_u64()
                            .ok_or("invalid_game_payload")?
                            + 1;
                        if productive >= 3 && state["creative_event_pending"] == "absent" {
                            state["creative_event_pending"] = json!("unexpected_idea");
                            state["productive_actions"] = json!(0);
                        } else {
                            state["productive_actions"] = json!(productive);
                        }
                    }
                } else {
                    // Keep the established compatibility marker. Canonical
                    // action identity is independently scoped by the tuple ID.
                    let claim = completion_claim(source)?;
                    let claims = state["completion_claims"]
                        .as_array_mut()
                        .ok_or("invalid_game_payload")?;
                    if claims.contains(&claim) {
                        if replay_reward {
                            return Ok(state);
                        }
                        return Err("game_invalid_rule".into());
                    }
                    claims.push(claim);
                    claims.sort_by(|a, b| {
                        a.as_str()
                            .unwrap()
                            .encode_utf16()
                            .cmp(b.as_str().unwrap().encode_utf16())
                    });
                    change(&mut state, "coins", amount(&a["reward"]["coins"])?)?;
                }
                if h["rule"] == "python-game-v1" {
                    // The Python consumer historically adds raw XP. It does
                    // not execute the native level/health/productive rules.
                    change(
                        &mut state,
                        "experience",
                        amount(&a["reward"]["experience"])?,
                    )?;
                    return Ok(state);
                }
                change(
                    &mut state,
                    "experience",
                    amount(&decimal(tenth(float(&a["reward"]["experience"])?))?)?,
                )?;
                if writing && !state["sessions"]["active"].is_null() {
                    change(
                        &mut state["sessions"]["active"],
                        "progress",
                        amount(&source["action"]["fact"]["delta"])?,
                    )?;
                }
                if writing
                    && state["daily"]["current"]["type"] == "symbols"
                    && state["daily"]["current"]["completed"] == false
                {
                    let row = &mut state["daily"]["current"];
                    change(row, "progress", amount(&source["action"]["fact"]["delta"])?)?;
                    if amount(&row["progress"])?
                        >= row["target"].as_u64().ok_or("invalid_game_payload")? as i128 * 1_000_000
                    {
                        row["completed"] = json!(true);
                        change(&mut state, "coins", 100_000_000)?;
                        change(&mut state, "experience", 300_000_000)?;
                        state["inspiration"] =
                            decimal((float(&state["inspiration"])? + 10.0).min(100.0))?;
                    }
                }
                if writing
                    && state["weekly"]["key"] == "symbols"
                    && state["weekly"]["completed"] == false
                {
                    let weekly = &mut state["weekly"];
                    change(
                        weekly,
                        "progress",
                        amount(&source["action"]["fact"]["delta"])?,
                    )?;
                    if amount(&weekly["progress"])? >= 10_000_000_000 {
                        weekly["completed"] = json!(true);
                        change(&mut state, "coins", 500_000_000)?;
                        change(&mut state, "experience", 1_500_000_000)?;
                        state["inspiration"] =
                            decimal((float(&state["inspiration"])? + 20.0).min(100.0))?;
                    }
                }
                apply_levels(&mut state)?;
            }
            "local_activity_day" => {
                if source.is_some() {
                    return Err("game_scope_mismatch".into());
                }
                local_activity_day(&mut state, e)?;
            }
            "auto_freeze" | "planned_day" => {
                let day = text(a, "writing_day")?;
                let current = crate::streaks::date_days(day).ok_or("invalid_game_payload")?;
                let streak = &mut state["global_streak"];
                let last = streak["history"]
                    .as_array()
                    .and_then(|rows| rows.last())
                    .and_then(|row| row["day"].as_str())
                    .and_then(crate::streaks::date_days);
                if kind == "auto_freeze" {
                    // One item covers the project's eligible stages for one day.
                    // The global history shares that protection only when adjacent.
                    if streak["enabled"] == true && last == Some(current - 1) {
                        *streak = codec::global_freeze_after(streak, day)?;
                    }
                    consume_freeze(&mut state, a)?;
                } else if streak["enabled"] == true && last.is_none_or(|d| d < current) {
                    // Work done in advance protects the day without a second
                    // reward. An earlier gap requires its own freeze or loss.
                    if last.is_some_and(|d| d != current - 1) {
                        return Err("game_invalid_rule".into());
                    }
                    let history = streak["history"]
                        .as_array_mut()
                        .ok_or("invalid_game_payload")?;
                    history.push(json!({"day":day,"frozen":false}));
                    let length = history.len() as u64;
                    streak["maximum"] = json!(streak["maximum"].as_u64().unwrap_or(0).max(length));
                    streak["lost_day"] = Value::Null;
                    streak["lost_length"] = json!(0);
                }
            }
            "freeze" if a["project_id"].is_null() => {
                if h["rule"] != "native-game-v1" || state["global_streak"] != a["before"] {
                    return Err("game_invalid_rule".into());
                }
                let after =
                    codec::global_freeze_after(&state["global_streak"], text(a, "writing_day")?)?;
                if after != a["after"] {
                    return Err("game_invalid_rule".into());
                }
                consume_freeze(&mut state, a)?;
                state["global_streak"] = after;
            }
            "global_streak"
                if e["version"] == 1 || matches!(e["version"].as_u64(), Some(23 | 24)) =>
            {
                if h["rule"] != "native-game-v1" || state["global_streak"] != a["before"] {
                    return Err("game_invalid_rule".into());
                }
                state["global_streak"] = a["after"].clone();
                if e["version"] == 24
                    && amount(&a["reward"]["coins"])? == 0
                    && amount(&a["reward"]["experience"])? == 0
                {
                    return Ok(state);
                }
                change(&mut state, "coins", amount(&a["reward"]["coins"])?)?;
                change(
                    &mut state,
                    "experience",
                    amount(&a["reward"]["experience"])?,
                )?;
                if matches!(e["version"].as_u64(), Some(23 | 24)) {
                    apply_levels(&mut state)?;
                }
            }
            "global_streak" if e["version"] == 2 => {
                if state["global_streak"] != a["before"]
                    || h["event_id"] != loss_id(text(h, "account_id")?, &a["before"])
                {
                    return Err("game_invalid_rule".into());
                }
                state["global_streak"] =
                    codec::loss_after(&state["global_streak"], text(a, "writing_day")?)?;
                loss_health(
                    &mut state,
                    a["after"]["lost_length"]
                        .as_u64()
                        .ok_or("invalid_game_payload")?,
                )?;
            }
            "compensation" => {
                let target = source.ok_or("game_parent_unknown")?;
                if target["header"]["scope"] != "account"
                    || target["header"]["account_id"] != h["account_id"]
                    || target["header"]["event_id"] != a["target_action_id"]
                    || target["action"]["kind"] != "reward"
                {
                    return Err("game_scope_mismatch".into());
                }
                // Explicit debit reverses the recorded grant, without reinterpreting
                // historical level advancement or silently reclaiming a deleted source.
                for field in ["coins", "experience"] {
                    let debit = amount(&a["reward"][field])?;
                    if debit != -amount(&target["action"]["reward"][field])? {
                        return Err("game_invalid_rule".into());
                    }
                    change(&mut state, field, debit)?;
                }
            }
            "creative" => {
                if state["creative_event_pending"] != "unexpected_idea" {
                    return Err("game_invalid_rule".into());
                }
                let delta = if a["choice"] == "safe" {
                    10.0
                } else if a["success"] == true {
                    5.0
                } else {
                    -5.0
                };
                state["inspiration"] =
                    decimal((float(&state["inspiration"])? + delta).clamp(0.0, 100.0))?;
                state["creative_event_pending"] = json!("absent");
                if state.get("ideas").is_none() {
                    state["ideas"] = json!([]);
                }
                let history = state["ideas"]
                    .as_array_mut()
                    .ok_or("invalid_game_payload")?;
                history.push(json!({"event":"unexpected_idea","choice":a["choice"],"success":a["success"],"resolved_at":a["resolved_at"]}));
                if history.len() > 20 {
                    history.remove(0);
                }
            }
            "challenge_focus" => {
                if state["daily"]["focus"] == true || float(&state["inspiration"])? < 40.0 {
                    return Err("game_invalid_rule".into());
                }
                if state.get("daily").is_none() {
                    state["daily"] = json!({"current":null,"options":[],"history":[]});
                }
                state["daily"]["focus"] = json!(true);
                change(&mut state, "inspiration", -40_000_000)?;
            }
            "daily" => {
                let current = &state["daily"]["current"];
                if current["completed"] == true
                    || current["option_id"] == a["id"]
                    || float(&state["inspiration"])? < 15.0
                {
                    return Err("game_invalid_rule".into());
                }
                let row = state["daily"]["options"]
                    .as_array()
                    .and_then(|rows| rows.iter().find(|row| row["option_id"] == a["id"]))
                    .ok_or("game_invalid_rule")?
                    .clone();
                state["daily"]["current"] = row;
                change(&mut state, "inspiration", -15_000_000)?;
            }
            "specialization" => {
                let mut native = crate::game_projection::materialize_account(&json!({}), &state)?;
                let id = text(a, "id")?;
                let at = text(a, "at")?;
                if a["activate"] == true {
                    if state["specialty"]["selected"] != id {
                        return Err("game_invalid_rule".into());
                    }
                    crate::game::GameApplicationService::activate_specialty(&mut native, at)
                } else {
                    crate::game::GameApplicationService::select_specialty(
                        id.into(),
                        &mut native,
                        at,
                    )
                }
                .map_err(|_| "game_invalid_rule")?;
                state["specialty"] =
                    crate::game_projection::account_base(&native)?["specialty"].clone();
            }
            "session_start" | "session_finish" | "session_cancel" | "session_spark" => {
                let mut native = crate::game_projection::materialize_account(&json!({}), &state)?;
                let gamer = &mut native["gamer"];
                match kind {
                    "session_start" if gamer["writing_session"].is_null() => {
                        let mut row = a["session"].clone();
                        row["progress"] = json!(0);
                        row["clock_source"] = json!("wall");
                        row["portable"] = json!(true);
                        gamer["writing_session"] = row;
                    }
                    "session_cancel" if !gamer["writing_session"].is_null() => {
                        gamer["writing_session"] = Value::Null;
                    }
                    "session_spark"
                        if state["sessions"]["spark"] != true
                            && float(&state["inspiration"])? >= 25.0 =>
                    {
                        gamer["session_reward_bonus"] = json!(0.25);
                        gamer["inspiration"] = json!(float(&state["inspiration"])? - 25.0);
                    }
                    "session_finish" => {
                        crate::game::GameApplicationService::finish_session_state(
                            &mut native,
                            text(a, "at")?,
                        )
                        .map_err(|_| "game_invalid_rule")?;
                    }
                    _ => return Err("game_invalid_rule".into()),
                }
                let next = crate::game_projection::account_base(&native)?;
                for key in [
                    "coins",
                    "experience",
                    "inspiration",
                    "level",
                    "available_skill_points",
                    "health",
                    "max_health",
                ] {
                    state[key] = next[key].clone();
                }
                if let Some(s) = next.get("specialty") {
                    state["specialty"] = s.clone();
                }
                if let Some(equipment) = next.get("equipment") {
                    state["equipment"] = equipment.clone();
                } else {
                    state
                        .as_object_mut()
                        .ok_or("invalid_game_payload")?
                        .remove("equipment");
                }
                if let Some(sessions) = next.get("sessions") {
                    state["sessions"] = sessions.clone();
                } else {
                    state
                        .as_object_mut()
                        .ok_or("invalid_game_payload")?
                        .remove("sessions");
                }
            }
            "weekly" => {
                if state.get("weekly").is_some() {
                    return Err("game_invalid_rule".into());
                }
                state["weekly"] = json!({"key":a["key"],"week_start":a["week_start"],
                    "progress":"0.000000","completed":false,"writing_days":[]});
            }
            "bank" => {
                let saved = &state["legacy"]["savings"];
                let open = !saved.is_null() && saved.get("closed").is_none();
                if open != (e["version"] == 19) {
                    return Err("game_invalid_rule".into());
                }
                let delta = if open {
                    if !matches!(a["operation"].as_str(), Some("withdraw" | "process")) {
                        return Err("game_invalid_rule".into());
                    }
                    crate::game_legacy::settle(
                        &mut state["legacy"]["savings"],
                        text(a, "at")?,
                        a["flag"] == true,
                    )? as i128
                        * 100000
                } else {
                    crate::game_bank::apply(&mut state, a)?
                };
                change(&mut state, "coins", delta)?;
            }
            "quest" => {
                let catalog = crate::game_projection::defaults();
                let row = catalog["quests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|row| row["fields"]["quest_id"] == a["id"])
                    .ok_or("game_invalid_rule")?;
                let key = text(a, "id")?;
                let start = a["start"] == true;
                if state["legacy"]["completed"].get(key).is_some()
                    || state["active_quests"].get(key).is_some() == start
                    || start && state["level"].as_u64() < row["fields"]["level"].as_u64()
                {
                    return Err("game_invalid_rule".into());
                }
                if start {
                    state["active_quests"][key] = a["started_at"].clone();
                } else {
                    let active = state["active_quests"]
                        .as_object_mut()
                        .ok_or("game_invalid_rule")?;
                    active.remove(key);
                    if active.is_empty() {
                        state.as_object_mut().unwrap().remove("active_quests");
                    }
                }
            }
            "award" => {
                let delta = crate::game_awards::apply(&mut state, a)?;
                change(&mut state, "coins", delta)?;
            }
            "creative_surge" => {
                if state["inspiration"] != a["before_inspiration"]
                    || amount(&state["writing_bonus"])? != 0
                {
                    return Err("game_invalid_rule".into());
                }
                change(&mut state, "inspiration", -30_000_000)?;
                state["writing_bonus"] = json!("0.250000");
            }
            "skill" => {
                let key = text(a, "skill_id")?;
                let points = a["points"].as_u64().ok_or("invalid_game_payload")?;
                let available = state["available_skill_points"]
                    .as_u64()
                    .ok_or("invalid_game_payload")?;
                let old = state["skills"][key]
                    .as_u64()
                    .ok_or("invalid_game_payload")?;
                if state["available_skill_points"] != a["before_available"] || points > available {
                    return Err("game_invalid_rule".into());
                }
                state["available_skill_points"] = json!(available - points);
                state["skills"][key] = json!(old.checked_add(points).ok_or("game_invalid_rule")?);
            }
            "inventory" => {
                if h["rule"] != "native-game-v1"
                    || !(matches!(a["operation"].as_str(), Some("buy" | "sell"))
                        || ((e["version"] == 4
                            || e["version"] == 15
                            || e["version"] == 16
                            || e["version"] == 17)
                            && a["operation"] == "use"))
                {
                    return Err("game_unsupported_local_mutation".into());
                }
                if a["category"] == "Парфюм" {
                    let level = state["level"].as_i64().ok_or("invalid_game_payload")?;
                    if let Some((required, buy, sell)) =
                        crate::game::writing_perfume_offer(text(a, "item_id")?, level)
                    {
                        let price = match a["operation"].as_str() {
                            Some("buy") if level >= required && a["after_count"] == 1 => buy,
                            Some("sell") => sell,
                            _ => return Err("game_invalid_rule".into()),
                        };
                        if a["unit_price"] != decimal(price)? {
                            return Err("game_invalid_rule".into());
                        }
                    }
                }
                let mut winnings = 0;
                if a["operation"] == "use" {
                    if e["version"] == 17 {
                        if amount(&a["unit_price"])? != 0 {
                            return Err("game_invalid_rule".into());
                        }
                        let next = crate::game::next_daily_option(
                            &state["daily"]["current"],
                            &state["daily"]["options"],
                        )
                        .ok_or("game_invalid_rule")?;
                        state["daily"]["current"] = next;
                    } else if e["version"] == 16 {
                        if amount(&a["unit_price"])? != 0 {
                            return Err("game_invalid_rule".into());
                        }
                        if state.get("item_effects").is_none() {
                            state["item_effects"] = json!({"potions":[],"draws":[]});
                        }
                        if a["category"] == "Предметы" {
                            winnings = codec::draw_total(&a["result"])?;
                            state["item_effects"]["draws"]
                                .as_array_mut()
                                .ok_or("invalid_game_payload")?
                                .extend(
                                    a["result"]
                                        .as_array()
                                        .ok_or("invalid_game_payload")?
                                        .iter()
                                        .cloned(),
                                );
                        } else {
                            let rows = state["item_effects"]["potions"]
                                .as_array_mut()
                                .ok_or("invalid_game_payload")?;
                            for _ in 0..a["count"].as_u64().unwrap() {
                                rows.push(json!([a["item_id"], a["result"]]));
                            }
                        }
                    } else if e["version"] == 15 {
                        let mut native =
                            crate::game_projection::materialize_account(&json!({}), &state)?;
                        if a["category"] != "Предметы"
                            || amount(&a["unit_price"])? != 0
                            || !crate::game::apply_equipment(
                                native["gamer"]
                                    .as_object_mut()
                                    .ok_or("invalid_game_payload")?,
                                text(a, "item_id")?,
                                a["count"].as_i64().ok_or("invalid_game_payload")?,
                            )
                        {
                            return Err("game_invalid_rule".into());
                        }
                        let next = crate::game_projection::account_base(&native)?;
                        for key in ["equipment", "sessions"] {
                            if let Some(value) = next.get(key) {
                                state[key] = value.clone();
                            }
                        }
                    } else {
                        apply_consumable(&mut state, a)?;
                    }
                }
                let expected = winnings
                    + amount(&a["unit_price"])?
                        * a["count"].as_i64().unwrap() as i128
                        * if a["operation"] == "buy" { -1 } else { 1 };
                if expected != amount(&a["coins_delta"])? {
                    return Err("game_invalid_rule".into());
                }
                let items = state["inventory"]
                    .as_array_mut()
                    .ok_or("invalid_game_payload")?;
                let position = items
                    .iter()
                    .position(|v| v["category"] == a["category"] && v["item_id"] == a["item_id"]);
                let before = position
                    .map(|p| items[p]["count"].clone())
                    .unwrap_or(json!(0));
                if before != a["before_count"] {
                    return Err("game_invalid_rule".into());
                }
                if let Some(p) = position {
                    items.remove(p);
                }
                if a["after_count"] != 0 {
                    items.push(json!({"category":a["category"],"item_id":a["item_id"],"count":a["after_count"]}));
                }
                items.sort_by(|a, b| {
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
                change(&mut state, "coins", expected)?;
            }
            _ => return Err("game_unsupported_local_mutation".into()),
        }
    }
    if h["scope"] == "account" {
        codec::validate_projection(&state)?;
    }
    Ok(state)
}
fn verify_snapshot(db: &Connection, account: &str, tip: &str, value: &Value) -> Result<()> {
    let snapshot: String = db
        .query_row(
            "SELECT snapshot_json FROM cloud_game_snapshots WHERE account_id=?1 AND event_id=?2",
            params![account, tip],
            |r| r.get(0),
        )
        .map_err(sql)?;
    if canonical(value) != snapshot {
        return Err("game_exact_replay_mismatch".into());
    }
    Ok(())
}

/// Iterative reconstruction verifies every parent owner and max-parent revision.
/// Cached snapshots are evidence/read optimization only, never reconstruction authority.
pub fn rebuild_chain(db: &Connection, account: &str, key: &str, id: &str) -> Result<Value> {
    rebuild_verified(db, account, key, id, None, None).map(|(value, _)| value)
}

fn rebuild_verified(
    db: &Connection,
    account: &str,
    key: &str,
    id: &str,
    candidate: Option<&mut Value>,
    mut trail: Option<&mut recovery::AccountTrail<'_>>,
) -> Result<(Value, usize)> {
    let verify_tips = candidate.is_some();
    let mut events = HashMap::new();
    let mut pending = vec![id.to_string()];
    let mut bytes = 0usize;
    let mut root_account = None;
    while let Some(id) = pending.pop() {
        if events.contains_key(&id) {
            continue;
        }
        if events.len() >= MAX_ANCESTRY {
            return Err("game_resource_limit".into());
        }
        let e = match candidate.as_deref() {
            Some(proposal) if events.is_empty() => proposal.clone(),
            _ => event(db, account, &id)?,
        };
        let expected = root_account.get_or_insert_with(|| e["header"]["account_id"].clone());
        if owner(&e) != key
            || &e["header"]["account_id"] != expected
            || e["header"]["event_id"] != id
        {
            return Err("game_scope_mismatch".into());
        }
        bytes = bytes
            .checked_add(canonical(&e).len())
            .ok_or("game_resource_limit")?;
        if bytes > MAX_HISTORY_BYTES {
            return Err("game_resource_limit".into());
        }
        pending.extend(ids(&e)?);
        events.insert(id, e);
    }
    if let Some(proposal) = candidate {
        // Only a new, unsigned proposal may choose a different baseline.
        // Received events always replay the exact recorded selection.
        if proposal["version"] == 21 {
            merge::prefer_existing_profile(proposal, &events)?;
            events.insert(id.to_owned(), proposal.clone());
        }
    }
    if let Some(trace) = trail.as_deref_mut() {
        trace.select(db, account, &events, id)?;
    }
    let mut order: Vec<_> = events.values().collect();
    order.sort_by_key(|e| e["header"]["revision"].as_u64());
    let mut plan = merge::Plan::default();
    let mut uses: HashMap<String, usize> = HashMap::new();
    for e in events.values() {
        if e["action"]["kind"] == "merge" {
            plan.prepare(e, &events)?;
        }
        for parent in ids(e)? {
            *uses.entry(parent).or_default() += 1;
        }
    }
    let mut states: BTreeMap<String, (Value, usize)> = BTreeMap::new();
    // A writing award can level up the account. Price both streaks at
    // the same pre-writing level without recursively replaying the account.
    let mut credit_levels = HashMap::new();
    let mut state_bytes = 0usize;
    for e in order {
        let mut parents = BTreeMap::new();
        let mut revision = 0;
        for p in ids(e)? {
            revision = revision.max(
                events[&p]["header"]["revision"]
                    .as_u64()
                    .ok_or("invalid_game_payload")?,
            );
            let count = uses.get_mut(&p).ok_or("game_parent_unknown")?;
            *count -= 1;
            let state = if *count == 0 {
                let (value, size) = states.remove(&p).ok_or("game_parent_unknown")?;
                state_bytes -= size;
                value
            } else {
                states.get(&p).ok_or("game_parent_unknown")?.0.clone()
            };
            parents.insert(p, state);
        }
        if e["header"]["revision"].as_u64() != Some(revision + 1) {
            return Err("game_parent_unknown".into());
        }
        let source = match e["action"]["kind"].as_str() {
            Some("reward") => Some(event(
                db,
                account,
                text(&e["action"], "project_action_id")?,
            )?),
            Some("compensation") => {
                Some(event(db, account, text(&e["action"], "target_action_id")?)?)
            }
            _ => None,
        };
        if e["action"]["kind"] == "reward" && matches!(e["version"].as_u64(), Some(23 | 24)) {
            let previous = parents
                .get(streak_rewards::parent(e)?)
                .ok_or("game_parent_unknown")?;
            streak_rewards::verify_days(
                db,
                account,
                e,
                source
                    .as_ref()
                    .ok_or("game_dependency_project_action_missing")?,
                true,
            )?;
            credit_levels.insert(
                text(&e["header"], "event_id")?,
                previous["level"].as_u64().ok_or("invalid_game_payload")?,
            );
        }
        if e["action"]["kind"] == "global_streak"
            && (e["version"] == 1 || matches!(e["version"].as_u64(), Some(23 | 24)))
        {
            let refs = e["action"]["project_action_ids"]
                .as_array()
                .ok_or("invalid_game_payload")?;
            if refs.len() != 1 {
                return Err("game_unsupported_local_mutation".into());
            }
            let source = event(db, account, refs[0].as_str().ok_or("invalid_game_payload")?)?;
            let base = parents
                .get(
                    e["header"]["parents"][0]
                        .as_str()
                        .ok_or("game_parent_unknown")?,
                )
                .ok_or("game_parent_unknown")?;
            let id = streak_rewards::parent(e)?;
            let parent = events.get(id).ok_or("game_parent_unknown")?;
            let pricing = if matches!(e["version"].as_u64(), Some(23 | 24)) {
                streak_rewards::verify_parent(e, parent, &source)?;
                Some((parent, *credit_levels.get(id).ok_or("game_invalid_rule")?))
            } else {
                if matches!(parent["version"].as_u64(), Some(23 | 24))
                    && parent["action"]["project_action_id"] == source["header"]["event_id"]
                {
                    return Err("game_invalid_rule".into());
                }
                None
            };
            let (after, reward) =
                growth_effect(db, account, &source, base, pricing)?.ok_or("game_invalid_rule")?;
            if e["action"]["after"] != after || e["action"]["reward"] != reward {
                return Err("game_invalid_rule".into());
            }
        }
        let event_id = text(&e["header"], "event_id")?;
        let state = if e["action"]["kind"] == "merge" {
            if verify_tips && id == event_id {
                // All tips were reconstructed in this one traversal, including
                // their shared ancestors. Check the stored evidence only now.
                for (tip, value) in &parents {
                    verify_snapshot(db, account, tip, value)?;
                }
            }
            plan.combine(e, &parents, &events)?
        } else {
            transition_with_source(e, &parents, source.as_ref())?
        };
        if let Some(trace) = trail.as_deref_mut() {
            trace.observe(e, &state)?;
        }
        if plan.needed(event_id) {
            plan.record(event_id, &parents, &state, source)?;
        }
        // Measure a snapshot once, even when many siblings share a parent.
        let size = canonical(&state).len();
        state_bytes += size;
        if state_bytes > MAX_HISTORY_BYTES {
            return Err("game_resource_limit".into());
        }
        states.insert(event_id.to_owned(), (state, size));
    }
    states
        .remove(id)
        .map(|(value, _)| (value, plan.archived_count(id)))
        .ok_or("game_parent_unknown".into())
}
/// Parent reachability prevents an old self echo from rewinding a local descendant.
pub fn covers(
    db: &Connection,
    account: &str,
    key: &str,
    descendant: &str,
    ancestor: &str,
) -> Result<bool> {
    covers_history(db, account, key, descendant, ancestor, false)
}

fn covers_history(
    db: &Connection,
    account: &str,
    key: &str,
    descendant: &str,
    ancestor: &str,
    effective_only: bool,
) -> Result<bool> {
    let mut pending = vec![descendant.to_owned()];
    let mut seen = HashSet::new();
    let mut bytes = 0usize;
    while let Some(id) = pending.pop() {
        if !seen.insert(id.clone()) {
            continue;
        }
        if seen.len() > MAX_ANCESTRY {
            return Err("game_resource_limit".into());
        }
        let e = event(db, account, &id)?;
        if owner(&e) != key {
            return Err("game_scope_mismatch".into());
        }
        bytes = bytes
            .checked_add(canonical(&e).len())
            .ok_or("game_resource_limit")?;
        if bytes > MAX_HISTORY_BYTES {
            return Err("game_resource_limit".into());
        }
        if id == ancestor {
            return Ok(true);
        }
        pending.extend(if effective_only {
            merge::effective_parents(&e)?
        } else {
            ids(&e)?
        });
    }
    Ok(false)
}

/// Sealing is a one-time operation; retry reads the original envelope verbatim.
pub fn seal(
    db: &Connection,
    account: &str,
    id: &str,
    frame: &[u8],
    nonce: &[u8],
    ciphertext: &[u8],
) -> Result<()> {
    if nonce.len() != 24 || !(16..=codec::MAX_FRAME_BYTES + 16).contains(&ciphertext.len()) {
        return Err("invalid_game_payload".into());
    }
    let compression_view =
        crate::frame_compression::canonical_view(frame).map_err(str::to_owned)?;
    let frame: &[u8] = compression_view.as_ref();
    let (stored,n,c,state): (Vec<u8>,Option<Vec<u8>>,Option<Vec<u8>>,String) = db.query_row("SELECT canonical_frame,nonce,ciphertext,state FROM cloud_game_events WHERE account_id=?1 AND event_id=?2",params![account,id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).map_err(sql)?;
    if stored != frame
        || n.as_ref().is_some_and(|v| v != nonce)
        || c.as_ref().is_some_and(|v| v != ciphertext)
    {
        return Err("game_exact_replay_mismatch".into());
    }
    if n.is_some() {
        return Ok(());
    }
    if state != "unsealed" {
        return Err("game_scope_mismatch".into());
    }
    db.execute("UPDATE cloud_game_events SET nonce=?1,ciphertext=?2,state='sealed' WHERE account_id=?3 AND event_id=?4",params![nonce,ciphertext,account,id]).map_err(sql)?;
    Ok(())
}
pub fn receipt(db: &Connection, account: &str, id: &str, sequence: i64) -> Result<()> {
    if !(1..=9007199254740991).contains(&sequence) {
        return Err("invalid_game_payload".into());
    }
    let (nonce,prior): (Option<Vec<u8>>,Option<i64>) = db.query_row("SELECT nonce,receipt_sequence FROM cloud_game_events WHERE account_id=?1 AND event_id=?2",params![account,id],|r|Ok((r.get(0)?,r.get(1)?))).map_err(sql)?;
    if nonce.is_none() {
        return Err("game_scope_mismatch".into());
    }
    if prior.is_some_and(|p| p != sequence) {
        return Err("game_exact_replay_mismatch".into());
    }
    if prior.is_none() {
        db.execute(
            "UPDATE cloud_game_events SET receipt_sequence=?1 WHERE account_id=?2 AND event_id=?3",
            params![sequence, account, id],
        )
        .map_err(sql)?;
    }
    // No state='applied': upload success is not authenticated self echo.
    Ok(())
}
fn reward_identity(db: &Connection, account: &str, e: &Value) -> Result<()> {
    let a = &e["action"];
    let frame = codec::frame(e)?;
    if e["header"]["scope"] != "account" || a["kind"] != "reward" {
        return Err("game_scope_mismatch".into());
    }
    let source = event(db, account, text(a, "project_action_id")?)?;
    if source["header"]["scope"] != "project"
        || source["header"]["account_id"] != e["header"]["account_id"]
        || source["header"]["project_id"] != a["project_id"]
        || source["header"]["rule"] != e["header"]["rule"]
        || (e["version"] == 24) != (source["version"] == 24)
        || (!matches!(e["version"].as_u64(), Some(23 | 24))
            && source["action"]["reward"] != a["reward"])
        || !matches!(
            source["action"]["kind"].as_str(),
            Some("writing" | "completion" | "streak")
        )
    {
        return Err("game_reward_duplicate_mismatch".into());
    }
    if matches!(e["version"].as_u64(), Some(23 | 24)) {
        streak_rewards::verify_credit(db, account, e, &source, true)?;
    }
    let prior: Option<(String,String,Vec<u8>)> = db.query_row("SELECT event_id,project_action_id,canonical_frame FROM cloud_game_rewards WHERE account_id=?1 AND (reward_id=?2 OR project_action_id=?3 OR event_id=?4)",params![account,text(a,"reward_id")?,text(a,"project_action_id")?,text(&e["header"],"event_id")?],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(sql)?;
    if let Some((id, source, prior)) = prior {
        if id != text(&e["header"], "event_id")?
            || source != text(a, "project_action_id")?
            || prior != frame
        {
            return Err("game_reward_duplicate_mismatch".into());
        }
    } else {
        db.execute(
            "INSERT INTO cloud_game_rewards VALUES(?1,?2,?3,?4,?5)",
            params![
                account,
                text(a, "reward_id")?,
                text(&e["header"], "event_id")?,
                text(a, "project_action_id")?,
                frame
            ],
        )
        .map_err(sql)?;
    }
    Ok(())
}
/// Durable paired intents. This internal boundary accepts only the two frozen
/// action variants and validates stable IDs before any insertion.
/// The caller owns the enclosing local semantic transaction.
fn queue_reward_pair_inner(
    db: &Connection,
    account: &str,
    source_key: &str,
    project: &Value,
    reward: &Value,
) -> Result<bool> {
    codec::validate(project)?;
    codec::validate(reward)?;
    verify_effect(project)?;
    let ph = &project["header"];
    let pa = &project["action"];
    let rh = &reward["header"];
    let ra = &reward["action"];
    if ph["scope"] != "project"
        || rh["scope"] != "account"
        || ra["kind"] != "reward"
        || ph["account_id"] != rh["account_id"]
        || !matches!(pa["kind"].as_str(), Some("writing" | "completion"))
    {
        return Err("game_scope_mismatch".into());
    }
    let source = if pa["kind"] == "writing" {
        json!([
            ph["project_id"],
            text(pa, "progress_entity_id")?.strip_prefix("stage:"),
            pa["progress_event_id"],
            pa["fact"]["entry_id"]
        ])
    } else {
        json!([ph["project_id"], ph["stage_id"], pa["completion_id"]])
    };
    let pid = stable_action_id(text(ph, "account_id")?, text(pa, "kind")?, &source);
    let rid = stable_action_id(text(ph, "account_id")?, "reward", &json!(pid));
    if ph["event_id"] != pid || rh["event_id"] != rid || ra["project_action_id"] != pid {
        return Err("game_scope_mismatch".into());
    }
    let old: Option<(String,Option<String>)>=db.query_row("SELECT project_action_id,reward_action_id FROM cloud_game_sources WHERE account_id=?1 AND source_key=?2",params![account,source_key],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(sql)?;
    if old
        .as_ref()
        .is_some_and(|(p, r)| p != &pid || r.as_deref() != Some(&rid))
    {
        return Err("game_reward_duplicate_mismatch".into());
    }
    // A savepoint also protects callers that handle an error without rolling back
    // their outer transaction: never leave half of the source/reward pair behind.
    db.execute_batch("SAVEPOINT game_reward_pair")
        .map_err(sql)?;
    let result = (|| {
        preserve(db, account, project, "unsealed")?;
        preserve(db, account, reward, "unsealed")?;
        reward_identity(db, account, reward)?;
        if old.is_none() {
            db.execute(
                "INSERT INTO cloud_game_sources VALUES(?1,?2,?3,?4)",
                params![account, source_key, pid, rid],
            )
            .map_err(sql)?;
        }
        Ok(old.is_none())
    })();
    if result.is_err() {
        db.execute_batch("ROLLBACK TO game_reward_pair")
            .map_err(sql)?;
    }
    db.execute_batch("RELEASE game_reward_pair").map_err(sql)?;
    result
}

fn blocker(db: &Connection, account: &str, key: &str, id: &str, code: &str) -> Result<()> {
    db.execute("INSERT INTO cloud_game_blockers VALUES(?1,?2,?3,?4) ON CONFLICT(account_id,owner_key,event_id) DO UPDATE SET code=excluded.code",params![account,key,id,code]).map_err(sql)?;
    Ok(())
}
pub fn queue_reward_pair(
    db: &Connection,
    account: &str,
    source_key: &str,
    project: &Value,
    reward: &Value,
) -> Result<bool> {
    let result = queue_reward_pair_inner(db, account, source_key, project, reward);
    if let Err(code) = &result {
        if matches!(
            code.as_str(),
            "game_exact_replay_mismatch" | "game_reward_duplicate_mismatch"
        ) {
            blocker(
                db,
                account,
                "account",
                text(&reward["header"], "event_id")?,
                code,
            )?;
        }
    }
    result
}

/// No timestamp, insertion order or server sequence participates in choosing tips.
pub fn next_tips(db: &Connection, account: &str, e: &Value) -> Result<Vec<String>> {
    let key = owner(e);
    let id = text(&e["header"], "event_id")?;
    let old = tips(db, account, &key)?;
    let mut next = Vec::new();
    let mut descended = false;
    for tip in old {
        if tip == id {
            next.push(tip);
            continue;
        }
        if covers(db, account, &key, &tip, id)? {
            descended = true;
            next.push(tip);
        } else if !covers(db, account, &key, id, &tip)? {
            next.push(tip);
        }
    }
    if !descended {
        next.push(id.to_owned());
    }
    next.sort();
    next.dedup();
    if next.len() > 64 {
        return Err("game_resource_limit".into());
    }
    Ok(next)
}
#[derive(Debug)]
struct ApplyError(String);
impl From<String> for ApplyError {
    fn from(s: String) -> Self {
        Self(s)
    }
}
impl From<&str> for ApplyError {
    fn from(s: &str) -> Self {
        Self(s.into())
    }
}
impl From<rusqlite::Error> for ApplyError {
    fn from(_: rusqlite::Error) -> Self {
        Self("game_storage_error".into())
    }
}
impl From<crate::sqlite::StorageError> for ApplyError {
    fn from(_: crate::sqlite::StorageError) -> Self {
        Self("game_storage_error".into())
    }
}
struct ApplyPlan {
    sequence: i64,
    outcome: String,
    snapshot: Value,
    tips: Vec<String>,
    payload: Option<String>,
    reuse_local: bool,
    recovered_decision: bool,
    recheck_local_reward: bool,
}
fn retain_blocker(db: &Connection, a: &str, key: &str, id: &str, code: &str) -> Result<()> {
    db.execute("INSERT INTO cloud_game_blockers VALUES(?1,?2,?3,?4) ON CONFLICT(account_id,owner_key,event_id) DO UPDATE SET code=excluded.code",params![a,key,id,code]).map_err(sql)?;
    Ok(())
}
/// Match the entire authenticated envelope against the retained transport row.
/// No sequence-only receipt or compatibility snapshot is accepted as proof.
fn inbox_sequence(db: &Connection, a: &str, e: &Value, n: &[u8], c: &[u8]) -> Result<i64> {
    let h = &e["header"];
    let seq: Option<i64> = if h["scope"] == "account" {
        db.query_row("SELECT server_sequence FROM cloud_sync_account_inbox WHERE account_id=?1 AND event_id=?2 AND canonical_user_id=?3 AND scope='account' AND device_id=?4 AND entity_id=?5 AND entity_type='account_game' AND operation='upsert' AND sync_revision=?6 AND updated_at=?7 AND deleted_at IS NULL AND crypto_version=2 AND aad_version=2 AND nonce=?8 AND ciphertext=?9",params![a,text(h,"event_id")?,text(h,"account_id")?,text(h,"device_id")?,text(h,"entity_id")?,h["revision"].as_i64(),text(h,"updated_at")?,n,c],|r|r.get(0)).optional().map_err(sql)?
    } else {
        db.query_row("SELECT i.server_sequence FROM cloud_sync_inbox i JOIN cloud_sync_event_objects o USING(account_id,event_id) WHERE i.account_id=?1 AND i.event_id=?2 AND i.project_id=?3 AND i.device_id=?4 AND i.entity_id=?5 AND i.entity_type='project_game' AND i.operation='event' AND i.sync_revision=?6 AND i.updated_at=?7 AND i.deleted_at IS NULL AND o.crypto_version=1 AND o.aad_version=1 AND o.nonce=?8 AND o.ciphertext=?9",params![a,text(h,"event_id")?,text(h,"project_id")?,text(h,"device_id")?,text(h,"entity_id")?,h["revision"].as_i64(),text(h,"updated_at")?,n,c],|r|r.get(0)).optional().map_err(sql)?
    };
    seq.ok_or("game_scope_mismatch".into())
}
fn local_source(db: &Connection) -> Result<(Option<String>, Value)> {
    let raw: Option<String> = db
        .query_row("SELECT payload_json FROM game_state WHERE id=1", [], |r| {
            r.get(0)
        })
        .optional()
        .map_err(sql)?;
    let value = match &raw {
        Some(raw) => serde_json::from_str(raw).map_err(|_| "game_legacy_extension_unsupported")?,
        None => {
            json!({"gamer":serde_json::from_str::<Value>(include_str!("../../src/cloud/__fixtures__/gameLegacyDefaultsV1.json")).map_err(|_|"game_storage_error")?})
        }
    };
    Ok((raw, value))
}
fn local_snapshot(db: &Connection, key: &str, e: &Value, current: &Value) -> Result<Option<Value>> {
    let actual = if e["header"]["scope"] == "account" {
        crate::game_projection::account_base(current)
    } else {
        let p = text(&e["header"], "project_id")?;
        let s = e["header"]["stage_id"].as_str();
        let src = crate::game_migration::owner_source(db, current, p, s)?;
        crate::game_projection::streak_base(&src,false).map(|streak| {
            let legacy=s.map(|s|format!("stage:{p}:{s}")).unwrap_or_else(||format!("project:{p}"));
            let claims=&current["gamer"]["complete_bonus_projects"];
            json!({"streak":streak,"completion_claimed":claims.as_array().is_some_and(|v|v.contains(&json!(legacy))||v.contains(&json!(format!("completion:{key}"))))})
        })
    };
    Ok(actual.ok())
}
fn local_matches(db: &Connection, a: &str, e: &Value, current: &Value) -> Result<bool> {
    let key = owner(e);
    let prior: Option<String> = db
        .query_row(
            "SELECT snapshot_json FROM cloud_game_projection WHERE account_id=?1 AND owner_key=?2",
            params![a, key],
            |r| r.get(0),
        )
        .optional()
        .map_err(sql)?;
    let Some(actual) = local_snapshot(db, &key, e, current)? else {
        return Ok(false);
    };
    if let Some(raw) = prior {
        return Ok(
            actual == serde_json::from_str::<Value>(&raw).map_err(|_| "invalid_game_payload")?
        );
    }
    let candidate:Option<String>=db.query_row("SELECT c.base_json FROM cloud_game_migrations m JOIN cloud_game_candidates c USING(candidate_id) WHERE m.account_id=?1 AND m.owner_key=?2",params![a,key],|r|r.get(0)).optional().map_err(sql)?.flatten();
    if let Some(raw) = candidate {
        let base: Value = serde_json::from_str(&raw).map_err(|_| "invalid_game_payload")?;
        // Account candidate stores base; Project candidate stores the typed event.
        let expected = if e["header"]["scope"] == "account" {
            base
        } else {
            transition(&base, &BTreeMap::new())?
        };
        return Ok(actual == expected);
    }
    // A clean second device may import. Nonempty independent local state needs
    // an explicit full-tip decision, with recovery evidence retained below.
    let default = json!({"gamer":serde_json::from_str::<Value>(include_str!("../../src/cloud/__fixtures__/gameLegacyDefaultsV1.json")).map_err(|_|"game_storage_error")?});
    let baseline = if e["header"]["scope"] == "account" {
        crate::game_projection::account_base(&default)?
    } else {
        json!({"streak":crate::game_projection::streak_base(&json!({}),false)?,"completion_claimed":false})
    };
    Ok(actual == baseline)
}
// The compatibility trigger retains complete local payloads, including fields
// which never travel. Only connected, reproducible changes to the previously
// authenticated account projection can supply an automatic local candidate.
enum LocalEvidence {
    Equivalent,
    PortableAction(String, merge::LocalChanges),
}

fn verified_local_action(
    db: &Connection,
    a: &str,
    before: Value,
    after: &Value,
    at: &str,
    events: &mut HashSet<String>,
) -> Result<bool> {
    let Some(notification) = after["notifications"]["new"][0]["fields"]["notification_id"].as_str()
    else {
        return Ok(false);
    };
    if !events.insert(notification.to_owned())
        || ["new", "read"].iter().any(|key| {
            before["notifications"][*key]
                .as_array()
                .is_some_and(|items| {
                    items
                        .iter()
                        .any(|item| item["fields"]["notification_id"] == notification)
                })
        })
    {
        return Ok(false);
    }
    if notification.starts_with("game-notice:") {
        return Ok(crate::game::GameApplicationService::matches_local_command(
            before,
            after,
            notification,
            at,
        ));
    }
    let Some(id) = notification
        .strip_prefix("progress-reward:")
        .and_then(|v| v.strip_suffix(":0"))
    else {
        return Ok(false);
    };
    let source: Option<(String, f64)> = db.query_row(
                "SELECT w.project_id,w.delta_symbols FROM domain_events w
                 WHERE w.event_id=?1 AND w.event_type='ProgressAdded' AND w.consumer='game'
                   AND w.status='processed' AND w.delta_symbols>0
                   AND NOT EXISTS(SELECT 1 FROM cloud_sync_project_bindings WHERE project_id=w.project_id)
                   AND NOT EXISTS(SELECT 1 FROM cloud_game_sources WHERE account_id=?2 AND source_key=w.event_id)",
                params![id, a], |r| Ok((r.get(0)?, r.get(1)?)),
            ).optional().map_err(sql)?;
    Ok(source.is_some_and(|(project, delta)| {
        crate::game::matches_local_writing_reward(before, after, id, &project, delta)
    }))
}

fn verified_local_evidence(
    db: &Connection,
    a: &str,
    current: &Value,
) -> Result<Option<LocalEvidence>> {
    let prior: Option<(String, String, i64)> = db
        .query_row(
            "SELECT p.head_event_id,p.snapshot_json,e.server_sequence
         FROM cloud_game_projection p
         JOIN cloud_game_events e ON e.account_id=p.account_id AND e.event_id=p.head_event_id
           AND e.owner_key=p.owner_key AND e.revision=p.generation
         JOIN cloud_game_snapshots s ON s.account_id=e.account_id AND s.event_id=e.event_id
           AND s.snapshot_json=p.snapshot_json
         JOIN cloud_game_blockers b ON b.account_id=p.account_id AND b.owner_key=p.owner_key
         WHERE p.account_id=?1 AND p.owner_key='account' AND e.server_sequence IS NOT NULL
           AND b.event_id='' AND b.code='game_unsupported_local_mutation'
           AND NOT EXISTS(SELECT 1 FROM cloud_game_local_restrictions)",
            [a],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(sql)?;
    let Some((head, raw, seq)) = prior else {
        return Ok(None);
    };
    if !ack_proven(db, a, seq).map_err(sql)? {
        return Ok(None);
    }
    let base = rebuild_chain(db, a, "account", &head)?;
    let Ok(mut expected) = crate::game_projection::account_base(current) else {
        return Ok(None);
    };
    if canonical(&base) != raw {
        return Ok(None);
    }
    // Walk only the outstanding suffix. Each change must reproduce from a
    // processed, unbound ProgressAdded event, trade or legacy withdrawal.
    // A later valid action cannot legitimize an earlier unsupported edit.
    let mut statement = db
        .prepare(
            "SELECT prior_payload_json,payload_json,created_at FROM cloud_game_local_mutations
         WHERE account_id=?1 ORDER BY mutation_id DESC LIMIT 4096",
        )
        .map_err(sql)?;
    let mut rows = statement.query([a]).map_err(sql)?;
    let mut latest = None;
    let mut changes = merge::LocalChanges::default();
    let mut events = HashSet::new();
    let mut bytes = 0usize;
    while let Some(row) = rows.next().map_err(sql)? {
        let before: String = row.get(0).map_err(sql)?;
        let after: String = row.get(1).map_err(sql)?;
        bytes = bytes
            .saturating_add(before.len())
            .saturating_add(after.len());
        if bytes > MAX_HISTORY_BYTES {
            return Ok(None);
        }
        let (Ok(before), Ok(after)) = (
            serde_json::from_str::<Value>(&before),
            serde_json::from_str::<Value>(&after),
        ) else {
            return Ok(None);
        };
        let (Ok(previous), Ok(next)) = (
            crate::game_projection::account_base(&before),
            crate::game_projection::account_base(&after),
        ) else {
            return Ok(None);
        };
        if next != expected {
            return Ok(None);
        }
        if previous != next {
            let raw_at: String = row.get(2).map_err(sql)?;
            let Ok(at) = crate::document_sync::timestamp(&raw_at) else {
                return Ok(None);
            };
            if !verified_local_action(db, a, before, &after, &raw_at, &mut events)? {
                return Ok(None);
            }
            changes.record(&previous, &next)?;
            latest.get_or_insert(at);
        }
        if previous == base {
            return Ok(Some(match latest {
                Some(at) => LocalEvidence::PortableAction(at, changes),
                None => LocalEvidence::Equivalent,
            }));
        }
        expected = previous;
    }
    Ok(None)
}

fn verified_local_equivalent(db: &Connection, a: &str, current: &Value) -> Result<bool> {
    Ok(matches!(
        verified_local_evidence(db, a, current)?,
        Some(LocalEvidence::Equivalent)
    ))
}

// Do not turn a recoverable withdrawal into an unprovable bound writing
// reward while its decision is waiting for the authenticated self-echo.
pub(crate) fn recovering_withdrawal(db: &Connection) -> Result<Option<String>> {
    let candidate: Option<(String, String)> = db
        .query_row(
            "SELECT b.account_id,p.head_event_id FROM cloud_game_blockers b
             JOIN cloud_game_projection p USING(account_id,owner_key)
             WHERE b.owner_key='account' AND b.event_id='' AND b.code='game_unsupported_local_mutation'
               AND json_type(p.snapshot_json,'$.legacy.savings.open')='array'
               AND json_type(p.snapshot_json,'$.legacy.savings.closed') IS NULL
               AND EXISTS(SELECT 1 FROM domain_events w JOIN cloud_sync_project_bindings j USING(project_id)
                 WHERE j.account_id=b.account_id AND w.consumer='game' AND w.processed_at IS NULL
                   AND w.status='pending' AND w.last_error IS NULL)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(sql)?;
    let Some((account, head)) = candidate else {
        return Ok(None);
    };
    if tips(db, &account, "account")? != [head] {
        return Ok(None);
    }
    let (_, current) = local_source(db)?;
    if matches!(
        verified_local_evidence(db, &account, &current)?,
        Some(LocalEvidence::PortableAction(_, _))
    ) && crate::game_projection::account_base(&current)?["legacy"]["savings"]["closed"]
        .is_string()
    {
        return Ok(Some(account));
    }
    Ok(None)
}

// Only the originating device can retire the compatibility blocker, on the
// exact echo of a decision covering every tip and the frozen local payload.
fn local_reward_decision(
    db: &Connection,
    a: &str,
    e: &Value,
    current: &Value,
) -> std::result::Result<bool, ApplyError> {
    let parents = ids(e)?;
    if parents.is_empty() || tips(db, a, "account")? != parents {
        return Ok(false);
    }
    let frozen: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM cloud_game_decisions d
         JOIN cloud_game_projection p ON p.account_id=d.account_id AND p.owner_key='account'
         WHERE d.account_id=?1 AND d.event_id=?2 AND d.expected_tips_json=?3
           AND d.expected_local_json=p.snapshot_json)",
        params![
            a,
            text(&e["header"], "event_id")?,
            canonical(&json!(parents))
        ],
        |r| r.get(0),
    )?;
    if !frozen {
        return Ok(false);
    }
    let Some(evidence) = verified_local_evidence(db, a, current)? else {
        return Ok(false);
    };
    if e["action"]["kind"] == "adopt_local" {
        let LocalEvidence::PortableAction(at, changes) = evidence else {
            return Ok(false);
        };
        return Ok(e["header"]["updated_at"] == at
            && parents.len() == 1
            && merge::rebase_local(db, a, current, &parents[0], &changes)?.0
                == e["action"]["base"]);
    }
    // Older explicit v1 decisions keep their original meaning. An automatic
    // merge cannot retire local edits that have not yet been published.
    Ok(e["action"]["kind"] == "resolution"
        || e["action"]["kind"] == "merge" && matches!(evidence, LocalEvidence::Equivalent))
}

// Keep all local mutation evidence. Lift the shared marker only if the
// independent project histories still agree with their authenticated heads.
fn recheck_reward_owners(
    db: &Connection,
    scope: &metadata::MetadataScope,
) -> std::result::Result<(), ApplyError> {
    let a = &scope.account_id;
    // Only local_reward_decision can mark an echoed decision pending here.
    // A later compatibility write changes the lifecycle back to blocked.
    let pending: Option<(String, i64, String)> = db.query_row(
        "SELECT e.event_id,e.server_sequence,p.snapshot_json FROM cloud_game_migrations m
         JOIN cloud_game_projection p USING(account_id,owner_key)
         JOIN cloud_game_events e ON e.account_id=m.account_id AND e.event_id=m.candidate_id
           AND e.event_id=p.head_event_id AND e.owner_key=p.owner_key AND e.revision=p.generation
         JOIN cloud_game_snapshots s ON s.account_id=e.account_id AND s.event_id=e.event_id
           AND s.snapshot_json=p.snapshot_json
         JOIN cloud_game_decisions d ON d.account_id=e.account_id AND d.event_id=e.event_id
           AND d.expected_tips_json=e.parents_json
         JOIN cloud_game_blockers b ON b.account_id=m.account_id AND b.owner_key=m.owner_key
           AND b.event_id='' AND b.code=m.blocker
         WHERE m.account_id=?1 AND m.owner_key='account' AND m.lifecycle='self_echo_pending'
           AND m.blocker='game_unsupported_local_mutation' AND e.state='applied'
           AND e.server_sequence IS NOT NULL AND NOT EXISTS(SELECT 1 FROM cloud_game_local_restrictions)",
        [a], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).optional()?;
    let Some((id, sequence, snapshot)) = pending else {
        return Ok(());
    };
    if tips(db, a, "account")? != [id.as_str()] || !ack_proven(db, a, sequence)? {
        return Ok(());
    }
    let (_, current) = local_source(db)?;
    let decision = event(db, a, &id)?;
    if decision["header"]["device_id"] != scope.device_id
        || !local_matches(db, a, &decision, &current)?
        || canonical(&rebuild_chain(db, a, "account", &id)?) != snapshot
    {
        return Ok(());
    }
    let mut statement = db.prepare(
        "SELECT owner_key FROM cloud_game_migrations
         WHERE account_id=?1 AND owner_key!='account' AND lifecycle='blocked'
           AND blocker='game_unsupported_local_mutation' LIMIT 4097",
    )?;
    let owners = statement
        .query_map([a], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if owners.len() > 4096 {
        return Ok(());
    }
    for key in owners {
        let heads = tips(db, a, &key)?;
        let [head] = heads.as_slice() else {
            return Ok(());
        };
        let record: Option<(i64, String)> = db.query_row(
            "SELECT e.server_sequence,p.snapshot_json FROM cloud_game_events e
             JOIN cloud_game_projection p ON p.account_id=e.account_id AND p.owner_key=e.owner_key
               AND p.head_event_id=e.event_id AND p.generation=e.revision
             JOIN cloud_game_snapshots s USING(account_id,event_id)
             JOIN cloud_sync_project_bindings b ON b.account_id=e.account_id AND b.project_id=e.project_id
             WHERE e.account_id=?1 AND e.owner_key=?2 AND e.event_id=?3 AND e.scope='project'
               AND e.state='applied' AND e.server_sequence IS NOT NULL AND p.snapshot_json=s.snapshot_json",
            params![a, key, head], |r| Ok((r.get(0)?, r.get(1)?)),
        ).optional()?;
        let Some((seq, snapshot)) = record else {
            return Ok(());
        };
        if !ack_proven(db, a, seq)? {
            return Ok(());
        }
        let prior = event(db, a, head)?;
        if owner(&prior) != key || !local_matches(db, a, &prior, &current)? {
            return Ok(());
        }
        let verified = dependencies(db, a, &scope.canonical_user_id, &prior)
            .and_then(|_| rebuild_chain(db, a, &key, head));
        match verified {
            Ok(value) if canonical(&value) == snapshot => {}
            Err(error) if error == "game_storage_error" => return Err(error.into()),
            _ => return Ok(()),
        }
    }
    db.execute(
        "DELETE FROM cloud_game_blockers WHERE account_id=?1 AND owner_key='account'
                AND event_id='' AND code='game_unsupported_local_mutation'",
        [a],
    )?;
    db.execute(
        "UPDATE cloud_game_migrations SET lifecycle='self_echo_pending', blocker=NULL
                WHERE account_id=?1 AND blocker='game_unsupported_local_mutation'
                  AND ((owner_key!='account' AND lifecycle='blocked')
                    OR (owner_key='account' AND lifecycle='self_echo_pending'))",
        [a],
    )?;
    Ok(())
}

// Revisit a verified decision after an independent project dependency recovers.
// The caller holds the same scoped write transaction as apply/reconciliation.
fn retry_local_recheck(db: &Connection, scope: &metadata::MetadataScope) -> Result<()> {
    let a = &scope.account_id;
    let pending: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM cloud_game_migrations WHERE account_id=?1
         AND owner_key='account' AND lifecycle='self_echo_pending'
         AND blocker='game_unsupported_local_mutation')",
            [a],
            |r| r.get(0),
        )
        .map_err(sql)?;
    if pending {
        recheck_reward_owners(db, scope).map_err(|error| error.0)?;
        activate_completed(db, a).map_err(sql)?;
    }
    Ok(())
}

fn activate_completed(db: &Connection, a: &str) -> rusqlite::Result<()> {
    // One accepted genesis cannot prematurely activate a multi-owner capture.
    let complete: bool = db.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM cloud_game_migrations m
            LEFT JOIN cloud_game_events e ON e.account_id=m.account_id AND e.event_id=m.candidate_id
            LEFT JOIN cloud_game_apply_ledger l ON l.account_id=e.account_id AND l.event_id=e.event_id
            WHERE m.account_id=?1 AND (m.lifecycle IN ('blocked','conflict') OR e.state IS NOT 'applied' OR l.outcome IS NOT 'applied'))
         AND EXISTS(SELECT 1 FROM cloud_game_migrations WHERE account_id=?1 AND owner_key='account')
         AND NOT EXISTS(SELECT 1 FROM cloud_sync_project_bindings b WHERE b.account_id=?1 AND NOT EXISTS(
            SELECT 1 FROM cloud_game_migrations m WHERE m.account_id=b.account_id AND m.owner_key=json_array(b.project_id,NULL)))
         AND NOT EXISTS(SELECT 1 FROM stages s JOIN cloud_sync_project_bindings b ON b.project_id=s.project_id
            WHERE b.account_id=?1 AND NOT EXISTS(SELECT 1 FROM cloud_game_migrations m
            WHERE m.account_id=b.account_id AND m.owner_key=json_array(b.project_id,s.id)))",
        [a], |r| r.get(0),
    )?;
    if complete {
        db.execute("UPDATE cloud_game_migrations SET lifecycle='active',blocker=NULL
            WHERE account_id=?1 AND lifecycle='self_echo_pending'
              AND NOT EXISTS(SELECT 1 FROM cloud_game_blockers WHERE account_id=?1)
              AND NOT EXISTS(SELECT 1 FROM cloud_game_events WHERE account_id=?1 AND state='waiting')",[a])?;
    }
    Ok(())
}

// Offline devices can independently observe the same loss or missed day.
// The peer has already been unframed. Preserve both exact envelopes and
// accept only a different observer of the same deterministic transition.
fn same_calendar_action(frame: &[u8], peer: &Value, device: Option<&str>) -> bool {
    let Some(id) = calendar_action_id(peer) else {
        return false;
    };
    let Ok(mut local) = codec::unframe(frame, false) else {
        return false;
    };
    if local["header"]["device_id"] == peer["header"]["device_id"]
        || device.is_some_and(|id| local["header"]["device_id"] != id)
        || peer["header"]["event_id"] != id
    {
        return false;
    }
    local["header"]["device_id"] = peer["header"]["device_id"].clone();
    local["header"]["updated_at"] = peer["header"]["updated_at"].clone();
    // V2 loss records the observation date. For a freeze the writing day
    // itself is protected and must be identical on both devices.
    if peer["version"] == 2 {
        local["action"]["writing_day"] = peer["action"]["writing_day"].clone();
    }
    local == *peer
}

/// Atomic native apply for both cryptographic domains. This boundary is internal
/// until the paired production readers and capability declaration are activated.
pub fn apply(
    db: &mut crate::sqlite::PrivilegedRemoteApplyConnection,
    scope: &metadata::MetadataScope,
    frame: &[u8],
    nonce: &[u8],
    ciphertext: &[u8],
    project: bool,
) -> Result<String> {
    let compression_view =
        crate::frame_compression::canonical_view(frame).map_err(str::to_owned)?;
    let frame = compression_view.as_ref();
    let e = codec::unframe(frame, project)?;
    let h = &e["header"];
    let a = &scope.account_id;
    let id = text(h, "event_id")?;
    let key = owner(&e);
    db.execute_planned_many_once(|tx|->std::result::Result<(_, (String,Option<ApplyPlan>)),ApplyError>{
        metadata::assert_runtime_scope(tx,a,&scope.canonical_user_id,&scope.device_id).map_err(|_|"game_scope_mismatch")?;
        if h["account_id"]!=scope.canonical_user_id{return Err("game_scope_mismatch".into())}
        let sequence=inbox_sequence(tx,a,&e,nonce,ciphertext)?;
        let prior:Option<(Vec<u8>,Option<Vec<u8>>,Option<Vec<u8>>,Option<i64>,Option<i64>)>=tx.query_row("SELECT canonical_frame,nonce,ciphertext,server_sequence,receipt_sequence FROM cloud_game_events WHERE account_id=?1 AND event_id=?2",params![a,id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).optional()?;
        let proof:Option<String>=tx.query_row("SELECT outcome FROM cloud_game_apply_ledger WHERE account_id=?1 AND event_id=?2 AND server_sequence=?3 AND nonce=?4 AND ciphertext=?5 AND canonical_frame=?6",params![a,id,sequence,nonce,ciphertext,frame],|r|r.get(0)).optional()?;
        let shared_calendar_action = prior.as_ref().is_some_and(|(f,_,_,s,r)| {
            r.is_none() && (s.is_none() || *s == Some(sequence) && proof.is_some())
                && same_calendar_action(f, &e, Some(&scope.device_id))
        });
        if !shared_calendar_action && prior.as_ref().is_some_and(|(f,n,c,s,r)|f!=frame||n.as_ref().is_some_and(|n|n!=nonce)||c.as_ref().is_some_and(|c|c!=ciphertext)||s.is_some_and(|s|s!=sequence)||r.is_some_and(|s|s!=sequence)) {
            retain_blocker(tx,a,&key,id,"game_exact_replay_mismatch")?;
            return Ok((vec![],("waiting".into(),None)));
        }
        if let Some(outcome)=proof{return Ok((vec![],(outcome,None)))}
        if !shared_calendar_action {
            preserve(tx,a,&e,"waiting")?;
            tx.execute("UPDATE cloud_game_events SET nonce=?1,ciphertext=?2,server_sequence=?3 WHERE account_id=?4 AND event_id=?5",params![nonce,ciphertext,sequence,a,id])?;
        }
        let ready=(||->Result<Value>{
            dependencies(tx,a,&scope.canonical_user_id,&e)?;
            for parent in ids(&e)? {
                let proven:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM cloud_game_apply_ledger l JOIN cloud_game_events e USING(account_id,event_id) WHERE l.account_id=?1 AND l.event_id=?2 AND e.owner_key=?3 AND e.state=l.outcome AND e.server_sequence=l.server_sequence AND e.nonce=l.nonce AND e.ciphertext=l.ciphertext AND e.canonical_frame=l.canonical_frame)",params![a,parent,key],|r|r.get(0)).map_err(sql)?;
                if !proven {
                    // A peer may have published the same calendar action.
                    // Its exact encrypted proof lives in the apply ledger.
                    let seq: Option<i64> = tx.query_row(
                        "SELECT server_sequence FROM cloud_game_events WHERE account_id=?1 AND event_id=?2 AND owner_key=?3",
                        params![a,parent,key], |r| r.get(0)
                    ).optional().map_err(sql)?.flatten();
                    if !ack_proven(tx,a,seq.ok_or("game_parent_unknown")?).map_err(sql)? {
                        return Err("game_parent_unknown".into());
                    }
                }
            }
            rebuild_chain(tx,a,&key,id)
        })();
        let snapshot=match ready {Ok(v)=>v,Err(code)=>{if code=="game_storage_error"{return Err(code.into())}retain_blocker(tx,a,&key,id,&code)?;return Ok((vec![],("waiting".into(),None)))}};
        if shared_calendar_action {
            // Preserve the local frame and sealed bytes verbatim. The remote
            // envelope is recorded verbatim in cloud_game_apply_ledger below.
            tx.execute("UPDATE cloud_game_events SET server_sequence=?1 WHERE account_id=?2 AND event_id=?3", params![sequence,a,id])?;
        }
        if e["action"]["kind"]=="reward" {
            tx.execute_batch("SAVEPOINT game_reward_validation")?;
            let valid=reward_identity(tx,a,&e);
            tx.execute_batch("ROLLBACK TO game_reward_validation; RELEASE game_reward_validation")?;
            if let Err(code)=valid {if code=="game_storage_error"{return Err(code.into())}retain_blocker(tx,a,&key,id,&code)?;return Ok((vec![],("waiting".into(),None)))}
        }
        if e["action"]["kind"]=="compensation" {queue_compensation(tx,a,&e)?;}
        let next=next_tips(tx,a,&e)?;
        let (raw,current)=local_source(tx)?;
        let own=h["device_id"]==scope.device_id&&prior.as_ref().is_some_and(|(_,n,_,_,_)|n.is_some());
        let current_head:Option<String>=tx.query_row("SELECT head_event_id FROM cloud_game_projection WHERE account_id=?1 AND owner_key=?2",params![a,key],|r|r.get(0)).optional()?;
        let descended=match &current_head {Some(head)=>covers(tx,a,&key,head,id)?,None=>false};
        // A verified recovery may already contain the complete project/stage
        // genesis, including a claimed bonus. Record its proof without writing
        // the shared game payload or running any reward action.
        let recovering = project && h["scope"]=="project" && e["action"]["kind"]=="genesis"
            && !own && current_head.is_none() && next.len()==1 && next[0]==id
            && metadata::is_recovered_import(tx,a,text(h,"project_id")?,sequence)?;
        let matching = if recovering {
            let competing: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM cloud_game_events
                   WHERE account_id=?1 AND owner_key=?2 AND (state IN ('unsealed','sealed')
                     OR (event_id!=?3 AND (revision=1 OR state!='waiting')))
                 UNION ALL SELECT 1 FROM cloud_game_candidates WHERE account_id=?1 AND owner_key=?2
                 UNION ALL SELECT 1 FROM cloud_game_migrations WHERE account_id=?1 AND owner_key=?2
                 UNION ALL SELECT 1 FROM cloud_game_blockers WHERE account_id=?1 AND
                   ((owner_key=?2 AND event_id!=?3) OR code='game_unsupported_local_mutation')
                 UNION ALL SELECT 1 FROM cloud_game_local_restrictions)",
                params![a,key,id], |r| r.get(0),
            )?;
            !competing && local_snapshot(tx,&key,&e,&current)?.as_ref()==Some(&snapshot)
        } else {
            local_matches(tx,a,&e,&current)?
        };
        let decision:Option<(String,String,String)>=tx.query_row(
            "SELECT expected_payload_json,expected_tips_json,expected_local_json
             FROM cloud_game_decisions WHERE account_id=?1 AND event_id=?2",
            params![a,id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))
        ).optional()?;
        // queue_resolution froze the canonical payload. Compare in that same
        // representation so an unchanged 0.0 does not conflict with its encoded 0.
        let explicit=if let Some((payload,tips_json,local))=&decision {
            *payload==canonical(&current)
                && *tips_json==canonical(&json!(tips(tx,a,&key)?))
                && *local==canonical(&crate::game_control::current_local(tx,a,&key)?)
        } else {false};
        // A new local edit, including a return to the old projection, invalidates
        // the frozen decision. Recheck a local adoption before materializing it.
        let recheck_local_reward = !project && own && explicit && !descended
            && next.len()==1 && next[0]==id
            && local_reward_decision(tx,a,&e,&current)?;
        // A recovered save has no previous projection. Require the exact frozen
        // local save, unchanged parents and the same dated decision on echo.
        let recovered_decision = own && explicit && current_head.is_none()
            && matches!(e["action"]["kind"].as_str(),Some("adopt_local"|"merge"|"global_streak"))
            && next.len()==1 && next[0]==id
            && recovery::confirms(tx,a,&key,&e,&current,&snapshot)?;
        let stale_decision = decision.is_some()
            && (!explicit || (matches!(e["action"]["kind"].as_str(),Some("adopt_local"|"global_streak"))
                || e["action"]["kind"]=="merge" && !matching) && !recheck_local_reward && !recovered_decision);
        let conflict=next.len()>1||!matching&&!explicit||stale_decision;
        let reuse_local = (recovering && matching || recovered_decision && project) && !conflict;
        if !matching&&!explicit {
            tx.execute("INSERT OR IGNORE INTO cloud_game_candidates VALUES(?1,?2,?3,?4,NULL,?5)",params![id,a,key,canonical(&current),text(h,"updated_at")?])?;
        }
        let payload=if !conflict&&!descended&&!reuse_local {
            let mut value=if project {crate::game_projection::materialize_project(&current,text(h,"project_id")?,h["stage_id"].as_str(),&snapshot)?} else {crate::game_projection::materialize_account(&current,&snapshot)?};
            if e["version"]==2 && e["action"]["kind"]=="global_streak" && !recovered_decision {
                value["gamer"]["last_health_recovery_at"]=json!({"__type__":"datetime","value":h["updated_at"]});
                crate::game::append_loss_notifications(&current,&mut value,id,text(h,"updated_at")?,text(&e["action"],"writing_day")?)?;
            } else if e["action"]["kind"] == "merge" {
                merge::notify_loss(tx, scope, &current, &snapshot, &mut value)?;
            }
            Some(canonical(&value))
        } else {None};
        if own&&!matching&&!explicit{retain_blocker(tx,a,&key,id,"game_legacy_local_conflict")?;}
        let auth=payload.as_ref().map(|payload|crate::sqlite::OwnedRemoteApplyAuthorization{event_id:id.into(),account_id:a.clone(),project_id:h["project_id"].as_str().unwrap_or("account").into(),entity_id:"game_state".into(),operation:"upsert".into(),payload_json:Some(payload.clone()),prior_payload_json:raw}).into_iter().collect();
        let outcome=if conflict{"conflict_preserved"}else{"applied"}.to_string();
        Ok((auth,(outcome.clone(),Some(ApplyPlan{sequence,outcome,snapshot,tips:next,payload,reuse_local,recovered_decision,recheck_local_reward}))))
    },|tx,(result,plan)|->std::result::Result<String,ApplyError>{
        let Some(plan)=plan else{return Ok(result)};
        if e["action"]["kind"]=="reward"{reward_identity(tx,a,&e)?;}
        if plan.payload.is_some() || plan.reuse_local {
            tx.execute("INSERT INTO cloud_game_projection VALUES(?1,?2,?3,?4,?5) ON CONFLICT(account_id,owner_key) DO UPDATE SET head_event_id=excluded.head_event_id,snapshot_json=excluded.snapshot_json,generation=excluded.generation",params![a,key,id,canonical(&plan.snapshot),h["revision"].as_i64()])?;
        }
        if let Some(payload)=plan.payload {
            tx.execute("INSERT INTO game_state(id,schema_version,payload_json,updated_at) VALUES(1,2,?1,?2) ON CONFLICT(id) DO UPDATE SET payload_json=excluded.payload_json,updated_at=excluded.updated_at",params![payload,text(h,"updated_at")?])?;
            tx.execute("DELETE FROM cloud_sync_remote_apply_authorizations WHERE event_id=?1",[id])?;
        }
        tx.execute("DELETE FROM cloud_game_tips WHERE account_id=?1 AND owner_key=?2",params![a,key])?;
        for tip in plan.tips {tx.execute("INSERT INTO cloud_game_tips VALUES(?1,?2,?3)",params![a,key,tip])?;}
        tx.execute("INSERT INTO cloud_game_snapshots VALUES(?1,?2,?3)",params![a,id,canonical(&plan.snapshot)])?;
        tx.execute("UPDATE cloud_game_events SET state=?1 WHERE account_id=?2 AND event_id=?3",params![plan.outcome,a,id])?;
        tx.execute("INSERT INTO cloud_game_apply_ledger VALUES(?1,?2,?3,?4,?5,?6,?7)",params![a,id,plan.sequence,plan.outcome,nonce,ciphertext,frame])?;
        if project {
            tx.execute("UPDATE cloud_sync_inbox SET state=?1,applied_at=?2,error_code=NULL WHERE account_id=?3 AND event_id=?4",params![if plan.outcome=="applied"{"applied"}else{"conflict"},text(h,"updated_at")?,a,id])?;
        } else {
            tx.execute("UPDATE cloud_sync_account_inbox SET state='received',error_code=NULL WHERE account_id=?1 AND event_id=?2",params![a,id])?;
        }
        // A pre-decryption failure has no authenticated owner yet. Exact inbox
        // authentication above now proves the event, including that earlier row.
        tx.execute("DELETE FROM cloud_game_blockers WHERE account_id=?1 AND event_id=?2",params![a,id])?;
        if plan.outcome=="applied" && (plan.recovered_decision
            || matches!(e["action"]["kind"].as_str(),Some("resolution"|"merge"|"adopt_local"))) {
            // The authenticated resolution now proves the migration. Keep the
            // original candidate, conflict and receipt as immutable evidence.
            tx.execute("UPDATE cloud_game_migrations SET candidate_id=?1 WHERE account_id=?2 AND owner_key=?3
                        AND (lifecycle='conflict' OR (owner_key!='account' AND lifecycle='blocked'
                          AND blocker='game_unsupported_local_mutation'))",params![id,a,key])?;
            // The immutable branch/conflict receipts remain. Only the visible
            // blocker closed by this authenticated full-tip decision is cleared.
            tx.execute("DELETE FROM cloud_game_blockers WHERE account_id=?1 AND owner_key=?2 AND code='game_noncommutative_conflict'",params![a,key])?;
        }
        if plan.outcome=="conflict_preserved"{retain_blocker(tx,a,&key,id,"game_noncommutative_conflict")?;}
        tx.execute("INSERT OR IGNORE INTO cloud_game_migrations VALUES(?1,?2,?3,'self_echo_pending',NULL)",params![a,key,id])?;
        tx.execute("UPDATE cloud_game_migrations SET lifecycle=?1,blocker=?2 WHERE account_id=?3 AND owner_key=?4",params![if plan.outcome=="applied"{"self_echo_pending"}else{"conflict"},if plan.outcome=="applied"{None}else{Some("game_noncommutative_conflict")},a,key])?;
        if plan.recheck_local_reward {
            tx.execute("UPDATE cloud_game_migrations SET candidate_id=?1,blocker='game_unsupported_local_mutation'
                        WHERE account_id=?2 AND owner_key='account'",params![id,a])?;
            recheck_reward_owners(tx,scope)?;
        }
        activate_completed(tx,a)?;
        Ok(plan.outcome)
    }).map_err(|error:ApplyError|error.0)
}

/// Refresh a derived compatibility view from complete authenticated history.
/// Local recovery evidence and unsupported extensions are never overwritten.
pub fn rebuild(
    db: &mut crate::sqlite::PrivilegedRemoteApplyConnection,
    scope: &metadata::MetadataScope,
    key: &str,
) -> Result<()> {
    db.execute_planned_many_once(|tx|->std::result::Result<(_, (Value,Value,String)),ApplyError>{
        metadata::assert_runtime_scope(tx,&scope.account_id,&scope.canonical_user_id,&scope.device_id).map_err(|_|"game_scope_mismatch")?;
        let heads=tips(tx,&scope.account_id,key)?;
        if heads.len()!=1{return Err("game_noncommutative_conflict".into())}
        let e=event(tx,&scope.account_id,&heads[0])?;let h=&e["header"];
        if owner(&e)!=key||h["account_id"]!=scope.canonical_user_id{return Err("game_scope_mismatch".into())}
        let seq:Option<i64>=tx.query_row("SELECT server_sequence FROM cloud_game_apply_ledger WHERE account_id=?1 AND event_id=?2 AND outcome='applied'",params![scope.account_id,heads[0]],|r|r.get(0)).optional()?;
        let seq=seq.ok_or("game_parent_unknown")?;
        if !ack_proven(tx,&scope.account_id,seq)?{return Err("game_parent_unknown".into())}
        let snapshot=rebuild_chain(tx,&scope.account_id,key,&heads[0])?;
        let (raw,current)=local_source(tx)?;
        let refreshed=if h["scope"]=="account"{crate::game_projection::materialize_account(&current,&snapshot)?}else{crate::game_projection::materialize_project(&current,text(h,"project_id")?,h["stage_id"].as_str(),&snapshot)?};
        let payload=canonical(&refreshed);
        let auth=crate::sqlite::OwnedRemoteApplyAuthorization{event_id:heads[0].clone(),account_id:scope.account_id.clone(),project_id:h["project_id"].as_str().unwrap_or("account").into(),entity_id:"game_state".into(),operation:"upsert".into(),payload_json:Some(payload.clone()),prior_payload_json:raw};
        Ok((vec![auth],(e,snapshot,payload)))
    },|tx,(e,snapshot,payload)|->std::result::Result<(),ApplyError>{
        let h=&e["header"];let id=text(h,"event_id")?;
        tx.execute("INSERT INTO cloud_game_projection VALUES(?1,?2,?3,?4,?5) ON CONFLICT(account_id,owner_key) DO UPDATE SET head_event_id=excluded.head_event_id,snapshot_json=excluded.snapshot_json,generation=excluded.generation",params![scope.account_id,key,id,canonical(&snapshot),h["revision"].as_i64()])?;
        tx.execute("UPDATE game_state SET payload_json=?1 WHERE id=1",[payload])?;
        tx.execute("DELETE FROM cloud_sync_remote_apply_authorizations WHERE event_id=?1",[id])?;
        Ok(())
    }).map_err(|e:ApplyError|e.0)
}

/// A single account-wide cursor consumes this exact retained proof for either
/// Game domain. Waiting/mismatched envelopes never become prefix receipts.
pub fn ack_proven(db: &Connection, a: &str, sequence: i64) -> rusqlite::Result<bool> {
    let row: Option<(String, Vec<u8>, Vec<u8>, Vec<u8>, String, String, Option<Vec<u8>>)> = db.query_row(
        "SELECT e.event_id,l.canonical_frame,l.nonce,l.ciphertext,e.scope,l.outcome,
            CASE WHEN l.canonical_frame=e.canonical_frame AND l.nonce=e.nonce AND l.ciphertext=e.ciphertext
                 THEN NULL ELSE e.canonical_frame END
         FROM cloud_game_events e
         JOIN cloud_game_apply_ledger l USING(account_id,event_id)
         JOIN cloud_game_snapshots s USING(account_id,event_id)
         WHERE e.account_id=?1 AND e.server_sequence=?2 AND l.server_sequence=e.server_sequence
           AND e.state=l.outcome AND (e.receipt_sequence IS NULL OR
             (e.receipt_sequence=l.server_sequence AND e.canonical_frame=l.canonical_frame
              AND e.nonce=l.nonce AND e.ciphertext=l.ciphertext))
           AND NOT EXISTS(SELECT 1 FROM cloud_game_blockers b WHERE b.account_id=e.account_id
                AND b.event_id=e.event_id AND b.code<>'game_noncommutative_conflict')",
        params![a,sequence], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?))
    ).optional()?;
    let Some((id, frame, n, c, scope, outcome, local)) = row else {
        return Ok(false);
    };
    let Ok(e) = codec::unframe(&frame, scope == "project") else {
        return Ok(false);
    };
    if local.is_some_and(|bytes| !same_calendar_action(&bytes, &e, None)) {
        return Ok(false);
    }
    if e["header"]["event_id"] != id || inbox_sequence(db, a, &e, &n, &c).ok() != Some(sequence) {
        return Ok(false);
    }
    let user: Option<String> = db
        .query_row(
            "SELECT canonical_user_id FROM cloud_account_bindings WHERE local_account_id=?1",
            [a],
            |r| r.get(0),
        )
        .optional()?;
    if user.as_deref() != e["header"]["account_id"].as_str() {
        return Ok(false);
    }
    if scope == "account" {
        db.query_row("SELECT EXISTS(SELECT 1 FROM cloud_sync_account_inbox WHERE account_id=?1 AND event_id=?2 AND server_sequence=?3 AND state='received' AND error_code IS NULL)",params![a,id,sequence],|r|r.get(0))
    } else {
        db.query_row("SELECT EXISTS(SELECT 1 FROM cloud_sync_inbox WHERE account_id=?1 AND event_id=?2 AND server_sequence=?3 AND state=?4 AND error_code IS NULL)",params![a,id,sequence,if outcome=="applied"{"applied"}else{"conflict"}],|r|r.get(0))
    }
}

/// Exact full-tip CAS. Queueing never marks the decision authoritative before echo.
/// An outer immediate transaction serializes this check with incoming branches.
pub fn queue_resolution(
    db: &Connection,
    account: &str,
    e: &Value,
    expected_tips: &[String],
    expected_local: &Value,
) -> Result<usize> {
    codec::validate(e)?;
    let key = owner(e);
    let h = &e["header"];
    let a = &e["action"];
    if !matches!(a["kind"].as_str(), Some("resolution" | "merge"))
        || ids(e)? != expected_tips
        || tips(db, account, &key)? != expected_tips
    {
        return Err("game_noncommutative_conflict".into());
    }
    let prior: Option<String> = db
        .query_row(
            "SELECT snapshot_json FROM cloud_game_projection WHERE account_id=?1 AND owner_key=?2",
            params![account, key],
            |r| r.get(0),
        )
        .optional()
        .map_err(sql)?;
    let local = prior
        .map(|v| serde_json::from_str::<Value>(&v).map_err(|_| "invalid_game_payload"))
        .transpose()?
        .unwrap_or(Value::Null);
    if local != *expected_local {
        return Err("game_legacy_local_conflict".into());
    }
    let pending:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM cloud_game_events WHERE account_id=?1 AND owner_key=?2 AND state IN ('unsealed','sealed') AND json_extract(CAST(substr(canonical_frame,21) AS TEXT),'$.action.kind') IN ('resolution','merge'))",params![account,key],|r|r.get(0)).map_err(sql)?;
    if pending {
        return Err("game_noncommutative_conflict".into());
    }
    let mut revision = 0u64;
    for parent in expected_tips {
        let p = event(db, account, parent)?;
        if owner(&p) != key || p["header"]["account_id"] != h["account_id"] {
            return Err("game_scope_mismatch".into());
        }
        revision = revision.max(
            p["header"]["revision"]
                .as_u64()
                .ok_or("invalid_game_payload")?,
        );
    }
    if h["revision"].as_u64() != Some(revision + 1) {
        return Err("game_parent_unknown".into());
    }
    // Validate the selected branch before retaining an irreversible decision.
    if a["kind"] == "resolution" {
        rebuild_chain(db, account, &key, text(a, "selected_event_id")?)?;
    }
    retain_decision(db, account, e, expected_tips, expected_local)
}

fn retain_decision(
    db: &Connection,
    account: &str,
    e: &Value,
    expected_tips: &[String],
    expected_local: &Value,
) -> Result<usize> {
    let h = &e["header"];
    db.execute_batch("SAVEPOINT game_resolution").map_err(sql)?;
    let result = (|| {
        let archived = if e["action"]["kind"] == "merge" {
            // Validate the combined result before anything can leave the outbox.
            let mut proposal = e.clone();
            let (_, count) = rebuild_verified(
                db,
                account,
                "account",
                text(h, "event_id")?,
                Some(&mut proposal),
                None,
            )?;
            preserve(db, account, &proposal, "unsealed")?;
            count
        } else {
            preserve(db, account, e, "unsealed")?;
            0
        };
        db.execute(
            "INSERT INTO cloud_game_decisions VALUES(?1,?2,?3,?4,?5)",
            params![
                account,
                text(h, "event_id")?,
                canonical(&json!(expected_tips)),
                canonical(expected_local),
                canonical(&local_source(db)?.1)
            ],
        )
        .map_err(sql)?;
        Ok(archived)
    })();
    if result.is_err() {
        db.execute_batch("ROLLBACK TO game_resolution")
            .map_err(sql)?;
    }
    db.execute_batch("RELEASE game_resolution").map_err(sql)?;
    result
}
/// Stable compensation identity and database uniqueness make a repeated explicit
/// reversal a retry of the same fact. Original reward bytes are never modified.
pub fn queue_compensation(db: &Connection, account: &str, e: &Value) -> Result<bool> {
    codec::validate(e)?;
    let h = &e["header"];
    let a = &e["action"];
    let key = owner(e);
    if h["scope"] != "account" || a["kind"] != "compensation" {
        return Err("game_scope_mismatch".into());
    }
    let target = text(a, "target_action_id")?;
    let id = text(h, "event_id")?;
    if stable_action_id(text(h, "account_id")?, "compensation", &json!(target)) != id {
        return Err("game_scope_mismatch".into());
    }
    let parents = ids(e)?;
    if !covers(db, account, &key, &parents[0], target)? {
        return Err("game_parent_unknown".into());
    }
    let source = event(db, account, target)?;
    let base = rebuild_chain(db, account, &key, &parents[0])?;
    transition_with_source(
        e,
        &BTreeMap::from([(parents[0].clone(), base)]),
        Some(&source),
    )?;
    db.execute_batch("SAVEPOINT game_compensation")
        .map_err(sql)?;
    let result = (|| {
        let fresh = preserve(db, account, e, "unsealed")?;
        let prior:Option<String>=db.query_row("SELECT event_id FROM cloud_game_compensations WHERE account_id=?1 AND target_action_id=?2",params![account,target],|r|r.get(0)).optional().map_err(sql)?;
        if prior.as_deref().is_some_and(|v| v != id) {
            return Err("game_reward_duplicate_mismatch".into());
        }
        if prior.is_none() {
            db.execute(
                "INSERT INTO cloud_game_compensations VALUES(?1,?2,?3)",
                params![account, target, id],
            )
            .map_err(sql)?;
        }
        Ok(fresh)
    })();
    if result.is_err() {
        db.execute_batch("ROLLBACK TO game_compensation")
            .map_err(sql)?;
    }
    db.execute_batch("RELEASE game_compensation").map_err(sql)?;
    result
}

pub fn record_developer_override(db: &Connection, source: &Value, now: &str) -> Result<()> {
    db.execute("INSERT OR IGNORE INTO cloud_game_local_restrictions VALUES('game_developer_state_restricted',?1,?2)",params![canonical(source),now]).map_err(sql)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    mod recovery_tests;

    #[test]
    fn unlimited_parent_with_old_goal_keeps_stage_streaks_separate() {
        let mut project = json!({"stages_enabled":true,"streak_enabled":true,"personal_goal":30});
        assert!(aggregate_owner(&project));
        project["infinite"] = json!(true);
        assert!(!aggregate_owner(&project));
    }

    const ACCOUNT: &str = "local-game-account";
    fn vectors() -> Vec<Value> {
        serde_json::from_str::<Value>(include_str!(
            "../../src/cloud/__fixtures__/gameCodecV1.json"
        ))
        .unwrap()["examples"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["event"].clone())
            .collect()
    }
    fn loss_fixture() -> (Value, Value, String) {
        let mut genesis = vectors()
            .into_iter()
            .find(|v| v["header"]["scope"] == "account" && v["action"]["kind"] == "genesis")
            .unwrap();
        genesis["action"]["base"]["global_streak"]["history"] = json!([
            {"day":"2026-10-01","frozen":false},{"day":"2026-10-02","frozen":false},{"day":"2026-10-03","frozen":false}]);
        genesis["action"]["base"]["global_streak"]["maximum"] = json!(3);
        let base = genesis["action"]["base"].clone();
        let parent = genesis["header"]["event_id"].as_str().unwrap().to_string();
        let mut e = genesis.clone();
        let id = loss_id(
            e["header"]["account_id"].as_str().unwrap(),
            &base["global_streak"],
        );
        e["version"] = json!(2);
        e["header"]["rule"] = json!("native-game-v1");
        e["header"]["event_id"] = json!(id);
        e["header"]["entity_id"] = json!(format!("game:{id}"));
        e["header"]["parents"] = json!([parent]);
        e["header"]["revision"] = json!(2);
        e["action"] = json!({"kind":"global_streak","writing_day":"2026-10-05","project_action_ids":[],"before":base["global_streak"],"after":codec::loss_after(&base["global_streak"],"2026-10-05").unwrap(),"reward":{"coins":"0.000000","experience":"0.000000"}});
        (genesis, e, parent)
    }
    #[test]
    fn global_loss_replay_health_and_inventory_follow_the_same_rule() {
        let (g, e, parent) = loss_fixture();
        for (health, potions, expected, left) in [
            ("100.000000", 0, "85.000000", 0),
            ("10.000000", 2, "100.000000", 1),
            ("10.000000", 0, "0.000000", 0),
        ] {
            let mut base = g["action"]["base"].clone();
            base["health"] = json!(health);
            base["inventory"] = if potions > 0 {
                json!([{"category":"Зелья","item_id":"Зелье воскрешения","count":potions}])
            } else {
                json!([])
            };
            let next = transition(&e, &BTreeMap::from([(parent.clone(), base)])).unwrap();
            assert_eq!(next["health"], expected);
            let actual = next["inventory"]
                .as_array()
                .unwrap()
                .iter()
                .find(|v| v["item_id"] == "Зелье воскрешения")
                .map(|v| v["count"].as_u64().unwrap())
                .unwrap_or(0);
            assert_eq!(actual, left);
        }
    }
    #[test]
    fn game_quest_changes_only_a_catalog_status_and_requires_eligibility() {
        let (g, mut event, parent) = loss_fixture();
        let mut base = g["action"]["base"].clone();
        base["level"] = json!(1);
        let states = BTreeMap::from([(parent.clone(), base.clone())]);
        event["version"] = json!(8);
        event["action"] = json!({"kind":"quest","id":"keep_health_potion","start":true,"started_at":event["header"]["updated_at"]});
        assert!(transition(&event, &states).is_err());
        event["action"]["id"] = json!("reach_level_2");
        let active = transition(&event, &states).unwrap();
        let snapshot = crate::game_projection::materialize_account(&json!({}), &active).unwrap();
        assert_eq!(snapshot["gamer"]["quests"][0]["fields"]["status"], "Active");
        let active_states = BTreeMap::from([(parent, active)]);
        assert!(transition(&event, &active_states).is_err());
        event["action"] =
            json!({"kind":"quest","id":"reach_level_2","start":false,"started_at":null});
        assert_eq!(transition(&event, &active_states).unwrap(), base);
        event["version"] = json!(1);
        assert!(codec::validate(&event).is_err());
    }
    #[test]
    fn game_awards_require_authority_and_stock() {
        let (g, mut event, parent) = loss_fixture();
        let mut base = g["action"]["base"].clone();
        base["coins"] = json!("50.000000");
        let states = BTreeMap::from([(parent.clone(), base)]);
        event["version"] = json!(7);
        event["action"] = json!({"kind":"award","operation":"create","item":{"id":"custom-1","name":"Книга","tenths":250,"inflation":false}});
        let next = transition(&event, &states).unwrap();
        let stock = BTreeMap::from([(parent.clone(), next)]);
        assert!(transition(&event, &stock).is_err());
        event["action"] = json!({"kind":"award","operation":"sell","id":"custom-1","count":1});
        assert!(transition(&event, &stock).is_err());
        event["action"]["operation"] = json!("buy");
        event["action"]["count"] = json!(3);
        assert!(transition(&event, &stock).is_err());
        event["action"]["count"] = json!(2);
        let bought = transition(&event, &stock).unwrap();
        assert_eq!(bought["coins"], "0.000000");
        assert_eq!(bought["awards"]["inventory"][0]["count"], 2);
        event["version"] = json!(1);
        assert!(codec::validate(&event).is_err());
    }
    #[test]
    fn game_surge_requires_a_funded_parent_and_cannot_stack() {
        let (g, mut event, parent) = loss_fixture();
        let mut base = g["action"]["base"].clone();
        base["inspiration"] = json!("75.000000");
        base["writing_bonus"] = json!("0.000000");
        let states = BTreeMap::from([(parent.clone(), base)]);
        event["version"] = json!(6);
        event["action"] = json!({"kind":"creative_surge","before_inspiration":"75.000000"});
        assert_eq!(
            codec::unframe(&codec::frame(&event).unwrap(), false).unwrap(),
            event
        );
        let next = transition(&event, &states).unwrap();
        assert_eq!(next["inspiration"], "45.000000");
        assert_eq!(next["writing_bonus"], "0.250000");
        event["action"]["before_inspiration"] = json!("45.000000");
        assert!(transition(&event, &states).is_err());
        assert!(transition(&event, &BTreeMap::from([(parent, next)])).is_err());
        event["version"] = json!(1);
        assert!(codec::validate(&event).is_err());
    }
    #[test]
    fn skill_spend_is_versioned_and_bound_to_parent_balance() {
        let (g, mut event, parent) = loss_fixture();
        let mut base = g["action"]["base"].clone();
        base["available_skill_points"] = json!(3);
        base["skills"]["productivity"] = json!(4);
        let states = BTreeMap::from([(parent.clone(), base)]);
        event["version"] = json!(3);
        event["action"] =
            json!({"kind":"skill","skill_id":"productivity","points":2,"before_available":3});
        assert_eq!(
            codec::unframe(&codec::frame(&event).unwrap(), false).unwrap(),
            event
        );
        let next = transition(&event, &states).unwrap();
        assert_eq!(next["available_skill_points"], 1);
        assert_eq!(next["skills"]["productivity"], 6);
        assert!(transition(&event, &BTreeMap::from([(parent, next)])).is_err());
        for points in [0, 4, 10001] {
            let mut bad = event.clone();
            bad["action"]["points"] = json!(points);
            assert!(transition(&bad, &states).is_err());
        }
        event["version"] = json!(1);
        assert!(codec::validate(&event).is_err());
    }
    #[test]
    fn standalone_loss_is_causal_versioned_and_replay_safe() {
        let (g, e, parent) = loss_fixture();
        let base = g["action"]["base"].clone();
        let states = BTreeMap::from([(parent.clone(), base.clone())]);
        let next = transition(&e, &states).unwrap();
        assert_eq!(next["global_streak"]["lost_length"], 3);
        assert_eq!(next["global_streak"]["history"], json!([]));
        assert_eq!(
            codec::unframe(&codec::frame(&e).unwrap(), false).unwrap(),
            e
        );
        assert!(transition(&e, &BTreeMap::new()).is_err());
        assert!(transition(&e, &BTreeMap::from([(parent, next)])).is_err());
        for field in ["before", "after", "reward"] {
            let mut bad = e.clone();
            bad["action"][field] = json!({});
            assert!(transition(&bad, &states).is_err());
        }
        let mut old = e.clone();
        old["version"] = json!(1);
        assert!(codec::validate(&old).is_err());
        let mut early = e.clone();
        early["action"]["writing_day"] = json!("2026-10-04");
        assert!(transition(&early, &states).is_err());
        let mut wrong = e.clone();
        wrong["header"]["event_id"] = g["header"]["device_id"].clone();
        wrong["header"]["entity_id"] = json!(format!(
            "game:{}",
            wrong["header"]["event_id"].as_str().unwrap()
        ));
        assert!(transition(&wrong, &states).is_err());
        let (db, path) = setup();
        preserve(&db, ACCOUNT, &g, "unsealed").unwrap();
        assert!(preserve(&db, ACCOUNT, &e, "unsealed").unwrap());
        assert!(!preserve(&db, ACCOUNT, &e, "unsealed").unwrap());
        assert_eq!(
            rebuild_chain(
                &db,
                ACCOUNT,
                "account",
                e["header"]["event_id"].as_str().unwrap()
            )
            .unwrap(),
            transition(&e, &states).unwrap()
        );
        assert!(
            dependencies(&db, ACCOUNT, g["header"]["device_id"].as_str().unwrap(), &e).is_err()
        );
        drop(db);
        let _ = std::fs::remove_file(path);
    }
    fn setup() -> (Connection, std::path::PathBuf) {
        let path =
            std::env::temp_dir().join(format!("c18506-{}.db", metadata::new_event_id().unwrap()));
        let db = crate::sqlite::open_database(&path).unwrap();
        db.execute("INSERT INTO cloud_sync_state(account_id,device_id,created_at,updated_at) VALUES(?1,?2,'now','now')",params![ACCOUNT,vectors()[0]["header"]["device_id"].as_str().unwrap()]).unwrap();
        (db, path)
    }
    fn pair() -> (Value, Value) {
        let v = vectors();
        let mut p = v
            .iter()
            .find(|v| v["action"]["kind"] == "writing")
            .unwrap()
            .clone();
        p["action"]["reward"] = writing_reward(&p["action"], "native-game-v1").unwrap();
        let h = &p["header"];
        let a = &p["action"];
        let id = stable_action_id(
            h["account_id"].as_str().unwrap(),
            "writing",
            &json!([
                h["project_id"],
                h["stage_id"],
                a["progress_event_id"],
                a["fact"]["entry_id"]
            ]),
        );
        p["header"]["event_id"] = json!(id);
        p["header"]["entity_id"] = json!(format!("game:project:{id}"));
        let mut r = v
            .iter()
            .find(|v| v["action"]["kind"] == "reward")
            .unwrap()
            .clone();
        let rid = stable_action_id(
            p["header"]["account_id"].as_str().unwrap(),
            "reward",
            &json!(id),
        );
        r["header"]["event_id"] = json!(rid);
        r["header"]["entity_id"] = json!(format!("game:{rid}"));
        r["header"]["rule"] = p["header"]["rule"].clone();
        r["action"]["project_action_id"] = json!(id);
        r["action"]["reward_id"] = json!(format!("reward:{id}"));
        r["action"]["project_id"] = p["header"]["project_id"].clone();
        r["action"]["reward"] = p["action"]["reward"].clone();
        (p, r)
    }
    #[test]
    fn game_pair_restart_retry_and_mismatch_are_durable() {
        let (mut db, path) = setup();
        let (p, r) = pair();
        let tx = db.transaction().unwrap();
        assert!(queue_reward_pair(&tx, ACCOUNT, "local-progress:E", &p, &r).unwrap());
        tx.commit().unwrap();
        let pf = codec::frame(&p).unwrap();
        let rf = codec::frame(&r).unwrap();
        for (e, f) in [(&p, &pf), (&r, &rf)] {
            let id = e["header"]["event_id"].as_str().unwrap();
            seal(&db, ACCOUNT, id, f, &[4; 24], &[8; 32]).unwrap();
            seal(&db, ACCOUNT, id, f, &[4; 24], &[8; 32]).unwrap();
            assert_eq!(
                seal(&db, ACCOUNT, id, f, &[5; 24], &[8; 32]).unwrap_err(),
                "game_exact_replay_mismatch"
            );
        }
        receipt(&db, ACCOUNT, r["header"]["event_id"].as_str().unwrap(), 42).unwrap();
        drop(db);
        let mut db = crate::sqlite::open_database(&path).unwrap();
        let tx = db.transaction().unwrap();
        assert!(!queue_reward_pair(&tx, ACCOUNT, "local-progress:E", &p, &r).unwrap());
        tx.commit().unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_sources", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_rewards", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM cloud_game_events WHERE state='sealed'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            2
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_apply_ledger", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        let mut bad = r.clone();
        bad["action"]["reward"]["coins"] = json!("999.000000");
        assert_eq!(
            queue_reward_pair(&db, ACCOUNT, "local-progress:E", &p, &bad).unwrap_err(),
            "game_exact_replay_mismatch"
        );
        assert_eq!(
            db.query_row(
                "SELECT canonical_frame FROM cloud_game_events WHERE event_id=?1",
                [r["header"]["event_id"].as_str().unwrap()],
                |r| r.get::<_, Vec<u8>>(0)
            )
            .unwrap(),
            rf
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn game_pair_failure_rolls_back_both_intents_even_when_caller_continues() {
        let (db, path) = setup();
        let (p, mut r) = pair();
        r["action"]["reward"]["coins"] = json!("1.000000");
        assert_eq!(
            queue_reward_pair(&db, ACCOUNT, "local-progress:E", &p, &r).unwrap_err(),
            "game_reward_duplicate_mismatch"
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_events", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_sources", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn game_source_ids_are_scope_separated_and_rename_independent() {
        let a = "123e4567-e89b-42d3-a456-426614174000";
        let p = json!(["P", null, "E", "entry"]);
        let s = json!(["P", "S", "E", "entry"]);
        let x = stable_action_id(a, "writing", &p);
        assert!(metadata::uuid(&x));
        assert_eq!(x, stable_action_id(a, "writing", &p));
        assert_ne!(x, stable_action_id(a, "writing", &s));
        assert_ne!(x, stable_action_id("other-account", "writing", &p));
        assert_ne!(x, stable_action_id(a, "reward", &p));
        assert_ne!(
            stable_action_id(a, "writing", &json!(["ab", "c"])),
            stable_action_id(a, "writing", &json!(["a", "bc"]))
        );
    }
    #[test]
    fn game_creative_event_consumes_only_pending_idea() {
        let (_, mut action) = pair();
        action["version"] = json!(14);
        action["action"] = json!({"kind":"creative","choice":"safe","success":true,"resolved_at":"2026-12-13T10:00:00Z"});
        let mut base = vectors()
            .into_iter()
            .find(|e| e["action"]["kind"] == "genesis" && e["header"]["scope"] == "account")
            .unwrap()["action"]["base"]
            .clone();
        base["creative_event_pending"] = json!("unexpected_idea");
        let parent = action["header"]["parents"][0].as_str().unwrap().to_string();
        let apply = |state: Value| {
            transition_with_source(&action, &BTreeMap::from([(parent.clone(), state)]), None)
        };
        let after = apply(base).unwrap();
        assert_eq!(after["inspiration"], "10.000000");
        assert_eq!(after["ideas"][0]["choice"], "safe");
        assert!(apply(after).is_err());
    }

    #[test]
    fn game_daily_symbols_reward_once() {
        let (writing, reward) = pair();
        let mut base = vectors()
            .into_iter()
            .find(|e| e["action"]["kind"] == "genesis" && e["header"]["scope"] == "account")
            .unwrap()["action"]["base"]
            .clone();
        base["daily"] = json!({"focus":false,"current":{"type":"symbols","difficulty":"normal","target":10000,
            "date":"2026-09-28","option_id":"symbols:normal","progress":"9900.000000","completed":false,
            "reward_coins":"500.000000","reward_exp":"5000.000000"},"options":[],"history":[]});
        let parent = reward["header"]["parents"][0].as_str().unwrap().to_string();
        let apply = |state: Value| {
            transition_with_source(
                &reward,
                &BTreeMap::from([(parent.clone(), state)]),
                Some(&writing),
            )
            .unwrap()
        };
        let after = apply(base.clone());
        assert_eq!(after["daily"]["current"]["progress"], "10000.000000");
        assert_eq!(after["daily"]["current"]["completed"], true);
        assert_eq!(after["inspiration"], "10.000000");
        base["daily"]["current"] = after["daily"]["current"].clone();
        let done = apply(base);
        assert_eq!(
            amount(&after["coins"]).unwrap() - amount(&done["coins"]).unwrap(),
            100_000_000
        );
        assert_eq!(
            amount(&after["experience"]).unwrap() - amount(&done["experience"]).unwrap(),
            300_000_000
        );
    }

    #[test]
    fn game_weekly_marathon_matches_desktop_once() {
        let (writing, reward) = pair();
        let mut base = vectors()
            .into_iter()
            .find(|e| e["action"]["kind"] == "genesis" && e["header"]["scope"] == "account")
            .unwrap()["action"]["base"]
            .clone();
        base["weekly"] = json!({"key":"symbols","week_start":"2026-09-28","progress":"9900.000000","writing_days":[],"completed":false});
        let parent = reward["header"]["parents"][0].as_str().unwrap().to_string();
        let apply = |state: Value| {
            transition_with_source(
                &reward,
                &BTreeMap::from([(parent.clone(), state)]),
                Some(&writing),
            )
            .unwrap()
        };
        let after = apply(base.clone());
        assert_eq!(after["weekly"]["progress"], "10000.000000");
        assert_eq!(after["weekly"]["completed"], true);
        assert_eq!(after["inspiration"], "20.000000");
        base["weekly"] = after["weekly"].clone();
        let done = apply(base);
        assert_eq!(
            amount(&after["coins"]).unwrap() - amount(&done["coins"]).unwrap(),
            500_000_000
        );
        assert_eq!(
            amount(&after["experience"]).unwrap() - amount(&done["experience"]).unwrap(),
            1_500_000_000
        );
    }

    #[test]
    fn game_perfume_replay_checks_level_price_and_single_copy() {
        let mut buy = vectors()
            .into_iter()
            .find(|e| e["action"]["kind"] == "inventory" && e["action"]["operation"] == "buy")
            .unwrap();
        let parent = buy["header"]["parents"][0].as_str().unwrap().to_string();
        let mut base = vectors()
            .into_iter()
            .find(|e| e["action"]["kind"] == "genesis" && e["header"]["scope"] == "account")
            .unwrap()["action"]["base"]
            .clone();
        base["coins"] = json!("10000.000000");
        buy["action"] = json!({"kind":"inventory","operation":"buy","category":"Парфюм",
            "item_id":"Bumblebee Post","count":1,"before_count":0,"after_count":1,
            "unit_price":"3200.000000","coins_delta":"-3200.000000"});
        let apply = |event: &Value, state: &Value| {
            transition(event, &BTreeMap::from([(parent.clone(), state.clone())]))
        };
        assert_eq!(apply(&buy, &base).unwrap_err(), "game_invalid_rule");
        base["level"] = json!(3);
        assert_eq!(apply(&buy, &base).unwrap_err(), "game_invalid_rule");
        buy["action"]["unit_price"] = json!("4160.000000");
        buy["action"]["coins_delta"] = json!("-4160.000000");
        let after = apply(&buy, &base).unwrap();
        assert_eq!(after["coins"], "5840.000000");
        buy["action"]["before_count"] = json!(1);
        buy["action"]["after_count"] = json!(2);
        assert_eq!(apply(&buy, &after).unwrap_err(), "game_invalid_rule");
    }

    #[test]
    fn game_perfume_replay_requires_the_owned_bonus_even_for_self_consistent_rewards() {
        let (mut writing, mut credit) = pair();
        let mut base = vectors()
            .into_iter()
            .find(|e| e["action"]["kind"] == "genesis" && e["header"]["scope"] == "account")
            .unwrap()["action"]["base"]
            .clone();
        base["level"] = json!(3);
        base["inventory"] = json!([
            {"category":"Парфюм","item_id":"Paper Dove","count":1},
            {"category":"Предметы","item_id":"Lavender Margins","count":1}
        ]);
        let parent = credit["header"]["parents"][0].as_str().unwrap().to_string();
        let parents = BTreeMap::from([(parent, base)]);
        for coefficient in ["1.000000", "1.200000", "1.100000"] {
            writing["action"]["coin_coefficient"] = json!(coefficient);
            let reward = writing_reward(&writing["action"], "native-game-v1").unwrap();
            writing["action"]["reward"] = reward.clone();
            credit["action"]["reward"] = reward;
            let result = transition_with_source(&credit, &parents, Some(&writing));
            if coefficient == "1.100000" {
                let state = result.unwrap();
                assert_eq!(state["coins"], "261.000000");
                assert_eq!(state["experience"], "1000.000000");
            } else {
                assert_eq!(result.unwrap_err(), "game_invalid_rule");
            }
        }
    }

    #[test]
    fn game_native_rule_projection_matches_existing_reward_and_level_effects() {
        let (mut p, mut r) = pair();
        let v = vectors();
        let mut base = v
            .iter()
            .find(|v| v["header"]["scope"] == "account" && v["action"]["kind"] == "genesis")
            .unwrap()["action"]["base"]
            .clone();
        base["completion_claims"] = json!([]);
        base["experience"] = json!("7900.000000");
        base["health"] = json!("25.000000");
        base["writing_bonus"] = json!("0.250000");
        base["inspiration"] = json!("50.000000");
        base["productive_actions"] = json!(2);
        base["creative_event_pending"] = json!("absent");
        p["action"]["inspiration"] = base["inspiration"].clone();
        p["action"]["writing_bonus"] = base["writing_bonus"].clone();
        p["action"]["reward"] = writing_reward(&p["action"], "native-game-v1").unwrap();
        r["action"]["reward"] = p["action"]["reward"].clone();
        let parents = BTreeMap::from([(
            r["header"]["parents"][0].as_str().unwrap().to_string(),
            base.clone(),
        )]);
        let projected = transition_with_source(&r, &parents, Some(&p)).unwrap();
        let mut old = json!({"gamer":{"coins":float(&base["coins"]).unwrap(),"exp":float(&base["experience"]).unwrap(),"level":1,"available_skill_points":0,"health":25,"max_health":100,"inspiration":50,"writing_reward_bonus":0.25,"productive_actions_since_event":2,"cf":{"coins":1,"exp":1}}});
        crate::game::apply_ledger_rule_fixture(
            &mut old,
            "ProgressAdded",
            100.0,
            &serde_json::Map::new(),
        )
        .unwrap();
        for (canonical, legacy) in [
            ("coins", "coins"),
            ("experience", "exp"),
            ("health", "health"),
            ("max_health", "max_health"),
            ("writing_bonus", "writing_reward_bonus"),
        ] {
            assert_eq!(
                projected[canonical],
                decimal(old["gamer"][legacy].as_f64().unwrap()).unwrap(),
                "{canonical}"
            );
        }
        for (canonical, legacy) in [
            ("level", "level"),
            ("available_skill_points", "available_skill_points"),
            ("productive_actions", "productive_actions_since_event"),
        ] {
            assert_eq!(projected[canonical], old["gamer"][legacy]);
        }
        assert_eq!(
            projected["creative_event_pending"],
            old["gamer"]["pending_creative_event"]
        );
        let mut forged = p.clone();
        forged["action"]["reward"]["coins"] = json!("999.000000");
        let mut forged_r = r.clone();
        forged_r["action"]["reward"] = forged["action"]["reward"].clone();
        assert_eq!(
            transition_with_source(&forged_r, &parents, Some(&forged)).unwrap_err(),
            "game_invalid_rule"
        );
    }
    #[test]
    fn game_causal_rebuild_ignores_corrupt_snapshot_and_requires_owner_revision() {
        let (db, path) = setup();
        let v = vectors();
        let genesis = v
            .iter()
            .find(|v| v["header"]["scope"] == "account" && v["action"]["kind"] == "genesis")
            .unwrap()
            .clone();
        preserve(&db, ACCOUNT, &genesis, "waiting").unwrap();
        let id = genesis["header"]["event_id"].as_str().unwrap();
        db.execute(
            "INSERT INTO cloud_game_snapshots VALUES(?1,?2,'{\"coins\":\"999.000000\"}')",
            params![ACCOUNT, id],
        )
        .unwrap();
        assert_eq!(
            rebuild_chain(&db, ACCOUNT, "account", id).unwrap(),
            genesis["action"]["base"]
        );
        assert_eq!(
            rebuild_chain(&db, ACCOUNT, "[\"foreign\",null]", id).unwrap_err(),
            "game_scope_mismatch"
        );
        let mut child = v
            .iter()
            .find(|v| v["action"]["kind"] == "inventory" && v["action"]["operation"] == "buy")
            .unwrap()
            .clone();
        child["header"]["parents"] = json!([id]);
        child["header"]["revision"] = json!(7);
        preserve(&db, ACCOUNT, &child, "waiting").unwrap();
        assert_eq!(
            rebuild_chain(
                &db,
                ACCOUNT,
                "account",
                child["header"]["event_id"].as_str().unwrap()
            )
            .unwrap_err(),
            "game_parent_unknown"
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn game_domain_processing_failure_rolls_back_reward_before_retry_and_restart() {
        let (mut db, path) = setup();
        db.execute("INSERT INTO game_state VALUES(1,2,'{\"gamer\":{\"coins\":0,\"exp\":0,\"level\":1}}','now')",[]).unwrap();
        db.execute("INSERT INTO domain_events(event_id,event_type,project_id,delta_symbols,context_json,created_at) VALUES('local-action','ProgressAdded','p',100,'{}','now')",[]).unwrap();
        db.execute_batch("CREATE TRIGGER fail_game_marker BEFORE UPDATE OF processed_at ON domain_events WHEN NEW.processed_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'injected marker failure'); END;").unwrap();
        let result = crate::game::process_pending_events(&mut db, 10).unwrap();
        assert_eq!(result.failed, 1);
        let payload: String = db
            .query_row("SELECT payload_json FROM game_state", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&payload).unwrap()["gamer"]["coins"],
            0
        );
        db.execute_batch("DROP TRIGGER fail_game_marker").unwrap();
        drop(db);
        let mut db = crate::sqlite::open_database(&path).unwrap();
        assert_eq!(
            crate::game::process_pending_events(&mut db, 10)
                .unwrap()
                .processed,
            1
        );
        assert_eq!(
            crate::game::process_pending_events(&mut db, 10)
                .unwrap()
                .processed,
            0
        );
        let payload: String = db
            .query_row("SELECT payload_json FROM game_state", [], |r| r.get(0))
            .unwrap();
        let gamer = &serde_json::from_str::<Value>(&payload).unwrap()["gamer"];
        assert_eq!(gamer["coins"], 10.0);
        assert_eq!(gamer["exp"], 500.0);
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
    fn set_tips(db: &Connection, key: &str, ids: &[String]) {
        db.execute(
            "DELETE FROM cloud_game_tips WHERE account_id=?1 AND owner_key=?2",
            params![ACCOUNT, key],
        )
        .unwrap();
        for id in ids {
            db.execute(
                "INSERT INTO cloud_game_tips VALUES(?1,?2,?3)",
                params![ACCOUNT, key, id],
            )
            .unwrap();
        }
    }
    fn branch(parent: &Value, parent_ids: &[String], revision: u64, action: Value) -> Value {
        let id = metadata::new_event_id().unwrap();
        let mut h = parent["header"].clone();
        h["parents"] = json!(parent_ids);
        h["revision"] = json!(revision);
        h["event_id"] = json!(id);
        h["entity_id"] = json!(format!("game:{id}"));
        let version = if action["kind"] == "merge" { 20 } else { 1 };
        h["rule"] = if action["kind"] == "adopt_local" {
            json!("legacy-game-v1")
        } else {
            json!("native-game-v1")
        };
        json!({"header":h,"version":version,"action":action})
    }

    #[test]
    fn game_merge_keeps_a_million_earned_before_a_newer_hundred_coin_snapshot() {
        let (db, path) = setup();
        let (mut g, _, gid) = loss_fixture();
        // Keep level bonuses out of the arithmetic.
        g["action"]["base"]["level"] = json!(99);
        g["action"]["base"]["coins"] = json!("100.000000");
        let (mut writing, mut credit) = pair();
        for field in ["delta", "new_total"] {
            writing["action"]["fact"][field] = json!("10000000.000000");
        }
        let reward = writing_reward(&writing["action"], "native-game-v1").unwrap();
        assert_eq!(reward["coins"], "1000000.000000");
        writing["action"]["reward"] = reward.clone();
        credit["action"]["reward"] = reward;
        credit["header"]["parents"] = json!([gid]);
        let mut newer = branch(
            &g,
            &[gid],
            2,
            json!({"kind":"adopt_local","base":g["action"]["base"]}),
        );
        newer["header"]["updated_at"] = json!("2099-01-01T00:00:00.000000Z");
        let mut parents = Vec::new();
        for e in [&g, &writing, &credit, &newer] {
            preserve(&db, ACCOUNT, e, "waiting").unwrap();
        }
        let selected = text(&newer["header"], "event_id").unwrap();
        let earned = text(&credit["header"], "event_id").unwrap();
        parents.extend([selected.to_owned(), earned.to_owned()]);
        parents.sort();
        let action = json!({"kind":"merge","selected_event_id":selected});
        let joined = branch(&g, &parents, 3, action.clone());
        let joined_id = text(&joined["header"], "event_id").unwrap();
        preserve(&db, ACCOUNT, &joined, "waiting").unwrap();
        let account = rebuild_chain(&db, ACCOUNT, "account", joined_id).unwrap();
        assert_eq!(account["coins"], "1000100.000000");
        // Even when two devices independently joined the same histories,
        // neither the writing reward nor its side effects can run twice.
        let other = branch(&g, &parents, 3, action);
        preserve(&db, ACCOUNT, &other, "waiting").unwrap();
        let mut tips = vec![
            joined_id.to_owned(),
            text(&other["header"], "event_id").unwrap().into(),
        ];
        tips.sort();
        let final_event = branch(
            &g,
            &tips,
            4,
            json!({"kind":"merge","selected_event_id":joined_id}),
        );
        preserve(&db, ACCOUNT, &final_event, "waiting").unwrap();
        assert_eq!(
            rebuild_chain(
                &db,
                ACCOUNT,
                "account",
                text(&final_event["header"], "event_id").unwrap()
            )
            .unwrap(),
            account
        );

        let mut bad = joined.clone();
        bad["version"] = json!(1);
        assert!(codec::validate(&bad).is_err());
        bad = joined.clone();
        bad["header"]["parents"] = json!([selected]);
        assert!(codec::validate(&bad).is_err());
        bad = joined;
        bad["action"]["kind"] = json!("resolution");
        assert!(codec::validate(&bad).is_err());
        g["action"]["base"]["coins"] = json!("-1.000000");
        assert!(codec::validate(&g).is_err());
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    fn freeze_fixture(grouped: bool) -> (Value, Value, String) {
        let (mut genesis, mut event, parent) = loss_fixture();
        genesis["action"]["base"]["inventory"] =
            json!([{"category":"Предметы","item_id":"Заморозка","count":2}]);
        let before = &genesis["action"]["base"]["global_streak"];
        let day = "2026-10-04";
        event["version"] = json!(if grouped { 22 } else { 1 });
        event["action"] = if grouped {
            json!({"kind":"auto_freeze","writing_day":day,"project_id":"p",
                "targets":[
                    {"stage_id":"😀","project_event_id":metadata::new_event_id().unwrap()},
                    {"stage_id":"\u{e000}","project_event_id":metadata::new_event_id().unwrap()}
                ],"before_count":2,"after_count":1})
        } else {
            json!({"kind":"freeze","writing_day":day,"project_id":null,"project_action_id":null,
                "before_count":2,"after_count":1,"before":before,
                "after":codec::global_freeze_after(before,day).unwrap()})
        };
        let id = calendar_action_id(&event).unwrap();
        event["header"]["event_id"] = json!(id);
        event["header"]["entity_id"] = json!(format!("game:{id}"));
        (genesis, event, parent)
    }

    #[test]
    fn auto_freeze_requires_sorted_distinct_targets_and_an_account_parent() {
        let (_, event, parent) = freeze_fixture(true);
        let frame = codec::frame(&event).unwrap();
        assert_eq!(codec::unframe(&frame, false).unwrap(), event);
        assert!(codec::unframe(&frame, true).is_err());
        let targets = &event["action"]["targets"];
        let mut single = event.clone();
        single["action"]["targets"] = json!([{"stage_id":null,
            "project_event_id":targets[0]["project_event_id"]}]);
        assert!(codec::validate(&single).is_ok());
        for (path, value) in [
            ("/version", json!(1)),
            ("/header/rule", json!("python-game-v1")),
            ("/header/parents", json!([])),
            ("/action/writing_day", json!("2026-02-31")),
            ("/action/project_id", json!("")),
            ("/action/after_count", json!(2)),
            ("/action/before_count", json!(0)),
            ("/action/targets", json!([])),
            ("/action/targets", json!([targets[1], targets[0]])),
            ("/action/targets/0/stage_id", Value::Null),
            ("/action/targets/1/stage_id", targets[0]["stage_id"].clone()),
            ("/action/targets/0/project_event_id", json!(parent)),
            (
                "/action/targets/0/project_event_id",
                targets[1]["project_event_id"].clone(),
            ),
        ] {
            let mut bad = event.clone();
            *bad.pointer_mut(path).unwrap() = value;
            assert!(codec::validate(&bad).is_err(), "{path}");
        }
    }

    #[test]
    fn auto_freeze_spends_once_and_only_extends_an_adjacent_global_history() {
        let (genesis, event, parent) = freeze_fixture(true);
        let base = &genesis["action"]["base"];
        let apply = |event: &Value, state: &Value| {
            transition(event, &BTreeMap::from([(parent.clone(), state.clone())]))
        };
        let mut expected = base.clone();
        expected["inventory"][0]["count"] = json!(1);
        expected["global_streak"] =
            codec::global_freeze_after(&base["global_streak"], "2026-10-04").unwrap();
        assert_eq!(apply(&event, base).unwrap(), expected);
        assert!(apply(&event, &expected).is_err());
        for history in [
            json!([]),
            json!([{"day":"2026-10-02","frozen":false}]),
            json!([{"day":"2026-10-04","frozen":false}]),
        ] {
            let mut state = base.clone();
            state["global_streak"]["history"] = history;
            let next = apply(&event, &state).unwrap();
            state["inventory"][0]["count"] = json!(1);
            assert_eq!(next, state);
        }
        let mut forged = event.clone();
        forged["action"]["targets"][0]["project_event_id"] =
            json!(metadata::new_event_id().unwrap());
        assert!(apply(&forged, base).is_err());
        let (db, path) = setup();
        let user = text(&event["header"], "account_id").unwrap();
        assert!(dependencies(&db, ACCOUNT, user, &event).is_err());
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn planned_day_preserves_the_series_without_spending_or_granting_a_bonus() {
        let (genesis, mut event, parent) = freeze_fixture(true);
        event["action"]["kind"] = json!("planned_day");
        assert!(codec::validate(&event).is_err());
        let action = event["action"].as_object_mut().unwrap();
        action.remove("before_count");
        action.remove("after_count");
        let id = calendar_action_id(&event).unwrap();
        event["header"]["event_id"] = json!(id);
        event["header"]["entity_id"] = json!(format!("game:{id}"));
        let frame = codec::frame(&event).unwrap();
        assert_eq!(codec::unframe(&frame, false).unwrap(), event);
        let mut peer = event.clone();
        peer["header"]["device_id"] = json!(metadata::new_event_id().unwrap());
        assert!(same_calendar_action(&frame, &peer, None));
        let apply =
            |state: &Value| transition(&event, &BTreeMap::from([(parent.clone(), state.clone())]));
        let mut state = genesis["action"]["base"].clone();
        let mut expected = state.clone();
        expected["global_streak"]["history"]
            .as_array_mut()
            .unwrap()
            .push(json!({"day":"2026-10-04","frozen":false}));
        expected["global_streak"]["maximum"] = json!(4);
        assert_eq!(apply(&state).unwrap(), expected);
        assert_eq!(apply(&expected).unwrap(), expected);
        state["global_streak"]["history"]
            .as_array_mut()
            .unwrap()
            .pop();
        assert!(apply(&state).is_err());
        state["global_streak"]["history"] = json!([]);
        state["global_streak"]["lost_day"] = json!("2026-10-02");
        state["global_streak"]["lost_length"] = json!(2);
        let restarted = apply(&state).unwrap();
        assert_eq!(
            restarted["global_streak"]["history"],
            json!([{"day":"2026-10-04","frozen":false}])
        );
        assert!(restarted["global_streak"]["lost_day"].is_null());
        assert_eq!(restarted["global_streak"]["lost_length"], 0);
    }

    #[test]
    fn auto_freeze_merge_keeps_only_the_selected_charge() {
        let (db, path) = setup();
        let (genesis, event, parent) = freeze_fixture(true);
        let mut other = event.clone();
        other["action"]["targets"][0]["project_event_id"] =
            json!(metadata::new_event_id().unwrap());
        let other_id = calendar_action_id(&other).unwrap();
        other["header"]["event_id"] = json!(other_id);
        other["header"]["entity_id"] = json!(format!("game:{other_id}"));
        let selected = text(&event["header"], "event_id").unwrap();
        let mut heads = vec![other_id, selected.to_owned()];
        heads.sort();
        let action = json!({"kind":"merge","selected_event_id":selected});
        let strict = branch(&genesis, &heads, 3, action.clone());
        let mut reconcile = branch(&genesis, &heads, 3, action);
        reconcile["version"] = json!(21);
        for node in [&genesis, &event, &other, &strict, &reconcile] {
            preserve(&db, ACCOUNT, node, "waiting").unwrap();
        }
        let replay = |node: &Value| {
            rebuild_verified(
                &db,
                ACCOUNT,
                "account",
                text(&node["header"], "event_id").unwrap(),
                None,
                None,
            )
        };
        assert!(replay(&strict).is_err());
        let (account, archived) = replay(&reconcile).unwrap();
        let states = BTreeMap::from([(parent, genesis["action"]["base"].clone())]);
        assert_eq!(account, transition(&event, &states).unwrap());
        assert_eq!(archived, 1);
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn auto_freeze_dedup_requires_the_same_day_targets_and_inventory() {
        for grouped in [false, true] {
            let (_, event, _) = freeze_fixture(grouped);
            let frame = codec::frame(&event).unwrap();
            let device = text(&event["header"], "device_id").unwrap();
            let mut peer = event.clone();
            peer["header"]["updated_at"] = json!("2026-10-06T14:00:00.000000Z");
            assert!(!same_calendar_action(&frame, &peer, Some(device)));
            peer["header"]["device_id"] = json!(metadata::new_event_id().unwrap());
            assert!(codec::validate(&peer).is_ok());
            assert!(same_calendar_action(&frame, &peer, Some(device)));
            assert!(!same_calendar_action(&frame, &peer, Some("foreign")));
            let mut wrong_day = peer.clone();
            wrong_day["action"]["writing_day"] = json!("2026-10-05");
            assert!(!same_calendar_action(&frame, &wrong_day, Some(device)));
            peer["action"]["before_count"] = json!(3);
            peer["action"]["after_count"] = json!(2);
            assert!(!same_calendar_action(&frame, &peer, Some(device)));
        }
    }

    #[test]
    fn game_loss_dedup_requires_identical_history_and_another_observer() {
        let (_, loss, _) = loss_fixture();
        let frame = codec::frame(&loss).unwrap();
        let device = text(&loss["header"], "device_id").unwrap();
        let mut peer = loss.clone();
        peer["action"]["writing_day"] = json!("2026-10-06");
        assert!(!same_calendar_action(&frame, &peer, Some(device)));
        peer["header"]["device_id"] = json!(metadata::new_event_id().unwrap());
        assert!(codec::validate(&peer).is_ok());
        assert!(same_calendar_action(&frame, &peer, Some(device)));
        assert!(!same_calendar_action(&frame, &peer, Some("another")));
        peer["header"]["parents"] = json!([metadata::new_event_id().unwrap()]);
        assert!(!same_calendar_action(&frame, &peer, Some(device)));
    }
    #[test]
    fn game_merge_new_device_reward_keeps_the_existing_profile() {
        let (db, path) = setup();
        let (mut original, _, original_id) = loss_fixture();
        original["action"]["base"]["coins"] = json!("1000000.000000");
        let mut blank = original.clone();
        let blank_id = metadata::new_event_id().unwrap();
        blank["header"]["event_id"] = json!(blank_id);
        blank["header"]["entity_id"] = json!(format!("game:{blank_id}"));
        let defaults = json!({"gamer":crate::game_projection::defaults()});
        blank["action"]["base"] = crate::game_projection::account_base(&defaults).unwrap();
        let (writing, mut credit) = pair();
        credit["header"]["parents"] = json!([blank_id]);
        let credited = text(&credit["header"], "event_id").unwrap();
        let mut tips = vec![original_id.clone(), credited.to_owned()];
        tips.sort();
        let mut join = branch(
            &original,
            &tips,
            3,
            json!({"kind":"merge","selected_event_id":credited}),
        );
        join["version"] = json!(21);
        let mut events = HashMap::new();
        for event in [&original, &blank, &writing, &credit] {
            preserve(&db, ACCOUNT, event, "waiting").unwrap();
            events.insert(
                text(&event["header"], "event_id").unwrap().into(),
                event.clone(),
            );
        }
        merge::prefer_existing_profile(&mut join, &events).unwrap();
        assert_eq!(join["action"]["selected_event_id"], original_id);
        preserve(&db, ACCOUNT, &join, "waiting").unwrap();
        let id = text(&join["header"], "event_id").unwrap();
        let account = rebuild_chain(&db, ACCOUNT, "account", id).unwrap();
        let earned = amount(&credit["action"]["reward"]["coins"]).unwrap();
        assert!(earned > 0);
        assert_eq!(
            amount(&account["coins"]).unwrap(),
            1_000_000_000_000 + earned
        );
        assert_eq!(
            account["global_streak"],
            original["action"]["base"]["global_streak"]
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn game_merge_restock_cannot_revive_an_archived_sale() {
        let (db, path) = setup();
        let (mut g, _, gid) = loss_fixture();
        g["action"]["base"]["coins"] = json!("100.000000");
        g["action"]["base"]["inventory"] =
            json!([{"category":"Предметы","item_id":"Заморозка","count":1}]);
        let trade = |coins: &str, count: u64| {
            let mut base = g["action"]["base"].clone();
            base["coins"] = json!(coins);
            if count == 0 {
                base["inventory"] = json!([]);
            } else {
                base["inventory"][0]["count"] = json!(count);
            }
            branch(
                &g,
                std::slice::from_ref(&gid),
                2,
                json!({"kind":"adopt_local","base":base}),
            )
        };
        let join = |selected: &Value, other: &Value, revision| {
            let chosen = text(&selected["header"], "event_id").unwrap();
            let mut ids = vec![
                chosen.to_owned(),
                text(&other["header"], "event_id").unwrap().to_owned(),
            ];
            ids.sort();
            let mut event = branch(
                &g,
                &ids,
                revision,
                json!({"kind":"merge","selected_event_id":chosen}),
            );
            event["version"] = json!(21);
            event
        };
        let first = trade("120.000000", 0);
        let second = trade("130.000000", 0);
        let restock = trade("80.000000", 2);
        let combined = join(&first, &second, 3);
        let later = join(&restock, &combined, 4);
        for e in [&g, &first, &second, &restock, &combined, &later] {
            preserve(&db, ACCOUNT, e, "waiting").unwrap();
        }
        let replay = |e: &Value| {
            rebuild_chain(
                &db,
                ACCOUNT,
                "account",
                text(&e["header"], "event_id").unwrap(),
            )
            .unwrap()
        };
        assert_eq!(replay(&combined)["coins"], "120.000000");
        assert_eq!(replay(&later), g["action"]["base"]);
        let mut invalid = later;
        invalid["action"]["selected_event_id"] = json!(gid);
        assert!(codec::validate(&invalid).is_err());
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn game_merge_unrelated_roots_leave_both_tips_and_no_outgoing_decision() {
        let (db, path) = setup();
        let (first, _, first_id) = loss_fixture();
        let mut second = first.clone();
        let second_id = metadata::new_event_id().unwrap();
        second["header"]["event_id"] = json!(second_id);
        second["header"]["entity_id"] = json!(format!("game:{second_id}"));
        second["action"]["base"]["coins"] = json!("2.000000");
        for e in [&first, &second] {
            preserve(&db, ACCOUNT, e, "waiting").unwrap();
        }
        let mut heads = vec![first_id.clone(), second_id];
        heads.sort();
        set_tips(&db, "account", &heads);
        let join = branch(
            &first,
            &heads,
            2,
            json!({"kind":"merge","selected_event_id":first_id}),
        );
        assert_eq!(
            queue_resolution(&db, ACCOUNT, &join, &heads, &Value::Null).unwrap_err(),
            "game_noncommutative_conflict"
        );
        assert_eq!(tips(&db, ACCOUNT, "account").unwrap(), heads);
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_events", [], |row| row
                .get::<_, usize>(0))
                .unwrap(),
            2
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_decisions", [], |row| row
                .get::<_, usize>(
                0
            ))
            .unwrap(),
            0
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn game_concurrent_spends_preserve_tips_and_resolution_uses_full_tip_cas() {
        let (db, path) = setup();
        let v = vectors();
        let g = v
            .iter()
            .find(|v| v["header"]["scope"] == "account" && v["action"]["kind"] == "genesis")
            .unwrap();
        preserve(&db, ACCOUNT, g, "waiting").unwrap();
        let gid = g["header"]["event_id"].as_str().unwrap();
        set_tips(&db, "account", &[gid.to_string()]);
        db.execute(
            "INSERT INTO cloud_game_projection VALUES(?1,'account',?2,?3,1)",
            params![ACCOUNT, gid, canonical(&g["action"]["base"])],
        )
        .unwrap();
        let mut a = v
            .iter()
            .find(|v| v["action"]["kind"] == "inventory" && v["action"]["operation"] == "buy")
            .unwrap()
            .clone();
        a["header"]["parents"] = json!([gid]);
        a["header"]["revision"] = json!(2);
        a["action"] = json!({"kind":"inventory","operation":"buy","category":"Предметы","item_id":"Заморозка","count":1,"unit_price":"20.000000","before_count":2,"after_count":3,"coins_delta":"-20.000000"});
        let mut b = a.clone();
        let bid = metadata::new_event_id().unwrap();
        b["header"]["event_id"] = json!(bid);
        b["header"]["entity_id"] = json!(format!("game:{bid}"));
        b["action"]["unit_price"] = json!("30.000000");
        b["action"]["coins_delta"] = json!("-30.000000");
        preserve(&db, ACCOUNT, &a, "waiting").unwrap();
        let atips = next_tips(&db, ACCOUNT, &a).unwrap();
        set_tips(&db, "account", &atips);
        preserve(&db, ACCOUNT, &b, "waiting").unwrap();
        let both = next_tips(&db, ACCOUNT, &b).unwrap();
        assert_eq!(both.len(), 2);
        set_tips(&db, "account", &both);
        assert_eq!(
            rebuild_chain(
                &db,
                ACCOUNT,
                "account",
                a["header"]["event_id"].as_str().unwrap()
            )
            .unwrap()["coins"],
            "230.000000"
        );
        assert_eq!(
            rebuild_chain(&db, ACCOUNT, "account", &bid).unwrap()["coins"],
            "220.000000"
        );
        let mut r = a.clone();
        let rid = metadata::new_event_id().unwrap();
        r["header"]["event_id"] = json!(rid);
        r["header"]["entity_id"] = json!(format!("game:{rid}"));
        r["header"]["parents"] = json!(both);
        r["header"]["revision"] = json!(3);
        r["action"] = json!({"kind":"resolution","selected_event_id":a["header"]["event_id"]});
        assert_eq!(
            queue_resolution(&db, ACCOUNT, &r, &both, &json!({"coins":"wrong"})).unwrap_err(),
            "game_legacy_local_conflict"
        );
        queue_resolution(&db, ACCOUNT, &r, &both, &g["action"]["base"]).unwrap();
        assert_eq!(
            rebuild_chain(&db, ACCOUNT, "account", &rid).unwrap()["coins"],
            "230.000000"
        );
        assert_eq!(
            queue_resolution(&db, ACCOUNT, &r, &both, &g["action"]["base"]).unwrap_err(),
            "game_noncommutative_conflict"
        );
        let mut c = b.clone();
        let cid = metadata::new_event_id().unwrap();
        c["header"]["event_id"] = json!(cid);
        c["header"]["entity_id"] = json!(format!("game:{cid}"));
        preserve(&db, ACCOUNT, &c, "waiting").unwrap();
        let three = next_tips(&db, ACCOUNT, &c).unwrap();
        set_tips(&db, "account", &three);
        assert_eq!(next_tips(&db, ACCOUNT, &r).unwrap().len(), 2);
        assert_eq!(
            queue_resolution(&db, ACCOUNT, &r, &both, &g["action"]["base"]).unwrap_err(),
            "game_noncommutative_conflict"
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_events", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            5
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn game_earn_spend_and_compensation_spend_keep_both_causal_branches() {
        for compensation in [false, true] {
            let (db, path) = setup();
            let v = vectors();
            let g = v
                .iter()
                .find(|e| e["header"]["scope"] == "account" && e["action"]["kind"] == "genesis")
                .unwrap();
            preserve(&db, ACCOUNT, g, "waiting").unwrap();
            preserve(&db, ACCOUNT, &v[0], "waiting").unwrap();
            let (mut p, mut r) = pair();
            p["header"]["parents"] = json!([v[0]["header"]["event_id"]]);
            r["header"]["parents"] = json!([g["header"]["event_id"]]);
            queue_reward_pair(&db, ACCOUNT, "source-E", &p, &r).unwrap();
            let parent = if compensation {
                r["header"]["event_id"].as_str().unwrap()
            } else {
                g["header"]["event_id"].as_str().unwrap()
            };
            let revision = if compensation { 3 } else { 2 };
            let base = rebuild_chain(&db, ACCOUNT, "account", parent).unwrap();
            db.execute(
                "INSERT INTO cloud_game_projection VALUES(?1,'account',?2,?3,?4)",
                params![ACCOUNT, parent, canonical(&base), revision - 1],
            )
            .unwrap();
            set_tips(&db, "account", &[parent.into()]);
            let mut left = r.clone();
            if compensation {
                let id = stable_action_id(
                    r["header"]["account_id"].as_str().unwrap(),
                    "compensation",
                    &r["header"]["event_id"],
                );
                left["header"]["event_id"] = json!(id);
                left["header"]["entity_id"] = json!(format!("game:{id}"));
                left["header"]["revision"] = json!(revision);
                left["header"]["parents"] = json!([parent]);
                left["action"] = json!({"kind":"compensation","target_action_id":parent,"reward":{"coins":"-10.000000","experience":"-500.000000"}});
                queue_compensation(&db, ACCOUNT, &left).unwrap();
            }
            let left_tips = next_tips(&db, ACCOUNT, &left).unwrap();
            set_tips(&db, "account", &left_tips);
            let mut spend = v
                .iter()
                .find(|e| e["action"]["kind"] == "inventory" && e["action"]["operation"] == "buy")
                .unwrap()
                .clone();
            spend["header"]["parents"] = json!([parent]);
            spend["header"]["revision"] = json!(revision);
            spend["action"] = json!({"kind":"inventory","operation":"buy","category":"Предметы","item_id":"Заморозка","count":1,"unit_price":"20.000000","before_count":2,"after_count":3,"coins_delta":"-20.000000"});
            preserve(&db, ACCOUNT, &spend, "waiting").unwrap();
            let both = next_tips(&db, ACCOUNT, &spend).unwrap();
            assert_eq!(both.len(), 2);
            assert_ne!(
                rebuild_chain(
                    &db,
                    ACCOUNT,
                    "account",
                    left["header"]["event_id"].as_str().unwrap()
                )
                .unwrap(),
                rebuild_chain(
                    &db,
                    ACCOUNT,
                    "account",
                    spend["header"]["event_id"].as_str().unwrap()
                )
                .unwrap()
            );
            assert_eq!(
                db.query_row("SELECT snapshot_json FROM cloud_game_projection", [], |r| r
                    .get::<_, String>(0))
                    .unwrap(),
                canonical(&base)
            );
            assert_eq!(
                db.query_row("SELECT count(*) FROM cloud_game_rewards", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                1
            );
            // The newer spend must retain the reward or its compensation.
            let combined = branch(
                g,
                &both,
                revision + 1,
                json!({"kind":"merge","selected_event_id":spend["header"]["event_id"]}),
            );
            preserve(&db, ACCOUNT, &combined, "waiting").unwrap();
            let state = rebuild_chain(
                &db,
                ACCOUNT,
                "account",
                text(&combined["header"], "event_id").unwrap(),
            )
            .unwrap();
            assert_eq!(
                state["coins"],
                if compensation {
                    "230.000000"
                } else {
                    "240.000000"
                }
            );
            assert_eq!(
                state["experience"],
                if compensation {
                    "500.000000"
                } else {
                    "1000.000000"
                }
            );
            drop(db);
            std::fs::remove_file(path).unwrap();
        }
    }
    #[test]
    fn game_compensation_is_immutable_once_and_never_deletes_reward() {
        let (db, path) = setup();
        let v = vectors();
        let g = v
            .iter()
            .find(|v| v["header"]["scope"] == "account" && v["action"]["kind"] == "genesis")
            .unwrap();
        preserve(&db, ACCOUNT, g, "waiting").unwrap();
        let (mut p, mut r) = pair();
        p["header"]["parents"] = json!([v[0]["header"]["event_id"]]);
        preserve(&db, ACCOUNT, &v[0], "waiting").unwrap();
        r["header"]["parents"] = json!([g["header"]["event_id"]]);
        queue_reward_pair(&db, ACCOUNT, "source-E", &p, &r).unwrap();
        let mut c = r.clone();
        let target = r["header"]["event_id"].as_str().unwrap();
        let id = stable_action_id(
            r["header"]["account_id"].as_str().unwrap(),
            "compensation",
            &json!(target),
        );
        c["header"]["event_id"] = json!(id);
        c["header"]["entity_id"] = json!(format!("game:{id}"));
        c["header"]["parents"] = json!([target]);
        c["header"]["revision"] = json!(3);
        c["action"] = json!({"kind":"compensation","target_action_id":target,"reward":{"coins":"-10.000000","experience":"-500.000000"}});
        assert!(queue_compensation(&db, ACCOUNT, &c).unwrap());
        assert!(!queue_compensation(&db, ACCOUNT, &c).unwrap());
        let projected = rebuild_chain(&db, ACCOUNT, "account", &id).unwrap();
        assert_eq!(projected["coins"], g["action"]["base"]["coins"]);
        assert_eq!(projected["experience"], g["action"]["base"]["experience"]);
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_compensations", [], |r| r
                .get::<_, i64>(
                0
            ))
            .unwrap(),
            1
        );
        assert_eq!(event(&db, ACCOUNT, target).unwrap(), r);
        let mut bad = c.clone();
        bad["action"]["reward"]["coins"] = json!("-9.000000");
        assert_eq!(
            queue_compensation(&db, ACCOUNT, &bad).unwrap_err(),
            "game_invalid_rule"
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn game_developer_restriction_retains_first_local_provenance_without_cloud_event() {
        let (db, path) = setup();
        record_developer_override(&db, &json!({"coins":123,"test_clock":true}), "now").unwrap();
        record_developer_override(&db, &json!({"coins":456,"test_clock":false}), "later").unwrap();
        assert_eq!(
            db.query_row(
                "SELECT source_json FROM cloud_game_local_restrictions",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            canonical(&json!({"coins":123,"test_clock":true}))
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_events", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
    fn bind(db: &Connection) -> metadata::MetadataScope {
        let v = vectors();
        let h = &v[0]["header"];
        db.execute(
            "INSERT INTO cloud_account_bindings VALUES(?1,?2,'now','now')",
            params![ACCOUNT, h["account_id"].as_str()],
        )
        .unwrap();
        metadata::MetadataScope {
            account_id: ACCOUNT.into(),
            canonical_user_id: h["account_id"].as_str().unwrap().into(),
            device_id: h["device_id"].as_str().unwrap().into(),
        }
    }
    fn receive_account(db: &Connection, e: &Value, sequence: i64, n: &[u8], c: &[u8]) {
        let h = &e["header"];
        db.execute("INSERT INTO cloud_sync_account_inbox(account_id,event_id,canonical_user_id,scope,server_sequence,device_id,entity_id,entity_type,operation,sync_revision,updated_at,crypto_version,aad_version,nonce,ciphertext,received_at) VALUES(?1,?2,?3,'account',?4,?5,?6,'account_game','upsert',?7,?8,2,2,?9,?10,'now')",params![ACCOUNT,h["event_id"].as_str(),h["account_id"].as_str(),sequence,h["device_id"].as_str(),h["entity_id"].as_str(),h["revision"].as_i64(),h["updated_at"].as_str(),n,c]).unwrap();
    }
    #[test]
    fn game_project_recovered_genesis_requires_exact_uncontested_state_and_never_repays() {
        for case in ["equal", "claim", "streak", "pending", "ordinary", "late"] {
            let (mut db, path) = setup();
            let scope = bind(&db);
            let e = vectors()
                .into_iter()
                .find(|e| e["header"]["scope"] == "project" && e["action"]["kind"] == "genesis")
                .unwrap();
            let seq = if case == "late" { 101 } else { 2 };
            recovery_tests::seed_project(&mut db, &scope, &e, case != "ordinary", seq);
            let mut source = json!({"gamer":{"coins":321,"complete_bonus_projects":["project:p"]},"notifications":{"read":["local"]}});
            if case == "claim" {
                source["gamer"]["complete_bonus_projects"] = json!([]);
            }
            let mut snapshot = transition(&e, &BTreeMap::new()).unwrap();
            if case == "streak" {
                snapshot["streak"]["maximum"] = json!(17);
            }
            let raw = crate::game_projection::materialize_project(&source, "p", None, &snapshot)
                .unwrap()
                .to_string();
            db.execute("INSERT INTO game_state VALUES(1,2,?1,'local')", [&raw])
                .unwrap();
            if case == "pending" {
                let mut local = e.clone();
                let id = metadata::new_event_id().unwrap();
                local["header"]["event_id"] = json!(id);
                local["header"]["entity_id"] = json!(format!("game:project:{id}"));
                preserve(&db, ACCOUNT, &local, "unsealed").unwrap();
            }
            drop(db);
            let mut privileged =
                crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
            let frame = codec::frame(&e).unwrap();
            for _ in 0..2 {
                assert_eq!(
                    apply(&mut privileged, &scope, &frame, &[0; 24], &[0; 16], true).unwrap(),
                    if case == "equal" {
                        "applied"
                    } else {
                        "conflict_preserved"
                    },
                    "{case}"
                );
            }
            let db = privileged.connection();
            assert_eq!(
                db.query_row(
                    "SELECT payload_json FROM game_state WHERE updated_at='local'",
                    [],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
                raw
            );
            assert_eq!(
                db.query_row("SELECT count(*) FROM cloud_game_rewards", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
            assert_eq!(
                db.query_row("SELECT count(*) FROM cloud_game_apply_ledger", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                1
            );
            assert_eq!(
                db.query_row("SELECT snapshot_json FROM cloud_game_projection", [], |r| r
                    .get::<_, String>(0))
                    .optional()
                    .unwrap(),
                (case == "equal").then(|| canonical(&snapshot))
            );
            drop(privileged);
            std::fs::remove_file(path).unwrap();
        }
    }
    #[test]
    fn game_account_atomic_genesis_import_restart_replay_preserves_local_notifications() {
        let (db, path) = setup();
        let scope = bind(&db);
        let source = json!({"gamer":serde_json::from_str::<Value>(include_str!("../../src/cloud/__fixtures__/gameLegacyDefaultsV1.json")).unwrap(),"notifications":{"read":["local-only"]}});
        db.execute(
            "INSERT INTO game_state VALUES(1,2,?1,'now')",
            [canonical(&source)],
        )
        .unwrap();
        let mut e = vectors()
            .into_iter()
            .find(|e| e["header"]["scope"] == "account" && e["action"]["kind"] == "genesis")
            .unwrap();
        let mut legacy = source.clone();
        legacy["gamer"]["coins"] = json!(765.4);
        e["action"]["base"] = crate::game_projection::account_base(&legacy).unwrap();
        let frame = codec::frame(&e).unwrap();
        let n = vec![7; 24];
        let c = vec![8; 32];
        receive_account(&db, &e, 1, &n, &c);
        assert!(crate::account_sync::received(&db, &scope, 8, 0)
            .unwrap()
            .is_empty());
        drop(db);
        let mut privileged = crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
        assert_eq!(
            apply(&mut privileged, &scope, &frame, &n, &c, false).unwrap(),
            "applied"
        );
        assert_eq!(
            apply(&mut privileged, &scope, &frame, &n, &c, false).unwrap(),
            "applied"
        );
        let projected: String = privileged
            .connection()
            .query_row("SELECT payload_json FROM game_state", [], |r| r.get(0))
            .unwrap();
        let projected: Value = serde_json::from_str(&projected).unwrap();
        assert_eq!(projected["gamer"]["coins"], 765.4);
        assert_eq!(projected["notifications"], source["notifications"]);
        assert_eq!(
            privileged
                .connection()
                .query_row("SELECT count(*) FROM cloud_game_local_mutations", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
        drop(privileged);
        let mut privileged = crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
        assert_eq!(
            apply(&mut privileged, &scope, &frame, &n, &c, false).unwrap(),
            "applied"
        );
        assert_eq!(
            privileged
                .connection()
                .query_row("SELECT count(*) FROM cloud_game_apply_ledger", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
        let mut damaged = projected.clone();
        damaged["gamer"]["coins"] = json!(123.0);
        privileged
            .connection()
            .execute(
                "UPDATE game_state SET payload_json=?1",
                [canonical(&damaged)],
            )
            .unwrap();
        privileged
            .connection()
            .execute(
                "UPDATE cloud_game_projection SET snapshot_json=?1",
                [canonical(&json!({"coins":"123.000000"}))],
            )
            .unwrap();
        rebuild(&mut privileged, &scope, "account").unwrap();
        let restored: String = privileged
            .connection()
            .query_row("SELECT payload_json FROM game_state", [], |r| r.get(0))
            .unwrap();
        assert_eq!(serde_json::from_str::<Value>(&restored).unwrap(), projected);
        assert_eq!(
            privileged
                .connection()
                .query_row("SELECT canonical_frame FROM cloud_game_events", [], |r| r
                    .get::<_, Vec<
                    u8,
                >>(
                    0
                ))
                .unwrap(),
            frame
        );
        assert_eq!(
            privileged
                .connection()
                .query_row("SELECT count(*) FROM cloud_game_apply_ledger", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            privileged
                .connection()
                .query_row("SELECT count(*) FROM cloud_game_local_mutations", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
        let mut forged = e;
        forged["action"]["base"]["coins"] = json!("999.000000");
        assert_eq!(
            apply(
                &mut privileged,
                &scope,
                &codec::frame(&forged).unwrap(),
                &n,
                &c,
                false
            )
            .unwrap(),
            "waiting"
        );
        assert_eq!(
            privileged
                .connection()
                .query_row(
                    "SELECT code FROM cloud_game_blockers WHERE event_id=?1",
                    [forged["header"]["event_id"].as_str().unwrap()],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
            "game_exact_replay_mismatch"
        );
        drop(privileged);
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn game_account_reward_before_source_retains_envelope_without_projection_or_receipt() {
        let (db, path) = setup();
        let scope = bind(&db);
        let (_, r) = pair();
        let frame = codec::frame(&r).unwrap();
        let n = vec![9; 24];
        let c = vec![10; 32];
        receive_account(&db, &r, 2, &n, &c);
        drop(db);
        let mut privileged = crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
        for _ in 0..2 {
            assert_eq!(
                apply(&mut privileged, &scope, &frame, &n, &c, false).unwrap(),
                "waiting"
            );
        }
        let db = privileged.connection();
        assert_eq!(
            db.query_row("SELECT count(*) FROM game_state", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_rewards", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_apply_ledger", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT canonical_frame FROM cloud_game_events", [], |r| r
                .get::<_, Vec<
                u8,
            >>(
                0
            ))
            .unwrap(),
            frame
        );
        assert_eq!(
            db.query_row("SELECT code FROM cloud_game_blockers", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "game_dependency_project_action_missing"
        );
        drop(privileged);
        let db = crate::sqlite::open_database(&path).unwrap();
        assert_eq!(
            db.query_row("SELECT nonce FROM cloud_game_events", [], |r| r
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            n
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn game_account_apply_failure_rolls_back_projection_and_receipt_together() {
        let (db, path) = setup();
        let scope = bind(&db);
        let e = vectors()
            .into_iter()
            .find(|e| e["header"]["scope"] == "account" && e["action"]["kind"] == "genesis")
            .unwrap();
        let frame = codec::frame(&e).unwrap();
        let n = vec![7; 24];
        let c = vec![8; 32];
        receive_account(&db, &e, 1, &n, &c);
        db.execute_batch("CREATE TRIGGER fail_game_apply BEFORE INSERT ON cloud_game_apply_ledger BEGIN SELECT RAISE(ABORT,'injected receipt failure'); END;").unwrap();
        drop(db);
        let mut privileged = crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
        assert_eq!(
            apply(&mut privileged, &scope, &frame, &n, &c, false).unwrap_err(),
            "game_storage_error"
        );
        for table in [
            "game_state",
            "cloud_game_events",
            "cloud_game_tips",
            "cloud_game_projection",
            "cloud_game_apply_ledger",
            "cloud_sync_remote_apply_authorizations",
        ] {
            assert_eq!(
                privileged
                    .connection()
                    .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r
                        .get::<_, i64>(0))
                    .unwrap(),
                0,
                "{table}"
            );
        }
        privileged
            .connection()
            .execute_batch("DROP TRIGGER fail_game_apply")
            .unwrap();
        assert_eq!(
            apply(&mut privileged, &scope, &frame, &n, &c, false).unwrap(),
            "applied"
        );
        drop(privileged);
        std::fs::remove_file(path).unwrap();
    }
}
