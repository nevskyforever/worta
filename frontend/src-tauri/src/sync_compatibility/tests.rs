use super::*;
use crate::{note_sync::*, sqlite};

const DEVICE: &str = "123e4567-e89b-42d3-a456-426614174000";
const USER: &str = "123e4567-e89b-42d3-a456-426614174001";

fn id(n: i64) -> String {
    format!("123e4567-e89b-42d3-a456-426614175{n:03}")
}

fn init(db: &Connection) -> MetadataScope {
    db.execute(
        "INSERT INTO cloud_sync_state(account_id,device_id,created_at,updated_at)
         VALUES('a',?1,'now','now')",
        [DEVICE],
    )
    .unwrap();
    db.execute(
        "INSERT INTO cloud_account_bindings VALUES('a',?1,'now','now')",
        [USER],
    )
    .unwrap();
    MetadataScope {
        account_id: "a".into(),
        canonical_user_id: USER.into(),
        device_id: DEVICE.into(),
    }
}

fn outbox(db: &Connection, n: i64, kind: &str) {
    db.execute(
        "INSERT INTO cloud_sync_outbox(event_id,account_id,device_id,project_id,entity_id,entity_type,
         operation,revision,updated_at,created_at,local_ordinal,lifecycle)
         VALUES(?1,'a',?2,'p',?1,?3,'upsert',1,'now','now',?4,'unsealed')",
        params![id(n), DEVICE, kind, n],
    ).unwrap();
}

#[test]
fn sources_survive_upgrade_rollback_and_uninstrumented_writes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    {
        let mut db = sqlite::open_database(&path).unwrap();
        init(&db);
        outbox(&db, 1, "note");
        let tx = db.transaction().unwrap();
        outbox(&tx, 2, "document");
        assert_eq!(
            source_versions(&tx, DEVICE, &[id(2)]).unwrap(),
            [Some(env!("CARGO_PKG_VERSION").into())]
        );
        tx.rollback().unwrap();
    }
    {
        // A 6.2 connection has no capture trigger, including after upgrade.
        let old = Connection::open(&path).unwrap();
        assert_eq!(sqlite::apply_migrations(&old).unwrap(), 39);
        sqlite::validate_database(&old).unwrap();
        outbox(&old, 3, "note");
    }
    let db = Connection::open(&path).unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    configure(&db, "7.0.0").unwrap();
    db.execute(
        "UPDATE cloud_sync_outbox SET updated_at='later' WHERE event_id=?1",
        [id(1)],
    )
    .unwrap();
    outbox(&db, 4, "progress");
    let requested = [id(4), id(1), id(3), id(2), id(1)];
    let original = Some(env!("CARGO_PKG_VERSION").to_owned());
    assert_eq!(
        source_versions(&db, DEVICE, &requested).unwrap(),
        [Some("7.0.0".into()), original.clone(), None, None, original]
    );
    assert!(db
        .execute(
            "UPDATE cloud_sync_event_sources SET app_version='7.0.0'",
            []
        )
        .is_err());
    assert_eq!(
        source_versions(&db, USER, &requested).unwrap(),
        vec![None; 5]
    );
    assert!(source_versions(&db, DEVICE, &vec![id(1); 201]).is_err());
    assert!(source_versions(&db, DEVICE, &["invalid".into()]).is_err());
}

#[test]
fn stage_orders_retain_the_reserving_version_until_publication() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let db = sqlite::open_database(&path).unwrap();
    init(&db);
    db.execute_batch(
        "INSERT INTO projects(id,name,infinite,unit,status,payload_json)
         VALUES('p','P',0,'symbols','active','{}');
         INSERT INTO project_order(project_id,position) VALUES('p',0);
         INSERT INTO cloud_sync_project_bindings VALUES('p','a','now','now');",
    )
    .unwrap();
    let reserve = |db: &Connection, n: i64| {
        let manifest = serde_json::json!({
            "order_event_id":id(n), "order_header":{"event_id":id(n),"device_id":DEVICE}
        });
        db.execute(
            "INSERT INTO cloud_sync_structural_migrations
             VALUES('a','p',?1,?2,?3,'candidate_captured','[]','now')",
            params![id(n + 50), n, manifest.to_string()],
        )
        .unwrap();
        let event = serde_json::json!({"header":{"event_id":id(n+1),"device_id":DEVICE}});
        db.execute(
            "INSERT INTO cloud_sync_structural_order_intents VALUES('a','p',?1,?2)",
            params![id(n + 100), event.to_string()],
        )
        .unwrap();
    };
    reserve(&db, 1);
    let original = Some(env!("CARGO_PKG_VERSION").to_owned());
    assert_eq!(
        source_versions(&db, DEVICE, &[id(1), id(2)]).unwrap(),
        [original.clone(), original.clone()]
    );
    drop(db);
    let legacy = Connection::open(&path).unwrap();
    reserve(&legacy, 3);
    drop(legacy);
    let db = Connection::open(&path).unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    configure(&db, "7.0.0").unwrap();
    for n in 1..=5 {
        outbox(&db, n, "stage_order");
    }
    assert_eq!(
        source_versions(&db, DEVICE, &(1..=5).map(id).collect::<Vec<_>>()).unwrap(),
        [original.clone(), original, None, None, Some("7.0.0".into())]
    );
}

#[test]
fn sources_cover_pending_resolutions_catalog_and_both_game_scopes_only_for_local_events() {
    let db = sqlite::open_database(std::path::Path::new(":memory:")).unwrap();
    init(&db);
    db.execute(
        "INSERT INTO cloud_sync_note_conflict_groups VALUES(?1,'a','p','n','note',?2,2,1,'open','now','now')",
        params![id(7),id(8)]
    ).unwrap();
    db.execute(
        "INSERT INTO cloud_sync_note_pending_resolutions
         VALUES(?1,'a',?2,'p','n',?3,1,3,'[1,2]','manual_merge','upsert',X'00','prepared','now','now')",
        params![id(1),DEVICE,id(7)]
    ).unwrap();
    db.execute(
        "INSERT INTO cloud_catalog_events(account_id,event_id,entity_type,entity_id,canonical_frame,state)
         VALUES('a',?1,'folder','f',zeroblob(20),'unsealed'),('a',?2,'folder','g',zeroblob(20),'orphan')",
        params![id(2),id(5)]
    ).unwrap();
    db.execute(
        "INSERT INTO cloud_game_events(account_id,event_id,scope,owner_key,project_id,entity_id,canonical_frame,parents_json,revision,state)
         VALUES('a',?1,'account','account',NULL,'a',zeroblob(20),'[]',1,'unsealed'),
               ('a',?2,'project','p','p','p',zeroblob(20),'[]',1,'unsealed'),
               ('a',?3,'account','account',NULL,'a',zeroblob(20),'[]',1,'waiting')",
        params![id(3),id(4),id(6)]
    ).unwrap();
    let mut expected = vec![Some(env!("CARGO_PKG_VERSION").to_owned()); 4];
    expected.extend([None, None]);
    assert_eq!(
        source_versions(&db, DEVICE, &(1..=6).map(id).collect::<Vec<_>>()).unwrap(),
        expected
    );
}

fn page(since: i64, next: i64, notes: &[i64]) -> Page {
    Page {
        account_id: "a".into(),
        device_id: DEVICE.into(),
        canonical_user_id: USER.into(),
        expected_cursor: since,
        next_cursor: next,
        has_more: false,
        items: notes
            .iter()
            .map(|&seq| {
                InboundSyncItem::Project(InboundNoteSyncItem {
                    event_id: id(seq),
                    server_sequence: seq,
                    source_device_id: DEVICE.into(),
                    project_id: "p".into(),
                    entity_id: id(seq),
                    entity_type: "note".into(),
                    operation: "upsert".into(),
                    revision: 1,
                    updated_at: "2026-09-22T00:00:00Z".into(),
                    deleted_at: None,
                    envelope: Some(EncryptedNoteSyncEnvelope {
                        crypto_version: 1,
                        aad_version: 1,
                        nonce: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into(),
                        ciphertext: "AAAAAAAAAAAAAAAAAAAAAA".into(),
                    }),
                })
            })
            .collect(),
    }
}

fn prefix(db: &mut Connection) -> (i64, i64, i64) {
    let state = read_note_sync_pull_state(
        db,
        &ReadNoteSyncPullStateCommand {
            account_id: "a".into(),
            device_id: DEVICE.into(),
            canonical_user_id: USER.into(),
        },
    )
    .unwrap();
    let ack = prepare_note_sync_ack(
        db,
        &PrepareNoteSyncAckCommand {
            account_id: "a".into(),
            device_id: DEVICE.into(),
            canonical_user_id: USER.into(),
        },
    )
    .unwrap();
    (state.pull_cursor, state.ack_cursor, ack.candidate_cursor)
}

#[test]
fn selective_tail_restart_and_profile_changes_recover_gaps_without_acknowledging_them() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let mut db = sqlite::open_database(&path).unwrap();
    let scope = init(&db);
    let blocked = ["map".into(), "activity".into()];
    assert_eq!(resume(&mut db, &scope, &blocked).unwrap(), 0);
    let mut first = page(0, 4, &[1, 3]);
    first.has_more = true;
    let commit =
        |db: &mut Connection| commit_selective_sync_inbound_page(db, &first, &[2, 4], &blocked);
    assert_eq!(commit(&mut db).unwrap().new_events, 2);
    assert_eq!(commit(&mut db).unwrap().replayed_events, 2);
    assert!(
        commit_selective_sync_inbound_page(&mut db, &page(0, 4, &[1]), &[2, 3, 4], &blocked)
            .is_err()
    );
    let tail = page(4, 6, &[]);
    let result = commit_selective_sync_inbound_page(&mut db, &tail, &[5, 6], &blocked).unwrap();
    assert_eq!((result.committed_cursor, result.new_events), (6, 0));
    commit_selective_sync_inbound_page(&mut db, &tail, &[5, 6], &blocked).unwrap();
    db.execute("UPDATE cloud_sync_inbox SET state='applied'", [])
        .unwrap();
    assert_eq!(prefix(&mut db), (1, 0, 1));
    assert!(commit_note_sync_ack(
        &mut db,
        &CommitNoteSyncAckCommand {
            account_id: "a".into(),
            device_id: DEVICE.into(),
            canonical_user_id: USER.into(),
            expected_old_ack_cursor: 0,
            acknowledged_cursor: 6,
        }
    )
    .is_err());
    drop(db);

    let mut db = sqlite::open_database(&path).unwrap();
    assert_eq!(
        resume(&mut db, &scope, &["activity".into(), "map".into()]).unwrap(),
        6
    );
    assert_eq!(prefix(&mut db), (1, 0, 1));
    let reduced = ["map".into()];
    assert_eq!(resume(&mut db, &scope, &reduced).unwrap(), 1);
    assert!(commit_selective_sync_inbound_page(&mut db, &tail, &[5, 6], &blocked).is_err());
    let page2 = page(1, 6, &[2, 3, 4, 6]);
    let result = commit_selective_sync_inbound_page(&mut db, &page2, &[5], &reduced).unwrap();
    assert_eq!((result.new_events, result.replayed_events), (3, 1));
    assert_eq!(prefix(&mut db), (4, 0, 1));
    assert_eq!(resume(&mut db, &scope, &[]).unwrap(), 4);
    let complete = commit_mixed_sync_inbound_page(&mut db, &page(4, 6, &[5, 6])).unwrap();
    assert_eq!((complete.new_events, complete.replayed_events), (1, 1));
    db.execute("UPDATE cloud_sync_inbox SET state='applied'", [])
        .unwrap();
    assert_eq!(prefix(&mut db), (6, 0, 6));
}

#[test]
fn replay_check_is_read_only_and_full_recovery_survives_restart_until_confirmed() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let mut db = sqlite::open_database(&path).unwrap();
    let mut scope = init(&db);
    let blocked = ["map".into()];
    assert!(!replay(&mut db, &scope, &[], None).unwrap());
    resume(&mut db, &scope, &blocked).unwrap();
    commit_selective_sync_inbound_page(&mut db, &page(0, 4, &[1, 3]), &[2, 4], &blocked).unwrap();
    db.execute_batch("PRAGMA query_only=ON").unwrap();
    assert!(!replay(&mut db, &scope, &blocked, None).unwrap());
    assert!(replay(&mut db, &scope, &[], None).unwrap());
    db.execute_batch("PRAGMA query_only=OFF").unwrap();
    assert!(replay(&mut db, &scope, &[], Some(1)).is_err());
    assert_eq!(resume(&mut db, &scope, &[]).unwrap(), 1);
    drop(db);

    let mut db = sqlite::open_database(&path).unwrap();
    assert!(replay(&mut db, &scope, &[], None).unwrap());
    assert!(replay(&mut db, &scope, &[], Some(1)).is_err());
    let mut first = page(1, 3, &[2, 3]);
    first.has_more = true;
    commit_mixed_sync_inbound_page(&mut db, &first).unwrap();
    assert!(replay(&mut db, &scope, &[], Some(3)).is_err());
    assert_eq!(resume(&mut db, &scope, &[]).unwrap(), 3);
    commit_mixed_sync_inbound_page(&mut db, &page(3, 5, &[4, 5])).unwrap();
    drop(db);

    let mut db = sqlite::open_database(&path).unwrap();
    scope.canonical_user_id = id(7);
    assert!(replay(&mut db, &scope, &[], None).is_err());
    assert!(replay(&mut db, &scope, &[], Some(5)).is_err());
    scope.canonical_user_id = USER.into();
    assert!(replay(&mut db, &scope, &blocked, Some(5)).is_err());
    assert!(replay(&mut db, &scope, &[], Some(4)).is_err());
    assert!(replay(&mut db, &scope, &[], Some(6)).is_err());
    assert!(replay(&mut db, &scope, &[], None).unwrap());
    assert!(!replay(&mut db, &scope, &[], Some(5)).unwrap());
    assert!(!replay(&mut db, &scope, &[], None).unwrap());
    assert!(replay(&mut db, &scope, &[], Some(5)).is_err());
    assert_eq!(prefix(&mut db), (5, 0, 0));
}

#[test]
fn replay_tracks_removed_groups_across_profile_changes_and_checks_the_selective_cursor() {
    let mut db = sqlite::open_database(std::path::Path::new(":memory:")).unwrap();
    let scope = init(&db);
    let original = ["map".into(), "activity".into()];
    let swapped = ["map".into(), "document".into()];
    let added = ["document".into(), "activity".into(), "map".into()];
    resume(&mut db, &scope, &original).unwrap();
    commit_selective_sync_inbound_page(&mut db, &page(0, 5, &[1, 3, 5]), &[2, 4], &original)
        .unwrap();
    assert!(!replay(&mut db, &scope, &added, None).unwrap());
    assert!(replay(&mut db, &scope, &swapped, None).unwrap());
    assert_eq!(resume(&mut db, &scope, &swapped).unwrap(), 1);
    commit_selective_sync_inbound_page(&mut db, &page(1, 3, &[2, 3]), &[], &swapped).unwrap();
    assert!(replay(&mut db, &scope, &swapped, Some(3)).is_err());
    // Another profile change must not release a partially replayed history.
    assert!(replay(&mut db, &scope, &added, None).unwrap());
    assert_eq!(resume(&mut db, &scope, &added).unwrap(), 3);
    commit_selective_sync_inbound_page(&mut db, &page(3, 6, &[4, 5]), &[6], &added).unwrap();
    assert_eq!(prefix(&mut db), (5, 0, 0));
    assert!(replay(&mut db, &scope, &swapped, Some(6)).is_err());
    assert!(replay(&mut db, &scope, &added, Some(5)).is_err());
    assert!(replay(&mut db, &scope, &added, None).unwrap());
    assert!(!replay(&mut db, &scope, &added, Some(6)).unwrap());
    assert!(!replay(&mut db, &scope, &added, None).unwrap());
    assert!(replay(&mut db, &scope, &original, None).unwrap());
    assert_eq!(prefix(&mut db), (5, 0, 0));
}

#[test]
fn replay_requires_a_contiguous_final_page_even_after_reaching_the_old_cursor() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let mut db = sqlite::open_database(&path).unwrap();
    let scope = init(&db);
    let blocked = ["map".into()];
    resume(&mut db, &scope, &blocked).unwrap();
    commit_selective_sync_inbound_page(&mut db, &page(0, 3, &[1, 3]), &[2], &blocked).unwrap();
    // A delayed full response must not race a newer selective profile.
    assert!(commit_mixed_sync_inbound_page(&mut db, &page(1, 3, &[2, 3])).is_err());
    assert_eq!(prefix(&mut db), (1, 0, 0));
    assert_eq!(resume(&mut db, &scope, &[]).unwrap(), 1);
    assert!(commit_mixed_sync_inbound_page(&mut db, &page(1, 3, &[3])).is_err());
    assert_eq!(prefix(&mut db), (1, 0, 0));
    let mut next = page(1, 3, &[2, 3]);
    next.has_more = true;
    let result = commit_mixed_sync_inbound_page(&mut db, &next).unwrap();
    assert_eq!((result.new_events, result.replayed_events), (1, 1));
    drop(db);

    let mut db = sqlite::open_database(&path).unwrap();
    assert!(replay(&mut db, &scope, &[], Some(3)).is_err());
    // A changed retry cannot substitute an older row for a missing sequence.
    assert!(commit_mixed_sync_inbound_page(&mut db, &page(1, 3, &[1, 3])).is_err());
    commit_mixed_sync_inbound_page(&mut db, &page(1, 3, &[2, 3])).unwrap();
    assert!(replay(&mut db, &scope, &[], Some(3)).is_err());
    assert!(replay(&mut db, &scope, &[], None).unwrap());
    commit_mixed_sync_inbound_page(&mut db, &page(3, 4, &[4])).unwrap();
    assert!(!replay(&mut db, &scope, &[], Some(4)).unwrap());
    assert_eq!(prefix(&mut db), (4, 0, 0));
}

#[test]
fn replay_cannot_replace_missing_encrypted_bytes_under_an_applied_event() {
    let mut db = sqlite::open_database(std::path::Path::new(":memory:")).unwrap();
    let scope = init(&db);
    let blocked = ["map".into()];
    resume(&mut db, &scope, &blocked).unwrap();
    commit_selective_sync_inbound_page(&mut db, &page(0, 3, &[1, 3]), &[2], &blocked).unwrap();
    db.execute("UPDATE cloud_sync_inbox SET state='applied'", [])
        .unwrap();
    assert_eq!(resume(&mut db, &scope, &[]).unwrap(), 1);
    let mut changed = page(1, 3, &[2, 3]);
    let InboundSyncItem::Project(item) = &mut changed.items[1] else {
        unreachable!()
    };
    item.envelope.as_mut().unwrap().ciphertext = "AQAAAAAAAAAAAAAAAAAAAA".into();
    assert!(matches!(
        commit_mixed_sync_inbound_page(&mut db, &changed),
        Err(NoteSyncError::ConflictingEncryptedObject)
    ));
    db.execute(
        "DELETE FROM cloud_sync_event_objects WHERE event_id=?1",
        [id(3)],
    )
    .unwrap();
    assert!(matches!(
        commit_mixed_sync_inbound_page(&mut db, &changed),
        Err(NoteSyncError::SealedObjectMissing)
    ));
    assert!(replay(&mut db, &scope, &[], None).unwrap());
    assert_eq!(prefix(&mut db), (1, 0, 1));
    let objects: i64 = db
        .query_row("SELECT COUNT(*) FROM cloud_sync_event_objects", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(objects, 1);
}

#[test]
fn selective_replay_checks_retained_families_and_accepts_an_empty_final_pull() {
    let mut db = sqlite::open_database(std::path::Path::new(":memory:")).unwrap();
    let scope = init(&db);
    let original = ["map".into(), "activity".into()];
    let reduced = ["map".into()];
    resume(&mut db, &scope, &original).unwrap();
    commit_selective_sync_inbound_page(&mut db, &page(0, 4, &[1, 3]), &[2, 4], &original).unwrap();
    assert_eq!(resume(&mut db, &scope, &reduced).unwrap(), 1);
    // The retained note at 3 is readable. Its exact bytes must be replayed.
    assert!(
        commit_selective_sync_inbound_page(&mut db, &page(1, 4, &[2]), &[3, 4], &reduced).is_err()
    );
    assert_eq!(resume(&mut db, &scope, &reduced).unwrap(), 1);
    let mut partial = page(1, 4, &[3]);
    partial.has_more = true;
    let result = commit_selective_sync_inbound_page(&mut db, &partial, &[2, 4], &reduced).unwrap();
    assert_eq!((result.new_events, result.replayed_events), (0, 1));
    assert!(replay(&mut db, &scope, &reduced, Some(4)).is_err());
    commit_selective_sync_inbound_page(&mut db, &page(4, 4, &[]), &[], &reduced).unwrap();
    assert!(!replay(&mut db, &scope, &reduced, Some(4)).unwrap());

    // A subsequent profile can legitimately withhold that note.
    let changed = ["map".into(), "note".into()];
    assert_eq!(resume(&mut db, &scope, &changed).unwrap(), 1);
    commit_selective_sync_inbound_page(&mut db, &page(1, 4, &[]), &[2, 3, 4], &changed).unwrap();
    assert!(!replay(&mut db, &scope, &changed, None).unwrap());
    assert_eq!(prefix(&mut db), (1, 0, 0));
}

#[test]
fn replay_marker_and_scan_replacement_are_atomic() {
    let mut db = sqlite::open_database(std::path::Path::new(":memory:")).unwrap();
    let scope = init(&db);
    let blocked = ["activity".into()];
    resume(&mut db, &scope, &blocked).unwrap();
    commit_selective_sync_inbound_page(&mut db, &page(0, 2, &[]), &[1, 2], &blocked).unwrap();
    db.execute_batch(
        "CREATE TEMP TRIGGER fail_scan_delete BEFORE DELETE ON cloud_sync_selective_scan
         BEGIN SELECT RAISE(ABORT,'storage failure'); END;",
    )
    .unwrap();
    assert!(resume(&mut db, &scope, &[]).is_err());
    assert!(!replay(&mut db, &scope, &blocked, None).unwrap());
    assert!(replay(&mut db, &scope, &[], None).unwrap());
    assert_eq!(resume(&mut db, &scope, &blocked).unwrap(), 2);
    commit_selective_sync_inbound_page(&mut db, &page(0, 2, &[]), &[1, 2], &blocked).unwrap();
    assert_eq!(prefix(&mut db), (0, 0, 0));
}

#[test]
fn selective_rejects_missing_overlapping_stale_or_blocked_rows_and_rolls_back() {
    let mut db = sqlite::open_database(std::path::Path::new(":memory:")).unwrap();
    let mut scope = init(&db);
    let blocked = ["map".into()];
    assert!(resume(&mut db, &scope, &["map".into(), "map".into()]).is_err());
    assert!(resume(&mut db, &scope, &["unknown".into()]).is_err());
    resume(&mut db, &scope, &blocked).unwrap();
    for deferred in [vec![2], vec![2, 2], vec![3, 2], vec![1, 2], vec![2, 4]] {
        assert!(commit_selective_sync_inbound_page(
            &mut db,
            &page(0, 3, &[1]),
            &deferred,
            &blocked
        )
        .is_err());
    }
    let mut bad = page(0, 3, &[1, 3]);
    let InboundSyncItem::Project(item) = &mut bad.items[1] else {
        unreachable!()
    };
    item.envelope = None;
    assert!(commit_selective_sync_inbound_page(&mut db, &bad, &[2], &blocked).is_err());
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM cloud_sync_inbox", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(resume(&mut db, &scope, &blocked).unwrap(), 0);
    let blocked = ["note".into()];
    resume(&mut db, &scope, &blocked).unwrap();
    assert!(commit_selective_sync_inbound_page(&mut db, &page(0, 1, &[1]), &[], &blocked).is_err());
    scope.device_id = USER.into();
    assert!(resume(&mut db, &scope, &[]).is_err());
    assert_eq!(prefix(&mut db), (0, 0, 0));
}

#[test]
fn cover_origin_is_bound_to_the_initial_capture_and_account() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let mut db = sqlite::open_database(&path).unwrap();
    let mut scope = init(&db);
    db.execute_batch(
        "INSERT INTO projects(id,name,infinite,unit,status,payload_json)
         VALUES('p','P',0,'symbols','active','{}'),('old','Old',0,'symbols','active','{}');
         INSERT INTO project_order(project_id,position) VALUES('p',0),('old',1);",
    )
    .unwrap();
    let capture = |db: &mut Connection, project: &str| {
        let tx = db.transaction().unwrap();
        let data = serde_json::json!({});
        let intent = crate::project_cover_sync::capture_in_tx(
            &tx,
            "a",
            project,
            DEVICE,
            &data,
            &data,
            Some("cover"),
            &[id(1)],
            "now",
        )
        .unwrap();
        tx.commit().unwrap();
        intent
    };
    let intent = capture(&mut db, "p");
    drop(db);
    let mut old = Connection::open(&path).unwrap();
    let legacy = capture(&mut old, "old");
    drop(old);
    let mut db = Connection::open(&path).unwrap();
    configure(&db, "7.0.0").unwrap();
    assert_eq!(capture(&mut db, "p"), intent);
    assert_eq!(
        cover_source(&db, &scope, &intent).unwrap().as_deref(),
        Some(env!("CARGO_PKG_VERSION"))
    );
    assert_eq!(cover_source(&db, &scope, &legacy).unwrap(), None);
    assert_eq!(
        source_versions(&db, DEVICE, &[intent.clone()]).unwrap(),
        [None]
    );
    scope.canonical_user_id = id(5);
    assert!(cover_source(&db, &scope, &intent).is_err());
}

#[test]
fn selective_mixed_stream_blocks_account_game_and_rolls_back_on_deferred_storage_failure() {
    let mut db = sqlite::open_database(std::path::Path::new(":memory:")).unwrap();
    let scope = init(&db);
    let blocked = ["activity".into()];
    assert_eq!(resume(&mut db, &scope, &blocked).unwrap(), 0);
    let mut mixed = page(0, 3, &[1]);
    let mut account = crate::account_sync::InboundAccountItem {
        event_id: id(3),
        server_sequence: 3,
        source_device_id: DEVICE.into(),
        canonical_user_id: USER.into(),
        scope: "account".into(),
        entity_id: format!("game:{}", id(3)),
        entity_type: "account_game".into(),
        operation: "upsert".into(),
        revision: 1,
        updated_at: "2026-09-22T00:00:00Z".into(),
        deleted_at: None,
        envelope: EncryptedNoteSyncEnvelope {
            crypto_version: 2,
            aad_version: 2,
            nonce: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into(),
            ciphertext: "AAAAAAAAAAAAAAAAAAAAAA".into(),
        },
    };
    mixed.items.push(InboundSyncItem::Account(account.clone()));
    assert!(commit_selective_sync_inbound_page(&mut db, &mixed, &[2], &blocked).is_err());
    account.entity_id = "folder".into();
    account.entity_type = "folder".into();
    mixed.items[1] = InboundSyncItem::Account(account);
    db.execute_batch(
        "CREATE TEMP TRIGGER fail_defer BEFORE INSERT ON cloud_sync_deferred
         BEGIN SELECT RAISE(ABORT,'storage failure'); END;",
    )
    .unwrap();
    assert!(commit_selective_sync_inbound_page(&mut db, &mixed, &[2], &blocked).is_err());
    assert_eq!(resume(&mut db, &scope, &blocked).unwrap(), 0);
    assert_eq!(prefix(&mut db), (0, 0, 0));
    db.execute_batch("DROP TRIGGER fail_defer").unwrap();
    assert_eq!(
        commit_selective_sync_inbound_page(&mut db, &mixed, &[2], &blocked)
            .unwrap()
            .new_events,
        2
    );
    assert_eq!(
        commit_selective_sync_inbound_page(&mut db, &mixed, &[2], &blocked)
            .unwrap()
            .replayed_events,
        2
    );
    assert_eq!(prefix(&mut db), (1, 0, 0));
}
