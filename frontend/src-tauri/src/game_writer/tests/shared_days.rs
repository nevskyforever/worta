use super::*;
use crate::{daily_goals, game, game_sync};

fn setup(db: &Connection) {
    db.execute_batch(r#"
        INSERT OR REPLACE INTO settings(key,value_json) VALUES ('global_streak','true'),('game_mode','true'),
             ('streak_mode','"activity"'),('streak_min_symbols','100');
        INSERT INTO projects(id,name,infinite,unit,status,payload_json)
             VALUES('shared','Общий проект',1,'symbols','active','{}');
        INSERT INTO project_order VALUES('shared',1);
        UPDATE storage_ownership SET owner='sqlite' WHERE subsystem='game';
    "#).unwrap();
}

fn write(db: &mut Connection, day: &str, changes: &[i64]) {
    let entries = changes
        .iter()
        .map(|n| json!({"writing_day":day,"added_symbols":n}))
        .collect::<Vec<_>>();
    let payload = json!({"id":"shared","name":"Общий проект","infinite":true,"streak_enabled":true,"stages_enabled":true,
        "unit":"symbols","status":"активен","stages":[{"id":"s","streak_enabled":false,"status":"активен",
        "unit":"symbols","work_method":"sync","infinite":true,"progress_entries":entries}]});
    let raw: String = db
        .query_row(
            "SELECT payload_json FROM projects WHERE id='shared'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let mut stored: Value = serde_json::from_str(&raw).unwrap();
    stored
        .as_object_mut()
        .unwrap()
        .extend(payload.as_object().unwrap().clone());
    let tx = db.transaction().unwrap();
    tx.execute(
        "UPDATE projects SET payload_json=?1 WHERE id='shared'",
        [stored.to_string()],
    )
    .unwrap();
    let at = format!("{day}T12:00:00.000000Z");
    daily_goals::record_from_storage(
        &tx,
        "shared",
        Some("s"),
        day,
        &at,
        *changes.last().unwrap() as f64,
    )
    .unwrap();
    tx.commit().unwrap();
}

fn series(db: &Connection, length: usize) -> Value {
    let state = daily_goals::game_state(db).unwrap();
    let base = game_projection::account_base(&state).unwrap();
    let tip = game_sync::tips(db, "local", "account").unwrap();
    assert_eq!(tip.len(), 1);
    assert_eq!(
        game_sync::rebuild_chain(db, "local", "account", &tip[0]).unwrap(),
        base
    );
    assert_eq!(
        base["global_streak"]["history"].as_array().unwrap().len(),
        length
    );
    let raw: String = db
        .query_row(
            "SELECT payload_json FROM projects WHERE id='shared'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let stored: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(stored["streaks"].as_array().map_or(0, Vec::len), length);
    assert!(daily_goals::ready_calendar_account(db).unwrap().is_some());
    base
}

#[test]
fn shared_day_is_account_only_replayable_and_credited_once() {
    let (mut db, path, scope, _) = seed();
    setup(&db);
    let day = "2026-10-04";
    write(&mut db, day, &[99]);
    let before = series(&db, 0);
    write(&mut db, day, &[99, 1]);
    let first = series(&db, 1);
    assert_eq!(first["global_streak"]["last_reward_day"], day);
    assert_eq!(
        progress_codec::micros(first["coins"].as_str().unwrap()).unwrap()
            - progress_codec::micros(before["coins"].as_str().unwrap()).unwrap(),
        50_000_000
    );
    assert_eq!(first["experience"], before["experience"]);
    write(&mut db, day, &[99, 1, -1, 1]);
    assert_eq!(series(&db, 1), first);
    let (id,frame):(String,Vec<u8>)=db.query_row("SELECT event_id,canonical_frame FROM cloud_game_events WHERE revision=2 AND scope='account'",[],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
    let event = game_codec::unframe(&frame, false).unwrap();
    assert_eq!(event["version"], 25);
    assert_eq!(event["action"]["kind"], "local_activity_day");
    assert_eq!(event["action"]["writing_day"], day);
    assert_eq!(event["action"]["rewards_enabled"], true);
    assert!(!event.to_string().contains("shared"));
    assert!(!event.to_string().contains("Общий проект"));
    let mut invalid = event.clone();
    invalid["version"] = json!(24);
    assert!(game_codec::validate(&invalid).is_err());
    invalid = event.clone();
    invalid["action"]["coins"] = json!("999.000000");
    assert!(game_codec::validate(&invalid).is_err());
    invalid = event.clone();
    for (offset, day, valid) in [
        (840, "2026-10-05", true),
        (840, "2026-10-03", false),
        (-840, "2026-10-04", false),
        (-840, "2026-10-02", true),
    ] {
        invalid["action"]["writing_day"] = json!(day);
        invalid["action"]["utc_offset_minutes"] = json!(offset);
        assert_eq!(game_codec::validate(&invalid).is_ok(), valid);
    }
    invalid = event.clone();
    invalid["action"]["writing_day"] = json!("2026-10-03");
    invalid["action"]["utc_offset_minutes"] = json!(0);
    assert!(game_sync::transition(
        &invalid,
        &std::collections::BTreeMap::from([(
            event["header"]["parents"][0].as_str().unwrap().to_owned(),
            before.clone()
        )])
    )
    .is_err());
    insert_game_inbox(&db, &event, 20, &[0; 32]);
    game_sync::seal(&db, "local", &id, &frame, &[0; 24], &[0; 32]).unwrap();
    let mut privileged = crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
    for _ in 0..2 {
        assert_eq!(
            game_sync::apply(&mut privileged, &scope, &frame, &[0; 24], &[0; 32], false).unwrap(),
            "applied"
        );
        assert_eq!(series(&db, 1), first);
    }
    write(&mut db, "2026-10-05", &[-120]);
    series(&db, 2);
    write(&mut db, "2026-10-08", &[120]);
    assert_eq!(series(&db, 1)["global_streak"]["maximum"], 2);
    let _ = std::fs::remove_file(path);
}

#[test]
fn shared_day_tracking_only_never_pays_a_reward() {
    let (mut db, path, _, _) = seed();
    setup(&db);
    db.execute(
        "UPDATE settings SET value_json='false' WHERE key='game_mode'",
        [],
    )
    .unwrap();
    let before = series(&db, 0);
    write(&mut db, "2026-10-04", &[100]);
    let after = series(&db, 1);
    assert_eq!(after["coins"], before["coins"]);
    assert_eq!(after["experience"], before["experience"]);
    let _ = std::fs::remove_file(path);
}

#[test]
fn shared_day_survives_pending_writing_reward() {
    for increments in [vec![99, 1], vec![120]] {
        let (mut db, path, scope, _) = seed();
        setup(&db);
        let day = crate::streaks::logical_writing_day(&db).unwrap();
        let now = format!("{day}T12:00:00.000000Z");
        for (i, n) in increments.iter().enumerate() {
            write(&mut db, &day, &increments[..=i]);
            db.execute("INSERT INTO domain_events(event_id,event_type,project_id,progress_id,delta_symbols,context_json,created_at) VALUES(?1,'ProgressAdded','shared',?2,?3,'{}',?4)", params![format!("writing-{i}"),format!("entry-{i}"),n,now]).unwrap();
            assert_eq!(
                game::process_pending_events(&mut db, 100)
                    .unwrap()
                    .processed,
                1
            );
        }
        let state = daily_goals::game_state(&db).unwrap();
        let confirmed = &state["global_streak"];
        let shown = daily_goals::pending_global(&db, confirmed, &day)
            .unwrap()
            .unwrap_or_else(|| confirmed.clone());
        assert_eq!(shown["global_streaks"][0]["value"], day);
        let mut receiver = crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
        let mut credited = 0;
        for seq in 20..24 {
            game_sync::reconcile_latest(&mut db, &scope, &now).unwrap();
            game::process_pending_events(&mut db, 100).unwrap();
            let Some((id,frame))=db.query_row("SELECT event_id,canonical_frame FROM cloud_game_events WHERE state='unsealed' AND scope='account' ORDER BY revision LIMIT 1",[],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Vec<u8>>(1)?))).optional().unwrap() else { break };
            let event = game_codec::unframe(&frame, false).unwrap();
            let cipher = vec![3; frame.len() + 16];
            crate::game_transport::seal(&mut db, &scope, &id, &frame, &[0; 24], &cipher).unwrap();
            crate::game_transport::receipt(&mut db, &scope, &id, seq, false, &now).unwrap();
            insert_game_inbox(&db, &event, seq, &cipher);
            let result =
                game_sync::apply(&mut receiver, &scope, &frame, &[0; 24], &cipher, false).unwrap();
            if event["action"]["kind"] == "local_activity_day" {
                credited += 1;
            }
            // An unbound writing reward can already be ahead of its account
            // echo. Reconciliation must keep both without replaying either.
            assert!(matches!(result.as_str(), "applied" | "conflict_preserved"));
        }
        assert_eq!(credited, 1);
        series(&db, 1);
        drop(receiver);
        let _ = std::fs::remove_file(path);
    }
}

#[test]
fn shared_day_after_another_project_keeps_the_account_unchanged() {
    let day = "2026-10-04";
    let initial = json!({"gamer":game_projection::defaults(),
        "global_streak":{"global_streaks":[day],"max_global_streak":1,"last_global_streak_bonus":day}});
    let (mut db, path, _, _) = seed_with_source(true, Some(initial), 0.);
    setup(&db);
    let before = daily_goals::game_state(&db).unwrap();
    let tips = game_sync::tips(&db, "local", "account").unwrap();
    write(&mut db, day, &[100]);
    series(&db, 1);
    assert_eq!(game_sync::tips(&db, "local", "account").unwrap(), tips);
    assert_eq!(daily_goals::game_state(&db).unwrap(), before);
    let _ = std::fs::remove_file(path);
}

#[test]
fn shared_day_during_reconciliation_precedes_loss_and_keeps_original_mode() {
    let (mut db, path, _, _) = seed();
    setup(&db);
    write(&mut db, "2026-10-04", &[100]);
    let first = series(&db, 1);
    db.execute("INSERT INTO cloud_game_blockers VALUES('local','account','','game_noncommutative_conflict')",[]).unwrap();
    for day in ["2026-10-05", "2026-10-06"] {
        write(&mut db, day, &[100]);
    }
    let pending = daily_goals::game_state(&db).unwrap();
    assert_eq!(game_projection::account_base(&pending).unwrap(), first);
    let shown = daily_goals::pending_global(&db, &pending["global_streak"], "2026-10-06")
        .unwrap()
        .unwrap();
    assert_eq!(shown["global_streaks"].as_array().unwrap().len(), 3);
    db.execute_batch("DELETE FROM cloud_game_blockers WHERE account_id='local' AND code='game_noncommutative_conflict';
        UPDATE settings SET value_json='false' WHERE key='game_mode';").unwrap();
    let tx = db.transaction().unwrap();
    assert!(daily_goals::settle_shared_days(&tx, "2026-10-06").unwrap());
    tx.commit().unwrap();
    let final_state = series(&db, 3);
    assert_ne!(first["coins"], final_state["coins"]);
    assert_eq!(first["health"], final_state["health"]);
    assert_eq!(
        final_state["global_streak"]["last_reward_day"],
        "2026-10-06"
    );
    let _ = std::fs::remove_file(path);
}

#[test]
fn shared_day_retries_after_account_parents_become_available() {
    let (mut db, path, _, _) = seed();
    setup(&db);
    let tip = game_sync::tips(&db, "local", "account")
        .unwrap()
        .pop()
        .unwrap();
    db.execute("DELETE FROM cloud_game_tips WHERE owner_key='account'", [])
        .unwrap();
    write(&mut db, "2026-10-04", &[100]);
    let error:String=db.query_row("SELECT last_error FROM domain_events WHERE consumer='account_streak' AND status='pending'",[],|r|r.get(0)).unwrap();
    assert_eq!(error, "game_noncommutative_conflict");
    db.execute(
        "INSERT INTO cloud_game_tips VALUES('local','account',?1)",
        [tip],
    )
    .unwrap();
    assert!(!daily_goals::settle_shared_days(&db, "2026-10-04").unwrap());
    db.execute("UPDATE domain_events SET failed_at=datetime('now','-31 seconds') WHERE consumer='account_streak'",[]).unwrap();
    let tx = db.transaction().unwrap();
    assert!(daily_goals::settle_shared_days(&tx, "2026-10-04").unwrap());
    tx.commit().unwrap();
    series(&db, 1);
    let _ = std::fs::remove_file(path);
}
