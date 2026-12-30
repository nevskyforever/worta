from __future__ import annotations

import json
import sqlite3
from contextlib import closing

import pytest

from nfprogress.core.sqlite.connection import configure_application_metadata
from nfprogress.core.sqlite.schema import (
    CURRENT_SCHEMA_VERSION,
    MIGRATIONS_DIR,
    apply_migrations,
)


UUID_1 = '123e4567-e89b-42d3-a456-426614174000'
UUID_2 = '123e4567-e89b-42d3-a456-426614174001'
UUID_3 = '123e4567-e89b-42d3-a456-426614174002'
UUID_4 = '123e4567-e89b-42d3-a456-426614174003'
UUID_5 = '123e4567-e89b-42d3-a456-426614174004'
UUID_6 = '123e4567-e89b-42d3-a456-426614174005'
UUID_7 = '123e4567-e89b-42d3-a456-426614174006'
UUID_8 = '123e4567-e89b-42d3-a456-426614174007'


def _create_v8_database() -> sqlite3.Connection:
    connection = sqlite3.connect(':memory:')
    for version in range(1, 9):
        filenames = {
            1: '001_initial.sql', 2: '002_storage_ownership.sql',
            3: '003_project_order.sql', 4: '004_projects_authority.sql',
            5: '005_game_authority.sql', 6: '006_documents_authority.sql',
            7: '007_application_metadata.sql', 8: '008_cloud_sync_protocol.sql',
        }
        connection.executescript((MIGRATIONS_DIR / filenames[version]).read_text())
    connection.execute('CREATE TABLE schema_info(schema_version INTEGER NOT NULL)')
    connection.execute('INSERT INTO schema_info VALUES(8)')
    return connection


def _create_v9_database() -> sqlite3.Connection:
    connection = _create_v8_database()
    connection.executescript(
        (MIGRATIONS_DIR / '009_encrypted_sync_substrate.sql').read_text()
    )
    connection.execute('UPDATE schema_info SET schema_version=9')
    return connection


def _insert_inbox(connection: sqlite3.Connection, *, account: str = 'account',
                  event_id: str = UUID_1, sequence: int = 1,
                  operation: str = 'upsert', deleted_at: str | None = None,
                  state: str = 'received') -> None:
    connection.execute("""INSERT INTO cloud_sync_inbox(
        account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,
        operation,sync_revision,updated_at,deleted_at,state,received_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
        account, event_id, sequence, UUID_2, 'project', 'entity', 'note', operation,
        1, '2026-09-21T00:00:00Z', deleted_at, state, '2026-09-21T00:00:00Z',
    ))


@pytest.mark.parametrize('version', range(CURRENT_SCHEMA_VERSION))
def test_c18_every_prefix_upgrade_and_reopen(version, tmp_path):
    """Upgrade each file-backed prefix once across C18, then repeat and reopen."""
    path = tmp_path / 'upgrade.db'
    empty_tables = (
        'projects', 'cloud_sync_stage_candidates', 'cloud_sync_account_inbox', 'cloud_catalog_events',
        'cloud_content_note_receipts', 'cloud_map_events', 'cloud_document_events',
        'cloud_progress_events', 'cloud_game_rewards', 'cloud_cover_intents', 'quick_notes',
    )

    def check_upgrade(connection):
        assert apply_migrations(connection) == CURRENT_SCHEMA_VERSION
        assert connection.execute('SELECT schema_version FROM schema_info').fetchall() == [(CURRENT_SCHEMA_VERSION,)]
        assert connection.execute('PRAGMA foreign_key_check').fetchall() == []
        account_columns = {row[1] for row in connection.execute('PRAGMA table_info(cloud_sync_account_inbox)')}
        assert 'canonical_user_id' in account_columns and 'project_id' not in account_columns
        for table, rows in before.items():
            assert connection.execute(f'SELECT * FROM "{table}"').fetchall() == rows, table
        for table in empty_tables:
            assert connection.execute(f'SELECT count(*) FROM "{table}"').fetchone() == (0,), table

    with closing(sqlite3.connect(path)) as db:
        db.execute('PRAGMA foreign_keys=ON')
        db.create_function('note_sync_remote_apply_authorized', 1, lambda _: 0)
        db.execute("""CREATE TABLE domain_events(
            event_id TEXT PRIMARY KEY, event_type TEXT NOT NULL, project_id TEXT NOT NULL,
            stage_id TEXT, progress_id TEXT, effective_date TEXT, delta_symbols REAL,
            context_json TEXT NOT NULL, created_at TEXT NOT NULL, processed_at TEXT,
            consumer TEXT NOT NULL DEFAULT 'game', version INTEGER NOT NULL DEFAULT 1
        )""")
        for migration in sorted(MIGRATIONS_DIR.glob('*.sql'))[:version]:
            db.executescript(migration.read_text(encoding='utf-8'))
        db.execute('CREATE TABLE schema_info(schema_version INTEGER NOT NULL)')
        db.execute('INSERT INTO schema_info VALUES(?)', (version,))
        db.commit()
        existing = db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name!='schema_info'")
        before = {name: db.execute(f'SELECT * FROM "{name}"').fetchall() for (name,) in existing}
        check_upgrade(db)
        # Re-running on the same connection also covers connection-local state.
        check_upgrade(db)
    with closing(sqlite3.connect(path)) as reopened:
        check_upgrade(reopened)


def test_quick_notes_upgrade_preserves_notes_and_refuses_downgrade(tmp_path, monkeypatch):
    from nfprogress.core.sqlite import schema

    path = tmp_path / 'notes.db'
    with closing(sqlite3.connect(path)) as db:
        with monkeypatch.context() as old:
            old.setattr(schema, 'CURRENT_SCHEMA_VERSION', 38)
            assert apply_migrations(db) == 38
        db.execute("INSERT INTO projects(id,name,infinite,unit,status,payload_json) VALUES('P','Book',1,'symbols','active','{}')")
        db.execute("INSERT INTO project_order VALUES('P',0)")
        prior = ('N', 'P', None, 'now', '{"content":"Сцена"}')
        db.execute('INSERT INTO notes VALUES(?,?,?,?,?)', prior)
        db.commit()
        # A failed CREATE TRIGGER must roll back both the table and the version.
        db.execute('CREATE TRIGGER quick_notes_immutable BEFORE UPDATE ON settings BEGIN SELECT 1; END')
        with pytest.raises(sqlite3.OperationalError, match='already exists'):
            apply_migrations(db)
        assert db.execute('SELECT schema_version FROM schema_info').fetchone() == (38,)
        assert not db.execute("SELECT name FROM sqlite_master WHERE name='quick_notes'").fetchall()
        db.execute('DROP TRIGGER quick_notes_immutable')
        assert apply_migrations(db) == CURRENT_SCHEMA_VERSION
        note = (UUID_1, '  Идея\n📖', '2026-12-29T08:13:46.123Z')
        db.execute('INSERT INTO quick_notes VALUES(?,?,?)', note)
        db.commit()
        with pytest.raises(sqlite3.IntegrityError, match='immutable quick note'):
            db.execute("UPDATE quick_notes SET content='other'")
        db.rollback()
    with closing(sqlite3.connect(path)) as db:
        with monkeypatch.context() as old:
            old.setattr(schema, 'CURRENT_SCHEMA_VERSION', 38)
            with pytest.raises(RuntimeError, match='unsupported future SQLite schema'):
                apply_migrations(db)
        assert apply_migrations(db) == CURRENT_SCHEMA_VERSION
        assert db.execute('SELECT * FROM notes').fetchall() == [prior]
        assert db.execute('SELECT * FROM quick_notes').fetchall() == [note]
        assert db.execute('SELECT * FROM cloud_sync_outbox').fetchall() == []


def test_c17_upgrade_from_v16_preserves_existing_inbox_rows():
    connection = sqlite3.connect(':memory:')
    migration_files = sorted(MIGRATIONS_DIR.glob('*.sql'))[:16]
    assert migration_files[-1].name == '016_cloud_project_bootstrap.sql'
    for migration in migration_files:
        connection.executescript(migration.read_text(encoding='utf-8'))
    connection.execute('CREATE TABLE schema_info(schema_version INTEGER NOT NULL)')
    connection.execute('INSERT INTO schema_info VALUES(16)')
    _insert_inbox(connection)

    assert apply_migrations(connection) == CURRENT_SCHEMA_VERSION
    assert connection.execute(
        'SELECT event_id,state,conflict_group_id,conflict_preserved_at '
        'FROM cloud_sync_inbox'
    ).fetchone() == (UUID_1, 'received', None, None)
    assert connection.execute(
        "SELECT count(*) FROM sqlite_master WHERE type='table' "
        "AND name LIKE 'cloud_sync_note_conflict_%'"
    ).fetchone()[0] == 3


def test_c17_upgrade_from_v21_preserves_conflict_inbox_and_foreign_keys():
    connection = sqlite3.connect(':memory:')
    connection.execute('PRAGMA foreign_keys = ON')
    migration_files = sorted(MIGRATIONS_DIR.glob('*.sql'))[:21]
    assert migration_files[-1].name == '021_note_sync_resolution_upload_receipts.sql'
    for migration in migration_files:
        connection.executescript(migration.read_text(encoding='utf-8'))
    connection.execute('CREATE TABLE schema_info(schema_version INTEGER NOT NULL)')
    connection.execute('INSERT INTO schema_info VALUES(21)')
    connection.execute("""INSERT INTO cloud_sync_note_conflict_groups(
        group_id,account_id,project_id,entity_id,entity_type,common_parent_event_id,
        tip_revision,generation,lifecycle,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)""", (
        UUID_4, 'account', 'project', 'entity', 'note', UUID_2,
        2, 1, 'open', 'now', 'now',
    ))
    connection.execute("""INSERT INTO cloud_sync_inbox(
        account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,
        operation,sync_revision,updated_at,deleted_at,state,received_at,
        conflict_group_id,conflict_preserved_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
        'account', UUID_1, 1, UUID_2, 'project', 'entity', 'note', 'upsert', 2,
        '2026-09-21T00:00:00Z', None, 'conflict_preserved',
        '2026-09-21T00:00:00Z', UUID_4, '2026-09-21T00:00:01Z',
    ))
    connection.commit()

    assert apply_migrations(connection) == CURRENT_SCHEMA_VERSION
    assert connection.execute("""SELECT event_id,server_sequence,state,
        conflict_group_id,conflict_preserved_at FROM cloud_sync_inbox""").fetchone() == (
        UUID_1, 1, 'conflict_preserved', UUID_4, '2026-09-21T00:00:01Z',
    )
    assert connection.execute('PRAGMA foreign_key_check').fetchall() == []
    assert connection.execute(
        "SELECT count(*) FROM sqlite_master WHERE sql LIKE '%cloud_sync_inbox_v21%'"
    ).fetchone()[0] == 0
    assert apply_migrations(connection) == CURRENT_SCHEMA_VERSION


def test_c15_sqlite_sync_substrate_fresh_schema_is_metadata_only():
    connection = sqlite3.connect(':memory:')
    connection.execute("""CREATE TABLE domain_events (
        event_id TEXT PRIMARY KEY, event_type TEXT NOT NULL, project_id TEXT NOT NULL,
        stage_id TEXT, progress_id TEXT, effective_date TEXT, delta_symbols REAL,
        context_json TEXT NOT NULL, created_at TEXT NOT NULL, processed_at TEXT,
        consumer TEXT NOT NULL DEFAULT 'game', version INTEGER NOT NULL DEFAULT 1
    )""")
    connection.execute("INSERT INTO domain_events(event_id,event_type,project_id,context_json,created_at) VALUES ('game-1','Game','p','{\"coins\": 1}','2026-09-21T00:00:00Z')")

    assert apply_migrations(connection) == CURRENT_SCHEMA_VERSION == 39
    assert connection.execute("SELECT context_json FROM domain_events WHERE event_id='game-1'").fetchone()[0] == '{"coins": 1}'
    tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert {
        'cloud_sync_state', 'cloud_sync_outbox', 'cloud_sync_event_objects',
        'cloud_sync_inbox', 'cloud_sync_entities',
        'cloud_sync_project_bindings', 'cloud_sync_note_intents',
        'cloud_sync_note_intent_cursors',
        'cloud_account_bindings',
        'cloud_sync_upload_receipts',
        'cloud_sync_project_bootstraps',
        'cloud_sync_note_conflict_groups',
        'cloud_sync_note_conflict_versions',
        'cloud_sync_note_conflict_tips',
        'cloud_sync_note_causal_history',
        'cloud_sync_note_pending_resolutions',
        'cloud_sync_note_resolution_outbox',
        'cloud_sync_note_resolution_dependencies',
        'cloud_sync_note_resolution_upload_receipts',
        'cloud_sync_note_applied_resolutions',
        'cloud_sync_note_applied_resolution_parents',
    } <= tables
    columns = {row[1] for row in connection.execute('PRAGMA table_info(cloud_sync_outbox)')}
    assert not {
        'payload', 'payload_json', 'content', 'content_json', 'plaintext',
        'plaintext_hash', 'ciphertext', 'nonce', 'blob',
    } & columns
    assert {'parent_event_id', 'local_ordinal', 'lifecycle'} <= columns

    # A C9 writer that omits C15 compatibility columns still inserts safely.
    connection.execute("""INSERT INTO cloud_sync_outbox(
        event_id, account_id, device_id, project_id, entity_id, entity_type,
        operation, revision, updated_at, deleted_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""", (
        UUID_1, 'account', UUID_2, 'project', 'deleted-note', 'note', 'delete',
        1, '2026-09-21T00:00:00Z', '2026-09-21T00:00:00Z', '2026-09-21T00:00:00Z',
    ))
    assert connection.execute("SELECT parent_event_id,local_ordinal,lifecycle FROM cloud_sync_outbox").fetchone() == (None, 0, 'legacy')


def test_c17_upgrade_from_v20_preserves_sealed_resolution_envelope_and_adds_receipts():
    connection = sqlite3.connect(':memory:')
    migration_files = sorted(MIGRATIONS_DIR.glob('*.sql'))[:20]
    assert migration_files[-1].name == '020_note_sync_resolution_sealing.sql'
    for migration in migration_files:
        connection.executescript(migration.read_text(encoding='utf-8'))
    connection.execute('CREATE TABLE schema_info(schema_version INTEGER NOT NULL)')
    connection.execute('INSERT INTO schema_info VALUES(20)')
    connection.execute('PRAGMA foreign_keys = ON')
    connection.execute("""INSERT INTO cloud_sync_note_conflict_groups(
        group_id,account_id,project_id,entity_id,entity_type,common_parent_event_id,
        tip_revision,generation,lifecycle,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)""", (
        UUID_4, 'account', 'project', 'entity', 'note', UUID_1, 2, 1, 'resolving', 'now', 'now',
    ))
    connection.execute("""INSERT INTO cloud_sync_note_pending_resolutions(
        resolution_event_id,account_id,device_id,project_id,entity_id,conflict_group_id,
        expected_conflict_generation,resolution_revision,tip_event_ids_json,strategy,
        result_operation,canonical_payload,lifecycle,prepared_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
        UUID_3, 'account', UUID_2, 'project', 'entity', UUID_4, 1, 2,
        json.dumps([UUID_1, UUID_2]), 'choose_version', 'upsert', b'canonical-v2',
        'consumed', 'now', 'now',
    ))
    connection.execute("""INSERT INTO cloud_sync_note_resolution_outbox(
        resolution_event_id,account_id,device_id,project_id,entity_id,clone_entity_id,
        conflict_group_id,conflict_generation,revision,parent_event_ids_json,strategy,
        result_operation,canonical_payload,lifecycle,applied_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
        UUID_3, 'account', UUID_2, 'project', 'entity', None, UUID_4, 1, 2,
        json.dumps([UUID_1, UUID_2]), 'choose_version', 'upsert', b'canonical-v2',
        'local_pending', 'now', 'now',
    ))
    connection.execute("""INSERT INTO cloud_sync_event_objects(
        account_id,event_id,crypto_version,aad_version,nonce,ciphertext,stored_at
    ) VALUES(?,?,?,?,?,?,?)""", ('account', UUID_3, 1, 1, b'n' * 24, b'c' * 16, 'now'))
    connection.execute("""UPDATE cloud_sync_note_resolution_outbox
        SET lifecycle='sealed_local' WHERE resolution_event_id=?""", (UUID_3,))
    connection.commit()

    assert apply_migrations(connection) == CURRENT_SCHEMA_VERSION
    assert connection.execute("SELECT lifecycle,canonical_payload FROM cloud_sync_note_resolution_outbox").fetchone() == ('sealed_local', b'canonical-v2')
    assert connection.execute("SELECT nonce,ciphertext FROM cloud_sync_event_objects WHERE event_id=?", (UUID_3,)).fetchone() == (b'n' * 24, b'c' * 16)
    connection.execute("""INSERT INTO cloud_sync_outbox(
        event_id,account_id,device_id,project_id,entity_id,entity_type,operation,
        revision,updated_at,deleted_at,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)""", (
        UUID_1, 'account', UUID_2, 'project', 'v1-note', 'note', 'upsert', 1,
        'now', None, 'now',
    ))
    # First v1, then resolution: the resolution-table trigger rejects a shared sequence.
    connection.execute("""INSERT INTO cloud_sync_upload_receipts(
        account_id,event_id,device_id,server_sequence,duplicate,accepted_at
    ) VALUES(?,?,?,?,?,?)""", ('account', UUID_1, UUID_2, 2, 0, 'now'))
    with pytest.raises(sqlite3.IntegrityError, match='note_sync_receipt_sequence_conflict'):
        connection.execute("""INSERT INTO cloud_sync_note_resolution_upload_receipts(
            account_id,resolution_event_id,device_id,server_sequence,duplicate,accepted_at
        ) VALUES(?,?,?,?,?,?)""", ('account', UUID_3, UUID_2, 2, 0, 'now'))
    connection.execute("""INSERT INTO cloud_sync_note_resolution_upload_receipts(
        account_id,resolution_event_id,device_id,server_sequence,duplicate,accepted_at
    ) VALUES(?,?,?,?,?,?)""", ('account', UUID_3, UUID_2, 1, 0, 'now'))
    connection.execute("UPDATE cloud_sync_note_resolution_outbox SET lifecycle='accepted' WHERE resolution_event_id=?", (UUID_3,))
    assert connection.execute("SELECT lifecycle FROM cloud_sync_note_resolution_outbox").fetchone()[0] == 'accepted'
    # First resolution, then v1: the v1-table trigger protects its actual write path too.
    connection.execute("""INSERT INTO cloud_sync_outbox(
        event_id, account_id, device_id, project_id, entity_id, entity_type,
        operation, revision, updated_at, deleted_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""", (
        '123e4567-e89b-42d3-a456-426614174004', 'account', UUID_2, 'project', 'v1-note-2', 'note', 'upsert',
        1, 'now', None, 'now',
    ))
    with pytest.raises(sqlite3.IntegrityError, match='note_sync_receipt_sequence_conflict'):
        connection.execute("""INSERT INTO cloud_sync_upload_receipts(
            account_id,event_id,device_id,server_sequence,duplicate,accepted_at
        ) VALUES(?,?,?,?,?,?)""", ('account', '123e4567-e89b-42d3-a456-426614174004', UUID_2, 1, 0, 'now'))


def _seed_resolution_proof_inputs(
        connection: sqlite3.Connection, *, tip_generations: tuple[int, int] = (7, 7),
        inbox_operations: tuple[str, str] = ('upsert', 'upsert')
) -> None:
    parent_snapshots = ('{"body":"left"}', '{"body":"right"}')
    connection.execute("""INSERT INTO cloud_sync_note_conflict_groups(
        group_id,account_id,project_id,entity_id,entity_type,common_parent_event_id,
        tip_revision,generation,lifecycle,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)""", (
        UUID_4, 'account', 'project', 'entity', 'note', UUID_6,
        2, 7, 'open', 'now', 'now',
    ))
    for ordinal, (event_id, version_id, sequence, snapshot) in enumerate(zip(
        (UUID_1, UUID_2), ('version-left', 'version-right'), (1, 2), parent_snapshots,
    )):
        connection.execute("""INSERT INTO cloud_sync_note_conflict_versions(
            version_id,group_id,account_id,project_id,entity_id,entity_type,event_id,
            parent_event_id,revision,server_sequence,operation,snapshot_json,source,
            local_mutation_generation,local_outbox_lifecycle,conflict_generation,preserved_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
            version_id, UUID_4, 'account', 'project', 'entity', 'note', event_id,
            UUID_6, 2, sequence, 'upsert', snapshot, 'remote', None, None, 7, 'now',
        ))
        connection.execute("""INSERT INTO cloud_sync_note_conflict_tips(
            group_id,version_id,event_id,generation
        ) VALUES(?,?,?,?)""", (UUID_4, version_id, event_id, tip_generations[ordinal]))
        inbox_operation = inbox_operations[ordinal]
        connection.execute("""INSERT INTO cloud_sync_inbox(
            account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,
            operation,sync_revision,updated_at,deleted_at,state,received_at,
            conflict_group_id,conflict_preserved_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
            'account', event_id, sequence, UUID_5, 'project', 'entity', 'note',
            inbox_operation, 2, f'parent-{ordinal}',
            'deleted' if inbox_operation == 'delete' else None,
            'conflict_preserved', 'now', UUID_4, 'now',
        ))
    connection.execute("""INSERT INTO cloud_sync_inbox(
        account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,
        operation,sync_revision,updated_at,deleted_at,state,received_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
        'account', UUID_3, 3, UUID_5, 'project', 'entity', 'note',
        'resolution', 3, 'resolution-time', None, 'received', 'now',
    ))
    connection.execute("""INSERT INTO cloud_sync_event_objects(
        account_id,event_id,crypto_version,aad_version,nonce,ciphertext,stored_at
    ) VALUES(?,?,?,?,?,?,?)""", (
        'account', UUID_3, 1, 1, b'n' * 24, b'ciphertext-resolution', 'now',
    ))


def _insert_applying_resolution_ledger(
        connection: sqlite3.Connection, *, strategy: str = 'choose_version',
        result_operation: str = 'upsert'
) -> None:
    connection.execute("""INSERT INTO cloud_sync_note_applied_resolutions(
        account_id,resolution_event_id,source_device_id,server_sequence,project_id,
        entity_id,revision,event_updated_at,remote_conflict_group_id,
        local_conflict_group_id,remote_conflict_generation,local_conflict_generation,
        parent_event_ids_json,parent_count,strategy,result_operation,canonical_payload,
        result_snapshot_json,clone_entity_id,clone_snapshot_json,lifecycle,applied_at,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
        'account', UUID_3, UUID_5, 3, 'project', 'entity', 3, 'resolution-time',
        UUID_6, UUID_4, 19, 7, json.dumps([UUID_1, UUID_2]), 2,
        strategy, result_operation, b'canonical-v2', '{"body":"left"}',
        None, None, 'applying', None, 'now',
    ))


def _insert_resolution_parent_edges(connection: sqlite3.Connection) -> None:
    for ordinal, (event_id, version_id, sequence, snapshot) in enumerate(zip(
        (UUID_1, UUID_2), ('version-left', 'version-right'), (1, 2),
        ('{"body":"left"}', '{"body":"right"}'),
    )):
        connection.execute("""INSERT INTO cloud_sync_note_applied_resolution_parents(
            account_id,resolution_event_id,parent_ordinal,parent_event_id,
            conflict_version_id,parent_revision,parent_operation,parent_snapshot_json,
            publication_source,server_sequence,local_mutation_generation,recorded_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""", (
            'account', UUID_3, ordinal, event_id, version_id, 2, 'upsert', snapshot,
            'remote', sequence, None, 'now',
        ))


def test_c17_schema23_applied_resolution_proof_is_complete_and_immutable():
    connection = sqlite3.connect(':memory:')
    connection.execute('PRAGMA foreign_keys = ON')
    apply_migrations(connection)
    _seed_resolution_proof_inputs(connection)
    _insert_applying_resolution_ledger(connection)

    with pytest.raises(sqlite3.IntegrityError, match='parent_proof_incomplete'):
        connection.execute("""UPDATE cloud_sync_note_applied_resolutions
            SET lifecycle='applied',applied_at='now'
            WHERE account_id='account' AND resolution_event_id=?""", (UUID_3,))
    with pytest.raises(sqlite3.IntegrityError, match='applied_proof_missing'):
        connection.execute("""UPDATE cloud_sync_inbox SET state='applied',applied_at='now'
            WHERE account_id='account' AND event_id=?""", (UUID_3,))

    _insert_resolution_parent_edges(connection)
    connection.execute("""UPDATE cloud_sync_note_applied_resolutions
        SET lifecycle='applied',applied_at='now'
        WHERE account_id='account' AND resolution_event_id=?""", (UUID_3,))
    connection.execute("""UPDATE cloud_sync_inbox SET state='applied',applied_at='now'
        WHERE account_id='account' AND event_id=?""", (UUID_3,))

    row = connection.execute("""SELECT remote_conflict_group_id,
        local_conflict_group_id,remote_conflict_generation,local_conflict_generation,
        lifecycle FROM cloud_sync_note_applied_resolutions""").fetchone()
    assert row == (UUID_6, UUID_4, 19, 7, 'applied')
    with pytest.raises(sqlite3.IntegrityError, match='is_immutable'):
        connection.execute("""UPDATE cloud_sync_note_applied_resolutions
            SET remote_conflict_generation=20 WHERE resolution_event_id=?""", (UUID_3,))
    with pytest.raises(sqlite3.IntegrityError, match='parent_is_immutable'):
        connection.execute("""DELETE FROM cloud_sync_note_applied_resolution_parents
            WHERE resolution_event_id=? AND parent_event_id=?""", (UUID_3, UUID_1))
    with pytest.raises(sqlite3.IntegrityError, match='applied_is_final'):
        connection.execute("UPDATE cloud_sync_inbox SET state='orphan' WHERE event_id=?", (UUID_3,))
    with pytest.raises(sqlite3.IntegrityError, match='causal_sequence_conflict'):
        connection.execute("""INSERT INTO cloud_sync_note_causal_history(
            account_id,event_id,project_id,entity_id,entity_type,parent_event_id,
            revision,server_sequence,operation,snapshot_json,recorded_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)""", (
            'account', UUID_6, 'project', 'other', 'note', None,
            1, 3, 'upsert', '{}', 'now',
        ))
    connection.execute("""INSERT INTO cloud_sync_outbox(
        event_id,account_id,device_id,project_id,entity_id,entity_type,operation,
        revision,updated_at,deleted_at,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)""", (
        UUID_6, 'account', UUID_5, 'project', 'other', 'note', 'upsert',
        1, 'now', None, 'now',
    ))
    with pytest.raises(sqlite3.IntegrityError, match='receipt_sequence_conflict'):
        connection.execute("""INSERT INTO cloud_sync_upload_receipts(
            account_id,event_id,device_id,server_sequence,duplicate,accepted_at
        ) VALUES(?,?,?,?,?,?)""", ('account', UUID_6, UUID_5, 3, 0, 'now'))
    assert connection.execute('PRAGMA foreign_key_check').fetchall() == []

    # Migration 023 does not alter historical v1 inbox transitions.
    connection.execute("""INSERT INTO cloud_sync_inbox(
        account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,
        operation,sync_revision,updated_at,deleted_at,state,received_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
        'account', UUID_6, 4, UUID_5, 'project', 'other', 'note',
        'upsert', 1, 'now', None, 'received', 'now',
    ))
    connection.execute("UPDATE cloud_sync_inbox SET state='applied',applied_at='now' WHERE event_id=?", (UUID_6,))


def test_c17_schema23_atomic_proof_rollback_leaves_resolution_received():
    connection = sqlite3.connect(':memory:')
    connection.execute('PRAGMA foreign_keys = ON')
    apply_migrations(connection)
    _seed_resolution_proof_inputs(connection)
    connection.commit()

    connection.execute('BEGIN IMMEDIATE')
    _insert_applying_resolution_ledger(connection)
    connection.execute("""INSERT INTO cloud_sync_note_applied_resolution_parents(
        account_id,resolution_event_id,parent_ordinal,parent_event_id,
        conflict_version_id,parent_revision,parent_operation,parent_snapshot_json,
        publication_source,server_sequence,local_mutation_generation,recorded_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""", (
        'account', UUID_3, 0, UUID_1, 'version-left', 2, 'upsert', '{"body":"left"}',
        'remote', 1, None, 'now',
    ))
    connection.rollback()

    assert connection.execute('SELECT count(*) FROM cloud_sync_note_applied_resolutions').fetchone()[0] == 0
    assert connection.execute('SELECT count(*) FROM cloud_sync_note_applied_resolution_parents').fetchone()[0] == 0
    assert connection.execute("SELECT state FROM cloud_sync_inbox WHERE event_id=?", (UUID_3,)).fetchone()[0] == 'received'


def test_c17_schema23_rejects_parent_set_that_is_not_current_local_tips():
    connection = sqlite3.connect(':memory:')
    connection.execute('PRAGMA foreign_keys = ON')
    apply_migrations(connection)
    _seed_resolution_proof_inputs(connection)
    with pytest.raises(sqlite3.IntegrityError):
        _insert_applying_resolution_ledger(
            connection, strategy='manual_merge', result_operation='delete'
        )
    _insert_applying_resolution_ledger(connection)
    _insert_resolution_parent_edges(connection)
    connection.execute("""INSERT INTO cloud_sync_note_conflict_versions(
        version_id,group_id,account_id,project_id,entity_id,entity_type,event_id,
        parent_event_id,revision,server_sequence,operation,snapshot_json,source,
        local_mutation_generation,local_outbox_lifecycle,conflict_generation,preserved_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
        'version-extra', UUID_4, 'account', 'project', 'entity', 'note', UUID_7,
        UUID_6, 2, 6, 'upsert', '{"body":"extra"}', 'remote', None, None, 7, 'now',
    ))
    connection.execute(
        "INSERT INTO cloud_sync_note_conflict_tips VALUES(?,?,?,?)",
        (UUID_4, 'version-extra', UUID_7, 7),
    )

    with pytest.raises(sqlite3.IntegrityError, match='parent_proof_incomplete'):
        connection.execute("""UPDATE cloud_sync_note_applied_resolutions
            SET lifecycle='applied',applied_at='now' WHERE resolution_event_id=?""", (UUID_3,))


@pytest.mark.parametrize('defect', [
    'wrong_version', 'changed_snapshot', 'wrong_common_parent', 'missing_publication',
])
def test_c17_schema24_parent_membership_remains_fail_closed(defect: str):
    connection = sqlite3.connect(':memory:')
    connection.execute('PRAGMA foreign_keys = ON')
    apply_migrations(connection)
    _seed_resolution_proof_inputs(connection)
    _insert_applying_resolution_ledger(connection)
    version_id = 'version-left'
    snapshot = '{"body":"left"}'
    if defect == 'wrong_version':
        version_id = 'version-right'
    elif defect == 'changed_snapshot':
        snapshot = '{"body":"changed"}'
    elif defect == 'wrong_common_parent':
        connection.execute(
            "UPDATE cloud_sync_note_conflict_groups SET common_parent_event_id=?",
            (UUID_8,),
        )
    elif defect == 'missing_publication':
        connection.execute(
            "DELETE FROM cloud_sync_inbox WHERE account_id='account' AND event_id=?",
            (UUID_1,),
        )

    with pytest.raises(sqlite3.IntegrityError, match='parent_proof_invalid'):
        connection.execute("""INSERT INTO cloud_sync_note_applied_resolution_parents(
            account_id,resolution_event_id,parent_ordinal,parent_event_id,
            conflict_version_id,parent_revision,parent_operation,parent_snapshot_json,
            publication_source,server_sequence,local_mutation_generation,recorded_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""", (
            'account', UUID_3, 0, UUID_1, version_id, 2, 'upsert', snapshot,
            'remote', 1, None, 'now',
        ))


def test_c17_schema24_missing_older_generation_tip_blocks_completion():
    connection = sqlite3.connect(':memory:')
    connection.execute('PRAGMA foreign_keys = ON')
    apply_migrations(connection)
    _seed_resolution_proof_inputs(connection, tip_generations=(6, 7))
    _insert_applying_resolution_ledger(connection)
    connection.execute("""INSERT INTO cloud_sync_note_applied_resolution_parents(
        account_id,resolution_event_id,parent_ordinal,parent_event_id,
        conflict_version_id,parent_revision,parent_operation,parent_snapshot_json,
        publication_source,server_sequence,local_mutation_generation,recorded_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""", (
        'account', UUID_3, 1, UUID_2, 'version-right', 2, 'upsert',
        '{"body":"right"}', 'remote', 2, None, 'now',
    ))

    with pytest.raises(sqlite3.IntegrityError, match='parent_proof_incomplete'):
        connection.execute("""UPDATE cloud_sync_note_applied_resolutions
            SET lifecycle='applied',applied_at='now' WHERE resolution_event_id=?""", (UUID_3,))


def test_c17_schema23_parent_publication_operation_must_match_version():
    connection = sqlite3.connect(':memory:')
    connection.execute('PRAGMA foreign_keys = ON')
    apply_migrations(connection)
    _seed_resolution_proof_inputs(
        connection, inbox_operations=('delete', 'upsert')
    )
    _insert_applying_resolution_ledger(connection)

    with pytest.raises(sqlite3.IntegrityError, match='parent_proof_invalid'):
        _insert_resolution_parent_edges(connection)


@pytest.mark.parametrize('existing_sequence_proof', ['causal_history', 'v1_receipt'])
def test_c17_schema23_rejects_preexisting_v1_sequence_for_applied_resolution(
        existing_sequence_proof: str):
    connection = sqlite3.connect(':memory:')
    connection.execute('PRAGMA foreign_keys = ON')
    apply_migrations(connection)
    _seed_resolution_proof_inputs(connection)
    if existing_sequence_proof == 'causal_history':
        connection.execute("""INSERT INTO cloud_sync_note_causal_history(
            account_id,event_id,project_id,entity_id,entity_type,parent_event_id,
            revision,server_sequence,operation,snapshot_json,recorded_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)""", (
            'account', UUID_6, 'project', 'other', 'note', None,
            1, 3, 'upsert', '{}', 'now',
        ))
    else:
        connection.execute("""INSERT INTO cloud_sync_outbox(
            event_id,account_id,device_id,project_id,entity_id,entity_type,operation,
            revision,updated_at,deleted_at,created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)""", (
            UUID_6, 'account', UUID_5, 'project', 'other', 'note', 'upsert',
            1, 'now', None, 'now',
        ))
        connection.execute("""INSERT INTO cloud_sync_upload_receipts(
            account_id,event_id,device_id,server_sequence,duplicate,accepted_at
        ) VALUES(?,?,?,?,?,?)""", ('account', UUID_6, UUID_5, 3, 0, 'now'))

    with pytest.raises(sqlite3.IntegrityError, match='proof_invalid'):
        _insert_applying_resolution_ledger(connection)


def test_c17_schema23_sequence_guards_are_account_scoped():
    connection = sqlite3.connect(':memory:')
    connection.execute('PRAGMA foreign_keys = ON')
    apply_migrations(connection)
    _seed_resolution_proof_inputs(connection)
    connection.execute("""INSERT INTO cloud_sync_outbox(
        event_id,account_id,device_id,project_id,entity_id,entity_type,operation,
        revision,updated_at,deleted_at,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)""", (
        UUID_6, 'other-account', UUID_5, 'project', 'other', 'note', 'upsert',
        1, 'now', None, 'now',
    ))
    connection.execute("""INSERT INTO cloud_sync_upload_receipts(
        account_id,event_id,device_id,server_sequence,duplicate,accepted_at
    ) VALUES(?,?,?,?,?,?)""", (
        'other-account', UUID_6, UUID_5, 3, 0, 'now',
    ))

    _insert_applying_resolution_ledger(connection)
    assert connection.execute("""
        SELECT account_id, resolution_event_id, server_sequence
        FROM cloud_sync_note_applied_resolutions
    """).fetchall() == [('account', UUID_3, 3)]
    assert connection.execute("""
        SELECT account_id, server_sequence FROM cloud_sync_upload_receipts WHERE event_id = ?
    """, (UUID_6,)).fetchall() == [('other-account', 3)]


def _create_populated_v22_resolution_database() -> sqlite3.Connection:
    connection = sqlite3.connect(':memory:')
    connection.execute('PRAGMA foreign_keys = ON')
    migrations = sorted(MIGRATIONS_DIR.glob('*.sql'))[:22]
    assert migrations[-1].name == '022_note_sync_resolution_inbox.sql'
    for migration in migrations:
        connection.executescript(migration.read_text(encoding='utf-8'))
    connection.execute('CREATE TABLE schema_info(schema_version INTEGER NOT NULL)')
    connection.execute('INSERT INTO schema_info VALUES(22)')
    connection.execute("""INSERT INTO cloud_sync_note_conflict_groups(
        group_id,account_id,project_id,entity_id,entity_type,common_parent_event_id,
        tip_revision,generation,lifecycle,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)""", (
        UUID_4, 'account', 'project', 'entity', 'note', UUID_6,
        2, 1, 'resolving', 'now', 'now',
    ))
    for event_id, version_id, sequence, snapshot in zip(
        (UUID_1, UUID_2), ('v22-left', 'v22-right'), (1, 2),
        ('{"body":"left"}', '{"body":"right"}'),
    ):
        connection.execute("""INSERT INTO cloud_sync_note_conflict_versions(
            version_id,group_id,account_id,project_id,entity_id,entity_type,event_id,
            parent_event_id,revision,server_sequence,operation,snapshot_json,source,
            local_mutation_generation,local_outbox_lifecycle,conflict_generation,preserved_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
            version_id, UUID_4, 'account', 'project', 'entity', 'note', event_id,
            UUID_6, 2, sequence, 'upsert', snapshot, 'remote', None, None, 1, 'now',
        ))
        connection.execute(
            "INSERT INTO cloud_sync_note_conflict_tips VALUES(?,?,?,1)",
            (UUID_4, version_id, event_id),
        )
        connection.execute("""INSERT INTO cloud_sync_inbox(
            account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,
            operation,sync_revision,updated_at,deleted_at,state,received_at,
            conflict_group_id,conflict_preserved_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
            'account', event_id, sequence, UUID_5, 'project', 'entity', 'note',
            'upsert', 2, 'parent-time', None, 'conflict_preserved', 'now', UUID_4, 'now',
        ))
    connection.execute("""INSERT INTO cloud_sync_note_pending_resolutions(
        resolution_event_id,account_id,device_id,project_id,entity_id,conflict_group_id,
        expected_conflict_generation,resolution_revision,tip_event_ids_json,strategy,
        result_operation,canonical_payload,lifecycle,prepared_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
        UUID_3, 'account', UUID_2, 'project', 'entity', UUID_4, 1, 3,
        json.dumps([UUID_1, UUID_2]), 'keep_both', 'upsert', b'canonical-v2',
        'consumed', 'now', 'now',
    ))
    connection.execute("""INSERT INTO cloud_sync_note_resolution_outbox(
        resolution_event_id,account_id,device_id,project_id,entity_id,clone_entity_id,
        conflict_group_id,conflict_generation,revision,parent_event_ids_json,strategy,
        result_operation,canonical_payload,lifecycle,applied_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
        UUID_3, 'account', UUID_2, 'project', 'entity', 'clone', UUID_4, 1, 3,
        json.dumps([UUID_1, UUID_2]), 'keep_both', 'upsert', b'canonical-v2',
        'local_pending', 'now', 'now',
    ))
    connection.execute("""INSERT INTO cloud_sync_event_objects(
        account_id,event_id,crypto_version,aad_version,nonce,ciphertext,stored_at
    ) VALUES(?,?,?,?,?,?,?)""", ('account', UUID_3, 1, 1, b'n' * 24, b'c' * 16, 'now'))
    connection.execute("UPDATE cloud_sync_note_resolution_outbox SET lifecycle='sealed_local' WHERE resolution_event_id=?", (UUID_3,))
    connection.execute("""INSERT INTO cloud_sync_note_resolution_upload_receipts(
        account_id,resolution_event_id,device_id,server_sequence,duplicate,accepted_at
    ) VALUES(?,?,?,?,?,?)""", ('account', UUID_3, UUID_2, 7, 1, 'accepted'))
    connection.execute("UPDATE cloud_sync_note_resolution_outbox SET lifecycle='accepted' WHERE resolution_event_id=?", (UUID_3,))
    connection.commit()
    return connection


def test_c17_upgrade_from_populated_v22_preserves_resolution_receipt():
    connection = _create_populated_v22_resolution_database()

    assert apply_migrations(connection) == CURRENT_SCHEMA_VERSION
    assert connection.execute("""SELECT account_id,resolution_event_id,device_id,
        server_sequence,duplicate,acceptance_source,accepted_at
        FROM cloud_sync_note_resolution_upload_receipts""").fetchone() == (
            'account', UUID_3, UUID_2, 7, 1, 'push_response', 'accepted',
        )
    assert connection.execute(
        "SELECT count(*) FROM cloud_sync_inbox WHERE state='conflict_preserved'"
    ).fetchone()[0] == 2
    assert connection.execute(
        "SELECT count(*) FROM cloud_sync_note_conflict_versions"
    ).fetchone()[0] == 2
    assert connection.execute(
        "SELECT count(*) FROM cloud_sync_note_conflict_tips"
    ).fetchone()[0] == 2
    assert connection.execute("SELECT lifecycle FROM cloud_sync_note_resolution_outbox").fetchone()[0] == 'accepted'
    assert connection.execute('PRAGMA foreign_key_check').fetchall() == []
    assert connection.execute(
        "SELECT count(*) FROM sqlite_master WHERE sql LIKE '%_v22%'"
    ).fetchone()[0] == 0
    with pytest.raises(sqlite3.IntegrityError, match='receipt_is_immutable'):
        connection.execute("""UPDATE cloud_sync_note_resolution_upload_receipts
            SET acceptance_source='pull_self_echo',duplicate=NULL""")
    with pytest.raises(sqlite3.IntegrityError, match='receipt_is_immutable'):
        connection.execute("DELETE FROM cloud_sync_note_resolution_upload_receipts")

    # Acceptance alone cannot release a new v1 mutation for either the
    # original or keep-both clone. An unrelated Note remains writable.
    for local_ordinal, (event_id, entity_id) in enumerate(
        ((UUID_5, 'entity'), (UUID_7, 'clone'), (UUID_8, 'other')), start=1
    ):
        connection.execute("""INSERT INTO cloud_sync_outbox(
            event_id,account_id,device_id,project_id,entity_id,entity_type,operation,
            revision,updated_at,deleted_at,created_at,parent_event_id,local_ordinal,lifecycle
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
            event_id, 'account', UUID_2, 'project', entity_id, 'note', 'upsert',
            3, 'later', None, 'later', UUID_3, local_ordinal, 'unsealed',
        ))
        def insert_intent() -> None:
            connection.execute("""INSERT INTO cloud_sync_note_intents(
                event_id,mutation_generation,snapshot_json,seal_state,
                seal_attempt_count,state_updated_at
            ) VALUES(?,?,?,?,?,?)""", (
                event_id, 1, json.dumps({'id': entity_id, 'project_id': 'project'}),
                'pending', 0, 'later',
            ))
        if entity_id == 'other':
            insert_intent()
        else:
            with pytest.raises(sqlite3.IntegrityError, match='requires_protocol_v2'):
                insert_intent()


def test_c17_upgrade_from_populated_v23_replaces_only_generation_guards(tmp_path):
    database_path = tmp_path / 'populated_schema_23.db'
    connection = sqlite3.connect(database_path)
    connection.execute('PRAGMA foreign_keys = ON')
    migrations = sorted(MIGRATIONS_DIR.glob('*.sql'))[:23]
    assert migrations[-1].name == '023_note_sync_applied_resolutions.sql'
    for migration in migrations:
        connection.executescript(migration.read_text(encoding='utf-8'))
    connection.execute('CREATE TABLE schema_info(schema_version INTEGER NOT NULL)')
    connection.execute('INSERT INTO schema_info VALUES(23)')
    _seed_resolution_proof_inputs(connection)
    _insert_applying_resolution_ledger(connection)
    _insert_resolution_parent_edges(connection)
    connection.execute("""UPDATE cloud_sync_note_applied_resolutions
        SET lifecycle='applied',applied_at='applied' WHERE resolution_event_id=?""", (UUID_3,))
    connection.execute("""UPDATE cloud_sync_inbox SET state='applied',applied_at='applied'
        WHERE event_id=?""", (UUID_3,))
    connection.commit()
    replaced = {
        'cloud_sync_note_applied_resolution_parent_insert_guard',
        'cloud_sync_note_applied_resolution_completion_guard',
        'notes_require_sync_intent_insert',
        'notes_require_sync_intent_update',
        'notes_require_sync_intent_delete',
    }
    preserved_triggers = dict(connection.execute(
        "SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name"
    ))
    for name in replaced:
        preserved_triggers.pop(name)

    assert apply_migrations(connection) == CURRENT_SCHEMA_VERSION
    assert connection.execute("""SELECT lifecycle,local_conflict_generation
        FROM cloud_sync_note_applied_resolutions""").fetchone() == ('applied', 7)
    assert connection.execute(
        "SELECT count(*) FROM cloud_sync_note_applied_resolution_parents"
    ).fetchone()[0] == 2
    current_triggers = dict(connection.execute(
        "SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name"
    ))
    for name in replaced:
        current_triggers.pop(name)
    for name in list(current_triggers):
        if name.startswith(('cloud_sync_metadata_', 'cloud_sync_structural_', 'structural_', 'account_inbox_', 'project_inbox_cross_scope_', 'catalog_', 'content_note_', 'cloud_map_', 'map_', 'cloud_document_', 'document_', 'cloud_progress_', 'progress_', 'projects_progress_', 'stages_progress_', 'game_')):
            current_triggers.pop(name)
    cover_triggers = {'cover_intent_source_immutable', 'cover_intent_sealed_immutable',
                      'cover_material_immutable', 'cover_material_retained'}
    assert {name for name in current_triggers if name.startswith('cover_')} == cover_triggers
    for name in cover_triggers:
        current_triggers.pop(name)
    assert 'BEFORE UPDATE ON quick_notes' in current_triggers.pop('quick_notes_immutable')
    current_triggers.pop('cloud_sync_note_applied_resolution_insert_guard')
    preserved_triggers.pop('cloud_sync_note_applied_resolution_insert_guard')
    assert current_triggers == preserved_triggers
    parent_guard = connection.execute("""SELECT sql FROM sqlite_master
        WHERE type='trigger' AND name='cloud_sync_note_applied_resolution_parent_insert_guard'""").fetchone()[0]
    completion_guard = connection.execute("""SELECT sql FROM sqlite_master
        WHERE type='trigger' AND name='cloud_sync_note_applied_resolution_completion_guard'""").fetchone()[0]
    assert 'version.conflict_generation = resolution.local_conflict_generation' not in parent_guard
    assert 'conflict_group.generation = resolution.local_conflict_generation' in parent_guard
    assert 'tip.generation = NEW.local_conflict_generation' not in completion_guard
    assert 'conflict_group.generation = NEW.local_conflict_generation' in completion_guard
    assert connection.execute('PRAGMA foreign_key_check').fetchall() == []
    assert apply_migrations(connection) == CURRENT_SCHEMA_VERSION
    connection.close()

    reopened = sqlite3.connect(database_path)
    reopened.execute('PRAGMA foreign_keys = ON')
    assert apply_migrations(reopened) == CURRENT_SCHEMA_VERSION
    assert reopened.execute("SELECT schema_version FROM schema_info").fetchone()[0] == CURRENT_SCHEMA_VERSION
    assert reopened.execute("""SELECT lifecycle,local_conflict_generation
        FROM cloud_sync_note_applied_resolutions""").fetchone() == ('applied', 7)
    assert reopened.execute(
        "SELECT count(*) FROM cloud_sync_note_applied_resolution_parents"
    ).fetchone()[0] == 2
    assert reopened.execute('PRAGMA foreign_key_check').fetchall() == []
    reopened.close()


def test_c17_schema24_migration_failure_rolls_back_trigger_replacement():
    connection = sqlite3.connect(':memory:')
    connection.execute('PRAGMA foreign_keys = ON')
    migrations = sorted(MIGRATIONS_DIR.glob('*.sql'))[:23]
    assert migrations[-1].name == '023_note_sync_applied_resolutions.sql'
    for migration in migrations:
        connection.executescript(migration.read_text(encoding='utf-8'))
    connection.execute('CREATE TABLE schema_info(schema_version INTEGER NOT NULL)')
    connection.execute('INSERT INTO schema_info VALUES(23)')
    connection.commit()
    trigger_names = (
        'cloud_sync_note_applied_resolution_parent_insert_guard',
        'cloud_sync_note_applied_resolution_completion_guard',
    )
    original_triggers = dict(connection.execute(
        "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN (?,?)",
        trigger_names,
    ))
    assert set(original_triggers) == set(trigger_names)

    def deny_completion_trigger(action, name, _table, _database, _source):
        if action == sqlite3.SQLITE_CREATE_TRIGGER and name == trigger_names[1]:
            return sqlite3.SQLITE_DENY
        return sqlite3.SQLITE_OK

    connection.set_authorizer(deny_completion_trigger)
    try:
        with pytest.raises(sqlite3.DatabaseError, match='not authorized'):
            apply_migrations(connection)
    finally:
        connection.set_authorizer(None)

    assert not connection.in_transaction
    assert connection.execute(
        'SELECT schema_version FROM schema_info'
    ).fetchone()[0] == 23
    restored_triggers = dict(connection.execute(
        "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN (?,?)",
        trigger_names,
    ))
    assert restored_triggers == original_triggers
    assert apply_migrations(connection) == CURRENT_SCHEMA_VERSION


def test_c17_schema23_migration_failure_rolls_back_receipt_rebuild():
    connection = _create_populated_v22_resolution_database()
    connection.execute("CREATE TABLE cloud_sync_note_applied_resolutions(sentinel TEXT)")
    connection.commit()

    with pytest.raises(sqlite3.OperationalError, match='already exists'):
        apply_migrations(connection)

    assert not connection.in_transaction
    assert connection.execute("SELECT schema_version FROM schema_info").fetchone()[0] == 22
    receipt_columns = {
        row[1] for row in connection.execute(
            "PRAGMA table_info(cloud_sync_note_resolution_upload_receipts)"
        )
    }
    assert 'acceptance_source' not in receipt_columns
    assert connection.execute("""SELECT server_sequence,duplicate,accepted_at
        FROM cloud_sync_note_resolution_upload_receipts""").fetchone() == (7, 1, 'accepted')
    assert connection.execute(
        "SELECT count(*) FROM sqlite_master WHERE name LIKE '%_v22%'"
    ).fetchone()[0] == 0
    assert connection.execute("""SELECT count(*) FROM sqlite_master
        WHERE type='trigger'
          AND name='cloud_sync_note_resolution_receipt_requires_sealed_object'""").fetchone()[0] == 1
    assert connection.execute('PRAGMA foreign_key_check').fetchall() == []


def _complete_structural_self_echo_ledger(
        connection: sqlite3.Connection, *, remote_group_id: str
) -> None:
    connection.execute("""INSERT INTO cloud_sync_inbox(
        account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,
        operation,sync_revision,updated_at,deleted_at,state,received_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
        'account', UUID_3, 7, UUID_2, 'project', 'entity', 'note',
        'resolution', 3, 'resolution-time', None, 'received', 'now',
    ))
    connection.execute("""INSERT INTO cloud_sync_note_applied_resolutions(
        account_id,resolution_event_id,source_device_id,server_sequence,project_id,
        entity_id,revision,event_updated_at,remote_conflict_group_id,
        local_conflict_group_id,remote_conflict_generation,local_conflict_generation,
        parent_event_ids_json,parent_count,strategy,result_operation,canonical_payload,
        result_snapshot_json,clone_entity_id,clone_snapshot_json,lifecycle,applied_at,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
        'account', UUID_3, UUID_2, 7, 'project', 'entity', 3, 'resolution-time',
        remote_group_id, UUID_4, 1, 1, json.dumps([UUID_1, UUID_2]), 2,
        'keep_both', 'upsert', b'canonical-v2', '{"body":"left"}',
        'clone', '{"body":"right"}', 'applying', None, 'now',
    ))
    for ordinal, (event_id, version_id, sequence, snapshot) in enumerate(zip(
        (UUID_1, UUID_2), ('v22-left', 'v22-right'), (1, 2),
        ('{"body":"left"}', '{"body":"right"}'),
    )):
        connection.execute("""INSERT INTO cloud_sync_note_applied_resolution_parents(
            account_id,resolution_event_id,parent_ordinal,parent_event_id,
            conflict_version_id,parent_revision,parent_operation,parent_snapshot_json,
            publication_source,server_sequence,local_mutation_generation,recorded_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""", (
            'account', UUID_3, ordinal, event_id, version_id, 2, 'upsert', snapshot,
            'remote', sequence, None, 'now',
        ))
    connection.execute("""UPDATE cloud_sync_note_applied_resolutions
        SET lifecycle='applied',applied_at='applied'
        WHERE resolution_event_id=?""", (UUID_3,))
    connection.execute("""UPDATE cloud_sync_inbox SET state='applied',applied_at='applied'
        WHERE event_id=?""", (UUID_3,))


@pytest.mark.parametrize('remote_group_id,releases_v1', [
    (UUID_6, False),
    (UUID_4, True),
])
def test_c17_schema23_v1_edit_guard_requires_exact_self_echo_evidence(
        remote_group_id: str, releases_v1: bool):
    connection = _create_populated_v22_resolution_database()
    apply_migrations(connection)
    _complete_structural_self_echo_ledger(
        connection, remote_group_id=remote_group_id
    )
    connection.execute("""INSERT INTO cloud_sync_outbox(
        event_id,account_id,device_id,project_id,entity_id,entity_type,operation,
        revision,updated_at,deleted_at,created_at,parent_event_id,local_ordinal,lifecycle
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
        UUID_5, 'account', UUID_2, 'project', 'entity', 'note', 'upsert',
        4, 'later', None, 'later', UUID_3, 1, 'unsealed',
    ))
    insert = """INSERT INTO cloud_sync_note_intents(
        event_id,mutation_generation,snapshot_json,seal_state,
        seal_attempt_count,state_updated_at
    ) VALUES(?,?,?,?,?,?)"""
    values = (
        UUID_5, 1, json.dumps({'id': 'entity', 'project_id': 'project'}),
        'pending', 0, 'later',
    )
    if releases_v1:
        connection.execute(insert, values)
    else:
        with pytest.raises(sqlite3.IntegrityError, match='requires_protocol_v2'):
            connection.execute(insert, values)


def test_c17_schema23_pull_self_echo_receipt_has_unknown_duplicate_flag():
    connection = sqlite3.connect(':memory:')
    connection.execute('PRAGMA foreign_keys = ON')
    apply_migrations(connection)
    connection.execute("""INSERT INTO cloud_sync_note_conflict_groups(
        group_id,account_id,project_id,entity_id,entity_type,common_parent_event_id,
        tip_revision,generation,lifecycle,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)""", (
        UUID_7, 'account', 'project', 'entity', 'note', UUID_6,
        2, 1, 'resolving', 'now', 'now',
    ))
    connection.execute("""INSERT INTO cloud_sync_note_pending_resolutions(
        resolution_event_id,account_id,device_id,project_id,entity_id,conflict_group_id,
        expected_conflict_generation,resolution_revision,tip_event_ids_json,strategy,
        result_operation,canonical_payload,lifecycle,prepared_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
        UUID_8, 'account', UUID_2, 'project', 'entity', UUID_7, 1, 2,
        json.dumps([UUID_1, UUID_2]), 'choose_version', 'upsert', b'canonical-v2',
        'consumed', 'now', 'now',
    ))
    connection.execute("""INSERT INTO cloud_sync_note_resolution_outbox(
        resolution_event_id,account_id,device_id,project_id,entity_id,clone_entity_id,
        conflict_group_id,conflict_generation,revision,parent_event_ids_json,strategy,
        result_operation,canonical_payload,lifecycle,applied_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
        UUID_8, 'account', UUID_2, 'project', 'entity', None, UUID_7, 1, 2,
        json.dumps([UUID_1, UUID_2]), 'choose_version', 'upsert', b'canonical-v2',
        'local_pending', 'now', 'now',
    ))
    connection.execute("""INSERT INTO cloud_sync_event_objects(
        account_id,event_id,crypto_version,aad_version,nonce,ciphertext,stored_at
    ) VALUES(?,?,?,?,?,?,?)""", ('account', UUID_8, 1, 1, b'n' * 24, b'c' * 16, 'now'))
    connection.execute("UPDATE cloud_sync_note_resolution_outbox SET lifecycle='sealed_local' WHERE resolution_event_id=?", (UUID_8,))

    with pytest.raises(sqlite3.IntegrityError):
        connection.execute("""INSERT INTO cloud_sync_note_resolution_upload_receipts(
            account_id,resolution_event_id,device_id,server_sequence,duplicate,
            acceptance_source,accepted_at
        ) VALUES(?,?,?,?,?,?,?)""", (
            'account', UUID_8, UUID_2, 8, 0, 'pull_self_echo', 'now',
        ))
    connection.execute("""INSERT INTO cloud_sync_note_resolution_upload_receipts(
        account_id,resolution_event_id,device_id,server_sequence,duplicate,
        acceptance_source,accepted_at
    ) VALUES(?,?,?,?,?,?,?)""", (
        'account', UUID_8, UUID_2, 8, None, 'pull_self_echo', 'now',
    ))
    assert connection.execute("""SELECT duplicate,acceptance_source
        FROM cloud_sync_note_resolution_upload_receipts""").fetchone() == (
            None, 'pull_self_echo',
        )


def test_c15_upgrade_from_populated_v8_preserves_authoritative_data():
    connection = _create_v8_database()
    connection.execute("INSERT INTO projects(id,name,infinite,unit,status,payload_json) VALUES('p','Project',0,'symbols','активен','{}')")
    connection.execute("INSERT INTO project_order(project_id,position) VALUES('p',0)")
    connection.execute("INSERT INTO notes(id,project_id,stage_id,updated_at,payload_json) VALUES('n','p',NULL,'old','{\"revision\": 7}')")
    connection.execute("""INSERT INTO documents(id,scope_key,project_id,stage_id,title,content_json,content_format,extensions_json)
        VALUES('d','project:p','p',NULL,'Document','{}','json','{}')""")
    connection.execute("INSERT INTO settings(key,value_json) VALUES('theme','\"dark\"')")
    connection.execute("INSERT INTO application_metadata(key,value,updated_at) VALUES('data_last_written_by_version','6.0.0','now')")
    connection.execute("INSERT INTO cloud_sync_state(account_id,device_id,pull_cursor,ack_cursor,created_at,updated_at) VALUES('account',?,0,0,'created','updated')", (UUID_2,))
    connection.execute("""INSERT INTO cloud_sync_outbox(event_id,account_id,device_id,project_id,entity_id,entity_type,operation,revision,updated_at,deleted_at,created_at,attempt_count,last_error,next_attempt_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (UUID_1, 'account', UUID_2, 'p', 'n', 'note', 'upsert', 7, 'updated', None, 'created', 2, 'retry', 'later'))
    connection.commit()

    assert apply_migrations(connection) == CURRENT_SCHEMA_VERSION
    assert connection.execute('SELECT schema_version FROM schema_info').fetchone()[0] == CURRENT_SCHEMA_VERSION
    assert connection.execute("SELECT payload_json FROM notes WHERE id='n'").fetchone()[0] == '{"revision": 7}'
    assert connection.execute("SELECT title FROM documents WHERE id='d'").fetchone()[0] == 'Document'
    assert connection.execute("SELECT value_json FROM settings WHERE key='theme'").fetchone()[0] == '"dark"'
    assert connection.execute("SELECT value FROM application_metadata WHERE key='data_last_written_by_version'").fetchone()[0] == '6.0.0'
    assert connection.execute("""SELECT event_id,account_id,device_id,project_id,entity_id,entity_type,operation,revision,updated_at,deleted_at,created_at,attempt_count,last_error,next_attempt_at,parent_event_id,local_ordinal,lifecycle
        FROM cloud_sync_outbox""").fetchone() == (UUID_1, 'account', UUID_2, 'p', 'n', 'note', 'upsert', 7, 'updated', None, 'created', 2, 'retry', 'later', None, 0, 'legacy')
    assert connection.execute('SELECT count(*) FROM cloud_sync_event_objects').fetchone()[0] == 0
    assert connection.execute('SELECT count(*) FROM cloud_sync_inbox').fetchone()[0] == 0
    assert connection.execute('SELECT count(*) FROM cloud_sync_entities').fetchone()[0] == 0


def test_c15_event_object_requires_binary_xchacha_shape():
    connection = sqlite3.connect(':memory:')
    apply_migrations(connection)
    insert = "INSERT INTO cloud_sync_event_objects VALUES(?,?,?,?,?,?,?)"
    connection.execute(insert, ('account', UUID_1, 1, 1, b'n' * 24, b'c' * 16, 'now'))
    # Keep text values the right length to test storage type independently.
    for nonce, ciphertext in [
        (b'n' * 23, b'c' * 16),
        (b'n' * 25, b'c' * 16),
        ('n' * 24, b'c' * 16),
        (b'n' * 24, b'c' * 15),
        (b'n' * 24, 'c' * 16),
    ]:
        with pytest.raises(sqlite3.IntegrityError, match='CHECK constraint failed'):
            connection.execute(insert, ('account', UUID_2, 1, 1, nonce, ciphertext, 'now'))


def test_c15_inbox_and_entity_head_constraints_allow_opaque_metadata():
    connection = sqlite3.connect(':memory:')
    apply_migrations(connection)
    _insert_inbox(connection)
    for kwargs in [
        {'event_id': UUID_1, 'sequence': 2}, {'event_id': UUID_2, 'sequence': 1},
        {'event_id': '123e4567-e89b-42d3-a456-426614174006', 'sequence': 5,
         'operation': 'delete', 'deleted_at': None},
        {'event_id': UUID_2, 'sequence': 3, 'operation': 'upsert', 'deleted_at': 'deleted'},
        {'event_id': UUID_2, 'sequence': 4, 'state': 'invalid'},
    ]:
        with pytest.raises(sqlite3.IntegrityError):
            _insert_inbox(connection, **kwargs)
    _insert_inbox(connection, account='other', event_id=UUID_1, sequence=1, state='applied')
    for index, state in enumerate(('received', 'unknown_entity', 'orphan', 'conflict', 'rejected'), start=10):
        _insert_inbox(connection, event_id=f'123e4567-e89b-42d3-a456-426614174{index:03d}', sequence=index, state=state)
    assert connection.execute('SELECT count(*) FROM cloud_sync_event_objects').fetchone()[0] == 0

    entity = "INSERT INTO cloud_sync_entities VALUES(?,?,?,?,?,?,?,?,?)"
    connection.execute(entity, ('account', 'project', 'entity', 'note', UUID_1, 1, None, None, 'now'))
    connection.execute(entity, ('other', 'project', 'entity', 'note', UUID_1, 1, None, None, 'now'))
    for values in [
        ('account', '', 'other', 'note', UUID_1, 1, None, None, 'now'),
        ('account', 'project', 'other', 'note', UUID_1, 0, None, None, 'now'),
        ('account', 'project', 'other', 'note', UUID_1, 1, UUID_2, None, 'now'),
        ('account', 'project', 'other', 'note', UUID_1, 1, None, 'conflict', 'now'),
    ]:
        with pytest.raises(sqlite3.IntegrityError):
            connection.execute(entity, values)


def test_c15_durable_table_writes_track_application_version(tmp_path):
    from nfprogress.core.sqlite.connection import open_database

    with open_database(tmp_path) as connection:
        configure_application_metadata(connection, application_version='9.8.7-test.1', new_database=False)
        connection.execute("INSERT INTO cloud_sync_event_objects VALUES(?,?,?,?,?,?,?)", ('account', UUID_1, 1, 1, b'n' * 24, b'c' * 16, 'now'))
        _insert_inbox(connection)
        connection.execute("INSERT INTO cloud_sync_entities VALUES(?,?,?,?,?,?,?,?,?)", ('account', 'project', 'entity', 'note', UUID_1, 1, None, None, 'now'))
        connection.commit()
        assert connection.execute("SELECT value FROM application_metadata WHERE key='data_last_written_by_version'").fetchone()[0] == '9.8.7-test.1'


def _insert_project(connection: sqlite3.Connection, project_id: str = 'project') -> None:
    connection.execute(
        "INSERT INTO projects(id,name,infinite,unit,status,payload_json) "
        "VALUES(?, 'Project', 0, 'symbols', 'active', '{}')",
        (project_id,),
    )
    connection.execute(
        "INSERT INTO project_order(project_id,position) "
        "VALUES(?, (SELECT COUNT(*) FROM project_order))",
        (project_id,),
    )


def _note_payload(*, note_id: str = 'note', content: str = 'one') -> str:
    return '{"id":"%s","project_id":"project","stage_id":null,' \
        '"source_type":"project","source_map_id":null,"source_node_id":null,' \
        '"content_format":"html","content":"%s","updated_at":"now"}' % (
            note_id, content,
        )


def _bind_project(connection: sqlite3.Connection) -> None:
    connection.execute(
        "INSERT INTO cloud_sync_state(account_id,device_id,pull_cursor,ack_cursor,created_at,updated_at) "
        "VALUES('account',?,0,0,'now','now')",
        (UUID_2,),
    )
    connection.execute(
        "INSERT INTO cloud_sync_project_bindings(project_id,account_id,created_at,updated_at) "
        "VALUES('project','account','now','now')"
    )


def _insert_unsealed_event(
        connection: sqlite3.Connection, *, event_id: str = UUID_1,
        entity_id: str = 'note', operation: str = 'upsert',
        revision: int = 1, ordinal: int = 1, deleted_at: str | None = None,
) -> None:
    updated_at = deleted_at if operation == 'delete' else 'now'
    connection.execute(
        """INSERT INTO cloud_sync_outbox(
            event_id,account_id,device_id,project_id,entity_id,entity_type,
            operation,revision,updated_at,deleted_at,created_at,parent_event_id,
            local_ordinal,lifecycle
        ) VALUES(?,?,?,?,?,'note',?,?,?,?,'now',NULL,?,'unsealed')""",
        (event_id, 'account', UUID_2, 'project', entity_id, operation,
         revision, updated_at, deleted_at, ordinal),
    )


def _insert_intent(
        connection: sqlite3.Connection, snapshot: str, *, event_id: str = UUID_1,
        state: str = 'pending', error: str | None = None,
        next_attempt_at: str | None = None,
) -> None:
    connection.execute(
        """INSERT INTO cloud_sync_note_intents(
            event_id,mutation_generation,snapshot_json,seal_state,
            seal_attempt_count,last_error_code,next_attempt_at,state_updated_at
        ) VALUES(?,1,?,?,0,?,?,'now')""",
        (event_id, snapshot, state, error, next_attempt_at),
    )


def test_c154_v9_upgrade_preserves_data_without_binding_or_intent_backfill():
    connection = _create_v9_database()
    _insert_project(connection)
    payload = _note_payload()
    connection.execute(
        "INSERT INTO notes(id,project_id,stage_id,updated_at,payload_json) "
        "VALUES('note','project',NULL,'old',?)",
        (payload,),
    )
    connection.execute(
        "INSERT INTO cloud_sync_state(account_id,device_id,pull_cursor,ack_cursor,created_at,updated_at) "
        "VALUES('account',?,0,0,'created','updated')",
        (UUID_2,),
    )
    connection.execute(
        """INSERT INTO cloud_sync_outbox(
            event_id,account_id,device_id,project_id,entity_id,entity_type,
            operation,revision,updated_at,deleted_at,created_at,attempt_count,
            last_error,next_attempt_at,parent_event_id,local_ordinal,lifecycle
        ) VALUES(?,?,?,?,?,'note','upsert',7,'updated',NULL,'created',2,
                 'retry','later',NULL,0,'legacy')""",
        (UUID_1, 'account', UUID_2, 'project', 'note'),
    )
    connection.execute(
        "INSERT INTO cloud_sync_event_objects VALUES(?,?,?,?,?,?,?)",
        ('account', UUID_1, 1, 1, b'n' * 24, b'c' * 16, 'stored'),
    )
    _insert_inbox(connection, account='account', event_id=UUID_1, sequence=1)
    connection.execute(
        "INSERT INTO cloud_sync_entities VALUES(?,?,?,?,?,?,?,?,?)",
        ('account', 'project', 'note', 'note', UUID_1, 7, None, None, 'now'),
    )
    connection.commit()

    assert apply_migrations(connection) == CURRENT_SCHEMA_VERSION
    assert connection.execute("SELECT payload_json FROM notes WHERE id='note'").fetchone()[0] == payload
    assert connection.execute(
        "SELECT revision,local_ordinal,lifecycle,last_error FROM cloud_sync_outbox"
    ).fetchone() == (7, 0, 'legacy', 'retry')
    assert connection.execute('SELECT count(*) FROM cloud_sync_event_objects').fetchone()[0] == 1
    assert connection.execute('SELECT count(*) FROM cloud_sync_inbox').fetchone()[0] == 1
    assert connection.execute('SELECT count(*) FROM cloud_sync_entities').fetchone()[0] == 1
    assert connection.execute('SELECT count(*) FROM cloud_sync_project_bindings').fetchone()[0] == 0
    assert connection.execute('SELECT count(*) FROM cloud_sync_note_intents').fetchone()[0] == 0


def test_c154_project_binding_constraints():
    connection = sqlite3.connect(':memory:')
    apply_migrations(connection)
    _insert_project(connection)
    _bind_project(connection)
    assert connection.execute(
        "SELECT project_id,account_id FROM cloud_sync_project_bindings"
    ).fetchone() == ('project', 'account')

    with pytest.raises(sqlite3.IntegrityError):
        connection.execute(
            "INSERT INTO cloud_sync_project_bindings VALUES('missing','account','now','now')"
        )
    with pytest.raises(sqlite3.IntegrityError):
        connection.execute(
            "INSERT INTO cloud_sync_project_bindings VALUES('project','missing','now','now')"
        )
    with pytest.raises(sqlite3.IntegrityError):
        connection.execute(
            "INSERT INTO cloud_sync_project_bindings VALUES('project','account','again','again')"
        )


def test_c154d2a_cloud_account_binding_is_explicit_and_immutable():
    connection = sqlite3.connect(':memory:')
    apply_migrations(connection)
    connection.execute(
        "INSERT INTO cloud_sync_state(account_id,device_id,pull_cursor,ack_cursor,created_at,updated_at) "
        "VALUES('opaque-local-account',?,0,0,'now','now')",
        (UUID_2,),
    )
    user_id = '00000000-0000-0000-0000-000000000101'
    connection.execute(
        "INSERT INTO cloud_account_bindings VALUES(?,?,?,?)",
        ('opaque-local-account', user_id, 'now', 'now'),
    )
    assert connection.execute(
        "SELECT local_account_id,canonical_user_id FROM cloud_account_bindings"
    ).fetchone() == ('opaque-local-account', user_id)
    with pytest.raises(sqlite3.IntegrityError):
        connection.execute(
            "UPDATE cloud_account_bindings SET canonical_user_id=? WHERE local_account_id=?",
            ('00000000-0000-0000-0000-000000000102', 'opaque-local-account'),
        )
    with pytest.raises(sqlite3.IntegrityError):
        connection.execute(
            "INSERT INTO cloud_account_bindings VALUES(?,?,?,?)",
            ('missing-account', '00000000-0000-0000-0000-000000000103', 'now', 'now'),
        )
    assert connection.execute(
        "SELECT canonical_user_id FROM cloud_account_bindings WHERE local_account_id='opaque-local-account'"
    ).fetchone()[0] == user_id


def test_c154_note_intent_constraints_and_outbox_relation():
    connection = sqlite3.connect(':memory:')
    apply_migrations(connection)
    _insert_unsealed_event(connection)
    _insert_intent(connection, _note_payload())
    assert connection.execute(
        "SELECT mutation_generation,seal_state FROM cloud_sync_note_intents"
    ).fetchone() == (1, 'pending')

    invalid_rows = [
        (UUID_1, 0, '{}', 'pending', 0, None, None, 'now'),
        (UUID_1, 1, 'not-json', 'pending', 0, None, None, 'now'),
        (UUID_1, 1, '[]', 'pending', 0, None, None, 'now'),
        (UUID_1, 1, '{}', 'pending', 0, 'error', None, 'now'),
        (UUID_1, 1, '{}', 'blocked', 0, None, None, 'now'),
        (UUID_1, 1, '{}', 'invariant_error', 0, 'broken', 'later', 'now'),
    ]
    connection.execute('DELETE FROM cloud_sync_note_intents')
    for row in invalid_rows:
        with pytest.raises(sqlite3.IntegrityError):
            connection.execute(
                "INSERT INTO cloud_sync_note_intents VALUES(?,?,?,?,?,?,?,?)", row
            )
    with pytest.raises(sqlite3.IntegrityError):
        connection.execute(
            "INSERT INTO cloud_sync_note_intents VALUES(?,1,'{}','pending',0,NULL,NULL,'now')",
            ('123e4567-e89b-42d3-a456-426614174099',),
        )


def test_c154_note_intent_requires_matching_unsealed_note_event():
    connection = sqlite3.connect(':memory:')
    apply_migrations(connection)
    _insert_unsealed_event(connection, operation='delete', deleted_at='deleted')
    incomplete_tombstone = (
        '{"id":"note","project_id":"project","source_type":"project",'
        '"content_format":"html","deleted_at":"deleted"}'
    )
    with pytest.raises(sqlite3.IntegrityError, match='requires_unsealed_note_event'):
        _insert_intent(connection, incomplete_tombstone)

    connection.execute("UPDATE cloud_sync_outbox SET operation='event', deleted_at=NULL")
    with pytest.raises(sqlite3.IntegrityError, match='requires_unsealed_note_event'):
        _insert_intent(connection, _note_payload())

    connection.execute("UPDATE cloud_sync_outbox SET operation='upsert'")
    connection.execute("UPDATE cloud_sync_outbox SET entity_type='document'")
    with pytest.raises(sqlite3.IntegrityError, match='requires_unsealed_note_event'):
        _insert_intent(connection, _note_payload())


def test_c154_partial_uniqueness_enforces_nonlegacy_event_chains():
    connection = sqlite3.connect(':memory:')
    apply_migrations(connection)
    _insert_unsealed_event(connection)

    with pytest.raises(sqlite3.IntegrityError):
        _insert_unsealed_event(
            connection,
            event_id=UUID_2,
            revision=2,
            ordinal=2,
        )

    connection.execute(
        "UPDATE cloud_sync_outbox SET lifecycle='sealed' WHERE event_id=?",
        (UUID_1,),
    )
    with pytest.raises(sqlite3.IntegrityError):
        _insert_unsealed_event(
            connection,
            event_id=UUID_2,
            revision=1,
            ordinal=2,
        )

    with pytest.raises(sqlite3.IntegrityError):
        connection.execute(
            """INSERT INTO cloud_sync_outbox(
                event_id,account_id,device_id,project_id,entity_id,entity_type,
                operation,revision,updated_at,created_at,local_ordinal,lifecycle
            ) VALUES(?,'account',?,'project','other','note','upsert',1,
                'now','now',1,'sealed')""",
            (UUID_2, UUID_2),
        )

    # Pre-C15.4 compatibility rows retain their original permissive semantics.
    for event_id in (
        '123e4567-e89b-42d3-a456-426614174097',
        '123e4567-e89b-42d3-a456-426614174098',
    ):
        connection.execute(
            """INSERT INTO cloud_sync_outbox(
                event_id,account_id,device_id,project_id,entity_id,entity_type,
                operation,revision,updated_at,created_at
            ) VALUES(?,'account',?,'legacy-project','legacy-note','note',
                'upsert',1,'now','now')""",
            (event_id, UUID_2),
        )


def test_c154_local_only_note_crud_remains_unguarded():
    connection = sqlite3.connect(':memory:')
    apply_migrations(connection)
    _insert_project(connection)
    first = _note_payload(content='one')
    second = _note_payload(content='two')
    connection.execute(
        "INSERT INTO notes VALUES('note','project',NULL,'now',?)", (first,)
    )
    connection.execute(
        "UPDATE notes SET payload_json=? WHERE id='note'", (second,)
    )
    connection.execute("DELETE FROM notes WHERE id='note'")
    assert connection.execute("SELECT count(*) FROM notes").fetchone()[0] == 0


def test_c154_bound_note_crud_fails_without_matching_intent():
    connection = sqlite3.connect(':memory:')
    apply_migrations(connection)
    _insert_project(connection)
    original = _note_payload(content='one')
    connection.execute(
        "INSERT INTO notes VALUES('note','project',NULL,'now',?)", (original,)
    )
    _bind_project(connection)

    with pytest.raises(sqlite3.IntegrityError, match='matching_sync_intent'):
        connection.execute(
            "INSERT INTO notes VALUES('other','project',NULL,'now',?)",
            (_note_payload(note_id='other'),),
        )
    with pytest.raises(sqlite3.IntegrityError, match='matching_sync_intent'):
        connection.execute(
            "UPDATE notes SET payload_json=? WHERE id='note'",
            (_note_payload(content='two'),),
        )
    with pytest.raises(sqlite3.IntegrityError, match='matching_sync_intent'):
        connection.execute("DELETE FROM notes WHERE id='note'")


def test_c154_bound_upsert_requires_exact_entity_operation_and_snapshot():
    connection = sqlite3.connect(':memory:')
    apply_migrations(connection)
    _insert_project(connection)
    _bind_project(connection)
    expected = _note_payload(content='expected')
    _insert_unsealed_event(connection, entity_id='other')
    _insert_intent(connection, _note_payload(note_id='other'))
    with pytest.raises(sqlite3.IntegrityError, match='matching_sync_intent'):
        connection.execute(
            "INSERT INTO notes VALUES('note','project',NULL,'now',?)", (expected,)
        )

    connection.execute('DELETE FROM cloud_sync_outbox')
    _insert_unsealed_event(connection, operation='delete', deleted_at='now')
    tombstone = ('{"id":"note","project_id":"project","stage_id":null,'
                 '"source_type":"project","source_map_id":null,'
                 '"source_node_id":null,"content_format":"html",'
                 '"deleted_at":"now"}')
    _insert_intent(connection, tombstone)
    with pytest.raises(sqlite3.IntegrityError, match='matching_sync_intent'):
        connection.execute(
            "INSERT INTO notes VALUES('note','project',NULL,'now',?)", (expected,)
        )

    connection.execute('DELETE FROM cloud_sync_outbox')
    _insert_unsealed_event(connection)
    _insert_intent(connection, _note_payload(content='stale'))
    with pytest.raises(sqlite3.IntegrityError, match='matching_sync_intent'):
        connection.execute(
            "INSERT INTO notes VALUES('note','project',NULL,'now',?)", (expected,)
        )

    connection.execute(
        "UPDATE cloud_sync_note_intents SET snapshot_json=? WHERE event_id=?",
        (expected, UUID_1),
    )
    connection.execute(
        "INSERT INTO notes VALUES('note','project',NULL,'now',?)", (expected,)
    )
    assert connection.execute("SELECT payload_json FROM notes").fetchone()[0] == expected
    with pytest.raises(sqlite3.IntegrityError, match='matching_sync_intent'):
        connection.execute("UPDATE notes SET updated_at='other' WHERE id='note'")


def test_c154_bound_delete_requires_matching_tombstone_route():
    connection = sqlite3.connect(':memory:')
    apply_migrations(connection)
    _insert_project(connection)
    original = _note_payload()
    connection.execute(
        "INSERT INTO notes VALUES('note','project',NULL,'now',?)", (original,)
    )
    _bind_project(connection)
    _insert_unsealed_event(
        connection,
        entity_id='other',
        operation='delete',
        deleted_at='deleted',
    )
    wrong = ('{"id":"other","project_id":"project","stage_id":null,'
             '"source_type":"project","source_map_id":null,"source_node_id":null,'
             '"content_format":"html","deleted_at":"deleted"}')
    _insert_intent(connection, wrong)
    with pytest.raises(sqlite3.IntegrityError, match='matching_sync_intent'):
        connection.execute("DELETE FROM notes WHERE id='note'")

    connection.execute('DELETE FROM cloud_sync_outbox')
    _insert_unsealed_event(connection, operation='delete', deleted_at='deleted')
    tombstone = ('{"id":"note","project_id":"project","stage_id":null,'
                 '"source_type":"project","source_map_id":null,"source_node_id":null,'
                 '"content_format":"html","deleted_at":"deleted"}')
    _insert_intent(connection, tombstone)
    connection.execute("DELETE FROM notes WHERE id='note'")
    assert connection.execute("SELECT count(*) FROM notes").fetchone()[0] == 0


@pytest.mark.parametrize(('field', 'value'), [
    ('stage_id', 'stage'), ('source_type', 'mindmap'), ('source_map_id', 'map'),
    ('source_node_id', 'node'), ('content_format', 'text'),
])
def test_c157b_delete_tombstone_route_mismatch_is_rejected(field: str, value: str):
    connection = sqlite3.connect(':memory:')
    apply_migrations(connection)
    _insert_project(connection)
    original = _note_payload()
    connection.execute("INSERT INTO notes VALUES('note','project',NULL,'now',?)", (original,))
    _bind_project(connection)
    _insert_unsealed_event(connection, operation='delete', deleted_at='deleted')
    tombstone = {'id': 'note', 'project_id': 'project', 'stage_id': None,
                 'source_type': 'project', 'source_map_id': None, 'source_node_id': None,
                 'content_format': 'html', 'deleted_at': 'deleted'}
    tombstone[field] = value
    _insert_intent(connection, json.dumps(tombstone, separators=(',', ':')))
    with pytest.raises(sqlite3.IntegrityError, match='matching_sync_intent'):
        connection.execute("DELETE FROM notes WHERE id='note'")
    assert connection.execute("SELECT payload_json FROM notes WHERE id='note'").fetchone()[0] == original


def test_c157b_delete_deleted_at_mismatch_is_rejected_by_intent_validator():
    connection = sqlite3.connect(':memory:')
    apply_migrations(connection); _insert_project(connection); _bind_project(connection)
    _insert_unsealed_event(connection, operation='delete', deleted_at='deleted')
    bad = ('{"id":"note","project_id":"project","stage_id":null,"source_type":"project",'
           '"source_map_id":null,"source_node_id":null,"content_format":"html","deleted_at":"other"}')
    with pytest.raises(sqlite3.IntegrityError, match='requires_unsealed'):
        _insert_intent(connection, bad)
