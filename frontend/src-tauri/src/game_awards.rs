//! Personal rewards use the same name-keyed inventory and tenth-coin rounding as game.rs.
use serde_json::{json, Value};
use std::collections::BTreeMap;
type Result<T> = std::result::Result<T, String>;
const INVALID: &str = "invalid_game_payload";

fn fields(v: &Value, keys: &[&str]) -> Result<()> {
    if !v
        .as_object()
        .is_some_and(|o| o.len() == keys.len() && keys.iter().all(|k| o.contains_key(*k)))
    {
        return Err(INVALID.into());
    }
    Ok(())
}
fn name(v: &Value) -> Result<&str> {
    v.as_str()
        .filter(|s| !s.trim().is_empty() && s.chars().count() <= 200 && !s.contains('\0'))
        .ok_or(INVALID.into())
}
fn item(v: &Value) -> Result<()> {
    fields(v, &["id", "name", "tenths", "inflation"])?;
    name(&v["name"])?;
    name(&v["id"])?;
    if !v["inflation"].is_boolean()
        || !v["tenths"]
            .as_u64()
            .is_some_and(|n| n <= 10_000_000_000_000)
    {
        return Err(INVALID.into());
    }
    Ok(())
}
pub fn validate(v: &Value) -> Result<()> {
    fields(v, &["items", "inventory"])?;
    let items = v["items"].as_array().ok_or(INVALID)?;
    let counts = v["inventory"].as_array().ok_or(INVALID)?;
    if items.len() > 512 || counts.len() > 1024 || items.is_empty() && counts.is_empty() {
        return Err(INVALID.into());
    }
    let mut ids = std::collections::HashSet::new();
    for row in items {
        item(row)?;
        if !ids.insert(name(&row["id"])?) {
            return Err(INVALID.into());
        }
    }
    let mut last = "";
    for row in counts {
        fields(row, &["name", "count"])?;
        let key = name(&row["name"])?;
        if key <= last || !row["count"].as_u64().is_some_and(|n| n <= 1_000_000) {
            return Err(INVALID.into());
        }
        last = key;
    }
    Ok(())
}
pub fn action(a: &Value) -> Result<()> {
    match a["operation"].as_str() {
        Some("create" | "update") => {
            fields(a, &["kind", "operation", "item"])?;
            item(&a["item"])?;
        }
        Some("delete") => {
            fields(a, &["kind", "operation", "id"])?;
            name(&a["id"])?;
        }
        Some("buy" | "sell" | "use") => {
            fields(a, &["kind", "operation", "id", "count"])?;
            name(&a["id"])?;
            if !a["count"]
                .as_i64()
                .is_some_and(|n| (1..=10000).contains(&n))
            {
                return Err(INVALID.into());
            }
        }
        _ => return Err(INVALID.into()),
    }
    Ok(())
}
fn native(row: &Value) -> Result<Value> {
    Ok(
        json!({"__type__":"game_data.Item","fields":{"award_id":row["id"],"name":row["name"],"_price":row["tenths"].as_u64().ok_or(INVALID)? as f64/10.0,"apply_inflation":row["inflation"],"description":"Кастомная награда без эффекта","available_in_shop":true,"sellable":true,"item_type":"Награды"}}),
    )
}
pub fn project(awards: &Value, stock: &Value) -> Result<Option<Value>> {
    let mut items = Vec::new();
    for original in awards.as_array().ok_or(INVALID)? {
        let mut normalized = original.clone();
        if let Some(f) = normalized["fields"].as_object_mut() {
            for (key, default) in [
                ("count", json!(0)),
                ("level", json!(1)),
                ("buff", Value::Null),
                ("buffs", json!([])),
                ("credit_allowed", json!(true)),
                ("maximum_quantity_in_stock", Value::Null),
            ] {
                if f.get(key) == Some(&default) {
                    f.remove(key);
                }
            }
            f.entry("apply_inflation").or_insert(json!(false));
        }
        let v = &normalized;
        let f = &v["fields"];
        let price = f["_price"].as_f64().ok_or(INVALID)?;
        let row = json!({"id":f["award_id"],"name":f["name"],"tenths":(price*10.0).round() as u64,"inflation":f["apply_inflation"]});
        // Never silently strip additional legacy fields or reduce stored precision.
        if crate::document_codec::canonical(&native(&row)?) != crate::document_codec::canonical(v) {
            return Err("game_legacy_extension_unsupported".into());
        }
        items.push(row);
    }
    let mut inventory: Vec<_> = stock
        .as_object()
        .ok_or(INVALID)?
        .iter()
        .map(|(name, count)| json!({"name":name,"count":count}))
        .collect();
    if items.is_empty() && inventory.is_empty() {
        return Ok(None);
    }
    inventory.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    let output = json!({"items":items,"inventory":inventory});
    validate(&output)?;
    Ok(Some(output))
}
pub fn restore(v: &Value) -> Result<(Value, Value)> {
    validate(v)?;
    let items = v["items"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .map(native)
        .collect::<Result<Vec<_>>>()?;
    let mut stock = BTreeMap::new();
    for row in v["inventory"].as_array().ok_or(INVALID)? {
        stock.insert(name(&row["name"])?, row["count"].clone());
    }
    Ok((json!(items), json!(stock)))
}
pub fn next_id(items: &[Value]) -> String {
    let mut n = items.len() + 1;
    loop {
        let id = format!("custom-{n}");
        if !items
            .iter()
            .any(|row| row["id"] == id || row["fields"]["award_id"] == id)
        {
            return id;
        }
        n += 1;
    }
}
pub fn apply(state: &mut Value, a: &Value) -> Result<i128> {
    action(a)?;
    let level = state["level"].as_u64().ok_or(INVALID)?;
    let awards = state
        .as_object_mut()
        .ok_or(INVALID)?
        .entry("awards")
        .or_insert_with(|| json!({"items":[],"inventory":[]}));
    let items = awards["items"].as_array_mut().ok_or(INVALID)?;
    let op = a["operation"].as_str().ok_or(INVALID)?;
    let id = if a.get("item").is_some() {
        &a["item"]["id"]
    } else {
        &a["id"]
    };
    let index = items.iter().position(|v| v["id"] == *id);
    let mut delta = 0;
    if op == "create" {
        if index.is_some() || *id != next_id(items) {
            return Err(INVALID.into());
        }
        items.push(a["item"].clone());
    } else {
        let i = index.ok_or(INVALID)?;
        match op {
            "update" => items[i] = a["item"].clone(),
            "delete" => {
                items.remove(i);
            }
            _ => {
                let row = &items[i];
                let mult = if row["inflation"] == true {
                    1.0 + (level - 1) as f64 * 0.15
                } else {
                    1.0
                };
                let price = (row["tenths"].as_u64().ok_or(INVALID)? as f64 / 10.0 * mult * 10.0)
                    .round()
                    / 10.0;
                let n = a["count"].as_i64().ok_or(INVALID)?;
                delta = match op {
                    "buy" => -((price * n as f64 * 10.0).round() as i128) * 100000,
                    "sell" => (price * 0.75 * n as f64 * 10.0).round() as i128 * 100000,
                    _ => 0,
                };
            }
        }
    }
    if matches!(op, "create" | "buy" | "sell" | "use") {
        let key = items[index.unwrap_or(items.len() - 1)]["name"].clone();
        let counts = awards["inventory"].as_array_mut().ok_or(INVALID)?;
        let pos = counts
            .binary_search_by(|row| row["name"].as_str().cmp(&key.as_str()))
            .unwrap_or_else(|i| {
                counts.insert(i, json!({"name":key,"count":0}));
                i
            });
        let old = counts[pos]["count"].as_i64().ok_or(INVALID)?;
        let n = a["count"].as_i64().unwrap_or(0);
        counts[pos]["count"] = json!(old + if op == "buy" { n } else { -n });
    }
    if awards["items"] == json!([]) && awards["inventory"] == json!([]) {
        state.as_object_mut().ok_or(INVALID)?.remove("awards");
    } else {
        validate(awards)?;
    }
    Ok(delta)
}
