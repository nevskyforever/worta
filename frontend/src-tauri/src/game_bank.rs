//! Portable state for the built-in bank. Only products created with the
//! Desktop rates and terms can be represented. Never discard unknown fields.
use crate::{document_codec::canonical, project_metadata_sync::timestamp};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
type Result<T> = std::result::Result<T, String>;
const INVALID: &str = "invalid_game_payload";
const LIMIT: i64 = 10_000_000_000_000;

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Bank {
    credit: Option<Credit>,
    deposit: Option<Deposit>,
    history: Vec<Return>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Credit {
    opened: String,
    principal: i64,
    days: i64,
    paid: i64,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Deposit {
    opened: String,
    principal: i64,
    days: i64,
    withdraw: bool,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Return {
    at: String,
    principal: i64,
    interest: i64,
}
fn date(s: &str) -> bool {
    s.len() == 20 && s.ends_with('Z') && timestamp(&format!("{}.000000Z", s.trim_end_matches('Z')))
}
fn terms(s: &str, n: i64, days: i64) -> bool {
    date(s) && (1..=LIMIT).contains(&n) && (1..=36500).contains(&days)
}
impl Bank {
    fn empty(&self) -> bool {
        self.credit.is_none() && self.deposit.is_none() && self.history.is_empty()
    }
    fn check(&self) -> Result<()> {
        if self.credit.as_ref().is_some_and(|c| {
            !terms(&c.opened, c.principal, c.days) || !(0..=LIMIT).contains(&c.paid)
        }) || self
            .deposit
            .as_ref()
            .is_some_and(|d| !terms(&d.opened, d.principal, d.days))
            || self.history.len() > 1024
            || self.history.iter().any(|r| {
                !date(&r.at)
                    || !(1..=LIMIT).contains(&r.principal)
                    || !(0..=LIMIT).contains(&r.interest)
            })
        {
            return Err(INVALID.into());
        }
        Ok(())
    }
    fn parse(v: &Value) -> Result<Self> {
        let bank: Bank = serde_json::from_value(v.clone()).map_err(|_| INVALID)?;
        if bank.empty() || serde_json::to_value(&bank).map_err(|_| INVALID)? != *v {
            return Err(INVALID.into());
        }
        bank.check()?;
        Ok(bank)
    }
    fn native(&self, mut template: Value) -> Value {
        let f = &mut template["fields"];
        if let Some(c) = &self.credit {
            f["credit"] = json!({"__type__":"game_data.Credit","fields":{"take_date":c.opened,"credit_sum":c.principal as f64/10.0,"days_until_return":c.days,"interest_rate_on_loan":2.0,"paid_amount":c.paid as f64/10.0,"accrued_penalty":0.0}});
        }
        if let Some(d) = &self.deposit {
            f["deposit"] = json!({"__type__":"game_data.Deposit","fields":{"give_date":d.opened,"deposit_sum":d.principal as f64/10.0,"days_until_return":d.days,"interest_rate_on_deposit":1.0,"allow_interest_withdrawal":d.withdraw,"interest":0.0}});
        }
        f["deposit_history"]=Value::Array(self.history.iter().map(|r|json!({"sum":r.principal as f64/10.0,"interest":r.interest as f64/10.0,"status":"auto_returned","returned_date":r.at})).collect());
        template
    }
}
pub fn validate(v: &Value) -> Result<()> {
    Bank::parse(v).map(|_| ())
}
pub fn restore(v: &Value, template: Value) -> Result<Value> {
    Ok(Bank::parse(v)?.native(template))
}
fn amount(v: &Value) -> Result<i64> {
    let n = (v.as_f64().ok_or(INVALID)? * 10.0).round() as i64;
    if !(0..=LIMIT).contains(&n) {
        return Err(INVALID.into());
    }
    Ok(n)
}
fn text(v: &Value) -> Result<String> {
    Ok(v.as_str().ok_or(INVALID)?.to_string())
}
pub fn project(v: &Value, template: &Value) -> Result<Option<Value>> {
    if v == template {
        return Ok(None);
    }
    let mut bank = Bank::default();
    let f = &v["fields"];
    if !f["credit"].is_null() {
        let c = &f["credit"]["fields"];
        bank.credit = Some(Credit {
            opened: text(&c["take_date"])?,
            principal: amount(&c["credit_sum"])?,
            days: c["days_until_return"].as_i64().ok_or(INVALID)?,
            paid: amount(&c["paid_amount"])?,
        });
    }
    if !f["deposit"].is_null() {
        let d = &f["deposit"]["fields"];
        bank.deposit = Some(Deposit {
            opened: text(&d["give_date"])?,
            principal: amount(&d["deposit_sum"])?,
            days: d["days_until_return"].as_i64().ok_or(INVALID)?,
            withdraw: d["allow_interest_withdrawal"].as_bool().ok_or(INVALID)?,
        });
    }
    for r in f["deposit_history"].as_array().ok_or(INVALID)? {
        bank.history.push(Return {
            at: text(&r["returned_date"])?,
            principal: amount(&r["sum"])?,
            interest: amount(&r["interest"])?,
        });
    }
    bank.check()?;
    if bank.empty() || canonical(&bank.native(template.clone())) != canonical(v) {
        return Err(INVALID.into());
    }
    Ok(Some(json!(bank)))
}
pub fn action(a: &Value) -> Result<()> {
    let op = a["operation"].as_str().ok_or(INVALID)?;
    let n = a["tenths"].as_i64().ok_or(INVALID)?;
    let days = a["days"].as_i64().ok_or(INVALID)?;
    let flag = a["flag"].as_bool().ok_or(INVALID)?;
    let opened = a["at"].as_str().ok_or(INVALID)?;
    if a.as_object().is_none_or(|o| o.len() != 6) || a["kind"] != "bank" || !date(opened) {
        return Err(INVALID.into());
    }
    let ok = match op {
        "deposit" => terms(opened, n, days),
        "credit" => terms(opened, n, days) && !flag,
        "pay" | "top_up" => days == 0 && !flag && (1..=LIMIT).contains(&n),
        "withdraw" => days == 0 && n == 0,
        "repay" | "process" => days == 0 && n == 0 && !flag,
        _ => false,
    };
    if !ok {
        return Err(INVALID.into());
    }
    Ok(())
}
pub fn apply(state: &mut Value, a: &Value) -> Result<i128> {
    action(a)?;
    let mut bank = match state.get("bank") {
        Some(v) => Bank::parse(v)?,
        None => Bank::default(),
    };
    let at = text(&a["at"])?;
    let n = a["tenths"].as_i64().ok_or(INVALID)?;
    let days = a["days"].as_i64().ok_or(INVALID)?;
    let flag = a["flag"] == true;
    let op = a["operation"].as_str().ok_or(INVALID)?;
    let delta = match op {
        "deposit" if bank.deposit.is_none() => {
            bank.deposit = Some(Deposit {
                opened: at,
                principal: n,
                days,
                withdraw: flag,
            });
            -n
        }
        "credit" if bank.credit.is_none() && state["level"].as_i64().unwrap_or(0) >= 3 => {
            bank.credit = Some(Credit {
                opened: at,
                principal: n,
                days,
                paid: 0,
            });
            n
        }
        "pay" => {
            bank.credit.as_mut().ok_or(INVALID)?.paid += n;
            -n
        }
        "top_up" => {
            bank.deposit.as_mut().ok_or(INVALID)?.principal += n;
            -n
        }
        "repay" => {
            let c = bank.credit.take().ok_or(INVALID)?;
            let growth = 1.02_f64.powi(c.days as i32);
            let principal = c.principal as f64 / 10.0;
            let daily = (principal * 0.02 * growth / (growth - 1.0) * 10.0).round() / 10.0;
            let interest = ((daily * c.days as f64 - principal) * 10.0).round() as i64;
            c.paid - c.principal - interest
        }
        "process" | "withdraw" => {
            let d = bank.deposit.take().ok_or(INVALID)?;
            let matured = crate::game::iso_epoch_seconds(&at).ok_or(INVALID)?
                >= crate::game::iso_epoch_seconds(&d.opened).ok_or(INVALID)? + d.days * 86400;
            if !matured && !flag {
                return Err(INVALID.into());
            }
            if op == "process" {
                let interest =
                    (d.principal as f64 / 10.0 * (1.01_f64.powi(d.days as i32) - 1.0) * 10.0)
                        .round();
                if interest > LIMIT as f64 {
                    return Err(INVALID.into());
                }
                bank.history.push(Return {
                    at,
                    principal: d.principal,
                    interest: interest as i64,
                });
                d.principal + interest as i64
            } else {
                d.principal
            }
        }
        _ => return Err(INVALID.into()),
    };
    bank.check()?;
    if bank.empty() {
        state.as_object_mut().ok_or(INVALID)?.remove("bank");
    } else {
        state["bank"] = json!(bank);
    }
    Ok(delta as i128 * 100000)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn event(operation: &str, tenths: i64, days: i64) -> Value {
        json!({"kind":"bank","operation":operation,"tenths":tenths,"days":days,"flag":false,"at":"2026-12-01T10:00:00Z"})
    }
    #[test]
    fn game_bank_settles_mature_deposits_once_and_preserves_receipts() {
        let mut state = json!({"level":1});
        assert_eq!(
            apply(&mut state, &event("deposit", 1000, 7)).unwrap(),
            -100_000_000
        );
        let mut settle = event("process", 0, 0);
        assert!(apply(&mut state, &settle).is_err());
        settle["at"] = json!("2026-12-08T10:00:00Z");
        assert_eq!(apply(&mut state, &settle).unwrap(), 107_200_000);
        assert!(apply(&mut state, &settle).is_err());
        let template = crate::game_projection::defaults()["bank_account"].clone();
        let mut restored = restore(&state["bank"], template.clone()).unwrap();
        assert_eq!(
            project(&restored, &template).unwrap().unwrap(),
            state["bank"]
        );
        restored["fields"]["credit_score"] = json!(999);
        assert!(project(&restored, &template).is_err());
    }
    #[test]
    fn game_bank_credit_matches_two_day_native_interest_and_partial_payment() {
        let mut state = json!({"level":2});
        let credit = event("credit", 1000, 2);
        assert!(apply(&mut state, &credit).is_err());
        state["level"] = json!(3);
        assert_eq!(apply(&mut state, &credit).unwrap(), 100_000_000);
        assert!(apply(&mut state, &credit).is_err());
        assert_eq!(
            apply(&mut state, &event("pay", 500, 0)).unwrap(),
            -50_000_000
        );
        assert_eq!(
            apply(&mut state, &event("repay", 0, 0)).unwrap(),
            -53_000_000
        );
        assert!(state.get("bank").is_none());
    }
}
