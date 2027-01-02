"""Compatibility metadata on independent encrypted records and the storage upgrade."""
from uuid import uuid4

from alembic import command
from alembic.config import Config
from fastapi import HTTPException, Request
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import inspect, text
from sqlalchemy.exc import OperationalError

from backend.app.cloud.models import EncryptedBlob, SyncEvent, WebPreferences, WorkPosition
from backend.app.cloud.sync_profiles import read_profile, read_producers
from backend.app.config import RuntimeConfig
from backend.app.main import create_app
from test_cloud_auth import AUTH_SECRET, ROOT, _database_url, create_user, login, migrated_database
from test_cloud_encrypted_blobs import _headers as cover_headers
from test_cloud_encrypted_sync import _object
from test_cloud_work_positions import PATH, SYNC, _envelope, _workspace


PROFILE = 'X-Worta-Sync-Profile'
PRODUCERS = 'X-Worta-Producers'
MARKED = {PROFILE: '1', PRODUCERS: '6.2.0'}
PREFERENCES = SYNC + '/preferences'
PREVIOUS = 'game_streak_reward_events'


def test_unambiguous_provenance_headers():
    def request(*pairs):
        return Request({'type': 'http', 'headers': [(k.lower().encode(), v.encode()) for k, v in pairs]})

    profile, versions = (PROFILE, '1'), (PRODUCERS, '6.2.0')
    assert read_profile(request()) is None
    assert read_producers(request(), 2) == [None, None]
    assert read_producers(request(profile), 0) == []
    assert read_producers(request(profile, (PRODUCERS, '6.2.0,-,7.19.40')), 3) == ['6.2.0', None, '7.19.40']
    malformed = [(profile, profile, versions), (profile, versions, versions), (versions,), (profile,),
                 ((PROFILE, '01'), versions), ((PROFILE, '1,1'), versions)]
    for value in ('6.2', '6.2.03', '6.2.0,6.2.1', '', ' 6.2.0', '6.2.0-beta', '6.2.12345', '6.2.0\n'):
        malformed.append((profile, (PRODUCERS, value)))
    for pairs in malformed:
        with pytest.raises(HTTPException) as error:
            read_producers(request(*pairs), 1)
        assert error.value.status_code == 422


def _preferences(revision):
    encrypted = _object(bytes([revision]) * 24, bytes([revision]) * 1040)
    return dict(revision=revision, object=dict(encrypted, crypto_version=2, aad_version=2))


@pytest.fixture()
def records(migrated_database, tmp_path):
    create_user(migrated_database)
    config = RuntimeConfig(data_dir=tmp_path, environment='test', database_url=_database_url(),
                           auth_secret=AUTH_SECRET, cloud_blob_dir=tmp_path / 'blobs')
    with TestClient(create_app(config)) as client:
        token = login(client).json()['access_token']
        headers, device, push = _workspace(client, token)
        position = PATH + push('document')
        cover = f'/api/v1/cloud/projects/project-1/covers/{uuid4()}'
        yield client, migrated_database, headers, device, {
            'web_preferences': (PREFERENCES, dict(headers=headers, json=_preferences(1))),
            'work_positions': (position, dict(headers=headers, json=_envelope())),
            'encrypted_blobs': (cover, dict(headers=cover_headers(token), content=b'x' * 16)),
        }


def _unsupported(response):
    assert response.status_code == 409
    assert set(response.json()) == {'detail'}
    assert response.json()['detail']['code'] == 'sync_format_unsupported'


@pytest.mark.parametrize('table', ['web_preferences', 'work_positions', 'encrypted_blobs'])
def test_independent_profile_barriers_and_retry_preservation(records, table):
    client, engine, headers, device, objects = records
    for kind, (url, args) in objects.items():
        extra = args['headers']
        _unsupported(client.get(url, headers={**headers, PROFILE: '2'}))
        _unsupported(client.put(url, **{**args, 'headers': {**extra, **MARKED, PROFILE: '2'}}))
        assert client.put(url, **{**args, 'headers': {**extra, **MARKED}}).status_code == 200
        # Older unmarked retries preserve the original publisher. Preferences keep
        # their strict compare-and-swap semantics even when the bytes match.
        expected = 409 if kind == 'web_preferences' else 200
        assert client.put(url, **args).status_code == expected
        retry = client.put(url, **{**args, 'headers': {**extra, PROFILE: '1', PRODUCERS: '7.0.0'}})
        assert retry.status_code == expected
        if kind == 'encrypted_blobs':
            assert retry.json()['duplicate'] is True
        assert client.get(url, headers=headers).status_code == 200
        with engine.connect() as db:
            assert db.execute(text(f'SELECT format_profile,producer_app_version FROM {kind}')).one() == (1, '6.2.0')
    url, args = objects[table]
    with engine.begin() as db:
        db.execute(text(f'UPDATE {table} SET format_profile=2'))
        original = db.execute(text(f'SELECT * FROM {table}')).one()
    for extra in ({}, MARKED):
        _unsupported(client.get(url, headers={**headers, PROFILE: '1'} if extra else headers))
        _unsupported(client.put(url, **{**args, 'headers': {**args['headers'], **extra}}))
        if table == 'web_preferences':
            _unsupported(client.put(url, headers={**headers, **extra}, json=_preferences(2)))
    with engine.connect() as db:
        assert db.execute(text(f'SELECT * FROM {table}')).one() == original
    for kind, (path, _) in objects.items():
        if kind != table:
            assert client.get(path, headers=headers).status_code == 200
    params = dict(device_id=device, since=0, protocol_version=3, encrypted_sync_version=3)
    assert client.get(SYNC + '/pull', headers=headers, params=params).json()['next_cursor'] == 1


def test_preferences_track_each_revision_and_positions_require_readable_parent(records):
    client, engine, headers, _, objects = records
    for version, revision in [('6.2.0', 1), ('7.0.0', 2), ('-', 3), (None, 4)]:
        extra = {} if version is None else {PROFILE: '1', PRODUCERS: version}
        assert client.put(PREFERENCES, headers={**headers, **extra}, json=_preferences(revision)).json() == revision
        assert client.get(PREFERENCES, headers=headers).json() == _preferences(revision)
        with engine.connect() as db:
            assert db.execute(text('SELECT format_profile,producer_app_version FROM web_preferences')).one() == (
                1 if version else None, None if version == '-' else version)
    url, args = objects['work_positions']
    with engine.begin() as db:
        db.execute(text('UPDATE sync_events SET format_profile=2'))
    _unsupported(client.put(url, **args))
    _unsupported(client.get(url, headers=headers))
    with engine.connect() as db:
        assert db.scalar(text('SELECT count(*) FROM work_positions')) == 0


def test_work_position_is_unavailable_without_a_readable_source_envelope(records):
    client, engine, auth, _, objects = records
    url, args = objects['work_positions']
    assert client.put(url, **args).status_code == 200
    for statement in ('UPDATE encrypted_objects SET aad_version=3', 'DELETE FROM encrypted_objects'):
        with engine.begin() as db:
            db.execute(text(statement))
        _unsupported(client.get(url, headers=auth))
        _unsupported(client.put(url, **args))
    with engine.connect() as db:
        assert db.scalar(text('SELECT count(*) FROM work_positions')) == 1


def test_registry_refuses_changes_to_partially_readable_account_but_retains_receipts(records):
    client, engine, headers, device, _ = records
    root = '/api/v1/cloud/projects'
    registry = root + '/bootstrap'
    pending = root + '/pending/bootstrap'
    registration = {'bootstrap_id': str(uuid4()), 'device_id': device}
    complete = {**registration, 'initial_event_count': 0, 'initial_max_server_sequence': 0}
    assert client.post(root + '/legacy', headers=headers).status_code == 200
    assert client.post(pending, headers=headers, json=registration).status_code == 200
    before = client.get(registry, headers=headers).json()
    active = next(project for project in before['projects'] if project['project_id'] == 'project-1')
    with engine.begin() as db:
        db.execute(text('UPDATE sync_events SET format_profile=2'))
    for auth in [headers, {**headers, PROFILE: '1', 'X-Worta-Selective': '1'}]:
        _unsupported(client.post(root + '/new', headers=auth))
        _unsupported(client.delete(root + '/legacy', headers=auth))
        _unsupported(client.post(root + '/new/bootstrap', headers=auth, json=registration))
        _unsupported(client.post(pending + '/complete', headers=auth, json=complete))
        assert client.post(root + '/legacy', headers=auth).status_code == 200
        assert client.delete(root + '/absent', headers=auth).status_code == 204
        assert client.post(pending, headers=auth, json=registration).status_code == 200
        receipt = {**complete, 'bootstrap_id': active['bootstrap_id']}
        assert client.post(root + '/project-1/bootstrap/complete', headers=auth, json=receipt).status_code == 200
    assert client.get(registry, headers=headers).json() == before
    create_user(engine, username='OtherUser', email='other@example.test')
    other = {'Authorization': 'Bearer ' + login(client, 'OtherUser').json()['access_token']}
    _unsupported(client.post(root + '/new', headers={**other, PROFILE: '2'}))
    assert client.post(root + '/new', headers=other).status_code == 200
    assert client.delete(root + '/new', headers=other).status_code == 204


def test_upgrade_preserves_legacy_bytes_and_downgrade_refuses_metadata_loss(records):
    client, engine, headers, _, objects = records
    config = Config(str(ROOT / 'alembic.ini'))
    for url, args in objects.values():
        assert client.put(url, **args).status_code == 200
    models = (SyncEvent, WebPreferences, WorkPosition, EncryptedBlob)
    command.downgrade(config, PREVIOUS)
    with engine.connect() as db:
        original = {model.__tablename__: db.execute(text(f'SELECT * FROM {model.__tablename__}')).one()
                    for model in models}
        ciphertext = db.execute(text('SELECT * FROM encrypted_objects')).one()
    command.upgrade(config, 'head')
    command.upgrade(config, 'head')
    with engine.connect() as db:
        assert db.execute(text('SELECT * FROM encrypted_objects')).one() == ciphertext
        for model in models:
            table = model.__tablename__
            assert {c['name'] for c in inspect(db).get_columns(table)} == set(model.__table__.columns.keys())
            assert db.execute(text(f'SELECT * FROM {table}')).one() == (*original[table], None, None)
        index = next(i for i in inspect(db).get_indexes('sync_events') if i['name'] == 'ix_sync_events_unsupported_profile')
        assert index['column_names'] == ['user_id', 'entity_type', 'server_sequence']
        assert 'format_profile <> 1' in index['dialect_options']['postgresql_where']
        db.execute(text('UPDATE work_positions SET format_profile=1'))
        with pytest.raises(OperationalError) as locked:
            command.downgrade(config, PREVIOUS)
        assert locked.value.orig.sqlstate == '55P03'
    for url, _ in objects.values():
        assert client.get(url, headers=headers).status_code == 200
    for table in original:
        with engine.begin() as db:
            db.execute(text(f"UPDATE {table} SET format_profile=1, producer_app_version='6.2.0'"))
        with pytest.raises(RuntimeError, match=f'sync provenance or format requirements in {table}'):
            command.downgrade(config, PREVIOUS)
        with engine.begin() as db:
            assert db.scalar(text('SELECT version_num FROM alembic_version')) == 'local_streak_events'
            assert db.execute(text(f'SELECT * FROM {table}')).one() == (*original[table], '6.2.0', 1)
            db.execute(text(f'UPDATE {table} SET format_profile=NULL, producer_app_version=NULL'))
    command.downgrade(config, PREVIOUS)
    with engine.connect() as db:
        for table in original:
            assert db.execute(text(f'SELECT * FROM {table}')).one() == original[table]
    command.upgrade(config, 'head')


def test_cover_with_new_envelope_is_not_delivered_as_baseline(records):
    client, engine, headers, _, objects = records
    url, args = objects['encrypted_blobs']
    assert client.put(url, **args).status_code == 200
    with engine.begin() as db:
        db.execute(text('UPDATE encrypted_blobs SET crypto_version=2'))
    result = client.get(url, headers=headers)
    assert result.status_code == 409 and result.json()['detail']['code'] == 'sync_format_unsupported'
