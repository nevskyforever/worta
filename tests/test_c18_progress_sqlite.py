"""Preserve all populated tables during the progress migration."""
import sqlite3

from nfprogress.core.sqlite.schema import CURRENT_SCHEMA_VERSION, apply_migrations


def test_progress_populated35_preserves_all_tables(tmp_path, monkeypatch):
    import nfprogress.core.sqlite.schema as schema
    path = tmp_path / 'upgrade.db'
    db = sqlite3.connect(path)
    with monkeypatch.context() as patch:
        patch.setattr(schema, 'CURRENT_SCHEMA_VERSION', 35)
        assert apply_migrations(db) == 35
    db.execute("INSERT INTO projects(id,name,infinite,unit,status,payload_json) VALUES('P','Local',1,'symbols','active','{\"mindmap\":{\"nodeData\":{\"id\":\"root\",\"topic\":\"retained\",\"children\":[]}}}')")
    db.execute("INSERT INTO project_order VALUES('P',0)")
    db.execute("INSERT INTO stages(id,project_id,name,infinite,unit,status,payload_json) VALUES('S','P','Stage',1,'symbols','active','{}')")
    db.execute("INSERT INTO stage_order VALUES('S','P',0)")
    db.execute("INSERT INTO notes VALUES('N','P','S','now','{\"source_type\":\"mindmap\",\"metadata\":{\"extension\":\"retained\"}}')")
    db.execute("INSERT INTO documents(id,scope_key,project_id,stage_id,title,content_json,content_format,revision,extensions_json) VALUES('D','P:S','P','S','Retained document','{}','legacy-custom',4,'{\"legacy_flag\":true}')")
    db.execute("INSERT INTO document_bindings(id,document_id,binding_type,external_path,payload_json) VALUES('B','D','word','/local/private.docx','{\"binding\":true}')")
    db.execute("INSERT INTO document_migration_orphans VALUES('O','{\"unowned\":true}','retained evidence')")
    db.execute("INSERT INTO document_metadata VALUES('documents_json_migration','{\"status\":\"incomplete\"}')")
    db.execute("INSERT INTO cloud_sync_state(account_id,device_id,created_at,updated_at) VALUES('a','123e4567-e89b-42d3-a456-426614174001','now','now')")
    tables = [row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name!='schema_info'")]
    before = {table: db.execute(f'SELECT * FROM "{table}"').fetchall() for table in tables}
    db.commit()
    assert apply_migrations(db) == CURRENT_SCHEMA_VERSION
    for table, rows in before.items():
        assert db.execute(f'SELECT * FROM "{table}"').fetchall() == rows
    db.close()
    db = sqlite3.connect(path)
    assert apply_migrations(db) == CURRENT_SCHEMA_VERSION
    for table, rows in before.items():
        assert db.execute(f'SELECT * FROM "{table}"').fetchall() == rows
    db.close()
