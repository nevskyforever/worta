//! One read-only snapshot per search session. No editor loads, external files,
//! map-note reconciliation or changes to the sync and migration state.
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

#[derive(Serialize, Default)]
pub(crate) struct Snapshot {
    owners: Vec<Owner>,
    partial: bool,
}

#[derive(Serialize)]
struct Owner {
    scope: Scope,
    map: Option<SearchMap>,
    notes: Vec<Note>,
    document: Option<Document>,
    #[serde(skip)]
    in_app: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Scope {
    project_id: String,
    project_name: String,
    stage_id: Option<String>,
    stage_name: Option<String>,
}

// Only transport text, identifiers and structure. Ignore images, styles,
// binding paths, extensions and arbitrary user metadata during deserialization.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchMap {
    node_data: MapNode,
    free_nodes: Option<Vec<MapNode>>,
    nfprogress_floating_items: Option<Vec<MapNode>>,
}

#[derive(Deserialize, Serialize)]
struct MapNode {
    id: String,
    topic: Option<String>,
    text: Option<String>,
    children: Option<Vec<MapNode>>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
struct Note {
    id: String,
    title: String,
    content: String,
    content_format: String,
    tags: Vec<String>,
    checklist: Vec<ChecklistItem>,
    source_type: String,
    source_node_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct ChecklistItem {
    text: String,
}

#[derive(Serialize)]
struct Document {
    id: String,
    title: String,
    body: String,
}

#[derive(Deserialize)]
struct TextNode {
    #[serde(rename = "type")]
    kind: String,
    text: Option<String>,
    content: Option<Vec<TextNode>>,
}

impl TextNode {
    // Match documentText in search/materials.ts. Inline formatting can split
    // a word into adjacent runs, so only block boundaries and breaks separate it.
    fn append(&self, body: &mut String) {
        if self.kind == "text" {
            if let Some(text) = &self.text {
                body.push_str(text);
            }
        } else {
            if let Some(children) = &self.content {
                for child in children {
                    child.append(body);
                }
            }
            body.push('\n');
        }
    }
}

pub(crate) fn read(path: &Path) -> Result<Snapshot, String> {
    // The startup gate has already validated and migrated the database.
    // Reopening with write access would recreate the app-version triggers.
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    let tx = db.transaction().map_err(|e| e.to_string())?;
    let version: i64 = tx
        .query_row("SELECT schema_version FROM schema_info", [], |row| {
            row.get(0)
        })
        .map_err(|e| e.to_string())?;
    if version != crate::sqlite::CURRENT_SCHEMA_VERSION {
        return Err("search_storage_unavailable".into());
    }
    crate::require_projects_owner(&tx)?;
    crate::require_sqlite_notes_owner(&tx)?;
    let snapshot = collect(&tx).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(snapshot)
}

fn collect(db: &Connection) -> rusqlite::Result<Snapshot> {
    let mut result = Snapshot::default();
    let mut owners = HashMap::new();
    let mut scopes = db.prepare(
        "SELECT id, name, NULL, NULL, CAST(json_extract(payload_json,'$.mindmap') AS TEXT),
                json_extract(payload_json,'$.work_method') IS 'app' FROM projects
         UNION ALL
         SELECT p.id, p.name, s.id, s.name, CAST(json_extract(s.payload_json,'$.mindmap') AS TEXT),
                json_extract(s.payload_json,'$.work_method') IS 'app'
         FROM stages s JOIN projects p ON p.id=s.project_id",
    )?;
    let mut rows = scopes.query([])?;
    while let Some(row) = rows.next()? {
        let scope = Scope {
            project_id: row.get(0)?,
            project_name: row.get(1)?,
            stage_id: row.get(2)?,
            stage_name: row.get(3)?,
        };
        let map = row.get_ref(4)?.as_str_or_null()?.and_then(|value| {
            serde_json::from_str(value)
                .inspect_err(|_| result.partial = true)
                .ok()
        });
        owners.insert(
            (scope.project_id.clone(), scope.stage_id.clone()),
            result.owners.len(),
        );
        result.owners.push(Owner {
            scope,
            map,
            notes: vec![],
            document: None,
            in_app: row.get(5)?,
        });
    }

    let mut notes = db.prepare("SELECT project_id,stage_id,id,payload_json FROM notes")?;
    let mut rows = notes.query([])?;
    while let Some(row) = rows.next()? {
        let key = (row.get(0)?, row.get(1)?);
        let Some(&index) = owners.get(&key) else {
            result.partial = true;
            continue;
        };
        let Ok(mut note) = serde_json::from_str::<Note>(row.get_ref(3)?.as_str()?) else {
            result.partial = true;
            continue;
        };
        note.id = row.get(2)?;
        result.owners[index].notes.push(note);
    }

    let mut docs = db.prepare("SELECT project_id,stage_id,id,title,content_json FROM documents")?;
    let mut rows = docs.query([])?;
    while let Some(row) = rows.next()? {
        let key = (row.get(0)?, row.get(1)?);
        let Some(&index) = owners.get(&key) else {
            result.partial = true;
            continue;
        };
        let owner = &mut result.owners[index];
        // Same eligibility as TextsPage. In particular a sync-only binding
        // is not an editor document even when it has a documents row.
        if !owner.in_app {
            continue;
        }
        let mut body = String::new();
        match serde_json::from_str::<TextNode>(row.get_ref(4)?.as_str()?) {
            Ok(root) if root.kind == "doc" => root.append(&mut body),
            _ => result.partial = true,
        }
        owner.document = Some(Document {
            id: row.get(2)?,
            title: row.get(3)?,
            body,
        });
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_named_owners_maps_notes_and_only_in_app_documents_without_writes() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("nfprogress.db");
        crate::prepare_startup_storage(root.path()).unwrap();
        let db = crate::sqlite::open_database(&path).unwrap();
        db.execute_batch(
            r#"
            INSERT INTO projects(id,name,infinite,unit,status,payload_json)
                VALUES('P','Роман',1,'symbols','активен','{"work_method":"sync","cover_image":"HIDDEN"}');
            INSERT INTO project_order(project_id,position) VALUES('P',0);
            INSERT INTO stages(id,project_id,name,infinite,unit,status,payload_json)
                VALUES('S','P','Глава',1,'symbols','завершен',
                '{"work_method":"app","mindmap":{"nodeData":{"id":"root","topic":"Замысел","children":[],"image":"HIDDEN"},"freeNodes":[{"id":"F","topic":"Тайна"}],"nfprogressFloatingItems":[{"id":"A","text":"Пролог"}]}}');
            INSERT INTO stage_order(stage_id,project_id,position) VALUES('S','P',0);
            INSERT INTO notes(id,project_id,stage_id,payload_json)
                VALUES('N','P',NULL,'{"title":"Стиль","tags":["слово"],"checklist":[{"text":"Правки"}],"metadata":{"key":"HIDDEN"}}'),
                      ('L','P','S','{"source_type":"mindmap","source_node_id":"F","content":"Тайна"}');
            INSERT INTO documents(id,scope_key,project_id,stage_id,title,content_format,content_json,extensions_json)
                VALUES('D','P:S','P','S','Героиня','tiptap-json/v1',
                  '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Сне"},{"type":"text","text":"гопад","marks":[{"type":"bold"}]},{"type":"hardBreak"},{"type":"text","text":"Зима"}]},{"type":"paragraph","content":[{"type":"text","text":"Север"}]},{"type":"image","attrs":{"src":"HIDDEN"}}]}','{}'),
                      ('E','P:project','P',NULL,'HIDDEN','tiptap-json/v1','{"type":"doc"}','{}');
            "#,
        ).unwrap();
        let before: i64 = db
            .query_row("PRAGMA data_version", [], |r| r.get(0))
            .unwrap();
        let snapshot = read(&path).unwrap();
        let after: i64 = db
            .query_row("PRAGMA data_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(before, after);
        assert!(!snapshot.partial);
        assert_eq!(snapshot.owners.len(), 2);
        let project = &snapshot.owners[0];
        let stage = &snapshot.owners[1];
        assert!(project.document.is_none());
        assert_eq!(project.notes[0].tags, ["слово"]);
        assert_eq!(project.notes[0].checklist[0].text, "Правки");
        assert_eq!(stage.notes[0].source_node_id.as_deref(), Some("F"));
        assert_eq!(
            stage.document.as_ref().unwrap().body.trim(),
            "Снегопад\nЗима\nСевер"
        );
        let data = serde_json::to_value(snapshot).unwrap();
        assert!(!data.to_string().contains("HIDDEN"));
        assert_eq!(
            data["owners"][1]["scope"],
            json!({
                "projectId":"P","projectName":"Роман","stageId":"S","stageName":"Глава"
            })
        );
        let map = &data["owners"][1]["map"];
        assert_eq!(map["nodeData"]["topic"], "Замысел");
        assert_eq!(map["freeNodes"][0]["id"], "F");
        assert_eq!(map["nfprogressFloatingItems"][0]["text"], "Пролог");

        db.execute("UPDATE documents SET content_json='{}' WHERE id='D'", [])
            .unwrap();
        let partial = read(&path).unwrap();
        assert!(partial.partial);
        assert_eq!(
            partial.owners[1].document.as_ref().unwrap().title,
            "Героиня"
        );
    }

    #[test]
    fn refuses_missing_or_unmigrated_storage() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("nfprogress.db");
        assert!(read(&path).is_err());
        assert!(!path.exists());
        crate::sqlite::open_database(&path).unwrap();
        assert!(read(&path).is_err());
        crate::prepare_startup_storage(root.path()).unwrap();
        assert!(read(&path).unwrap().owners.is_empty());
    }
}
