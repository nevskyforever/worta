use super::*;
use crate::content_resolution::Inputs;

fn node(id: &str) -> Value {
    json!({"id":id,"topic":id,"children":[]})
}
fn tree(ids: &[&str]) -> Value {
    let children: Vec<_> = ids.iter().map(|id| node(id)).collect();
    json!({"data":{"nodeData":{"id":"root","topic":"root","children":children}},"annotations":{}})
}
fn combined(base: Value, versions: Vec<Value>) -> Value {
    merge::combine(Inputs { base, versions }).unwrap()
}

#[test]
fn map_resolution_preserves_both_verified_changes_and_waits_for_exact_echo() {
    let (db, path, root) = activated();
    let mut left = root.clone();
    left.header.event_id = metadata::new_event_id().unwrap();
    left.header.parents = vec![root.header.event_id.clone()];
    left.header.operation = "update".into();
    left.header.revision = 2;
    left.header.generation = 2;
    let mut right = left.clone();
    right.header.event_id = metadata::new_event_id().unwrap();
    left.map["data"]["nodeData"]["topic"] = json!("Renamed root");
    right.map["data"]["nodeData"]["children"][0]["children"] = json!([node("new")]);
    drop(db);
    assert_eq!(receive(&path, &left, 3), "applied");
    assert_eq!(receive(&path, &right, 4), "conflict_preserved");
    let mut db = sqlite::open_database(&path).unwrap();
    assert_eq!(reconcile(&mut db, &scope()).unwrap()["queued"], 1);
    assert_eq!(reconcile(&mut db, &scope()).unwrap()["queued"], 0);
    let pending = pending(&db, A, &scope().device_id, false).unwrap();
    assert_eq!(pending.len(), 1);
    let event: codec::Event = serde_json::from_value(pending[0]["event"].clone()).unwrap();
    assert_eq!(event.header.operation, "resolution");
    let mut expected = [left.header.event_id, right.header.event_id];
    expected.sort();
    assert_eq!(event.header.parents, expected);
    let mut merged = right.map;
    merged["data"]["nodeData"]["topic"] = json!("Renamed root");
    assert_eq!(event.map, merged);
    seal(
        &mut db,
        A,
        &event.header.event_id,
        &codec::encode(&event).unwrap(),
        &[1; 24],
        &[2; 32],
    )
    .unwrap();
    assert_eq!(current(&db, "P1", None, NOW).unwrap(), left.map);
    drop(db);
    assert_eq!(receive(&path, &event, 5), "applied");
    let mut db = sqlite::open_database(&path).unwrap();
    assert_eq!(current(&db, "P1", None, NOW).unwrap(), merged);
    assert_eq!(reconcile(&mut db, &scope()).unwrap()["pending"], false);
    for seq in 2..=5 {
        assert!(ack_proven(&db, A, seq).unwrap());
    }
    drop(db);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn map_incompatible_roots_leave_both_branches_without_a_partial_decision() {
    let (db, path, root) = activated();
    let mut left = root.clone();
    left.header.event_id = metadata::new_event_id().unwrap();
    left.header.parents = vec![root.header.event_id.clone()];
    left.header.operation = "update".into();
    left.header.revision = 2;
    left.header.generation = 2;
    let mut right = left.clone();
    right.header.event_id = metadata::new_event_id().unwrap();
    left.map["data"]["nodeData"]["topic"] = json!("Renamed root");
    right.map["data"]["nodeData"]["id"] = json!("different");
    right.map["data"]["arrows"][0]["from"] = json!("different");
    drop(db);
    assert_eq!(receive(&path, &left, 3), "applied");
    assert_eq!(receive(&path, &right, 4), "conflict_preserved");
    let mut db = sqlite::open_database(&path).unwrap();
    let previous = source(&db, "P1", None).unwrap();
    for _ in 0..2 {
        assert_eq!(reconcile(&mut db, &scope()).unwrap()["queued"], 0);
        assert_eq!(source(&db, "P1", None).unwrap(), previous);
        assert_eq!(tips(&db, A, "P1", "project-map").unwrap().len(), 2);
        assert!(pending(&db, A, &scope().device_id, false)
            .unwrap()
            .is_empty());
        assert_eq!(
            db.query_row("SELECT count(*) FROM cloud_map_decisions", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
    drop(db);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn map_merge_rejects_identity_collisions_and_honors_deletions() {
    let base = fixture().map;
    for variant in ["root", "note_id", "created_at"] {
        let mut changed = base.clone();
        if variant == "root" {
            changed["data"]["nodeData"]["id"] = json!("different");
            changed["data"]["arrows"][0]["from"] = json!("different");
        } else {
            changed["annotations"]["note-1"][variant] = json!("2026-10-04T00:00:00.000000Z");
        }
        assert_eq!(
            merge::combine(Inputs {
                base: base.clone(),
                versions: vec![base.clone(), changed]
            })
            .unwrap_err(),
            "map_merge_ambiguous"
        );
    }
    assert_eq!(combined(base.clone(), vec![Value::Null, base]), Value::Null);
}

#[test]
fn map_floating_nodes_are_promoted_and_broken_links_are_removed() {
    let mut base = tree(&["a"]);
    base["data"]["nfprogressFloatingItems"] = json!([
        {"id":"p","kind":"node","text":"old","x":1,"y":1},
        {"id":"q","kind":"node","text":"old","x":2,"y":2,"parentId":"p"}
    ]);
    let mut left = base.clone();
    left["data"]["nfprogressFloatingItems"]
        .as_array_mut()
        .unwrap()
        .pop();
    left["data"]["nfprogressFloatingItems"][0]["x"] = json!(20);
    let mut right = base.clone();
    right["data"]["nfprogressFloatingItems"][0]["text"] = json!("new");
    right["data"]["nfprogressFloatingItems"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"r","kind":"node","text":"new","x":3,"y":3,"parentId":"q"}));
    right["data"]["nfprogressFloatingLinks"] = json!([
        {"id":"drop","from":"q","fromType":"floating","toType":"node","to":"a"},
        {"id":"keep","from":"r","fromType":"floating","toType":"node","to":"a"}
    ]);
    let result = combined(base, vec![left, right]);
    let rows = &result["data"]["nfprogressFloatingItems"];
    assert_eq!(rows[0]["x"], 20);
    assert_eq!(rows[0]["text"], "new");
    assert_eq!(rows[1]["parentId"], "p");
    assert_eq!(
        result["data"]["nfprogressFloatingLinks"],
        json!([
            {"id":"keep","from":"r","fromType":"floating","toType":"node","to":"a"}
        ])
    );
}

#[test]
fn map_merges_node_moves_fields_and_independent_sibling_order() {
    let mut base = tree(&["a", "b", "c", "d", "e"]);
    base["data"]["nodeData"]["children"][4]["style"] = json!({"color":"blue","fontSize":12});
    let mut left = base.clone();
    let mut right = base.clone();
    let l = left["data"]["nodeData"]["children"].as_array_mut().unwrap();
    l.swap(0, 1);
    l[4]["style"]["color"] = json!("red");
    l.insert(2, node("new-left"));
    let r = right["data"]["nodeData"]["children"]
        .as_array_mut()
        .unwrap();
    r.swap(2, 3);
    r[4]["style"]["fontSize"] = json!(16);
    r.push(node("new-right"));
    let result = combined(base, vec![left, right]);
    let children = result["data"]["nodeData"]["children"].as_array().unwrap();
    assert_eq!(
        children
            .iter()
            .map(|v| v["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["b", "a", "new-left", "d", "c", "e", "new-right"]
    );
    assert_eq!(children[5]["style"], json!({"color":"red","fontSize":16}));
}

#[test]
fn map_removal_wins_and_new_descendant_moves_to_live_ancestor() {
    let mut base = tree(&["a", "b"]);
    base["data"]["nodeData"]["children"][0]["children"] = json!([node("gone"), node("last")]);
    let mut left = base.clone();
    left["data"]["nodeData"]["children"][0]["children"] = json!([node("last")]);
    let mut right = base.clone();
    let old = &mut right["data"]["nodeData"]["children"][0]["children"][0];
    old["topic"] = json!("still deleted");
    old["children"] = json!([node("new"), node("another")]);
    right["data"]["arrows"] =
        json!([{"id":"drop","from":"gone","to":"b"},{"id":"keep","from":"new","to":"b"}]);
    let result = combined(base, vec![left, right]);
    assert_eq!(
        result["data"]["nodeData"]["children"][0]["children"],
        json!([node("new"), node("another"), node("last")])
    );
    assert_eq!(
        result["data"]["arrows"],
        json!([{"id":"keep","from":"new","to":"b"}])
    );
}

#[test]
fn map_competing_moves_break_only_the_cycle() {
    let base = tree(&["a", "b", "c"]);
    let mut left = tree(&["b", "c"]);
    left["data"]["nodeData"]["children"][0]["children"] = json!([node("a")]);
    left["data"]["nodeData"]["children"][1]["topic"] = json!("kept");
    let mut right = tree(&["a", "c"]);
    right["data"]["nodeData"]["children"][0]["children"] = json!([node("b")]);
    let result = combined(base, vec![left, right]);
    let children = &result["data"]["nodeData"]["children"];
    assert_eq!(children[0]["id"], "a");
    assert_eq!(children[0]["children"][0]["id"], "b");
    assert_eq!(children[1]["topic"], "kept");
}

#[test]
fn map_preserves_arrow_edits_and_rebases_summary_endpoints() {
    let mut base = tree(&["a", "b"]);
    base["data"]["summaries"] =
        json!([{"id":"s","parent":"root","start":0,"end":1,"label":"group"}]);
    base["data"]["arrows"] = json!([{"id":"go","from":"a","to":"b","label":"text"}]);
    let mut left = base.clone();
    left["data"]["nodeData"]["children"]
        .as_array_mut()
        .unwrap()
        .insert(0, node("x"));
    left["data"]["summaries"][0]["start"] = json!(1);
    left["data"]["summaries"][0]["end"] = json!(2);
    left["data"]["arrows"][0]["label"] = json!("left text");
    let mut right = base.clone();
    right["data"]["summaries"][0]["label"] = json!("new");
    right["data"]["arrows"][0]["label"] = json!("text right");
    right["data"]["arrows"][0]["bidirectional"] = json!(true);
    let result = combined(base, vec![left, right]);
    assert_eq!(
        result["data"]["summaries"][0],
        json!({"id":"s","parent":"root","start":1,"end":2,"label":"new"})
    );
    assert_eq!(result["data"]["arrows"][0]["label"], "left text right");
    assert_eq!(result["data"]["arrows"][0]["bidirectional"], true);
}

#[test]
fn map_merge_preserves_linked_note_text_checklist_and_tags() {
    let base = fixture().map;
    let mut left = base.clone();
    let mut right = base.clone();
    left["data"]["freeNodes"][0]["topic"] = json!("new note");
    left["annotations"]["note-1"]["tags"] = json!(["tag", "a"]);
    left["annotations"]["note-1"]["checklist"][0]["checked"] = json!(false);
    right["annotations"]["note-1"]["title"] = json!("new title");
    right["annotations"]["note-1"]["checklist"][0]["text"] = json!("new task");
    right["annotations"]["note-1"]["tags"] = json!(["tag", "b"]);
    let result = combined(base, vec![left, right]);
    let note = &result["annotations"]["note-1"];
    assert_eq!(result["data"]["freeNodes"][0]["topic"], "new note");
    assert_eq!(note["title"], "new title");
    assert_eq!(note["tags"], json!(["tag", "a", "b"]));
    assert_eq!(
        note["checklist"][0],
        json!({"id":"check-1","text":"new task","checked":false})
    );
}
