from __future__ import annotations

import base64
import os
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config as AlembicConfig
from pydantic import ValidationError
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import DBAPIError, IntegrityError
from test_cloud_auth import migrated_database

from backend.app.cloud.models import EncryptedObject, UserCrypto
from backend.app.cloud.schemas import (CurrentUserCryptoResponse, ObjectEnvelopeDto, PasswordWrappedAmkDto,
                                       RecoveryWrappedAmkDto,
                                       decode_canonical_base64url)


ROOT = Path(__file__).resolve().parents[1]
USER_ONE = '00000000-0000-0000-0000-000000000131'
USER_TWO = '00000000-0000-0000-0000-000000000132'
USER_THREE = '00000000-0000-0000-0000-000000000135'
EVENT_ID = '00000000-0000-0000-0000-000000000133'
BAD_EVENT_ID = '00000000-0000-0000-0000-000000000134'
NONEXISTENT_EVENT_ID = '00000000-0000-0000-0000-000000000198'


def b64(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode('ascii').rstrip('=')


def password_dto() -> dict[str, object]:
    return {
        'crypto_version': 1, 'wrapping_version': 1,
        'kdf': {'kdf_version': 1, 'algorithm': 'argon2id13', 'salt': b64(b'a' * 16), 'opslimit': 2, 'memlimit': 67_108_864},
        'nonce': b64(b'b' * 24), 'ciphertext': b64(b'c' * 48),
    }


def test_c13_wire_dtos_accept_only_canonical_base64url_and_c11_shapes():
    password = PasswordWrappedAmkDto.model_validate(password_dto())
    assert decode_canonical_base64url(password.nonce, expected_length=24) == b'b' * 24
    assert RecoveryWrappedAmkDto.model_validate({
        'crypto_version': 1, 'wrapping_version': 1, 'nonce': b64(b'd' * 24), 'ciphertext': b64(b'e' * 48),
    })
    assert ObjectEnvelopeDto.model_validate({
        'crypto_version': 1, 'aad_version': 1, 'nonce': b64(b'f' * 24), 'ciphertext': b64(b'g' * 16),
    })

    for value in ('a', 'YWJj=', 'YWJj+', 'YWJj/', 'YWJj\n'):
        with pytest.raises(ValidationError):
            PasswordWrappedAmkDto.model_validate({**password_dto(), 'nonce': value})
    for field, value in (('salt', b64(b'a' * 15)), ('nonce', b64(b'b' * 23)), ('ciphertext', b64(b'c' * 47))):
        candidate = password_dto()
        if field == 'salt':
            candidate['kdf'] = {**candidate['kdf'], field: value}  # type: ignore[index]
        else:
            candidate[field] = value
        with pytest.raises(ValidationError):
            PasswordWrappedAmkDto.model_validate(candidate)
    with pytest.raises(ValidationError):
        ObjectEnvelopeDto.model_validate({
            'crypto_version': 1, 'aad_version': 1, 'nonce': b64(b'f' * 24), 'ciphertext': b64(b'g' * 15),
        })
    assert CurrentUserCryptoResponse.model_validate({
        'provisioned': True, 'password': password_dto(), 'recovery': None,
    }).provisioned
    assert not CurrentUserCryptoResponse.model_validate({
        'provisioned': False, 'password': None, 'recovery': None,
    }).provisioned
    with pytest.raises(ValidationError):
        CurrentUserCryptoResponse.model_validate({
            'provisioned': False, 'password': password_dto(), 'recovery': None,
        })


def _drop_all(connection) -> None:
    for table in ('encrypted_blobs', 'encrypted_objects', 'user_crypto', 'sync_events', 'sync_devices', 'sync_user_state', 'cloud_projects',
                  'reserved_usernames', 'user_limit_overrides', 'global_limits', 'registration_settings',
                  'password_reset_tokens', 'email_verification_tokens', 'auth_refresh_tokens', 'auth_sessions', 'admin_totp', 'user_activity',
                  'users', 'alembic_version'):
        connection.execute(text(f'DROP TABLE IF EXISTS {table} CASCADE'))


def _insert_user(connection, user_id: str, username: str) -> None:
    connection.execute(text("""INSERT INTO users(id, username, username_normalized, email, email_normalized,
        email_verified, password_hash, role, status) VALUES
        (:id, :username, :normalized, :email, :email, true, 'hash', 'user', 'active')"""), {
        'id': user_id, 'username': username, 'normalized': username.lower(), 'email': f'{username.lower()}@example.test',
    })


def _insert_event(connection, user_id: str, event_id: str, sequence: int) -> None:
    connection.execute(text("""INSERT INTO sync_events(user_id, event_id, device_id, project_id, entity_id,
        entity_type, operation, revision, updated_at, deleted_at, server_sequence)
        VALUES (:user_id, :event_id, '00000000-0000-0000-0000-000000000199', 'project', 'entity',
        'document', 'upsert', 1, timezone('utc', now()), NULL, :sequence)"""), {
        'user_id': user_id, 'event_id': event_id, 'sequence': sequence,
    })


def _insert_user_crypto(connection, user_id: str, **changes: object) -> None:
    values: dict[str, object] = {
        'user_id': user_id, 'password_crypto_version': 1, 'password_wrapping_version': 1,
        'kdf_version': 1, 'kdf_algorithm': 'argon2id13', 'kdf_salt': b'a' * 16,
        'kdf_opslimit': 2, 'kdf_memlimit': 67_108_864, 'password_nonce': b'b' * 24,
        'password_wrapped_amk': b'c' * 48, 'recovery_crypto_version': None,
        'recovery_wrapping_version': None, 'recovery_nonce': None, 'recovery_wrapped_amk': None,
    }
    values.update(changes)
    connection.execute(text("""INSERT INTO user_crypto(user_id, password_crypto_version, password_wrapping_version,
        kdf_version, kdf_algorithm, kdf_salt, kdf_opslimit, kdf_memlimit, password_nonce, password_wrapped_amk,
        recovery_crypto_version, recovery_wrapping_version, recovery_nonce, recovery_wrapped_amk)
        VALUES (:user_id, :password_crypto_version, :password_wrapping_version, :kdf_version, :kdf_algorithm,
        :kdf_salt, :kdf_opslimit, :kdf_memlimit, :password_nonce, :password_wrapped_amk,
        :recovery_crypto_version, :recovery_wrapping_version, :recovery_nonce, :recovery_wrapped_amk)"""), values)


@pytest.mark.skipif(not os.environ.get('NFPROGRESS_TEST_DATABASE_URL'), reason='requires dedicated real PostgreSQL')
def test_c13_postgresql_migration_constraints_isolation_and_roundtrip(monkeypatch):
    url = os.environ['NFPROGRESS_TEST_DATABASE_URL']
    assert url.startswith('postgresql+psycopg://')
    engine = create_engine(url)
    config = AlembicConfig(str(ROOT / 'alembic.ini'))
    monkeypatch.setenv('NFPROGRESS_DATABASE_URL', url)
    invalid_crypto = [
        ({'kdf_salt': b'a' * 15}, 'ck_user_crypto_kdf_salt_length'),
        ({'kdf_salt': b'a' * 17}, 'ck_user_crypto_kdf_salt_length'),
        ({'password_nonce': b'b' * 23}, 'ck_user_crypto_password_nonce_length'),
        ({'password_nonce': b'b' * 25}, 'ck_user_crypto_password_nonce_length'),
        ({'password_wrapped_amk': b'c' * 47}, 'ck_user_crypto_password_wrapped_amk_length'),
        ({'password_wrapped_amk': b'c' * 49}, 'ck_user_crypto_password_wrapped_amk_length'),
        ({'password_crypto_version': 0}, 'ck_user_crypto_password_crypto_version_positive'),
        ({'password_wrapping_version': -1}, 'ck_user_crypto_password_wrapping_version_positive'),
        ({'kdf_version': 0}, 'ck_user_crypto_kdf_version_positive'),
        ({'kdf_opslimit': 0}, 'ck_user_crypto_kdf_opslimit_positive'),
        ({'kdf_memlimit': -1}, 'ck_user_crypto_kdf_memlimit_positive'),
        ({'recovery_crypto_version': 1}, 'ck_user_crypto_recovery_all_or_none'),
        ({'recovery_crypto_version': 1, 'recovery_wrapping_version': 1, 'recovery_nonce': b'd' * 23,
          'recovery_wrapped_amk': b'e' * 48}, 'ck_user_crypto_recovery_nonce_length'),
        ({'recovery_crypto_version': 1, 'recovery_wrapping_version': 1, 'recovery_nonce': b'd' * 24,
          'recovery_wrapped_amk': b'e' * 47}, 'ck_user_crypto_recovery_wrapped_amk_length'),
    ]
    invalid_user_ids = [f'00000000-0000-0000-0000-000000000{140 + index}' for index in range(len(invalid_crypto))]
    try:
        with engine.begin() as connection:
            _drop_all(connection)
        command.upgrade(config, 'c9_sync_protocol')
        with engine.begin() as connection:
            _insert_user(connection, USER_ONE, 'C13 One')
            _insert_user(connection, USER_TWO, 'C13 Two')
            _insert_user(connection, USER_THREE, 'C13 Three')
            connection.execute(text("INSERT INTO cloud_projects(user_id, project_id) VALUES (:user_id, 'c13-project')"), {'user_id': USER_ONE})
            _insert_event(connection, USER_ONE, EVENT_ID, 1)
            _insert_event(connection, USER_TWO, EVENT_ID, 1)
            _insert_event(connection, USER_THREE, EVENT_ID, 1)
            _insert_event(connection, USER_TWO, BAD_EVENT_ID, 2)
            for index, user_id in enumerate(invalid_user_ids):
                _insert_user(connection, user_id, f'C13 Invalid {index}')
        command.upgrade(config, 'c13_encrypted_cloud_schema')
        with engine.begin() as connection:
            _insert_user_crypto(connection, USER_ONE, recovery_crypto_version=1, recovery_wrapping_version=1,
                                recovery_nonce=b'd' * 24, recovery_wrapped_amk=b'e' * 48)
            _insert_user_crypto(connection, USER_TWO)
            _insert_user_crypto(connection, USER_THREE)
            for user_id, byte in ((USER_ONE, b'f'), (USER_TWO, b'g'), (USER_THREE, b'i')):
                connection.execute(text("""INSERT INTO encrypted_objects(user_id,event_id,crypto_version,aad_version,nonce,ciphertext)
                    VALUES (:user_id,:event_id,1,1,:nonce,:ciphertext)"""), {
                    'user_id': user_id, 'event_id': EVENT_ID, 'nonce': b'h' * 24, 'ciphertext': byte * 16,
                })

        with engine.connect() as connection:
            inspector = inspect(connection)
            assert {column['name'] for column in inspector.get_columns('user_crypto')} == {
                'user_id', 'password_crypto_version', 'password_wrapping_version', 'kdf_version', 'kdf_algorithm',
                'kdf_salt', 'kdf_opslimit', 'kdf_memlimit', 'password_nonce', 'password_wrapped_amk',
                'recovery_crypto_version', 'recovery_wrapping_version', 'recovery_nonce', 'recovery_wrapped_amk',
                'created_at', 'updated_at',
            }
            assert {column['name'] for column in inspector.get_columns('encrypted_objects')} == {
                'user_id', 'event_id', 'crypto_version', 'aad_version', 'nonce', 'ciphertext', 'stored_at',
            }
            assert set(UserCrypto.__table__.columns.keys()) == {column['name'] for column in inspector.get_columns('user_crypto')}
            assert set(EncryptedObject.__table__.columns.keys()) == {column['name'] for column in inspector.get_columns('encrypted_objects')}
            assert {'payload', 'ciphertext', 'content', 'nonce'}.isdisjoint({column['name'] for column in inspector.get_columns('sync_events')})

        with engine.connect() as connection:
            for user_id, (values, constraint_name) in zip(invalid_user_ids, invalid_crypto, strict=True):
                with pytest.raises(IntegrityError) as error, connection.begin_nested():
                    _insert_user_crypto(connection, user_id, **values)
                assert error.value.orig.diag.constraint_name == constraint_name
            for values in ({'nonce': b'h' * 23}, {'nonce': b'h' * 25}, {'ciphertext': b'i' * 15},
                           {'crypto_version': 0}, {'aad_version': 0}):
                with pytest.raises(IntegrityError), connection.begin_nested():
                    connection.execute(text("""INSERT INTO encrypted_objects(user_id,event_id,crypto_version,aad_version,nonce,ciphertext)
                        VALUES (:user_id,:event_id,:crypto_version,:aad_version,:nonce,:ciphertext)"""), {
                        'user_id': USER_TWO, 'event_id': BAD_EVENT_ID, 'crypto_version': 1, 'aad_version': 1,
                        'nonce': b'h' * 24, 'ciphertext': b'i' * 16, **values,
                    })

            assert connection.execute(text("SELECT count(*) FROM sync_events WHERE event_id = :event_id"), {
                'event_id': NONEXISTENT_EVENT_ID,
            }).scalar_one() == 0
            with pytest.raises(IntegrityError), connection.begin_nested():
                connection.execute(text("""INSERT INTO encrypted_objects(user_id,event_id,crypto_version,aad_version,nonce,ciphertext)
                    VALUES (:user_id,:event_id,1,1,:nonce,:ciphertext)"""), {
                    'user_id': USER_TWO, 'event_id': NONEXISTENT_EVENT_ID, 'nonce': b'h' * 24, 'ciphertext': b'i' * 16,
                })

            assert connection.execute(text("SELECT count(*) FROM sync_events WHERE user_id = :user_id AND event_id = :event_id"), {
                'user_id': USER_TWO, 'event_id': BAD_EVENT_ID,
            }).scalar_one() == 1
            assert connection.execute(text("SELECT count(*) FROM sync_events WHERE user_id = :user_id AND event_id = :event_id"), {
                'user_id': USER_ONE, 'event_id': BAD_EVENT_ID,
            }).scalar_one() == 0
            with pytest.raises(IntegrityError), connection.begin_nested():
                connection.execute(text("""INSERT INTO encrypted_objects(user_id,event_id,crypto_version,aad_version,nonce,ciphertext)
                    VALUES (:user_id,:event_id,1,1,:nonce,:ciphertext)"""), {
                    'user_id': USER_ONE, 'event_id': BAD_EVENT_ID, 'nonce': b'h' * 24, 'ciphertext': b'i' * 16,
                })

        with engine.begin() as connection:
            connection.execute(text('DELETE FROM sync_events WHERE user_id = :user_id AND event_id = :event_id'), {
                'user_id': USER_ONE, 'event_id': EVENT_ID,
            })
            assert connection.execute(text('SELECT count(*) FROM encrypted_objects WHERE user_id = :user_id AND event_id = :event_id'), {
                'user_id': USER_ONE, 'event_id': EVENT_ID,
            }).scalar_one() == 0
            assert connection.execute(text('SELECT count(*) FROM encrypted_objects WHERE user_id = :user_id AND event_id = :event_id'), {
                'user_id': USER_TWO, 'event_id': EVENT_ID,
            }).scalar_one() == 1
            assert connection.execute(text('SELECT count(*) FROM encrypted_objects WHERE user_id = :user_id AND event_id = :event_id'), {
                'user_id': USER_THREE, 'event_id': EVENT_ID,
            }).scalar_one() == 1

        with engine.begin() as connection:
            connection.execute(text('DELETE FROM users WHERE id = :id'), {'id': USER_THREE})
            assert connection.execute(text('SELECT count(*) FROM user_crypto WHERE user_id = :id'), {'id': USER_THREE}).scalar_one() == 0
            assert connection.execute(text('SELECT count(*) FROM encrypted_objects WHERE user_id = :id'), {'id': USER_THREE}).scalar_one() == 0
            assert connection.execute(text('SELECT count(*) FROM encrypted_objects WHERE user_id = :id'), {'id': USER_TWO}).scalar_one() == 1

        command.downgrade(config, 'c9_sync_protocol')
        with engine.connect() as connection:
            assert not {'user_crypto', 'encrypted_objects'} & set(inspect(connection).get_table_names())
            assert connection.execute(text('SELECT count(*) FROM sync_events WHERE user_id = :id'), {'id': USER_TWO}).scalar_one() == 2
            assert connection.execute(text('SELECT count(*) FROM users WHERE id = :id'), {'id': USER_TWO}).scalar_one() == 1
            assert connection.execute(text('SELECT project_id FROM cloud_projects WHERE user_id = :id'), {'id': USER_ONE}).scalar_one() == 'c13-project'
        command.upgrade(config, 'c13_encrypted_cloud_schema')
        with engine.connect() as connection:
            assert connection.execute(text('SELECT version_num FROM alembic_version')).scalar_one() == 'c13_encrypted_cloud_schema'
    finally:
        with engine.begin() as connection:
            _drop_all(connection)
        engine.dispose()


def test_sync_storage_upgrade_preserves_history_and_unique_cursor(migrated_database):
    engine = migrated_database
    config = AlembicConfig(str(ROOT / 'alembic.ini'))
    payloads = [os.urandom(size) for size in (16, 3000, 9000)]
    history = text('''SELECT server_sequence, nonce, ciphertext FROM sync_events
                      JOIN encrypted_objects USING (user_id, event_id) ORDER BY server_sequence''')
    storage = text("""SELECT a.attstorage, a.attstattarget, coalesce('toast_tuple_target=4080' = ANY(c.reloptions), false),
                             to_regclass('public.ix_sync_events_user_sequence') IS NOT NULL
                      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
                      WHERE c.oid = 'public.encrypted_objects'::regclass AND a.attname = 'ciphertext'""")
    command.downgrade(config, 'game_loss_v2')
    with engine.begin() as db:
        _insert_user(db, USER_ONE, 'Storage')
        for seq, payload in enumerate(payloads, 1):
            event_id = f'00000000-0000-0000-0000-{seq:012d}'
            _insert_event(db, USER_ONE, event_id, seq)
            db.execute(text('''INSERT INTO encrypted_objects
                (user_id,event_id,crypto_version,aad_version,nonce,ciphertext)
                VALUES (:owner,:event,1,1,:nonce,:data)'''),
                dict(owner=USER_ONE, event=event_id, nonce=os.urandom(24), data=payload))
        before = db.execute(history).all()
        assert db.execute(storage).one() == ('x', -1, False, True)
        db.execute(text('ALTER TABLE sync_events DROP CONSTRAINT uq_sync_events_user_sequence'))
    with pytest.raises(DBAPIError, match='Missing valid unique sync sequence index'):
        command.upgrade(config, 'head')
    with engine.begin() as db:
        assert db.execute(storage).one() == ('x', -1, False, True)
        db.execute(text('ALTER TABLE sync_events ADD CONSTRAINT uq_sync_events_user_sequence '
                        'UNIQUE (user_id, server_sequence)'))
        db.execute(text('DROP INDEX ix_sync_events_user_sequence'))
        db.execute(text('CREATE INDEX ix_sync_events_user_sequence ON sync_events (event_id)'))
    with pytest.raises(DBAPIError, match='Unexpected sync sequence index definition'):
        command.upgrade(config, 'head')
    with engine.begin() as db:
        assert db.execute(storage).one() == ('x', -1, False, True)
        # A DBA may have already removed the duplicate on an existing deployment.
        db.execute(text('DROP INDEX ix_sync_events_user_sequence'))
    for _ in range(2):
        command.upgrade(config, 'head')
        command.upgrade(config, 'head')
        with engine.connect() as db:
            assert db.execute(storage).one() == ('e', 1, True, False)
            assert db.execute(history).all() == before
            with db.begin_nested() as probe:
                _insert_event(db, USER_ONE, BAD_EVENT_ID, 4)
                db.execute(text("""INSERT INTO encrypted_objects
                    (user_id,event_id,crypto_version,aad_version,nonce,ciphertext)
                    VALUES (:owner,:event,1,1,:nonce,:data)"""),
                    dict(owner=USER_ONE, event=BAD_EVENT_ID, nonce=os.urandom(24), data=payloads[-1]))
                assert db.execute(history).all()[-1].ciphertext == payloads[-1]
                probe.rollback()
            with pytest.raises(IntegrityError, match='uq_sync_events_user_sequence'):
                _insert_event(db, USER_ONE, BAD_EVENT_ID, 1)
        command.downgrade(config, 'game_loss_v2')
        with engine.connect() as db:
            assert db.execute(storage).one() == ('x', -1, False, True)
            assert db.execute(history).all() == before


def test_streak_reader_upgrade_preserves_encrypted_game_history(migrated_database):
    config = AlembicConfig(str(ROOT / 'alembic.ini'))
    command.downgrade(config, 'document_delta')
    history = text("""SELECT to_jsonb(e) - 'format_profile' - 'producer_app_version', o.*
                      FROM sync_events e JOIN encrypted_objects o USING(user_id,event_id)""")
    with migrated_database.begin() as db:
        _insert_user(db, USER_ONE, 'Upgrade')
        _insert_event(db, USER_ONE, EVENT_ID, 1)
        db.execute(text("UPDATE sync_events SET project_id=NULL, entity_type='account_game', "
                        "entity_id='game:' || event_id::text"))
        db.execute(text("""INSERT INTO encrypted_objects
            (user_id,event_id,crypto_version,aad_version,nonce,ciphertext)
            VALUES (:owner,:event,2,2,:nonce,:data)"""),
            dict(owner=USER_ONE, event=EVENT_ID, nonce=os.urandom(24), data=os.urandom(100)))
        before = db.execute(history).one()
    with pytest.raises(RuntimeError, match='version 22 auto-freeze reader support'):
        command.downgrade(config, 'game_reconcile_events')
    command.upgrade(config, 'head')
    command.upgrade(config, 'head')
    with pytest.raises(RuntimeError, match='version 23 streak reward reader support'):
        command.downgrade(config, 'document_delta')
    with migrated_database.connect() as db:
        assert db.execute(history).one() == before


def test_project_lookup_upgrade_preserves_long_ids_and_cursor_index(migrated_database):
    config = AlembicConfig(str(ROOT / 'alembic.ini'))
    engine = migrated_database
    command.downgrade(config, 'sync_storage')
    with engine.begin() as db:
        _insert_user(db, USER_ONE, 'Lookup')
        _insert_event(db, USER_ONE, EVENT_ID, 1)
        # Both identifiers can reach 2 KiB independently. Use distinct code points
        # so the test doesn't depend on a compressible repeated string.
        identifier = ''.join(chr(0x20000 + i) for i in range(512))
        db.execute(text('UPDATE sync_events SET project_id=:p, entity_id=:e, entity_type=:t'),
                   dict(p=identifier, e=identifier[::-1], t=identifier[:128]))
        history = text("""SELECT to_jsonb(e) - 'format_profile' - 'producer_app_version'
                          FROM sync_events e ORDER BY user_id, server_sequence""")
        before = db.execute(history).all()
        db.execute(text('CREATE INDEX ix_sync_events_project_type ON sync_events (entity_id)'))
    with pytest.raises(DBAPIError, match='Unexpected sync project index definition'):
        command.upgrade(config, 'head')
    with engine.begin() as db:
        db.execute(text('DROP INDEX ix_sync_events_project_type'))
    for _ in range(2):
        command.upgrade(config, 'head')
        command.upgrade(config, 'head')
        with engine.connect() as db:
            indexes = {i['name']: i for i in inspect(db).get_indexes('sync_events')}
            assert indexes['ix_sync_events_project_type']['column_names'] == [
                'user_id', 'project_id', 'entity_type',
            ]
            assert indexes['uq_sync_events_user_sequence']['unique']
            assert db.execute(history).all() == before
        command.downgrade(config, 'sync_storage')
        with engine.connect() as db:
            assert db.scalar(text("SELECT to_regclass('public.ix_sync_events_project_type')")) is None
            assert db.execute(history).all() == before


@pytest.mark.parametrize('previous', ['game_savings', 'sync_project_lookup', 'merge_sync_game', 'admin_activity', 'game_merge_events', 'game_reconcile_events'])
def test_merge_both_sync_histories(migrated_database, previous):
    config = AlembicConfig(str(ROOT / 'alembic.ini'))
    command.downgrade(config, 'game_loss_v2')
    command.upgrade(config, previous)
    with migrated_database.begin() as db:
        _insert_user(db, USER_ONE, 'Upgrade')
        _insert_event(db, USER_ONE, EVENT_ID, 1)
    command.upgrade(config, 'head')
    command.upgrade(config, 'head')
    with migrated_database.connect() as db:
        assert db.execute(text('SELECT version_num FROM alembic_version')).scalar_one() == 'local_streak_events'
        assert db.scalar(text('SELECT server_sequence FROM sync_events WHERE event_id=:event'), {'event': EVENT_ID}) == 1
        assert db.scalar(text("SELECT to_regclass('public.ix_sync_events_project_type')")) is not None
        columns = {col['name'] for col in inspect(db).get_columns('sync_devices')}
        assert {'account_game_savings_events', 'account_game_merge_events', 'account_game_reconcile_events', 'account_game_auto_freeze_events', 'account_game_streak_reward_events', 'account_game_activity_events', 'account_game_local_streak_events'} <= columns
