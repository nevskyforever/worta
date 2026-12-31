//! Pick one complete project or stage streak. Never splice histories or
//! infer that a missed day was earned or covered by an inventory charge.
use serde_json::Value;

pub(super) fn latest_day(series: &Value) -> Option<i64> {
    [
        series["history"]
            .as_array()?
            .last()
            .and_then(|v| v["day"].as_str()),
        series["last_reward_day"].as_str(),
        series["lost_day"].as_str(),
    ]
    .into_iter()
    .flatten()
    .filter_map(crate::streaks::date_days)
    .max()
}

fn history(series: &Value) -> Option<&[Value]> {
    let rows = series["history"].as_array()?;
    let mut previous = None;
    let mut freezes = 0;
    for row in rows {
        let day = crate::streaks::date_days(row["day"].as_str()?)?;
        if previous.is_some_and(|last| day != last + 1) {
            return None;
        }
        if row["frozen"].as_bool()? {
            // A legacy freeze is represented by the day after a real entry.
            previous?;
            freezes += 1;
        }
        previous = Some(day);
    }
    (series["freezes"].as_u64()? == freezes && series["maximum"].as_u64()? >= rows.len() as u64)
        .then_some(rows)
}

fn preserves_record_and_reward(candidate: &Value, other: &Value) -> bool {
    candidate["maximum"].as_u64() >= other["maximum"].as_u64()
        && candidate["last_reward_day"].as_str() >= other["last_reward_day"].as_str()
}

/// Both inputs are typed streak bases. None leaves the two versions intact
/// when neither one can safely represent the other.
pub(super) fn prefer_local(local: &Value, remote: &Value) -> Option<bool> {
    if local == remote {
        return Some(false);
    }
    if local["enabled"] != remote["enabled"] {
        return None;
    }
    let left = history(local)?;
    let right = history(remote)?;
    let here = latest_day(local);
    let there = latest_day(remote);
    if here == there {
        // A missing prefix is safe only when every shared day, including
        // its freeze flag, agrees. With no dates only the record can differ.
        if local["lost_day"] != remote["lost_day"]
            || local["lost_length"] != remote["lost_length"]
            || left.is_empty() != right.is_empty()
        {
            return None;
        }
        if left.ends_with(right) && preserves_record_and_reward(local, remote) {
            return Some(true);
        }
        if right.ends_with(left) && preserves_record_and_reward(remote, local) {
            return Some(false);
        }
        return None;
    }

    let (newer, older) = if here > there {
        (local, remote)
    } else {
        (remote, local)
    };
    if !preserves_record_and_reward(newer, older)
        || (here.min(there).is_none() && older["lost_length"] != 0)
    {
        return None;
    }
    // A restart may have shortened the current streak. Dates shared by both
    // histories still cannot change from a frozen day to a writing day.
    for day in left {
        if let Ok(index) = right.binary_search_by(|r| r["day"].as_str().cmp(&day["day"].as_str())) {
            if right[index] != *day {
                return None;
            }
        }
    }
    Some(here > there)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn series(days: &[&str], maximum: u64) -> Value {
        crate::game_projection::streak_base(
            &json!({
                "streaks": days, "max_streak": maximum,
                "freezes": days.iter().filter(|day| **day == "freeze").count()
            }),
            false,
        )
        .unwrap()
    }

    fn preferred(winner: &Value, other: &Value) {
        assert_eq!(prefer_local(winner, other), Some(true));
        assert_eq!(prefer_local(other, winner), Some(false));
    }

    fn unresolved(left: &Value, right: &Value) {
        assert_eq!(prefer_local(left, right), None);
        assert_eq!(prefer_local(right, left), None);
    }

    #[test]
    fn undated_records_and_empty_histories_keep_the_proven_maximum() {
        let empty = series(&[], 0);
        let record = series(&[], 9);
        let dated = series(&["2026-10-01"], 4);
        assert_eq!(prefer_local(&empty, &empty), Some(false));
        preferred(&record, &series(&[], 7));
        preferred(&dated, &empty);
        unresolved(&record, &dated);
        let mut disabled = empty.clone();
        disabled["enabled"] = json!(false);
        unresolved(&disabled, &dated);
    }

    #[test]
    fn same_day_accepts_only_a_consistent_suffix_or_stronger_record() {
        let long = series(&["2026-10-01", "freeze", "2026-10-03", "2026-10-04"], 6);
        let short = series(&["2026-10-03", "2026-10-04"], 5);
        preferred(&long, &short);
        preferred(
            &series(&["2026-10-01", "2026-10-02", "freeze"], 3),
            &series(&["2026-10-02", "freeze"], 3),
        );
        let mut rewarded = short.clone();
        rewarded["last_reward_day"] = json!("2026-10-04");
        preferred(&rewarded, &short);
        unresolved(&rewarded, &long);
        preferred(&series(&["2026-10-03", "2026-10-04"], 7), &short);
        unresolved(&long, &series(&["2026-10-03", "2026-10-04"], 7));
        unresolved(
            &long,
            &series(&["2026-10-01", "2026-10-03", "2026-10-04"], 5),
        );
        unresolved(
            &long,
            &series(&["2026-10-02", "2026-10-03", "2026-10-04"], 5),
        );
    }

    #[test]
    fn later_series_can_restart_but_cannot_erase_a_bonus_or_relabel_a_freeze() {
        let mut prior = series(&["2026-10-01", "freeze"], 3);
        let mut next = series(&["2026-10-04"], 3);
        preferred(&next, &prior);
        unresolved(&prior, &series(&["2026-10-04"], 2));
        unresolved(&prior, &series(&["2026-10-02", "2026-10-03"], 3));
        prior["last_reward_day"] = json!("2026-10-01");
        unresolved(&next, &prior);
        next["last_reward_day"] = json!("2026-10-04");
        preferred(&next, &prior);
        let mut stale_count = prior.clone();
        stale_count["freezes"] = json!(0);
        unresolved(&stale_count, &prior);
    }

    #[test]
    fn dated_loss_can_follow_a_freeze_and_does_not_invent_new_days() {
        let old = series(&["2026-09-30", "freeze"], 2);
        assert_eq!(latest_day(&old), crate::streaks::date_days("2026-10-01"));
        let mut lost = series(&[], 2);
        lost["lost_length"] = json!(2);
        unresolved(&lost, &old);
        lost["lost_day"] = json!("2026-10-03");
        preferred(&lost, &old);
        let mut ambiguous = lost.clone();
        ambiguous["lost_length"] = json!(1);
        unresolved(&ambiguous, &lost);
    }
}
