from __future__ import annotations

import sqlite3
from contextlib import closing

import engine

from nfprogress.core.sqlite import schema
from nfprogress.core.sqlite.connection import (
    configure_application_metadata,
    open_database,
)
from nfprogress.core.sqlite.schema import CURRENT_SCHEMA_VERSION


def _metadata(connection) -> dict[str, str | None]:
    return dict(connection.execute(
        "SELECT key,value FROM application_metadata "
        "WHERE key IN ('data_created_by_version','data_last_written_by_version')"
    ))


def test_new_database_records_canonical_nfprogress_version(tmp_path):
    with open_database(tmp_path) as database:
        assert database.execute(
            "SELECT schema_version FROM schema_info"
        ).fetchone()[0] == CURRENT_SCHEMA_VERSION
        assert _metadata(database) == {
            "data_created_by_version": engine.version,
            "data_last_written_by_version": engine.version,
        }


def test_created_version_is_immutable_and_last_written_tracks_writer(tmp_path):
    with open_database(tmp_path) as database:
        created = _metadata(database)["data_created_by_version"]
        configure_application_metadata(
            database, application_version="9.8.7-test.1", new_database=False,
        )
        database.execute(
            "INSERT INTO settings(key,value_json) VALUES('theme','\"dark\"')"
        )
        database.commit()
        assert _metadata(database) == {
            "data_created_by_version": created,
            "data_last_written_by_version": "9.8.7-test.1",
        }
        configure_application_metadata(
            database, application_version=engine.version, new_database=False,
        )
        # A version mismatch alone has no compatibility effect and does not
        # rewrite last_written until user data is successfully changed.
        assert _metadata(database)["data_last_written_by_version"] == "9.8.7-test.1"
        database.execute(
            "UPDATE settings SET value_json='\"light\"' WHERE key='theme'"
        )
        database.commit()
        assert _metadata(database) == {
            "data_created_by_version": created,
            "data_last_written_by_version": engine.version,
        }


def test_c9_sync_metadata_writes_track_the_application_version(tmp_path):
    with open_database(tmp_path) as database:
        configure_application_metadata(
            database, application_version="9.8.7-test.1", new_database=False,
        )
        database.execute("""INSERT INTO cloud_sync_state(
            account_id,device_id,pull_cursor,ack_cursor,created_at,updated_at
        ) VALUES('account','123e4567-e89b-42d3-a456-426614174000',0,0,'now','now')""")
        database.commit()
        assert _metadata(database)['data_last_written_by_version'] == '9.8.7-test.1'
        database.execute(
            "INSERT INTO projects(id,name,infinite,unit,status,payload_json) "
            "VALUES('project','Project',0,'symbols','active','{}')"
        )
        database.execute(
            "INSERT INTO project_order(project_id,position) VALUES('project',0)"
        )
        database.execute(
            "INSERT INTO cloud_sync_project_bindings(project_id,account_id,created_at,updated_at) "
            "VALUES('project','account','now','now')"
        )
        database.execute("""INSERT INTO cloud_sync_outbox(
            event_id,account_id,device_id,project_id,entity_id,entity_type,operation,
            revision,updated_at,deleted_at,created_at,local_ordinal,lifecycle
        ) VALUES('123e4567-e89b-42d3-a456-426614174001','account',
            '123e4567-e89b-42d3-a456-426614174000','project','entity','note','upsert',
            1,'now',NULL,'now',1,'unsealed')""")
        database.execute("""INSERT INTO cloud_sync_note_intents(
            event_id,mutation_generation,snapshot_json,seal_state,
            seal_attempt_count,state_updated_at
        ) VALUES('123e4567-e89b-42d3-a456-426614174001',1,
            '{"id":"entity","project_id":"project"}','pending',0,'now')""")
        database.commit()
        assert _metadata(database)['data_last_written_by_version'] == '9.8.7-test.1'


def test_c17_resolution_proof_tables_install_application_version_triggers(tmp_path):
    with open_database(tmp_path) as database:
        trigger_names = {
            row[0]
            for row in database.execute(
                "SELECT name FROM sqlite_master WHERE type='trigger' "
                "AND name LIKE 'nfprogress_app_version_cloud_sync_note_%'"
            )
        }

    for table in (
        'cloud_sync_note_resolution_upload_receipts',
        'cloud_sync_note_applied_resolutions',
        'cloud_sync_note_applied_resolution_parents',
    ):
        for operation in ('insert', 'update', 'delete'):
            assert f'nfprogress_app_version_{table}_{operation}' in trigger_names



def test_existing_v6_database_without_metadata_opens_and_starts_unknown(tmp_path, monkeypatch):
    # Version 6 predates application_metadata. Build it directly so later
    # tables, triggers and columns cannot leak into this upgrade fixture.
    with closing(sqlite3.connect(tmp_path / "nfprogress.db")) as database:
        with monkeypatch.context() as patch:
            patch.setattr(schema, "CURRENT_SCHEMA_VERSION", 6)
            assert schema.apply_migrations(database) == 6
        assert database.execute(
            "SELECT name FROM sqlite_master WHERE name='application_metadata'"
        ).fetchone() is None
        database.execute("INSERT INTO settings(key,value_json) VALUES('game_mode','true')")
        database.commit()

    with closing(open_database(tmp_path)) as database:
        assert database.execute(
            "SELECT value_json FROM settings WHERE key='game_mode'"
        ).fetchone()[0] == "true"
        assert database.execute(
            "SELECT schema_version FROM schema_info"
        ).fetchone()[0] == CURRENT_SCHEMA_VERSION
        assert _metadata(database) == {
            "data_created_by_version": None,
            "data_last_written_by_version": None,
        }
        database.execute(
            "INSERT INTO settings(key,value_json) VALUES('language','\"ru\"')"
        )
        database.commit()
        assert _metadata(database) == {
            "data_created_by_version": None,
            "data_last_written_by_version": engine.version,
        }


def test_different_valid_saved_version_never_blocks_opening(tmp_path):
    with open_database(tmp_path) as database:
        database.execute(
            "UPDATE application_metadata SET value='99.0.0' "
            "WHERE key='data_last_written_by_version'"
        )
        database.commit()

    with open_database(tmp_path) as database:
        assert _metadata(database)["data_last_written_by_version"] == "99.0.0"
        database.execute(
            "INSERT INTO settings(key,value_json) VALUES('language','\"en\"')"
        )
        database.commit()
        assert _metadata(database)["data_last_written_by_version"] == engine.version
