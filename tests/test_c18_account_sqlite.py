import sqlite3
import pytest
from nfprogress.core.sqlite.schema import CURRENT_SCHEMA_VERSION, apply_migrations


def test_populated_29_upgrade_and_reopen_preserves_accepted_data(tmp_path, monkeypatch):
    import nfprogress.core.sqlite.schema as schema
    path=tmp_path/'account.db';db=sqlite3.connect(path)
    with monkeypatch.context() as patch:
        patch.setattr(schema, 'CURRENT_SCHEMA_VERSION', 29)
        assert apply_migrations(db) == 29
    db.execute("INSERT INTO cloud_sync_state VALUES('a','123e4567-e89b-42d3-a456-426614174001',1,0,'now','now')")
    db.execute("INSERT INTO cloud_sync_inbox(account_id,event_id,server_sequence,device_id,project_id,entity_id,entity_type,operation,sync_revision,updated_at,state,received_at) VALUES('a','123e4567-e89b-42d3-a456-426614174099',1,'123e4567-e89b-42d3-a456-426614174001','p','p','project_metadata','upsert',1,'now','received','now')")
    db.execute("INSERT INTO cloud_sync_event_objects VALUES('a','123e4567-e89b-42d3-a456-426614174099',1,1,?,?,'now')",(b'n'*24,b'c'*16));db.commit()
    assert apply_migrations(db) == CURRENT_SCHEMA_VERSION
    assert db.execute('SELECT nonce,ciphertext FROM cloud_sync_event_objects').fetchone()==(b'n'*24,b'c'*16)
    db.execute("INSERT INTO cloud_sync_account_inbox(account_id,event_id,canonical_user_id,scope,server_sequence,device_id,entity_id,entity_type,operation,sync_revision,updated_at,crypto_version,aad_version,nonce,ciphertext,received_at,state,error_code) VALUES('a','123e4567-e89b-42d3-a456-426614174098','123e4567-e89b-42d3-a456-426614174000','account',2,'123e4567-e89b-42d3-a456-426614174001','folder','folder','upsert',1,'now',2,2,?,?,'now','blocked','account_entity_codec_not_activated')",(b'n'*24,b'c'*16));db.commit();db.close()
    db=sqlite3.connect(path);assert apply_migrations(db) == CURRENT_SCHEMA_VERSION
    assert db.execute('SELECT nonce,ciphertext,error_code FROM cloud_sync_account_inbox').fetchone()==(b'n'*24,b'c'*16,'account_entity_codec_not_activated')
    with pytest.raises(sqlite3.IntegrityError):db.execute('UPDATE cloud_sync_account_inbox SET entity_id="changed"')
    db.close()
