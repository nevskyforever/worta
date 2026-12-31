"""Cloud storage allowances on isolated PostgreSQL with actual HTTP clients."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from threading import Barrier
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import inspect, text
from sqlalchemy.exc import IntegrityError, OperationalError

from test_cloud_admin import _admin, _headers as admin_headers
from test_cloud_auth import ROOT, cloud_client, create_user, login, migrated_database
from test_cloud_c18_content_note_gate import capabilities
from test_cloud_c18_document_acceptance import support
from test_cloud_c18_map_gate import map_capabilities
from test_cloud_encrypted_blobs import _headers as blob_headers
from test_cloud_encrypted_sync import _device, _enable, _encrypted_request, _event, _headers, _object
from test_cloud_work_positions import PATH, _envelope, _workspace
from test_web_workspace_push import workspace_sender


ACCOUNT = '/api/v1/account/storage'
ADMIN = '/api/v1/admin/storage'
USERS = '/api/v1/admin/users'
PUSH = '/api/v1/sync/encrypted/push'
COVERS = '/api/v1/cloud/projects/project-1/covers/'
DEFAULT_BYTES = 25 * 1024 * 1024


def _setup(client, engine):
    user = create_user(engine)
    token = login(client).json()['access_token']
    device = _device(client, token)
    _enable(client, token)
    return user, token, device


def _global(engine, quota):
    with engine.begin() as db:
        db.execute(text('UPDATE global_limits SET storage_quota_bytes=:quota'), {'quota': quota})


def _usage(client, headers, used, quota):
    response = client.get(ACCOUNT, headers=headers)
    assert response.status_code == 200 and response.headers['cache-control'] == 'no-store'
    assert response.json() == dict(used_bytes=used, quota_bytes=quota, free_bytes=max(0, quota - used))


def _denied(response):
    assert response.status_code == 409, response.text
    assert response.json()['detail']['code'] == 'cloud_storage_quota_exceeded'


def test_storage_admin_separate_limits_filter_and_isolation(cloud_client, monkeypatch):
    client, engine = cloud_client
    user, token, device = _setup(client, engine)
    writer = _headers(token)
    _admin(engine, monkeypatch)
    admin = admin_headers(client)
    internal = USERS + f'/{user}/storage'
    projects = USERS + f'/{user}/limits'
    assert client.get(ACCOUNT).status_code == 401
    assert client.get(ACCOUNT, headers=admin).status_code == 403
    assert client.get(ADMIN, headers=writer).status_code == 403
    assert client.put(internal, headers=writer, json={'quota_bytes': 0}).status_code == 403
    assert client.get(ADMIN, headers=admin).json() == {'quota_bytes': DEFAULT_BYTES}
    _usage(client, writer, 0, DEFAULT_BYTES)
    for endpoint in [ADMIN, internal]:
        for invalid in [True, -1, 2**53, '123', 2.5]:
            assert client.put(endpoint, headers=admin, json={'quota_bytes': invalid}).status_code == 422
        assert client.put(endpoint, headers=admin, json={}).status_code == 422
        assert client.put(endpoint, headers=admin, json={'quota_bytes': 1, 'extra': 1}).status_code == 422
    assert client.put(ADMIN, headers=admin, json={'quota_bytes': None}).status_code == 422
    assert client.put(ADMIN, headers=admin, json={'quota_bytes': 2**53 - 1}).status_code == 200
    _usage(client, writer, 0, 2**53 - 1)
    assert client.put(ADMIN, headers=admin, json={'quota_bytes': 50}).json() == {'quota_bytes': 50}
    assert client.post(PUSH, headers=writer,
        json=_encrypted_request(device, (_event(), _object(ciphertext=b'x' * 16)))).status_code == 200

    def warnings():
        result = client.get(USERS, headers=admin, params={'storage_warning': True, 'limit': 1}).json()
        assert result['total'] == len(result['users'])
        return result['users']

    row, = warnings()
    assert row['id'] == str(user)
    assert row['storage'] == dict(used_bytes=40, quota_bytes=50, free_bytes=10, override_bytes=None)
    assert client.put(internal, headers=admin, json={'quota_bytes': 51}).json()['free_bytes'] == 11
    assert not warnings()
    assert client.patch(projects, headers=admin, json={'max_cloud_projects_override': 3}).status_code == 200
    assert client.put(internal, headers=admin, json={'quota_bytes': 0}).json() == dict(
        used_bytes=40, quota_bytes=0, free_bytes=0, override_bytes=0)
    _denied(client.post(PUSH, headers=writer, json=_encrypted_request(device, (_event(), _object()))))
    assert client.get('/api/v1/account/limits', headers=writer).json() == {'max_cloud_projects': 3}
    assert client.patch(projects, headers=admin, json={'max_cloud_projects_override': None}).status_code == 200
    _usage(client, writer, 40, 0)
    assert warnings()[0]['storage']['override_bytes'] == 0
    assert client.patch(projects, headers=admin, json={'max_cloud_projects_override': 0}).status_code == 200
    assert client.put(internal, headers=admin, json={'quota_bytes': None}).json()['override_bytes'] is None
    assert client.get('/api/v1/account/limits', headers=writer).json() == {'max_cloud_projects': 0}
    assert client.put(ADMIN, headers=admin, json={'quota_bytes': 0}).status_code == 200
    _usage(client, writer, 40, 0)
    assert client.get(USERS, headers=admin, params={'storage_warning': True, 'limit': 1}).json()['total'] == 2
    create_user(engine, username='OtherUser', email='other@example.test')
    _usage(client, _headers(login(client, 'OtherUser').json()['access_token']), 0, 0)
    create_user(engine, username='Unsigned', email='unsigned@example.test', accept_legal=False)
    assert client.get(ACCOUNT, headers=_headers(login(client, 'Unsigned').json()['access_token'])).status_code == 451


@pytest.mark.parametrize('level', [1, 2])
def test_storage_delegated_permissions(cloud_client, monkeypatch, level):
    client, engine = cloud_client
    owner = _admin(engine, monkeypatch)
    user = create_user(engine)
    deputy = create_user(engine, username='Deputy', email='deputy@example.test')
    with engine.begin() as db:
        db.execute(text("UPDATE users SET role='admin',admin_level=:level,email_verified=true WHERE id=:uid"),
                   {'level': level, 'uid': deputy})
    auth = admin_headers(client, 'Deputy')
    expected = 200 if level == 2 else 403
    assert client.get(ADMIN, headers=auth).status_code == expected
    for url in [ADMIN, USERS + f'/{user}/storage']:
        assert client.put(url, headers=auth, json={'quota_bytes': 100}).status_code == expected
    for target in [owner, deputy]:
        assert client.put(USERS + f'/{target}/storage', headers=auth, json={'quota_bytes': 0}).status_code == 403


def test_storage_history_batch_rollback_retry_deletion_and_read(cloud_client):
    client, engine = cloud_client
    _, token, device = _setup(client, engine)
    auth = _headers(token)
    _global(engine, 80)

    def push(*events, size=16):
        return client.post(PUSH, headers=auth,
            json=_encrypted_request(device, *((event, _object(ciphertext=b'x' * size)) for event in events)))

    first, second, third = _event(), _event(revision=2), _event(revision=3)
    assert push(first).json()['current_cursor'] == 1
    _denied(push(first, second, third))
    _usage(client, auth, 40, 80)
    mixed = push(first, second).json()
    assert mixed['current_cursor'] == 2 and [r['duplicate'] for r in mixed['results']] == [True, False]
    _usage(client, auth, 80, 80)
    _global(engine, 0)
    assert push(second).json()['results'][0]['duplicate']
    assert push(second, size=17).json()['detail']['code'] == 'sync_event_id_conflict'
    _denied(push(third))
    delete = _event(operation='delete', deleted_at=first['updated_at'], revision=3)
    _denied(push(delete, size=8192))
    _denied(push(dict(delete, entity_id='absent')))
    _denied(push(dict(delete, revision=2)))
    assert push(delete).json()['current_cursor'] == 3
    assert push(delete).json()['results'][0]['duplicate']
    _denied(push(dict(delete, event_id=str(uuid4()), revision=4)))
    _usage(client, auth, 120, 0)
    with engine.begin() as db:
        db.execute(text('DELETE FROM global_limits'))
    assert client.get(ACCOUNT, headers=auth).status_code == 503
    assert push(third).status_code == 503
    assert push(first).json()['results'][0]['duplicate']
    with engine.begin() as db:
        db.execute(text('INSERT INTO global_limits(id,max_cloud_projects,storage_quota_bytes) VALUES(1,20,0)'))
    response = client.get('/api/v1/sync/encrypted/pull', headers=auth,
        params=dict(device_id=device, since=0, protocol_version=1, encrypted_sync_version=1))
    assert response.status_code == 200 and len(response.json()['items']) == 3
    assert client.delete('/api/v1/cloud/projects/project-1', headers=auth).status_code == 204
    assert push(first).json()['results'][0]['duplicate']
    _usage(client, auth, 120, 0)


def test_storage_workspace_rollback_preserves_cursor(cloud_client):
    client, auth, _, _, _, send = workspace_sender(cloud_client)
    engine = cloud_client[1]
    stage = _event(entity_id='S1', entity_type='stage')
    order = _event(entity_id='stage_order', entity_type='stage_order')
    _global(engine, 85)
    _denied(send(stage, 0, order))
    _usage(client, auth, 0, 85)
    _global(engine, 86)
    assert send(stage, 0, order).json()['current_cursor'] == 2
    assert all(r['duplicate'] for r in send(stage, 0, order).json()['results'])
    _usage(client, auth, 86, 86)


def test_storage_web_create_rolls_back_project_and_fails_closed(cloud_client):
    client, auth, device, api, _, send = workspace_sender(cloud_client)
    engine = cloud_client[1]
    for kind, body in [('note', capabilities), ('map', map_capabilities)]:
        assert client.put(api + kind + '-reader-capabilities', headers=auth, json=body(device)).status_code == 204
    support(client, auth, device)
    event = _event(project_id='online', entity_id='online', entity_type='project_metadata')
    params = dict(sender=str(uuid4()), workspace_bootstrap=str(uuid4()))
    _global(engine, 42)
    _denied(send(event, 0, **params))
    with engine.begin() as db:
        assert db.scalar(text("SELECT count(*) FROM cloud_projects WHERE project_id='online'")) == 0
        assert db.scalar(text('SELECT current_sequence FROM sync_user_state')) == 0
        db.execute(text('DELETE FROM global_limits'))
    missing = send(event, 0, **params)
    assert missing.status_code == 503 and missing.json()['detail']['code'] == 'limits_unavailable'
    with engine.begin() as db:
        db.execute(text('INSERT INTO global_limits(id,max_cloud_projects,storage_quota_bytes) VALUES(1,20,43)'))
    assert send(event, 0, **params).json()['current_cursor'] == 1
    assert send(event, 0, **params).json()['results'][0]['duplicate']
    _usage(client, auth, 43, 43)


def test_storage_first_position_and_retry_after_limit_change(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    auth, _, push = _workspace(client, login(client).json()['access_token'])
    first, second = PATH + push('document'), PATH + push('map')
    used = client.get(ACCOUNT, headers=auth).json()['used_bytes']
    _global(engine, used + 2088)
    body = _envelope()
    assert client.put(first, headers=auth, json=body).json() == body
    _denied(client.put(second, headers=auth, json=body))
    _global(engine, 0)
    assert client.put(first, headers=auth, json=_envelope(b'b')).json() == body
    assert client.get(second, headers=auth).json() is None
    _usage(client, auth, used + 2088, 0)


def test_storage_concurrent_mixed_writers_no_orphan_file(cloud_client, tmp_path):
    client, engine = cloud_client
    root = tmp_path / 'blobs'
    client.app.state.runtime_config = replace(client.app.state.runtime_config, cloud_blob_dir=root)
    _, token, device = _setup(client, engine)
    auth = _headers(token)
    cover = COVERS + str(uuid4())
    _global(engine, 40)
    event = _encrypted_request(device, (_event(), _object(ciphertext=b'x' * 16)))
    barrier = Barrier(2)

    def upload(kind):
        barrier.wait(timeout=10)
        if kind == 'event':
            return client.post(PUSH, headers=auth, json=event)
        return client.put(cover, headers=blob_headers(token), content=b'c' * 16)

    with ThreadPoolExecutor(max_workers=2) as pool:
        a, b = pool.map(upload, ('event', 'cover'))
    assert sorted([a.status_code, b.status_code]) == [200, 409]
    _denied(a if a.status_code == 409 else b)
    _usage(client, auth, 40, 40)
    assert len(list(root.rglob('*.blob'))) == int(b.status_code == 200)
    _global(engine, 80)
    assert client.post(PUSH, headers=auth, json=event).status_code == 200
    assert client.put(cover, headers=blob_headers(token), content=b'c' * 16).status_code == 200
    _global(engine, 1)
    assert client.put(cover, headers=blob_headers(token), content=b'c' * 16).json()['duplicate']
    _denied(client.put(COVERS + str(uuid4()), headers=blob_headers(token), content=b'b' * 16))
    assert client.get(cover, headers=auth).content == b'c' * 16
    assert len(list(root.rglob('*.blob'))) == 1
    _usage(client, auth, 80, 1)


def test_storage_upgrade_and_safe_downgrade(cloud_client):
    client, engine = cloud_client
    user, token, device = _setup(client, engine)
    auth = _headers(token)
    assert client.post(PUSH, headers=auth, json=_encrypted_request(device, (_event(), _object()))).status_code == 200
    config = Config(str(ROOT / 'alembic.ini'))
    command.downgrade(config, 'work_positions')
    assert 'storage_quota_bytes' not in {col['name'] for col in inspect(engine).get_columns('global_limits')}
    with engine.begin() as db:
        db.execute(text('INSERT INTO user_limit_overrides(user_id,max_cloud_projects_override) VALUES (:id,7)'),
                   {'id': user})
    command.upgrade(config, 'head')
    command.upgrade(config, 'head')
    _usage(client, auth, 43, DEFAULT_BYTES)
    assert client.get('/api/v1/account/limits', headers=auth).json()['max_cloud_projects'] == 7
    for table, field in [('global_limits', 'storage_quota_bytes'), ('user_limit_overrides', 'storage_quota_bytes_override')]:
        for value in [-1, 2**53]:
            with pytest.raises(IntegrityError), engine.begin() as db:
                db.execute(text(f'UPDATE {table} SET {field}=:value'), {'value': value})
        with engine.connect() as db:
            db.execute(text(f'UPDATE {table} SET {field}=0'))
            with pytest.raises(OperationalError) as locked:
                command.downgrade(config, 'work_positions')
            assert locked.value.orig.sqlstate == '55P03'
        with engine.begin() as db:
            db.execute(text(f'UPDATE {table} SET {field}=0'))
        with pytest.raises(RuntimeError, match='lose custom storage quotas'):
            command.downgrade(config, 'work_positions')
        with engine.begin() as db:
            assert db.scalar(text('SELECT version_num FROM alembic_version')) == 'game_streak_reward_events'
            assert db.scalar(text(f'SELECT {field} FROM {table}')) == 0
            db.execute(text(f'UPDATE {table} SET {field}=DEFAULT'))
    command.downgrade(config, 'work_positions')
    command.upgrade(config, 'head')
    _usage(client, auth, 43, DEFAULT_BYTES)
