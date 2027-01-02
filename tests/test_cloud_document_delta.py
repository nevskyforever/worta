"""Format negotiation must preserve existing ciphertext and account isolation."""
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import inspect, text
from sqlalchemy.exc import OperationalError

from backend.app.cloud.repositories import SyncRepository
from backend.app.cloud.services import SyncService
from test_cloud_auth import ROOT, cloud_client, create_user, login, migrated_database
from test_cloud_c18_compression_gate import declare
from test_cloud_c18_content_note_gate import capabilities
from test_cloud_c18_cover_gate import mode3
from test_cloud_c18_document_gate import document_capabilities
from test_cloud_c18_metadata import _event, _headers, _object, _request
from test_cloud_encrypted_sync import _object as encrypted
from test_cloud_storage import _denied, _global, _usage
from test_cloud_work_positions import PATH, _envelope, _workspace


SYNC = '/api/v3/sync/encrypted'
READER = SYNC + '/document-delta-reader-capabilities'
WRITER = SYNC + '/material-writer'
RECOVERY = '/api/v3/recovery/encrypted/history'
ACCEPT = {'Accept': 'application/json; worta-document-delta=1'}
VERSION = dict(protocol_version=3, encrypted_sync_version=3)


def _support(client, headers, device):
    assert declare(client, headers, device).status_code == 204
    for kind, body in [('note', capabilities), ('document', document_capabilities)]:
        assert client.put(f'{SYNC}/{kind}-reader-capabilities', headers=headers, json=body(device)).status_code == 204


def _delta(client, headers, device, value=True):
    return client.put(READER, headers=headers, json=dict(device_id=device, document_delta_v1=value))


def _authorize(client, headers, device, *, web=False, delta=True):
    return client.post(WRITER, headers=headers, json=dict(device_id=device, scoped_web=web, document_delta_v1=delta))


def _document(revision=1):
    return _event(entity_type='document', entity_id='text', operation='event', revision=revision)


def test_scoped_web_format_admission_does_not_enrol_or_grant_device_rights(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    auth = _headers(login(client).json()['access_token'])
    a, b, web = [str(uuid4()) for _ in range(3)]
    mode3(client, auth, [a, b])
    assert client.post('/api/v1/cloud/projects/project-1', headers=auth).status_code == 200
    _support(client, auth, a)
    assert _delta(client, auth, a).status_code == 204
    assert _delta(client, auth, b).status_code == 409
    assert _delta(client, auth, web).status_code == 409
    assert _authorize(client, auth, web).status_code == 409
    assert _authorize(client, auth, web, web=True).json() == dict(compression_id1=False, document_delta_v1=False)
    _support(client, auth, b)
    # Even though compression was admitted, older document readers still get v1.
    compressed_only = dict(compression_id1=True, document_delta_v1=False)
    assert _authorize(client, auth, web, web=True).json() == compressed_only
    req = _request(a, _document())
    assert client.post(SYNC + '/push', headers=auth, json=req).status_code == 200
    pull = dict(VERSION, device_id=b, since=0)
    recovery = dict(expected_cursor=1, expected_epoch=2, since=0)
    assert client.get(SYNC + '/pull', headers=auth, params=pull).status_code == 200
    assert client.get(RECOVERY, headers=auth, params=recovery).status_code == 200
    assert client.post(SYNC + '/ack', headers=auth, json=dict(VERSION, device_id=a, cursor=1)).status_code == 204
    assert _delta(client, auth, b).status_code == 204
    assert _authorize(client, auth, web, web=True, delta=False).json() == compressed_only
    with engine.connect() as db:
        assert db.execute(text('SELECT compression_id1_required, document_delta_v1_required '
                               'FROM sync_user_state')).one() == (True, False)
    ready = dict(compression_id1=True, document_delta_v1=True)
    assert _authorize(client, auth, web, web=True).json() == ready
    assert _authorize(client, auth, a).json() == ready
    capable = {**auth, **ACCEPT}
    for old in [auth, {**auth, 'Accept': 'application/json; worta-document-delta=10'}]:
        for path, params in [(SYNC + '/pull', pull), (RECOVERY, recovery)]:
            denied = client.get(path, headers=old, params=params)
            assert denied.status_code == 409 and denied.json()['detail']['code'] == 'document_delta_reader_required'
            assert 'items' not in denied.json()
        ack = client.post(SYNC + '/ack', headers=old, json=dict(VERSION, device_id=b, cursor=1))
        assert ack.status_code == 409 and ack.json()['detail']['code'] == 'document_delta_reader_required'
    assert client.get(SYNC + '/pull', headers=capable, params={**pull, 'device_id': web}).status_code == 409
    assert client.post(SYNC + '/ack', headers=capable, json=dict(VERSION, device_id=web, cursor=1)).status_code == 409
    for path, params in [(SYNC + '/pull', pull), (RECOVERY, recovery)]:
        page = client.get(path, headers=capable, params=params)
        assert page.status_code == 200 and page.json()['items'][0]['object'] == _object()
        assert 'accept' in {h.strip().lower() for h in page.headers['vary'].split(',')}
    combined = {'X-Worta-Recovery-State': '1', 'X-Worta-Recovery-Challenge': 'a' * 32}
    assert client.get(RECOVERY, headers={**auth, **combined}, params=recovery).status_code == 409
    digest = client.get(RECOVERY, headers={**capable, **combined}, params=recovery)
    assert digest.status_code == 200 and len(digest.json()['page']['items_sha256']) == 64
    # An immutable retry sealed before admission remains byte-identical.
    retry = client.post(SYNC + '/push', headers=auth, json=req)
    assert retry.status_code == 200 and retry.json()['results'][0]['duplicate'] is True
    with engine.connect() as db:
        assert db.execute(text('SELECT count(*), sum(last_ack_sequence) FROM sync_devices')).one() == (2, 1)
        assert db.scalar(text('SELECT last_ack_sequence FROM sync_devices WHERE device_id=:id'), {'id': b}) == 0
        assert db.execute(text('SELECT current_sequence, document_delta_v1_required '
                               'FROM sync_user_state')).one() == (1, True)
    assert client.post(SYNC + '/ack', headers=capable, json=dict(VERSION, device_id=b, cursor=1)).status_code == 204
    # A late v1 client blocks future deltas without lowering the existing read barrier.
    late = str(uuid4())
    assert client.put(f'/api/v1/sync/devices/{late}', headers=auth).status_code == 200
    _support(client, auth, late)
    assert _authorize(client, auth, a).json() == compressed_only
    params = {**pull, 'device_id': late}
    assert client.get(SYNC + '/pull', headers=capable, params=params).status_code == 409
    assert client.post(SYNC + '/ack', headers=capable, json=dict(VERSION, device_id=late, cursor=1)).status_code == 409
    assert _delta(client, auth, late).status_code == 204
    assert client.get(SYNC + '/pull', headers=capable, params=params).status_code == 200
    assert _delta(client, auth, late, False).status_code == 204
    assert client.get(SYNC + '/pull', headers=capable, params=params).status_code == 409


def test_reader_and_writer_require_explicit_support_and_account_ownership(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    create_user(engine, username='OtherUser', email='other@example.test')
    auth = _headers(login(client).json()['access_token'])
    other = _headers(login(client, 'OtherUser').json()['access_token'])
    a, b = str(uuid4()), str(uuid4())
    mode3(client, auth, [a])
    mode3(client, other, [b])
    _support(client, auth, a)
    assert _delta(client, {}, a).status_code == 401
    assert _authorize(client, {}, a, web=True).status_code == 401
    assert _delta(client, other, a).status_code == 409
    assert _authorize(client, other, a).status_code == 409
    for bad in (None, 1, 'true', [], {}):
        assert _delta(client, auth, a, bad).status_code == 422
        assert _authorize(client, auth, a, web=bad).status_code == 422
        assert _authorize(client, auth, a, delta=bad).status_code == 422
    assert client.post(WRITER, headers=auth, json=dict(device_id=a, scoped_web=True,
                                                      document_delta_v1=True, extra='unknown')).status_code == 422
    assert _delta(client, auth, a).status_code == 204
    assert _authorize(client, auth, a).json() == dict(compression_id1=True, document_delta_v1=True)
    assert _authorize(client, other, b).json() == dict(compression_id1=False, document_delta_v1=False)
    with engine.connect() as db:
        assert db.scalar(text('SELECT count(*) FROM sync_user_state WHERE document_delta_v1_required')) == 1


def test_delta_admission_keeps_quota_retries_and_positions_atomic(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    auth, device, _ = _workspace(client, login(client).json()['access_token'])
    web = str(uuid4())
    assert declare(client, auth, device).status_code == 204
    assert _delta(client, auth, device).status_code == 204
    # The first full document fits. The following scoped Web revision does not.
    _global(engine, 79)
    first, second = _document(), _document(2)
    full = _request(device, first, encrypted(ciphertext=b'f' * 16))
    assert client.post(SYNC + '/push', headers=auth, json=full).json()['current_cursor'] == 1
    assert _authorize(client, auth, web, web=True).json()['document_delta_v1'] is True
    payload = _request(web, second, encrypted(nonce=b'd' * 24, ciphertext=b'd' * 17))

    def submit():
        params = dict(expected_cursor=1, expected_epoch=2, workspace_parent=first['event_id'], material_version=1)
        return client.post(SYNC + '/workspace/push', headers=auth, json=payload, params=params)

    _denied(submit())
    _usage(client, auth, 40, 79)
    with engine.connect() as db:
        assert db.execute(text('SELECT current_sequence, document_delta_v1_required '
                               'FROM sync_user_state')).one() == (1, True)
        assert db.scalar(text('SELECT count(*) FROM encrypted_objects')) == 1
    _global(engine, 81)
    assert submit().json()['current_cursor'] == 2
    assert submit().json()['results'][0]['duplicate'] is True
    _usage(client, auth, 81, 81)
    path, body = PATH + second['event_id'], _envelope()
    _denied(client.put(path, headers=auth, json=body))
    assert client.get(path, headers=auth).json() is None
    _global(engine, 81 + 2088)
    for _ in range(2):
        assert client.put(path, headers=auth, json=body).json() == body
    _usage(client, auth, 81 + 2088, 81 + 2088)
    pull = dict(VERSION, device_id=device, since=0)
    page = client.get(SYNC + '/pull', headers={**auth, **ACCEPT}, params=pull).json()
    assert [entry['object'] for entry in page['items']] == [full['items'][0]['object'], payload['items'][0]['object']]


def test_delta_upgrade_repeated_upgrade_history_and_downgrade_interlock(cloud_client):
    client, engine = cloud_client
    user = create_user(engine)
    auth = _headers(login(client).json()['access_token'])
    device = str(uuid4())
    mode3(client, auth, [device])
    _support(client, auth, device)
    assert client.post('/api/v1/cloud/projects/project-1', headers=auth).status_code == 200
    initial = _request(device, _document(), encrypted(ciphertext=b'f' * 16))
    assert client.post(SYNC + '/push', headers=auth, json=initial).status_code == 200
    cfg = Config(str(ROOT / 'alembic.ini'))
    history = text("""SELECT to_jsonb(e) - 'format_profile' - 'producer_app_version', o.*
                      FROM sync_events e JOIN encrypted_objects o USING(user_id,event_id)""")
    with engine.connect() as db:
        original = db.execute(history).all()
    command.downgrade(cfg, 'work_positions')
    command.upgrade(cfg, 'storage_quota')
    _global(engine, 999999)
    with engine.begin() as db:
        db.execute(text('INSERT INTO user_limit_overrides(user_id,storage_quota_bytes_override,'
                        'max_cloud_projects_override) VALUES (:user,1234567,7)'), {'user': user})
    quotas = text('SELECT storage_quota_bytes, storage_quota_bytes_override, max_cloud_projects_override '
                  'FROM global_limits CROSS JOIN user_limit_overrides')
    command.upgrade(cfg, 'head')
    command.upgrade(cfg, 'head')
    _usage(client, auth, 40, 1234567)
    command.downgrade(cfg, 'storage_quota')
    with engine.connect() as db:
        assert db.execute(quotas).one() == (999999, 1234567, 7)
        assert db.execute(history).all() == original
    assert 'document_delta_v1' not in {c['name'] for c in inspect(engine).get_columns('sync_devices')}
    command.upgrade(cfg, 'head')
    command.upgrade(cfg, 'head')
    with engine.connect() as db:
        assert db.execute(history).all() == original
        assert db.execute(text('SELECT document_delta_v1,compression_id1 FROM sync_devices')).one() == (False, True)
        assert db.scalar(text('SELECT document_delta_v1_required FROM sync_user_state')) is False
        db.execute(text('SELECT user_id FROM sync_user_state FOR UPDATE'))
        with pytest.raises(OperationalError) as locked:
            command.downgrade(cfg, 'storage_quota')
        assert locked.value.orig.sqlstate == '55P03'
    assert _delta(client, auth, device).status_code == 204
    assert _authorize(client, auth, device).json()['document_delta_v1'] is True
    # Admission is durable even if the client lost the response before uploading.
    with pytest.raises(RuntimeError, match='retained document delta'):
        command.downgrade(cfg, 'storage_quota')
    with engine.connect() as db:
        assert db.scalar(text('SELECT version_num FROM alembic_version')) == 'local_streak_events'
        assert db.scalar(text('SELECT document_delta_v1_required FROM sync_user_state')) is True
        assert db.execute(quotas).one() == (999999, 1234567, 7)
        assert db.execute(history).all() == original


@pytest.mark.parametrize('transport, encrypted_pull', [(1, False), (1, True), (2, True), (3, True)])
def test_admission_during_materialization_cannot_leak_new_page_to_old_reader(
        cloud_client, monkeypatch, transport, encrypted_pull):
    client, engine = cloud_client
    create_user(engine)
    auth = _headers(login(client).json()['access_token'])
    device = str(uuid4())
    assert client.put(f'/api/v1/sync/devices/{device}', headers=auth).status_code == 200
    assert client.post('/api/v1/cloud/projects/project-1', headers=auth).status_code == 200

    def upgrade(version):
        path = f'/api/v{version}/sync/encrypted'
        if version == 3:
            assert client.post(path + '/reader-ready', headers=auth,
                               json=dict(device_id=device, reader_transport_version=3)).status_code == 204
        assert client.post(path + '/cutover', headers=auth,
                           json=dict(expected_cutover_epoch=version - 2)).status_code == 200

    for version in range(2, transport + 1):
        upgrade(version)
    if transport == 3:
        _support(client, auth, device)
        assert _delta(client, auth, device).status_code == 204
    owner, method = (SyncService, '_materialize_encrypted_page') if encrypted_pull else (SyncRepository, 'pull')
    materialize = getattr(owner, method)

    def race(service, session, user_id, since, limit):
        for version in range(transport + 1, 4):
            upgrade(version)
        if transport < 3:
            _support(client, auth, device)
            assert _delta(client, auth, device).status_code == 204
        assert _authorize(client, auth, device).json()['document_delta_v1'] is True
        assert client.post(SYNC + '/push', headers=auth, json=_request(device, _document())).status_code == 200
        return materialize(service, session, user_id, since, limit)

    monkeypatch.setattr(owner, method, race)
    path = f'/api/v{transport}/sync' + ('/encrypted' if encrypted_pull else '') + '/pull'
    params = dict(protocol_version=transport, device_id=device, since=0)
    if encrypted_pull:
        params['encrypted_sync_version'] = transport
    response = client.get(path, headers=auth, params=params)
    reason = 'document_delta_reader_required' if transport == 3 else 'sync_transport_mode_incompatible'
    assert response.status_code == 409 and response.json()['detail']['code'] == reason


def test_recovery_and_pull_cross_4096_without_gaps_or_implicit_ack(cloud_client):
    client, engine = cloud_client
    user = create_user(engine)
    headers, device, _ = _workspace(client, login(client).json()['access_token'])
    # Seed existing opaque versions, then append through the normal HTTP API.
    with engine.begin() as db:
        db.execute(text("""
            WITH history AS (
                INSERT INTO sync_events(user_id, event_id, device_id, project_id, entity_id, entity_type,
                                        operation, revision, updated_at, server_sequence)
                SELECT :user, gen_random_uuid(), :device, 'project-1', 'text', 'document', 'event', n, now(), n
                FROM generate_series(1,4096) n RETURNING user_id, event_id, server_sequence AS n
            )
            INSERT INTO encrypted_objects(user_id, event_id, crypto_version, aad_version, nonce, ciphertext)
            SELECT user_id, event_id, 1, 1, decode(lpad(to_hex(n),48,'0'),'hex'),
                   decode(lpad(to_hex(n),32,'0'),'hex') FROM history
        """), {'user': user, 'device': device})
        db.execute(text('UPDATE sync_user_state SET current_sequence=4096 WHERE user_id=:id'), {'id': user})

    def envelope(sequence):
        return encrypted(nonce=sequence.to_bytes(24, 'big'), ciphertext=sequence.to_bytes(16, 'big'))

    assert declare(client, headers, device).status_code == 204
    assert _delta(client, headers, device).status_code == 204
    assert _authorize(client, headers, device).json()['document_delta_v1'] is True
    payload = _request(device, _document(4097), envelope(4097))
    assert client.post(SYNC + '/push', headers=headers, json=payload).json()['current_cursor'] == 4097
    capable = {**headers, **ACCEPT}
    for path, params in [(RECOVERY, dict(expected_epoch=2, expected_cursor=4097, limit=100)),
                         (SYNC + '/pull', dict(VERSION, device_id=device, limit=500))]:
        since = 0
        while since < 4097:
            page = client.get(path, headers=capable, params={**params, 'since': since}).json()
            assert since < page['next_cursor'] <= min(4097, since + params['limit'])
            assert page['has_more'] == (page['next_cursor'] < 4097)
            for row, n in zip(page['items'], range(since + 1, page['next_cursor'] + 1), strict=True):
                assert row['event']['server_sequence'] == n and row['object'] == envelope(n)
            since = page['next_cursor']
    with engine.connect() as db:
        assert db.scalar(text('SELECT last_ack_sequence FROM sync_devices')) == 0
    ack = dict(VERSION, device_id=device, cursor=4097)
    assert client.post(SYNC + '/ack', headers=capable, json=ack).status_code == 204
    with engine.connect() as db:
        assert db.scalar(text('SELECT last_ack_sequence FROM sync_devices')) == 4097
