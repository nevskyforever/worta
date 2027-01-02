//! SQLite-owned document records and bounded local Word/Scrivener boundaries.
//!
//! The frontend only passes typed document data or bytes selected by the user.
//! This module never exposes an arbitrary read/write filesystem bridge.

use std::fs::{self, OpenOptions};
use std::io::{Cursor, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use quick_xml::events::Event;
use quick_xml::Reader;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use zip::write::SimpleFileOptions;
use zip::ZipArchive;

#[path = "external_reattach.rs"]
mod external_reattach;

const EMPTY_DOCUMENT: &str = r#"{"type":"doc","content":[{"type":"paragraph"}]}"#;
const MAX_DOCX_BYTES: usize = 100 * 1024 * 1024;
const MAX_DOCX_ENTRIES: usize = 10_000;
const MAX_DOCX_EXPANDED_BYTES: u64 = 250 * 1024 * 1024;
const MIN_LINE_HEIGHT_MULTIPLIER: f64 = 0.5;
const MAX_LINE_HEIGHT_MULTIPLIER: f64 = 5.0;
const MAX_XML_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WordImportResult {
    pub content: Value,
    pub symbols: usize,
    pub hash: String,
    pub changed: bool,
    pub project: Option<Value>,
    pub progress: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentScope {
    pub project_id: String,
    #[serde(default)]
    pub stage_id: Option<String>,
    #[serde(default)]
    pub expected_heads: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentSaveCommand {
    pub project_id: String,
    #[serde(default)]
    pub stage_id: Option<String>,
    pub content: Value,
    #[serde(default)]
    pub expected_heads: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentRenameCommand {
    pub project_id: String,
    #[serde(default)]
    pub stage_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub expected_heads: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentFileCommand {
    pub project_id: String,
    #[serde(default)]
    pub stage_id: Option<String>,
    pub path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentWordWriteCommand {
    pub project_id: String,
    #[serde(default)]
    pub stage_id: Option<String>,
    pub content_base64: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentExternalAcceptCommand {
    pub project_id: String,
    #[serde(default)]
    pub stage_id: Option<String>,
    pub content: Value,
    pub source_hash: String,
    #[serde(default)]
    pub expected_heads: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WordImportCommand {
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub stage_id: Option<String>,
    pub bytes: Vec<u8>,
    #[serde(default)]
    pub filename: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WordExportCommand {
    pub content: Value,
    pub target_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentProgressCommand {
    pub project_id: String,
    #[serde(default)]
    pub stage_id: Option<String>,
    #[serde(default)]
    pub content: Option<Value>,
    #[serde(default)]
    pub expected_heads: Option<Value>,
}

#[derive(Debug, Serialize)]
pub struct ExternalDocumentResult {
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ScrivenerItem {
    pub id: String,
    pub title: String,
    pub children: Vec<ScrivenerItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScrivenerInspectCommand {
    pub path: String,
}

#[derive(Debug)]
struct SourceSnapshot {
    bytes: Vec<u8>,
    hash: String,
    modified_at: String,
}

fn now() -> String {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let days = seconds / 86_400;
    let remainder = seconds % 86_400;
    let (year, month, day) = civil_from_days(days as i64);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        remainder / 3600,
        (remainder % 3600) / 60,
        remainder % 60
    )
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    (y + if m <= 2 { 1 } else { 0 }, m, d)
}

fn sha256(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn scope_key(project_id: &str, stage_id: Option<&str>) -> String {
    format!("{project_id}:{}", stage_id.unwrap_or("project"))
}

fn stable_id(scope: &str) -> String {
    format!("document-{}", &sha256(scope.as_bytes())[..40])
}

fn binding_id(document_id: &str) -> String {
    format!("document-binding-{}", &sha256(document_id.as_bytes())[..40])
}

fn document_id_for_scope(
    connection: &rusqlite::Connection,
    project_id: &str,
    stage_id: Option<&str>,
) -> Result<String, String> {
    let scope = scope_key(project_id, stage_id);
    let existing: Option<String> = connection
        .query_row(
            "SELECT id FROM documents WHERE scope_key=?1",
            [scope.as_str()],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(id) = existing {
        return Ok(id);
    }
    let base = stable_id(&scope);
    for generation in 0..4096 {
        let candidate = if generation == 0 {
            base.clone()
        } else {
            format!("{base}-{generation}")
        };
        let occupied: bool = connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM documents WHERE id=?1 AND scope_key!=?2)",
                params![candidate, scope],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if !occupied {
            return Ok(candidate);
        }
    }
    Err("document_identity_collision".into())
}

fn validate_content(content: &Value) -> Result<(), String> {
    if content.get("type").and_then(Value::as_str) != Some("doc") {
        return Err("Документ должен быть в формате Tiptap JSON.".to_string());
    }
    if serde_json::to_vec(content)
        .map_err(|_| "Некорректный документ.".to_string())?
        .len()
        > 32 * 1024 * 1024
    {
        return Err("Документ превышает допустимый размер 32 МБ.".to_string());
    }
    Ok(())
}

fn symbols(value: &Value) -> usize {
    match value {
        Value::Object(object) => {
            object
                .get("text")
                .and_then(Value::as_str)
                .map_or(0, |text| text.chars().count())
                + object
                    .get("content")
                    .and_then(Value::as_array)
                    .map_or(0, |items| items.iter().map(symbols).sum())
        }
        Value::Array(items) => items.iter().map(symbols).sum(),
        _ => 0,
    }
}

// Formatting, document revisions, archive timestamps and Scrivener binder
// metadata are not changes to the manuscript. Match symbols() exactly.
fn manuscript_text(value: &Value) -> String {
    fn append(value: &Value, out: &mut String) {
        if let Some(text) = value["text"].as_str() {
            out.push_str(text);
        }
        if let Some(items) = value.as_array().or_else(|| value["content"].as_array()) {
            for item in items {
                append(item, out);
            }
        }
    }
    let mut text = String::new();
    append(value, &mut text);
    text
}

fn changed_symbols(before: &str, after: &str) -> u64 {
    // Work in Unicode scalar values rather than bytes. Exclude an unchanged
    // prefix/suffix first so inserting a letter never counts the shifted tail.
    let prefix = before
        .chars()
        .zip(after.chars())
        .take_while(|(a, b)| a == b)
        .map(|(c, _)| c.len_utf8())
        .sum::<usize>();
    let (a, b) = (&before[prefix..], &after[prefix..]);
    let suffix = a
        .chars()
        .rev()
        .zip(b.chars().rev())
        .take_while(|(a, b)| a == b)
        .map(|(c, _)| c.len_utf8())
        .sum::<usize>();
    let (a, b) = (&a[..a.len() - suffix], &b[..b.len() - suffix]);
    let (old, new) = (a.chars().count(), b.chars().count());
    let matches = a.chars().zip(b.chars()).filter(|(x, y)| x == y).count();
    let matches = if old != new {
        matches.max(
            a.chars()
                .rev()
                .zip(b.chars().rev())
                .filter(|(x, y)| x == y)
                .count(),
        )
    } else {
        matches
    };
    (old.max(new) - matches) as u64
}

// Keep a single local comparison point per source. Only the resulting count
// goes into progress facts. Never add the source text to a sync payload.
fn comparison_key(document_id: &str, editor: bool) -> String {
    let kind = if editor { "editor" } else { "external" };
    format!("progress_text_v1:{kind}:{document_id}")
}

fn previous_text(db: &rusqlite::Connection, key: &str) -> Result<Option<String>, String> {
    db.query_row(
        "SELECT value_json FROM document_metadata WHERE key=?1",
        [key],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .map_err(|e| e.to_string())?
    .map(|value| serde_json::from_str(&value).map_err(|e| e.to_string()))
    .transpose()
}

fn set_comparison(db: &rusqlite::Connection, key: &str, text: &str) -> Result<(), String> {
    db.execute(
        "INSERT INTO document_metadata(key,value_json) VALUES(?1,?2)
        ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
        params![key, serde_json::to_string(text).map_err(|e| e.to_string())?],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn clear_comparison(
    db: &rusqlite::Connection,
    document_id: &str,
    editor: bool,
) -> Result<(), String> {
    db.execute(
        "DELETE FROM document_metadata WHERE key=?1",
        [comparison_key(document_id, editor)],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

// Also cover migrated Word/Scrivener sources without a documents row. Run
// before deleting the owner, inside the repository's deletion transaction.
pub(crate) fn delete_progress_text(
    db: &rusqlite::Connection,
    project: Option<&str>,
    stage: Option<&str>,
) -> rusqlite::Result<()> {
    if project.is_none() && stage.is_none() {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let mut query = db.prepare(
        "SELECT p.id,NULL,d.id FROM projects p LEFT JOIN documents d
            ON d.project_id=p.id AND d.stage_id IS NULL WHERE p.id=?1 AND ?2 IS NULL
         UNION ALL SELECT s.project_id,s.id,d.id FROM stages s LEFT JOIN documents d
            ON d.project_id=s.project_id AND d.stage_id=s.id
            WHERE (?1 IS NULL OR s.project_id=?1) AND (?2 IS NULL OR s.id=?2)",
    )?;
    let ids = query.query_map(params![project, stage], |r| {
        let project: String = r.get(0)?;
        let stage: Option<String> = r.get(1)?;
        Ok(r.get::<_, Option<String>>(2)?
            .unwrap_or_else(|| stable_id(&scope_key(&project, stage.as_deref()))))
    })?;
    for id in ids {
        let id = id?;
        db.execute(
            "DELETE FROM document_metadata WHERE key IN (?1,?2)",
            params![comparison_key(&id, true), comparison_key(&id, false)],
        )?;
    }
    Ok(())
}

// First autosave after recording: keep the previous text until the next
// explicit progress action. Later autosaves must not replace the baseline.
fn remember_editor_text(db: &rusqlite::Connection, document_id: &str) -> Result<(), String> {
    let key = comparison_key(document_id, true);
    let old = db
        .query_row(
            "SELECT content_json FROM documents WHERE id=?1
        AND NOT EXISTS(SELECT 1 FROM document_metadata WHERE key=?2)",
            params![document_id, key],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(content) = old {
        set_comparison(db, &key, &manuscript_text(&parse_content(content)?))?;
    }
    Ok(())
}

fn open() -> Result<(rusqlite::Connection, PathBuf), String> {
    let root = crate::sqlite_data_root()?;
    fs::create_dir_all(&root)
        .map_err(|error| format!("Не удалось открыть data directory: {error}"))?;
    let mut connection = crate::sqlite::open_database(&root.join("nfprogress.db"))
        .map_err(|error| error.to_string())?;
    migrate_legacy_documents(&mut connection, &root)?;
    Ok((connection, root))
}

fn project_entity(
    connection: &rusqlite::Connection,
    project_id: &str,
    stage_id: Option<&str>,
) -> Result<(String, Value, bool), String> {
    let (id, raw): (String, String) = if let Some(stage_id) = stage_id {
        connection
            .query_row(
                "SELECT id,payload_json FROM stages WHERE id=?1 AND project_id=?2",
                params![stage_id, project_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|_| "Этап не найден.".to_string())?
    } else {
        connection
            .query_row(
                "SELECT id,payload_json FROM projects WHERE id=?1",
                [project_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|_| "Проект не найден.".to_string())?
    };
    let payload: Value =
        serde_json::from_str(&raw).map_err(|_| "Некорректный payload проекта.".to_string())?;
    let app = payload
        .get("work_method")
        .and_then(Value::as_str)
        .unwrap_or("manual")
        == "app";
    Ok((id, payload, app))
}

fn validate_scope(
    connection: &rusqlite::Connection,
    project_id: &str,
    stage_id: Option<&str>,
) -> Result<(String, Value), String> {
    let (id, payload, app) = project_entity(connection, project_id, stage_id)?;
    if stage_id.is_none()
        && payload
            .get("stages")
            .and_then(Value::as_array)
            .is_some_and(|stages| !stages.is_empty())
    {
        return Err("У проекта с этапами нет отдельного текста.".to_string());
    }
    if !app {
        return Err("Для работы с текстом выберите метод «В приложении».".to_string());
    }
    Ok((id, payload))
}

fn parse_content(raw: String) -> Result<Value, String> {
    serde_json::from_str(&raw).map_err(|_| "Некорректный документ в SQLite.".to_string())
}

fn document_row(
    connection: &rusqlite::Connection,
    project_id: &str,
    stage_id: Option<&str>,
) -> Result<Option<Value>, String> {
    if connection.is_autocommit() {
        connection
            .execute_batch("BEGIN DEFERRED")
            .map_err(|e| e.to_string())?;
        let result = document_row(connection, project_id, stage_id);
        connection
            .execute_batch(if result.is_ok() { "COMMIT" } else { "ROLLBACK" })
            .map_err(|e| e.to_string())?;
        return result;
    }
    let scope = scope_key(project_id, stage_id);
    let row = connection
        .query_row(
            "SELECT id,title,content_json,content_format,created_at,updated_at,revision,extensions_json FROM documents WHERE scope_key=?1",
            [scope.as_str()],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, String>(7)?,
                ))
            },
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let Some((
        id,
        title,
        content_raw,
        content_format,
        created_at,
        updated_at,
        revision,
        extensions_raw,
    )) = row
    else {
        return Ok(None);
    };
    let content = parse_content(content_raw)?;
    let pending = previous_text(connection, &comparison_key(&id, true))?.map_or(0, |baseline| {
        changed_symbols(&baseline, &manuscript_text(&content))
    });
    let extensions = parse_content(extensions_raw)?;
    let binding = connection
        .query_row(
            "SELECT binding_type,external_path,source_id,last_external_hash,last_synced_revision,last_synced_hash,last_synced_at,sync_state,payload_json FROM document_bindings WHERE document_id=?1",
            [id.as_str()],
            |row| {
                Ok(serde_json::json!({
                    "type": row.get::<_, String>(0)?,
                    "path": row.get::<_, String>(1)?,
                    "source_id": row.get::<_, Option<String>>(2)?,
                    "last_external_hash": row.get::<_, Option<String>>(3)?,
                    "last_synced_revision": row.get::<_, i64>(4)?,
                    "last_synced_hash": row.get::<_, Option<String>>(5)?,
                    "last_synced_at": row.get::<_, Option<String>>(6)?,
                    "sync_state": row.get::<_, String>(7)?,
                    "metadata": parse_content(row.get::<_, String>(8)?).unwrap_or(Value::Object(Map::new())),
                }))
            },
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let state = binding
        .as_ref()
        .and_then(|value| value.get("sync_state"))
        .and_then(Value::as_str)
        .unwrap_or("unlinked");
    let last_external_hash = binding
        .as_ref()
        .and_then(|value| value.get("last_external_hash"))
        .cloned()
        .unwrap_or(Value::Null);
    let last_synced_hash = binding
        .as_ref()
        .and_then(|value| value.get("last_synced_hash"))
        .cloned()
        .unwrap_or(Value::Null);
    Ok(Some(serde_json::json!({
        "document_id": id,
        "expected_heads": crate::document_sync::expected(connection,project_id,&id).map_err(|e|e.to_string())?,
        "project_id": project_id,
        "stage_id": stage_id,
        "title": title,
        "content": content,
        "content_format": content_format,
        "created_at": created_at,
        "updated_at": updated_at,
        "revision": revision,
        "extensions": extensions,
        "exists": true,
        "docx_path": binding.as_ref().and_then(|value| value.get("path")).cloned().unwrap_or(Value::Null),
        "sync_state": state,
        "last_external_hash": last_external_hash,
        "last_synced_hash": last_synced_hash,
        "last_synced_at": binding.as_ref().and_then(|value| value.get("last_synced_at")).cloned().unwrap_or(Value::Null),
        "local_dirty": state == "local_changed" || state == "conflict",
        "word_dirty": state == "external_changed" || state == "conflict",
        "symbols": symbols(&content),
        "pending_edited_symbols": pending,
        "has_content": symbols(&content) > 0,
    })))
}

fn new_document_value(project_id: &str, stage_id: Option<&str>, title: &str) -> Value {
    serde_json::json!({
        "document_id": stable_id(&scope_key(project_id, stage_id)),
        "project_id": project_id,
        "stage_id": stage_id,
        "title": title,
        "content": serde_json::from_str::<Value>(EMPTY_DOCUMENT).unwrap(),
        "content_format": "tiptap-json/v1",
        "created_at": Value::Null,
        "updated_at": Value::Null,
        "revision": 0,
        "extensions": {},
        "exists": false,
        "docx_path": Value::Null,
        "sync_state": "unlinked",
        "last_external_hash": Value::Null,
        "last_synced_hash": Value::Null,
        "last_synced_at": Value::Null,
        "local_dirty": false,
        "word_dirty": false,
        "symbols": 0,
        "has_content": false,
    })
}

pub fn list_documents() -> Result<Vec<Value>, String> {
    let (connection, _) = open()?;
    let mut statement = connection
        .prepare("SELECT project_id,stage_id FROM documents ORDER BY COALESCE(updated_at,''),id")
        .map_err(|error| error.to_string())?;
    let scopes = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    let mut result = Vec::new();
    for (project_id, stage_id) in scopes {
        if let Some(value) = document_row(&connection, &project_id, stage_id.as_deref())? {
            result.push(value);
        }
    }
    result.reverse();
    Ok(result)
}

pub fn get_document(scope: DocumentScope) -> Result<Value, String> {
    let (connection, _) = open()?;
    connection
        .execute_batch("BEGIN DEFERRED")
        .map_err(|e| e.to_string())?;
    let (_, payload) = validate_scope(&connection, &scope.project_id, scope.stage_id.as_deref())?;
    let mut document = document_row(&connection, &scope.project_id, scope.stage_id.as_deref())?
        .unwrap_or_else(|| {
            new_document_value(
                &scope.project_id,
                scope.stage_id.as_deref(),
                payload
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("Текст"),
            )
        });
    if !document["exists"].as_bool().unwrap_or(false) {
        document["document_id"] = serde_json::json!(document_id_for_scope(
            &connection,
            &scope.project_id,
            scope.stage_id.as_deref()
        )?);
    }
    document["expected_heads"] = crate::document_sync::expected(
        &connection,
        &scope.project_id,
        document["document_id"].as_str().unwrap(),
    )
    .map_err(|e| e.to_string())?;
    connection
        .execute_batch("COMMIT")
        .map_err(|e| e.to_string())?;
    Ok(document)
}

pub fn save_document(command: DocumentSaveCommand) -> Result<Value, String> {
    validate_content(&command.content)?;
    let (mut connection, _) = open()?;
    let tx = connection
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|error| error.to_string())?;
    let document = save_document_in_transaction(&tx, command)?;
    tx.commit().map_err(|error| error.to_string())?;
    Ok(document)
}

fn save_document_in_transaction(
    tx: &rusqlite::Transaction<'_>,
    command: DocumentSaveCommand,
) -> Result<Value, String> {
    let (_, payload) = validate_scope(tx, &command.project_id, command.stage_id.as_deref())?;
    let scope = scope_key(&command.project_id, command.stage_id.as_deref());
    let document_id = document_id_for_scope(tx, &command.project_id, command.stage_id.as_deref())?;
    remember_editor_text(tx, &document_id)?;
    let timestamp = now();
    let title = payload
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("Текст");
    let mut canonical = crate::document_sync::source(tx, &command.project_id, &document_id)
        .map_err(|e| e.to_string())?;
    if canonical.is_null() {
        canonical = serde_json::json!({"id":document_id,"project_id":command.project_id,"stage_id":command.stage_id,"title":title,"content_json":command.content,"content_format":"tiptap-json/v1","created_at":crate::document_sync::timestamp(&timestamp).map_err(|e|e.to_string())?,"extensions":{}})
    } else {
        canonical["content_json"] = command.content.clone();
    }
    if let Some(created) = canonical["created_at"].as_str() {
        canonical["created_at"] =
            serde_json::json!(crate::document_sync::timestamp(created).map_err(|e| e.to_string())?);
    }
    if crate::document_sync::normal(
        tx,
        &command.project_id,
        &document_id,
        canonical,
        command.expected_heads.as_ref(),
        &timestamp,
    )
    .map_err(|e| e.to_string())?
    {
        let document = document_row(tx, &command.project_id, command.stage_id.as_deref())?
            .ok_or_else(|| "document_missing".to_string())?;
        return Ok(document);
    }
    let changed = tx.execute(
        "INSERT INTO documents(id,scope_key,project_id,stage_id,title,content_json,content_format,created_at,updated_at,revision,extensions_json) VALUES(?1,?2,?3,?4,?5,?6,'tiptap-json/v1',?7,?7,0,'{}') ON CONFLICT(scope_key) DO UPDATE SET content_json=excluded.content_json,updated_at=excluded.updated_at,revision=documents.revision+1,title=excluded.title WHERE documents.content_json IS NOT excluded.content_json OR documents.title IS NOT excluded.title",
        params![document_id, scope, command.project_id, command.stage_id, title, command.content.to_string(), timestamp],
    ).map_err(|error| error.to_string())?;
    if changed != 0 {
        tx.execute(
            "UPDATE document_bindings SET sync_state='local_changed',expected_external_hash=NULL WHERE document_id=?1 AND sync_state NOT IN ('external_proposal','external_import_pending','external_write_pending')",
            [&document_id],
        ).map_err(|error| error.to_string())?;
    }
    let document = document_row(tx, &command.project_id, command.stage_id.as_deref())?
        .ok_or_else(|| "Документ не сохранён.".to_string())?;
    Ok(document)
}

pub fn record_document_progress(command: DocumentProgressCommand) -> Result<Value, String> {
    if let Some(content) = &command.content {
        validate_content(content)?;
    }
    let (mut connection, _) = open()?;
    // The editor and the progress writer must see the same revision. A
    // failed append must not leave the editor holding stale document heads.
    let mut tx = connection
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let (_, payload) = validate_scope(&tx, &command.project_id, command.stage_id.as_deref())?;
    if matches!(payload["status"].as_str(), Some("в архиве" | "завершен")) {
        return Err("Архивные и завершённые сущности доступны только для просмотра.".to_string());
    }
    let mut document = if let Some(content) = command.content {
        save_document_in_transaction(
            &tx,
            DocumentSaveCommand {
                project_id: command.project_id.clone(),
                stage_id: command.stage_id.clone(),
                content,
                expected_heads: command.expected_heads,
            },
        )?
    } else {
        document_row(&tx, &command.project_id, command.stage_id.as_deref())?
            .ok_or_else(|| "Сначала добавьте текст в документ.".to_string())?
    };
    let symbol_count = document.get("symbols").and_then(Value::as_u64).unwrap_or(0);
    let total = normalize_total(
        symbol_count as f64,
        payload
            .get("unit")
            .and_then(Value::as_str)
            .unwrap_or("symbols"),
    )?;
    let document_id = document
        .get("document_id")
        .and_then(Value::as_str)
        .ok_or_else(|| "У документа отсутствует идентификатор.".to_string())?;
    let revision = document
        .get("revision")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let source_key = format!("local-document:{document_id}:{revision}");
    let (entry, feedback) = record_progress_in_transaction(
        &mut tx,
        &command.project_id,
        command.stage_id.as_deref(),
        total,
        &source_key,
        &now(),
        None,
        ProgressSource::Editor {
            revision,
            edited: document["pending_edited_symbols"]
                .as_u64()
                .unwrap_or_default(),
        },
    )?;
    tx.commit().map_err(|e| e.to_string())?;
    document["pending_edited_symbols"] = 0.into();
    let project = crate::project_payload(&mut connection, &command.project_id)?;
    Ok(serde_json::json!({
        "changed": !entry.is_null(),
        "symbols": symbol_count,
        "progress": (!entry.is_null()).then(|| progress_result_with_feedback(project, entry, feedback)),
        "document": document,
    }))
}

pub fn rename_document(command: DocumentRenameCommand) -> Result<Value, String> {
    if command.title.trim().is_empty() {
        return Err("Название документа не может быть пустым.".to_string());
    }
    let (mut connection, _) = open()?;
    validate_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    let document_id = document_id_for_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    let tx = connection.transaction().map_err(|e| e.to_string())?;
    let mut canonical = crate::document_sync::source(&tx, &command.project_id, &document_id)
        .map_err(|e| e.to_string())?;
    if !canonical.is_null() {
        canonical["title"] = serde_json::json!(command.title.trim());
    }
    if crate::document_sync::normal(
        &tx,
        &command.project_id,
        &document_id,
        canonical,
        command.expected_heads.as_ref(),
        &now(),
    )
    .map_err(|e| e.to_string())?
    {
        tx.commit().map_err(|e| e.to_string())?;
        return document_row(
            &connection,
            &command.project_id,
            command.stage_id.as_deref(),
        )?
        .ok_or_else(|| "document_missing".into());
    }
    tx.commit().map_err(|e| e.to_string())?;
    let changed = connection
        .execute(
            "UPDATE documents SET title=?,updated_at=?,revision=revision+1 WHERE scope_key=?",
            params![
                command.title.trim(),
                now(),
                scope_key(&command.project_id, command.stage_id.as_deref())
            ],
        )
        .map_err(|error| error.to_string())?;
    if changed == 0 {
        return Err("Документ не найден.".to_string());
    }
    document_row(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?
    .ok_or_else(|| "Документ не найден.".to_string())
}

pub fn delete_document(scope: DocumentScope) -> Result<(), String> {
    let (mut connection, _) = open()?;
    validate_scope(&connection, &scope.project_id, scope.stage_id.as_deref())?;
    let id = document_id_for_scope(&connection, &scope.project_id, scope.stage_id.as_deref())?;
    let tx = connection.transaction().map_err(|e| e.to_string())?;
    clear_comparison(&tx, &id, true)?;
    clear_comparison(&tx, &id, false)?;
    if crate::document_sync::normal(
        &tx,
        &scope.project_id,
        &id,
        Value::Null,
        scope.expected_heads.as_ref(),
        &now(),
    )
    .map_err(|e| e.to_string())?
    {
        tx.commit().map_err(|e| e.to_string())?;
        return Ok(());
    }
    tx.commit().map_err(|e| e.to_string())?;
    let key = scope_key(&scope.project_id, scope.stage_id.as_deref());
    connection.execute("DELETE FROM document_bindings WHERE document_id IN (SELECT id FROM documents WHERE scope_key=?)", [&key]).map_err(|error| error.to_string())?;
    connection
        .execute("DELETE FROM documents WHERE scope_key=?", [&key])
        .map_err(|error| error.to_string())?;
    Ok(())
}

pub fn move_project_document_to_stage(project_id: &str, stage_id: &str) -> Result<(), String> {
    let mut connection = open()?.0;
    let source_id = document_id_for_scope(&connection, project_id, None)?;
    let source: Option<(String, String, Option<String>)> = connection
        .query_row(
            "SELECT documents.id,documents.content_json,document_bindings.external_path FROM documents LEFT JOIN document_bindings ON document_bindings.document_id=documents.id WHERE documents.scope_key=?1",
            [scope_key(project_id, None)],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let Some((source_document_id, content, source_path)) = source else {
        return Ok(());
    };
    if source_document_id != source_id
        || symbols(&parse_content(content)?) == 0 && source_path.is_none()
    {
        return Ok(());
    }
    if connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM cloud_document_migrations WHERE entity_id=?)",
            [&source_document_id],
            |r| r.get::<_, bool>(0),
        )
        .map_err(|e| e.to_string())?
    {
        return Ok(());
    }
    let target_scope = scope_key(project_id, Some(stage_id));
    let target: Option<(String, String, Option<String>)> = connection
        .query_row(
            "SELECT documents.id,documents.content_json,document_bindings.external_path FROM documents LEFT JOIN document_bindings ON document_bindings.document_id=documents.id WHERE documents.scope_key=?1",
            [target_scope.as_str()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let tx = connection
        .transaction()
        .map_err(|error| error.to_string())?;
    if target.is_some() {
        return Err("document_scope_occupied".into());
    }
    tx.execute(
        "UPDATE documents SET scope_key=?,stage_id=? WHERE id=?",
        params![target_scope, stage_id, source_document_id],
    )
    .map_err(|error| error.to_string())?;
    tx.commit().map_err(|error| error.to_string())
}

fn require_existing_connected_binding_document(
    db: &rusqlite::Connection,
    p: &str,
    id: &str,
) -> Result<(), String> {
    let connected: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM cloud_document_project_consent WHERE project_id=?1)",
            [p],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let exists: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM documents WHERE id=?1)",
            [id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if connected && !exists {
        return Err("document_binding_requires_saved_document".into());
    }
    Ok(())
}

fn create_new_word_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let temporary = path.with_file_name(format!(
        ".worta-word-{}-{}.tmp",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_nanos()
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|e| e.to_string())?;
    let result = (|| {
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        // Linking publishes the complete file exclusively, including against a concurrent creator.
        fs::hard_link(&temporary, path).map_err(|e| format!("Не удалось создать файл: {e}"))
    })();
    drop(file);
    let _ = fs::remove_file(&temporary);
    result
}

pub fn create_and_bind_word(command: DocumentFileCommand) -> Result<Value, String> {
    let (connection, _) = open()?;
    validate_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    let document = document_row(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?
    .ok_or_else(|| "document_binding_requires_saved_document".to_string())?;
    let content = &document["content"];
    validate_content(content)?;
    let path = canonical_existing_or_parent(&command.path)?;
    if path
        .extension()
        .and_then(|v| v.to_str())
        .map(|v| v.eq_ignore_ascii_case("docx"))
        != Some(true)
    {
        return Err("Поддерживаются только документы Word .docx.".into());
    }
    let bytes = build_docx(content)?;
    create_new_word_file(&path, &bytes)?;
    drop(connection);
    bind_document_file(command)
}

pub fn bind_document_file(command: DocumentFileCommand) -> Result<Value, String> {
    let path = canonical_existing_file(&command.path, "Word")?;
    if path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.eq_ignore_ascii_case("docx"))
        != Some(true)
    {
        return Err("Поддерживаются только документы Word .docx.".to_string());
    }
    let (mut connection, _) = open()?;
    let (_, payload) = validate_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    let scope = scope_key(&command.project_id, command.stage_id.as_deref());
    let document_id = document_id_for_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    require_existing_connected_binding_document(&connection, &command.project_id, &document_id)?;
    let timestamp = now();
    let tx = connection
        .transaction()
        .map_err(|error| error.to_string())?;
    tx.execute(
        "INSERT INTO documents(id,scope_key,project_id,stage_id,title,content_json,content_format,created_at,updated_at,revision,extensions_json) SELECT ?1,?2,?3,?4,?5,?6,'tiptap-json/v1',?7,?7,0,'{}' WHERE NOT EXISTS(SELECT 1 FROM documents WHERE id=?1)",
        params![document_id, scope, command.project_id, command.stage_id, payload.get("name").and_then(Value::as_str).unwrap_or("Текст"), EMPTY_DOCUMENT, timestamp],
    ).map_err(|error| error.to_string())?;
    tx.execute(
        "INSERT INTO document_bindings(id,document_id,binding_type,external_path,source_id,last_synced_revision,sync_state,payload_json) VALUES(?1,?2,'word',?3,NULL,0,'local_changed','{}') ON CONFLICT(document_id) DO UPDATE SET external_path=excluded.external_path,binding_type='word',sync_state='local_changed'",
        params![binding_id(&document_id), document_id, path.to_string_lossy()],
    ).map_err(|error| error.to_string())?;
    tx.commit().map_err(|error| error.to_string())?;
    external_reattach::compare(
        &mut connection,
        &command.project_id,
        command.stage_id.as_deref(),
        &path,
    )
}

pub fn write_document_word(command: DocumentWordWriteCommand) -> Result<Value, String> {
    let bytes = decode_base64(&command.content_base64)?;
    let (mut connection, _) = open()?;
    validate_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    let document_id = document_id_for_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    let path: String = connection
        .query_row(
            "SELECT external_path FROM document_bindings WHERE document_id=?",
            [document_id.as_str()],
            |row| row.get(0),
        )
        .map_err(|_| "Сначала свяжите документ с файлом Word.".to_string())?;
    let target = canonical_existing_or_parent(&path)?;
    ensure_external_write_safe(&mut connection, &document_id, &target)?;
    atomic_write(&target, &bytes)?;
    let digest = sha256(&bytes);
    connection.execute(
        "UPDATE document_bindings SET last_external_hash=?,last_synced_hash=?,last_synced_revision=(SELECT revision FROM documents WHERE id=?),last_synced_at=?,sync_state='synced',expected_external_hash=? WHERE document_id=?",
        params![digest, digest, document_id, now(), digest, document_id],
    ).map_err(|error| error.to_string())?;
    document_row(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?
    .ok_or_else(|| "Документ не найден.".to_string())
}

pub fn read_external(scope: DocumentScope) -> Result<ExternalDocumentResult, String> {
    let (mut connection, _) = open()?;
    validate_scope(&connection, &scope.project_id, scope.stage_id.as_deref())?;
    let document_id =
        document_id_for_scope(&connection, &scope.project_id, scope.stage_id.as_deref())?;
    let row = connection.query_row(
        "SELECT binding_type,external_path,last_external_hash,last_synced_hash,last_synced_revision FROM document_bindings WHERE document_id=?",
        [document_id.as_str()],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, Option<String>>(3)?, row.get::<_, i64>(4)?)),
    ).optional().map_err(|error| error.to_string())?;
    let Some((binding_type, path, _last_external_hash, last_synced_hash, last_revision)) = row
    else {
        return Ok(ExternalDocumentResult {
            state: "unlinked".to_string(),
            content_base64: None,
            hash: None,
        });
    };
    if binding_type != "word" {
        return Ok(ExternalDocumentResult {
            state: "unsupported_external".to_string(),
            content_base64: None,
            hash: None,
        });
    }
    let source = match read_stable_source(Path::new(&path)) {
        Ok(source) => source,
        Err(_error) if !Path::new(&path).is_file() => {
            connection
                .execute(
                    "UPDATE document_bindings SET sync_state='missing_external' WHERE document_id=?",
                    [document_id.as_str()],
                )
                .map_err(|update_error| update_error.to_string())?;
            return Ok(ExternalDocumentResult {
                state: "missing_external".to_string(),
                content_base64: None,
                hash: None,
            });
        }
        Err(error) => return Err(error),
    };
    let current_revision: i64 = connection
        .query_row(
            "SELECT revision FROM documents WHERE id=?",
            [document_id.as_str()],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    let external_changed = last_synced_hash.as_deref() != Some(source.hash.as_str());
    let internal_changed = current_revision != last_revision;
    let state = if !external_changed {
        if internal_changed {
            "local_changed"
        } else {
            "synced"
        }
    } else if internal_changed {
        "conflict"
    } else {
        "external_changed"
    };
    connection
        .execute(
            "UPDATE document_bindings SET sync_state=?,last_external_hash=? WHERE document_id=?",
            params![state, source.hash, document_id],
        )
        .map_err(|error| error.to_string())?;
    if !external_changed {
        return Ok(ExternalDocumentResult {
            state: state.to_string(),
            content_base64: None,
            hash: None,
        });
    }
    Ok(ExternalDocumentResult {
        state: state.to_string(),
        content_base64: Some(base64_encode(&source.bytes)),
        hash: Some(source.hash),
    })
}

pub fn accept_external(command: DocumentExternalAcceptCommand) -> Result<Value, String> {
    validate_content(&command.content)?;
    let (mut connection, _) = open()?;
    validate_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    let document_id = document_id_for_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    let connected: bool = connection.query_row("SELECT EXISTS(SELECT 1 FROM cloud_document_migrations WHERE project_id=?1 AND entity_id=?2 UNION SELECT 1 FROM cloud_document_project_consent WHERE project_id=?1)", params![command.project_id, document_id], |r|r.get(0)).map_err(|e|e.to_string())?;
    if connected {
        let binding: Option<(String, String)> = connection
            .query_row(
                "SELECT binding_type,external_path FROM document_bindings WHERE document_id=?1",
                [&document_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((kind, path)) = binding else {
            return Err("document_external_proposal_stale".into());
        };
        if kind != "word" {
            return Err("document_external_proposal_stale".into());
        }
        let fresh = read_stable_source(Path::new(&path))?;
        if fresh.hash != command.source_hash || parse_docx(&fresh.bytes)?.0 != command.content {
            return Err("document_external_proposal_stale".into());
        }
    }
    let timestamp = now();
    let tx = connection.transaction().map_err(|e| e.to_string())?;
    remember_editor_text(&tx, &document_id)?;
    let mut canonical = crate::document_sync::source(&tx, &command.project_id, &document_id)
        .map_err(|e| e.to_string())?;
    if !canonical.is_null() {
        canonical["content_json"] = command.content.clone();
    }
    if crate::document_sync::normal(
        &tx,
        &command.project_id,
        &document_id,
        canonical,
        command.expected_heads.as_ref(),
        &timestamp,
    )
    .map_err(|e| e.to_string())?
    {
        external_reattach::import_pending(
            &tx,
            &document_id,
            command
                .expected_heads
                .as_ref()
                .ok_or("document_stale_heads")?,
            &command.content,
            &command.source_hash,
        )?;
        tx.commit().map_err(|e| e.to_string())?;
        return document_row(
            &connection,
            &command.project_id,
            command.stage_id.as_deref(),
        )?
        .ok_or_else(|| "document_missing".into());
    }
    tx.execute(
        "UPDATE documents SET content_json=?,updated_at=?,revision=revision+1 WHERE id=?",
        params![command.content.to_string(), timestamp, document_id],
    )
    .map_err(|error| error.to_string())?;
    tx.execute("UPDATE document_bindings SET last_external_hash=?,last_synced_hash=?,last_synced_revision=(SELECT revision FROM documents WHERE id=?),last_synced_at=?,sync_state='synced',expected_external_hash=? WHERE document_id=?", params![command.source_hash, command.source_hash, document_id, timestamp, command.source_hash, document_id]).map_err(|error| error.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    document_row(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?
    .ok_or_else(|| "Документ не найден.".to_string())
}

pub fn count_word(command: WordImportCommand) -> Result<usize, String> {
    validate_docx_filename(command.filename.as_deref())?;
    Ok(parse_docx(&command.bytes)?.1)
}

pub fn parse_word(command: WordImportCommand) -> Result<WordImportResult, String> {
    validate_docx_filename(command.filename.as_deref())?;
    let (content, symbols) = parse_docx(&command.bytes)?;
    Ok(WordImportResult {
        content,
        symbols,
        hash: sha256(&command.bytes),
        changed: false,
        project: None,
        progress: None,
    })
}

pub fn import_word(command: WordImportCommand) -> Result<WordImportResult, String> {
    validate_docx_filename(command.filename.as_deref())?;
    let (content, symbols) = parse_docx(&command.bytes)?;
    let hash = sha256(&command.bytes);
    let (project, progress, changed) = if let Some(project_id) = command.project_id.as_deref() {
        let mut connection = open()?.0;
        let (_, payload, _) = project_entity(&connection, project_id, command.stage_id.as_deref())?;
        let unit = payload
            .get("unit")
            .and_then(Value::as_str)
            .unwrap_or("symbols");
        let total = normalize_total(symbols as f64, unit)?;
        let (project, entry, feedback) = record_sync_progress(
            &mut connection,
            project_id,
            command.stage_id.as_deref(),
            total,
            &hash,
            &now(),
            None,
            &manuscript_text(&content),
        )?;
        let changed = !entry.is_null();
        (
            Some(project.clone()),
            changed.then(|| progress_result_with_feedback(project, entry, feedback)),
            changed,
        )
    } else {
        (None, None, false)
    };
    Ok(WordImportResult {
        content,
        symbols,
        hash,
        changed,
        project,
        progress,
    })
}

fn validate_docx_filename(filename: Option<&str>) -> Result<(), String> {
    if filename.is_some_and(|value| {
        Path::new(value)
            .extension()
            .and_then(|extension| extension.to_str())
            .is_none_or(|extension| !extension.eq_ignore_ascii_case("docx"))
    }) {
        return Err("Поддерживаются только документы Word .docx.".to_string());
    }
    Ok(())
}

pub fn export_word(command: WordExportCommand) -> Result<(), String> {
    validate_content(&command.content)?;
    let path = canonical_existing_or_parent(&command.target_path)?;
    atomic_write(&path, &build_docx(&command.content)?)
}

pub fn write_document_word_content(
    project_id: String,
    stage_id: Option<String>,
    content: Value,
) -> Result<Value, String> {
    validate_content(&content)?;
    let bytes = build_docx(&content)?;
    let (mut connection, _) = open()?;
    validate_scope(&connection, &project_id, stage_id.as_deref())?;
    let document_id = document_id_for_scope(&connection, &project_id, stage_id.as_deref())?;
    let path: String = connection
        .query_row(
            "SELECT external_path FROM document_bindings WHERE document_id=?",
            [document_id.as_str()],
            |row| row.get(0),
        )
        .map_err(|_| "Сначала свяжите документ с файлом Word.".to_string())?;
    let target = canonical_existing_or_parent(&path)?;
    ensure_external_write_safe(&mut connection, &document_id, &target)?;
    atomic_write(&target, &bytes)?;
    let digest = sha256(&bytes);
    connection
        .execute(
            "UPDATE document_bindings SET last_external_hash=?,last_synced_hash=?,last_synced_revision=(SELECT revision FROM documents WHERE id=?),last_synced_at=?,sync_state='synced',expected_external_hash=? WHERE document_id=?",
            params![digest, digest, document_id, now(), digest, document_id],
        )
        .map_err(|error| error.to_string())?;
    document_row(&connection, &project_id, stage_id.as_deref())?
        .ok_or_else(|| "Документ не найден.".to_string())
}

pub fn inspect_scrivener(command: ScrivenerInspectCommand) -> Result<Vec<ScrivenerItem>, String> {
    let root = canonical_existing_directory(&command.path)?;
    let xml = find_scrivener_xml(&root)?;
    parse_scrivener_xml(&xml)
}

pub fn configure_scrivener_binding(
    project_id: &str,
    stage_id: Option<&str>,
    path: &str,
    item_id: &str,
) -> Result<Value, String> {
    let root = canonical_existing_directory(path)?;
    let xml = find_scrivener_xml(&root)?;
    let items = parse_scrivener_xml(&xml)?;
    if !contains_item(&items, item_id) {
        return Err("Документ Scrivener не найден в проекте.".to_string());
    }
    let (mut connection, _) = open()?;
    let (_, payload) = validate_scope(&connection, project_id, stage_id)?;
    let scope = scope_key(project_id, stage_id);
    let document_id = document_id_for_scope(&connection, project_id, stage_id)?;
    require_existing_connected_binding_document(&connection, project_id, &document_id)?;
    let timestamp = now();
    let tx = connection
        .transaction()
        .map_err(|error| error.to_string())?;
    tx.execute("INSERT INTO documents(id,scope_key,project_id,stage_id,title,content_json,content_format,created_at,updated_at,revision,extensions_json) VALUES(?1,?2,?3,?4,?5,?6,'tiptap-json/v1',?7,?7,0,'{}') ON CONFLICT(scope_key) DO NOTHING", params![document_id,scope,project_id,stage_id,payload.get("name").and_then(Value::as_str).unwrap_or("Текст"),EMPTY_DOCUMENT,timestamp]).map_err(|error| error.to_string())?;
    tx.execute("INSERT INTO document_bindings(id,document_id,binding_type,external_path,source_id,last_synced_revision,sync_state,payload_json) VALUES(?1,?2,'scrivener',?3,?4,0,'external_changed',?5) ON CONFLICT(document_id) DO UPDATE SET external_path=excluded.external_path,source_id=excluded.source_id,binding_type='scrivener',sync_state='external_changed',payload_json=excluded.payload_json", params![binding_id(&document_id),document_id,root.to_string_lossy(),item_id,serde_json::json!({"type":"scrivener","path":root,"item_id":item_id}).to_string()]).map_err(|error| error.to_string())?;
    tx.commit().map_err(|error| error.to_string())?;
    document_row(&connection, project_id, stage_id)?
        .ok_or_else(|| "Документ не найден.".to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SyncConfigureCommand {
    pub project_id: String,
    #[serde(default)]
    pub stage_id: Option<String>,
    #[serde(rename = "type")]
    pub sync_type: String,
    pub path: String,
    #[serde(default)]
    pub item_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SyncScopeCommand {
    pub project_id: String,
    #[serde(default)]
    pub stage_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct SyncSummary {
    pub project_id: String,
    pub stage_id: Option<String>,
    pub configured: bool,
    #[serde(rename = "type")]
    pub sync_type: Option<String>,
    pub path: Option<String>,
    pub item_id: Option<String>,
    pub last_synced_at: Option<String>,
    pub desktop_only: bool,
    pub proposal_pending: bool,
}

#[derive(Debug, Serialize)]
pub struct SyncRunResult {
    pub changed: bool,
    pub symbols: usize,
    pub sync: SyncSummary,
    pub progress: Option<Value>,
}

#[derive(Debug, Serialize)]
pub struct SyncBatchItem {
    pub project_id: String,
    pub stage_id: Option<String>,
    pub ok: bool,
    pub changed: bool,
    pub symbols: Option<usize>,
    pub progress: Option<Value>,
    pub error: Option<Value>,
}

#[derive(Debug, Serialize)]
pub struct SyncBatchResult {
    pub checked: usize,
    pub changed: usize,
    pub failed: usize,
    pub items: Vec<SyncBatchItem>,
}

fn validate_sync_scope(
    connection: &rusqlite::Connection,
    project_id: &str,
    stage_id: Option<&str>,
) -> Result<(String, Value), String> {
    let (id, payload, _) = project_entity(connection, project_id, stage_id)?;
    if stage_id.is_none()
        && payload
            .get("stages")
            .and_then(Value::as_array)
            .is_some_and(|stages| !stages.is_empty())
    {
        return Err("У проекта с этапами нет отдельного текста.".to_string());
    }
    if payload.get("status").and_then(Value::as_str) == Some("завершен") {
        return Err("Завершённая сущность доступна только для просмотра.".to_string());
    }
    Ok((id, payload))
}

type SyncBinding = (
    String,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
);

fn binding_with_legacy_id(
    connection: &rusqlite::Connection,
    project_id: &str,
    stage_id: Option<&str>,
) -> Result<Option<(SyncBinding, Option<String>)>, String> {
    let read = |row: &rusqlite::Row<'_>| -> rusqlite::Result<SyncBinding> {
        Ok((
            row.get(0)?,
            row.get(1)?,
            row.get(2)?,
            row.get(3)?,
            row.get(4)?,
        ))
    };
    if external_reattach::connected(connection, project_id)? {
        return connection.query_row(
            "SELECT binding_type,external_path,source_id,content_hash,last_synced_at FROM project_bindings WHERE id=?1",
            [external_reattach::project_binding_id(project_id, stage_id)],
            read,
        ).optional().map(|binding| binding.map(|binding| (binding, None))).map_err(|e| e.to_string());
    }
    let document_id = document_id_for_scope(connection, project_id, stage_id)?;
    let document = connection.query_row(
        "SELECT binding_type,external_path,source_id,last_external_hash,last_synced_at FROM document_bindings WHERE document_id=?1",
        [document_id],
        read,
    ).optional().map_err(|e| e.to_string())?;
    if let Some(binding) = document {
        return Ok(Some((binding, None)));
    }
    // Migrated desktop profiles store progress sources independently of text
    // documents. Keep those sources usable without requiring reattachment.
    connection
        .query_row(
            "SELECT binding_type,external_path,source_id,content_hash,last_synced_at,id
         FROM project_bindings WHERE project_id=?1 AND stage_id IS ?2
         AND id NOT LIKE 'external-progress:%' AND external_path IS NOT NULL
         AND binding_type IN ('word','scrivener') ORDER BY id LIMIT 1",
            params![project_id, stage_id],
            |row| Ok((read(row)?, Some(row.get(5)?))),
        )
        .optional()
        .map_err(|e| e.to_string())
}

fn binding_for_scope(
    connection: &rusqlite::Connection,
    project_id: &str,
    stage_id: Option<&str>,
) -> Result<Option<SyncBinding>, String> {
    Ok(binding_with_legacy_id(connection, project_id, stage_id)?.map(|(binding, _)| binding))
}

fn sync_summary(
    connection: &rusqlite::Connection,
    project_id: &str,
    stage_id: Option<&str>,
) -> Result<SyncSummary, String> {
    let binding = binding_for_scope(connection, project_id, stage_id)?;
    Ok(SyncSummary {
        project_id: project_id.to_string(),
        stage_id: stage_id.map(str::to_string),
        configured: binding.is_some(),
        sync_type: binding.as_ref().map(|value| value.0.clone()),
        path: binding.as_ref().map(|value| value.1.clone()),
        item_id: binding.as_ref().and_then(|value| value.2.clone()),
        last_synced_at: binding.and_then(|value| value.4),
        desktop_only: true,
        proposal_pending: connection.query_row("SELECT EXISTS(SELECT 1 FROM project_bindings WHERE project_id=?1 AND stage_id IS ?2 AND json_type(payload_json,'$.progress_reattach_v1') IS NOT NULL)",params![project_id,stage_id],|r|r.get(0)).map_err(|e|e.to_string())?,
    })
}

pub fn configure_sync(command: SyncConfigureCommand) -> Result<SyncSummary, String> {
    let mut connection = open()?.0;
    validate_sync_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    if external_reattach::connected(&connection, &command.project_id)? {
        return external_reattach::configure_project_source(&mut connection, command);
    }
    let document_id = document_id_for_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    let (path, source_id) = match command.sync_type.as_str() {
        "word" => {
            let path = canonical_existing_file(&command.path, "Word")?;
            if !path
                .extension()
                .and_then(|value| value.to_str())
                .is_some_and(|value| value.eq_ignore_ascii_case("docx"))
            {
                return Err("Поддерживаются только документы Word .docx.".to_string());
            }
            (path, None)
        }
        "scrivener" => {
            let root = canonical_existing_directory(&command.path)?;
            let items = parse_scrivener_xml(&find_scrivener_xml(&root)?)?;
            let item_id = command
                .item_id
                .as_deref()
                .ok_or_else(|| "Выберите документ Scrivener.".to_string())?;
            if !contains_item(&items, item_id) {
                return Err("Документ Scrivener не найден в проекте.".to_string());
            }
            (root, Some(item_id.to_string()))
        }
        _ => return Err("Неизвестный тип синхронизации.".to_string()),
    };
    // Capture the text at attachment, before a possible equal-length edit
    // between choosing the source and running the first comparison.
    let (baseline, _) = sync_source(&command.sync_type, &path, source_id.as_deref())?;
    let timestamp = now();
    let tx = connection
        .transaction()
        .map_err(|error| error.to_string())?;
    let document_id = if tx
        .query_row(
            "SELECT 1 FROM documents WHERE id=?1",
            [document_id.as_str()],
            |_| Ok(()),
        )
        .optional()
        .map_err(|error| error.to_string())?
        .is_some()
    {
        document_id
    } else {
        let scope = scope_key(&command.project_id, command.stage_id.as_deref());
        let (_, payload) =
            validate_sync_scope(&tx, &command.project_id, command.stage_id.as_deref())?;
        let title = payload
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Текст");
        tx.execute(
            "INSERT INTO documents(id,scope_key,project_id,stage_id,title,content_json,content_format,created_at,updated_at,revision,extensions_json) VALUES(?1,?2,?3,?4,?5,?6,'tiptap-json/v1',NULL,NULL,0,'{}')",
            params![document_id, scope, command.project_id, command.stage_id, title, EMPTY_DOCUMENT],
        ).map_err(|error| error.to_string())?;
        document_id
    };
    set_comparison(&tx, &comparison_key(&document_id, false), &baseline)?;
    tx.execute(
        "INSERT INTO document_bindings(id,document_id,binding_type,external_path,source_id,last_synced_revision,sync_state,payload_json) VALUES(?1,?2,?3,?4,?5,0,'external_changed',?6) ON CONFLICT(document_id) DO UPDATE SET binding_type=excluded.binding_type,external_path=excluded.external_path,source_id=excluded.source_id,sync_state='external_changed',payload_json=excluded.payload_json",
        params![binding_id(&document_id), document_id, command.sync_type, path.to_string_lossy(), source_id, serde_json::json!({"configured_at": timestamp}).to_string()],
    ).map_err(|error| error.to_string())?;
    let (entity_id, mut payload) =
        validate_sync_scope(&tx, &command.project_id, command.stage_id.as_deref())?;
    payload["work_method"] = Value::String("sync".to_string());
    payload["sync_available"] = Value::Bool(true);
    payload["synch"] =
        serde_json::json!({"type": command.sync_type, "path": path, "item_id": source_id});
    payload["last_synch"] = Value::Null;
    let table = if command.stage_id.is_some() {
        "stages"
    } else {
        "projects"
    };
    tx.execute(
        &format!("UPDATE {table} SET payload_json=?,updated_at=? WHERE id=?"),
        params![payload.to_string(), timestamp, entity_id],
    )
    .map_err(|error| error.to_string())?;
    remove_legacy_sync_binding(&tx, &command.project_id, command.stage_id.as_deref())?;
    tx.commit().map_err(|error| error.to_string())?;
    sync_summary(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )
}

pub fn get_sync(command: SyncScopeCommand) -> Result<SyncSummary, String> {
    let connection = open()?.0;
    validate_sync_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    sync_summary(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )
}

pub fn get_project_syncs(project_id: String) -> Result<Value, String> {
    let connection = open()?.0;
    let has_stages: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM stages WHERE project_id=?1)",
            [project_id.as_str()],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    let mut summaries = Vec::new();
    if has_stages {
        let mut statement = connection
            .prepare("SELECT id FROM stages WHERE project_id=?1 ORDER BY id")
            .map_err(|error| error.to_string())?;
        let stages = statement
            .query_map([project_id.as_str()], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?;
        let stage_ids = stages
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        drop(statement);
        for stage_id in stage_ids {
            summaries.push(
                serde_json::to_value(sync_summary(&connection, &project_id, Some(&stage_id))?)
                    .map_err(|error| error.to_string())?,
            );
        }
    } else {
        summaries.push(
            serde_json::to_value(sync_summary(&connection, &project_id, None)?)
                .map_err(|error| error.to_string())?,
        );
    }
    Ok(serde_json::json!({"project_id": project_id, "syncs": summaries}))
}

pub fn remove_sync(command: SyncScopeCommand) -> Result<SyncSummary, String> {
    let mut connection = open()?.0;
    validate_sync_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    let document_id = document_id_for_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    if external_reattach::connected(&connection, &command.project_id)? {
        let tx = connection.transaction().map_err(|e| e.to_string())?;
        clear_comparison(&tx, &document_id, false)?;
        tx.execute(
            "DELETE FROM project_bindings WHERE id=?1",
            [external_reattach::project_binding_id(
                &command.project_id,
                command.stage_id.as_deref(),
            )],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        return sync_summary(
            &connection,
            &command.project_id,
            command.stage_id.as_deref(),
        );
    }
    let tx = connection.transaction().map_err(|e| e.to_string())?;
    clear_comparison(&tx, &document_id, false)?;
    tx.execute(
        "DELETE FROM document_bindings WHERE document_id=?",
        [document_id],
    )
    .map_err(|e| e.to_string())?;
    remove_legacy_sync_binding(&tx, &command.project_id, command.stage_id.as_deref())?;
    tx.commit().map_err(|e| e.to_string())?;
    sync_summary(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )
}

fn remove_legacy_sync_binding(
    db: &rusqlite::Connection,
    project_id: &str,
    stage_id: Option<&str>,
) -> Result<(), String> {
    db.execute(
        "DELETE FROM project_bindings WHERE project_id=?1 AND stage_id IS ?2 AND id NOT LIKE 'external-progress:%' AND binding_type IN ('word','scrivener')",
        params![project_id, stage_id],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

fn sync_source(
    binding_type: &str,
    path: &Path,
    source_id: Option<&str>,
) -> Result<(String, String), String> {
    if binding_type == "word" {
        let source = read_stable_source(path)?;
        let content = parse_docx(&source.bytes)?.0;
        return Ok((manuscript_text(&content), source.hash));
    }
    if binding_type == "scrivener" {
        let item_id = source_id.ok_or_else(|| "Документ Scrivener не выбран.".to_string())?;
        let xml_path = find_scrivener_xml(path)?;
        let xml = read_stable_source_limited(
            &xml_path,
            MAX_XML_BYTES,
            "Структура проекта Scrivener повреждена.",
        )?;
        if !contains_item(&parse_scrivener_items(&xml.bytes)?, item_id) {
            return Err("sync_source_stale".into());
        }
        let content = read_scrivener_item(path, item_id)?;
        let mut hash_input = xml.bytes;
        hash_input.extend_from_slice(&content);
        return Ok((rtf_text(&content), sha256(&hash_input)));
    }
    Err("Неизвестный тип синхронизации.".to_string())
}

pub fn run_sync(command: SyncScopeCommand) -> Result<SyncRunResult, String> {
    let mut connection = open()?.0;
    let (_, payload) = validate_sync_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    if payload.get("work_method").and_then(Value::as_str) != Some("sync") {
        return Err("Для синхронизации выберите метод «Синхронизация».".to_string());
    }
    let document_id = document_id_for_scope(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?;
    let (binding, legacy_id) = binding_with_legacy_id(
        &connection,
        &command.project_id,
        command.stage_id.as_deref(),
    )?
    .ok_or_else(|| "Синхронизация не настроена.".to_string())?;
    if external_reattach::connected(&connection, &command.project_id)? {
        return external_reattach::progress_proposal(
            &mut connection,
            &command.project_id,
            command.stage_id.as_deref(),
            false,
        );
    }
    if let Some(id) = legacy_id {
        return run_legacy_sync(&mut connection, command, &payload, binding, &id);
    }
    let (text, hash) = match sync_source(&binding.0, Path::new(&binding.1), binding.2.as_deref()) {
        Ok(result) => result,
        Err(error) if !Path::new(&binding.1).exists() => {
            connection
                .execute(
                    "UPDATE document_bindings SET sync_state='missing_external' WHERE document_id=?",
                    [document_id.as_str()],
                )
                .map_err(|update_error| update_error.to_string())?;
            return Err(error);
        }
        Err(error) => return Err(error),
    };
    let symbols = text.chars().count();
    if binding.0 == "scrivener" {
        // Scrivener provides a read-only text count, independent of the revision
        // of any draft previously stored in the editor.
        let total = normalize_total(
            symbols as f64,
            payload["unit"].as_str().unwrap_or("symbols"),
        )?;
        return record_source_total(&mut connection, command, &text, total, &hash, None);
    }
    let previous_hash: Option<String> = connection
        .query_row(
            "SELECT last_external_hash FROM document_bindings WHERE document_id=?",
            [document_id.as_str()],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?
        .flatten();
    let (current_revision, last_synced_revision): (i64, i64) = connection
        .query_row(
            "SELECT d.revision,b.last_synced_revision FROM documents d JOIN document_bindings b ON b.document_id=d.id WHERE d.id=?",
            [document_id.as_str()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|error| error.to_string())?;
    let internal_changed = current_revision != last_synced_revision;
    if internal_changed
        && previous_hash.is_some()
        && previous_hash.as_deref() != Some(hash.as_str())
    {
        connection
            .execute(
                "UPDATE document_bindings SET sync_state='conflict' WHERE document_id=?",
                [document_id.as_str()],
            )
            .map_err(|error| error.to_string())?;
        return Err(
            "Внутренний документ и внешний файл изменены: сначала разрешите конфликт.".to_string(),
        );
    }
    let total = normalize_total(
        symbols as f64,
        payload
            .get("unit")
            .and_then(Value::as_str)
            .unwrap_or("symbols"),
    )?;
    let progress = if previous_hash.as_deref() != Some(hash.as_str()) {
        let (project, entry, feedback) = record_sync_progress(
            &mut connection,
            &command.project_id,
            command.stage_id.as_deref(),
            total,
            &hash,
            &now(),
            None,
            &text,
        )?;
        if internal_changed {
            connection
                .execute(
                    "UPDATE document_bindings SET sync_state='local_changed',last_synced_revision=? WHERE document_id=?",
                    params![last_synced_revision, document_id],
                )
                .map_err(|error| error.to_string())?;
        }
        (!entry.is_null()).then(|| progress_result_with_feedback(project, entry, feedback))
    } else {
        let key = comparison_key(&document_id, false);
        if previous_text(&connection, &key)?.is_none() {
            set_comparison(&connection, &key, &text)?;
        }
        let state = if internal_changed {
            "local_changed"
        } else {
            "synced"
        };
        let synced_revision = if internal_changed {
            last_synced_revision
        } else {
            current_revision
        };
        connection.execute("UPDATE document_bindings SET last_external_hash=?,last_synced_hash=?,last_synced_revision=?,last_synced_at=?,sync_state=?,expected_external_hash=? WHERE document_id=?", params![hash,hash,synced_revision,now(),state,hash,document_id]).map_err(|error| error.to_string())?;
        None
    };
    Ok(SyncRunResult {
        changed: progress.is_some(),
        symbols,
        sync: sync_summary(
            &connection,
            &command.project_id,
            command.stage_id.as_deref(),
        )?,
        progress,
    })
}

fn run_legacy_sync(
    db: &mut rusqlite::Connection,
    scope: SyncScopeCommand,
    entity: &Value,
    binding: SyncBinding,
    id: &str,
) -> Result<SyncRunResult, String> {
    let (kind, path, source_id, _, _) = binding;
    let (text, hash) = sync_source(&kind, Path::new(&path), source_id.as_deref())?;
    let symbols = text.chars().count();
    let total = normalize_total(symbols as f64, entity["unit"].as_str().unwrap_or("symbols"))?;
    record_source_total(db, scope, &text, total, &hash, Some(id))
}

fn record_source_total(
    db: &mut rusqlite::Connection,
    scope: SyncScopeCommand,
    text: &str,
    total: f64,
    hash: &str,
    legacy_id: Option<&str>,
) -> Result<SyncRunResult, String> {
    let (project, entry, feedback) = record_document_or_sync_progress(
        db,
        &scope.project_id,
        scope.stage_id.as_deref(),
        total,
        hash,
        &now(),
        None,
        legacy_id,
        text,
    )?;
    Ok(SyncRunResult {
        changed: !entry.is_null(),
        symbols: text.chars().count(),
        sync: sync_summary(db, &scope.project_id, scope.stage_id.as_deref())?,
        progress: (!entry.is_null())
            .then(|| progress_result_with_feedback(project, entry, feedback)),
    })
}

fn update_legacy_sync_hash(db: &rusqlite::Connection, id: &str, hash: &str) -> Result<(), String> {
    let updated = db
        .execute(
            "UPDATE project_bindings SET content_hash=?1,last_synced_at=?2 WHERE id=?3",
            params![hash, now(), id],
        )
        .map_err(|e| e.to_string())?;
    if updated != 1 {
        return Err("sync_source_stale".into());
    }
    Ok(())
}

fn progress_result(project: Value, entry: Value) -> Value {
    serde_json::json!({
        "project": project,
        "entry": entry,
        "added_symbols": entry.get("added_symbols").and_then(Value::as_f64).unwrap_or(0.0),
        "game": Value::Null,
        "warning": Value::Null,
    })
}

fn progress_result_with_feedback(
    project: Value,
    entry: Value,
    feedback: Result<Option<crate::game::GameCommandResponse>, String>,
) -> Value {
    let mut progress = progress_result(project, entry);
    match feedback {
        Ok(Some(game)) => progress["game"] = serde_json::json!(game),
        Err(warning) => progress["warning"] = serde_json::json!(warning),
        Ok(None) => {}
    }
    progress
}

fn run_all_sync_filtered(project_filter: Option<&str>) -> Result<SyncBatchResult, String> {
    let connection = open()?.0;
    let mut targets = Vec::new();
    // A project may retain its old file binding after the first stage is
    // added. Like get_project_syncs, only poll the stages in that case.
    let mut statement = connection
        .prepare(
            "WITH sources(project_id, stage_id) AS (
                SELECT d.project_id, d.stage_id
                FROM documents d JOIN document_bindings b ON b.document_id = d.id
                WHERE (?1 IS NULL OR d.project_id = ?1)
                  AND NOT EXISTS (SELECT 1 FROM cloud_sync_project_bindings cb WHERE cb.project_id = d.project_id)
                UNION
                SELECT b.project_id, b.stage_id FROM project_bindings b
                WHERE (?1 IS NULL OR b.project_id = ?1)
                  AND (b.id LIKE 'external-progress:%' OR (
                    b.binding_type IN ('word', 'scrivener') AND b.external_path IS NOT NULL
                    AND NOT EXISTS (SELECT 1 FROM cloud_sync_project_bindings cb WHERE cb.project_id = b.project_id)
                  ))
             )
             SELECT src.project_id, src.stage_id FROM sources src
             JOIN projects p ON p.id = src.project_id
             LEFT JOIN stages s ON s.id = src.stage_id AND s.project_id = src.project_id
             WHERE (src.stage_id IS NULL
                    AND NOT EXISTS (SELECT 1 FROM stages child WHERE child.project_id = p.id)
                    AND COALESCE(json_array_length(p.payload_json, '$.stages'), 0) = 0
                    AND json_extract(p.payload_json, '$.status') IN ('активен', 'active')
                    AND json_extract(p.payload_json, '$.work_method') = 'sync')
                OR (src.stage_id IS NOT NULL
                    AND json_extract(s.payload_json, '$.status') IN ('активен', 'active')
                    AND json_extract(s.payload_json, '$.work_method') = 'sync')
             ORDER BY 1, 2",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([project_filter], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .map_err(|error| error.to_string())?;
    for row in rows {
        targets.push(row.map_err(|error| error.to_string())?);
    }
    drop(statement);
    let mut items = Vec::new();
    let mut changed = 0;
    for (project_id, stage_id) in targets {
        match run_sync(SyncScopeCommand {
            project_id: project_id.clone(),
            stage_id: stage_id.clone(),
        }) {
            Ok(result) => {
                changed += usize::from(result.changed);
                items.push(SyncBatchItem {
                    project_id,
                    stage_id,
                    ok: true,
                    changed: result.changed,
                    symbols: Some(result.symbols),
                    progress: result.progress,
                    error: None,
                });
            }
            Err(error) => items.push(SyncBatchItem {
                project_id,
                stage_id,
                ok: false,
                changed: false,
                symbols: None,
                progress: None,
                error: Some(serde_json::json!({"code":"sync_failed","message":error})),
            }),
        }
    }
    Ok(SyncBatchResult {
        checked: items.len(),
        changed,
        failed: items.iter().filter(|item| !item.ok).count(),
        items,
    })
}

pub fn run_all_sync() -> Result<SyncBatchResult, String> {
    run_all_sync_filtered(None)
}

pub fn run_project_syncs(project_id: String) -> Result<SyncBatchResult, String> {
    run_all_sync_filtered(Some(&project_id))
}

pub(crate) fn migrate_legacy_documents(
    connection: &mut rusqlite::Connection,
    root: &Path,
) -> Result<(), String> {
    let marker: Option<String> = connection
        .query_row(
            "SELECT value_json FROM document_metadata WHERE key='documents_json_migration'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    if marker.is_some() {
        return Ok(());
    }
    let path = root.join("documents.json");
    if !path.exists() {
        connection.execute("INSERT OR REPLACE INTO document_metadata(key,value_json) VALUES('documents_json_migration','{\"status\":\"complete\",\"source\":null}')", []).map_err(|error| error.to_string())?;
        return Ok(());
    }
    let metadata = fs::metadata(&path).map_err(|error| error.to_string())?;
    if metadata.len() > 100 * 1024 * 1024 {
        return Err("documents.json превышает допустимый размер 100 МБ.".to_string());
    }
    let bytes = fs::read(&path).map_err(|error| error.to_string())?;
    let raw: Value = serde_json::from_slice(&bytes)
        .map_err(|error| format!("documents.json повреждён: {error}"))?;
    let records = raw
        .as_object()
        .ok_or_else(|| "documents.json должен содержать объект документов.".to_string())?;
    let tx = connection
        .transaction()
        .map_err(|error| error.to_string())?;
    for (source_key, value) in records {
        let Some(record) = value.as_object() else {
            tx.execute("INSERT OR REPLACE INTO document_migration_orphans(source_key,payload_json,reason) VALUES(?1,?2,'record is not an object')", params![source_key,value.to_string()]).map_err(|error| error.to_string())?;
            continue;
        };
        let project_id = record
            .get("project_id")
            .and_then(Value::as_str)
            .or_else(|| source_key.strip_suffix(":project"));
        let stage_id = record.get("stage_id").and_then(Value::as_str);
        let Some(project_id) = project_id.filter(|value| !value.is_empty()) else {
            tx.execute("INSERT OR REPLACE INTO document_migration_orphans(source_key,payload_json,reason) VALUES(?1,?2,'missing project_id')", params![source_key,Value::Object(record.clone()).to_string()]).map_err(|error| error.to_string())?;
            continue;
        };
        let valid = if let Some(stage_id) = stage_id {
            tx.query_row(
                "SELECT 1 FROM stages WHERE id=?1 AND project_id=?2",
                params![stage_id, project_id],
                |_| Ok(()),
            )
            .optional()
            .map_err(|error| error.to_string())?
            .is_some()
        } else {
            tx.query_row("SELECT 1 FROM projects WHERE id=?1", [project_id], |_| {
                Ok(())
            })
            .optional()
            .map_err(|error| error.to_string())?
            .is_some()
        };
        if !valid {
            tx.execute("INSERT OR REPLACE INTO document_migration_orphans(source_key,payload_json,reason) VALUES(?1,?2,'project or stage does not exist')", params![source_key,Value::Object(record.clone()).to_string()]).map_err(|error| error.to_string())?;
            continue;
        }
        let scope = scope_key(project_id, stage_id);
        let id = record
            .get("document_id")
            .and_then(Value::as_str)
            .or_else(|| record.get("id").and_then(Value::as_str))
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| stable_id(&scope));
        let content = record
            .get("content")
            .cloned()
            .unwrap_or_else(|| serde_json::from_str(EMPTY_DOCUMENT).unwrap());
        if validate_content(&content).is_err() {
            tx.execute("INSERT OR REPLACE INTO document_migration_orphans(source_key,payload_json,reason) VALUES(?1,?2,'invalid Tiptap content')", params![source_key,Value::Object(record.clone()).to_string()]).map_err(|error| error.to_string())?;
            continue;
        }
        let known = [
            "document_id",
            "id",
            "project_id",
            "stage_id",
            "title",
            "content",
            "content_format",
            "created_at",
            "updated_at",
            "exists",
            "docx_path",
            "sync_state",
            "last_synced_hash",
            "last_synced_at",
            "local_dirty",
            "word_dirty",
            "symbols",
            "has_content",
        ];
        let extensions: Map<String, Value> = record
            .iter()
            .filter(|(key, _)| !known.contains(&key.as_str()))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        let title = record
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("Текст");
        tx.execute("INSERT OR IGNORE INTO documents(id,scope_key,project_id,stage_id,title,content_json,content_format,created_at,updated_at,revision,extensions_json) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,0,?10)", params![id,scope,project_id,stage_id,title,content.to_string(),record.get("content_format").and_then(Value::as_str).unwrap_or("tiptap-json/v1"),record.get("created_at").and_then(Value::as_str),record.get("updated_at").and_then(Value::as_str),Value::Object(extensions).to_string()]).map_err(|error| error.to_string())?;
        if let Some(external_path) = record.get("docx_path").and_then(Value::as_str) {
            tx.execute("INSERT OR IGNORE INTO document_bindings(id,document_id,binding_type,external_path,source_id,last_external_hash,last_synced_at,sync_state,payload_json) VALUES(?1,?2,'word',?3,NULL,?4,?5,?6,?7)", params![binding_id(&id),id,external_path,record.get("last_synced_hash").and_then(Value::as_str),record.get("last_synced_at").and_then(Value::as_str),record.get("sync_state").and_then(Value::as_str).unwrap_or("unlinked"),serde_json::json!({"legacy_source_key":source_key}).to_string()]).map_err(|error| error.to_string())?;
        }
    }
    let marker = serde_json::json!({"status":"complete","source_checksum":format!("sha256:{}",sha256(&bytes))}).to_string();
    tx.execute("INSERT OR REPLACE INTO document_metadata(key,value_json) VALUES('documents_json_migration',?1)", [marker]).map_err(|error| error.to_string())?;
    tx.commit().map_err(|error| error.to_string())
}

fn canonical_existing_file(path: &str, kind: &str) -> Result<PathBuf, String> {
    let value = expand_user(Path::new(path));
    if !value.is_file() {
        return Err(format!("Документ {kind} не найден."));
    }
    fs::canonicalize(value).map_err(|error| format!("Не удалось открыть файл {kind}: {error}"))
}

fn canonical_existing_directory(path: &str) -> Result<PathBuf, String> {
    let value = expand_user(Path::new(path));
    if !value.is_dir() {
        return Err("Проект Scrivener не найден.".to_string());
    }
    fs::canonicalize(value).map_err(|error| format!("Не удалось открыть проект Scrivener: {error}"))
}

fn canonical_existing_or_parent(path: &str) -> Result<PathBuf, String> {
    let value = PathBuf::from(path);
    let parent = value
        .parent()
        .ok_or_else(|| "Некорректный путь к файлу.".to_string())?;
    if !parent.is_dir() {
        return Err("Папка назначения не найдена.".to_string());
    }
    if value.exists() {
        fs::canonicalize(value).map_err(|error| error.to_string())
    } else {
        let parent = fs::canonicalize(parent).map_err(|error| error.to_string())?;
        Ok(parent.join(
            value
                .file_name()
                .ok_or_else(|| "Некорректное имя файла.".to_string())?,
        ))
    }
}

fn expand_user(path: &Path) -> PathBuf {
    if path.to_string_lossy().starts_with("~/") {
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            return PathBuf::from(home).join(path.strip_prefix("~/").unwrap_or(path));
        }
    }
    path.to_path_buf()
}

fn read_bounded(
    reader: impl Read,
    max_bytes: usize,
    read_error: &str,
    too_large: &str,
) -> Result<Vec<u8>, String> {
    // Neither file metadata nor a ZIP entry's declared size bounds the actual stream.
    let mut bytes = Vec::new();
    reader
        .take(max_bytes as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| read_error.to_string())?;
    if bytes.len() > max_bytes {
        return Err(too_large.to_string());
    }
    Ok(bytes)
}

fn read_stable_source(path: &Path) -> Result<SourceSnapshot, String> {
    read_stable_source_limited(
        path,
        MAX_DOCX_BYTES,
        "Источник синхронизации слишком велик.",
    )
}

fn read_stable_source_limited(
    path: &Path,
    max_bytes: usize,
    too_large: &str,
) -> Result<SourceSnapshot, String> {
    let before = fs::metadata(path).map_err(|_| "Источник синхронизации не найден.".to_string())?;
    if before.len() > max_bytes as u64 {
        return Err(too_large.to_string());
    }
    let read_error = "Не удалось прочитать источник синхронизации.";
    let file = fs::File::open(path).map_err(|_| read_error.to_string())?;
    let bytes = read_bounded(file, max_bytes, read_error, too_large)?;
    let after = fs::metadata(path)
        .map_err(|_| "Источник синхронизации исчез во время чтения.".to_string())?;
    if before.len() != after.len()
        || after.len() != bytes.len() as u64
        || before.modified().ok() != after.modified().ok()
    {
        return Err("Источник синхронизации изменился во время чтения.".to_string());
    }
    let modified_at = before
        .modified()
        .ok()
        .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map_or_else(String::new, |value| value.as_secs().to_string());
    let hash = sha256(&bytes);
    Ok(SourceSnapshot {
        bytes,
        hash,
        modified_at,
    })
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    atomic_write_guarded(path, bytes, None)
}
fn atomic_write_guarded(
    path: &Path,
    bytes: &[u8],
    expected_hash: Option<&str>,
) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Некорректный путь к файлу.".to_string())?;
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "Некорректное имя файла.".to_string())?;
    let temporary = parent.join(format!(".nfprogress-{name}.tmp-{}", std::process::id()));
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&temporary)
        .map_err(|error| format!("Не удалось записать файл: {error}"))?;
    file.write_all(bytes).map_err(|error| error.to_string())?;
    file.sync_all().map_err(|error| error.to_string())?;
    drop(file);
    if let Some(expected) = expected_hash {
        if read_stable_source(path).map(|s| s.hash).ok().as_deref() != Some(expected) {
            let _ = fs::remove_file(&temporary);
            return Err("external_hash_stale".into());
        }
    }
    fs::rename(&temporary, path).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        format!("Не удалось заменить файл: {error}")
    })
}

fn ensure_external_write_safe(
    connection: &mut rusqlite::Connection,
    document_id: &str,
    path: &Path,
) -> Result<(), String> {
    let raw: String = connection
        .query_row(
            "SELECT payload_json FROM document_bindings WHERE document_id=?1",
            [document_id],
            |r| r.get(0),
        )
        .map_err(|_| "external_reattach_required")?;
    let local: Value = serde_json::from_str(&raw).map_err(|_| "external_revalidation_required")?;
    if local.get("reattach_v1").is_some() {
        return Err("external_explicit_decision_required".into());
    }
    let connected: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM cloud_document_migrations WHERE entity_id=?1)",
            [document_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if connected {
        return Err("external_revalidation_required".into());
    }
    let expected: Option<String> = connection
        .query_row(
            "SELECT last_synced_hash FROM document_bindings WHERE document_id=?",
            [document_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?
        .flatten();
    let Some(expected) = expected else {
        return Ok(());
    };
    let current = match read_stable_source(path) {
        Ok(source) => source.hash,
        Err(error) if !path.is_file() => {
            connection
                .execute(
                    "UPDATE document_bindings SET sync_state='missing_external' WHERE document_id=?",
                    [document_id],
                )
                .map_err(|update_error| update_error.to_string())?;
            return Err(error);
        }
        Err(error) => return Err(error),
    };
    if current != expected {
        connection
            .execute(
                "UPDATE document_bindings SET sync_state='conflict' WHERE document_id=?",
                [document_id],
            )
            .map_err(|error| error.to_string())?;
        return Err("Внешний файл изменён: сначала разрешите конфликт синхронизации.".to_string());
    }
    Ok(())
}

pub(crate) fn decode_base64(value: &str) -> Result<Vec<u8>, String> {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = Vec::with_capacity(value.len() * 3 / 4);
    let mut buffer = 0u32;
    let mut bits = 0u8;
    for byte in value.bytes() {
        if byte == b'=' {
            break;
        }
        let digit = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return Err("Некорректные данные DOCX.".to_string()),
        };
        buffer = (buffer << 6) | u32::from(digit);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            output.push((buffer >> bits) as u8);
        }
        if output.len() > MAX_DOCX_BYTES {
            return Err("Документ превышает допустимый размер 100 МБ.".to_string());
        };
    }
    let _ = TABLE;
    Ok(output)
}

pub(crate) fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    let mut i = 0;
    while i < bytes.len() {
        let a = bytes[i];
        let b = bytes.get(i + 1).copied().unwrap_or(0);
        let c = bytes.get(i + 2).copied().unwrap_or(0);
        out.push(TABLE[(a >> 2) as usize] as char);
        out.push(TABLE[((a & 3) << 4 | b >> 4) as usize] as char);
        out.push(if i + 1 < bytes.len() {
            TABLE[((b & 15) << 2 | c >> 6) as usize] as char
        } else {
            '='
        });
        out.push(if i + 2 < bytes.len() {
            TABLE[(c & 63) as usize] as char
        } else {
            '='
        });
        i += 3;
    }
    out
}

fn zip_safety(bytes: &[u8]) -> Result<ZipArchive<Cursor<&[u8]>>, String> {
    if bytes.is_empty() || bytes.len() > MAX_DOCX_BYTES {
        return Err("Документ превышает допустимый размер 100 МБ.".to_string());
    }
    let mut archive =
        ZipArchive::new(Cursor::new(bytes)).map_err(|_| "Документ .docx повреждён.".to_string())?;
    if archive.len() > MAX_DOCX_ENTRIES {
        return Err("Распакованный документ слишком велик.".to_string());
    }
    let mut expanded = 0u64;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|_| "Документ .docx повреждён.".to_string())?;
        let name = entry
            .name()
            .map_err(|_| "Документ .docx повреждён.".to_string())?;
        if entry.is_symlink() || unsafe_zip_name(name.as_ref()) {
            return Err("Архив содержит небезопасный путь.".to_string());
        }
        expanded = expanded.saturating_add(entry.size());
        if expanded > MAX_DOCX_EXPANDED_BYTES {
            return Err("Распакованный документ слишком велик.".to_string());
        }
    }
    Ok(archive)
}

fn unsafe_zip_name(name: &str) -> bool {
    let path = Path::new(name);
    name.starts_with('/')
        || matches!(name.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':', ..])
        || name.contains('\\')
        || path.components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
}

fn word_property_enabled(event: &quick_xml::events::BytesStart<'_>) -> bool {
    !matches!(
        attr(event, "val").as_deref(),
        Some("false" | "0" | "off" | "none")
    )
}

fn parse_docx(bytes: &[u8]) -> Result<(Value, usize), String> {
    let mut archive = zip_safety(bytes)?;
    let entry = archive
        .by_name("word/document.xml")
        .map_err(|_| "В DOCX отсутствует основной документ.".to_string())?;
    let too_large = "DOCX содержит запрещённые XML-конструкции.";
    if entry.size() > MAX_XML_BYTES as u64 {
        return Err(too_large.to_string());
    }
    let xml = read_bounded(entry, MAX_XML_BYTES, "Документ .docx повреждён.", too_large)?;
    if xml.windows(9).any(|w| w.eq_ignore_ascii_case(b"<!doctype"))
        || xml.windows(8).any(|w| w.eq_ignore_ascii_case(b"<!entity"))
    {
        return Err("DOCX содержит запрещённые XML-конструкции.".to_string());
    }
    let mut reader = Reader::from_reader(xml.as_slice());
    let mut buffer = Vec::new();
    let mut paragraphs = Vec::new();
    let mut current: Option<Map<String, Value>> = None;
    let mut paragraph_content = Vec::new();
    let mut run_text = String::new();
    let mut run_marks: Vec<Value> = Vec::new();
    let mut heading = None;
    let mut line_height: Option<f64> = None;
    let mut in_text = false;
    loop {
        match reader
            .read_event_into(&mut buffer)
            .map_err(|_| "Документ .docx повреждён.".to_string())?
        {
            Event::Start(event) => {
                let name = local_name(event.name().as_ref()).to_string();
                match name.as_str() {
                    "p" => {
                        current = Some(Map::new());
                        paragraph_content.clear();
                        run_text.clear();
                        run_marks.clear();
                        heading = None;
                        line_height = None;
                    }
                    "r" => {
                        run_text.clear();
                        run_marks.clear();
                    }
                    "b" | "i" | "u" | "strike" if word_property_enabled(&event) => {
                        let name = match local_name(event.name().as_ref()) {
                            "b" => "bold",
                            "i" => "italic",
                            "u" => "underline",
                            _ => "strike",
                        };
                        run_marks.push(serde_json::json!({"type":name}));
                    }
                    "pStyle" => {
                        if let Some(value) = attr(&event, "val") {
                            heading = value
                                .strip_prefix("Heading")
                                .and_then(|v| v.parse::<u64>().ok())
                                .map(|v| v.clamp(1, 6))
                        }
                    }
                    "spacing" => {
                        line_height = word_line_height(&event);
                    }
                    "tab" => run_text.push('\t'),
                    "t" => in_text = true,
                    _ => {}
                }
            }
            Event::Empty(event) => match local_name(event.name().as_ref()) {
                "br" => paragraph_content.push(serde_json::json!({"type":"hardBreak"})),
                "tab" => run_text.push('\t'),
                "b" if word_property_enabled(&event) => {
                    run_marks.push(serde_json::json!({"type":"bold"}))
                }
                "i" if word_property_enabled(&event) => {
                    run_marks.push(serde_json::json!({"type":"italic"}))
                }
                "u" if word_property_enabled(&event) => {
                    run_marks.push(serde_json::json!({"type":"underline"}))
                }
                "strike" if word_property_enabled(&event) => {
                    run_marks.push(serde_json::json!({"type":"strike"}))
                }
                "pStyle" => {
                    if let Some(value) = attr(&event, "val") {
                        heading = value
                            .strip_prefix("Heading")
                            .and_then(|v| v.parse::<u64>().ok())
                            .map(|v| v.clamp(1, 6));
                    }
                }
                "spacing" => line_height = word_line_height(&event),
                _ => {}
            },
            Event::Text(event) => {
                if current.is_some() && in_text {
                    run_text.push_str(
                        &event
                            .decode()
                            .map_err(|_| "Документ .docx повреждён.".to_string())?,
                    )
                }
            }
            Event::End(event) => {
                let end_name = event.name();
                let name = local_name(end_name.as_ref());
                match name {
                    "t" => in_text = false,
                    "r" => {
                        if !run_text.is_empty() {
                            let mut node = Map::new();
                            node.insert("type".into(), Value::String("text".into()));
                            node.insert("text".into(), Value::String(run_text.clone()));
                            if !run_marks.is_empty() {
                                node.insert("marks".into(), Value::Array(run_marks.clone()));
                            }
                            paragraph_content.push(Value::Object(node));
                        }
                        run_text.clear();
                        run_marks.clear();
                    }
                    "p" => {
                        if let Some(mut paragraph) = current.take() {
                            paragraph.insert(
                                "type".into(),
                                heading.map_or(Value::String("paragraph".into()), |_| {
                                    Value::String("heading".into())
                                }),
                            );
                            if heading.is_some() || line_height.is_some() {
                                let mut attrs = Map::new();
                                if let Some(level) = heading {
                                    attrs.insert("level".into(), serde_json::json!(level));
                                }
                                if let Some(value) = line_height {
                                    attrs.insert(
                                        "lineHeight".into(),
                                        Value::String(line_height_string(value)),
                                    );
                                }
                                paragraph.insert("attrs".into(), Value::Object(attrs));
                            }
                            if !paragraph_content.is_empty() {
                                paragraph.insert(
                                    "content".into(),
                                    Value::Array(paragraph_content.clone()),
                                );
                            }
                            paragraphs.push(Value::Object(paragraph));
                        }
                    }
                    _ => {}
                }
            }
            Event::Eof => break,
            _ => {}
        }
        buffer.clear()
    }
    let content = serde_json::json!({"type":"doc","content":paragraphs});
    Ok((content.clone(), symbols(&content)))
}
fn local_name(name: &[u8]) -> &str {
    std::str::from_utf8(name)
        .unwrap_or("")
        .rsplit(':')
        .next()
        .unwrap_or("")
}
fn attr(event: &quick_xml::events::BytesStart<'_>, wanted: &str) -> Option<String> {
    event.attributes().flatten().find_map(|item| {
        (local_name(item.key.as_ref()) == wanted)
            .then(|| String::from_utf8_lossy(&item.value).to_string())
    })
}

/// Tiptap stores line height as a unitless CSS multiplier.  Word uses 240ths
/// of a line for ``auto`` spacing, so conversion is explicit at this boundary.
/// Exact/at-least spacing is an absolute twip value and cannot safely be
/// reused as a multiplier without font metrics; retain the editor default for
/// those documents rather than turning (for example) 360 twips into `360`.
fn word_line_height(event: &quick_xml::events::BytesStart<'_>) -> Option<f64> {
    let rule = attr(event, "lineRule").unwrap_or_else(|| "auto".to_string());
    if !rule.eq_ignore_ascii_case("auto") {
        return None;
    }
    let line = attr(event, "line")?.parse::<f64>().ok()?;
    let multiplier = line / 240.0;
    (multiplier.is_finite()
        && (MIN_LINE_HEIGHT_MULTIPLIER..=MAX_LINE_HEIGHT_MULTIPLIER).contains(&multiplier))
    .then_some(multiplier)
}

fn line_height_string(value: f64) -> String {
    let rounded = (value * 100.0).round() / 100.0;
    let mut result = format!("{rounded:.2}");
    while result.ends_with('0') {
        result.pop();
    }
    if result.ends_with('.') {
        result.pop();
    }
    result
}

fn line_height_twips(node: &Value) -> Option<i64> {
    let value = node
        .get("attrs")
        .and_then(|attrs| attrs.get("lineHeight"))
        .and_then(Value::as_str)
        .and_then(|value| value.parse::<f64>().ok())?;
    (value.is_finite()
        && (MIN_LINE_HEIGHT_MULTIPLIER..=MAX_LINE_HEIGHT_MULTIPLIER).contains(&value))
    .then(|| (value * 240.0).round() as i64)
}

fn build_docx(content: &Value) -> Result<Vec<u8>, String> {
    let mut output = Cursor::new(Vec::new());
    let mut archive = zip::ZipWriter::new(&mut output);
    let options = SimpleFileOptions::default();
    archive
        .start_file("[Content_Types].xml", options)
        .map_err(|e| e.to_string())?;
    archive.write_all(br#"<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>"#).map_err(|e|e.to_string())?;
    archive
        .start_file("_rels/.rels", options)
        .map_err(|e| e.to_string())?;
    archive.write_all(br#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"#).map_err(|e|e.to_string())?;
    archive
        .start_file("word/document.xml", options)
        .map_err(|e| e.to_string())?;
    let mut xml = String::from(
        r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>"#,
    );
    if let Some(items) = content.get("content").and_then(Value::as_array) {
        for item in items {
            write_paragraph(&mut xml, item)
        }
    }
    xml.push_str("<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/><w:pgMar w:top=\"1440\" w:right=\"1440\" w:bottom=\"1440\" w:left=\"1440\"/></w:sectPr></w:body></w:document>");
    archive
        .write_all(xml.as_bytes())
        .map_err(|e| e.to_string())?;
    archive.finish().map_err(|e| e.to_string())?;
    Ok(output.into_inner())
}
fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}
fn write_paragraph(xml: &mut String, node: &Value) {
    xml.push_str("<w:p>");
    let line_height = line_height_twips(node);
    if node.get("type").and_then(Value::as_str) == Some("heading") || line_height.is_some() {
        xml.push_str("<w:pPr>");
        if let Some(level) = node
            .get("attrs")
            .and_then(|v| v.get("level"))
            .and_then(Value::as_u64)
        {
            xml.push_str(&format!("<w:pStyle w:val=\"Heading{level}\"/>"))
        }
        if let Some(twips) = line_height {
            xml.push_str(&format!(
                "<w:spacing w:line=\"{twips}\" w:lineRule=\"auto\"/>"
            ));
        }
        xml.push_str("</w:pPr>");
    }
    if let Some(children) = node.get("content").and_then(Value::as_array) {
        for child in children {
            write_run(xml, child)
        }
    }
    xml.push_str("</w:p>")
}
fn write_run(xml: &mut String, node: &Value) {
    if node.get("type").and_then(Value::as_str) == Some("hardBreak") {
        xml.push_str("<w:br/>");
        return;
    }
    if node.get("type").and_then(Value::as_str) != Some("text") {
        if let Some(children) = node.get("content").and_then(Value::as_array) {
            for child in children {
                write_run(xml, child)
            }
        }
        return;
    }
    let mut props = String::new();
    if let Some(marks) = node.get("marks").and_then(Value::as_array) {
        for mark in marks {
            match mark.get("type").and_then(Value::as_str) {
                Some("bold") => props.push_str("<w:b/>"),
                Some("italic") => props.push_str("<w:i/>"),
                Some("underline") => props.push_str("<w:u w:val=\"single\"/>"),
                Some("strike") => props.push_str("<w:strike/>"),
                _ => {}
            }
        }
    }
    xml.push_str("<w:r>");
    if !props.is_empty() {
        xml.push_str("<w:rPr>");
        xml.push_str(&props);
        xml.push_str("</w:rPr>")
    }
    let text = node.get("text").and_then(Value::as_str).unwrap_or("");
    for (index, part) in text.split('\t').enumerate() {
        if index > 0 {
            xml.push_str("<w:tab/>");
        }
        if !part.is_empty() {
            xml.push_str("<w:t xml:space=\"preserve\">");
            xml.push_str(&xml_escape(part));
            xml.push_str("</w:t>");
        }
    }
    xml.push_str("</w:r>")
}

fn find_scrivener_xml(root: &Path) -> Result<PathBuf, String> {
    let preferred = root.join("project.scrivx");
    if preferred.is_file() {
        if fs::symlink_metadata(&preferred)
            .map(|metadata| metadata.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err("Проект Scrivener содержит небезопасную ссылку.".to_string());
        }
        return Ok(preferred);
    }
    let old = root.join("binder.scrivproj");
    if old.is_file() {
        if fs::symlink_metadata(&old)
            .map(|metadata| metadata.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err("Проект Scrivener содержит небезопасную ссылку.".to_string());
        }
        return Ok(old);
    }
    for entry in
        fs::read_dir(root).map_err(|_| "Не удалось прочитать проект Scrivener.".to_string())?
    {
        let path = entry
            .map_err(|_| "Не удалось прочитать проект Scrivener.".to_string())?
            .path();
        if path.extension().and_then(|v| v.to_str()) == Some("scrivx") && path.is_file() {
            if fs::symlink_metadata(&path)
                .map(|metadata| metadata.file_type().is_symlink())
                .unwrap_or(false)
            {
                return Err("Проект Scrivener содержит небезопасную ссылку.".to_string());
            }
            return Ok(path);
        }
    }
    Err("Не найден файл проекта Scrivener.".to_string())
}
fn parse_scrivener_xml(path: &Path) -> Result<Vec<ScrivenerItem>, String> {
    let read_error = "Не удалось прочитать проект Scrivener.";
    let file = fs::File::open(path).map_err(|_| read_error.to_string())?;
    let bytes = read_bounded(
        file,
        MAX_XML_BYTES,
        read_error,
        "Структура проекта Scrivener повреждена.",
    )?;
    parse_scrivener_items(&bytes)
}

fn parse_scrivener_items(bytes: &[u8]) -> Result<Vec<ScrivenerItem>, String> {
    if bytes
        .windows(9)
        .any(|w| w.eq_ignore_ascii_case(b"<!doctype"))
        || bytes
            .windows(8)
            .any(|w| w.eq_ignore_ascii_case(b"<!entity"))
    {
        return Err("Структура проекта Scrivener повреждена.".to_string());
    }
    let mut reader = Reader::from_reader(bytes);
    let mut buffer = Vec::new();
    let mut roots = Vec::new();
    let mut stack: Vec<ScrivenerItem> = Vec::new();
    let mut title = false;
    loop {
        match reader
            .read_event_into(&mut buffer)
            .map_err(|_| "Структура проекта Scrivener повреждена.".to_string())?
        {
            Event::Start(event) => match local_name(event.name().as_ref()) {
                "BinderItem" => {
                    let id = attr(&event, "UUID")
                        .or_else(|| attr(&event, "Uuid"))
                        .or_else(|| attr(&event, "uuid"))
                        .or_else(|| attr(&event, "ID"))
                        .ok_or_else(|| "Структура проекта Scrivener повреждена.".to_string())?;
                    stack.push(ScrivenerItem {
                        id,
                        title: "Без названия".into(),
                        children: Vec::new(),
                    })
                }
                "Title" => title = true,
                _ => {}
            },
            Event::Text(event) => {
                if title {
                    if let Some(item) = stack.last_mut() {
                        item.title = event
                            .decode()
                            .map_err(|_| "Структура проекта Scrivener повреждена.".to_string())?
                            .into_owned()
                    }
                }
            }
            Event::End(event) => match local_name(event.name().as_ref()) {
                "Title" => title = false,
                "BinderItem" => {
                    let item = stack
                        .pop()
                        .ok_or_else(|| "Структура проекта Scrivener повреждена.".to_string())?;
                    if let Some(parent) = stack.last_mut() {
                        parent.children.push(item)
                    } else {
                        roots.push(item)
                    }
                }
                _ => {}
            },
            Event::Eof => break,
            _ => {}
        }
        buffer.clear()
    }
    Ok(roots)
}
fn contains_item(items: &[ScrivenerItem], id: &str) -> bool {
    items.iter().any(|item| {
        item.id
            .trim_matches('{')
            .trim_matches('}')
            .eq_ignore_ascii_case(id.trim_matches('{').trim_matches('}'))
            || contains_item(&item.children, id)
    })
}

fn scrivener_metadata(path: &Path, read_error: &str) -> Result<fs::Metadata, String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| read_error.to_string())?;
    if metadata.file_type().is_symlink() {
        return Err("Проект Scrivener содержит небезопасную ссылку.".to_string());
    }
    Ok(metadata)
}

fn read_scrivener_item(root: &Path, item_id: &str) -> Result<Vec<u8>, String> {
    let files = root.join("Files");
    scrivener_metadata(&files, "Источник синхронизации не найден.")?;
    let docs_root = [files.join("Docs"), files.join("Data")]
        .into_iter()
        .find(|path| path.is_dir())
        .ok_or_else(|| "Источник синхронизации не найден.".to_string())?;
    let expected = item_id
        .trim_matches('{')
        .trim_matches('}')
        .to_ascii_lowercase();
    let mut pending = vec![docs_root];
    let mut visited = 0usize;
    while let Some(directory) = pending.pop() {
        visited += 1;
        if visited > MAX_DOCX_ENTRIES {
            return Err("Проект Scrivener слишком велик.".to_string());
        }
        scrivener_metadata(&directory, "Не удалось прочитать проект Scrivener.")?;
        for entry in fs::read_dir(&directory)
            .map_err(|_| "Не удалось прочитать проект Scrivener.".to_string())?
        {
            let entry = entry.map_err(|_| "Не удалось прочитать проект Scrivener.".to_string())?;
            let path = entry.path();
            let metadata = scrivener_metadata(&path, "Не удалось прочитать проект Scrivener.")?;
            if metadata.is_dir() {
                if entry
                    .file_name()
                    .to_string_lossy()
                    .trim_matches('{')
                    .trim_matches('}')
                    .eq_ignore_ascii_case(&expected)
                {
                    let file = fs::read_dir(&path)
                        .map_err(|_| "Не удалось прочитать документ Scrivener.".to_string())?
                        .filter_map(Result::ok)
                        .map(|value| value.path())
                        .filter(|value| {
                            value
                                .extension()
                                .and_then(|extension| extension.to_str())
                                .is_some_and(|extension| extension.eq_ignore_ascii_case("rtf"))
                        })
                        .min_by_key(|value| {
                            value
                                .file_name()
                                .map(|name| name.to_string_lossy().to_ascii_lowercase())
                        })
                        .ok_or_else(|| "Документ Scrivener не содержит текста.".to_string())?;
                    let read_error = "Не удалось прочитать документ Scrivener.";
                    let file_metadata = scrivener_metadata(&file, read_error)?;
                    if !file_metadata.is_file() {
                        return Err(read_error.to_string());
                    }
                    if file_metadata.len() > MAX_DOCX_BYTES as u64 {
                        return Err("Документ Scrivener слишком велик.".to_string());
                    }
                    let file = fs::File::open(file).map_err(|_| read_error.to_string())?;
                    return read_bounded(
                        file,
                        MAX_DOCX_BYTES,
                        read_error,
                        "Документ Scrivener слишком велик.",
                    );
                }
                pending.push(path);
            }
        }
    }
    Err("Документ Scrivener не содержит текста.".to_string())
}

#[cfg(test)]
fn count_rtf_symbols(bytes: &[u8]) -> usize {
    rtf_text(bytes).chars().count()
}

fn rtf_text(bytes: &[u8]) -> String {
    #[derive(Clone, Copy)]
    struct Group {
        destination: bool,
        hidden_text: bool,
        fallback_width: usize,
    }

    let mut group = Group {
        destination: false,
        hidden_text: false,
        fallback_width: 1,
    };
    let mut groups = Vec::new();
    let mut index = 0;
    let mut text = String::new();
    let mut fallback = 0;
    let mut high_surrogate = None;

    while let Some(&byte) = bytes.get(index) {
        index += 1;
        let mut unicode = None;
        let mut visible = char::from(byte);
        match byte {
            b'{' => {
                groups.push(group);
                fallback = 0;
                continue;
            }
            b'}' => {
                if let Some(parent) = groups.pop() {
                    group = parent;
                }
                fallback = 0;
                continue;
            }
            b'\r' | b'\n' => continue,
            b'\\' => {
                let Some(&control) = bytes.get(index) else {
                    break;
                };
                index += 1;
                match control {
                    b'*' => {
                        group.destination = true;
                        continue;
                    }
                    b'\'' => {
                        let Some(hex) = bytes.get(index..index + 2) else {
                            break;
                        };
                        if !hex.iter().all(u8::is_ascii_hexdigit) {
                            continue;
                        }
                        visible = char::from(
                            u8::from_str_radix(std::str::from_utf8(hex).unwrap(), 16).unwrap(),
                        );
                        index += 2;
                    }
                    b'\\' | b'{' | b'}' => visible = char::from(control),
                    b'~' => visible = '\u{a0}',
                    b'_' => visible = '\u{2011}',
                    b'-' => visible = '\u{ad}',
                    c if c.is_ascii_alphabetic() => {
                        let start = index - 1;
                        while bytes.get(index).is_some_and(u8::is_ascii_alphabetic) {
                            index += 1;
                        }
                        let word = &bytes[start..index];
                        let start = index;
                        if bytes.get(index) == Some(&b'-') {
                            index += 1;
                        }
                        while bytes.get(index).is_some_and(u8::is_ascii_digit) {
                            index += 1;
                        }
                        let number = std::str::from_utf8(&bytes[start..index])
                            .ok()
                            .and_then(|value| value.parse::<i32>().ok());
                        if bytes.get(index) == Some(&b' ') {
                            index += 1;
                        }
                        match word {
                            b"fonttbl" | b"colortbl" | b"stylesheet" | b"info" | b"pict"
                            | b"object" | b"fldinst" | b"header" | b"headerl" | b"headerr"
                            | b"headerf" | b"footer" | b"footerl" | b"footerr" | b"footerf"
                            | b"listtable" | b"listoverridetable" | b"generator" | b"pntext"
                            | b"listtext" | b"themedata" | b"datastore" | b"filetbl" => {
                                group.destination = true;
                                continue;
                            }
                            b"uc" => {
                                group.fallback_width = number.unwrap_or(1).max(0) as usize;
                                continue;
                            }
                            b"bin" => {
                                index = index.saturating_add(number.unwrap_or(0).max(0) as usize);
                                continue;
                            }
                            b"v" => {
                                group.hidden_text = number != Some(0);
                                continue;
                            }
                            b"u" => {
                                let Some(number) = number else { continue };
                                unicode = Some(number as u16);
                            }
                            b"par" | b"line" | b"row" => visible = '\n',
                            b"tab" | b"cell" => visible = '\t',
                            b"emdash" => visible = '—',
                            b"endash" => visible = '–',
                            b"bullet" => visible = '•',
                            b"lquote" => visible = '‘',
                            b"rquote" => visible = '’',
                            b"ldblquote" => visible = '“',
                            b"rdblquote" => visible = '”',
                            b"enspace" => visible = '\u{2002}',
                            b"emspace" => visible = '\u{2003}',
                            b"qmspace" => visible = '\u{2005}',
                            _ => continue,
                        }
                    }
                    _ => continue,
                }
            }
            // Scrivener can also write literal UTF-8. Count its continuation
            // bytes as part of the same character, while accepting ANSI bytes.
            0xc2..=0xf4 => {
                let width = if byte < 0xe0 {
                    2
                } else if byte < 0xf0 {
                    3
                } else {
                    4
                };
                let start = index - 1;
                if let Some(ch) = bytes
                    .get(start..start + width)
                    .and_then(|value| std::str::from_utf8(value).ok())
                    .and_then(|value| value.chars().next())
                {
                    visible = ch;
                    index = start + width;
                }
            }
            _ => {}
        }

        if let Some(unit) = unicode {
            fallback = group.fallback_width;
            if !group.destination && !group.hidden_text {
                if let Some(high) = high_surrogate
                    .take()
                    .filter(|_| (0xdc00..=0xdfff).contains(&unit))
                {
                    text.pop();
                    text.push(
                        char::decode_utf16([high, unit])
                            .next()
                            .unwrap()
                            .unwrap_or(char::REPLACEMENT_CHARACTER),
                    );
                } else {
                    text.push(
                        char::from_u32(u32::from(unit)).unwrap_or(char::REPLACEMENT_CHARACTER),
                    );
                    high_surrogate = (0xd800..=0xdbff).contains(&unit).then_some(unit);
                }
            }
        } else if fallback > 0 {
            fallback -= 1;
        } else if !group.destination && !group.hidden_text {
            text.push(visible);
            high_surrogate = None;
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    fn new_document_root() -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "worta-documents-{}",
            crate::project_metadata_sync::new_event_id().unwrap()
        ));
        fs::create_dir(&path).unwrap();
        path
    }

    fn rich_tiptap_document() -> Value {
        serde_json::json!({
            "type": "doc",
            "content": [
                {
                    "type": "heading",
                    "attrs": {"level": 2, "textAlign": "center", "lineHeight": "1.5"},
                    "content": [{"type": "text", "text": "Rich heading", "marks": [{"type": "bold"}]}]
                },
                {
                    "type": "paragraph",
                    "attrs": {"textAlign": "justify", "lineHeight": "1.15"},
                    "content": [
                        {
                            "type": "text",
                            "text": "Styled",
                            "marks": [
                                {"type": "bold"},
                                {"type": "italic"},
                                {"type": "underline"},
                                {"type": "strike"},
                                {"type": "textStyle", "attrs": {"fontFamily": "Georgia", "fontSize": "18px", "color": "#123456"}},
                                {"type": "highlight", "attrs": {"color": "#ffee66"}}
                            ]
                        },
                        {"type": "text", "text": " sub", "marks": [{"type": "subscript"}]},
                        {"type": "text", "text": " super", "marks": [{"type": "superscript"}]},
                        {"type": "hardBreak"},
                        {"type": "text", "text": "\tliteral tab"}
                    ]
                },
                {
                    "type": "bulletList",
                    "content": [{"type": "listItem", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Bullet"}]}]}]
                },
                {
                    "type": "orderedList",
                    "attrs": {"start": 3},
                    "content": [{"type": "listItem", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Ordered"}]}]}]
                },
                {
                    "type": "blockquote",
                    "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Quote"}]}]
                }
            ]
        })
    }

    #[test]
    fn new_word_file_never_overwrites_an_existing_target() {
        let root = std::env::temp_dir().join(format!("worta-new-word-{}", now().replace(':', "-")));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("new.docx");
        create_new_word_file(&path, b"first").unwrap();
        assert!(create_new_word_file(&path, b"replacement").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"first");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn docx_import_respects_explicitly_disabled_run_properties() {
        for value in ["false", "0", "off", "none"] {
            let xml = format!(
                r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:rPr><w:b w:val="{value}"/><w:i w:val="{value}"></w:i><w:strike w:val="{value}"/><w:u w:val="{value}"/></w:rPr><w:t>Plain</w:t></w:r><w:r><w:rPr><w:b/><w:i w:val="true"/><w:strike w:val="1"/><w:u w:val="single"/></w:rPr><w:t>Styled</w:t></w:r></w:p></w:body></w:document>"#
            );
            let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
            writer
                .start_file("word/document.xml", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(xml.as_bytes()).unwrap();
            let bytes = writer.finish().unwrap().into_inner();
            let (document, _) = parse_docx(&bytes).unwrap();
            assert!(document["content"][0]["content"][0].get("marks").is_none());
            assert_eq!(
                document["content"][0]["content"][1]["marks"]
                    .as_array()
                    .unwrap()
                    .len(),
                4
            );
        }
    }

    fn insert_app_project(connection: &rusqlite::Connection, project_id: &str) {
        connection
            .execute(
                "INSERT INTO projects(id,name,goal,infinite,unit,status,payload_json) VALUES(?1,'Book',100,0,'symbols','активен',?2)",
                params![project_id, serde_json::json!({"name":"Book","status":"активен","work_method":"app","stages":[]}).to_string()],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO project_order(project_id,position) VALUES(?1,0)",
                [project_id],
            )
            .unwrap();
    }

    #[test]
    fn sqlite_round_trip_preserves_complete_tiptap_json_and_metadata() {
        let root = new_document_root();
        let result = crate::with_test_sqlite_root(&root, || -> Result<(), String> {
            let connection = crate::sqlite::open_database(&root.join("nfprogress.db"))
                .map_err(|error| error.to_string())?;
            insert_app_project(&connection, "rich-project");
            drop(connection);
            let content = rich_tiptap_document();

            let saved = save_document(DocumentSaveCommand {
                project_id: "rich-project".into(),
                stage_id: None,
                content: content.clone(),
                expected_heads: None,
            })?;
            let document_id = saved["document_id"].as_str().unwrap().to_string();
            assert_eq!(saved["content"], content);
            assert_eq!(saved["content_format"], "tiptap-json/v1");
            assert!(saved["updated_at"].as_str().is_some());

            let connection = rusqlite::Connection::open(root.join("nfprogress.db"))
                .map_err(|error| error.to_string())?;
            let row: (String, String, String, i64, Option<String>) = connection
                .query_row(
                    "SELECT id,scope_key,content_json,revision,updated_at FROM documents WHERE scope_key='rich-project:project'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
                )
                .map_err(|error| error.to_string())?;
            assert_eq!(row.0, document_id);
            assert_eq!(row.1, "rich-project:project");
            assert_eq!(serde_json::from_str::<Value>(&row.2).unwrap(), content);
            assert_eq!(row.3, 0);
            assert!(row.4.is_some());
            drop(connection);

            let loaded = get_document(DocumentScope {
                project_id: "rich-project".into(),
                stage_id: None,
                expected_heads: None,
            })?;
            assert_eq!(loaded["content"], content);
            assert_eq!(loaded["document_id"], document_id);
            assert_eq!(loaded["content_format"], "tiptap-json/v1");
            Ok(())
        });
        let _ = fs::remove_dir_all(&root);
        result.unwrap();
    }

    #[test]
    fn legacy_documents_json_rich_content_reaches_native_get_unchanged() {
        let root = new_document_root();
        let content = rich_tiptap_document();
        fs::write(
            root.join("documents.json"),
            serde_json::json!({
                "legacy:project": {
                    "document_id": "legacy-rich-document",
                    "project_id": "legacy",
                    "content_format": "tiptap-json/v1",
                    "content": content
                }
            })
            .to_string(),
        )
        .unwrap();
        let connection = crate::sqlite::open_database(&root.join("nfprogress.db")).unwrap();
        insert_app_project(&connection, "legacy");
        drop(connection);

        let loaded = crate::with_test_sqlite_root(&root, || {
            get_document(DocumentScope {
                project_id: "legacy".into(),
                stage_id: None,
                expected_heads: None,
            })
        })
        .unwrap();
        assert_eq!(loaded["document_id"], "legacy-rich-document");
        assert_eq!(loaded["content_format"], "tiptap-json/v1");
        assert_eq!(loaded["content"], rich_tiptap_document());
        let raw = rusqlite::Connection::open(root.join("nfprogress.db"))
            .unwrap()
            .query_row(
                "SELECT content_json FROM documents WHERE id='legacy-rich-document'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&raw).unwrap(),
            rich_tiptap_document()
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn migration_ids_are_stable_for_a_scope() {
        // The Python migration helper derives these IDs when legacy rows have no ID.
        assert_eq!(
            stable_id(&scope_key("project", None)),
            "document-13ca2a31bc0b0321a77db4ef009be3a0be44c0b2"
        );
        assert_eq!(
            stable_id(&scope_key("project", Some("stage"))),
            "document-8aeec9237433c7d8e93591df9753072a097569ca"
        );
        assert_ne!(stable_id("project:stage"), stable_id("project:other"));
    }

    #[test]
    fn generated_docx_round_trips_supported_text_marks() {
        let content = serde_json::json!({
            "type": "doc",
            "content": [{"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Заголовок","marks":[{"type":"bold"}]}]}, {"type":"paragraph","content":[{"type":"text","text":"текст"}]}]
        });
        let bytes = build_docx(&content).unwrap();
        let (parsed, symbols_count) = parse_docx(&bytes).unwrap();
        assert_eq!(symbols_count, 14, "{parsed}");
        assert_eq!(symbols(&parsed), 14, "{parsed}");
        assert_eq!(parsed["content"][0]["type"], "heading");
        assert_eq!(
            parsed["content"][0]["content"][0]["marks"][0]["type"],
            "bold"
        );
    }

    #[test]
    fn docx_round_trip_preserves_tabs_and_supported_line_height_multipliers() {
        let content = serde_json::json!({
            "type": "doc",
            "content": [
                {
                    "type": "paragraph",
                    "attrs": {"lineHeight": "1"},
                    "content": [{"type": "text", "text": "before\tmiddle\tafter"}]
                },
                {"type": "paragraph", "attrs": {"lineHeight": "1.15"}, "content": [{"type": "text", "text": "1.15"}]},
                {"type": "paragraph", "attrs": {"lineHeight": "1.5"}, "content": [{"type": "text", "text": "1.5"}]},
                {"type": "paragraph", "attrs": {"lineHeight": "2"}, "content": [{"type": "text", "text": "2"}]}
            ]
        });

        let bytes = build_docx(&content).unwrap();
        let mut archive = ZipArchive::new(Cursor::new(bytes.as_slice())).unwrap();
        let mut document_xml = String::new();
        archive
            .by_name("word/document.xml")
            .unwrap()
            .read_to_string(&mut document_xml)
            .unwrap();
        assert!(document_xml.contains("before</w:t><w:tab/><w:t xml:space=\"preserve\">middle</w:t><w:tab/><w:t xml:space=\"preserve\">after"));
        assert!(!document_xml.contains("before\tmiddle\tafter"));
        for twips in [240, 276, 360, 480] {
            assert!(document_xml.contains(&format!("w:line=\"{twips}\" w:lineRule=\"auto\"")));
        }
        drop(archive);
        let (parsed, _) = parse_docx(&bytes).unwrap();
        assert_eq!(
            parsed["content"][0]["content"][0]["text"],
            "before\tmiddle\tafter"
        );
        for (index, expected) in ["1", "1.15", "1.5", "2"].iter().enumerate() {
            assert_eq!(parsed["content"][index]["attrs"]["lineHeight"], *expected);
        }

        let bytes = build_docx(&parsed).unwrap();
        let (reopened, _) = parse_docx(&bytes).unwrap();
        assert_eq!(reopened, parsed);
    }

    #[test]
    fn activity_streak_counts_saved_edits_and_awards_the_plan_later() {
        use serde_json::json;
        let root = new_document_root();
        let result = crate::with_test_sqlite_root(&root, || -> Result<(), String> {
            let (db, _) = open()?;
            crate::initialize_fresh_desktop_database(&db, &root)?;
            let project = json!({"id":"p","name":"Book","status":"активен","work_method":"app",
                "unit":"symbols","goal":1000,"deadline":"2027-01-10","personal_goal":100,
                "total":0,"streak_enabled":true});
            db.execute(
                "INSERT INTO projects(id,name,goal,infinite,unit,status,payload_json)
                VALUES('p','Book',1000,0,'symbols','активен',?1)",
                [project.to_string()],
            )
            .unwrap();
            db.execute_batch(r#"INSERT INTO project_order VALUES('p',0);
                INSERT INTO settings(key,value_json) VALUES('global_streak','true'),('game_mode','false'),
                    ('streak_mode','"activity"'),('streak_min_symbols','5'),('start_day_time','"04:00:00"');"#).unwrap();
            let clock = |time| {
                db.execute(
                    "UPDATE game_state SET payload_json=json_set(payload_json,
                    '$.game.extensions.developer_clock',json(?1)) WHERE id=1",
                    [json!({"datetime":time,"enabled":true}).to_string()],
                )
                .unwrap();
            };
            let content = |text: &str| {
                json!({"type":"doc","content":[
                {"type":"paragraph","content":[{"type":"text","text":text}]}]})
            };
            let record = |text: Option<&str>| {
                record_document_progress(DocumentProgressCommand {
                    project_id: "p".into(),
                    stage_id: None,
                    expected_heads: None,
                    content: text.map(content),
                })
            };
            clock("2027-01-02T03:59:59");
            let first = record(Some(&"а".repeat(100)))?;
            assert_eq!(first["progress"]["entry"]["writing_day"], "2027-01-01");
            assert_eq!(first["progress"]["project"]["streak_length"], 1);
            assert!(first["progress"]["game"].is_null());

            clock("2027-01-02T04:00:00");
            db.execute(
                "UPDATE settings SET value_json='true' WHERE key='game_mode'",
                [],
            )
            .unwrap();
            let edit = |s: &str| {
                save_document(DocumentSaveCommand {
                    project_id: "p".into(),
                    stage_id: None,
                    expected_heads: None,
                    content: content(s),
                })
            };
            assert_eq!(
                edit(&format!("я{}", "а".repeat(99)))?["pending_edited_symbols"],
                1
            );
            assert_eq!(
                edit(&format!("я{}📚", "а".repeat(98)))?["pending_edited_symbols"],
                2
            );
            assert_eq!(
                document_row(&db, "p", None)?.unwrap()["pending_edited_symbols"],
                2
            );
            let edited = record(None)?;
            assert_eq!(edited["document"]["pending_edited_symbols"], 0);
            assert_eq!(
                document_row(&db, "p", None)?.unwrap()["pending_edited_symbols"],
                0
            );
            let entry = &edited["progress"]["entry"];
            assert_eq!(entry["edited_symbols"], 2);
            assert_eq!(entry["added_symbols"], 0.0);
            assert_eq!(edited["progress"]["project"]["activity_today"], 2.0);
            assert_eq!(edited["progress"]["project"]["added_today"], 0.0);
            assert_eq!(edited["progress"]["project"]["streak_status"], "Active");
            assert!(record(None)?["progress"].is_null());

            let removed = record(Some(&format!("я{}", "а".repeat(96))))?;
            assert_eq!(removed["progress"]["project"]["activity_today"], 5.0);
            assert_eq!(removed["progress"]["project"]["added_today"], -3.0);
            assert_eq!(
                removed["progress"]["game"]["result"]["progress_rewards"],
                json!([
                    {"kind":"local_streak_continued","coins":20.0,"experience":200.0},
                    {"kind":"global_streak_continued","coins":20.0,"experience":2000.0}
                ])
            );
            let reached = record(Some(&format!("я{}", "а".repeat(199))))?;
            assert_eq!(
                reached["progress"]["game"]["result"]["progress_rewards"],
                json!([
                    {"kind":"writing","coins":10.3,"experience":515.0},
                    {"kind":"daily_goal","coins":20.0,"experience":200.0}
                ])
            );
            record(Some(&format!("я{}", "а".repeat(198))))?;
            let again = record(Some(&format!("я{}", "а".repeat(199))))?;
            assert_eq!(
                again["progress"]["game"]["result"]["progress_rewards"],
                json!([
                    {"kind":"writing","coins":0.1,"experience":5.0}
                ])
            );
            Ok(())
        });
        fs::remove_dir_all(root).unwrap();
        result.unwrap();
    }

    #[test]
    fn stage_document_daily_goal_keeps_legacy_history_and_records_each_writing_day_once() {
        use serde_json::json;

        let root = new_document_root();
        let result = crate::with_test_sqlite_root(&root, || -> Result<(), String> {
            let (db, _) = open()?;
            crate::initialize_fresh_desktop_database(&db, &root)?;
            let history = json!([{"__type__":"date","value":"2026-09-17"},"freeze"]);
            let project = json!({"id":"p","name":"Book","status":"активен","work_method":"manual","unit":"symbols","goal":100,"total":10,"streak_enabled":true});
            let stage = json!({"id":"s","name":"Chapter","status":"активен","work_method":"app","unit":"symbols","goal":100,"total":10,"deadline":"2026-10-06","personal_goal":5,"planning_date":"2026-09-18","today_goal":10,"plan_daily_goal":5,"streak_enabled":true});
            db.execute("INSERT INTO projects(id,name,goal,infinite,unit,status,payload_json) VALUES('p','Book',100,0,'symbols','активен',?1)", [project.to_string()]).map_err(|e| e.to_string())?;
            db.execute("INSERT INTO stages(id,project_id,name,goal,infinite,unit,status,payload_json) VALUES('s','p','Chapter',100,0,'symbols','активен',?1)", [stage.to_string()]).map_err(|e| e.to_string())?;
            db.execute_batch(r#"INSERT INTO project_order(project_id,position) VALUES('p',0);
                INSERT INTO stage_order(stage_id,project_id,position) VALUES('s','p',0);
                INSERT INTO settings(key,value_json) VALUES('global_streak','true'),('game_mode','false'),('start_day_time','"04:00:00"');
                INSERT INTO progress_entries(id,project_id,stage_id,created_at,added_symbols,payload_json)
                  VALUES('legacy','p','s','2026-09-18T02:00:00',10,'{"id":"legacy","new_total":10,"added_symbols":10,"created_at":"2026-09-18T02:00:00"}');
                INSERT INTO progress_order(entry_id,position) VALUES('legacy',0);
            "#).map_err(|e| e.to_string())?;
            db.execute("UPDATE game_state SET payload_json=?1 WHERE id=1", [json!({
                "gamer": {"coins":42},
                "game": {},
                "project_game_state": {"stage:p:s":{"streaks":history,"streak_status":"Freeze","max_streak":7,"last_streak_bonus":{"__type__":"date","value":"2026-09-17"},"legacy_extra":"keep"}},
                "global_streak": {"global_streaks":history,"global_streak_status":"Freeze","max_global_streak":8},
            }).to_string()]).map_err(|e| e.to_string())?;
            drop(db);

            let set_clock = |time: &str| -> Result<(), String> {
                let (db, _) = open()?;
                db.execute("UPDATE game_state SET payload_json=json_set(payload_json,'$.game.extensions.developer_clock',json(?1)) WHERE id=1",
                    [json!({"enabled":true,"datetime":time}).to_string()]).map_err(|e| e.to_string())?;
                Ok(())
            };
            let content = |size: usize| {
                if size == 0 {
                    json!({"type":"doc","content":[{"type":"paragraph"}]})
                } else {
                    json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x".repeat(size)}]}]})
                }
            };
            let record = |size| {
                record_document_progress(DocumentProgressCommand {
                    project_id: "p".into(),
                    stage_id: Some("s".into()),
                    content: Some(content(size)),
                    expected_heads: None,
                })
            };
            let stage_view = || -> Result<Value, String> {
                let model = crate::read_sqlite_projects()?;
                serde_json::from_str(&model.stages[0].payload_json).map_err(|e| e.to_string())
            };

            set_clock("2026-09-20T03:59:59")?;
            let initial = stage_view()?;
            assert_eq!(initial["planning_date"], "2026-09-19");
            assert_eq!(initial["today_goal"], 15.0);
            assert_eq!(initial["added_today"], 0.0);
            assert_eq!(initial["streak_status"], "Active");
            assert_eq!(initial["streaks"], history);

            let partial = record(12)?;
            assert_eq!(partial["progress"]["entry"]["writing_day"], "2026-09-19");
            assert_eq!(stage_view()?["added_today"], 2.0);
            assert_eq!(stage_view()?["streak_length"], 2);
            let done = record(15)?;
            assert_eq!(done["progress"]["project"]["stages"][0]["streak_length"], 3);
            assert_eq!(stage_view()?["added_today"], 5.0);
            assert_eq!(stage_view()?["streak_status"], "Go");
            assert!(record(15)?["progress"].is_null());

            set_clock("2026-09-20T04:00:00")?;
            assert_eq!(stage_view()?["today_goal"], 20.0);
            assert_eq!(stage_view()?["added_today"], 0.0);
            assert_eq!(stage_view()?["streak_status"], "Active");
            assert_eq!(
                record(20)?["progress"]["entry"]["writing_day"],
                "2026-09-20"
            );
            assert_eq!(stage_view()?["streak_length"], 4);

            set_clock("2026-09-22T11:00:00")?;
            assert_eq!(stage_view()?["streak_status"], "Lose 4");
            assert_eq!(stage_view()?["streak_length"], 0);
            assert_eq!(stage_view()?["today_goal"], 30.0);
            record(30)?;
            assert_eq!(stage_view()?["streak_status"], "Lose 4 Start");
            assert_eq!(stage_view()?["streak_length"], 1);
            assert_eq!(stage_view()?["max_streak"], 7);
            assert_eq!(record(28)?["progress"]["entry"]["added_symbols"], -2.0);
            assert_eq!(stage_view()?["added_today"], 8.0);
            assert_eq!(record(0)?["progress"]["entry"]["added_symbols"], -28.0);
            assert_eq!(stage_view()?["added_today"], -20.0);
            assert_eq!(stage_view()?["today_goal"], 30.0);
            assert!(record(0)?["progress"].is_null());
            assert_eq!(
                get_document(DocumentScope {
                    project_id: "p".into(),
                    stage_id: Some("s".into()),
                    expected_heads: None
                })?["content"],
                content(0)
            );

            let (db, _) = open()?;
            let state = crate::daily_goals::game_state(&db)?;
            assert_eq!(
                state["global_streak"]["global_streak_status"],
                "Lose 4 Start"
            );
            assert_eq!(state["global_streak"]["max_global_streak"], 8);
            assert_eq!(
                state["project_game_state"]["stage:p:s"]["legacy_extra"],
                "keep"
            );
            assert_eq!(state["gamer"]["coins"], 42);
            assert_eq!(crate::read_sqlite_projects()?.progress_entries.len(), 7);

            db.execute(
                "UPDATE settings SET value_json='true' WHERE key='game_mode'",
                [],
            )
            .map_err(|e| e.to_string())?;
            db.execute("UPDATE game_state SET payload_json=json_set(payload_json,'$.gamer.items',json(?1)) WHERE id=1",
                [json!({"Предметы":{"Заморозка":1}}).to_string()]).map_err(|e| e.to_string())?;
            drop(db);
            set_clock("2026-09-24T11:00:00")?;
            let (db, _) = open()?;
            assert!(!crate::game::refresh_global_loss(
                &db,
                "2026-09-24",
                "2026-09-24T11:00:00Z"
            )?);
            assert_eq!(stage_view()?["streak_status"], "Active");
            drop(db);
            let result = record(40)?;
            let rewards = &result["progress"]["game"]["result"]["progress_rewards"];
            assert_eq!(
                rewards,
                &json!([
                    {"kind":"writing","coins":4.0,"experience":200.0},
                    {"kind":"local_streak_continued","coins":30.0,"experience":300.0},
                    {"kind":"daily_goal","coins":1.0,"experience":10.0},
                    {"kind":"global_streak_continued","coins":30.0,"experience":3000.0}
                ])
            );
            assert_eq!(
                result["progress"]["game"]["state"]["profile"]["coins"],
                107.0
            );
            let (mut db, _) = open()?;
            assert_eq!(crate::game::process_pending_events(&mut db, 100)?.failed, 0);
            let frozen = crate::daily_goals::game_state(&db)?;
            assert_eq!(
                frozen["global_streak"]["global_streaks"]
                    .as_array()
                    .unwrap()
                    .len(),
                3
            );
            assert_eq!(frozen["global_streak"]["global_streaks"][1], "freeze");
            assert_eq!(
                frozen["project_game_state"]["stage:p:s"]["streaks"][1],
                "freeze"
            );
            assert_eq!(frozen["gamer"]["items"]["Предметы"]["Заморозка"], 0);
            assert_eq!(frozen["gamer"]["coins"], 107.0);
            drop(db);
            let same_day = record(41)?;
            assert_eq!(
                same_day["progress"]["game"]["result"]["progress_rewards"],
                json!([{"kind":"writing","coins":0.1,"experience":5.0}])
            );

            set_clock("2026-09-26T11:00:00")?;
            record(50)?;
            assert!(record(50)?["progress"].is_null());
            let (db, _) = open()?;
            let restarted = crate::daily_goals::game_state(&db)?;
            assert_eq!(
                restarted["global_streak"]["global_streak_status"],
                "Lose 3 Start"
            );
            assert_eq!(restarted["gamer"]["health"], 85.0);
            assert_eq!(restarted["gamer"]["coins"], 129.0);
            Ok(())
        });
        fs::remove_dir_all(root).unwrap();
        result.unwrap();
    }

    #[test]
    fn shared_project_sync_starts_one_streak_for_a_source_without_its_own_streak() {
        use serde_json::json;
        let root = tempfile::tempdir().unwrap();
        crate::with_test_sqlite_root(root.path(), || -> Result<(), String> {
            let (db, _) = open()?;
            crate::initialize_fresh_desktop_database(&db, root.path())?;
            let source = json!({"id":"s","name":"Source","status":"активен","unit":"symbols",
                "infinite":true,"total":0,"work_method":"sync","streak_enabled":false});
            let project = json!({"id":"p","name":"Общий проект","status":"активен","unit":"symbols",
                "infinite":true,"total":0,"streak_enabled":true,"stages_enabled":true,"stages":[source]});
            db.execute("INSERT INTO projects(id,name,infinite,unit,status,payload_json)
                VALUES('p','Общий проект',1,'symbols','активен',?1)", [project.to_string()]).unwrap();
            db.execute("INSERT INTO stages(id,project_id,name,infinite,unit,status,payload_json)
                VALUES('s','p','Source',1,'symbols','активен',?1)", [source.to_string()]).unwrap();
            db.execute_batch(r#"INSERT INTO project_order VALUES('p',0);
                INSERT INTO stage_order(stage_id,project_id,position) VALUES('s','p',0);
                INSERT INTO settings(key,value_json) VALUES('global_streak','true'),('game_mode','true'),
                    ('streak_mode','"activity"'),('streak_min_symbols','100');"#).unwrap();
            let path = root.path().join("Source.docx");
            let content = json!({"type":"doc","content":[{"type":"paragraph","content":[
                {"type":"text","text":"а".repeat(120)}]}]});
            fs::write(&path, build_docx(&content).unwrap()).unwrap();
            configure_sync(SyncConfigureCommand {
                project_id: "p".into(),
                stage_id: Some("s".into()),
                sync_type: "word".into(),
                path: path.to_string_lossy().into_owned(),
                item_id: None,
            })?;
            let sync = || run_sync(SyncScopeCommand { project_id:"p".into(),stage_id:Some("s".into()) });
            let result = sync()?.progress.unwrap();
            assert_eq!(result["entry"]["added_symbols"], 120.0);
            assert_eq!(result["project"]["activity_today"], 120.0);
            assert_eq!(result["project"]["shared_activity_streak"], true);
            assert_eq!(result["project"]["streak_length"], 1);
            assert_eq!(result["project"]["stages"][0]["streak_status"], "Off");
            assert!(!sync()?.changed);
            Ok(())
        }).unwrap();
    }

    #[test]
    fn word_equal_length_replacement_starts_a_streak_without_text_rewards() {
        use serde_json::json;
        let root = tempfile::tempdir().unwrap();
        crate::with_test_sqlite_root(root.path(), || -> Result<(), String> {
            let (mut db, _) = open()?;
            crate::initialize_fresh_desktop_database(&db, root.path())?;
            let project = json!({"id":"p","name":"Book","status":"активен","work_method":"sync",
                "unit":"symbols","total":3,"infinite":true,"streak_enabled":true});
            db.execute("INSERT INTO projects(id,name,infinite,unit,status,payload_json)
                VALUES('p','Book',1,'symbols','активен',?1)", [project.to_string()]).unwrap();
            db.execute_batch(r#"INSERT INTO project_order VALUES('p',0);
                INSERT INTO settings(key,value_json) VALUES('global_streak','true'),('game_mode','true'),
                    ('streak_mode','"activity"');"#).unwrap();
            let path = root.path().join("Book.docx");
            let write = |text:&str, bold:bool| {
                let mut run = json!({"type":"text","text":text});
                if bold { run["marks"] = json!([{"type":"bold"}]); }
                let content = json!({"type":"doc","content":[{"type":"paragraph","content":[run]}]});
                fs::write(&path,build_docx(&content).unwrap()).unwrap();
            };
            write("дом",false);
            configure_sync(SyncConfigureCommand {
                project_id: "p".into(),stage_id: None,sync_type:"word".into(),
                path:path.to_string_lossy().into_owned(),item_id:None,
            })?;
            let sync = || run_sync(SyncScopeCommand {project_id:"p".into(),stage_id:None});
            write("том",true);
            let progress = sync()?.progress.unwrap();
            assert_eq!(progress["entry"]["added_symbols"],0.0);
            assert_eq!(progress["entry"]["edited_symbols"],1);
            assert_eq!(progress["project"]["activity_today"],1.0);
            assert_eq!(progress["project"]["streak_length"],1);
            assert_eq!(progress["game"]["result"]["progress_rewards"],json!([
                {"kind":"local_streak_started","coins":50.0,"experience":0.0},
                {"kind":"global_streak_started","coins":50.0,"experience":0.0}
            ]));
            write("том",false);
            assert!(!sync()?.changed);
            assert!(!sync()?.changed);
            let snapshots = |connection: &rusqlite::Connection| {
                connection.query_row("SELECT COUNT(*) FROM document_metadata WHERE key GLOB 'progress_text_v1:*'",[],|r|r.get::<_,usize>(0)).unwrap()
            };
            assert_eq!(snapshots(&db),1);
            crate::project_repository::ProjectsRepository::new(&mut db).delete_project_with_notes("p").unwrap();
            assert_eq!(snapshots(&db),0);
            Ok(())
        }).unwrap();
    }

    #[test]
    fn batch_sync_ignores_retained_parent_binding_and_tracks_only_the_stage() {
        let root = tempfile::tempdir().unwrap();
        crate::with_test_sqlite_root(root.path(), || -> Result<(), String> {
            let source = root.path().join("Book.scriv");
            let item = source.join("Files/Data/CHAPTER");
            fs::create_dir_all(&item).unwrap();
            fs::write(source.join("Book.scrivx"),
                r#"<ScrivenerProject><Binder><BinderItem UUID="CHAPTER"><Title>Chapter</Title></BinderItem></Binder></ScrivenerProject>"#,
            ).unwrap();
            fs::write(item.join("content.rtf"), br"{\rtf1 Hello world}").unwrap();
            let (db, _) = open()?;
            crate::initialize_fresh_desktop_database(&db, root.path())?;
            let stage = serde_json::json!({"id":"s","name":"Chapter","status":"активен","unit":"symbols","goal":100,"total":0,"work_method":"sync"});
            let project = serde_json::json!({"id":"p","name":"Book","status":"активен","unit":"symbols","goal":100,"total":0,"work_method":"sync","stages":[stage]});
            db.execute("INSERT INTO projects(id,name,goal,infinite,unit,status,payload_json) VALUES('p','Book',100,0,'symbols','активен',?1)", [project.to_string()]).unwrap();
            db.execute("INSERT INTO stages(id,project_id,name,goal,infinite,unit,status,payload_json) VALUES('s','p','Chapter',100,0,'symbols','активен',?1)", [stage.to_string()]).unwrap();
            db.execute_batch("INSERT INTO project_order VALUES('p',0);
                INSERT INTO stage_order(stage_id,project_id,position) VALUES('s','p',0);
                INSERT INTO project_bindings(id,project_id,binding_type,external_path,source_id,payload_json)
                VALUES('old','p','scrivener','missing.scriv','OLD','{}');").unwrap();
            configure_sync(SyncConfigureCommand {
                project_id: "p".into(),
                stage_id: Some("s".into()),
                sync_type: "scrivener".into(),
                path: source.to_string_lossy().into_owned(),
                item_id: Some("CHAPTER".into()),
            })?;

            let batch = run_all_sync()?;
            assert_eq!((batch.checked, batch.changed, batch.failed), (1, 1, 0));
            assert_eq!(batch.items[0].stage_id.as_deref(), Some("s"));
            assert_eq!(batch.items[0].symbols, Some(11));
            // Cloud snapshots may use English status and store stages only in the stage table.
            db.execute_batch("UPDATE stages SET payload_json=json_set(payload_json,'$.status','active');
                UPDATE projects SET payload_json=json_set(payload_json,'$.stages',json('[]'));").unwrap();
            let repeat = run_project_syncs("p".into())?;
            assert_eq!((repeat.checked, repeat.changed, repeat.failed), (1, 0, 0));
            assert_eq!(repeat.items[0].stage_id.as_deref(), Some("s"));
            assert_eq!(db.query_row("SELECT count(*) FROM project_bindings WHERE id='old' AND content_hash IS NULL", [], |r|r.get::<_,i64>(0)).unwrap(), 1);
            fs::remove_file(item.join("content.rtf")).unwrap();
            let missing = run_all_sync()?;
            assert_eq!((missing.checked, missing.changed, missing.failed), (1, 0, 1));
            Ok(())
        }).unwrap();
    }

    #[test]
    fn migrated_scrivener_binding_opens_its_tree_and_synchronizes_once() {
        let root = new_document_root();
        let result = crate::with_test_sqlite_root(&root, || -> Result<(), String> {
            let source = root.join("Book.scriv");
            let item = source.join("Files/Data/CHAPTER");
            fs::create_dir_all(&item).map_err(|e| e.to_string())?;
            fs::write(source.join("Book.scrivx"),
                r#"<ScrivenerProject><Binder><BinderItem UUID="DRAFT"><Title>Draft</Title><Children><BinderItem UUID="CHAPTER"><Title>Chapter</Title></BinderItem></Children></BinderItem></Binder></ScrivenerProject>"#
            ).map_err(|e| e.to_string())?;
            fs::write(item.join("content.rtf"), br"{\rtf1 Hello world}")
                .map_err(|e| e.to_string())?;
            let path = source.to_string_lossy().into_owned();
            let tree = inspect_scrivener(ScrivenerInspectCommand { path: path.clone() })?;
            assert_eq!(tree[0].children[0].id, "CHAPTER");
            assert_eq!(tree[0].children[0].title, "Chapter");

            let (db, _) = open()?;
            crate::initialize_fresh_desktop_database(&db, &root)?;
            let project = serde_json::json!({"id":"book","name":"Book","status":"активен","unit":"symbols","goal":100,"total":0,"work_method":"sync"});
            db.execute("INSERT INTO projects(id,name,goal,infinite,unit,status,payload_json) VALUES('book','Book',100,0,'symbols','активен',?1)", [project.to_string()]).map_err(|e| e.to_string())?;
            db.execute("INSERT INTO project_order VALUES('book',0)", [])
                .map_err(|e| e.to_string())?;
            db.execute(
                "INSERT OR REPLACE INTO settings(key,value_json) VALUES('game_mode','true')",
                [],
            )
            .map_err(|e| e.to_string())?;
            db.execute("INSERT INTO project_bindings(id,project_id,binding_type,external_path,source_id,payload_json) VALUES('legacy','book','scrivener',?1,'CHAPTER','{}')", [&path]).map_err(|e| e.to_string())?;
            drop(db);

            let scope = || SyncScopeCommand {
                project_id: "book".into(),
                stage_id: None,
            };
            let summary = get_sync(scope())?;
            assert!(summary.configured);
            assert_eq!(summary.item_id.as_deref(), Some("CHAPTER"));

            let batch = run_project_syncs("book".into())?;
            assert_eq!((batch.checked, batch.changed, batch.failed), (1, 1, 0));
            assert_eq!(batch.items[0].symbols, Some(11));
            let game = &batch.items[0].progress.as_ref().unwrap()["game"];
            assert_eq!(game["ok"], serde_json::json!(true));
            assert!(game["state"]["profile"]["experience"].as_f64().unwrap() > 0.0);
            let history =
                crate::game::GameApplicationService::notifications().map_err(|e| e.to_string())?;
            let unread = history["unread"].as_array().unwrap();
            let notice = unread
                .iter()
                .find(|item| item["reward"]["kind"] == "writing")
                .unwrap();
            let notice_id = notice["id"].as_str().unwrap().to_owned();
            let (db, _) = open()?;
            db.execute(
                "UPDATE settings SET value_json='false' WHERE key='game_mode'",
                [],
            )
            .map_err(|e| e.to_string())?;
            drop(db);
            crate::game::GameApplicationService::mark_notification(notice_id.clone(), false)
                .map_err(|e| e.to_string())?;
            let repeat = run_sync(scope())?;
            assert!(!repeat.changed);
            assert!(repeat.sync.last_synced_at.is_some());
            let entry = batch.items[0].progress.as_ref().unwrap()["entry"]["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let (mut db, _) = open()?;
            db.execute(
                "UPDATE settings SET value_json='true' WHERE key='game_mode'",
                [],
            )
            .map_err(|e| e.to_string())?;
            crate::delete_progress_in_connection(&mut db, "book".into(), entry, None)?;
            db.execute(
                "UPDATE game_state SET payload_json=json_set(payload_json,
                '$.game.extensions.developer_clock',json(?1)) WHERE id=1",
                [
                    serde_json::json!({"datetime":"2040-01-03T12:00:00","enabled":true})
                        .to_string(),
                ],
            )
            .unwrap();
            drop(db);
            let restored = run_sync(scope())?;
            assert!(restored.changed);
            assert_eq!(restored.symbols, 11);
            let result = restored.progress.as_ref().unwrap();
            assert_eq!(
                result["entry"]["writing_day"],
                batch.items[0].progress.as_ref().unwrap()["entry"]["writing_day"]
            );
            assert_eq!(result["project"]["activity_today"], 0.0);
            assert!(result["game"].is_null());
            assert!(!run_sync(scope())?.changed);
            let history =
                crate::game::GameApplicationService::notifications().map_err(|e| e.to_string())?;
            assert!(history["unread"]
                .as_array()
                .unwrap()
                .iter()
                .all(|item| item["id"].as_str() != Some(&notice_id)));
            let archived = history["read"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["id"].as_str() == Some(&notice_id))
                .unwrap();
            assert_eq!(archived["reward"], notice["reward"]);
            fs::write(item.join("content.rtf"), br"{\rtf1 Hello \b world}").unwrap();
            assert!(!run_sync(scope())?.changed);
            fs::write(item.join("content.rtf"), br"{\rtf1 Hello \b Earth}").unwrap();
            let edit = run_sync(scope())?.progress.unwrap();
            assert_eq!(edit["entry"]["added_symbols"], 0.0);
            assert_eq!(edit["entry"]["edited_symbols"], 4);
            assert!(!run_sync(scope())?.changed);
            assert!(!remove_sync(scope())?.configured);
            let (db, _) = open()?;
            assert_eq!(
                db.query_row("SELECT COUNT(*) FROM progress_entries", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                2
            );
            Ok(())
        });
        fs::remove_dir_all(root).unwrap();
        result.unwrap();
    }

    #[test]
    fn linked_word_record_progress_survives_restart_and_repeat() {
        let root = new_document_root();
        let result = crate::with_test_sqlite_root(&root, || -> Result<(), String> {
            let (db, _) = open()?;
            db.execute("INSERT INTO projects(id,name,goal,infinite,unit,status,payload_json) VALUES('p','Book',100,0,'symbols','активен',?)", [serde_json::json!({"name":"Book","status":"активен","work_method":"app","unit":"symbols","goal":100,"total":0,"stages":[]}).to_string()]).map_err(|e| e.to_string())?;
            db.execute(
                "INSERT INTO project_order(project_id,position) VALUES('p',0)",
                [],
            )
            .map_err(|e| e.to_string())?;
            drop(db);
            let initial = serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Initial"}]}]});
            let edited = serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Edited manuscript"}]}]});
            save_document(DocumentSaveCommand {
                project_id: "p".into(),
                stage_id: None,
                content: initial.clone(),
                expected_heads: None,
            })?;
            let word = root.join("test.docx");
            fs::write(&word, build_docx(&initial)?).map_err(|e| e.to_string())?;
            bind_document_file(DocumentFileCommand {
                project_id: "p".into(),
                stage_id: None,
                path: word.to_string_lossy().into_owned(),
            })?;
            // Simulate a rejected append. Both editor content and binding
            // evidence must remain retryable after the transaction rolls back.
            let (db, _) = open()?;
            db.execute_batch("CREATE TRIGGER reject_progress BEFORE INSERT ON progress_entries BEGIN SELECT RAISE(ABORT,'reject progress'); END;").unwrap();
            let failed = record_document_progress(DocumentProgressCommand {
                project_id: "p".into(),
                stage_id: None,
                content: Some(edited.clone()),
                expected_heads: None,
            });
            assert!(failed.unwrap_err().contains("reject progress"));
            assert_eq!(document_row(&db, "p", None)?.unwrap()["content"], initial);
            db.execute_batch("DROP TRIGGER reject_progress;").unwrap();
            drop(db);
            let saved = save_document(DocumentSaveCommand {
                project_id: "p".into(),
                stage_id: None,
                content: edited.clone(),
                expected_heads: None,
            })?;
            let proposal = resolve_external_binding(ExternalDecisionCommand {
                project_id: "p".into(),
                stage_id: None,
                choice: "compare".into(),
            })?;
            assert_eq!(proposal["sync_state"], "external_proposal");
            let recorded = record_document_progress(DocumentProgressCommand {
                project_id: "p".into(),
                stage_id: None,
                content: Some(edited.clone()),
                expected_heads: Some(saved["expected_heads"].clone()),
            })?;
            assert!(recorded["progress"].is_object());
            let repeat = record_document_progress(DocumentProgressCommand {
                project_id: "p".into(),
                stage_id: None,
                content: Some(edited.clone()),
                expected_heads: Some(recorded["document"]["expected_heads"].clone()),
            })?;
            assert!(repeat["progress"].is_null());
            let reopened = get_document(DocumentScope {
                project_id: "p".into(),
                stage_id: None,
                expected_heads: None,
            })?;
            assert_eq!(reopened["sync_state"], "external_proposal");
            assert_eq!(
                reopened["last_external_hash"],
                proposal["last_external_hash"]
            );
            assert_eq!(reopened["content"], edited);
            assert_eq!(
                symbols(&parse_docx(&fs::read(&word).map_err(|e| e.to_string())?)?.0),
                symbols(&initial)
            );
            let db = rusqlite::Connection::open(root.join("nfprogress.db"))
                .map_err(|e| e.to_string())?;
            let count: i64 = db
                .query_row(
                    "SELECT COUNT(*) FROM progress_entries WHERE project_id='p'",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            assert_eq!(count, 1);
            drop(db);
            let proposal = resolve_external_binding(ExternalDecisionCommand {
                project_id: "p".into(),
                stage_id: None,
                choice: "compare".into(),
            })?;
            assert_eq!(proposal["sync_state"], "external_proposal");
            resolve_external_binding(ExternalDecisionCommand {
                project_id: "p".into(),
                stage_id: None,
                choice: "cloud".into(),
            })?;
            assert_eq!(
                symbols(&parse_docx(&fs::read(&word).map_err(|e| e.to_string())?)?.0),
                symbols(&edited)
            );
            fs::rename(&word, root.join("missing.docx")).map_err(|e| e.to_string())?;
            assert!(resolve_external_binding(ExternalDecisionCommand {
                project_id: "p".into(),
                stage_id: None,
                choice: "cloud".into()
            })
            .is_err());
            assert_eq!(
                get_document(DocumentScope {
                    project_id: "p".into(),
                    stage_id: None,
                    expected_heads: None
                })?["content"],
                edited
            );
            Ok(())
        });
        let _ = fs::remove_dir_all(&root);
        result.unwrap();
    }

    #[test]
    fn linked_word_self_write_is_immediately_reported_as_synced() {
        let root = new_document_root();
        let result = crate::with_test_sqlite_root(&root, || -> Result<(), String> {
            let (connection, _) = open()?;
            connection
                .execute(
                    "INSERT INTO projects(id,name,goal,infinite,unit,status,payload_json) VALUES('p1','Book',100,0,'symbols','активен',?)",
                    [serde_json::json!({"name":"Book","status":"активен","work_method":"app","stages":[]}).to_string()],
                )
                .map_err(|error| error.to_string())?;
            connection
                .execute(
                    "INSERT INTO project_order(project_id,position) VALUES('p1',0)",
                    [],
                )
                .map_err(|error| error.to_string())?;
            drop(connection);

            let path = root.join("linked.docx");
            fs::write(
                &path,
                build_docx(&serde_json::json!({"type":"doc","content":[{"type":"paragraph"}]}))?,
            )
            .map_err(|error| error.to_string())?;
            let content = serde_json::json!({
                "type": "doc",
                "content": [{
                    "type": "paragraph",
                    "attrs": {"lineHeight": "1.5"},
                    "content": [{"type": "text", "text": "before\tafter"}]
                }]
            });
            save_document(DocumentSaveCommand {
                project_id: "p1".into(),
                stage_id: None,
                content: content.clone(),
                expected_heads: None,
            })?;
            bind_document_file(DocumentFileCommand {
                project_id: "p1".into(),
                stage_id: None,
                path: path.to_string_lossy().into_owned(),
            })?;
            let written = resolve_external_binding(ExternalDecisionCommand {
                project_id: "p1".into(),
                stage_id: None,
                choice: "cloud".into(),
            })?;
            let external = read_external(DocumentScope {
                project_id: "p1".into(),
                stage_id: None,
                expected_heads: None,
            })?;

            assert_eq!(written["sync_state"], "synced");
            let written_hash = written["last_synced_hash"]
                .as_str()
                .ok_or_else(|| "Missing written hash".to_string())?
                .to_string();
            assert_eq!(external.state, "synced");
            assert!(external.content_base64.is_none());
            assert!(external.hash.is_none());

            fs::write(
                &path,
                build_docx(&serde_json::json!({
                    "type":"doc",
                    "content":[{"type":"paragraph","content":[{"type":"text","text":"External edit"}]}]
                }))?,
            )
            .map_err(|error| error.to_string())?;
            let changed = read_external(DocumentScope {
                project_id: "p1".into(),
                stage_id: None,
                expected_heads: None,
            })?;
            let observed_hash = changed
                .hash
                .clone()
                .ok_or_else(|| "Missing observed hash".to_string())?;
            assert_eq!(changed.state, "external_changed");
            assert!(changed.content_base64.is_some());

            let pending = get_document(DocumentScope {
                project_id: "p1".into(),
                stage_id: None,
                expected_heads: None,
            })?;
            assert_eq!(pending["last_external_hash"], observed_hash);
            assert_eq!(pending["last_synced_hash"], written_hash);

            let unsafe_overwrite = write_document_word_content("p1".into(), None, content.clone());
            assert!(unsafe_overwrite.is_err());

            let repeated = read_external(DocumentScope {
                project_id: "p1".into(),
                stage_id: None,
                expected_heads: None,
            })?;
            assert_eq!(repeated.state, "external_changed");
            assert!(repeated.content_base64.is_some());
            Ok(())
        });
        let _ = fs::remove_dir_all(&root);
        result.unwrap();
    }

    #[test]
    fn accepted_word_conflict_does_not_reappear_after_test_profile_restart() {
        let real_root = new_document_root();
        let test_root = real_root.join("test_data");
        fs::create_dir_all(&test_root).unwrap();

        let real_connection =
            crate::sqlite::open_database(&real_root.join("nfprogress.db")).unwrap();
        insert_app_project(&real_connection, "p1");
        real_connection.execute(
            "INSERT INTO documents(id,scope_key,project_id,title,content_json,content_format,revision,extensions_json) VALUES('real-document','p1:project','p1','Book',?1,'tiptap-json/v1',0,'{}')",
            [serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"real profile"}]}]}).to_string()],
        ).unwrap();
        drop(real_connection);

        let test_connection =
            crate::sqlite::open_database(&test_root.join("nfprogress.db")).unwrap();
        insert_app_project(&test_connection, "p1");
        drop(test_connection);
        let result = crate::with_test_sqlite_root(&test_root, || -> Result<(), String> {
            let initial = serde_json::json!({
                "type":"doc",
                "content":[{"type":"paragraph","content":[{"type":"text","text":"initial test"}]}]
            });
            let accepted = serde_json::json!({
                "type":"doc",
                "content":[{"type":"paragraph","content":[{"type":"text","text":"accepted test version"}]}]
            });
            let word_path = test_root.join("linked.docx");
            fs::write(&word_path, build_docx(&initial)?).map_err(|error| error.to_string())?;
            save_document(DocumentSaveCommand {
                project_id: "p1".into(),
                stage_id: None,
                content: initial.clone(),
                expected_heads: None,
            })?;
            bind_document_file(DocumentFileCommand {
                project_id: "p1".into(),
                stage_id: None,
                path: word_path.to_string_lossy().into_owned(),
            })?;
            resolve_external_binding(ExternalDecisionCommand {
                project_id: "p1".into(),
                stage_id: None,
                choice: "cloud".into(),
            })?;

            save_document(DocumentSaveCommand {
                project_id: "p1".into(),
                stage_id: None,
                content: serde_json::json!({
                    "type":"doc",
                    "content":[{"type":"paragraph","content":[{"type":"text","text":"local edit"}]}]
                }),
                expected_heads: None,
            })?;
            fs::write(&word_path, build_docx(&accepted)?).map_err(|error| error.to_string())?;
            let conflict = read_external(DocumentScope {
                project_id: "p1".into(),
                stage_id: None,
                expected_heads: None,
            })?;
            assert_eq!(conflict.state, "conflict");
            let accepted_hash = conflict
                .hash
                .ok_or_else(|| "Missing conflict hash".to_string())?;
            let resolved = accept_external(DocumentExternalAcceptCommand {
                project_id: "p1".into(),
                stage_id: None,
                content: accepted.clone(),
                source_hash: accepted_hash.clone(),
                expected_heads: None,
            })?;
            assert_eq!(resolved["content"], accepted);
            assert_eq!(resolved["last_synced_hash"], accepted_hash);

            // A normal next startup has no transfer request and must open the
            // existing test SQLite profile without rebuilding it from real.
            crate::profile_transfer::process_pending(&test_root)?;
            crate::prepare_startup_storage(&test_root)?;

            let reopened = get_document(DocumentScope {
                project_id: "p1".into(),
                stage_id: None,
                expected_heads: None,
            })?;
            assert_eq!(reopened["content"], accepted);
            assert_eq!(reopened["last_synced_hash"], accepted_hash);
            assert_eq!(reopened["sync_state"], "synced");
            let unchanged_word = read_external(DocumentScope {
                project_id: "p1".into(),
                stage_id: None,
                expected_heads: None,
            })?;
            assert_eq!(unchanged_word.state, "synced");
            assert!(unchanged_word.hash.is_none());

            let real_content: String = rusqlite::Connection::open(real_root.join("nfprogress.db"))
                .map_err(|error| error.to_string())?
                .query_row(
                    "SELECT content_json FROM documents WHERE id='real-document'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())?;
            assert!(real_content.contains("real profile"));
            Ok(())
        });
        let _ = fs::remove_dir_all(&real_root);
        result.unwrap();
    }

    #[test]
    fn document_reads_allow_the_limit_and_stop_at_the_first_extra_byte() {
        let mut source = Cursor::new(b"12345678");
        assert_eq!(
            read_bounded(&mut source, 4, "read", "limit").unwrap_err(),
            "limit"
        );
        assert_eq!(source.position(), 5);
        assert_eq!(
            read_bounded(&b"1234"[..], 4, "read", "limit").unwrap(),
            b"1234"
        );
        assert_eq!(read_bounded(&b"12"[..], 4, "read", "limit").unwrap(), b"12");
    }

    #[test]
    fn docx_archive_rejects_drive_prefixes_on_every_platform() {
        assert!(unsafe_zip_name("C:/word/document.xml"));
        assert!(unsafe_zip_name("c:document.xml"));
        assert!(!unsafe_zip_name("word/document.xml"));
    }

    #[cfg(unix)]
    #[test]
    fn scrivener_requires_regular_package_directories_and_rtf_files() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let item = root.join("Files/Data/CHAPTER");
        fs::create_dir_all(&item).unwrap();
        let original = item.join("draft.txt");
        fs::write(&original, b"draft").unwrap();
        symlink(&original, item.join("content.rtf")).unwrap();
        let unsafe_link = "Проект Scrivener содержит небезопасную ссылку.";
        assert_eq!(
            read_scrivener_item(root, "CHAPTER").unwrap_err(),
            unsafe_link
        );

        fs::rename(&original, item.join("content.rtf")).unwrap();
        assert_eq!(read_scrivener_item(root, "CHAPTER").unwrap(), b"draft");
        let package = root.join("Book.scriv");
        fs::create_dir(&package).unwrap();
        symlink(root.join("Files"), package.join("Files")).unwrap();
        assert_eq!(
            read_scrivener_item(&package, "CHAPTER").unwrap_err(),
            unsafe_link
        );
    }

    #[test]
    fn docx_archive_rejects_symbolic_links() {
        let mut archive = zip::ZipWriter::new(Cursor::new(Vec::new()));
        archive
            .add_symlink(
                "word/document.xml",
                "other.xml",
                SimpleFileOptions::default(),
            )
            .unwrap();
        let bytes = archive.finish().unwrap().into_inner();
        assert!(zip_safety(&bytes).is_err());
    }

    #[test]
    fn docx_archive_rejects_traversal_entry() {
        let mut output = Cursor::new(Vec::new());
        let mut archive = zip::ZipWriter::new(&mut output);
        archive
            .start_file("../document.xml", SimpleFileOptions::default())
            .unwrap();
        archive.write_all(b"bad").unwrap();
        archive.finish().unwrap();
        assert!(zip_safety(&output.into_inner()).is_err());
    }

    #[test]
    fn rtf_counter_ignores_control_words() {
        assert_eq!(count_rtf_symbols(br"{\rtf1\ansi Hello \b world}"), 11);
        assert_eq!(count_rtf_symbols(br"{\rtf1{\fonttbl{\f0 Arial;}}{\colortbl;\red255;} {\*\expandedcolortbl metadata}\uc1 \u1090?\u1077?\u1089?\u1090?}"), 5);
        assert_eq!(
            count_rtf_symbols(br"{\rtf1{\fonttbl{\f0 Arial;}}\uc1 \u1090?\u1077?\u1089?\u1090?}"),
            4
        );
        assert_eq!(count_rtf_symbols(br"{\rtf1 \uc1 \u-10179?\u-8704?}"), 1);
    }

    #[test]
    fn legacy_documents_migration_is_idempotent_and_sqlite_wins() {
        let root = new_document_root();
        fs::write(
            root.join("documents.json"),
            serde_json::json!({
                "p1:project": {
                    "id": "legacy-document",
                    "project_id": "p1",
                    "content": {"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"old"}]}]},
                    "legacy_flag": true
                }
            })
            .to_string(),
        )
        .unwrap();
        let mut connection = rusqlite::Connection::open_in_memory().unwrap();
        crate::sqlite::apply_migrations(&connection).unwrap();
        connection
            .execute(
                "INSERT INTO projects(id,name,goal,infinite,unit,status,payload_json) VALUES('p1','Book',100,0,'symbols','активен',?)",
                [serde_json::json!({"name":"Book","status":"активен","work_method":"app","stages":[]}).to_string()],
            )
            .unwrap();
        migrate_legacy_documents(&mut connection, &root).unwrap();
        connection
            .execute(
                "UPDATE documents SET content_json=? WHERE id='legacy-document'",
                [serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"new"}]}]}).to_string()],
            )
            .unwrap();
        fs::write(
            root.join("documents.json"),
            serde_json::json!({"p1:project":{"project_id":"p1","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"stale"}]}]}}}).to_string(),
        )
        .unwrap();
        migrate_legacy_documents(&mut connection, &root).unwrap();
        assert_eq!(
            connection
                .query_row("SELECT COUNT(*) FROM documents", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(connection.query_row("SELECT content_json FROM documents WHERE id='legacy-document'", [], |row| row.get::<_, String>(0)).unwrap(), serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"new"}]}]}).to_string());
        assert_eq!(connection.query_row("SELECT json_extract(extensions_json,'$.legacy_flag') FROM documents WHERE id='legacy-document'", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
        let _ = fs::remove_dir_all(root);
    }
}

fn normalize_total(symbols: f64, unit: &str) -> Result<f64, String> {
    let factor = match unit {
        "symbols" => 1.0,
        "A4" => 1800.0,
        "author_list" => 40000.0,
        "ficbook_pages" => 4500.0,
        _ => return Err("Неизвестная единица прогресса.".to_string()),
    };
    let value = symbols / factor;
    Ok(if unit == "author_list" {
        value
    } else {
        value.ceil()
    })
}

fn record_sync_progress(
    connection: &mut rusqlite::Connection,
    project_id: &str,
    stage_id: Option<&str>,
    total: f64,
    source_hash: &str,
    created_at: &str,
    proposal: Option<&Value>,
    text: &str,
) -> Result<
    (
        Value,
        Value,
        Result<Option<crate::game::GameCommandResponse>, String>,
    ),
    String,
> {
    record_document_or_sync_progress(
        connection,
        project_id,
        stage_id,
        total,
        source_hash,
        created_at,
        proposal,
        None,
        text,
    )
}

fn record_document_or_sync_progress(
    connection: &mut rusqlite::Connection,
    project_id: &str,
    stage_id: Option<&str>,
    total: f64,
    source_hash: &str,
    created_at: &str,
    proposal: Option<&Value>,
    legacy_binding_id: Option<&str>,
    text: &str,
) -> Result<
    (
        Value,
        Value,
        Result<Option<crate::game::GameCommandResponse>, String>,
    ),
    String,
> {
    let mut tx = connection
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let (entry, feedback) = record_progress_in_transaction(
        &mut tx,
        project_id,
        stage_id,
        total,
        source_hash,
        created_at,
        proposal,
        ProgressSource::External {
            text,
            legacy_binding_id,
        },
    )?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok((
        crate::project_payload(connection, project_id)?,
        entry,
        feedback,
    ))
}

enum ProgressSource<'a> {
    Editor {
        revision: i64,
        edited: u64,
    },
    External {
        text: &'a str,
        legacy_binding_id: Option<&'a str>,
    },
}

fn record_progress_in_transaction(
    tx: &mut rusqlite::Transaction<'_>,
    project_id: &str,
    stage_id: Option<&str>,
    total: f64,
    source_hash: &str,
    created_at: &str,
    proposal: Option<&Value>,
    source: ProgressSource<'_>,
) -> Result<
    (
        Value,
        Result<Option<crate::game::GameCommandResponse>, String>,
    ),
    String,
> {
    if let Some(proposal) = proposal {
        external_reattach::assert_progress_proposal(tx, project_id, stage_id, proposal)?;
    }
    let document_id = document_id_for_scope(tx, project_id, stage_id)?;
    let local_progress = proposal.is_none() && crate::daily_goals::local_project(tx, project_id)?;
    let editor = matches!(source, ProgressSource::Editor { .. });
    let legacy_binding_id = match source {
        ProgressSource::External {
            legacy_binding_id, ..
        } => legacy_binding_id,
        ProgressSource::Editor { .. } => None,
    };
    if let ProgressSource::Editor { revision, .. } = source {
        let current: i64 = tx
            .query_row(
                "SELECT revision FROM documents WHERE id=?1",
                [&document_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if revision != current {
            return Err("Не удалось сохранить".to_string());
        }
    }
    let (last, binding_type): (Option<String>, Option<String>) = if let Some(id) = legacy_binding_id
    {
        tx.query_row(
            "SELECT content_hash,binding_type FROM project_bindings WHERE id=?1 AND project_id=?2 AND stage_id IS ?3",
            params![id, project_id, stage_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).map_err(|_| "sync_source_stale")?
    } else {
        tx.query_row(
            "SELECT last_external_hash,binding_type FROM document_bindings WHERE document_id=?",
            [document_id.as_str()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or_default()
    };
    // Compare a local Scrivener source with the recorded total. The same
    // file can restore that total after the user deletes a progress entry.
    let standalone_scrivener =
        local_progress && !editor && binding_type.as_deref() == Some("scrivener");
    // Editor progress does not verify Word bytes. Never use a document
    // revision as an external file hash or dismiss a pending comparison.
    if !editor
        && !standalone_scrivener
        && proposal.is_none()
        && last.as_deref() == Some(source_hash)
    {
        if let ProgressSource::External { text, .. } = source {
            let key = comparison_key(&document_id, false);
            if previous_text(tx, &key)?.is_none() {
                set_comparison(tx, &key, text)?;
            }
        }
        return Ok((Value::Null, Ok(None)));
    }
    let (entity_id, payload, _) = project_entity(tx, project_id, stage_id)?;
    let previous = payload.get("total").and_then(Value::as_f64).unwrap_or(0.0);
    let unit = payload
        .get("unit")
        .and_then(Value::as_str)
        .unwrap_or("symbols");
    let factor = match unit {
        "symbols" => 1.0,
        "A4" => 1800.0,
        "author_list" => 40000.0,
        "ficbook_pages" => 4500.0,
        _ => return Err("Неизвестная единица прогресса.".to_string()),
    };
    let delta = (total - previous) * factor;
    let edited = match source {
        ProgressSource::Editor { edited, .. } => {
            clear_comparison(tx, &document_id, true)?;
            edited
        }
        ProgressSource::External { text, .. } => {
            let key = comparison_key(&document_id, false);
            let old_text = previous_text(tx, &key)?;
            if old_text.as_deref() != Some(text) {
                set_comparison(tx, &key, text)?;
            }
            old_text
                .as_deref()
                .map_or(0, |old| changed_symbols(old, text))
        }
    };
    if delta.abs() < 0.009 && edited == 0 {
        if let Some(id) = legacy_binding_id {
            update_legacy_sync_hash(tx, id, source_hash)?;
        } else if proposal.is_none() && !editor {
            tx.execute("UPDATE document_bindings SET last_external_hash=?,last_synced_hash=?,last_synced_at=?,sync_state='synced',expected_external_hash=? WHERE document_id=?",params![source_hash,source_hash,now(),source_hash,document_id]).map_err(|e|e.to_string())?;
        }
        return Ok((Value::Null, Ok(None)));
    }
    let entry_id = crate::new_note_id()?;
    let goal = payload.get("goal").and_then(Value::as_f64).unwrap_or(0.0);
    let goal_symbols = goal * factor;
    let added_progress = if goal_symbols <= 0.0 {
        0.0
    } else {
        delta / goal_symbols * 100.0
    };
    let mut entry = serde_json::json!({"id":entry_id,"new_total":total,"new_total_symbols":total*factor,"added":total-previous,"added_symbols":delta,"added_progress":added_progress,"created_at":created_at});
    if edited as f64 > delta.abs() + 1e-9 {
        entry["edited_symbols"] = serde_json::json!(edited);
    }
    let event_id = format!("sync-progress:{document_id}:{source_hash}");
    // Restoring an unchanged file after deleting its progress entry is not
    // another day's writing. Keep the original day even across a restart.
    let restored = standalone_scrivener && last.as_deref() == Some(source_hash);
    let mut day = local_progress
        .then(|| crate::streaks::logical_writing_day_at(tx, created_at))
        .transpose()?;
    if restored {
        let original: Option<String> = tx
            .query_row(
                "SELECT COALESCE(json_extract(context_json,'$.writing_day'),
                date(substr(created_at,1,19),'localtime','-'||?2))
             FROM domain_events WHERE event_id=?1 AND event_type='ProgressAdded'",
                params![event_id, crate::streaks::start_day_time(tx)],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .flatten();
        if original.is_some() {
            day = original;
        }
    }
    if let Some(day) = &day {
        entry["writing_day"] = serde_json::json!(day);
    }
    let mut next = payload.clone();
    let mut entries = next
        .get("progress_entries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    entries.push(entry.clone());
    next["progress_entries"] = Value::Array(entries);
    next["total"] = total.into();
    if local_progress {
        next["progress"] = serde_json::json!(if goal > 0.0 {
            total / goal * 100.0
        } else {
            0.0
        });
        next["remaining"] = if goal > 0.0 {
            serde_json::json!((goal - total).max(0.0))
        } else {
            Value::Null
        };
    }
    next["updated_at"] = created_at.into();

    let table = if stage_id.is_some() {
        "stages"
    } else {
        "projects"
    };
    let heads = crate::progress_sync::local_heads(tx, project_id, stage_id)?;
    let handled = crate::progress_sync::normal(
        tx,
        project_id,
        stage_id,
        &entry,
        heads.as_deref(),
        created_at,
    )?;
    if !handled {
        tx.execute("INSERT INTO progress_entries(id,project_id,stage_id,created_at,added_symbols,added_progress,payload_json) VALUES(?,?,?,?,?,?,?)",params![entry_id,project_id,stage_id,created_at,delta,added_progress,entry.to_string()]).map_err(|e|e.to_string())?;
        let pos: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(position),-1)+1 FROM progress_order",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO progress_order(entry_id,position) VALUES(?,?)",
            params![entry_id, pos],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            &format!("UPDATE {table} SET updated_at=?,payload_json=? WHERE id=?"),
            params![created_at, next.to_string(), entity_id],
        )
        .map_err(|e| e.to_string())?;
        if stage_id.is_some() {
            crate::refresh_project_totals_in_transaction(tx, project_id)?
        }
    }
    if !restored {
        let mut context = serde_json::json!({"source":"trusted_document_sync","version":1,
            "key":format!("document:{}:{}",project_id,stage_id.unwrap_or("project")),
            "writing_day":day});
        if handled && stage_id.is_some() {
            crate::game_writer::pin_stage_progress(tx, project_id, &mut context)?;
        }
        tx.execute("INSERT OR IGNORE INTO domain_events(event_id,event_type,project_id,stage_id,progress_id,delta_symbols,context_json,created_at) VALUES(?,'ProgressAdded',?,?,?,?,?,?)",params![event_id,project_id,stage_id,entry_id,delta,context.to_string(),created_at]).map_err(|e|e.to_string())?;
    }
    let feedback = if let Some(day) = day.filter(|_| !handled && !restored) {
        let rewards = crate::daily_goals::record_from_storage(
            tx, project_id, stage_id, &day, created_at, delta,
        )?;
        crate::game::settle_local_progress(tx, &event_id, project_id, delta, rewards)
    } else {
        Ok(None)
    };
    if let Some(id) = legacy_binding_id {
        update_legacy_sync_hash(tx, id, source_hash)?;
    } else if proposal.is_none() && !editor {
        tx.execute("UPDATE document_bindings SET last_external_hash=?,last_synced_at=?,last_synced_revision=(SELECT revision FROM documents WHERE id=?),sync_state='synced',expected_external_hash=? WHERE document_id=?",params![source_hash,now(),document_id,source_hash,document_id]).map_err(|e|e.to_string())?;
    }
    Ok((entry, feedback))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExternalDecisionCommand {
    pub project_id: String,
    pub stage_id: Option<String>,
    pub choice: String,
}
pub fn resolve_external_binding(command: ExternalDecisionCommand) -> Result<Value, String> {
    let mut db = open()?.0;
    validate_scope(&db, &command.project_id, command.stage_id.as_deref())?;
    external_reattach::resolve(
        &mut db,
        &command.project_id,
        command.stage_id.as_deref(),
        &command.choice,
    )
}
pub fn poll_external_binding(scope: DocumentScope) -> Result<Value, String> {
    let mut db = open()?.0;
    validate_scope(&db, &scope.project_id, scope.stage_id.as_deref())?;
    external_reattach::poll(&mut db, &scope.project_id, scope.stage_id.as_deref())
}

pub fn confirm_external_progress(command: SyncScopeCommand) -> Result<SyncRunResult, String> {
    let mut db = open()?.0;
    validate_sync_scope(&db, &command.project_id, command.stage_id.as_deref())?;
    external_reattach::progress_proposal(
        &mut db,
        &command.project_id,
        command.stage_id.as_deref(),
        true,
    )
}

pub fn refresh_external_progress(command: SyncScopeCommand) -> Result<SyncRunResult, String> {
    let mut db = open()?.0;
    validate_sync_scope(&db, &command.project_id, command.stage_id.as_deref())?;
    if !external_reattach::connected(&db, &command.project_id)? {
        drop(db);
        return run_sync(command);
    }
    let id =
        external_reattach::project_binding_id(&command.project_id, command.stage_id.as_deref());
    let raw: String = db
        .query_row(
            "SELECT payload_json FROM project_bindings WHERE id=?1",
            [&id],
            |r| r.get(0),
        )
        .map_err(|_| "external_reattach_required")?;
    let mut local: Value = serde_json::from_str(&raw).map_err(|_| "external_invalid_evidence")?;
    local
        .as_object_mut()
        .ok_or("external_invalid_evidence")?
        .remove("progress_reattach_v1");
    db.execute(
        "UPDATE project_bindings SET payload_json=?1 WHERE id=?2",
        params![local.to_string(), id],
    )
    .map_err(|e| e.to_string())?;
    external_reattach::progress_proposal(
        &mut db,
        &command.project_id,
        command.stage_id.as_deref(),
        false,
    )
}
