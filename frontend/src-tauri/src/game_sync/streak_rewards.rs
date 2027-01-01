//! Version 23 retains the signed v1 fact. Version 24 binds the activity rule
//! and a separate daily goal to the exact writing fact. Only the account credit
//! knows the owner's active effects and the selected streak history.
use super::*;
use crate::game::{self, ProgressReward};

pub(super) fn parent(e: &Value) -> Result<&str> {
    e["header"]["parents"][0]
        .as_str()
        .ok_or("game_parent_unknown".into())
}

pub(super) fn offset(e: &Value) -> Result<i64> {
    e["action"]["utc_offset_minutes"]
        .as_i64()
        .filter(|n| (-840..=840).contains(n))
        .ok_or("invalid_game_payload".into())
}

fn days(e: &Value) -> Result<usize> {
    e["action"]["streak_days"]
        .as_u64()
        .filter(|n| *n <= 4096)
        .map(|v| v as usize)
        .ok_or("invalid_game_payload".into())
}

fn pricing(
    base: &Value,
    source: &Value,
    length: usize,
    minutes: i64,
) -> Result<(Value, Vec<ProgressReward>)> {
    let a = &source["action"];
    let h = &source["header"];
    let (mut reward, completion) = match a["kind"].as_str() {
        Some("writing") if length == 0 => return Ok((a["reward"].clone(), Vec::new())),
        Some("writing") => (a["reward"].clone(), None),
        Some("completion") => (
            json!({"coins":"0.000000","experience":"0.000000"}),
            Some((float(&a["total_symbols"])?, h["stage_id"].is_string())),
        ),
        _ => return Err("game_invalid_rule".into()),
    };
    let extras = game::portable_rewards(
        base,
        text(h, "updated_at")?,
        minutes,
        "local",
        length,
        completion,
    )?;
    for item in &extras {
        change(&mut reward, "coins", amount(&decimal(item.coins)?)?)?;
        change(
            &mut reward,
            "experience",
            amount(&decimal(item.experience)?)?,
        )?;
    }
    Ok((reward, extras))
}

fn price_with_goal(
    base: &Value,
    source: &Value,
    length: usize,
    minutes: i64,
    goal: &Value,
) -> Result<(Value, Vec<ProgressReward>)> {
    let symbols = if goal.is_null() { 0. } else { float(goal)? };
    if source["action"]["rewards_enabled"] == false && (length > 0 || symbols > 0.) {
        return Err("game_invalid_rule".into());
    }
    let (mut reward, mut extras) = pricing(base, source, length, minutes)?;
    if symbols > 0. {
        if source["version"] != 24 || amount(&source["action"]["fact"]["delta"])? <= 0 {
            return Err("game_invalid_rule".into());
        }
        let bonus = game::portable_daily_goal_reward(
            base,
            text(&source["header"], "updated_at")?,
            minutes,
            symbols,
        )?;
        change(&mut reward, "coins", amount(&decimal(bonus.coins)?)?)?;
        change(
            &mut reward,
            "experience",
            amount(&decimal(bonus.experience)?)?,
        )?;
        extras.push(bonus);
    }
    Ok((reward, extras))
}

pub(crate) fn price_credit(
    db: &Connection,
    account: &str,
    base: &Value,
    source: &Value,
    credit: &mut Value,
) -> Result<Vec<ProgressReward>> {
    let enabled = crate::daily_goals::setting(db, "global_streak")?;
    let activity = source["version"] == 24;
    let mut goal = decimal(0.)?;
    let eligible = if activity && enabled {
        FreezeHistory::activity(db, account, source, parent(credit)?, true)?.map(|day| {
            goal = day.goal;
            day.length
        })
    } else if enabled {
        FreezeHistory::reward_days(db, account, source, parent(credit)?, true)?
    } else {
        None
    };
    let length = eligible.unwrap_or(0);
    let minutes = game::reward_offset(db, text(&source["header"], "updated_at")?)?;
    let (reward, extras) = price_with_goal(base, source, length, minutes, &goal)?;
    let writing = source["action"]["kind"] == "writing";
    // A global growth action is always tied to its preceding account credit.
    let global = &base["global_streak"];
    let may_grow = writing
        && eligible.is_some()
        && global["enabled"] == true
        && global["last_reward_day"].as_str() < source["action"]["fact"]["writing_day"].as_str();
    if activity
        || length > 0
        || may_grow
        || reward != source["action"]["reward"]
        || (!writing && base["specialty"]["selected"] == "finisher")
    {
        credit["version"] = if activity { json!(24) } else { json!(23) };
        if activity {
            credit["action"]["goal_symbols"] = goal;
        }
        credit["action"]["streak_days"] = json!(length);
        credit["action"]["utc_offset_minutes"] = json!(minutes);
        credit["action"]["reward"] = reward;
    }
    Ok(extras)
}

pub(super) fn verify_days(
    db: &Connection,
    account: &str,
    e: &Value,
    source: &Value,
    local: bool,
) -> Result<()> {
    // Opting out is device-local. Positive claims always require both proofs.
    let length = days(e)?;
    if (e["version"] == 24) != (source["version"] == 24) {
        return Err("game_invalid_rule".into());
    }
    if e["version"] == 24 {
        let goal = &e["action"]["goal_symbols"];
        if length > 0 || amount(goal)? > 0 {
            let day = FreezeHistory::activity(db, account, source, parent(e)?, local)?
                .ok_or("game_invalid_rule")?;
            if length != day.length || goal != &day.goal {
                return Err("game_invalid_rule".into());
            }
        }
        return Ok(());
    }
    if length > 0
        && FreezeHistory::reward_days(db, account, source, parent(e)?, local)? != Some(length)
    {
        return Err("game_invalid_rule".into());
    }
    Ok(())
}

pub(super) fn verify_amount(base: &Value, e: &Value, source: &Value) -> Result<()> {
    if e["header"]["updated_at"] != source["header"]["updated_at"]
        || price_with_goal(
            base,
            source,
            days(e)?,
            offset(e)?,
            &e["action"]["goal_symbols"],
        )?
        .0 != e["action"]["reward"]
    {
        return Err("game_invalid_rule".into());
    }
    Ok(())
}

pub(super) fn verify_credit(
    db: &Connection,
    account: &str,
    e: &Value,
    source: &Value,
    local: bool,
) -> Result<()> {
    verify_days(db, account, e, source, local)?;
    let base = rebuild_chain(db, account, "account", parent(e)?)?;
    verify_amount(&base, e, source)
}

pub(super) fn verify_parent(e: &Value, credit: &Value, source: &Value) -> Result<()> {
    if credit["version"] != e["version"]
        || (source["version"] == 24) != (credit["version"] == 24)
        || credit["action"]["kind"] != "reward"
        || credit["action"]["project_action_id"] != source["header"]["event_id"]
        || credit["header"]["updated_at"] != e["header"]["updated_at"]
        || source["header"]["updated_at"] != e["header"]["updated_at"]
        || e["action"]["writing_day"] != source["action"]["fact"]["writing_day"]
    {
        return Err("game_invalid_rule".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synced_stage_completion_matches_web_at_local_and_utc_expiry() {
        // Same encrypted inputs and boundary instants as writingReward.spec.ts.
        let mut base = crate::game_projection::account_base(&json!({
            "gamer":crate::game_projection::defaults()
        }))
        .unwrap();
        base["legacy"] = json!({
            "coefficients":["1.000000","1.000000","0.000000"],
            "completed":{},"receipts":{},"savings":null,
            "buffs":[["🧪⚡️ Супербустер прибыли","2026-10-06T15:00:00.001123",
                "2026-10-06T16:00:00.001456","10.000000",60,""]]
        });
        base["item_effects"] =
            json!({"draws":[],"potions":[["Часовое зелье познания","2026-10-06T12:00:00Z"]]});
        base["cabinet"] = json!({"journeys":[],"relics":["first_binding"]});
        let original = base.clone();
        let mut source = json!({"header":{"stage_id":"S1","updated_at":"2026-10-06T12:00:00.001000Z"},
            "action":{"kind":"completion","total_symbols":"2000.000000"}});
        let (total, parts) = pricing(&base, &source, 2, 180).unwrap();
        assert_eq!(
            total,
            json!({"coins":"1127.500000","experience":"30500.000000"})
        );
        assert_eq!((parts[0].coins, parts[0].experience), (550., 20000.));
        assert_eq!((parts[1].coins, parts[1].experience), (577.5, 10500.));
        assert_eq!(
            pricing(&base, &source, 2, -180).unwrap().0,
            json!({"coins":"102.500000","experience":"30500.000000"})
        );
        source["header"]["updated_at"] = json!("2026-10-06T13:00:00.001000Z");
        assert_eq!(
            pricing(&base, &source, 2, 180).unwrap().0,
            json!({"coins":"102.500000","experience":"15250.000000"})
        );
        assert_eq!(base, original);
    }
}
