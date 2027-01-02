//! Local domain-event capture. Remote Progress never calls this writer.
use crate::{
    document_codec::canonical, game_codec, game_migration, game_projection, game_sync,
    progress_codec, project_metadata_sync as metadata,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
type Result<T> = std::result::Result<T, String>;
fn sql(_: rusqlite::Error) -> String {
    "game_storage_error".into()
}
fn scope(db: &Connection, p: &str) -> Result<Option<metadata::MetadataScope>> {
    db.query_row("SELECT b.account_id,a.canonical_user_id,s.device_id FROM cloud_sync_project_bindings b JOIN cloud_account_bindings a ON a.local_account_id=b.account_id JOIN cloud_sync_state s ON s.account_id=b.account_id WHERE b.project_id=?1",[p],|r|Ok(metadata::MetadataScope{account_id:r.get(0)?,canonical_user_id:r.get(1)?,device_id:r.get(2)?})).optional().map_err(sql)
}
/// A local completion may precede its metadata self echo. Freeze the exact
/// already-queued structural action; readers still require its authenticated
/// receipt before applying Game. No mutable status alone authorizes a reward.
fn completion_header(
    db: &Connection,
    scope: &metadata::MetadataScope,
    p: &str,
    s: Option<&str>,
    id: &str,
    parents: &[String],
    now: &str,
) -> Result<Value> {
    let a = &scope.account_id;
    let view =
        metadata::authority_view(db, a, p).map_err(|_| "game_project_authority_unresolved")?;
    let metadata_id = if view.state == "active" {
        view.head_event_id
            .ok_or("game_project_authority_unresolved")?
    } else if view.state == "resolution_pending" && view.branches.len() == 1 && s.is_none() {
        let pending = view
            .pending_event_id
            .ok_or("game_project_authority_unresolved")?;
        let valid:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM cloud_sync_metadata_events e JOIN cloud_sync_outbox o USING(account_id,event_id) JOIN cloud_sync_metadata_decisions d USING(account_id,event_id) WHERE e.account_id=?1 AND e.event_id=?2 AND e.project_id=?3 AND e.device_id=?4 AND e.operation='update' AND e.state IN ('unsealed','sealed','accepted') AND d.state='pending' AND d.kind='edit' AND e.payload_json=d.proposed_json AND json_extract(e.payload_json,'$.status')='завершен' AND e.parent_event_ids_json=?5 AND o.entity_type='project_metadata' AND o.operation='upsert')",params![a,pending,p,scope.device_id,canonical(&json!([view.branches[0].event_id]))],|r|r.get(0)).map_err(sql)?;
        if !valid
            || view
                .local
                .as_ref()
                .is_none_or(|v| v["status"] != "завершен")
        {
            return Err("game_project_authority_unresolved".into());
        }
        pending
    } else {
        return Err("game_project_authority_unresolved".into());
    };
    let mut refs = Vec::new();
    if let Some(s) = s {
        let mut q=db.prepare("SELECT event_id FROM cloud_sync_structural_tips WHERE account_id=?1 AND project_id=?2 AND entity_type='stage' AND entity_id=?3 ORDER BY event_id").map_err(sql)?;
        refs = q
            .query_map(params![a, p, s], |r| r.get::<_, String>(0))
            .map_err(sql)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql)?;
        crate::stage_sync::content_reference_ready(db, a, p, s, &refs)
            .map_err(|_| "game_stage_authority_unresolved")?;
        let mut q=db.prepare("SELECT e.canonical_frame FROM cloud_sync_structural_events e JOIN cloud_sync_outbox o USING(account_id,event_id) WHERE e.account_id=?1 AND e.project_id=?2 AND e.entity_type='stage' AND e.entity_id=?3 AND e.state IN ('unsealed','sealed') AND o.device_id=?4 LIMIT 2").map_err(sql)?;
        let pending = q
            .query_map(params![a, p, s, scope.device_id], |r| {
                r.get::<_, Vec<u8>>(0)
            })
            .map_err(sql)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql)?;
        if pending.len() > 1 {
            return Err("game_stage_authority_unresolved".into());
        }
        if let Some(frame) = pending.first() {
            let e =
                crate::stage_sync::unframe(frame).map_err(|_| "game_stage_authority_unresolved")?;
            if e.header.operation != "update"
                || e.header.parent_event_ids != refs
                || e.stage["status"] != "завершен"
                || e.header.account_id != scope.canonical_user_id
            {
                return Err("game_stage_authority_unresolved".into());
            }
            refs = vec![e.header.event_id];
        }
    }
    let boot:String=db.query_row("SELECT bootstrap_id FROM cloud_sync_project_bootstraps WHERE account_id=?1 AND project_id=?2",params![a,p],|r|r.get(0)).map_err(|_|"game_project_authority_unresolved")?;
    let bound:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM cloud_sync_project_bindings WHERE account_id=?1 AND project_id=?2)",params![a,p],|r|r.get(0)).map_err(sql)?;
    if !bound {
        return Err("game_scope_mismatch".into());
    }
    let mut h = game_migration::header(db, scope, None, None, id, parents, "native-game-v1", now)?;
    let o = h.as_object_mut().ok_or("invalid_game_payload")?;
    o.remove("entity_type");
    o.insert("scope".into(), json!("project"));
    o.insert("project_id".into(), json!(p));
    o.insert("stage_id".into(), json!(s));
    o.insert("metadata_event_id".into(), json!(metadata_id));
    o.insert("bootstrap_id".into(), json!(boot));
    o.insert("stage_event_ids".into(), json!(refs));
    o.insert(
        "entity_id".into(),
        json!(s
            .map(|s| format!("game:stage:{s}:{id}"))
            .unwrap_or_else(|| format!("game:project:{id}"))),
    );
    Ok(h)
}
fn capture_growth(
    db: &Connection,
    scope: &metadata::MetadataScope,
    source: &Value,
    credit: &Value,
    level: u64,
    before: &Value,
    original_payload: &str,
    now: &str,
) -> Result<Option<Value>> {
    let parents = game_sync::tips(db, &scope.account_id, "account")?;
    if parents.len() != 1 {
        return Err("game_noncommutative_conflict".into());
    }
    let base = game_sync::rebuild_chain(db, &scope.account_id, "account", &parents[0])?;
    if base != game_projection::account_base(before)? {
        return Err("game_legacy_local_conflict".into());
    }
    let Some((after, reward)) =
        game_sync::growth_effect(db, &scope.account_id, source, &base, Some((credit, level)))?
    else {
        return Ok(None);
    };
    let day = source["action"]["fact"]["writing_day"].clone();
    let refs = json!([source["header"]["event_id"]]);
    let id = game_sync::stable_action_id(
        &scope.canonical_user_id,
        "global_streak",
        &json!([day, refs]),
    );
    let e = json!({"version":credit["version"],"header":game_migration::header(db,scope,None,None,&id,&parents,"native-game-v1",now)?,"action":{"kind":"global_streak","writing_day":day,"project_action_ids":refs,"before":base["global_streak"],"after":after,"reward":reward}});
    game_sync::preserve(db, &scope.account_id, &e, "unsealed")?;
    let next = game_sync::rebuild_chain(db, &scope.account_id, "account", &id)?;
    let mut out = game_projection::materialize_account(before, &next)?;
    let bonus = crate::game::ProgressReward {
        kind: if after["history"].as_array().is_some_and(|v| v.len() == 1) {
            "global_streak_started"
        } else {
            "global_streak_continued"
        },
        coins: reward["coins"]
            .as_str()
            .and_then(|v| v.parse().ok())
            .ok_or("invalid_game_payload")?,
        experience: reward["experience"]
            .as_str()
            .and_then(|v| v.parse().ok())
            .ok_or("invalid_game_payload")?,
    };
    if source["action"]["rewards_enabled"] != false && (bonus.coins > 0. || bonus.experience > 0.) {
        crate::game::append_progress_notifications(&mut out, &id, &[bonus], now)
            .map_err(|e| e.to_string())?;
    }
    db.execute(
        "DELETE FROM cloud_game_tips WHERE account_id=?1 AND owner_key='account'",
        [&scope.account_id],
    )
    .map_err(sql)?;
    db.execute(
        "INSERT INTO cloud_game_tips VALUES(?1,'account',?2)",
        params![scope.account_id, id],
    )
    .map_err(sql)?;
    db.execute("UPDATE cloud_game_projection SET head_event_id=?1,snapshot_json=?2,generation=?3 WHERE account_id=?4 AND owner_key='account'",params![id,canonical(&next),e["header"]["revision"].as_i64(),scope.account_id]).map_err(sql)?;
    // Reward and streak are separate ledger events but the consumer writes
    // game_state only once. The guard must match the actual pre-reward row.
    db.execute("INSERT INTO cloud_game_write_intents(account_id,event_id,payload_json,prior_payload_json) VALUES(?1,?2,?3,?4)",params![scope.account_id,id,out.to_string(),original_payload]).map_err(sql)?;
    Ok(Some(out))
}

/// Standalone account action; the parent Game chain is the source of truth.
/// Caller commits the returned compatibility state in the same transaction.
pub fn capture_loss(
    db: &Connection,
    before: &Value,
    day: &str,
    now: &str,
) -> Result<Option<Value>> {
    capture_streak_change(db, before, day, now, CalendarChange::Loss)
}
pub fn capture_global_freeze(
    db: &Connection,
    before: &Value,
    day: &str,
    now: &str,
) -> Result<Option<Value>> {
    capture_streak_change(db, before, day, now, CalendarChange::GlobalFreeze)
}
pub(crate) enum CalendarChange<'a> {
    Loss,
    GlobalFreeze,
    LocalActivity {
        rewards: bool,
        offset: i64,
    },
    Project {
        project: &'a str,
        targets: &'a [Value],
        frozen: bool,
    },
}

pub(crate) fn capture_streak_change(
    db: &Connection,
    before: &Value,
    day: &str,
    now: &str,
    change: CalendarChange<'_>,
) -> Result<Option<Value>> {
    let mut q = db.prepare("SELECT m.account_id,b.canonical_user_id,s.device_id,m.lifecycle FROM cloud_game_migrations m JOIN cloud_account_bindings b ON b.local_account_id=m.account_id JOIN cloud_sync_state s ON s.account_id=m.account_id WHERE m.owner_key='account' LIMIT 2").map_err(sql)?;
    let scopes = q
        .query_map([], |r| {
            Ok((
                metadata::MetadataScope {
                    account_id: r.get(0)?,
                    canonical_user_id: r.get(1)?,
                    device_id: r.get(2)?,
                },
                r.get::<_, String>(3)?,
            ))
        })
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
    if scopes.is_empty() {
        return Ok(None);
    }
    if scopes.len() != 1 || scopes[0].1 != "active" {
        return Err("game_noncommutative_conflict".into());
    }
    let scope = &scopes[0].0;
    metadata::assert_runtime_scope(
        db,
        &scope.account_id,
        &scope.canonical_user_id,
        &scope.device_id,
    )
    .map_err(|_| "game_scope_mismatch")?;
    let base = game_projection::account_base(before)?;
    let parents = game_sync::tips(db, &scope.account_id, "account")?;
    if parents.len() != 1 {
        return Err("game_noncommutative_conflict".into());
    }
    let proven = game_sync::rebuild_chain(db, &scope.account_id, "account", &parents[0])?;
    if proven != base {
        return Err("game_legacy_local_conflict".into());
    }
    let count = base["inventory"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|v| v["category"] == "Предметы" && v["item_id"] == "Заморозка")
        .and_then(|v| v["count"].as_u64())
        .unwrap_or(0);
    let event = if let CalendarChange::Project {
        project,
        targets,
        frozen,
    } = change
    {
        let kind = if frozen { "auto_freeze" } else { "planned_day" };
        let id = game_sync::stable_action_id(
            &scope.canonical_user_id,
            kind,
            &json!([parents[0], day, project, targets]),
        );
        let mut action =
            json!({"kind":kind,"writing_day":day,"project_id":project,"targets":targets});
        if frozen {
            if count == 0 {
                return Err("game_invalid_rule".into());
            }
            action["before_count"] = json!(count);
            action["after_count"] = json!(count - 1);
        }
        json!({"version":22,"header":game_migration::header(db,scope,None,None,&id,&parents,"native-game-v1",now)?,"action":action})
    } else if let CalendarChange::LocalActivity {
        rewards, offset, ..
    } = change
    {
        let id =
            game_sync::local_day_id(&scope.canonical_user_id, &scope.device_id, &parents[0], day);
        json!({"version":25,"header":game_migration::header(db,scope,None,None,&id,&parents,"native-game-v1",now)?,
            "action":{"kind":"local_activity_day","writing_day":day,
                      "rewards_enabled":rewards, "utc_offset_minutes":offset}})
    } else if matches!(change, CalendarChange::GlobalFreeze) {
        if count == 0 {
            return Err("game_invalid_rule".into());
        }
        let after = game_codec::global_freeze_after(&base["global_streak"], day)?;
        let id = game_sync::stable_action_id(
            &scope.canonical_user_id,
            "global_freeze",
            &json!([day, base["global_streak"], count]),
        );
        json!({"version":1,"header":game_migration::header(db,scope,None,None,&id,&parents,"native-game-v1",now)?,"action":{"kind":"freeze","writing_day":day,"project_id":null,"project_action_id":null,"before_count":count,"after_count":count-1,"before":base["global_streak"],"after":after}})
    } else {
        let after = game_codec::loss_after(&base["global_streak"], day)?;
        let id = game_sync::loss_id(&scope.canonical_user_id, &base["global_streak"]);
        json!({"version":2,"header":game_migration::header(db,scope,None,None,&id,&parents,"native-game-v1",now)?,"action":{"kind":"global_streak","writing_day":day,"project_action_ids":[],"before":base["global_streak"],"after":after,"reward":{"coins":"0.000000","experience":"0.000000"}}})
    };
    let id = event["header"]["event_id"]
        .as_str()
        .ok_or("invalid_game_payload")?
        .to_string();
    // Validate before retaining anything. No optimistic state can outrun replay.
    let next = game_sync::transition(
        &event,
        &std::collections::BTreeMap::from([(parents[0].clone(), proven)]),
    )?;
    if matches!(change, CalendarChange::Project { .. }) {
        game_sync::validate_calendar_day(db, &scope.account_id, &event, true)?;
    }
    let mut out = game_projection::materialize_account(before, &next)?;
    if matches!(change, CalendarChange::LocalActivity { .. }) {
        let length = next["global_streak"]["history"]
            .as_array()
            .ok_or("invalid_game_payload")?
            .len();
        if let Some(bonus) = game_sync::local_day_reward(&base, &event, length)? {
            crate::game::append_progress_notifications(&mut out, &id, &[bonus], now)
                .map_err(|e| e.to_string())?;
        }
    }
    if matches!(change, CalendarChange::Loss) {
        out["gamer"]["last_health_recovery_at"] = json!({"__type__":"datetime","value":now});
        crate::game::append_loss_notifications(before, &mut out, &id, now, day)?;
    }
    game_sync::preserve(db, &scope.account_id, &event, "unsealed")?;
    if game_sync::rebuild_chain(db, &scope.account_id, "account", &id)? != next {
        return Err("game_invalid_rule".into());
    }
    db.execute(
        "DELETE FROM cloud_game_tips WHERE account_id=?1 AND owner_key='account'",
        [&scope.account_id],
    )
    .map_err(sql)?;
    db.execute(
        "INSERT INTO cloud_game_tips VALUES(?1,'account',?2)",
        params![scope.account_id, id],
    )
    .map_err(sql)?;
    db.execute("UPDATE cloud_game_projection SET head_event_id=?1,snapshot_json=?2,generation=?3 WHERE account_id=?4 AND owner_key='account'",params![id,canonical(&next),event["header"]["revision"].as_i64(),scope.account_id]).map_err(sql)?;
    db.execute("INSERT INTO cloud_game_write_intents(account_id,event_id,payload_json,prior_payload_json) VALUES(?1,?2,?3,?4)",params![scope.account_id,id,out.to_string(),before.to_string()]).map_err(sql)?;
    Ok(Some(out))
}

#[derive(Clone)]
pub struct InventoryIntent {
    pub operation: String,
    pub category: String,
    pub item_id: String,
    pub count: i64,
}
pub enum AccountIntent {
    Award {
        operation: String,
        id: String,
        count: i64,
    },
    Creative,
    ChallengeFocus,
    Daily,
    Specialization(bool),
    Session(&'static str),
    Weekly,
    Bank {
        operation: &'static str,
        amount: f64,
        days: i64,
        flag: bool,
        at: String,
    },
    Quest {
        id: String,
        start: bool,
    },
    CreativeSurge,
    Inventory(InventoryIntent),
    Skill {
        skill_id: String,
        points: i64,
    },
}

pub fn capture_account_action(
    db: &Connection,
    intent: &AccountIntent,
    before_raw: &str,
    after: &Value,
    result: Option<&Value>,
    now: &str,
) -> Result<bool> {
    if matches!(
        intent,
        AccountIntent::Bank {
            operation: "process",
            ..
        }
    ) && result.is_none()
    {
        return Ok(false);
    }
    if matches!(intent, AccountIntent::Inventory(item)
        if !(matches!(item.operation.as_str(), "buy" | "sell")
            || (item.operation == "use" && item.category == "Предметы" && matches!(item.item_id.as_str(), "Лотерейный билет" | "Жетон новой цели"))
            || (item.operation == "use" && item.category=="Зелья" && crate::game::timed_buff(&item.item_id,now).is_some())
            || (item.operation == "use" && item.category == "Предметы"
                && crate::game::equipment_effect(&item.item_id).is_some())
            || (item.operation == "use" && item.category == "Зелья"
                && game_sync::consumable_effect(&item.item_id, 0).is_some())))
    {
        return Ok(false);
    }
    let mut q=db.prepare("SELECT m.account_id,b.canonical_user_id,s.device_id FROM cloud_game_migrations m JOIN cloud_account_bindings b ON b.local_account_id=m.account_id JOIN cloud_sync_state s ON s.account_id=m.account_id WHERE m.owner_key='account' AND m.lifecycle='active' LIMIT 2").map_err(sql)?;
    let scopes = q
        .query_map([], |r| {
            Ok(metadata::MetadataScope {
                account_id: r.get(0)?,
                canonical_user_id: r.get(1)?,
                device_id: r.get(2)?,
            })
        })
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
    if scopes.len() != 1 {
        return Ok(false);
    }
    let scope = &scopes[0];
    let a = &scope.account_id;
    db.execute_batch("SAVEPOINT game_account_writer")
        .map_err(sql)?;
    let outcome = (|| -> Result<()> {
        let before: Value =
            serde_json::from_str(before_raw).map_err(|_| "game_unsupported_local_mutation")?;
        let base = game_projection::account_base(&before)
            .map_err(|_| "game_unsupported_local_mutation")?;
        let raw:String=db.query_row("SELECT snapshot_json FROM cloud_game_projection WHERE account_id=?1 AND owner_key='account'",[a],|r|r.get(0)).map_err(sql)?;
        if serde_json::from_str::<Value>(&raw).map_err(|_| "invalid_game_payload")? != base {
            return Err("game_legacy_local_conflict".into());
        }
        let next =
            game_projection::account_base(after).map_err(|_| "game_unsupported_local_mutation")?;
        let parents = game_sync::tips(db, a, "account")?;
        if parents.len() != 1 {
            return Err("game_noncommutative_conflict".into());
        }
        let id = metadata::new_event_id().map_err(|_| "game_storage_error")?;
        let header =
            game_migration::header(db, scope, None, None, &id, &parents, "native-game-v1", now)?;
        let e = match intent {
            AccountIntent::Creative => {
                let row = next["ideas"]
                    .as_array()
                    .and_then(|a| a.last())
                    .ok_or("invalid_game_payload")?;
                json!({"version":14,"header":header,"action":{"kind":"creative","choice":row["choice"],
                    "success":row["success"],"resolved_at":row["resolved_at"]}})
            }
            AccountIntent::ChallengeFocus => {
                json!({"version":13,"header":header,"action":{"kind":"challenge_focus"}})
            }
            AccountIntent::Daily => {
                json!({"version":13,"header":header,"action":{"kind":"daily","id":next["daily"]["current"]["option_id"]}})
            }
            AccountIntent::Specialization(activate) => {
                let s = &next["specialty"];
                let id = s["selected"].as_str().ok_or("invalid_game_payload")?;
                let at = if *activate {
                    &s["activated"][id]
                } else {
                    &s["changed"]
                };
                json!({"version":12,"header":header,"action":{"kind":"specialization","id":id,"activate":activate,"at":at}})
            }
            AccountIntent::Session(kind) => {
                let action = match *kind {
                    "session_start" => json!({"kind":kind,"session":next["sessions"]["active"]}),
                    "session_finish" => {
                        json!({"kind":kind,"at":next["sessions"]["history"].as_array()
                        .and_then(|rows|rows.last()).ok_or("invalid_game_payload")?["finished_at"]})
                    }
                    _ => json!({"kind":kind}),
                };
                json!({"version":11,"header":header,"action":action})
            }
            AccountIntent::Weekly => json!({
                "version":10,"header":header,"action":{"kind":"weekly","key":next["weekly"]["key"],"week_start":next["weekly"]["week_start"]}
            }),
            AccountIntent::Bank {
                operation,
                amount,
                days,
                flag,
                at,
            } => json!({
                "version":if !base["legacy"]["savings"].is_null() && base["legacy"]["savings"].get("closed").is_none(){19}else{9},"header":header,"action":{"kind":"bank","operation":operation,"tenths":(amount*10.0).round() as i64,"days":days,"flag":flag,"at":at}
            }),
            AccountIntent::Quest { id, start } => json!({
                "version":8,"header":header,"action":{"kind":"quest","id":id,"start":start,"started_at":next["active_quests"][id.as_str()]}
            }),
            AccountIntent::Award {
                operation,
                id,
                count,
            } => {
                let mut action = json!({"kind":"award","operation":operation});
                if matches!(operation.as_str(), "create" | "update") {
                    let items = next["awards"]["items"]
                        .as_array()
                        .ok_or("game_invalid_rule")?;
                    let item = if operation == "create" {
                        items.last()
                    } else {
                        items.iter().find(|row| row["id"] == id.as_str())
                    };
                    action["item"] = item.ok_or("game_invalid_rule")?.clone();
                } else {
                    action["id"] = json!(id);
                    if operation != "delete" {
                        action["count"] = json!(count);
                    }
                }
                json!({"version":7,"header":header,"action":action})
            }
            AccountIntent::CreativeSurge => json!({
                "version":6,"header":header,"action":{"kind":"creative_surge","before_inspiration":base["inspiration"]}
            }),
            AccountIntent::Skill { skill_id, points } => json!({
                "version":3,"header":header,"action":{"kind":"skill","skill_id":skill_id,
                "points":points,"before_available":base["available_skill_points"]}
            }),
            AccountIntent::Inventory(intent) => {
                let count = |v: &Value| {
                    v["inventory"]
                        .as_array()
                        .and_then(|rows| {
                            rows.iter().find(|row| {
                                row["category"] == intent.category
                                    && row["item_id"] == intent.item_id
                            })
                        })
                        .and_then(|v| v["count"].as_i64())
                        .unwrap_or(0)
                };
                let details = result.ok_or("game_invalid_rule")?;
                if details["category"] != intent.category
                    || details["item_key"] != intent.item_id
                    || details["count"].as_i64() != Some(intent.count)
                {
                    return Err("game_invalid_rule".into());
                }
                let consume = intent.operation == "use";
                let price = if consume {
                    0.0
                } else {
                    details["unit_price"].as_f64().ok_or("game_invalid_rule")?
                };
                let price = progress_codec::micros(&format!("{price:.6}"))
                    .map_err(|_| "game_invalid_rule")?;
                let delta =
                    progress_codec::micros(next["coins"].as_str().ok_or("game_invalid_rule")?)
                        .map_err(|_| "game_invalid_rule")?
                        - progress_codec::micros(
                            base["coins"].as_str().ok_or("game_invalid_rule")?,
                        )
                        .map_err(|_| "game_invalid_rule")?;
                let mut event = json!({"version":if consume && intent.category=="Предметы" {15} else if consume { 4 } else { 1 },"header":header,"action":{"kind":"inventory","operation":intent.operation,"category":intent.category,"item_id":intent.item_id,"count":intent.count,"unit_price":progress_codec::decimal(price),"before_count":count(&base),"after_count":count(&next),"coins_delta":progress_codec::decimal(delta)}});
                if consume && intent.item_id == "Жетон новой цели" {
                    event["version"] = json!(17);
                } else if consume && details.get("lottery_draws").is_some() {
                    event["version"] = json!(16);
                    event["action"]["result"] = details["lottery_draws"].clone();
                } else if consume && crate::game::timed_buff(&intent.item_id, now).is_some() {
                    event["version"] = json!(16);
                    event["action"]["result"] = next["item_effects"]["potions"]
                        .as_array()
                        .and_then(|a| a.last())
                        .ok_or("invalid_game_payload")?[1]
                        .clone();
                }
                event
            }
        };
        game_sync::preserve(db, a, &e, "unsealed")?;
        let snapshot = game_sync::rebuild_chain(db, a, "account", &id)?;
        if snapshot != next {
            return Err("game_unsupported_local_mutation".into());
        }
        db.execute(
            "DELETE FROM cloud_game_tips WHERE account_id=?1 AND owner_key='account'",
            [a],
        )
        .map_err(sql)?;
        db.execute(
            "INSERT INTO cloud_game_tips VALUES(?1,'account',?2)",
            params![a, id],
        )
        .map_err(sql)?;
        db.execute("UPDATE cloud_game_projection SET head_event_id=?1,snapshot_json=?2,generation=?3 WHERE account_id=?4 AND owner_key='account'",params![id,canonical(&snapshot),e["header"]["revision"].as_i64(),a]).map_err(sql)?;
        db.execute("INSERT INTO cloud_game_write_intents(account_id,event_id,payload_json,prior_payload_json) VALUES(?1,?2,?3,?4)",params![a,id,after.to_string(),before_raw]).map_err(sql)?;
        Ok(())
    })();
    if outcome.is_err() {
        db.execute_batch("ROLLBACK TO game_account_writer")
            .map_err(sql)?;
    }
    db.execute_batch("RELEASE game_account_writer")
        .map_err(sql)?;
    match outcome {
        Ok(()) => Ok(true),
        Err(code) if code == "game_storage_error" => Err(code),
        Err(code) => {
            db.execute("INSERT INTO cloud_game_blockers VALUES(?1,'account','',?2) ON CONFLICT(account_id,owner_key,event_id) DO UPDATE SET code=excluded.code",params![a,code]).map_err(sql)?;
            db.execute("UPDATE cloud_game_migrations SET lifecycle='blocked',blocker=?1 WHERE account_id=?2",params![code,a]).map_err(sql)?;
            Ok(false)
        }
    }
}
pub fn already_recorded(
    db: &Connection,
    source: &str,
    p: &str,
    stage: Option<&str>,
    entry: Option<&str>,
    delta: f64,
) -> Result<bool> {
    let Some(scope) = scope(db, p)? else {
        return Ok(false);
    };
    db.query_row("SELECT EXISTS(SELECT 1 FROM cloud_game_sources s JOIN cloud_game_events g ON g.account_id=s.account_id AND g.event_id=s.project_action_id JOIN cloud_game_events r ON r.account_id=s.account_id AND r.event_id=s.reward_action_id WHERE s.account_id=?1 AND g.project_id=?3 AND r.scope='account' AND (s.source_key=?2 OR (?4 IS NOT NULL AND json_extract(CAST(substr(g.canonical_frame,21) AS TEXT),'$.action.progress_entity_id')=COALESCE('stage:'||?5,'project') AND json_extract(CAST(substr(g.canonical_frame,21) AS TEXT),'$.action.kind')='writing' AND json_extract(CAST(substr(g.canonical_frame,21) AS TEXT),'$.action.fact.entry_id')=?4 AND json_extract(CAST(substr(g.canonical_frame,21) AS TEXT),'$.action.fact.delta')=?6)))",params![scope.account_id,source,p,entry,stage,format!("{delta:.6}")],|r|r.get(0)).map_err(sql)
}
// All contributions are bound to their historical heads. Using the mutable
// sum from the project card would let a later edit change an earlier reward.
fn stage_progress(db: &Connection, account: &str, project: &str) -> Result<Value> {
    let mut query = db
        .prepare(
            "SELECT s.id,t.event_id FROM stages s JOIN cloud_progress_tips t
        ON t.project_id=s.project_id AND t.entity_id='stage:'||s.id
        WHERE t.account_id=?1 AND s.project_id=?2",
        )
        .map_err(sql)?;
    let mut rows = query
        .query_map(params![account, project], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
    rows.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    if rows.windows(2).any(|w| w[0].0 == w[1].0) {
        return Err("game_noncommutative_conflict".into());
    }
    Ok(Value::Array(
        rows.into_iter()
            .map(|(stage, id)| json!({"stage_id":stage,"progress_event_id":id}))
            .collect(),
    ))
}

/// A queued domain event may run after several more saves. Pin the stage
/// balances while the progress transaction still owns the original heads.
pub(crate) fn pin_stage_progress(
    db: &Connection,
    project: &str,
    context: &mut Value,
) -> Result<()> {
    let Some(scope) = scope(db, project)? else {
        return Ok(());
    };
    let plan: String = db
        .query_row(
            "SELECT payload_json FROM projects WHERE id=?1",
            [project],
            |row| row.get(0),
        )
        .map_err(sql)?;
    let owner: Value = serde_json::from_str(&plan).map_err(|_| "invalid_game_payload")?;
    if game_sync::aggregate_owner(&owner) && crate::daily_goals::setting(db, "global_streak")? {
        context["stage_progress"] = stage_progress(db, &scope.account_id, project)?;
    }
    Ok(())
}

/// Returns false for a local-only/unmigrated owner. An active owner with an
/// unsupported effect retains its exact local change and blocks completeness.
pub fn capture_domain(
    db: &Connection,
    source_key: &str,
    kind: &str,
    p: &str,
    s: Option<&str>,
    entry: Option<&str>,
    delta: f64,
    before_raw: &str,
    after: &mut Value,
    context: &serde_json::Map<String, Value>,
    now: &str,
) -> Result<bool> {
    let Some(scope) = scope(db, p)? else {
        return Ok(false);
    };
    let a = &scope.account_id;
    let writing = kind == "ProgressAdded";
    let track = writing && crate::daily_goals::setting(db, "global_streak")?;
    let rewards = crate::game::GameApplicationService::enabled(db);
    if writing && !track && (!rewards || delta <= 0.) {
        return Ok(false);
    }
    let aggregate = if track && s.is_some() {
        let view =
            metadata::authority_view(db, a, p).map_err(|_| "game_project_authority_unresolved")?;
        let root = json!({"project_id":p,"metadata_event_id":view.head_event_id});
        game_sync::aggregate_owner(&game_sync::owner_settings(db, a, &root)?)
    } else {
        false
    };
    let owner_stage = if aggregate { None } else { s };
    let key = canonical(&json!([p, owner_stage]));
    let active:bool=db.query_row("SELECT count(*)=2 FROM cloud_game_migrations WHERE account_id=?1 AND owner_key IN ('account',?2) AND lifecycle='active'",params![a,key],|r|r.get(0)).map_err(sql)?;
    if !active {
        return Ok(false);
    };
    if !(writing || matches!(kind, "ProjectCompleted" | "StageCompleted")) {
        return Ok(false);
    };
    if matches!(kind, "ProjectCompleted" | "StageCompleted")
        && serde_json::from_str::<Value>(before_raw).ok().as_ref() == Some(after)
    {
        return Ok(false); // A genesis claim is historical evidence, never another reward.
    }
    db.execute_batch("SAVEPOINT game_ordinary_writer")
        .map_err(sql)?;
    let result = (|| -> Result<bool> {
        let before: Value =
            serde_json::from_str(before_raw).map_err(|_| "game_unsupported_local_mutation")?;
        let account_base = game_projection::account_base(&before)
            .map_err(|_| "game_unsupported_local_mutation")?;
        let old_account: String=db.query_row("SELECT snapshot_json FROM cloud_game_projection WHERE account_id=?1 AND owner_key='account'",[a],|r|r.get(0)).map_err(sql)?;
        if serde_json::from_str::<Value>(&old_account).map_err(|_| "invalid_game_payload")?
            != account_base
        {
            return Err("game_legacy_local_conflict".into());
        }
        let parents = game_sync::tips(db, a, &key)?;
        let account_parents = game_sync::tips(db, a, "account")?;
        if parents.len() != 1 || account_parents.len() != 1 {
            return Err("game_noncommutative_conflict".into());
        }
        let g = if kind == "ProgressAdded" {
            let ep = progress_codec::scope_id(s);
            let entry = entry.ok_or("game_dependency_progress_missing")?;
            let mut query=db.prepare("SELECT e.canonical_frame FROM cloud_progress_events e JOIN cloud_sync_outbox o USING(account_id,event_id) WHERE e.account_id=?1 AND e.project_id=?2 AND e.entity_id=?3 AND o.entity_type='progress' AND o.operation='event' AND o.lifecycle IN ('unsealed','sealed','accepted') AND json_extract(CAST(substr(e.canonical_frame,21) AS TEXT),'$.header.operation')='append' AND json_extract(CAST(substr(e.canonical_frame,21) AS TEXT),'$.entries[0].entry_id')=?4 LIMIT 2").map_err(sql)?;
            let frames = query
                .query_map(params![a, p, ep, entry], |r| r.get::<_, Vec<u8>>(0))
                .map_err(sql)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(sql)?;
            if frames.len() != 1 {
                return Err("game_dependency_progress_missing".into());
            }
            let progress = progress_codec::decode(&frames[0])
                .map_err(|_| "game_dependency_progress_missing")?;
            if progress.header.account_id != scope.canonical_user_id
                || progress.header.stage_id.as_deref() != s
                || progress.entries.len() != 1
                || progress.entries[0].entry_id != entry
                || progress_codec::micros(&progress.entries[0].delta)
                    .map_err(|_| "invalid_game_payload")?
                    != progress_codec::micros(&format!("{delta:.6}"))
                        .map_err(|_| "invalid_game_payload")?
            {
                return Err("game_scope_mismatch".into());
            }
            let id = game_sync::stable_action_id(
                &scope.canonical_user_id,
                "writing",
                &json!([p, s, progress.header.event_id, entry]),
            );
            let h = game_migration::header(
                db,
                &scope,
                Some(p),
                owner_stage,
                &id,
                &parents,
                "native-game-v1",
                now,
            )?;
            let (coins, experience) = game_sync::writing_coefficients(&account_base)?;
            let mut action = json!({"kind":"writing","progress_event_id":progress.header.event_id,"progress_entity_id":ep,"fact":progress.entries[0],"inspiration":account_base["inspiration"],"writing_bonus":account_base["writing_bonus"],"coin_coefficient":coins,"experience_coefficient":experience,"reward":{"coins":"0.000000","experience":"0.000000"}});
            let settings = game_sync::owner_settings(db, a, &h)?;
            let tracking = track && settings["streak_enabled"] != false;
            let threshold = if tracking {
                crate::streak_preferences::effective(db, &progress.entries[0].writing_day)?
            } else {
                None
            };
            if (!tracking && !rewards) || (delta <= 0. && threshold.is_none()) {
                return Ok(false);
            }
            let activity = progress.entries[0].edited_symbols.is_some()
                || tracking
                    && (threshold.is_some()
                        || settings["deadline"].is_string()
                        || settings["personal_goal"].as_f64().unwrap_or_default() > 0.
                        || !rewards
                        || aggregate);
            if activity {
                action["activity_threshold"] = json!(threshold);
                action["rewards_enabled"] = json!(rewards);
                if aggregate {
                    action["stage_progress"] = match context.get("stage_progress") {
                        Some(refs) => refs.clone(),
                        None => stage_progress(db, a, p)?,
                    };
                }
            }
            action["reward"] = game_sync::writing_reward(&action, "native-game-v1")?;
            json!({"version":if activity{24}else{1},"header":h,"action":action})
        } else {
            if (kind == "StageCompleted") != s.is_some() {
                return Err("game_scope_mismatch".into());
            }
            let ep = progress_codec::scope_id(s);
            let mut q=db.prepare("SELECT event_id FROM cloud_progress_tips WHERE account_id=?1 AND project_id=?2 AND entity_id=?3 ORDER BY event_id").map_err(sql)?;
            let ids = q
                .query_map(params![a, p, ep], |r| r.get::<_, String>(0))
                .map_err(sql)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(sql)?;
            if ids.len() != 1 {
                return Err("game_dependency_progress_missing".into());
            }
            let chain = crate::progress_sync::chain(db, a, p, &ep, &ids[0])
                .map_err(|_| "game_dependency_progress_missing")?;
            if !chain.migration_complete() {
                return Err("game_dependency_progress_missing".into());
            }
            let total = chain
                .total()
                .map_err(|_| "game_dependency_progress_missing")?;
            let actual = context
                .get("total_symbols")
                .and_then(Value::as_f64)
                .ok_or("game_invalid_rule")?;
            if progress_codec::micros(&format!("{actual:.6}")).map_err(|_| "game_invalid_rule")?
                != total
            {
                return Err("game_dependency_progress_missing".into());
            }
            let cid = format!("completion:{key}");
            let id = game_sync::stable_action_id(
                &scope.canonical_user_id,
                "completion",
                &json!([p, s, cid]),
            );
            let h = completion_header(db, &scope, p, s, &id, &parents, now)?;
            let coins =
                (actual / 1000.0 + 0.5).round() * 100.0 * if s.is_some() { 0.25 } else { 1.0 };
            json!({"version":1,"header":h,"action":{"kind":"completion","completion_id":cid,"progress_event_id":ids[0],"progress_entity_id":ep,"total_symbols":progress_codec::decimal(total),"reward":{"coins":format!("{coins:.6}"),"experience":format!("{:.6}",coins*100.0)}}})
        };
        game_codec::validate(&g)?;
        let id = g["header"]["event_id"]
            .as_str()
            .ok_or("invalid_game_payload")?
            .to_string();
        let rid = game_sync::stable_action_id(&scope.canonical_user_id, "reward", &json!(id));
        let mut r = json!({"version":g["version"],"header":game_migration::header(db,&scope,None,None,&rid,&account_parents,"native-game-v1",now)?,"action":{"kind":"reward","project_action_id":id,"project_id":p,"reward_id":format!("reward:{id}"),"reward":g["action"]["reward"]}});
        if g["version"] == 24 {
            r["action"]["streak_days"] = json!(0);
            r["action"]["goal_symbols"] = json!("0.000000");
            r["action"]["utc_offset_minutes"] = json!(0);
        }
        // Validate the original writing mutation independently
        // before replacing it with the fully priced account projection.
        let expected = game_sync::transition_with_source(
            &r,
            &std::collections::BTreeMap::from([(account_parents[0].clone(), account_base.clone())]),
            Some(&g),
        )?;
        let after_base =
            game_projection::account_base(after).map_err(|_| "game_unsupported_local_mutation")?;
        if after_base != expected {
            return Err("game_unsupported_local_mutation".into());
        }
        let extras = game_sync::price_credit(db, a, &account_base, &g, &mut r)?;
        game_sync::queue_reward_pair(db, a, source_key, &g, &r)?;
        let project_snapshot = game_sync::rebuild_chain(db, a, &key, &id)?;
        let account_snapshot = game_sync::rebuild_chain(db, a, "account", &rid)?;
        let mut next = game_projection::materialize_account(after, &account_snapshot)?;
        crate::game::append_progress_notifications(&mut next, &rid, &extras, now)
            .map_err(|e| e.to_string())?;
        game_migration::queue_project(db, a, &g)?;
        for (owner, id, value) in [
            (&key, &id, &project_snapshot),
            (&"account".into(), &rid, &account_snapshot),
        ] {
            db.execute(
                "DELETE FROM cloud_game_tips WHERE account_id=?1 AND owner_key=?2",
                params![a, owner],
            )
            .map_err(sql)?;
            db.execute(
                "INSERT INTO cloud_game_tips VALUES(?1,?2,?3)",
                params![a, owner, id],
            )
            .map_err(sql)?;
            let revision = if owner == &key {
                g["header"]["revision"].as_i64()
            } else {
                r["header"]["revision"].as_i64()
            };
            db.execute("INSERT INTO cloud_game_projection VALUES(?1,?2,?3,?4,?5) ON CONFLICT(account_id,owner_key) DO UPDATE SET head_event_id=excluded.head_event_id,snapshot_json=excluded.snapshot_json,generation=excluded.generation",params![a,owner,id,canonical(value),revision]).map_err(sql)?;
        }
        db.execute("INSERT INTO cloud_game_write_intents(account_id,event_id,payload_json,prior_payload_json) VALUES(?1,?2,?3,?4)",params![a,rid,next.to_string(),before_raw]).map_err(sql)?;
        if track && matches!(r["version"].as_u64(), Some(23 | 24)) {
            let level = account_base["level"]
                .as_u64()
                .ok_or("invalid_game_payload")?;
            if let Some(grown) = capture_growth(db, &scope, &g, &r, level, &next, before_raw, now)?
            {
                next = grown;
            }
        }
        *after = next;
        Ok(true)
    })();
    if result.is_err() {
        db.execute_batch("ROLLBACK TO game_ordinary_writer")
            .map_err(sql)?;
    }
    db.execute_batch("RELEASE game_ordinary_writer")
        .map_err(sql)?;
    match result {
        Ok(captured) => Ok(captured),
        Err(code) if code == "game_storage_error" => Err(code),
        Err(code) => {
            // This local mutation still follows the existing product rules. It
            // cannot be passed off as portable Game authority.
            db.execute("INSERT INTO cloud_game_blockers VALUES(?1,'account','',?2) ON CONFLICT(account_id,owner_key,event_id) DO UPDATE SET code=excluded.code",params![a,code]).map_err(sql)?;
            db.execute("UPDATE cloud_game_migrations SET lifecycle='blocked',blocker=?1 WHERE account_id=?2",params![code,a]).map_err(sql)?;
            Ok(false)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: &str = "2026-10-04T00:00:00.000000Z";
    mod shared_days;
    fn seed() -> (
        Connection,
        std::path::PathBuf,
        metadata::MetadataScope,
        Value,
    ) {
        seed_kind(true)
    }
    fn seed_kind(
        infinite: bool,
    ) -> (
        Connection,
        std::path::PathBuf,
        metadata::MetadataScope,
        Value,
    ) {
        seed_with_source(infinite, None, 0.0)
    }
    fn seed_with_source(
        infinite: bool,
        initial: Option<Value>,
        personal_goal: f64,
    ) -> (
        Connection,
        std::path::PathBuf,
        metadata::MetadataScope,
        Value,
    ) {
        seed_project(infinite, initial, personal_goal, false)
    }

    fn seed_project(
        infinite: bool,
        initial: Option<Value>,
        personal_goal: f64,
        staged: bool,
    ) -> (
        Connection,
        std::path::PathBuf,
        metadata::MetadataScope,
        Value,
    ) {
        seed_plan(infinite, initial, personal_goal, staged, None)
    }

    fn seed_plan(
        infinite: bool,
        initial: Option<Value>,
        personal_goal: f64,
        staged: bool,
        deadline: Option<String>,
    ) -> (
        Connection,
        std::path::PathBuf,
        metadata::MetadataScope,
        Value,
    ) {
        let directory = std::env::temp_dir().join(format!(
            "worta-game-writer-{}",
            metadata::new_event_id().unwrap()
        ));
        // Exclusive creation: every fixture owns a separate directory. Cleanup
        // below only unlinks its exact DB file; never traverse the parent root.
        std::fs::create_dir(&directory).unwrap();
        let path = directory.join("nfprogress.db");
        let mut db = crate::sqlite::open_database(&path).unwrap();
        let f: Value = serde_json::from_str(include_str!(
            "../../src/cloud/__fixtures__/progressCodecV1.json"
        ))
        .unwrap();
        let h = &f["examples"][0]["event"]["header"];
        let scope = metadata::MetadataScope {
            account_id: "local".into(),
            canonical_user_id: h["account_id"].as_str().unwrap().into(),
            device_id: h["device_id"].as_str().unwrap().into(),
        };
        db.execute("INSERT INTO projects(id,name,infinite,unit,status,payload_json) VALUES('P1','Project',?1,'symbols','active','{\"total\":0,\"progress_entries\":[]}')",[infinite]).unwrap();
        db.execute("INSERT INTO project_order VALUES('P1',0)", [])
            .unwrap();
        db.execute("INSERT INTO cloud_sync_state(account_id,device_id,created_at,updated_at) VALUES('local',?1,?2,?2)",params![scope.device_id,NOW]).unwrap();
        db.execute(
            "INSERT INTO cloud_account_bindings VALUES('local',?1,?2,?2)",
            params![scope.canonical_user_id, NOW],
        )
        .unwrap();
        db.execute(
            "INSERT INTO cloud_sync_project_bindings VALUES('P1','local',?1,?1)",
            [NOW],
        )
        .unwrap();
        db.execute("INSERT INTO cloud_sync_project_bootstraps(project_id,account_id,device_id,bootstrap_id,mode,phase,created_at,updated_at) VALUES('P1','local',?1,?2,'upload_existing','prepared',?3,?3)",params![scope.device_id,h["bootstrap_id"].as_str(),NOW]).unwrap();
        let e = json!({"version":1,"header":{"account_id":scope.canonical_user_id,"project_id":"P1","entity_id":"P1","device_id":scope.device_id,"bootstrap_id":h["bootstrap_id"],"event_id":h["metadata_event_id"],"revision":1,"generation":1,"operation":"create","parent_event_ids":[],"updated_at":NOW},"metadata":{"name":"Project","goal":if personal_goal>0.0{json!(1000)}else{Value::Null},"infinite":infinite,"unit":"symbols","status":"active","deadline":deadline,"personal_goal":personal_goal as i64,"auto_freeze":true,"streak_enabled":true,"work_method":"manual","stages_enabled":staged,"combine_stage_mindmaps":false},"deleted_at":null});
        if personal_goal > 0.0 {
            db.execute("UPDATE projects SET goal=1000 WHERE id='P1'", [])
                .unwrap();
        }
        let mut payload = e["metadata"].clone();
        payload["total"] = json!(0);
        payload["progress_entries"] = json!([]);
        db.execute(
            "UPDATE projects SET payload_json=?1 WHERE id='P1'",
            [payload.to_string()],
        )
        .unwrap();
        db.execute("INSERT INTO cloud_sync_inbox(account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,operation,sync_revision,updated_at,state,received_at) VALUES('local',?1,1,?2,'P1','P1','project_metadata','upsert',1,?3,'received',?3)",params![h["metadata_event_id"].as_str(),scope.device_id,NOW]).unwrap();
        db.execute("INSERT INTO cloud_sync_event_objects VALUES('local',?1,1,1,zeroblob(24),zeroblob(16),?2)",params![h["metadata_event_id"].as_str(),NOW]).unwrap();
        metadata::preserve_authenticated_event(
            &mut db,
            "local",
            "P1",
            &serde_json::to_vec(&e).unwrap(),
            NOW,
        )
        .unwrap();
        if staged {
            let fixture: Value = serde_json::from_str(include_str!(
                "../../src/cloud/__fixtures__/stageCodecV1.json"
            ))
            .unwrap();
            let mut stage = fixture["event"].clone();
            for key in [
                "account_id",
                "device_id",
                "project_id",
                "metadata_event_id",
                "bootstrap_id",
            ] {
                stage["header"][key] = h[key].clone();
            }
            stage["header"]["updated_at"] = json!(NOW);
            stage["stage"]["work_method"] = json!("app");
            stage["stage"]["goal"] = json!(10_000);
            stage["stage"]["personal_goal"] = json!(500);
            stage["stage"]["deadline"] = json!("2099-01-03");
            let stage: crate::stage_sync::Event = serde_json::from_value(stage).unwrap();
            db.execute("INSERT INTO cloud_sync_inbox(account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,operation,sync_revision,updated_at,state,received_at) VALUES('local',?1,2,?2,'P1','S1','stage','upsert',1,?3,'received',?3)", params![stage.header.event_id, scope.device_id, NOW]).unwrap();
            db.execute("INSERT INTO cloud_sync_event_objects VALUES('local',?1,1,1,zeroblob(24),zeroblob(16),?2)", params![stage.header.event_id, NOW]).unwrap();
            let frame = crate::stage_sync::frame(&stage).unwrap();
            assert_eq!(
                crate::stage_sync::apply(&mut db, "local", &frame, &[0; 24], &[0; 16]).unwrap(),
                "applied"
            );
        }
        let source = initial.unwrap_or_else(||json!({"gamer":serde_json::from_str::<Value>(include_str!("../../src/cloud/__fixtures__/gameLegacyDefaultsV1.json")).unwrap()}));
        db.execute(
            "INSERT INTO game_state VALUES(1,2,?1,?2)",
            params![canonical(&source), NOW],
        )
        .unwrap();
        game_migration::capture(&mut db, &scope, NOW).unwrap();
        let events: Vec<Vec<u8>> = db
            .prepare("SELECT canonical_frame FROM cloud_game_events ORDER BY scope")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        for (i, frame) in events.iter().enumerate() {
            let project = i > 0;
            let e = game_codec::unframe(frame, project).unwrap();
            let h = &e["header"];
            let seq = i as i64 + 2 + i64::from(staged);
            if project {
                db.execute("INSERT INTO cloud_sync_inbox(account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,operation,sync_revision,updated_at,state,received_at) VALUES('local',?1,?2,?3,'P1',?4,'project_game','event',1,?5,'received',?5)",params![h["event_id"].as_str(),seq,scope.device_id,h["entity_id"].as_str(),NOW]).unwrap();
                db.execute("INSERT INTO cloud_sync_event_objects VALUES('local',?1,1,1,zeroblob(24),zeroblob(32),?2)",params![h["event_id"].as_str(),NOW]).unwrap();
            } else {
                db.execute("INSERT INTO cloud_sync_account_inbox(account_id,event_id,canonical_user_id,scope,server_sequence,device_id,entity_id,entity_type,operation,sync_revision,updated_at,crypto_version,aad_version,nonce,ciphertext,received_at) VALUES('local',?1,?2,'account',?3,?4,?5,'account_game','upsert',1,?6,2,2,zeroblob(24),zeroblob(32),?6)",params![h["event_id"].as_str(),scope.canonical_user_id,seq,scope.device_id,h["entity_id"].as_str(),NOW]).unwrap();
            }
            let mut privileged =
                crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
            assert_eq!(
                game_sync::apply(&mut privileged, &scope, frame, &[0; 24], &[0; 32], project)
                    .unwrap(),
                "applied"
            );
        }
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM cloud_game_migrations WHERE lifecycle='active'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            2 + i64::from(staged)
        );
        (db, path, scope, f)
    }

    fn activate_progress(
        db: &mut Connection,
        path: &std::path::Path,
        scope: &metadata::MetadataScope,
    ) -> String {
        db.execute(
            "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem IN ('game','projects')",
            [],
        )
        .unwrap();
        crate::progress_sync::capture(db, scope, "P1", NOW).unwrap();
        let root: Vec<u8> = db
            .query_row(
                "SELECT canonical_frame FROM cloud_progress_events",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let h = progress_codec::decode(&root).unwrap().header;
        db.execute("INSERT INTO cloud_sync_inbox(account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,operation,sync_revision,updated_at,state,received_at) VALUES('local',?1,(SELECT MAX(server_sequence)+1 FROM cloud_sync_inbox),?2,'P1',?4,'progress','event',1,?3,'received',?3)",params![h.event_id,scope.device_id,h.updated_at,h.entity_id]).unwrap();
        let root_cipher = vec![0u8; root.len() + 16];
        db.execute(
            "INSERT INTO cloud_sync_event_objects VALUES('local',?1,1,1,zeroblob(24),?2,?3)",
            params![h.event_id, root_cipher, h.updated_at],
        )
        .unwrap();
        let mut receiver = crate::sqlite::open_privileged_remote_apply_database(path).unwrap();
        crate::progress_sync::apply(&mut receiver, scope, &root, &[0; 24], &root_cipher).unwrap();
        h.event_id
    }

    #[test]
    fn synced_stage_document_goal_and_streak_survive_reopening() {
        use crate::documents::{record_document_progress, DocumentProgressCommand};
        let (mut db, path, scope, _) = seed_project(true, None, 0.0, true);
        // Keep the test away from the writing-day boundary, including near midnight.
        db.execute_batch(
            "INSERT INTO settings(key,value_json) VALUES('global_streak','true'),
            ('start_day_time',json_quote(time('now','localtime','-12 hours')))",
        )
        .unwrap();
        activate_progress(&mut db, &path, &scope);
        crate::with_test_sqlite_root(path.parent().unwrap(), || {
            let check = |db: &mut Connection, written: f64, length: u64| {
                let rows = crate::read_sqlite_projects().unwrap();
                let row: Value = serde_json::from_str(&rows.stages[0].payload_json).unwrap();
                let project = crate::project_payload(db, "P1").unwrap();
                assert_eq!(project["today_goal"], 500.0);
                assert_eq!(
                    row["progress_heads"],
                    project["stages"][0]["progress_heads"]
                );
                assert_eq!(row["progress_heads"].as_array().unwrap().len(), 1);
                for stage in [&row, &project["stages"][0]] {
                    assert_eq!(stage["today_goal"], 500.0);
                    assert_eq!(stage["added_today"], written);
                    assert_eq!(stage["streak_length"], length);
                    assert_eq!(stage["max_streak"], length);
                    assert_eq!(
                        stage["streak_status"],
                        if length == 0 { "No" } else { "Start" }
                    );
                }
            };
            let record = |size| {
                record_document_progress(DocumentProgressCommand {
                    project_id: "P1".into(),
                    stage_id: Some("S1".into()),
                    content: Some(json!({"type":"doc","content":[{"type":"paragraph",
                    "content":[{"type":"text","text":"x".repeat(size)}]}]})),
                    expected_heads: None,
                })
                .unwrap()
            };
            check(&mut db, 0.0, 0);
            for (size, length) in [(200, 0), (500, 1), (600, 1)] {
                assert_eq!(record(size)["changed"], true);
                assert_eq!(
                    crate::game::process_pending_events(&mut db, 100)
                        .unwrap()
                        .processed,
                    1
                );
                check(&mut db, size as f64, length);
            }
            let state = crate::daily_goals::game_state(&db).unwrap();
            assert_eq!(
                state["global_streak"]["global_streaks"]
                    .as_array()
                    .unwrap()
                    .len(),
                1
            );
            drop(db);
            let mut reopened = crate::sqlite::open_database(&path).unwrap();
            check(&mut reopened, 600.0, 1);
            assert_eq!(record(600)["changed"], false);
            assert_eq!(
                crate::game::process_pending_events(&mut reopened, 100)
                    .unwrap()
                    .processed,
                0
            );
            assert_eq!(crate::daily_goals::game_state(&reopened).unwrap(), state);
        });
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_dir(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn synced_activity_and_goal_pay_independently_for_parent_and_single_project() {
        for staged in [false, true] {
            let (mut db, path, scope, _) =
                seed_plan(false, None, 100., staged, Some("2099-12-31".into()));
            db.execute_batch("INSERT INTO settings(key,value_json) VALUES('global_streak','true'),('game_mode','true'),
                ('streak_mode',json_quote('activity')),('streak_min_symbols','60')").unwrap();
            activate_progress(&mut db, &path, &scope);
            let stage = staged.then_some("S1");
            for (index, total) in [40., 20., 100., 20., 100.].into_iter().enumerate() {
                let heads = crate::progress_sync::local_heads(&db, "P1", stage).unwrap();
                crate::with_test_sqlite_root(path.parent().unwrap(), || {
                    crate::add_progress_sqlite(
                        "P1".into(),
                        stage.map(String::from),
                        total,
                        None,
                        heads,
                    )
                    .unwrap();
                });
                // Multiple stage saves can arrive before the first account event is processed.
                if staged {
                    if index < 4 {
                        continue;
                    }
                    // All events are in the same second and their opaque IDs
                    // sort in reverse. Only the original order is meaningful.
                    db.execute("UPDATE domain_events SET created_at=(SELECT min(created_at) FROM domain_events), event_id='queued-'||(10-rowid)",[]).unwrap();
                }
                assert_eq!(
                    crate::game::process_pending_events(&mut db, 100)
                        .unwrap()
                        .processed,
                    if staged { 5 } else { 1 }
                );
                let blockers: Vec<String> = db
                    .prepare("SELECT code FROM cloud_game_blockers")
                    .unwrap()
                    .query_map([], |r| r.get(0))
                    .unwrap()
                    .collect::<rusqlite::Result<_>>()
                    .unwrap();
                assert!(blockers.is_empty(), "{staged} {total} {blockers:?}");
            }
            let frames: Vec<Vec<u8>> = db
                .prepare(
                    "SELECT canonical_frame FROM cloud_game_events WHERE revision>1 ORDER BY rowid",
                )
                .unwrap()
                .query_map([], |r| r.get(0))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap();
            let events = frames
                .iter()
                .map(|f| game_codec::unframe(f, f[9] == 12).unwrap())
                .collect::<Vec<_>>();
            assert_eq!(
                events
                    .iter()
                    .filter(|e| e["action"]["kind"] == "global_streak")
                    .count(),
                1
            );
            let credits = events
                .iter()
                .filter(|e| e["action"]["kind"] == "reward")
                .collect::<Vec<_>>();
            assert_eq!(credits.len(), 5);
            for (i, e) in credits.iter().enumerate() {
                assert_eq!(e["version"], 24);
                assert_eq!(e["action"]["streak_days"], if i == 1 { 1 } else { 0 });
                assert_eq!(
                    e["action"]["goal_symbols"],
                    if i == 2 { "100.000000" } else { "0.000000" }
                );
            }
            assert_eq!(credits[2]["action"]["reward"]["coins"], "28.000000");
            assert_eq!(credits[2]["action"]["reward"]["experience"], "600.000000");
            let display = game_sync::FreezeHistory::current(&db, "local")
                .unwrap()
                .display(&db, "local", "P1", None)
                .unwrap()
                .unwrap();
            assert_eq!(display.fields["streaks"].as_array().unwrap().len(), 1);
            if staged {
                assert_eq!(events[0]["action"]["stage_progress"][0]["stage_id"], "S1");
                assert!(events[0]["header"]["stage_id"].is_null());
            }
            drop(db);
            std::fs::remove_file(&path).unwrap();
            std::fs::remove_dir(path.parent().unwrap()).unwrap();
        }
    }

    #[test]
    fn longer_local_streak_replaces_today_without_another_global_reward() {
        let clock = Connection::open_in_memory().unwrap();
        let today = crate::streaks::logical_writing_day(&clock).unwrap();
        let yesterday =
            crate::streaks::date_from_days(crate::streaks::date_days(&today).unwrap() - 1);
        let initial = json!({"gamer":game_projection::defaults(),
            "global_streak":{"global_streaks":[today],"max_global_streak":1,"last_global_streak_bonus":today},
            "project_game_state":{"project:P1":{"streaks":[yesterday],"max_streak":1}}});
        let (mut db, path, scope, _) = seed_with_source(true, Some(initial), 0.);
        db.execute_batch("INSERT INTO settings(key,value_json) VALUES('global_streak','true'),('game_mode','true'),
            ('streak_mode',json_quote('activity'))").unwrap();
        let head = activate_progress(&mut db, &path, &scope);
        crate::with_test_sqlite_root(path.parent().unwrap(), || {
            crate::add_progress_sqlite("P1".into(), None, 0., Some(1), Some(vec![head])).unwrap();
        });
        assert_eq!(
            crate::game::process_pending_events(&mut db, 100)
                .unwrap()
                .processed,
            1
        );
        let state =
            game_projection::account_base(&crate::daily_goals::game_state(&db).unwrap()).unwrap();
        assert_eq!(
            state["global_streak"]["history"].as_array().unwrap().len(),
            2
        );
        assert_eq!(state["global_streak"]["last_reward_day"], today);
        let head = game_sync::tips(&db, "local", "account")
            .unwrap()
            .pop()
            .unwrap();
        let frame: Vec<u8> = db
            .query_row(
                "SELECT canonical_frame FROM cloud_game_events WHERE event_id=?1",
                [head],
                |row| row.get(0),
            )
            .unwrap();
        let action = &game_codec::unframe(&frame, false).unwrap()["action"];
        assert_eq!(action["kind"], "global_streak");
        assert_eq!(
            action["reward"],
            json!({"coins":"0.000000","experience":"0.000000"})
        );
        drop(db);
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_dir(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn synced_streak_waits_for_the_displayed_cumulative_target() {
        let (mut db, path, scope, _) = seed_with_source(false, None, 100.0);
        db.execute_batch("INSERT INTO settings(key,value_json) VALUES('global_streak','true'),('game_mode','true')").unwrap();
        let root = activate_progress(&mut db, &path, &scope);
        let yesterday: String = db
            .query_row(
                "SELECT strftime('%Y-%m-%dT%H:%M:%f000Z','now','localtime','start of day','-12 hours','utc')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let entry = json!({"id":"first","new_total":50,"new_total_symbols":50,
            "added_symbols":50,"created_at":yesterday});
        let tx = db.transaction().unwrap();
        assert!(
            crate::progress_sync::normal(&tx, "P1", None, &entry, Some(&[root]), &yesterday)
                .unwrap()
        );
        tx.execute("INSERT INTO domain_events(event_id,event_type,project_id,progress_id,delta_symbols,context_json,created_at)
            VALUES('first-write','ProgressAdded','P1','first',50,'{}',?1)", [&yesterday]).unwrap();
        tx.commit().unwrap();
        assert_eq!(
            crate::game::process_pending_events(&mut db, 100)
                .unwrap()
                .processed,
            1
        );
        for (total, length) in [(150.0, 0), (200.0, 1)] {
            let heads = crate::progress_sync::local_heads(&db, "P1", None).unwrap();
            crate::with_test_sqlite_root(path.parent().unwrap(), || {
                crate::add_progress_sqlite("P1".into(), None, total, None, heads).unwrap();
            });
            assert_eq!(
                crate::game::process_pending_events(&mut db, 100)
                    .unwrap()
                    .processed,
                1
            );
            let project = crate::with_test_sqlite_root(path.parent().unwrap(), || {
                crate::project_payload(&mut db, "P1").unwrap()
            });
            assert_eq!(project["today_goal"], 200.0);
            assert_eq!(project["streak_length"], length);
            let state = crate::daily_goals::game_state(&db).unwrap();
            assert_eq!(
                state["global_streak"]["global_streaks"]
                    .as_array()
                    .map_or(0, Vec::len),
                length
            );
        }
        drop(db);
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_dir(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn synced_stage_surplus_covers_missed_days_before_one_freeze() {
        use crate::documents::{record_document_progress, DocumentProgressCommand};
        use crate::streaks::{date_days, date_from_days, logical_writing_day};
        let mut initial = json!({"gamer":serde_json::from_str::<Value>(include_str!("../../src/cloud/__fixtures__/gameLegacyDefaultsV1.json")).unwrap()});
        initial["gamer"]["items"] = json!({"Предметы":{"Заморозка":2}});
        let (mut db, path, scope, _) = seed_project(true, Some(initial), 0.0, true);
        db.execute_batch("INSERT INTO settings(key,value_json) VALUES('global_streak','true'),('game_mode','true'),
            ('start_day_time',json_quote(time('now','localtime','-12 hours')))").unwrap();
        activate_progress(&mut db, &path, &scope);
        let first = date_days(&logical_writing_day(&db).unwrap()).unwrap();
        crate::with_test_sqlite_root(path.parent().unwrap(), || {
            record_document_progress(DocumentProgressCommand {
                project_id:"P1".into(),stage_id:Some("S1".into()),expected_heads:None,
                content:Some(json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x".repeat(1500)}]}]}))
            }).unwrap();
            assert_eq!(
                crate::game::process_pending_events(&mut db, 100)
                    .unwrap()
                    .processed,
                1
            );
        });
        let initial = crate::daily_goals::game_state(&db).unwrap();
        let initial_heads = game_sync::tips(&db, "local", "account").unwrap();
        // Simulate the pre-calendar writer marking a loss before the upgrade.
        // The next two planned days have no Progress records of their own.
        {
            let tx = db.transaction().unwrap();
            let day = date_from_days(first + 2);
            let now = format!("{day}T06:00:00.000000Z");
            let lost = capture_loss(&tx, &initial, &day, &now).unwrap().unwrap();
            tx.execute(
                "UPDATE game_state SET payload_json=?1,updated_at=?2 WHERE id=1",
                params![lost.to_string(), now],
            )
            .unwrap();
            let display = |state: &Value| {
                game_sync::display_global_streak(&tx, &state["global_streak"]).unwrap()
            };
            assert!(display(&lost).is_none());
            for (offset, length, stock) in [(2, 3, 2), (4, 4, 1), (4, 4, 1)] {
                let day = date_from_days(first + offset);
                let now = format!("{day}T12:00:00.000000Z");
                assert!(!crate::game::refresh_global_loss(&tx, &day, &now).unwrap());
                let state = crate::daily_goals::game_state(&tx).unwrap();
                let raw = state["global_streak"]["global_streaks"].as_array().unwrap();
                assert_eq!(raw.len(), length - 1);
                let global = display(&state).unwrap();
                let stage = game_sync::FreezeHistory::current(&tx, "local")
                    .unwrap()
                    .display(&tx, "local", "P1", Some("S1"))
                    .unwrap()
                    .unwrap();
                assert_eq!(global["global_streaks"], stage.fields["streaks"]);
                assert_eq!(global["max_global_streak"], length);
                assert_eq!(state["gamer"]["items"]["Предметы"]["Заморозка"], stock);
                assert_eq!(state["gamer"]["coins"], lost["gamer"]["coins"]);
                assert_eq!(crate::daily_goals::game_state(&tx).unwrap(), state);
            }
            let day = date_from_days(first + 7);
            let now = format!("{day}T12:00:00.000000Z");
            assert!(crate::game::refresh_global_loss(&tx, &day, &now).unwrap());
            assert!(display(&crate::daily_goals::game_state(&tx).unwrap()).is_none());
            tx.rollback().unwrap();
        }
        let settle = |db: &mut Connection, offset: i64, commit: bool| {
            let tx = db.transaction().unwrap();
            let day = date_from_days(first + offset);
            assert!(!crate::game::refresh_global_loss(
                &tx,
                &day,
                &format!("{day}T12:00:00.000000Z")
            )
            .unwrap());
            if commit {
                tx.commit().unwrap();
            }
        };
        settle(&mut db, 4, false);
        assert_eq!(crate::daily_goals::game_state(&db).unwrap(), initial);
        assert_eq!(
            game_sync::tips(&db, "local", "account").unwrap(),
            initial_heads
        );
        for (offset, length, inventory) in [(2, 3, 2), (4, 4, 1), (4, 4, 1)] {
            settle(&mut db, offset, true);
            let state = crate::daily_goals::game_state(&db).unwrap();
            let view = game_sync::FreezeHistory::current(&db, "local")
                .unwrap()
                .display(&db, "local", "P1", Some("S1"))
                .unwrap()
                .unwrap();
            assert_eq!(view.fields["streaks"].as_array().unwrap().len(), length);
            assert_eq!(
                view.fields["streaks"],
                state["global_streak"]["global_streaks"]
            );
            assert_eq!(state["gamer"]["items"]["Предметы"]["Заморозка"], inventory);
            assert_eq!(view.fields["freezes"], 2 - inventory);
            assert_eq!(state["gamer"]["coins"], initial["gamer"]["coins"]);
            assert_eq!(state["gamer"]["experience"], initial["gamer"]["experience"]);
            assert_eq!(
                db.query_row("SELECT count(*) FROM progress_entries", [], |row| row
                    .get::<_, usize>(0))
                    .unwrap(),
                1
            );
        }
        let history:Vec<Vec<u8>>=db.prepare("SELECT canonical_frame FROM cloud_game_events WHERE scope='account' AND revision>3 ORDER BY revision").unwrap().query_map([],|r|r.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap();
        let kinds: Vec<Value> = history
            .iter()
            .map(|frame| game_codec::unframe(frame, false).unwrap()["action"]["kind"].clone())
            .collect();
        assert_eq!(kinds, vec!["planned_day", "planned_day", "auto_freeze"]);
        drop(db);
        let reopened = crate::sqlite::open_database(&path).unwrap();
        let view = game_sync::FreezeHistory::current(&reopened, "local")
            .unwrap()
            .display(&reopened, "local", "P1", Some("S1"))
            .unwrap()
            .unwrap();
        assert_eq!(view.fields["streaks"][3], "freeze");
        drop(reopened);
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_dir(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn production_daily_goal_grows_global_streak_and_peer_applies_once() {
        verify_goal_peer(false, false, false);
    }

    #[test]
    fn synced_calendar_peer_replays_credits_and_one_shared_freeze() {
        verify_goal_peer(true, false, false);
    }

    #[test]
    fn synced_streak_uses_forecast_before_level_up_and_rejects_repricing() {
        verify_goal_peer(false, true, false);
    }

    #[test]
    fn synced_edit_without_growth_extends_both_streaks_and_peer_replays_once() {
        verify_goal_peer(false, false, true);
    }

    fn verify_goal_peer(calendar: bool, extension: bool, activity: bool) {
        let mut initial = calendar.then(|| {
            let mut state=json!({"gamer":serde_json::from_str::<Value>(include_str!("../../src/cloud/__fixtures__/gameLegacyDefaultsV1.json")).unwrap()});
            state["gamer"]["items"]=json!({"Предметы":{"Заморозка":2}});
            state
        });
        if extension {
            let clock = Connection::open_in_memory().unwrap();
            let today = crate::streaks::logical_writing_day(&clock).unwrap();
            let previous =
                crate::streaks::date_from_days(crate::streaks::date_days(&today).unwrap() - 1);
            let start: String = clock
                .query_row(
                    "SELECT strftime('%Y-%m-%dT%H:%M:%SZ','now','-30 minutes')",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let mut state = json!({"gamer":game_projection::defaults(),
                "global_streak":{"global_streaks":[previous],"max_global_streak":1},
                "project_game_state":{"project:P1":{"streaks":[previous],"max_streak":1}}});
            state["gamer"]["exp"] = json!(7500);
            state["gamer"]["buffs"] = json!([
                crate::game::timed_buff("Часовое зелье доходности", &start).unwrap(),
                crate::game::timed_buff("Часовое зелье познания", &start).unwrap()
            ]);
            initial = Some(state);
        }
        let (mut db, path, scope, _) =
            seed_with_source(activity, initial, if activity { 0. } else { 100. });
        if activity {
            db.execute_batch("INSERT INTO settings(key,value_json) VALUES('streak_mode',json_quote('activity')),('streak_min_symbols','60')").unwrap();
        }
        db.execute_batch("INSERT INTO settings(key,value_json) VALUES('global_streak','true'),('game_mode','true')").unwrap();
        let event_id = activate_progress(&mut db, &path, &scope);
        if extension {
            let view = crate::with_test_sqlite_root(
                path.parent().unwrap(),
                crate::game::GameApplicationService::state,
            )
            .unwrap();
            let forecast = &view["global_streak"]["forecast"];
            assert_eq!(forecast["length"], 2);
            assert_eq!(forecast["coins"], 30.);
            assert_eq!(forecast["experience"], 4000.);
        }
        let peer_path = path.parent().unwrap().join("growth-peer.sqlite");
        db.execute("VACUUM INTO ?1", [peer_path.to_str().unwrap()])
            .unwrap();
        let peer_scope = metadata::MetadataScope {
            account_id: scope.account_id.clone(),
            canonical_user_id: scope.canonical_user_id.clone(),
            device_id: metadata::new_event_id().unwrap(),
        };
        let peer = crate::sqlite::open_database(&peer_path).unwrap();
        peer.execute(
            "UPDATE cloud_sync_state SET device_id=?1 WHERE account_id='local'",
            [&peer_scope.device_id],
        )
        .unwrap();
        let written = crate::with_test_sqlite_root(path.parent().unwrap(), || {
            crate::add_progress_sqlite(
                "P1".into(),
                None,
                if calendar {
                    300.0
                } else if activity {
                    0.0
                } else {
                    100.0
                },
                activity.then_some(60),
                Some(vec![event_id]),
            )
        });
        assert!(written.is_ok(), "{:?}", written);
        let result = crate::game::process_pending_events(&mut db, 100).unwrap();
        assert_eq!(result.processed, 1);
        let day = crate::streaks::logical_writing_day(&db).unwrap();
        let later = crate::streaks::date_from_days(crate::streaks::date_days(&day).unwrap() + 4);
        let settle = |connection: &Connection| {
            let tx = connection.unchecked_transaction().unwrap();
            assert!(!crate::game::refresh_global_loss(
                &tx,
                &later,
                &format!("{later}T12:00:00.000000Z")
            )
            .unwrap());
            tx.commit().unwrap();
        };
        if calendar {
            settle(&db);
        }
        let raw: String = db
            .query_row("SELECT payload_json FROM game_state", [], |r| r.get(0))
            .unwrap();
        let state =
            game_projection::account_base(&serde_json::from_str::<Value>(&raw).unwrap()).unwrap();
        let length = if calendar {
            4
        } else if extension {
            2
        } else {
            1
        };
        assert_eq!(
            state["global_streak"]["history"].as_array().unwrap().len(),
            length
        );
        if calendar {
            assert_eq!(state["global_streak"]["history"][3]["frozen"], true);
        } else if extension {
            assert_eq!(state["level"], 2);
            assert_eq!(state["experience"], "4400.000000");
            assert_eq!(state["coins"], "320.000000");
        } else if activity {
            assert_eq!(state["coins"], "100.000000");
            assert_eq!(state["experience"], "0.000000");
            assert_eq!(state["productive_actions"], 0);
        } else {
            assert_eq!(state["coins"], "110.000000");
            assert_eq!(state["experience"], "500.000000");
            println!("WORTA_GROWTH_PARITY:{}", canonical(&state));
        }
        let blocked: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM cloud_game_migrations WHERE lifecycle='blocked')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            !blocked,
            "streak and writing reward must match one authorized state write"
        );
        let append: Vec<u8> = db
            .query_row(
                "SELECT canonical_frame FROM cloud_progress_events WHERE revision=2",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let parsed = progress_codec::decode(&append).unwrap();
        let ap = &parsed.header;
        let cipher = vec![0; append.len() + 16];
        peer.execute("INSERT INTO cloud_sync_inbox(account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,operation,sync_revision,updated_at,state,received_at) VALUES('local',?1,5,?2,'P1','project','progress','event',2,?3,'received',?3)",params![ap.event_id,scope.device_id,ap.updated_at]).unwrap();
        peer.execute(
            "INSERT INTO cloud_sync_event_objects VALUES('local',?1,1,1,zeroblob(24),?2,?3)",
            params![ap.event_id, cipher, ap.updated_at],
        )
        .unwrap();
        let mut receiver =
            crate::sqlite::open_privileged_remote_apply_database(&peer_path).unwrap();
        crate::progress_sync::apply(&mut receiver, &peer_scope, &append, &[0; 24], &cipher)
            .unwrap();
        let frames: Vec<Vec<u8>> = db
            .prepare(
                "SELECT canonical_frame FROM cloud_game_events WHERE revision>1 ORDER BY rowid",
            )
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(frames.len(), if calendar { 6 } else { 3 });
        for (index, frame) in frames.iter().enumerate() {
            // The second device observes the same gap before the debit arrives.
            if calendar && index == 5 {
                settle(&peer);
            }
            let project = frame[9] == 12;
            let e = game_codec::unframe(frame, project).unwrap();
            let h = &e["header"];
            if activity {
                assert_eq!(e["version"], 24);
                if project {
                    assert_eq!(e["action"]["fact"]["edited_symbols"], 60);
                } else if e["action"]["kind"] == "reward" {
                    assert_eq!(e["action"]["streak_days"], 1);
                    let mut forged = e.clone();
                    forged["action"]["goal_symbols"] = json!("60.000000");
                    assert_eq!(
                        game_sync::dependencies(&peer, "local", &scope.canonical_user_id, &forged)
                            .unwrap_err(),
                        "game_invalid_rule"
                    );
                }
            }
            if extension && !project {
                assert_eq!(e["version"], 24);
                if e["action"]["kind"] == "reward" {
                    // A personal daily target without a deadline keeps the
                    // local and global awards only.
                    assert_eq!(e["action"]["goal_symbols"], "0.000000");
                }
                let mut forged = e.clone();
                if e["action"]["kind"] == "reward" {
                    assert_eq!(e["action"]["streak_days"], 2);
                    assert_eq!(
                        e["action"]["reward"],
                        json!({"coins":"40.000000","experience":"900.000000"})
                    );
                    forged["action"]["streak_days"] = json!(3);
                    forged["action"]["reward"] =
                        json!({"coins":"55.000000","experience":"1100.000000"});
                } else {
                    assert_eq!(
                        e["action"]["reward"],
                        json!({"coins":"30.000000","experience":"4000.000000"})
                    );
                    forged["action"]["reward"]["coins"] = json!("34.500000");
                }
                let check = |row: &Value| {
                    game_sync::dependencies(&peer, "local", &scope.canonical_user_id, row)
                };
                check(&e).unwrap();
                assert_eq!(check(&forged).unwrap_err(), "game_invalid_rule");
                let mut moved = e.clone();
                moved["header"]["updated_at"] = json!("2025-01-03T00:00:00.000000Z");
                assert_eq!(check(&moved).unwrap_err(), "game_invalid_rule");
                let mut altered = e.clone();
                altered["action"]["reward"]["experience"] = json!("1.000000");
                assert_eq!(check(&altered).unwrap_err(), "game_invalid_rule");
            }
            let seq = index as i64 + 6;
            if project {
                peer.execute("INSERT INTO cloud_sync_inbox(account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,operation,sync_revision,updated_at,state,received_at) VALUES('local',?1,?2,?3,'P1',?4,'project_game','event',?5,?6,'received',?6)",params![h["event_id"].as_str(),seq,scope.device_id,h["entity_id"].as_str(),h["revision"].as_i64(),h["updated_at"].as_str()]).unwrap();
                peer.execute("INSERT INTO cloud_sync_event_objects VALUES('local',?1,1,1,zeroblob(24),zeroblob(32),?2)",params![h["event_id"].as_str(),h["updated_at"].as_str()]).unwrap();
            } else {
                peer.execute("INSERT INTO cloud_sync_account_inbox(account_id,event_id,canonical_user_id,scope,server_sequence,device_id,entity_id,entity_type,operation,sync_revision,updated_at,crypto_version,aad_version,nonce,ciphertext,received_at) VALUES('local',?1,?2,'account',?3,?4,?5,'account_game','upsert',?6,?7,2,2,zeroblob(24),zeroblob(32),?7)",params![h["event_id"].as_str(),scope.canonical_user_id,seq,scope.device_id,h["entity_id"].as_str(),h["revision"].as_i64(),h["updated_at"].as_str()]).unwrap();
            }
            if e["action"]["kind"] == "global_streak" {
                let old: String = peer
                    .query_row("SELECT payload_json FROM game_state", [], |r| r.get(0))
                    .unwrap();
                let old_tips = game_sync::tips(&peer, "local", "account").unwrap();
                peer.execute_batch("CREATE TRIGGER growth_abort BEFORE INSERT ON cloud_game_apply_ledger BEGIN SELECT RAISE(ABORT,'growth interrupted'); END;").unwrap();
                assert!(game_sync::apply(
                    &mut receiver,
                    &peer_scope,
                    frame,
                    &[0; 24],
                    &[0; 32],
                    project
                )
                .is_err());
                assert_eq!(
                    peer.query_row("SELECT payload_json FROM game_state", [], |r| r
                        .get::<_, String>(0))
                        .unwrap(),
                    old
                );
                assert_eq!(
                    game_sync::tips(&peer, "local", "account").unwrap(),
                    old_tips
                );
                peer.execute_batch("DROP TRIGGER growth_abort").unwrap();
            }
            assert_eq!(
                game_sync::apply(
                    &mut receiver,
                    &peer_scope,
                    frame,
                    &[0; 24],
                    &[0; 32],
                    project
                )
                .unwrap(),
                "applied"
            );
            assert_eq!(
                game_sync::apply(
                    &mut receiver,
                    &peer_scope,
                    frame,
                    &[0; 24],
                    &[0; 32],
                    project
                )
                .unwrap(),
                "applied"
            );
        }
        let remote = game_sync::FreezeHistory::current(&peer, "local")
            .unwrap()
            .display(&peer, "local", "P1", None)
            .unwrap()
            .unwrap();
        assert_eq!(remote.fields["streaks"].as_array().unwrap().len(), length);
        if calendar {
            assert!(game_sync::ack_proven(&peer, "local", 11).unwrap());
            let prior = game_sync::tips(&peer, "local", "account").unwrap();
            settle(&peer);
            assert_eq!(game_sync::tips(&peer, "local", "account").unwrap(), prior);
            assert_eq!(remote.fields["freezes"], 1);
        }
        let peer_raw: String = peer
            .query_row("SELECT payload_json FROM game_state", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            game_projection::account_base(&serde_json::from_str::<Value>(&peer_raw).unwrap())
                .unwrap(),
            state
        );
        assert_eq!(
            crate::game::process_pending_events(&mut db, 100)
                .unwrap()
                .processed,
            0
        );
        drop(receiver);
        drop(peer);
        drop(db);
        let reopened = crate::sqlite::open_database(&path).unwrap();
        assert_eq!(
            reopened
                .query_row("SELECT payload_json FROM game_state", [], |r| r
                    .get::<_, String>(0))
                .unwrap(),
            raw
        );
        drop(reopened);
        let reopened = crate::sqlite::open_database(&peer_path).unwrap();
        assert_eq!(
            reopened
                .query_row("SELECT payload_json FROM game_state", [], |r| r
                    .get::<_, String>(0))
                .unwrap(),
            peer_raw
        );
        drop(reopened);
        std::fs::remove_file(&peer_path).unwrap();
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn game_batch_sale_matches_the_published_unit_price_and_web_balance() {
        let mut source = json!({"gamer": serde_json::from_str::<Value>(
            include_str!("../../src/cloud/__fixtures__/gameLegacyDefaultsV1.json")
        ).unwrap()});
        source["gamer"]["coins"] = json!(163);
        source["gamer"]["items"] = json!({"Зелья": {"Микро зелье здоровья": 3}});
        let (mut db, path, _, _) = seed_with_source(false, Some(source), 0.0);
        db.execute(
            "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem='game'",
            [],
        )
        .unwrap();
        let sale = crate::game::GameApplicationService::inventory_sqlite(
            &mut db,
            "Зелья".into(),
            "Микро зелье здоровья".into(),
            3,
            "sell",
        )
        .unwrap()
        .result
        .unwrap();
        assert_eq!(sale["unit_price"], 21.8);
        assert_eq!(sale["total_price"], 65.4);
        let raw: String = db
            .query_row(
                "SELECT snapshot_json FROM cloud_game_projection WHERE owner_key='account'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let state: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(state["coins"], "228.400000");
        assert_eq!(state["inventory"], json!([]));
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn game_consumable_command_caps_resources_and_removes_used_items() {
        let mut source = json!({"gamer":serde_json::from_str::<Value>(include_str!("../../src/cloud/__fixtures__/gameLegacyDefaultsV1.json")).unwrap()});
        source["gamer"]["health"] = json!(91);
        source["gamer"]["inspiration"] = json!(5);
        source["gamer"]["items"] =
            json!({"Зелья":{"Микро зелье здоровья":2,"Искра вдохновения":2}});
        let (mut db, path, _, _) = seed_with_source(false, Some(source), 0.0);
        db.execute(
            "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem='game'",
            [],
        )
        .unwrap();
        for (item, count) in [("Микро зелье здоровья", 2), ("Искра вдохновения", 1)]
        {
            crate::game::GameApplicationService::inventory_sqlite(
                &mut db,
                "Зелья".into(),
                item.into(),
                count,
                "use",
            )
            .unwrap();
        }
        let raw: String = db
            .query_row(
                "SELECT snapshot_json FROM cloud_game_projection WHERE owner_key='account'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let state: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(state["health"], "100.000000");
        assert_eq!(state["inspiration"], "15.000000");
        assert_eq!(
            state["inventory"],
            json!([{"category":"Зелья","item_id":"Искра вдохновения","count":1}])
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn game_equipment_effects_roundtrip_and_reject_excess_without_spending() {
        let mut source = json!({"gamer":crate::game_projection::defaults()});
        source["gamer"]["items"] = json!({"Предметы":{"Нить ритуала":4,"Медаль качества":1,"Компас рукописи":1,
            "Чернильница потока":2,"Учебник мастерства":1}});
        let (mut db, path, _, _) = seed_with_source(false, Some(source), 0.0);
        db.execute(
            "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem='game'",
            [],
        )
        .unwrap();
        for (item, count) in [
            ("Нить ритуала", 3),
            ("Медаль качества", 1),
            ("Компас рукописи", 1),
            ("Чернильница потока", 2),
            ("Учебник мастерства", 1),
        ] {
            crate::game::GameApplicationService::inventory_sqlite(
                &mut db,
                "Предметы".into(),
                item.into(),
                count,
                "use",
            )
            .unwrap();
        }
        assert!(crate::game::GameApplicationService::inventory_sqlite(
            &mut db,
            "Предметы".into(),
            "Нить ритуала".into(),
            1,
            "use"
        )
        .is_err());
        let raw: String = db
            .query_row(
                "SELECT snapshot_json FROM cloud_game_projection WHERE owner_key='account'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let state: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(
            state["equipment"],
            json!({"shields":3,"medal":1,"ink":1,"compass":1,"mastery":2})
        );
        assert_eq!(state["sessions"]["spark"], true);
        assert_eq!(
            state["inventory"],
            json!([{"category":"Предметы","item_id":"Нить ритуала","count":1}])
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn game_route_token_selects_next_once_without_charging_inspiration() {
        let mut source = json!({"gamer":crate::game_projection::defaults()});
        let option = |kind: &str| {
            json!({"option_id":format!("{kind}:normal"),"date":"2026-12-13",
            "type":kind,"difficulty":"normal","target":2,"progress":0,"completed":false,
            "reward_coins":240,"reward_exp":1000})
        };
        let mut done = option("sessions");
        done["completed"] = json!(true);
        assert!(crate::game::next_daily_option(
            &done,
            &json!([option("sessions"), option("editing")])
        )
        .is_none());
        source["gamer"]["daily_challenge"] = option("editing");
        source["gamer"]["daily_challenge_options"] = json!([option("sessions"), option("editing")]);
        source["gamer"]["items"] = json!({"Предметы":{"Жетон новой цели":2}});
        let (mut db, path, _, _) = seed_with_source(false, Some(source), 0.0);
        db.execute(
            "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem='game'",
            [],
        )
        .unwrap();
        let mut spend = |count| {
            crate::game::GameApplicationService::inventory_sqlite(
                &mut db,
                "Предметы".into(),
                "Жетон новой цели".into(),
                count,
                "use",
            )
        };
        assert!(spend(2).is_err());
        spend(1).unwrap();
        let raw: String = db
            .query_row(
                "SELECT snapshot_json FROM cloud_game_projection WHERE owner_key='account'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let state: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(state["daily"]["current"]["option_id"], "sessions:normal");
        assert_eq!(state["inspiration"], "0.000000");
        assert_eq!(state["inventory"][0]["count"], 1);
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn game_inventory_timed_buffs_and_draws_replay_without_rerolling() {
        let mut source = json!({"gamer":crate::game_projection::defaults()});
        source["gamer"]["items"] =
            json!({"Предметы":{"Лотерейный билет":2},"Зелья":{"Часовое зелье познания":1}});
        let (mut db, path, _, _) = seed_with_source(false, Some(source), 0.0);
        db.execute(
            "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem='game'",
            [],
        )
        .unwrap();
        for (category, item, count) in [
            ("Зелья", "Часовое зелье познания", 1),
            ("Предметы", "Лотерейный билет", 2),
        ] {
            crate::game::GameApplicationService::inventory_sqlite(
                &mut db,
                category.into(),
                item.into(),
                count,
                "use",
            )
            .unwrap();
        }
        let raw: String = db
            .query_row(
                "SELECT snapshot_json FROM cloud_game_projection WHERE owner_key='account'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let state: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(
            state["item_effects"]["potions"][0][0],
            "Часовое зелье познания"
        );
        assert_eq!(state["item_effects"]["draws"].as_array().unwrap().len(), 2);
        let native = crate::game_projection::materialize_account(&json!({}), &state).unwrap();
        assert_eq!(
            crate::game_projection::account_base(&native).unwrap(),
            state
        );
        let mut forged = state["item_effects"]["draws"].clone();
        forged[0]["prize"] = json!(101);
        assert!(crate::game_codec::draw_total(&forged).is_err());
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn game_skill_command_captures_exact_account_spend() {
        let mut source = json!({"gamer":serde_json::from_str::<Value>(include_str!("../../src/cloud/__fixtures__/gameLegacyDefaultsV1.json")).unwrap()});
        source["gamer"]["available_skill_points"] = json!(2);
        let (mut db, path, _, _) = seed_with_source(false, Some(source), 0.0);
        db.execute(
            "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem='game'",
            [],
        )
        .unwrap();
        let request = || crate::game::SkillRequest {
            skill_id: "profitability".into(),
            points: 2,
        };
        crate::game::GameApplicationService::increase_skill_sqlite(&mut db, request()).unwrap();
        assert!(
            crate::game::GameApplicationService::increase_skill_sqlite(&mut db, request()).is_err()
        );
        let raw: String = db
            .query_row(
                "SELECT snapshot_json FROM cloud_game_projection WHERE owner_key='account'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let state: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(state["skills"]["profitability"], 2);
        assert_eq!(state["available_skill_points"], 0);
        assert_eq!(db.query_row("SELECT count(*) FROM cloud_game_events WHERE json_extract(CAST(substr(canonical_frame,21) AS TEXT),'$.action.kind')='skill'", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn global_freeze_production_command_captures_and_rolls_back_atomically() {
        let mut source = json!({"gamer":serde_json::from_str::<Value>(include_str!("../../src/cloud/__fixtures__/gameLegacyDefaultsV1.json")).unwrap()});
        source["gamer"]["items"] = json!({"Предметы":{"Заморозка":2}});
        // Fixture initialization is isolated; the operation below is the real command.
        let (db0, path0, _, _) = seed_kind(false);
        let day = crate::streaks::logical_writing_day(&db0).unwrap();
        drop(db0);
        let _ = std::fs::remove_file(&path0);
        let yesterday =
            crate::streaks::date_from_days(crate::streaks::date_days(&day).unwrap() - 1);
        source["global_streak"] = json!({"global_streaks":[yesterday],"max_global_streak":1,"global_streak_status":"Active"});
        let (mut db, path, scope, _) = seed_with_source(true, Some(source), 0.0);
        db.execute(
            "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem='game'",
            [],
        )
        .unwrap();
        let old: String = db
            .query_row("SELECT payload_json FROM game_state", [], |r| r.get(0))
            .unwrap();
        let peer_path = path.parent().unwrap().join("peer.sqlite");
        db.execute("VACUUM INTO ?1", [peer_path.to_str().unwrap()])
            .unwrap();
        let peer_scope = metadata::MetadataScope {
            account_id: scope.account_id.clone(),
            canonical_user_id: scope.canonical_user_id.clone(),
            device_id: metadata::new_event_id().unwrap(),
        };
        let peer = crate::sqlite::open_database(&peer_path).unwrap();
        peer.execute(
            "UPDATE cloud_sync_state SET device_id=?1 WHERE account_id='local'",
            [&peer_scope.device_id],
        )
        .unwrap();
        let tips = game_sync::tips(&db, "local", "account").unwrap();
        db.execute_batch("CREATE TRIGGER freeze_abort BEFORE UPDATE ON game_state BEGIN SELECT RAISE(ABORT,'freeze interrupted'); END;").unwrap();
        assert!(crate::game::GameApplicationService::freeze_global_sqlite(&mut db).is_err());
        assert_eq!(
            db.query_row("SELECT payload_json FROM game_state", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            old
        );
        assert_eq!(game_sync::tips(&db, "local", "account").unwrap(), tips);
        db.execute_batch("DROP TRIGGER freeze_abort").unwrap();
        crate::game::GameApplicationService::freeze_global_sqlite(&mut db).unwrap();
        let (id,frame):(String,Vec<u8>)=db.query_row("SELECT event_id,canonical_frame FROM cloud_game_events WHERE scope='account' AND revision=2",[],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
        let e = game_codec::unframe(&frame, false).unwrap();
        assert_eq!(e["action"]["kind"], "freeze");
        let after = game_sync::rebuild_chain(&db, "local", "account", &id).unwrap();
        assert_eq!(
            after["global_streak"]["history"].as_array().unwrap().len(),
            2
        );
        assert_eq!(after["inventory"][0]["count"], 1);
        assert_eq!(
            game_projection::account_base(
                &serde_json::from_str::<Value>(
                    &db.query_row("SELECT payload_json FROM game_state", [], |r| r
                        .get::<_, String>(0))
                        .unwrap()
                )
                .unwrap()
            )
            .unwrap(),
            after
        );
        assert!(crate::game::GameApplicationService::freeze_global_sqlite(&mut db).is_err());
        peer.execute("INSERT INTO cloud_sync_account_inbox(account_id,event_id,canonical_user_id,scope,server_sequence,device_id,entity_id,entity_type,operation,sync_revision,updated_at,crypto_version,aad_version,nonce,ciphertext,received_at) VALUES('local',?1,?2,'account',4,?3,?4,'account_game','upsert',2,?5,2,2,zeroblob(24),zeroblob(32),?5)",params![id,scope.canonical_user_id,scope.device_id,e["header"]["entity_id"].as_str(),e["header"]["updated_at"].as_str()]).unwrap();
        let mut receiver =
            crate::sqlite::open_privileged_remote_apply_database(&peer_path).unwrap();
        peer.execute_batch("CREATE TRIGGER peer_freeze_abort BEFORE INSERT ON cloud_game_apply_ledger BEGIN SELECT RAISE(ABORT,'peer interrupted'); END;").unwrap();
        assert!(game_sync::apply(
            &mut receiver,
            &peer_scope,
            &frame,
            &[0; 24],
            &[0; 32],
            false
        )
        .is_err());
        assert_eq!(
            peer.query_row("SELECT payload_json FROM game_state", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            old
        );
        assert_eq!(game_sync::tips(&peer, "local", "account").unwrap(), tips);
        peer.execute_batch("DROP TRIGGER peer_freeze_abort")
            .unwrap();
        assert_eq!(
            game_sync::apply(
                &mut receiver,
                &peer_scope,
                &frame,
                &[0; 24],
                &[0; 32],
                false
            )
            .unwrap(),
            "applied"
        );
        assert_eq!(
            game_sync::apply(
                &mut receiver,
                &peer_scope,
                &frame,
                &[0; 24],
                &[0; 32],
                false
            )
            .unwrap(),
            "applied"
        );
        let peer_raw: String = peer
            .query_row("SELECT payload_json FROM game_state", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            game_projection::account_base(&serde_json::from_str::<Value>(&peer_raw).unwrap())
                .unwrap(),
            after
        );
        assert_eq!(
            peer.query_row(
                "SELECT count(*) FROM cloud_game_apply_ledger WHERE event_id=?1",
                [&id],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        drop(receiver);
        drop(peer);
        let peer = crate::sqlite::open_database(&peer_path).unwrap();
        assert_eq!(
            game_sync::rebuild_chain(&peer, "local", "account", &id).unwrap(),
            after
        );
        drop(peer);
        std::fs::remove_file(&peer_path).unwrap();
        assert_eq!(game_sync::tips(&db, "local", "account").unwrap(), vec![id]);
        drop(db);
        let reopened = crate::sqlite::open_database(&path).unwrap();
        assert_eq!(
            game_sync::tips(&reopened, &scope.account_id, "account")
                .unwrap()
                .len(),
            1
        );
        drop(reopened);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn active_account_loss_is_atomic_and_self_echo_matches() {
        let mut source = json!({"gamer":serde_json::from_str::<Value>(include_str!("../../src/cloud/__fixtures__/gameLegacyDefaultsV1.json")).unwrap(),"global_streak":{"global_streaks":["2026-10-01","2026-10-02","2026-10-03"],"max_global_streak":3,"global_streak_status":"Go"}});
        source["gamer"]["health"] = json!(100.0);
        let (mut db, path, scope, _) = seed_with_source(true, Some(source), 0.0);
        let before: String = db
            .query_row("SELECT payload_json FROM game_state", [], |r| r.get(0))
            .unwrap();
        let tip_before = game_sync::tips(&db, "local", "account").unwrap();
        {
            let tx = db.transaction().unwrap();
            assert!(crate::game::refresh_global_loss(
                &tx,
                "2026-10-08",
                "2026-10-09T01:00:00.000000Z"
            )
            .unwrap());
            let local = crate::daily_goals::game_state(&tx).unwrap();
            assert_eq!(
                local["notifications"]["last_streak_loss"]["writing_day"],
                "2026-10-08"
            );
            let account = game_projection::account_base(&local).unwrap();
            assert_eq!(account["global_streak"]["lost_day"], "2026-10-05");
            assert!(account.get("notifications").is_none());
        }
        assert_eq!(
            db.query_row("SELECT payload_json FROM game_state", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            before
        );
        assert_eq!(
            game_sync::tips(&db, "local", "account").unwrap(),
            tip_before
        );
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM cloud_game_events WHERE revision=2 AND scope='account'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM cloud_game_write_intents", [], |r| r
                .get::<_, i64>(
                0
            ))
            .unwrap(),
            0
        );
        {
            let tx = db.transaction().unwrap();
            assert!(crate::game::refresh_global_loss(
                &tx,
                "2026-10-05",
                "2026-10-05T00:00:00.000000Z"
            )
            .unwrap());
            tx.commit().unwrap();
        }
        let after: String = db
            .query_row("SELECT payload_json FROM game_state", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&after).unwrap()["gamer"]["health"],
            85.0
        );
        assert_eq!(
            serde_json::from_str::<Value>(&after).unwrap()["notifications"]["new"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let (id,frame):(String,Vec<u8>)=db.query_row("SELECT event_id,canonical_frame FROM cloud_game_events WHERE revision=2 AND scope='account'",[],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
        let event = game_codec::unframe(&frame, false).unwrap();
        assert_eq!(event["version"], 2);
        assert_eq!(event["action"]["project_action_ids"], json!([]));
        assert_eq!(
            db.query_row(
                "SELECT payload_json FROM cloud_game_write_intents WHERE event_id=?1",
                [&id],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            after
        );
        assert!(!crate::game::refresh_global_loss(
            &db,
            "2026-10-06",
            "2026-10-06T00:00:00.000000Z"
        )
        .unwrap());
        db.execute("INSERT INTO cloud_sync_account_inbox(account_id,event_id,canonical_user_id,scope,server_sequence,device_id,entity_id,entity_type,operation,sync_revision,updated_at,crypto_version,aad_version,nonce,ciphertext,received_at) VALUES('local',?1,?2,'account',20,?3,?4,'account_game','upsert',2,?5,2,2,zeroblob(24),zeroblob(32),?5)",params![id,scope.canonical_user_id,scope.device_id,event["header"]["entity_id"].as_str(),event["header"]["updated_at"].as_str()]).unwrap();
        game_sync::seal(&db, "local", &id, &frame, &[0; 24], &[0; 32]).unwrap();
        let mut privileged = crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
        assert_eq!(
            game_sync::apply(&mut privileged, &scope, &frame, &[0; 24], &[0; 32], false).unwrap(),
            "applied"
        );
        assert_eq!(
            game_sync::apply(&mut privileged, &scope, &frame, &[0; 24], &[0; 32], false).unwrap(),
            "applied"
        );
        let current: String = db
            .query_row("SELECT payload_json FROM game_state", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&current).unwrap()["gamer"]["health"],
            85.0
        );
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM cloud_game_events WHERE revision=2 AND scope='account'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert_ne!(before, after);
        drop(privileged);
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn game_local_reward_requires_a_current_choice_and_verified_project_history() {
        for scenario in [
            "confirmed",
            "new_local_change",
            "changed_projection",
            "another_blocker",
            "unknown_mutation",
        ] {
            let (mut db, path, scope, _) = seed();
            db.execute(
                "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem='game'",
                [],
            )
            .unwrap();
            // A reward for an unconnected project changes the account without
            // an uploadable action. The compatibility trigger retains it.
            if scenario == "unknown_mutation" {
                db.execute("UPDATE game_state SET payload_json=json_set(payload_json,'$.gamer.coins',12345)", []).unwrap();
            } else {
                db.execute("INSERT INTO projects(id,name,infinite,unit,status,payload_json) VALUES('local-book','Book',1,'symbols','active','{}')", []).unwrap();
                db.execute("INSERT INTO project_order VALUES('local-book',1)", [])
                    .unwrap();
                db.execute("INSERT INTO domain_events(event_id,event_type,project_id,progress_id,delta_symbols,context_json,created_at) VALUES('local-writing','ProgressAdded','local-book','entry',1000,'{}',?1)", [NOW]).unwrap();
                assert_eq!(
                    crate::game::process_pending_events(&mut db, 1)
                        .unwrap()
                        .processed,
                    1
                );
            }
            let insert_inbox = |db: &Connection, event: &Value, seq: i64, ciphertext: &[u8]| {
                let h = &event["header"];
                db.execute("INSERT INTO cloud_sync_account_inbox(account_id,event_id,canonical_user_id,scope,server_sequence,device_id,entity_id,entity_type,operation,sync_revision,updated_at,crypto_version,aad_version,nonce,ciphertext,received_at) VALUES('local',?1,?2,'account',?3,?4,?5,'account_game','upsert',?6,?7,2,2,zeroblob(24),?8,?7)",
                    params![h["event_id"].as_str(),scope.canonical_user_id,seq,h["device_id"].as_str(),h["entity_id"].as_str(),h["revision"].as_i64(),NOW,ciphertext]).unwrap();
            };
            let blocked = |db: &Connection| {
                db.query_row(
                "SELECT count(*) FROM cloud_game_migrations WHERE lifecycle='blocked' AND owner_key!='account'",
                [], |r| r.get::<_, i64>(0),
            ).unwrap()
            };
            let mut receiver = crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
            let prior = game_sync::tips(&db, "local", "account").unwrap();
            let remote = metadata::new_event_id().unwrap();
            let mut header = game_migration::header(
                &db,
                &scope,
                None,
                None,
                &remote,
                &prior,
                "native-game-v1",
                NOW,
            )
            .unwrap();
            header["device_id"] = json!(metadata::new_event_id().unwrap());
            let peer = json!({"version":1,"header":header,"action":{"kind":"resolution","selected_event_id":prior[0]}});
            let frame = game_codec::frame(&peer).unwrap();
            let cipher = vec![2; frame.len() + 16];
            insert_inbox(&db, &peer, 4, &cipher);
            assert_eq!(
                game_sync::apply(&mut receiver, &scope, &frame, &[0; 24], &cipher, false).unwrap(),
                "conflict_preserved"
            );
            assert_eq!(blocked(&db), 1);
            let raw: String = db
                .query_row(
                    "SELECT snapshot_json FROM cloud_game_projection WHERE owner_key='account'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let id = crate::game_control::decide(
                &mut db,
                &scope,
                "account",
                std::slice::from_ref(&remote),
                &serde_json::from_str(&raw).unwrap(),
                &remote,
                NOW,
            )
            .unwrap();
            let frame: Vec<u8> = db
                .query_row(
                    "SELECT canonical_frame FROM cloud_game_events WHERE event_id=?1",
                    [&id],
                    |r| r.get(0),
                )
                .unwrap();
            let cipher = vec![3; frame.len() + 16];
            crate::game_transport::seal(&mut db, &scope, &id, &frame, &[0; 24], &cipher).unwrap();
            crate::game_transport::receipt(&mut db, &scope, &id, 5, false, NOW).unwrap();
            assert_eq!(blocked(&db), 1);
            let later_id = metadata::new_event_id().unwrap();
            match scenario {
                "new_local_change" => {
                    db.execute("UPDATE game_state SET payload_json=json_set(payload_json,'$.gamer.coins',12346)", []).unwrap();
                }
                "changed_projection" => {
                    db.execute("UPDATE cloud_game_projection SET snapshot_json='{}' WHERE owner_key!='account'", []).unwrap();
                }
                "another_blocker" => {
                    db.execute("INSERT INTO cloud_game_blockers VALUES('local','account',?1,'game_parent_unknown')", [&later_id]).unwrap();
                }
                _ => {}
            }
            insert_inbox(
                &db,
                &game_codec::unframe(&frame, false).unwrap(),
                5,
                &cipher,
            );
            for _ in 0..2 {
                let status =
                    game_sync::apply(&mut receiver, &scope, &frame, &[0; 24], &cipher, false)
                        .unwrap();
                assert_eq!(
                    status,
                    if scenario == "new_local_change" {
                        "conflict_preserved"
                    } else {
                        "applied"
                    }
                );
                assert_eq!(
                    blocked(&db),
                    i64::from(!matches!(scenario, "confirmed" | "another_blocker")),
                    "{scenario}"
                );
                let count = |table: &str| {
                    db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| {
                        r.get::<_, i64>(0)
                    })
                    .unwrap()
                };
                assert!(count("cloud_game_local_mutations") >= 1);
                assert_eq!(count("cloud_game_rewards"), 0);
                if scenario == "confirmed" {
                    assert_eq!(count("cloud_game_blockers"), 0);
                    assert_eq!(
                        db.query_row(
                            "SELECT count(*) FROM cloud_game_migrations WHERE lifecycle='active'",
                            [],
                            |r| r.get::<_, i64>(0)
                        )
                        .unwrap(),
                        2
                    );
                } else {
                    assert!(count("cloud_game_blockers") > 0);
                    assert_eq!(
                        db.query_row(
                            "SELECT count(*) FROM cloud_game_migrations WHERE lifecycle='active'",
                            [],
                            |r| r.get::<_, i64>(0)
                        )
                        .unwrap(),
                        0
                    );
                }
            }
            if scenario == "another_blocker" {
                let mut header = game_migration::header(
                    &db,
                    &scope,
                    None,
                    None,
                    &later_id,
                    std::slice::from_ref(&id),
                    "native-game-v1",
                    NOW,
                )
                .unwrap();
                header["device_id"] = peer["header"]["device_id"].clone();
                let later = json!({"version":1,"header":header,"action":{"kind":"resolution","selected_event_id":id}});
                let frame = game_codec::frame(&later).unwrap();
                let cipher = vec![4; frame.len() + 16];
                insert_inbox(&db, &later, 6, &cipher);
                assert_eq!(
                    game_sync::apply(&mut receiver, &scope, &frame, &[0; 24], &cipher, false)
                        .unwrap(),
                    "applied"
                );
                assert_eq!(
                    db.query_row(
                        "SELECT count(*) FROM cloud_game_migrations WHERE lifecycle='active'",
                        [],
                        |r| r.get::<_, i64>(0)
                    )
                    .unwrap(),
                    2
                );
            }
            drop(receiver);
            drop(db);
            std::fs::remove_file(path).unwrap();
        }
    }

    fn insert_game_inbox(db: &Connection, event: &Value, seq: i64, ciphertext: &[u8]) {
        let h = &event["header"];
        if h["scope"] == "project" {
            db.execute("INSERT INTO cloud_sync_inbox(account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,operation,sync_revision,updated_at,state,received_at) VALUES('local',?1,?2,?3,'P1',?4,'project_game','event',?5,?6,'received',?6)",params![h["event_id"].as_str(),seq,h["device_id"].as_str(),h["entity_id"].as_str(),h["revision"].as_i64(),h["updated_at"].as_str()]).unwrap();
            db.execute("INSERT OR IGNORE INTO cloud_sync_event_objects VALUES('local',?1,1,1,zeroblob(24),?2,?3)",params![h["event_id"].as_str(),ciphertext,h["updated_at"].as_str()]).unwrap();
        } else {
            db.execute("INSERT INTO cloud_sync_account_inbox(account_id,event_id,canonical_user_id,scope,server_sequence,device_id,entity_id,entity_type,operation,sync_revision,updated_at,crypto_version,aad_version,nonce,ciphertext,received_at) VALUES('local',?1,?2,'account',?3,?4,?5,'account_game','upsert',?6,?7,2,2,zeroblob(24),?8,?7)",
                    params![h["event_id"].as_str(),h["account_id"].as_str(),seq,h["device_id"].as_str(),h["entity_id"].as_str(),h["revision"].as_i64(),h["updated_at"].as_str(),ciphertext]).unwrap();
        }
    }

    #[test]
    fn game_auto_local_change_preserves_and_recovers_a_concurrent_project_fork() {
        let (mut db, path, scope, _) = seed();
        db.execute(
            "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem='game'",
            [],
        )
        .unwrap();
        let mut receiver = crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
        let frame: Vec<u8> = db
            .query_row(
                "SELECT canonical_frame FROM cloud_game_events WHERE scope='project'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let mut peer = game_codec::unframe(&frame, true).unwrap();
        peer["header"] = game_migration::header(
            &db,
            &scope,
            Some("P1"),
            None,
            &metadata::new_event_id().unwrap(),
            &[],
            "legacy-game-v1",
            "2099-01-01T00:00:00.000000Z",
        )
        .unwrap();
        peer["header"]["device_id"] = json!(metadata::new_event_id().unwrap());
        let frame = game_codec::frame(&peer).unwrap();
        let cipher = vec![2; frame.len() + 16];
        insert_game_inbox(&db, &peer, 4, &cipher);
        assert_eq!(
            game_sync::apply(&mut receiver, &scope, &frame, &[0; 24], &cipher, true).unwrap(),
            "conflict_preserved"
        );
        // This compatibility write masks the previous project conflict in the
        // migration status. Both project tips and the blocker remain durable.
        db.execute(
            "UPDATE game_state SET payload_json=json_set(payload_json,'$.gamer.inflation',3)",
            [],
        )
        .unwrap();
        assert_eq!(
            game_sync::tips(&db, "local", &game_sync::owner(&peer))
                .unwrap()
                .len(),
            2
        );
        for seq in 5..=6 {
            assert_eq!(
                game_sync::reconcile_latest(&mut db, &scope, NOW)
                    .unwrap()
                    .queued,
                1
            );
            assert_eq!(
                game_sync::reconcile_latest(&mut db, &scope, NOW)
                    .unwrap()
                    .queued,
                0
            );
            let (id,frame,project):(String,Vec<u8>,bool)=db.query_row("SELECT event_id,canonical_frame,scope='project' FROM cloud_game_events WHERE state='unsealed'",[],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
            let event = game_codec::unframe(&frame, project).unwrap();
            assert_eq!(event["action"]["kind"], "resolution");
            if project {
                assert_eq!(
                    event["action"]["selected_event_id"],
                    peer["header"]["event_id"]
                );
                assert_eq!(event["header"]["parents"].as_array().unwrap().len(), 2);
            }
            let cipher = vec![3; frame.len() + 16];
            crate::game_transport::seal(&mut db, &scope, &id, &frame, &[0; 24], &cipher).unwrap();
            crate::game_transport::receipt(&mut db, &scope, &id, seq, false, NOW).unwrap();
            insert_game_inbox(&db, &event, seq, &cipher);
            assert_eq!(
                game_sync::apply(&mut receiver, &scope, &frame, &[0; 24], &cipher, project)
                    .unwrap(),
                "applied"
            );
            assert!(game_sync::ack_proven(&db, "local", seq).unwrap());
        }
        assert_eq!(
            game_sync::reconcile_latest(&mut db, &scope, NOW)
                .unwrap()
                .queued,
            0
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_blockers", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(db.query_row("SELECT count(*) FROM cloud_game_migrations m JOIN cloud_game_projection p USING(account_id,owner_key) WHERE m.lifecycle='active' AND m.candidate_id=p.head_event_id",[],|r|r.get::<_,i64>(0)).unwrap(),2);
        drop(receiver);
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn game_auto_local_withdrawal_requires_exact_legacy_settlement_and_echo() {
        for scenario in ["withdraw", "inflated", "wrong_notice", "paid_on_peer"] {
            let mut savings = json!({"credit":[],"deposits":[],"score":850,
                "open":["2000-01-01",1000,7,1000,123,20,"2000-01-05",[["2000-01-05",20]]]});
            let mut initial = json!({"gamer":game_projection::defaults()});
            initial["gamer"]["coins"] = json!(100);
            initial["gamer"]["bank_account"] = crate::game_legacy::bank(&savings).unwrap();
            let (mut db, path, scope, _) = seed_with_source(false, Some(initial), 100.0);
            db.execute(
                "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem='game'",
                [],
            )
            .unwrap();
            // Recreate a pre-writer save captured by the compatibility trigger.
            // The stored interest is already net of the earlier withdrawal.
            crate::game::GameApplicationService::mutate_portable_sqlite(
                &mut db,
                false,
                None,
                |state, _, now| {
                    savings["closed"] = json!(now);
                    state["gamer"]["bank_account"] = crate::game_legacy::archived(
                        &savings,
                        game_projection::defaults()["bank_account"].clone(),
                    )
                    .unwrap();
                    state["gamer"]["coins"] =
                        json!(if scenario == "inflated" { 214.3 } else { 212.3 });
                    let message = if scenario == "wrong_notice" {
                        "another command"
                    } else {
                        "Банковская операция выполнена."
                    };
                    Ok((Some(message.into()), None))
                },
            )
            .unwrap();
            let state = |db: &Connection| -> Value {
                let raw: String = db
                    .query_row("SELECT payload_json FROM game_state WHERE id=1", [], |r| {
                        r.get(0)
                    })
                    .unwrap();
                serde_json::from_str(&raw).unwrap()
            };
            let blocked = |db: &Connection| -> bool {
                db.query_row("SELECT EXISTS(SELECT 1 FROM cloud_game_blockers WHERE code='game_unsupported_local_mutation')", [], |r| r.get(0)).unwrap()
            };
            let current = state(&db);
            let base = game_projection::account_base(&current).unwrap();
            if scenario == "withdraw" {
                db.execute_batch("INSERT INTO settings(key,value_json) VALUES('global_streak','true'),('game_mode','true')").unwrap();
                let event = activate_progress(&mut db, &path, &scope);
                crate::with_test_sqlite_root(path.parent().unwrap(), || {
                    crate::add_progress_sqlite("P1".into(), None, 100., None, Some(vec![event]))
                })
                .unwrap();
                db.execute("UPDATE domain_events SET created_at=strftime('%Y-%m-%dT%H:%M:%SZ',created_at,'+5 seconds') WHERE event_type='ProgressAdded'", []).unwrap();
                for _ in 0..2 {
                    let result = crate::game::process_pending_events(&mut db, 100).unwrap();
                    assert_eq!((result.processed, result.failed), (0, 0));
                    assert!(db.query_row("SELECT status='pending' AND attempt_count=0 AND processed_at IS NULL FROM domain_events WHERE event_type='ProgressAdded'", [], |r| r.get::<_,bool>(0)).unwrap());
                }
            }
            let mut receiver = crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
            if scenario == "paid_on_peer" {
                let heads = game_sync::tips(&db, "local", "account").unwrap();
                let mut header = game_migration::header(
                    &db,
                    &scope,
                    None,
                    None,
                    &metadata::new_event_id().unwrap(),
                    &heads,
                    "legacy-game-v1",
                    NOW,
                )
                .unwrap();
                header["device_id"] = json!(metadata::new_event_id().unwrap());
                let mut peer = json!({"version":19,"header":header,
                    "action":{"kind":"adopt_local","base":base}});
                peer["action"]["base"]["legacy"]["savings"]["closed"] =
                    json!("2026-10-03T00:00:00Z");
                let frame = game_codec::frame(&peer).unwrap();
                let cipher = vec![2; frame.len() + 16];
                insert_game_inbox(&db, &peer, 4, &cipher);
                assert_eq!(
                    game_sync::apply(&mut receiver, &scope, &frame, &[0; 24], &cipher, false)
                        .unwrap(),
                    "conflict_preserved"
                );
            }
            let result = game_sync::reconcile_latest(&mut db, &scope, NOW).unwrap();
            assert_eq!(
                result.queued,
                usize::from(scenario == "withdraw"),
                "{scenario}"
            );
            assert!(blocked(&db));
            assert_eq!(state(&db), current);
            if result.queued == 1 {
                let (id, frame): (String, Vec<u8>) = db.query_row(
                    "SELECT event_id,canonical_frame FROM cloud_game_events WHERE state='unsealed'",
                    [], |r| Ok((r.get(0)?, r.get(1)?)),
                ).unwrap();
                let decision = game_codec::unframe(&frame, false).unwrap();
                assert_eq!(decision["action"]["kind"], "adopt_local");
                assert_eq!(decision["action"]["base"], base);
                let cipher = vec![3; frame.len() + 16];
                crate::game_transport::seal(&mut db, &scope, &id, &frame, &[0; 24], &cipher)
                    .unwrap();
                crate::game_transport::receipt(&mut db, &scope, &id, 5, false, NOW).unwrap();
                assert!(blocked(&db));
                insert_game_inbox(&db, &decision, 5, &cipher);
                for _ in 0..2 {
                    assert_eq!(
                        game_sync::apply(&mut receiver, &scope, &frame, &[0; 24], &cipher, false)
                            .unwrap(),
                        "applied"
                    );
                    // The echo writes canonical JSON (e.g. 1.0 becomes 1).
                    assert_eq!(canonical(&state(&db)), canonical(&current));
                    assert_eq!(game_projection::account_base(&state(&db)).unwrap(), base);
                    assert!(!blocked(&db));
                }
                drop(db);
                db = crate::sqlite::open_database(&path).unwrap();
                assert!(crate::sync_work::families(&db, "local", true)
                    .unwrap()
                    .contains(&"game_conflict".into()));
                crate::game_control::ordinary(
                    &mut db,
                    &scope,
                    crate::game_control::Request::Reconcile { now: NOW.into() },
                )
                .unwrap();
                assert!(!crate::game::has_resumable_rewards(&db, "local").unwrap());
                assert_eq!(
                    crate::game::process_pending_events(&mut db, 100)
                        .unwrap()
                        .processed,
                    0
                );
                let at:String=db.query_row("SELECT created_at FROM domain_events WHERE event_type='ProgressAdded' AND status='processed' AND last_error IS NULL",[],|r|r.get(0)).unwrap();
                let frame:Vec<u8>=db.query_row("SELECT canonical_frame FROM cloud_game_events WHERE state='unsealed' AND scope='project'",[],|r|r.get(0)).unwrap();
                assert_eq!(
                    game_codec::unframe(&frame, true).unwrap()["header"]["updated_at"],
                    crate::document_sync::timestamp(&at).unwrap()
                );
                let updated = game_projection::account_base(&state(&db)).unwrap();
                assert_eq!(
                    updated["global_streak"]["history"]
                        .as_array()
                        .unwrap()
                        .len(),
                    1
                );
                assert!(updated["experience"] != base["experience"]);
                assert!(updated["coins"] != base["coins"]);
                assert!(!blocked(&db));
            }
            drop(receiver);
            drop(db);
            std::fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn game_auto_local_rewards_keep_verified_actions_until_exact_echo() {
        for scenario in [
            "local",
            "remote",
            "both_earned",
            "in_flight",
            "local_successor",
            "equivalent",
            "trade",
            "double_sale",
            "double_sale_rebuy",
            "double_sale_in_flight",
            "invalid_trade",
            "new_change",
            "changed_account",
            "retry_projection",
            "unproven_before_reward",
            "developer",
        ] {
            let double_sale = matches!(
                scenario,
                "double_sale" | "double_sale_rebuy" | "double_sale_in_flight"
            );
            let in_flight = matches!(scenario, "in_flight" | "double_sale_in_flight");
            let (mut db, path, scope, _) =
                if double_sale || matches!(scenario, "trade" | "invalid_trade") {
                    let mut initial = json!({"gamer":serde_json::from_str::<Value>(
                    include_str!("../../src/cloud/__fixtures__/gameLegacyDefaultsV1.json")
                ).unwrap()});
                    initial["gamer"]["level"] = json!(3);
                    initial["gamer"]["coins"] = json!(10000);
                    if double_sale {
                        initial["gamer"]["items"] = json!({"Парфюм":{"Paper Dove":1}});
                    }
                    seed_with_source(true, Some(initial), 0.0)
                } else {
                    seed()
                };
            db.execute(
                "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem='game'",
                [],
            )
            .unwrap();
            let state = |db: &Connection| -> Value {
                let raw: String = db
                    .query_row("SELECT payload_json FROM game_state WHERE id=1", [], |r| {
                        r.get(0)
                    })
                    .unwrap();
                serde_json::from_str(&raw).unwrap()
            };
            let count = |db: &Connection, table: &str| -> i64 {
                db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                    .unwrap()
            };
            let original = game_projection::account_base(&state(&db)).unwrap();
            if scenario == "equivalent" {
                db.execute("UPDATE game_state SET payload_json=json_set(payload_json,'$.gamer.inflation',3)", []).unwrap();
            } else {
                if scenario == "unproven_before_reward" {
                    db.execute("UPDATE game_state SET payload_json=json_set(payload_json,'$.gamer.coins',12345)", []).unwrap();
                }
                db.execute("INSERT INTO projects(id,name,infinite,unit,status,payload_json) VALUES('local-book','Book',1,'symbols','active','{}')", []).unwrap();
                db.execute("INSERT INTO project_order VALUES('local-book',1)", [])
                    .unwrap();
                for n in 1..=2 {
                    db.execute("INSERT INTO domain_events(event_id,event_type,project_id,progress_id,delta_symbols,context_json,created_at) VALUES(?1,'ProgressAdded','local-book',?2,1000,'{}',?3)", params![format!("writing-{n}"),format!("entry-{n}"),NOW]).unwrap();
                    assert_eq!(
                        crate::game::process_pending_events(&mut db, 1)
                            .unwrap()
                            .processed,
                        1
                    );
                }
            }
            if scenario == "developer" {
                game_sync::record_developer_override(&db, &state(&db), NOW).unwrap();
            }
            let mut receiver = crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
            let mut echo_seq = 4;
            if !matches!(scenario, "equivalent" | "local_successor") {
                let prior = game_sync::tips(&db, "local", "account").unwrap();
                let at = if matches!(scenario, "remote" | "both_earned" | "changed_account") {
                    "2099-01-01T00:00:00.000000Z"
                } else {
                    "2000-01-01T00:00:00.000000Z"
                };
                let mut header = game_migration::header(
                    &db,
                    &scope,
                    None,
                    None,
                    &metadata::new_event_id().unwrap(),
                    &prior,
                    "legacy-game-v1",
                    at,
                )
                .unwrap();
                header["device_id"] = json!(metadata::new_event_id().unwrap());
                let mut peer = json!({"version":game_codec::account_version(&original),"header":header,
                    "action":{"kind":"adopt_local","base":original}});
                if scenario == "both_earned" {
                    let before =
                        crate::progress_codec::micros(original["coins"].as_str().unwrap()).unwrap();
                    peer["action"]["base"]["coins"] =
                        json!(crate::progress_codec::decimal(before + 1_000_000_000_000));
                }
                if double_sale {
                    // The peer sold the only bottle for 1500 and separately earned 37.
                    peer["action"]["base"]["inventory"] = json!([]);
                    peer["action"]["base"]["coins"] = json!("11537.000000");
                }
                let frame = game_codec::frame(&peer).unwrap();
                let cipher = vec![2; frame.len() + 16];
                insert_game_inbox(&db, &peer, 4, &cipher);
                assert_eq!(
                    game_sync::apply(&mut receiver, &scope, &frame, &[0; 24], &cipher, false)
                        .unwrap(),
                    "conflict_preserved",
                );
                echo_seq += 1;
            }
            if scenario == "trade" {
                let initial = state(&db);
                for (name, operation) in [
                    ("Paper Dove", "buy"),
                    ("Lavender Margins", "buy"),
                    ("Paper Dove", "sell"),
                ] {
                    crate::game::GameApplicationService::inventory_sqlite(
                        &mut db,
                        "Парфюм".into(),
                        name.into(),
                        1,
                        operation,
                    )
                    .unwrap();
                }
                let changed = state(&db);
                assert_eq!(changed["gamer"]["items"]["Парфюм"]["Lavender Margins"], 1);
                assert!(changed["gamer"]["items"]["Парфюм"]["Paper Dove"].is_null());
                assert!(changed["gamer"]["coins"].as_f64() < initial["gamer"]["coins"].as_f64());
            }
            if double_sale {
                // Both writing rewards and the subsequent purchase survive. A
                // repurchase hides the duplicate sale in a net inventory diff.
                let before = game_projection::account_base(&state(&db)).unwrap();
                let earned =
                    crate::progress_codec::micros(before["coins"].as_str().unwrap()).unwrap();
                assert!(earned > 10_000_000_000);
                let (item, cost) = if scenario == "double_sale_rebuy" {
                    ("Paper Dove", 2_600_000_000_i128)
                } else {
                    ("Lavender Margins", 1_950_000_000_i128)
                };
                for (name, operation) in [("Paper Dove", "sell"), (item, "buy")] {
                    crate::game::GameApplicationService::inventory_sqlite(
                        &mut db,
                        "Парфюм".into(),
                        name.into(),
                        1,
                        operation,
                    )
                    .unwrap();
                }
                let changed = game_projection::account_base(&state(&db)).unwrap();
                assert_eq!(
                    changed["inventory"],
                    json!([{"category":"Парфюм","item_id":item,"count":1}])
                );
                assert_eq!(
                    changed["coins"],
                    crate::progress_codec::decimal(earned + 1_500_000_000 - cost)
                );
            }
            if scenario == "invalid_trade" {
                // A plausible notice and inventory change without the debit.
                crate::game::GameApplicationService::mutate_portable_sqlite(
                    &mut db,
                    false,
                    None,
                    |state, _, _| {
                        state["gamer"]["items"]["Парфюм"]["Paper Dove"] = json!(1);
                        Ok((Some("Куплено: Paper Dove x1.".into()), None))
                    },
                )
                .unwrap();
            }
            let local = state(&db);
            let mut portable = game_projection::account_base(&local).unwrap();
            let include_peer_earnings = |projection: &mut Value| {
                if double_sale {
                    let coins =
                        crate::progress_codec::micros(projection["coins"].as_str().unwrap())
                            .unwrap();
                    projection["coins"] = json!(crate::progress_codec::decimal(coins + 37_000_000));
                }
            };
            include_peer_earnings(&mut portable);
            if scenario == "both_earned" {
                let earned =
                    crate::progress_codec::micros(portable["coins"].as_str().unwrap()).unwrap();
                portable["coins"] =
                    json!(crate::progress_codec::decimal(earned + 1_000_000_000_000));
            }
            let retained = count(&db, "cloud_game_local_mutations");
            assert!(retained > 0);
            let decision = game_sync::reconcile_latest(&mut db, &scope, NOW).unwrap();
            assert_eq!(decision.archived, usize::from(double_sale), "{scenario}");
            let queued = decision.queued;
            assert_eq!(state(&db), local);
            if matches!(
                scenario,
                "unproven_before_reward" | "developer" | "invalid_trade"
            ) {
                assert_eq!(queued, 0, "{scenario}");
                assert!(count(&db, "cloud_game_blockers") > 0);
                assert_eq!(count(&db, "cloud_game_decisions"), 0);
            } else {
                assert_eq!(queued, 1, "{scenario}");
                assert_eq!(
                    game_sync::reconcile_latest(&mut db, &scope, NOW)
                        .unwrap()
                        .queued,
                    0
                );
                let (id, frame): (String,Vec<u8>) = db.query_row(
                    "SELECT event_id,canonical_frame FROM cloud_game_events WHERE state='unsealed'",
                    [], |r| Ok((r.get(0)?, r.get(1)?)),
                ).unwrap();
                let decision = game_codec::unframe(&frame, false).unwrap();
                if scenario == "equivalent" {
                    assert_eq!(decision["action"]["kind"], "resolution");
                } else {
                    assert_eq!(decision["action"]["kind"], "adopt_local");
                    assert_eq!(decision["action"]["base"], portable);
                    assert!(!decision.to_string().contains("local-book"));
                    assert!(!decision.to_string().contains("progress-reward"));
                    assert!(!decision.to_string().contains("game-notice:"));
                }
                let cipher = vec![3; frame.len() + 16];
                crate::game_transport::seal(&mut db, &scope, &id, &frame, &[0; 24], &cipher)
                    .unwrap();
                crate::game_transport::receipt(&mut db, &scope, &id, echo_seq, false, NOW).unwrap();
                assert!(count(&db, "cloud_game_blockers") > 0);
                if in_flight {
                    // A third local writing reward arrives after upload but
                    // before the server echoes the first two.
                    db.execute("INSERT INTO domain_events(event_id,event_type,project_id,progress_id,delta_symbols,context_json,created_at) VALUES('writing-3','ProgressAdded','local-book','entry-3',1000,'{}',?1)", [NOW]).unwrap();
                    assert_eq!(
                        crate::game::process_pending_events(&mut db, 1)
                            .unwrap()
                            .processed,
                        1
                    );
                }
                if scenario == "new_change" {
                    db.execute("UPDATE game_state SET payload_json=json_set(payload_json,'$.gamer.coins',12346)", []).unwrap();
                }
                if scenario == "retry_projection" {
                    db.execute("UPDATE cloud_game_projection SET snapshot_json='{}' WHERE owner_key!='account'", []).unwrap();
                }
                if scenario == "changed_account" {
                    db.execute("UPDATE cloud_game_projection SET snapshot_json='{}' WHERE owner_key='account'", []).unwrap();
                }
                insert_game_inbox(&db, &decision, echo_seq, &cipher);
                for _ in 0..2 {
                    let result =
                        game_sync::apply(&mut receiver, &scope, &frame, &[0; 24], &cipher, false)
                            .unwrap();
                    assert_eq!(
                        result,
                        if in_flight || matches!(scenario, "new_change" | "changed_account") {
                            "conflict_preserved"
                        } else {
                            "applied"
                        },
                        "{scenario}"
                    );
                }
                if scenario == "retry_projection" {
                    assert_eq!(
                        game_sync::reconcile_latest(&mut db, &scope, NOW)
                            .unwrap()
                            .queued,
                        0
                    );
                    assert!(count(&db, "cloud_game_blockers") > 0);
                    db.execute("UPDATE cloud_game_projection AS p SET snapshot_json=(SELECT snapshot_json FROM cloud_game_snapshots s WHERE s.account_id=p.account_id AND s.event_id=p.head_event_id) WHERE owner_key!='account'", []).unwrap();
                    assert_eq!(
                        game_sync::reconcile_latest(&mut db, &scope, NOW)
                            .unwrap()
                            .queued,
                        0
                    );
                }
                assert_eq!(count(&db, "cloud_game_decisions"), 1);
                if scenario == "new_change" {
                    assert_eq!(state(&db)["gamer"]["coins"], 12346);
                    assert!(count(&db, "cloud_game_blockers") > 0);
                } else if in_flight {
                    let mut expected = game_projection::account_base(&state(&db)).unwrap();
                    include_peer_earnings(&mut expected);
                    assert_ne!(expected["coins"], portable["coins"]);
                    assert_eq!(
                        game_sync::reconcile_latest(&mut db, &scope, NOW)
                            .unwrap()
                            .queued,
                        1
                    );
                    let frame: Vec<u8> = db
                        .query_row(
                            "SELECT canonical_frame FROM cloud_game_events WHERE state='unsealed'",
                            [],
                            |r| r.get(0),
                        )
                        .unwrap();
                    let next = game_codec::unframe(&frame, false).unwrap();
                    assert_eq!(next["action"]["base"]["coins"], expected["coins"]);
                    assert_eq!(next["action"]["base"], expected);
                    let next_id = next["header"]["event_id"].as_str().unwrap();
                    let cipher = vec![4; frame.len() + 16];
                    crate::game_transport::seal(
                        &mut db, &scope, next_id, &frame, &[0; 24], &cipher,
                    )
                    .unwrap();
                    crate::game_transport::receipt(
                        &mut db,
                        &scope,
                        next_id,
                        echo_seq + 1,
                        false,
                        NOW,
                    )
                    .unwrap();
                    insert_game_inbox(&db, &next, echo_seq + 1, &cipher);
                    assert_eq!(
                        game_sync::apply(&mut receiver, &scope, &frame, &[0; 24], &cipher, false)
                            .unwrap(),
                        "applied"
                    );
                    assert_eq!(
                        game_projection::account_base(&state(&db)).unwrap(),
                        expected
                    );
                    assert_eq!(count(&db, "cloud_game_blockers"), 0);
                    assert_eq!(
                        game_sync::reconcile_latest(&mut db, &scope, NOW)
                            .unwrap()
                            .queued,
                        0
                    );
                } else if scenario == "changed_account" {
                    assert_eq!(state(&db), local);
                    assert!(count(&db, "cloud_game_blockers") > 0);
                } else {
                    let applied = state(&db);
                    assert_eq!(
                        game_projection::account_base(&applied).unwrap(),
                        portable,
                        "{scenario}"
                    );
                    assert_eq!(count(&db, "cloud_game_blockers"), 0, "{scenario}");
                    assert_eq!(count(&db, "cloud_game_local_mutations"), retained);
                    assert_eq!(
                        db.query_row(
                            "SELECT count(*) FROM cloud_game_migrations WHERE lifecycle='active'",
                            [],
                            |r| r.get::<_, i64>(0)
                        )
                        .unwrap(),
                        2
                    );
                }
            }
            assert_eq!(count(&db, "cloud_game_rewards"), 0);
            drop(receiver);
            drop(db);
            std::fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn game_active_owner_migration_does_not_republish_accepted_bases() {
        let (mut db, path, scope, _) = seed();
        let before: Vec<Vec<u8>> = db
            .prepare("SELECT canonical_frame FROM cloud_game_events ORDER BY event_id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        game_migration::capture(&mut db, &scope, NOW).unwrap();
        let after: Vec<Vec<u8>> = db
            .prepare("SELECT canonical_frame FROM cloud_game_events ORDER BY event_id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(before, after);
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_candidates", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn game_ordinary_project_completion_freezes_pending_metadata_and_pays_once() {
        // Zero symbols yield no legacy completion reward (ties to even).
        // Fund the independent post-completion purchase up front.
        let mut initial = json!({"gamer":game_projection::defaults()});
        initial["gamer"]["coins"] = json!(1000);
        let (mut db, path, scope, fixture) = seed_with_source(false, Some(initial), 0.);
        let mut root: progress_codec::Event =
            serde_json::from_value(fixture["examples"][0]["event"].clone()).unwrap();
        root.entries.clear();
        root.migration = Some(progress_codec::MigrationProof {
            entry_count: 0,
            final_total: "0.000000".into(),
        });
        root.base_total = Some("0.000000".into());
        let frame = progress_codec::encode(&root).unwrap();
        db.execute("INSERT INTO cloud_progress_events(account_id,event_id,project_id,entity_id,canonical_frame,parents_json,revision,state) VALUES('local',?1,'P1','project',?2,'[]',1,'unsealed')",params![root.header.event_id,frame]).unwrap();
        db.execute(
            "INSERT INTO cloud_progress_tips VALUES('local','P1','project',?1)",
            [&root.header.event_id],
        )
        .unwrap();
        let before_view = metadata::authority_view(&db, "local", "P1").unwrap();
        assert_eq!(
            before_view.state,
            "active",
            "{}",
            serde_json::to_string(&before_view).unwrap()
        );
        crate::complete_project_sqlite(
            &mut db,
            crate::ProjectIdCommand {
                project_id: "P1".into(),
            },
        )
        .unwrap();
        assert_eq!(
            metadata::authority_view(&db, "local", "P1").unwrap().state,
            "resolution_pending"
        );
        let pending = metadata::authority_view(&db, "local", "P1")
            .unwrap()
            .pending_event_id
            .unwrap();
        assert_eq!(
            crate::game::process_pending_events(&mut db, 10)
                .unwrap()
                .processed,
            1
        );
        let g:Vec<u8>=db.query_row("SELECT canonical_frame FROM cloud_game_events WHERE scope='project' AND revision=2",[],|r|r.get(0)).unwrap();
        let g = game_codec::unframe(&g, true).unwrap();
        assert_eq!(g["action"]["kind"], "completion");
        assert_eq!(g["header"]["metadata_event_id"], pending);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM cloud_game_rewards", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM cloud_game_local_mutations", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        let source: String = db
            .query_row("SELECT payload_json FROM game_state", [], |r| r.get(0))
            .unwrap();
        let value: Value = serde_json::from_str(&source).unwrap();
        assert_eq!(value["gamer"]["coins"].as_f64(), Some(1000.));
        assert_eq!(value["gamer"]["exp"].as_f64(), Some(0.));
        let credit:Vec<u8>=db.query_row("SELECT canonical_frame FROM cloud_game_events WHERE scope='account' AND revision=2",[],|r|r.get(0)).unwrap();
        let credit = game_codec::unframe(&credit, false).unwrap();
        assert_eq!(credit["version"], 23);
        assert_eq!(
            credit["action"]["reward"],
            json!({"coins":"0.000000","experience":"0.000000"})
        );
        assert!(value["gamer"]["complete_bonus_projects"]
            .as_array()
            .unwrap()
            .contains(&json!("project:P1")));
        drop(db);
        let mut db = crate::sqlite::open_database(&path).unwrap();
        db.execute(
            "UPDATE domain_events SET status='pending',processed_at=NULL",
            [],
        )
        .unwrap();
        assert_eq!(
            crate::game::process_pending_events(&mut db, 10)
                .unwrap()
                .processed,
            1
        );
        assert_eq!(
            db.query_row("SELECT payload_json FROM game_state", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            source
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM cloud_game_rewards", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        db.execute(
            "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem='game'",
            [],
        )
        .unwrap();
        crate::game::GameApplicationService::inventory_sqlite(
            &mut db,
            "Зелья".into(),
            "Микро зелье здоровья".into(),
            2,
            "buy",
        )
        .unwrap();
        crate::game::GameApplicationService::inventory_sqlite(
            &mut db,
            "Зелья".into(),
            "Микро зелье здоровья".into(),
            1,
            "sell",
        )
        .unwrap();
        let after: String = db
            .query_row("SELECT payload_json FROM game_state", [], |r| r.get(0))
            .unwrap();
        let projection: String = db
            .query_row(
                "SELECT snapshot_json FROM cloud_game_projection WHERE owner_key='account'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            game_projection::account_base(&serde_json::from_str(&after).unwrap()).unwrap(),
            serde_json::from_str::<Value>(&projection).unwrap()
        );
        assert_eq!(db.query_row("SELECT COUNT(*) FROM cloud_game_events WHERE json_extract(CAST(substr(canonical_frame,21) AS TEXT),'$.action.kind')='inventory'",[],|r|r.get::<_,i64>(0)).unwrap(),2);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM cloud_game_local_mutations", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM cloud_game_rewards", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        drop(db);
        let db = crate::sqlite::open_database(&path).unwrap();
        assert_eq!(
            db.query_row("SELECT payload_json FROM game_state", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            after
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
        assert_eq!(scope.account_id, "local");
    }
    fn enqueue_writing(
        db: &Connection,
        scope: &metadata::MetadataScope,
        fixture: &Value,
    ) -> (progress_codec::Event, progress_codec::Event) {
        let mut root: progress_codec::Event =
            serde_json::from_value(fixture["examples"][0]["event"].clone()).unwrap();
        root.entries.clear();
        root.migration = Some(progress_codec::MigrationProof {
            entry_count: 0,
            final_total: "0.000000".into(),
        });
        root.base_total = Some("0.000000".into());
        let mut append: progress_codec::Event =
            serde_json::from_value(fixture["examples"][1]["event"].clone()).unwrap();
        append.header.stage_id = None;
        append.header.entity_id = "project".into();
        append.header.stage_event_ids.clear();
        append.header.parents = vec![root.header.event_id.clone()];
        append.selected_event_id = Some(root.header.event_id.clone());
        append.entries[0].new_total = "20.000000".into();
        for e in [&root, &append] {
            let frame = progress_codec::encode(e).unwrap();
            let h = &e.header;
            db.execute("INSERT INTO cloud_progress_events(account_id,event_id,project_id,entity_id,canonical_frame,parents_json,revision,state) VALUES('local',?1,'P1','project',?2,?3,?4,'unsealed')",params![h.event_id,frame,json!(h.parents).to_string(),h.revision]).unwrap();
        }
        db.execute("INSERT INTO cloud_sync_outbox(event_id,account_id,device_id,project_id,entity_id,entity_type,operation,revision,updated_at,created_at,local_ordinal,lifecycle) VALUES(?1,'local',?2,'P1','project','progress','event',2,?3,?3,2,'unsealed')",params![append.header.event_id,scope.device_id,NOW]).unwrap();
        db.execute("INSERT INTO domain_events(event_id,event_type,project_id,progress_id,delta_symbols,context_json,created_at) VALUES('ordinary-source','ProgressAdded','P1',?1,20,'{}',?2)",params![append.entries[0].entry_id,NOW]).unwrap();
        (root, append)
    }

    #[test]
    fn game_perfume_trade_rewards_writing_once_and_preserves_base_coefficients() {
        let mut source = json!({"gamer": serde_json::from_str::<Value>(
            include_str!("../../src/cloud/__fixtures__/gameLegacyDefaultsV1.json")
        ).unwrap()});
        source["gamer"]["level"] = json!(3);
        source["gamer"]["coins"] = json!(10000);
        let (mut db, path, scope, fixture) = seed_with_source(true, Some(source), 0.0);
        db.execute(
            "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem='game'",
            [],
        )
        .unwrap();
        let trade = |db: &mut Connection, name: &str, operation| {
            crate::game::GameApplicationService::inventory_sqlite(
                db,
                "Парфюм".into(),
                name.into(),
                1,
                operation,
            )
        };
        let names = ["Lavender Margins", "Paper Dove"];
        for name in names {
            trade(&mut db, name, "buy").unwrap();
            assert!(trade(&mut db, name, "buy").is_err());
        }
        enqueue_writing(&db, &scope, &fixture);
        assert_eq!(
            crate::game::process_pending_events(&mut db, 10)
                .unwrap()
                .processed,
            1
        );
        for name in names {
            trade(&mut db, name, "sell").unwrap();
        }
        // Rebuild from immutable history after selling. Only the intervening
        // 20 symbols earned 2.2 coins and 110 XP. Resale excludes inflation.
        let head = game_sync::tips(&db, &scope.account_id, "account").unwrap();
        let state = game_sync::rebuild_chain(&db, &scope.account_id, "account", &head[0]).unwrap();
        assert_eq!(state["coins"], "8077.200000");
        assert_eq!(state["experience"], "110.000000");
        assert_eq!(state["inventory"], json!([]));
        assert_eq!(state["coin_coefficient"], "1.000000");
        assert_eq!(state["experience_coefficient"], "1.000000");
        assert_eq!(
            game_sync::writing_coefficients(&state).unwrap(),
            ("1.000000".into(), "1.000000".into())
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn game_production_domain_writer_records_one_pair_and_restart_retry_does_not_reward_again() {
        let (mut db, path, scope, fixture) = seed();
        let (root, append) = enqueue_writing(&db, &scope, &fixture);
        assert_eq!(
            crate::game::process_pending_events(&mut db, 10)
                .unwrap()
                .processed,
            1
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_rewards", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        let before = crate::game_transport::pending(&db, &scope, false).unwrap();
        assert!(before.len() >= 2);
        db.execute("UPDATE cloud_sync_project_bootstraps SET phase='paused',remote_state='active' WHERE project_id='P1'", []).unwrap();
        let held = crate::game_transport::pending(&db, &scope, false).unwrap();
        assert!(held
            .iter()
            .all(|row| row["event"]["header"]["project_id"] != "P1"
                && row["event"]["action"]["project_id"] != "P1"
                && row["event"]["action"]["kind"] != "global_streak"));
        db.execute(
            "UPDATE cloud_sync_project_bootstraps SET phase='ready' WHERE project_id='P1'",
            [],
        )
        .unwrap();
        assert_eq!(
            crate::game_transport::pending(&db, &scope, false).unwrap(),
            before
        );
        let initial: String = db
            .query_row("SELECT payload_json FROM game_state", [], |r| r.get(0))
            .unwrap();
        let initial_value: Value = serde_json::from_str(&initial).unwrap();
        assert_eq!(initial_value["gamer"]["coins"], 2.0);
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_local_mutations", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        let pair:Vec<(String,Vec<u8>)>=db.prepare("SELECT event_id,canonical_frame FROM cloud_game_events WHERE revision=2 ORDER BY event_id").unwrap().query_map([],|r|Ok((r.get(0)?,r.get(1)?))).unwrap().collect::<rusqlite::Result<_>>().unwrap();
        assert_eq!(pair.len(), 2);
        drop(db);
        let mut db = crate::sqlite::open_database(&path).unwrap();
        db.execute("UPDATE domain_events SET processed_at=NULL,status='pending' WHERE event_id='ordinary-source'",[]).unwrap();
        assert_eq!(
            crate::game::process_pending_events(&mut db, 10)
                .unwrap()
                .processed,
            1
        );
        assert_eq!(
            db.query_row("SELECT payload_json FROM game_state", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            initial
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_rewards", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert!(already_recorded(
            &db,
            "ordinary-source",
            "P1",
            None,
            Some(&append.entries[0].entry_id),
            20.0
        )
        .unwrap());
        db.execute("INSERT INTO domain_events(event_id,event_type,project_id,progress_id,delta_symbols,context_json,created_at) VALUES('duplicate-local-source','ProgressAdded','P1',?1,20,'{}',?2)",params![append.entries[0].entry_id,NOW]).unwrap();
        assert_eq!(
            crate::game::process_pending_events(&mut db, 10)
                .unwrap()
                .processed,
            1
        );
        assert_eq!(
            db.query_row("SELECT payload_json FROM game_state", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            initial
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_rewards", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        // Synthetic transport envelopes exercise real native apply and shared
        // ACK; production-crypto/PostgreSQL acceptance remains a separate gate.
        let pair: Vec<Value> = pair
            .iter()
            .map(|(_, f)| game_codec::unframe(f, f[9] == 12).unwrap())
            .collect();
        let n = [5u8; 24];
        let c = [6u8; 32];
        for e in &pair {
            let h = &e["header"];
            let project = h["scope"] == "project";
            let seq = if project { 6 } else { 7 };
            game_sync::seal(
                &db,
                "local",
                h["event_id"].as_str().unwrap(),
                &game_codec::frame(e).unwrap(),
                &n,
                &c,
            )
            .unwrap();
            if project {
                db.execute("INSERT INTO cloud_sync_inbox(account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,operation,sync_revision,updated_at,state,received_at) VALUES('local',?1,?2,?3,'P1',?4,'project_game','event',2,?5,'received',?5)",params![h["event_id"].as_str(),seq,scope.device_id,h["entity_id"].as_str(),h["updated_at"].as_str()]).unwrap();
                db.execute(
                    "INSERT INTO cloud_sync_event_objects VALUES('local',?1,1,1,?2,?3,?4)",
                    params![h["event_id"].as_str(), n.as_slice(), c.as_slice(), NOW],
                )
                .unwrap();
            } else {
                db.execute("INSERT INTO cloud_sync_account_inbox(account_id,event_id,canonical_user_id,scope,server_sequence,device_id,entity_id,entity_type,operation,sync_revision,updated_at,crypto_version,aad_version,nonce,ciphertext,received_at) VALUES('local',?1,?2,'account',?3,?4,?5,'account_game','upsert',2,?6,2,2,?7,?8,?6)",params![h["event_id"].as_str(),scope.canonical_user_id,seq,scope.device_id,h["entity_id"].as_str(),h["updated_at"].as_str(),n.as_slice(),c.as_slice()]).unwrap();
            }
        }
        for (i, e) in [&root, &append].iter().enumerate() {
            let h = &e.header;
            db.execute("INSERT INTO cloud_sync_inbox(account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,operation,sync_revision,updated_at,state,received_at) VALUES('local',?1,?2,?3,'P1','project','progress','event',?4,?5,'received',?5)",params![h.event_id,4+i as i64,scope.device_id,h.revision,h.updated_at]).unwrap();
            db.execute(
                "INSERT INTO cloud_sync_event_objects VALUES('local',?1,1,1,?2,?3,?4)",
                params![h.event_id, n.as_slice(), c.as_slice(), NOW],
            )
            .unwrap();
        }
        // An already processed unrelated legacy Note beyond the hole is safe
        // locally, but cannot carry ACK past the dependency ladder.
        db.execute("INSERT INTO cloud_sync_inbox(account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,operation,sync_revision,updated_at,state,received_at) VALUES('local','123e4567-e89b-42d3-a456-426614174999',8,?1,'P1','retained-note','note','upsert',1,?2,'applied',?2)",params![scope.device_id,NOW]).unwrap();
        db.execute(
            "UPDATE cloud_sync_state SET pull_cursor=8 WHERE account_id='local'",
            [],
        )
        .unwrap();
        let command = crate::note_sync::PrepareNoteSyncAckCommand {
            account_id: "local".into(),
            device_id: scope.device_id.clone(),
            canonical_user_id: scope.canonical_user_id.clone(),
        };
        let g = pair
            .iter()
            .find(|e| e["header"]["scope"] == "project")
            .unwrap();
        let r = pair
            .iter()
            .find(|e| e["header"]["scope"] == "account")
            .unwrap();
        let mut privileged = crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
        assert_eq!(
            game_sync::apply(
                &mut privileged,
                &scope,
                &game_codec::frame(g).unwrap(),
                &n,
                &c,
                true
            )
            .unwrap(),
            "waiting"
        );
        assert_eq!(
            game_sync::apply(
                &mut privileged,
                &scope,
                &game_codec::frame(r).unwrap(),
                &n,
                &c,
                false
            )
            .unwrap(),
            "waiting"
        );
        assert_eq!(
            crate::note_sync::prepare_note_sync_ack(&mut db, &command)
                .unwrap()
                .candidate_cursor,
            3
        );
        for (i, e) in [&root, &append].iter().enumerate() {
            assert_eq!(
                crate::progress_sync::apply(
                    &mut privileged,
                    &scope,
                    &progress_codec::encode(e).unwrap(),
                    &n,
                    &c
                )
                .unwrap(),
                "applied"
            );
            assert_eq!(
                crate::note_sync::prepare_note_sync_ack(&mut db, &command)
                    .unwrap()
                    .candidate_cursor,
                4 + i as i64
            );
        }
        assert_eq!(
            game_sync::apply(
                &mut privileged,
                &scope,
                &game_codec::frame(g).unwrap(),
                &n,
                &c,
                true
            )
            .unwrap(),
            "applied"
        );
        assert_eq!(
            crate::note_sync::prepare_note_sync_ack(&mut db, &command)
                .unwrap()
                .candidate_cursor,
            6
        );
        assert_eq!(
            game_sync::apply(
                &mut privileged,
                &scope,
                &game_codec::frame(r).unwrap(),
                &n,
                &c,
                false
            )
            .unwrap(),
            "applied"
        );
        assert_eq!(
            crate::note_sync::prepare_note_sync_ack(&mut db, &command)
                .unwrap()
                .candidate_cursor,
            8
        );
        for _ in 0..2 {
            assert_eq!(
                game_sync::apply(
                    &mut privileged,
                    &scope,
                    &game_codec::frame(r).unwrap(),
                    &n,
                    &c,
                    false
                )
                .unwrap(),
                "applied"
            );
        }
        assert_eq!(
            db.query_row("SELECT payload_json FROM game_state", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            initial
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_game_rewards", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM domain_events", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
        drop(privileged);
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
}
