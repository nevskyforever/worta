//! The local inbox is independent of projects until assignment. Only the
//! resulting project note goes through the normal project sync writer.
use crate::{insert_note, open_notes_database, project_metadata_sync, require_sqlite_notes_owner};
use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct QuickNote {
    id: String,
    content: String,
    created_at: String,
}

fn validate_id(id: &str) -> Result<(), String> {
    if !project_metadata_sync::uuid(id) || id.as_bytes()[14] != b'4' {
        return Err("invalid_quick_note".into());
    }
    Ok(())
}

impl QuickNote {
    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            content: row.get(1)?,
            created_at: row.get(2)?,
        })
    }

    fn validate(&self) -> Result<(), String> {
        validate_id(&self.id)?;
        // JS emits milliseconds. Reuse the calendar checks for the six-digit wire format.
        let valid_date = self.created_at.strip_suffix('Z').is_some_and(|date| {
            date.len() == 23 && project_metadata_sync::timestamp(&format!("{date}000Z"))
        });
        if !valid_date
            || self.content.trim().is_empty()
            || self.content.contains('\0')
            || self.content.encode_utf16().count() > 16_000
        {
            return Err("invalid_quick_note".into());
        }
        Ok(())
    }
}

fn storage_error(_: rusqlite::Error) -> String {
    "quick_note_storage".into()
}

fn list(db: &Connection) -> Result<Vec<QuickNote>, String> {
    require_sqlite_notes_owner(db)?;
    let mut statement = db
        .prepare("SELECT id,content,created_at FROM quick_notes ORDER BY created_at DESC, id DESC")
        .map_err(storage_error)?;
    let rows = statement
        .query_map([], QuickNote::read)
        .map_err(storage_error)?;
    rows.map(|row| {
        let note = row.map_err(storage_error)?;
        note.validate()?;
        Ok(note)
    })
    .collect()
}

fn find(db: &Connection, id: &str) -> Result<Option<QuickNote>, String> {
    db.query_row(
        "SELECT id,content,created_at FROM quick_notes WHERE id=?1",
        [id],
        QuickNote::read,
    )
    .optional()
    .map_err(storage_error)
}

fn save(db: &mut Connection, note: &QuickNote) -> Result<(), String> {
    note.validate()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(storage_error)?;
    require_sqlite_notes_owner(&tx)?;
    if let Some(previous) = find(&tx, &note.id)? {
        if previous != *note {
            return Err("quick_note_changed".into());
        }
    } else {
        // Do not resurrect a note on a late retry after assignment.
        let inserted = tx
            .execute(
                "INSERT INTO quick_notes(id,content,created_at)
             SELECT ?1,?2,?3 WHERE NOT EXISTS (SELECT 1 FROM notes WHERE id=?1)",
                params![note.id, note.content, note.created_at],
            )
            .map_err(storage_error)?;
        if inserted != 1 {
            return Err("quick_note_changed".into());
        }
    }
    tx.commit().map_err(storage_error)
}

fn remove(db: &Connection, id: &str) -> Result<(), String> {
    validate_id(id)?;
    require_sqlite_notes_owner(db)?;
    if db
        .execute("DELETE FROM quick_notes WHERE id=?1", [id])
        .map_err(storage_error)?
        != 1
    {
        return Err("quick_note_changed".into());
    }
    Ok(())
}

fn assign(db: &mut Connection, id: &str, project: &str, stage: Option<&str>) -> Result<(), String> {
    validate_id(id)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(storage_error)?;
    require_sqlite_notes_owner(&tx)?;
    let note = find(&tx, id)?.ok_or("quick_note_changed")?;
    note.validate()?;
    insert_note(
        &tx,
        project,
        stage,
        id,
        "plain",
        &note.content,
        Some(&note.created_at),
    )?;
    remove(&tx, id)?;
    tx.commit().map_err(storage_error)
}

#[tauri::command]
pub(crate) fn list_quick_notes() -> Result<Vec<QuickNote>, String> {
    list(&open_notes_database(false)?)
}

#[tauri::command]
pub(crate) fn save_quick_note(note: QuickNote) -> Result<(), String> {
    save(&mut open_notes_database(true)?, &note)
}

#[tauri::command]
pub(crate) fn delete_quick_note(note_id: String) -> Result<(), String> {
    remove(&open_notes_database(true)?, &note_id)
}

#[tauri::command]
pub(crate) fn move_quick_note(
    note_id: String,
    project_id: String,
    stage_id: Option<String>,
) -> Result<(), String> {
    assign(
        &mut open_notes_database(true)?,
        &note_id,
        &project_id,
        stage_id.as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> QuickNote {
        QuickNote {
            id: "123e4567-e89b-42d3-a456-426614174030".into(),
            content: "  Идея\n<b>📖</b>  ".into(),
            created_at: "2026-10-02T03:04:05.123Z".into(),
        }
    }

    #[test]
    fn validates_js_lengths_uuid_and_timestamp_before_storage() {
        let mut note = sample();
        let value = serde_json::to_value(&note).unwrap();
        assert_eq!(value["createdAt"], note.created_at);
        for content in ["\t\n", "a\0b", &"📖".repeat(8001)] {
            note.content = content.into();
            assert!(note.validate().is_err());
        }
        note.content = "📖".repeat(8000);
        note.validate().unwrap();
        note.id = "123e4567-e89b-12d3-a456-426614174030".into();
        assert!(note.validate().is_err());
        note.id = sample().id;
        note.created_at = "2026-02-29T03:04:05.123Z".into();
        assert!(note.validate().is_err());
    }

    #[test]
    fn inbox_survives_restart_without_a_project_and_saves_idempotently() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("nfprogress.db");
        let mut db = crate::sqlite::open_database(&path).unwrap();
        let note = sample();
        assert!(save(&mut db, &note).is_err());
        crate::initialize_fresh_desktop_database(&db, root.path()).unwrap();
        save(&mut db, &note).unwrap();
        save(&mut db, &note).unwrap();
        let mut next = sample();
        next.content = "Вторая".into();
        assert!(save(&mut db, &next).is_err());
        next.id = project_metadata_sync::new_event_id().unwrap();
        next.created_at = "2026-10-02T03:04:05.124Z".into();
        save(&mut db, &next).unwrap();
        drop(db);
        let db = crate::sqlite::open_database(&path).unwrap();
        let notes = list(&db).unwrap();
        assert_eq!(notes.len(), 2);
        assert!(notes[0] == next && notes[1] == note);
        remove(&db, &next.id).unwrap();
        assert!(list(&db).unwrap() == [note]);
        for table in ["projects", "notes", "settings", "cloud_sync_outbox"] {
            let count: i64 = db
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(count, 0, "{table}");
        }
    }

    #[test]
    fn invalid_or_completed_targets_preserve_the_inbox_and_stage_assignment_is_exact() {
        let root = tempfile::tempdir().unwrap();
        let mut db = crate::sqlite::open_database(&root.path().join("nfprogress.db")).unwrap();
        crate::initialize_fresh_desktop_database(&db, root.path()).unwrap();
        db.execute_batch(
            "INSERT INTO projects(id,name,infinite,unit,status,payload_json) VALUES
                ('P','P',1,'symbols','активен','{}'), ('Q','Q',1,'symbols','активен','{}'),
                ('R','R',1,'symbols','завершен','{}');
             INSERT INTO project_order VALUES('P',0),('Q',1),('R',2);
             INSERT INTO stages(id,project_id,name,infinite,unit,status,payload_json) VALUES
                ('stage','P','Chapter',1,'symbols','активен','{}'),
                ('done','P','Done',1,'symbols','завершен','{}');
             INSERT INTO stage_order VALUES('stage','P',0),('done','P',1);",
        )
        .unwrap();
        let note = sample();
        save(&mut db, &note).unwrap();
        for (project, stage) in [
            ("missing", None),
            ("R", None),
            ("P", Some("done")),
            ("Q", Some("stage")),
            ("P", Some("missing")),
        ] {
            assert!(assign(&mut db, &note.id, project, stage).is_err());
            assert!(find(&db, &note.id).unwrap().as_ref() == Some(&note));
        }
        crate::create_note_in_connection(&mut db, "P", None, "previous").unwrap();
        assign(&mut db, &note.id, "P", Some("stage")).unwrap();
        assert!(list(&db).unwrap().is_empty());
        assert!(assign(&mut db, &note.id, "Q", None).is_err());
        assert!(save(&mut db, &note).is_err());
        let view = crate::list_notes_in_connection(&db, "P".into(), Some("stage".into())).unwrap();
        assert_eq!(view["notes"].as_array().unwrap().len(), 1);
        let result = &view["notes"][0];
        assert_eq!(result["id"], note.id);
        assert_eq!(result["stage_name"], "Chapter");
        assert_eq!(result["created_at"], note.created_at);
        assert_eq!(result["content"], note.content);
        assert_eq!(result["title"], "");
        assert_eq!(result["content_format"], "plain");
        assert_eq!(result["sort_order"], 1);
    }

    #[test]
    fn project_assignment_and_its_sync_intent_commit_or_roll_back_together() {
        let (mut db, path) = crate::account_catalog::tests::setup();
        crate::account_catalog::tests::seed(&mut db);
        db.execute_batch(
            "UPDATE storage_ownership SET owner='sqlite' WHERE subsystem IN ('notes','projects');
             INSERT INTO cloud_content_note_migrations VALUES('a','C1','test',1,'now');
             CREATE TRIGGER keep_inbox BEFORE DELETE ON quick_notes
             BEGIN SELECT RAISE(ABORT,'injected failure'); END;",
        )
        .unwrap();
        let note = sample();
        save(&mut db, &note).unwrap();
        assert_eq!(
            assign(&mut db, &note.id, "C1", None).unwrap_err(),
            "quick_note_storage"
        );
        assert!(find(&db, &note.id).unwrap().as_ref() == Some(&note));
        for table in [
            "notes",
            "cloud_sync_outbox",
            "cloud_sync_note_intents",
            "cloud_content_note_writer_events",
        ] {
            let count: i64 = db
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(count, 0, "{table}");
        }
        db.execute_batch("DROP TRIGGER keep_inbox").unwrap();
        assign(&mut db, &note.id, "C1", None).unwrap();
        assert!(list(&db).unwrap().is_empty());
        let frame: Vec<u8> = db
            .query_row(
                "SELECT w.canonical_frame FROM cloud_content_note_writer_events w
             JOIN cloud_sync_outbox o ON w.event_id=o.event_id
             JOIN notes n ON n.id=o.entity_id AND n.payload_json=w.snapshot_json
             WHERE o.project_id='C1' AND o.entity_id=?1 AND n.stage_id IS NULL",
                [&note.id],
                |r| r.get(0),
            )
            .unwrap();
        let opened = crate::content_note_sync::decode(&frame).unwrap();
        assert_eq!(opened.root["event"]["note"]["content"], note.content);
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
}
