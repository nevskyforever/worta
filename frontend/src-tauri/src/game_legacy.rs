//! Closed v18 compatibility records. Never replay a reward or start a new timer.
use crate::project_metadata_sync::timestamp;
use serde_json::{json, Value};
const BAD: &str = "game_legacy_extension_unsupported";
type Result<T> = std::result::Result<T, String>;
fn require(ok: bool) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(BAD.into())
    }
}
fn fields(v: &Value, keys: &str) -> Result<()> {
    require(v.as_object().is_some_and(|o| {
        o.len() == keys.split_whitespace().count()
            && keys.split_whitespace().all(|k| o.contains_key(k))
    }))
}
pub fn clock(v: &Value) -> Result<String> {
    let raw = if v.is_string() {
        v
    } else {
        fields(v, "__type__ value")?;
        require(v["__type__"] == "datetime")?;
        &v["value"]
    };
    let s = raw.as_str().ok_or(BAD)?;
    let local = s.strip_suffix('Z').unwrap_or(s);
    let full = if local.len() == 19 {
        format!("{local}.000000")
    } else {
        local.to_owned()
    };
    require(timestamp(&format!("{full}Z")))?;
    Ok(s.into())
}
fn bonus(row: &Value) -> Result<Value> {
    let a = row.as_array().filter(|a| a.len() == 6).ok_or(BAD)?;
    let name = a[0].as_str().ok_or(BAD)?;
    let start = clock(&a[1])?;
    require(
        a[1].is_string()
            && a[5]
                .as_str()
                .is_some_and(|s| s.chars().count() <= 512 && !s.contains('\0')),
    )?;
    let n = crate::progress_codec::micros(a[3].as_str().ok_or(BAD)?).map_err(|_| BAD)?;
    let (target, quest) = match name {
        "⭐️ Квестовая специализация: опыт" => ("exp", true),
        "🧪⚡️ Супер бустер опыта" => ("exp", false),
        "🧪⚡️ Супербустер прибыли" => ("coins", false),
        _ => return Err(BAD.into()),
    };
    if quest {
        require(a[2].is_null() && a[4].is_null() && (1..=1_000_000_000).contains(&n))?;
    } else {
        let end = clock(&a[2])?;
        require(
            a[2].is_string()
                && end.ends_with('Z') == start.ends_with('Z')
                && n == 10_000_000
                && a[4] == 60,
        )?;
        let span = crate::game::iso_epoch_seconds(&end).ok_or(BAD)?
            - crate::game::iso_epoch_seconds(&start).ok_or(BAD)?;
        require((1..=608400).contains(&span))?;
    }
    Ok(
        json!({"__type__":"game_data.Buff","fields":{"name":name,"start_time":start,"end_time":a[2],"value":n as f64/1e6,"duration_minutes":a[4],"description":a[5],"target_cf":target,"stackable":quest,"buff_type":"positive","source":if quest {Some("Квест")}else{None}}}),
    )
}
pub fn capture_buff(v: &Value, amount: String) -> Result<Value> {
    let mut copy = v.clone();
    let f = &mut copy["fields"];
    for k in ["start_time", "end_time"] {
        if !f[k].is_null() {
            f[k] = json!(clock(&f[k])?);
        }
    }
    let row = json!([
        f["name"],
        f["start_time"],
        f["end_time"],
        amount,
        f["duration_minutes"],
        f["description"]
    ]);
    require(equivalent(&copy, &bonus(&row)?))?;
    Ok(row)
}
// Keep historical deposits separate from the current bank rules. Convert
// monetary fields to integer tenths and store only typed, audited columns.
fn date(v: &Value) -> Result<Value> {
    let day = v.as_str().ok_or(BAD)?;
    require(timestamp(&format!("{day}T00:00:00.000000Z")))?;
    Ok(json!({"__type__":"date","value":day}))
}
fn money(v: &Value) -> Result<Value> {
    let n = v.as_u64().filter(|n| *n <= 10_000_000_000_000).ok_or(BAD)?;
    Ok(if n % 10 == 0 {
        json!(n / 10)
    } else {
        json!(n as f64 / 10.)
    })
}
fn rows(v: &Value) -> Result<&Vec<Value>> {
    v.as_array()
        .filter(|a| a.len() <= 10000)
        .ok_or_else(|| BAD.into())
}
fn tuples(v: &Value, n: usize, convert: impl Fn(&Value) -> Result<Value>) -> Result<Vec<Value>> {
    rows(v)?
        .iter()
        .map(|r| {
            require(r.as_array().map(Vec::len) == Some(n))?;
            convert(r)
        })
        .collect()
}
pub fn bank(v: &Value) -> Result<Value> {
    fields(v, "credit deposits score open")?;
    let c = tuples(&v["credit"], 3, |r| {
        Ok(
            json!({"paid_date":date(&r[0])?,"sum":money(&r[1])?,"interest":money(&r[2])?,"status":"paid","overdue_days":0}),
        )
    })?;
    let h = tuples(&v["deposits"], 4, |r| {
        Ok(
            json!({"returned_date":date(&r[0])?,"sum":money(&r[1])?,"interest":money(&r[2])?,"lost_interest":money(&r[3])?,"status":"early_returned"}),
        )
    })?;
    let a = &v["open"];
    require(
        v["score"].as_u64().is_some_and(|n| n <= 1000)
            && a.as_array().map(Vec::len) == Some(8)
            && a[2].as_u64().is_some_and(|n| (1..=36500).contains(&n))
            && a[3].as_u64().is_some_and(|n| n <= 1000000),
    )?;
    let w = tuples(&a[7], 2, |r| {
        Ok(json!({"date":date(&r[0])?,"amount":money(&r[1])?}))
    })?;
    let d = json!({"__type__":"game_data.Deposit","fields":{"give_date":date(&a[0])?,"deposit_sum":money(&a[1])?,"days_until_return":a[2],"interest_rate_on_deposit":a[3].as_u64().unwrap() as f64/1000.,"interest":money(&a[4])?,"withdrawn_interest":money(&a[5])?,"last_interest_notice_date":date(&a[6])?,"last_interest_withdraw_date":date(&a[6])?,"interest_withdrawals":w,"topups":[],"allow_interest_withdrawal":true}});
    Ok(
        json!({"__type__":"game_data.BankAccount","fields":{"credit":null,"credit_score":v["score"],"overdue_days_total":0,"credit_history":c,"deposit_history":h,"deposit":d}}),
    )
}
// Legacy interest is already net of withdrawals (Deposit.set_interest).
// A closed contract remains immutable alongside subsequent native products.
pub fn settle(saved: &mut Value, at: &str, early: bool) -> Result<i64> {
    bank(saved)?;
    let a = &saved["open"];
    let start = crate::streaks::date_days(a[0].as_str().ok_or(BAD)?).ok_or(BAD)?;
    let end = crate::streaks::date_days(at.get(..10).ok_or(BAD)?).ok_or(BAD)?;
    let matured = end >= start + a[2].as_i64().ok_or(BAD)?;
    require(end >= start && (matured || early))?;
    let amount = a[1].as_i64().ok_or(BAD)?
        + if matured {
            a[4].as_i64().ok_or(BAD)?
        } else {
            0
        };
    saved["closed"] = json!(at);
    Ok(amount)
}

pub fn archived(saved: &Value, mut current: Value) -> Result<Value> {
    let mut original = saved.clone();
    let at = original
        .as_object_mut()
        .ok_or(BAD)?
        .remove("closed")
        .ok_or(BAD)?;
    let time = at.as_str().ok_or(BAD)?;
    require(
        time.len() == 20
            && time.ends_with('Z')
            && timestamp(&format!("{}.000000Z", time.get(..19).ok_or(BAD)?)),
    )?;
    let previous = bank(&original)?;
    let amount = settle(&mut original, time, true)?;
    let f = &mut current["fields"];
    f["credit_score"] = previous["fields"]["credit_score"].clone();
    f["credit_history"] = previous["fields"]["credit_history"].clone();
    let mut history = previous["fields"]["deposit_history"]
        .as_array()
        .ok_or(BAD)?
        .clone();
    let principal = saved["open"][1].as_i64().ok_or(BAD)?;
    history.push(
        json!({"sum":money(&saved["open"][1])?,"interest":money(&json!(amount-principal))?,
        "returned_date":at,"status":"returned","original_deposit":previous["fields"]["deposit"]}),
    );
    history.extend(f["deposit_history"].as_array().ok_or(BAD)?.iter().cloned());
    f["deposit_history"] = json!(history);
    Ok(current)
}

pub fn split_archive(v: &Value, template: &Value) -> Result<Option<(Value, Value)>> {
    let f = &v["fields"];
    let rows = f["deposit_history"].as_array().ok_or(BAD)?;
    let Some(i) = rows
        .iter()
        .position(|r| r.get("original_deposit").is_some())
    else {
        return Ok(None);
    };
    let mut old = v.clone();
    old["fields"]["credit"] = Value::Null;
    old["fields"]["deposit"] = rows[i]["original_deposit"].clone();
    old["fields"]["deposit_history"] = json!(&rows[..i]);
    let mut saved = capture_bank(&old)?;
    saved["closed"] = rows[i]["returned_date"].clone();
    let mut current = v.clone();
    for k in ["credit_score", "credit_history"] {
        current["fields"][k] = template["fields"][k].clone();
    }
    current["fields"]["deposit_history"] = json!(&rows[i + 1..]);
    require(equivalent(v, &archived(&saved, current.clone())?))?;
    Ok(Some((saved, current)))
}

pub fn capture_bank(v: &Value) -> Result<Value> {
    let f = &v["fields"];
    let d = &f["deposit"]["fields"];
    let scale =
        |v: &Value, n: f64| -> Result<u64> { Ok((v.as_f64().ok_or(BAD)? * n).round() as u64) };
    let m = |v: &Value| scale(v, 10.);
    let w = rows(&d["interest_withdrawals"])?
        .iter()
        .map(|r| Ok(json!([r["date"]["value"], m(&r["amount"])?])))
        .collect::<Result<Vec<_>>>()?;
    let c = rows(&f["credit_history"])?
        .iter()
        .map(|r| {
            Ok(json!([
                r["paid_date"]["value"],
                m(&r["sum"])?,
                m(&r["interest"])?
            ]))
        })
        .collect::<Result<Vec<_>>>()?;
    let h = rows(&f["deposit_history"])?
        .iter()
        .map(|r| {
            Ok(json!([
                r["returned_date"]["value"],
                m(&r["sum"])?,
                m(&r["interest"])?,
                m(&r["lost_interest"])?
            ]))
        })
        .collect::<Result<Vec<_>>>()?;
    let out = json!({"credit":c,"deposits":h,"score":f["credit_score"],"open":[d["give_date"]["value"],m(&d["deposit_sum"])?,d["days_until_return"],scale(&d["interest_rate_on_deposit"],1000.)?,m(&d["interest"])?,m(&d["withdrawn_interest"])?,d["last_interest_notice_date"]["value"],w]});
    require(equivalent(v, &bank(&out)?))?;
    Ok(out)
}
fn equivalent(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(a, b)| equivalent(a, b))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, a)| y.get(k).is_some_and(|b| equivalent(a, b)))
        }
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        _ => a == b,
    }
}
pub fn buffs(v: &Value) -> Result<Vec<Value>> {
    rows(v)?.iter().map(bonus).collect()
}
pub fn validate(base: &Value) -> Result<()> {
    let v = &base["legacy"];
    fields(v, "buffs coefficients completed receipts savings")?;
    buffs(&v["buffs"])?;
    if !v["savings"].is_null() {
        if v["savings"].get("closed").is_some() {
            archived(
                &v["savings"],
                crate::game_projection::defaults()["bank_account"].clone(),
            )?;
        } else {
            require(base.get("bank").is_none())?;
            bank(&v["savings"])?;
        }
    }
    require(rows(&v["coefficients"])?.len() == 3)?;
    for c in rows(&v["coefficients"])? {
        require(crate::progress_codec::micros(c.as_str().ok_or(BAD)?).map_err(|_| BAD)? >= 0)?;
    }
    let catalog = crate::game_projection::defaults();
    for k in ["completed", "receipts"] {
        for (id, r) in v[k].as_object().ok_or(BAD)? {
            require(
                catalog["quests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|q| q["fields"]["quest_id"] == id.as_str()),
            )?;
            if k == "receipts" {
                require(r.is_null() || r == true)?;
            } else {
                require(
                    base["active_quests"].get(id).is_none()
                        && r.as_array().map(Vec::len) == Some(2)
                        && r[0].is_string()
                        && r[1].is_string()
                        && clock(&r[0])? <= clock(&r[1])?,
                )?;
            }
        }
    }
    Ok(())
}
