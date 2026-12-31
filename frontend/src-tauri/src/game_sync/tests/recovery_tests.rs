use super::*;

fn recovered_game_inbox(db: &Connection, event: &Value, seq: i64) {
    let h = &event["header"];
    db.execute(
        "INSERT INTO cloud_sync_inbox(account_id,event_id,server_sequence,device_id,project_id,
         entity_id,entity_type,operation,sync_revision,updated_at,state,received_at)
         VALUES(?1,?2,?3,?4,'p',?5,'project_game','event',?6,?7,'received',?7)",
        params![
            ACCOUNT,
            h["event_id"].as_str(),
            seq,
            h["device_id"].as_str(),
            h["entity_id"].as_str(),
            h["revision"].as_i64(),
            h["updated_at"].as_str()
        ],
    )
    .unwrap();
}

pub(super) fn seed_project(
    db: &mut Connection,
    scope: &metadata::MetadataScope,
    genesis: &Value,
    recovery: bool,
    seq: i64,
) {
    let h = &genesis["header"];
    let now = text(h, "updated_at").unwrap();
    let meta_id = text(h, "metadata_event_id").unwrap();
    db.execute_batch(
        "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem='game';
         INSERT INTO projects(id,name,infinite,unit,status,payload_json)
           VALUES('p','Project',1,'symbols','active','{}');
         INSERT INTO project_order VALUES('p',0);",
    )
    .unwrap();
    db.execute(
        "INSERT INTO cloud_sync_project_bindings VALUES('p',?1,?2,?2)",
        params![ACCOUNT, now],
    )
    .unwrap();
    db.execute(
        "INSERT INTO cloud_sync_project_bootstraps(project_id,account_id,device_id,bootstrap_id,
         mode,phase,remote_state,created_at,updated_at)
         VALUES('p',?1,?2,?3,'import_remote','captured','active',?4,?4)",
        params![ACCOUNT, scope.device_id, h["bootstrap_id"].as_str(), now],
    )
    .unwrap();
    let meta = json!({"version":1,"header":{
        "account_id":scope.canonical_user_id,"project_id":"p","entity_id":"p",
        "device_id":scope.device_id,"bootstrap_id":h["bootstrap_id"],"event_id":meta_id,
        "revision":1,"generation":1,"operation":"create","parent_event_ids":[],"updated_at":now},
        "metadata":{"name":"Project","goal":null,"infinite":true,"unit":"symbols","status":"active",
        "deadline":null,"personal_goal":0,"auto_freeze":true,"streak_enabled":true,
        "work_method":"manual","stages_enabled":false,"combine_stage_mindmaps":false},"deleted_at":null});
    db.execute(
        "INSERT INTO cloud_sync_inbox(account_id,event_id,server_sequence,device_id,project_id,
         entity_id,entity_type,operation,sync_revision,updated_at,state,received_at)
         VALUES(?1,?2,1,?3,'p','p','project_metadata','upsert',1,?4,'received',?4)",
        params![ACCOUNT, meta_id, scope.device_id, now],
    )
    .unwrap();
    for id in [meta_id, text(h, "event_id").unwrap()] {
        db.execute(
            "INSERT INTO cloud_sync_event_objects VALUES(?1,?2,1,1,zeroblob(24),zeroblob(16),?3)",
            params![ACCOUNT, id, now],
        )
        .unwrap();
    }
    metadata::preserve_authenticated_event(
        db,
        ACCOUNT,
        "p",
        &serde_json::to_vec(&meta).unwrap(),
        now,
    )
    .unwrap();
    if recovery {
        metadata::mark_recovered_import_for_test(db, ACCOUNT, "p");
    }
    recovered_game_inbox(db, genesis, seq);
}

fn recovered_game_project(db: &mut Connection, scope: &metadata::MetadataScope) -> Value {
    let mut genesis = vectors()
        .into_iter()
        .find(|e| e["header"]["scope"] == "project" && e["action"]["kind"] == "genesis")
        .unwrap();
    genesis["action"]["base"]["history"] = json!([
        {"day":"2026-10-01","frozen":false}, {"day":"2026-10-02","frozen":false}
    ]);
    genesis["action"]["base"]["maximum"] = json!(2);
    seed_project(db, scope, &genesis, true, 2);
    genesis
}

#[test]
fn game_recovered_project_selects_later_streak_only_after_exact_echo() {
    const NOW: &str = "2026-10-04T12:00:00.000000Z";
    for case in ["local", "remote", "edited_before_echo"] {
        let (mut db, path) = setup();
        let scope = bind(&db);
        let genesis = recovered_game_project(&mut db, &scope);
        let key = owner(&genesis);
        let parent = text(&genesis["header"], "event_id").unwrap();
        let remote = transition(&genesis, &BTreeMap::new()).unwrap();
        let mut local = remote.clone();
        let days = local["streak"]["history"].as_array_mut().unwrap();
        if case == "remote" {
            days.pop();
        } else {
            days.push(json!({"day":"2026-10-03","frozen":false}));
        }
        let length = days.len();
        local["streak"]["maximum"] = json!(length);
        let source = json!({"gamer":{"coins":321,"complete_bonus_projects":["project:p"]},
            "notifications":{"read":["local"]}});
        let materialize = |state: &Value| {
            crate::game_projection::materialize_project(&source, "p", None, state).unwrap()
        };
        let original = materialize(&local);
        db.execute(
            "INSERT INTO game_state VALUES(1,2,?1,?2)",
            params![canonical(&original), NOW],
        )
        .unwrap();
        let mut receiver = crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
        assert_eq!(
            apply(
                &mut receiver,
                &scope,
                &codec::frame(&genesis).unwrap(),
                &[0; 24],
                &[0; 16],
                true
            )
            .unwrap(),
            "conflict_preserved"
        );
        assert!(ack_proven(&db, ACCOUNT, 2).unwrap());
        assert_eq!(tips(&db, ACCOUNT, &key).unwrap(), [parent]);
        assert_eq!(reconcile_latest(&mut db, &scope, NOW).unwrap().queued, 0);
        db.execute(
            "UPDATE cloud_sync_state SET pull_cursor=100 WHERE account_id=?1",
            [ACCOUNT],
        )
        .unwrap();
        assert_eq!(
            reconcile_latest(&mut db, &scope, NOW).unwrap().queued,
            1,
            "{case}"
        );
        assert_eq!(reconcile_latest(&mut db, &scope, NOW).unwrap().queued, 0);
        let (id, frame): (String, Vec<u8>) = db
            .query_row(
                "SELECT event_id,canonical_frame FROM cloud_game_events
             WHERE account_id=?1 AND owner_key=?2 AND state='unsealed'",
                params![ACCOUNT, key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        let decision = codec::unframe(&frame, true).unwrap();
        assert_eq!(decision["header"]["parents"], json!([parent]));
        assert_eq!(decision["header"]["revision"], 2);
        if case == "remote" {
            assert_eq!(
                decision["action"],
                json!({"kind":"resolution","selected_event_id":parent})
            );
        } else {
            assert_eq!(
                decision["action"],
                json!({"kind":"adopt_local","base":local["streak"],"completion_claimed":true})
            );
        }
        let cipher = vec![8; frame.len() + 16];
        crate::game_transport::seal(&mut db, &scope, &id, &frame, &[7; 24], &cipher).unwrap();
        crate::game_transport::receipt(&mut db, &scope, &id, 101, false, NOW).unwrap();
        assert!(!ack_proven(&db, ACCOUNT, 101).unwrap());
        assert_eq!(local_source(&db).unwrap().1, original);
        assert_eq!(
            crate::game_control::current_local(&db, ACCOUNT, &key).unwrap(),
            Value::Null
        );

        let stale = case == "edited_before_echo";
        if stale {
            local["streak"]["history"]
                .as_array_mut()
                .unwrap()
                .push(json!({"day":"2026-10-04","frozen":false}));
            local["streak"]["maximum"] = json!(4);
            db.execute(
                "UPDATE game_state SET payload_json=?1 WHERE id=1",
                [canonical(&materialize(&local))],
            )
            .unwrap();
        }
        recovered_game_inbox(&db, &decision, 101);
        let expected = if case == "remote" { &remote } else { &local };
        for _ in 0..2 {
            assert_eq!(
                apply(&mut receiver, &scope, &frame, &[7; 24], &cipher, true).unwrap(),
                if stale {
                    "conflict_preserved"
                } else {
                    "applied"
                },
                "{case}"
            );
            assert!(ack_proven(&db, ACCOUNT, 101).unwrap());
            assert_eq!(local_source(&db).unwrap().1, materialize(expected));
            assert_eq!(
                crate::game_control::current_local(&db, ACCOUNT, &key).unwrap(),
                if stale { Value::Null } else { expected.clone() }
            );
        }
        let (receipts, rewards): (i64, i64) = db.query_row(
            "SELECT count(*),(SELECT count(*) FROM cloud_game_rewards) FROM cloud_game_apply_ledger",
            [], |r| Ok((r.get(0)?,r.get(1)?))
        ).unwrap();
        assert_eq!((receipts, rewards), (2, 0));
        drop(receiver);
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
}

#[test]
fn game_recovered_account_replays_balance_and_dates_damage_across_restart() {
    const NOW: &str = "2026-10-10T12:00:00.000000Z";
    for case in [
        "local_loss",
        "later_remote",
        "unrelated_change",
        "wrong_damage",
        "ordinary",
        "same_loss",
        "already_charged",
        "checkpoint",
        "native_loss",
        "concurrent_trade",
        "concurrent_trade_and_loss",
        "blocked_projects",
    ] {
        let (mut db, path) = setup();
        let scope = bind(&db);
        let project = recovered_game_project(&mut db, &scope);
        let mut receiver = crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
        let source = json!({"gamer":{"coins":321,"health":70,"max_health":100,"complete_bonus_projects":["project:p"]}});
        let source = crate::game_projection::materialize_project(
            &source,
            "p",
            None,
            &transition(&project, &BTreeMap::new()).unwrap(),
        )
        .unwrap();
        let mut initial = crate::game_projection::account_base(&source).unwrap();
        initial["global_streak"]["enabled"] = json!(true);
        initial["global_streak"]["maximum"] = json!(20);
        initial["global_streak"]["lost_day"] = json!("2026-10-01");
        initial["global_streak"]["lost_length"] = json!(2);
        if case == "native_loss" {
            initial["global_streak"]["history"] = json!([{"day":"2026-10-04","frozen":false}]);
            initial["global_streak"]["lost_day"] = Value::Null;
            initial["global_streak"]["lost_length"] = json!(0);
        }
        let mut local = initial.clone();
        local["global_streak"]["lost_day"] = json!("2026-10-02");
        local["global_streak"]["lost_length"] = json!(1);
        local["health"] = json!(if case == "wrong_damage" {
            "64.000000"
        } else {
            "65.000000"
        });
        if case == "native_loss" {
            local["global_streak"] =
                codec::loss_after(&initial["global_streak"], "2026-10-06").unwrap();
        }
        if case == "checkpoint" {
            local["coins"] = json!("421.000000");
        }
        if case == "unrelated_change" {
            local["coins"] = json!("999.000000");
        }
        let saved = crate::game_projection::materialize_account(&source, &local).unwrap();
        db.execute(
            "INSERT INTO game_state VALUES(1,2,?1,?2)",
            params![saved.to_string(), NOW],
        )
        .unwrap();
        assert_eq!(
            apply(
                &mut receiver,
                &scope,
                &codec::frame(&project).unwrap(),
                &[0; 24],
                &[0; 16],
                true
            )
            .unwrap(),
            "applied"
        );
        let (mut root, _, _) = loss_fixture();
        root["version"] = json!(codec::account_version(&initial));
        root["action"]["base"] = initial;
        root["header"]["device_id"] = json!(metadata::new_event_id().unwrap());
        let mut remote = root.clone();
        let id = metadata::new_event_id().unwrap();
        remote["header"]["event_id"] = json!(id);
        remote["header"]["entity_id"] = json!(format!("game:{id}"));
        remote["header"]["parents"] = json!([root["header"]["event_id"]]);
        remote["header"]["revision"] = json!(2);
        remote["action"]["kind"] = json!("adopt_local");
        let base = &mut remote["action"]["base"];
        base["coins"] = json!("451.500000");
        base["health"] = json!("90.000000");
        if matches!(
            case,
            "later_remote" | "concurrent_trade" | "blocked_projects"
        ) {
            base["global_streak"]["lost_day"] = json!("2026-10-05");
        } else if case == "same_loss" {
            base["global_streak"] = local["global_streak"].clone();
        }
        let mut expected = base.clone();
        if matches!(
            case,
            "local_loss" | "native_loss" | "concurrent_trade_and_loss"
        ) {
            expected["global_streak"] = local["global_streak"].clone();
            expected["health"] = json!("85.000000");
        }
        let mut incoming = vec![root.clone()];
        if matches!(case, "already_charged" | "checkpoint") {
            // The loss is present in the middle of the selected history.
            // A later restore can change the charge record and HP again.
            let mut middle = remote.clone();
            let id = metadata::new_event_id().unwrap();
            middle["header"]["event_id"] = json!(id);
            middle["header"]["entity_id"] = json!(format!("game:{id}"));
            middle["action"]["base"] = local.clone();
            if case == "already_charged" {
                middle["action"]["base"]["coins"] = json!("351.000000");
            }
            incoming.push(middle);
            remote["header"]["parents"] = json!([id]);
            remote["header"]["revision"] = json!(3);
        }
        let concurrent = case.starts_with("concurrent_trade");
        if concurrent {
            // An independent purchase from the common parent must survive
            // the newer snapshot even if a local loss still needs rebasing.
            let parent = text(&root["header"], "event_id").unwrap().to_owned();
            let mut trade = branch(
                &root,
                &[parent],
                2,
                json!({"kind":"inventory","operation":"buy",
                "category":"Предметы","item_id":"Заморозка","count":1,"unit_price":"20.000000",
                "before_count":0,"after_count":1,"coins_delta":"-20.000000"}),
            );
            trade["header"]["device_id"] = json!(metadata::new_event_id().unwrap());
            trade["header"]["updated_at"] = json!("2026-10-04T06:00:00.000000Z");
            remote["header"]["updated_at"] = json!("2026-10-08T06:00:00.000000Z");
            incoming.push(trade);
            expected["coins"] = json!("431.500000");
            expected["inventory"] =
                json!([{"category":"Предметы","item_id":"Заморозка","count":1}]);
        }
        incoming.push(remote);
        for (i, e) in (3_i64..).zip(&incoming) {
            receive_account(&db, e, i, &[i as u8; 24], &[8; 32]);
            assert_eq!(
                apply(
                    &mut receiver,
                    &scope,
                    &codec::frame(e).unwrap(),
                    &[i as u8; 24],
                    &[8; 32],
                    false
                )
                .unwrap(),
                "conflict_preserved"
            );
        }
        drop(receiver);
        db.execute_batch(
            "UPDATE cloud_sync_state SET pull_cursor=100,ack_cursor=100;
           UPDATE cloud_sync_project_bootstraps SET phase='ready'",
        )
        .unwrap();
        if case == "ordinary" {
            db.execute(
                "UPDATE cloud_sync_project_bootstraps SET initial_max_server_sequence=NULL",
                [],
            )
            .unwrap();
        }
        drop(db);
        let mut db = crate::sqlite::open_database(&path).unwrap();
        if case == "blocked_projects" {
            for i in 0..10 {
                db.execute("INSERT INTO cloud_game_migrations VALUES(?1,?2,?3,'conflict','game_noncommutative_conflict')",
                    params![ACCOUNT,format!("[{i},null]"),metadata::new_event_id().unwrap()]).unwrap();
            }
        }
        let count = reconcile_latest(&mut db, &scope, NOW).unwrap().queued;
        assert_eq!(local_source(&db).unwrap().1, saved);
        if matches!(case, "ordinary" | "unrelated_change" | "wrong_damage") {
            assert_eq!(count, 0, "{case}");
            assert!(crate::sync_work::game_conflicts(&db, ACCOUNT).unwrap());
        } else {
            assert_eq!(count, 1, "{case}");
            let mut receiver = crate::sqlite::open_privileged_remote_apply_database(&path).unwrap();
            let steps: &[&str] = match case {
                "concurrent_trade_and_loss" => &["merge", "adopt_local"],
                "concurrent_trade" => &["merge"],
                "native_loss" => &["global_streak"],
                "local_loss" => &["adopt_local"],
                _ => &["resolution"],
            };
            for (index, kind) in steps.iter().enumerate() {
                let seq = 101 + index as i64;
                let pending = crate::game_transport::pending(&db, &scope, false).unwrap();
                assert_eq!(pending.len(), 1, "{case}");
                let e = &pending[0]["event"];
                assert_eq!(e["action"]["kind"], *kind, "{case}");
                if *kind == "merge" {
                    assert_eq!(e["version"], 21);
                    assert_eq!(ids(e).unwrap().len(), 2);
                }
                let id = text(&e["header"], "event_id").unwrap();
                let frame = codec::frame(e).unwrap();
                let cipher = vec![8; frame.len() + 16];
                let nonce = [seq as u8; 24];
                crate::game_transport::seal(&mut db, &scope, id, &frame, &nonce, &cipher).unwrap();
                crate::game_transport::receipt(&mut db, &scope, id, seq, false, NOW).unwrap();
                assert_eq!(local_source(&db).unwrap().1, saved);
                receive_account(&db, e, seq, &nonce, &cipher);
                let last = index + 1 == steps.len();
                for _ in 0..2 {
                    assert_eq!(
                        apply(&mut receiver, &scope, &frame, &nonce, &cipher, false).unwrap(),
                        if last {
                            "applied"
                        } else {
                            "conflict_preserved"
                        },
                        "{case} {kind}"
                    );
                    assert!(ack_proven(&db, ACCOUNT, seq).unwrap());
                }
                assert_eq!(
                    reconcile_latest(&mut db, &scope, NOW).unwrap().queued,
                    usize::from(!last),
                    "{case}"
                );
                if !last {
                    assert_eq!(local_source(&db).unwrap().1, saved);
                }
            }
            let result = local_source(&db).unwrap().1;
            assert_eq!(
                crate::game_projection::account_base(&result).unwrap(),
                expected,
                "{case}"
            );
            assert_eq!(result["project_game_state"], saved["project_game_state"]);
            assert_eq!(
                crate::sync_work::game_conflicts(&db, ACCOUNT).unwrap(),
                case == "blocked_projects"
            );
        }
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
}
