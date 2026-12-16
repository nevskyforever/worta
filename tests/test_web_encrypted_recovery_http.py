"""Authenticated read-only recovery delivery on isolated PostgreSQL."""
import hashlib
import json
import socket
import subprocess
import threading
from uuid import uuid4

import uvicorn
import pytest
from fastapi import HTTPException
from sqlalchemy import event as sqlalchemy_event, insert, select
from sqlalchemy.orm import Session

from backend.app.cloud.models import AuthSession, CloudProject, EncryptedObject, SyncDevice, SyncUserState
from backend.app.cloud.tokens import utc_now
from test_cloud_auth import ROOT, cloud_client, create_user, login, migrated_database
from test_cloud_encrypted_sync import _device, _enable, _encrypted_request, _event, _headers, _object
from backend.app.cloud.sync_v3_router import _recovery_budget

_HISTORY = '/api/v3/recovery/encrypted/history'
_CHALLENGE = 'X-Worta-Recovery-Challenge'
_STATE = 'X-Worta-Recovery-State'


def test_recovery_budget_bounds_rate_and_account_concurrency():
    account, session = uuid4(), uuid4()
    with _recovery_budget(account, session):
        with pytest.raises(HTTPException) as busy:
            with _recovery_budget(account, uuid4()):
                pass
        assert busy.value.status_code == 429
    for _ in range(119):
        with _recovery_budget(account, session):
            pass
    with pytest.raises(HTTPException) as limited:
        with _recovery_budget(account, session):
            pass
    assert limited.value.status_code == 429


def _seed_history(client, token, *events):
    headers = _headers(token)
    device = _device(client, token)
    _enable(client, token)
    for event in events:
        response = client.post('/api/v1/sync/encrypted/push', headers=headers,
            json=_encrypted_request(device, (event, _object())))
        assert response.status_code == 200, response.text
    assert client.post('/api/v2/sync/encrypted/cutover', headers=headers,
        json={'expected_cutover_epoch': 0}).status_code == 200
    assert client.post('/api/v3/sync/encrypted/reader-ready', headers=headers,
        json={'device_id': device, 'reader_transport_version': 3}).status_code == 204
    assert client.post('/api/v3/sync/encrypted/cutover', headers=headers,
        json={'expected_cutover_epoch': 1}).status_code == 200


def test_recovery_http_challenge_matches_ordinary_pages(cloud_client):
    client, engine = cloud_client
    user = create_user(engine)
    token = login(client).json()['access_token']
    first = _event(entity_id='заметка-🌿')
    _seed_history(client, token, first, _event(entity_id='n2'))
    headers = _headers(token)

    def compare(since, limit=None, challenge='0123456789abcdef' * 2):
        params = {'since': since, 'expected_cursor': 2, 'expected_epoch': 2}
        if limit is not None:
            params['limit'] = limit
        ordinary = client.get(_HISTORY, headers=headers, params=params)
        compact = client.get(_HISTORY, headers={**headers, _CHALLENGE: challenge}, params=params)
        for response in (ordinary, compact):
            assert response.status_code == 200
            assert response.headers['cache-control'] == 'no-store'
            assert _CHALLENGE.lower() in {v.strip().lower() for v in response.headers['vary'].split(',')}
        page = ordinary.json()
        assert set(page) == {'delivery_version', 'current_cursor', 'cutover_epoch', 'writer_transport_version',
                             'items', 'next_cursor', 'has_more'}
        material = {**page, 'canonical_user_id': str(user), 'challenge': challenge,
                    'since': since, 'limit': params.get('limit', 100)}
        canonical = json.dumps(material, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
        digest = hashlib.sha256(canonical.encode('utf-8')).hexdigest()
        del page['items']
        assert compact.json() == {**page, 'items_sha256': digest}
        return digest

    original = compare(0, 1)
    assert compare(0, 1, 'f' * 32) != original
    assert compare(1, 1) != original
    assert compare(0) != compare(0, 2)  # Same two items, different request limits.
    compare(2, 1)  # Empty tail.
    with Session(engine) as db:
        stored = db.get(EncryptedObject, (user, first['event_id']))
        stored.ciphertext = bytes([stored.ciphertext[0] ^ 1]) + stored.ciphertext[1:]
        db.commit()
    assert compare(0, 1) != original  # Unchanged cursor and ciphertext length.
    with Session(engine) as db:
        db.delete(db.get(EncryptedObject, (user, first['event_id'])))
        db.commit()
    missing = client.get(_HISTORY, headers={**headers, _CHALLENGE: '0' * 32},
                         params={'since': 0, 'expected_cursor': 2, 'expected_epoch': 2})
    assert missing.status_code == 409 and 'items_sha256' not in missing.json()


def test_recovery_http_challenge_rejects_bad_headers_and_parameters(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    token = login(client).json()['access_token']
    _seed_history(client, token, _event())
    params = {'since': 0, 'expected_cursor': 1, 'expected_epoch': 2}
    challenge = 'a' * 32
    headers = {**_headers(token), _CHALLENGE: challenge}
    assert client.get(_HISTORY, headers={_CHALLENGE: challenge}, params=params).status_code == 401
    for malformed in ('', 'a' * 31, 'a' * 33, 'A' * 32, 'g' * 32, challenge + ',' + challenge):
        response = client.get(_HISTORY, headers={**headers, _CHALLENGE: malformed}, params=params)
        assert response.status_code == 422 and 'items_sha256' not in response.json()
    duplicate = client.get(_HISTORY, headers=[*headers.items(), (_CHALLENGE.lower(), challenge)], params=params)
    assert duplicate.status_code == 422
    for invalid in ({'items_sha256': '0' * 64}, {'limit': 101}, {'since': -1}):
        assert client.get(_HISTORY, headers=headers, params={**params, **invalid}).status_code == 422
    for stale in ({'expected_cursor': 2}, {'expected_epoch': 3}, {'since': 2}):
        assert client.get(_HISTORY, headers=headers, params={**params, **stale}).status_code == 409
    assert client.post('/api/v1/auth/logout', headers=_headers(token)).status_code == 204
    assert client.get(_HISTORY, headers=headers, params=params).status_code == 401


def test_recovery_http_combined_state_matches_separate_reads(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    create_user(engine, username='Other', email='other@example.test')
    token = login(client).json()['access_token']
    _seed_history(client, token, _event(), _event(entity_id='n2'))
    _enable(client, login(client, 'Other').json()['access_token'], 'other-project')
    headers = _headers(token)
    initial = client.get('/api/v1/cloud/projects/bootstrap?sync_state=1', headers=headers)
    assert initial.headers[_STATE] == '1'
    state = initial.json()
    assert [p['project_id'] for p in state['registry']['projects']] == ['project-1']
    for since in (0, 1, 2):  # First page, last page and empty tail.
        params = {'since': since, 'limit': 1, 'expected_cursor': 2, 'expected_epoch': 2}
        for extra in ({}, {_CHALLENGE: 'f' * 32}):
            ordinary = client.get(_HISTORY, headers={**headers, **extra}, params=params)
            combined = client.get(_HISTORY, headers={**headers, **extra, _STATE: '1'}, params=params)
            assert ordinary.status_code == combined.status_code == 200
            assert combined.json() == {'state': state, 'page': ordinary.json()}
            for response in (ordinary, combined):
                assert response.headers['cache-control'] == 'no-store'
                vary = {v.strip().lower() for v in response.headers['vary'].split(',')}
                assert {_STATE.lower(), _CHALLENGE.lower()} <= vary


def test_recovery_http_combined_state_rejects_bad_headers_and_parameters(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    token = login(client).json()['access_token']
    _seed_history(client, token, _event())
    params = {'since': 0, 'expected_cursor': 1, 'expected_epoch': 2}
    headers = {**_headers(token), _STATE: '1', _CHALLENGE: 'a' * 32}
    assert client.get(_HISTORY, headers={_STATE: '1'}, params=params).status_code == 401
    for malformed in ('', '0', '01', 'true', '1,1', '2'):
        invalid = client.get(_HISTORY, headers={**headers, _STATE: malformed}, params=params)
        assert invalid.status_code == 422 and 'state' not in invalid.json()
    for name in (_STATE, _CHALLENGE):
        duplicate = [*headers.items(), (name.lower(), headers[name])]
        assert client.get(_HISTORY, headers=duplicate, params=params).status_code == 422
    for query in ({**params, 'limit': 101}, {**params, 'sync_state': 1}, [*params.items(), ('since', 0)]):
        assert client.get(_HISTORY, headers=headers, params=query).status_code == 422
    for stale in ({'expected_cursor': 2}, {'expected_epoch': 3}, {'since': 2}):
        response = client.get(_HISTORY, headers=headers, params={**params, **stale})
        assert response.status_code == 409 and 'page' not in response.json()
    assert client.post('/api/v1/auth/logout', headers=_headers(token)).status_code == 204
    assert client.get(_HISTORY, headers=headers, params=params).status_code == 401


def test_recovery_http_combined_state_keeps_registry_byte_bound(cloud_client):
    client, engine = cloud_client
    user = create_user(engine)
    token = login(client).json()['access_token']
    _seed_history(client, token, _event())
    with Session(engine) as db:
        db.execute(insert(CloudProject), [
            {'user_id': user, 'project_id': '🌿' * 508 + f'{i:04d}'} for i in range(1024)
        ])
        db.commit()
    params = {'since': 0, 'expected_cursor': 1, 'expected_epoch': 2}
    headers = _headers(token)
    assert client.get(_HISTORY, headers=headers, params=params).status_code == 200
    response = client.get(_HISTORY, headers={**headers, _STATE: '1'}, params=params)
    assert response.status_code == 413 and response.json()['detail']['code'] == 'recovery_state_too_large'


@pytest.mark.parametrize(('change', 'status', 'with_state'), [
    ('snapshot', 409, False), ('session', 401, False),
    ('snapshot', 409, True), ('session', 401, True), ('registry', 409, True),
])
def test_recovery_http_challenge_rechecks_state_after_materialization(cloud_client, change, status, with_state):
    client, engine = cloud_client
    user = create_user(engine)
    token = login(client).json()['access_token']
    _seed_history(client, token, _event())
    app_engine = client.app.state.cloud_database.engine
    statements = []
    retained = []

    def retain_project(_session, instance):
        # Keep the original ORM identity alive to exercise a stale identity map.
        if isinstance(instance, CloudProject):
            retained.append(instance)

    def change_during_read(_conn, _cursor, statement, _parameters, context, _many):
        statements.append(statement.strip().upper())
        if context.execution_options.get('worta_binary_result'):
            with Session(engine) as other:
                if change == 'snapshot':
                    other.get(SyncUserState, user).cutover_epoch += 1
                elif change == 'registry':
                    project = other.get(CloudProject, (user, 'project-1'))
                    project.bootstrap_state = 'initializing'
                    project.bootstrap_id = uuid4()
                    project.bootstrap_device_id = uuid4()
                else:
                    other.scalar(select(AuthSession).where(AuthSession.user_id == user)).revoked_at = utc_now()
                other.commit()

    headers = {**_headers(token), _CHALLENGE: '0' * 32}
    if with_state:
        headers[_STATE] = '1'
    sqlalchemy_event.listen(Session, 'loaded_as_persistent', retain_project)
    sqlalchemy_event.listen(app_engine, 'after_cursor_execute', change_during_read)
    try:
        response = client.get(_HISTORY, headers=headers,
                              params={'since': 0, 'expected_cursor': 1, 'expected_epoch': 2})
    finally:
        sqlalchemy_event.remove(app_engine, 'after_cursor_execute', change_during_read)
        sqlalchemy_event.remove(Session, 'loaded_as_persistent', retain_project)
    assert statements[:2] == ['SET TRANSACTION READ ONLY', "SET LOCAL STATEMENT_TIMEOUT = '10S'"]
    assert not any(sql.startswith(('INSERT ', 'UPDATE ', 'DELETE ')) for sql in statements)
    assert response.status_code == status and not {'items_sha256', 'state', 'page'}.intersection(response.json())


def test_recovery_http_account_snapshot_and_unchanged_sync_state(cloud_client):
    client, engine = cloud_client
    user = create_user(engine)
    token = login(client).json()['access_token']
    headers = _headers(token)
    first, second = _event(entity_id='n1'), _event(entity_id='n2')
    _seed_history(client, token, first, second)
    with Session(engine) as db:
        before = (db.get(SyncUserState, user).current_sequence,
                  db.scalar(select(SyncDevice.last_ack_sequence).where(SyncDevice.user_id == user)),
                  db.scalar(select(EncryptedObject.ciphertext).where(EncryptedObject.user_id == user)))
    path = '/api/v3/recovery/encrypted/history'
    params = {'since': 0, 'limit': 1, 'expected_cursor': 2, 'expected_epoch': 2}
    assert client.get(path, params=params).status_code == 401
    statements = []
    def capture(_conn, _cursor, statement, _parameters, _context, _many):
        statements.append(statement.strip().upper())
    app_engine = client.app.state.cloud_database.engine
    sqlalchemy_event.listen(app_engine, 'before_cursor_execute', capture)
    try:
        response = client.get(path, headers=headers, params=params)
        combined = client.get(path, headers={**headers, _STATE: '1'}, params=params)
    finally:
        sqlalchemy_event.remove(app_engine, 'before_cursor_execute', capture)
    assert response.status_code == 200, response.text
    assert combined.status_code == 200 and combined.json()['page'] == response.json()
    assert statements[0] == 'SET TRANSACTION READ ONLY'
    assert statements[1] == "SET LOCAL STATEMENT_TIMEOUT = '10S'"
    assert statements.count('SET TRANSACTION READ ONLY') == 2
    assert statements.count("SET LOCAL STATEMENT_TIMEOUT = '10S'") == 2
    assert not any(statement.startswith(('INSERT ', 'UPDATE ', 'DELETE ')) for statement in statements)
    page = response.json()
    assert response.headers['cache-control'] == 'no-store'
    assert page['items'][0]['event']['event_id'] == first['event_id']
    assert page['items'][0]['object'] == _object()
    assert page['next_cursor'] == 1 and page['has_more'] is True
    # Real loopback HTTP and a real Chromium request, not a mocked fetch.
    api_socket = socket.socket()
    api_socket.bind(('127.0.0.1', 0))
    port = api_socket.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(client.app, lifespan='off', access_log=False, log_level='warning'))
    thread = threading.Thread(target=server.run, kwargs={'sockets': [api_socket]}, daemon=True)
    thread.start()
    try:
        script = '''import {chromium} from '@playwright/test';
const b=await chromium.launch({headless:true});try{const p=await b.newPage();
await p.goto(process.env.RECOVERY_URL + '/docs');
const result=await p.evaluate(async token=>{const r=await fetch('/api/v3/recovery/encrypted/history?since=0&limit=1&expected_cursor=2&expected_epoch=2',{headers:{Authorization:`Bearer ${token}`}});return {status:r.status,body:await r.json()}},process.env.RECOVERY_TOKEN);
console.log(JSON.stringify(result));}finally{await b.close()}'''
        import os
        result = subprocess.run(['node', '--input-type=module', '-e', script], cwd=ROOT / 'frontend',
            env={**os.environ, 'RECOVERY_URL': f'http://127.0.0.1:{port}', 'RECOVERY_TOKEN': token},
            capture_output=True, text=True, timeout=90)
        assert result.returncode == 0, result.stderr
        chromium_page = json.loads(result.stdout.strip().splitlines()[-1])
        assert chromium_page['status'] == 200 and chromium_page['body'] == page
    finally:
        server.should_exit = True
        thread.join(timeout=15)
        api_socket.close()
    second_page = client.get(path, headers=headers, params={**params, 'since': 1}).json()
    assert second_page['items'][0]['event']['event_id'] == second['event_id']
    assert second_page['has_more'] is False
    assert client.get(path, headers=headers, params={**params, 'expected_cursor': 3}).status_code == 409
    assert client.get(path, headers=headers, params={**params, 'account_id': str(user)}).status_code == 422
    other = create_user(engine, username='Other', email='other@example.test')
    other_token = login(client, username='Other').json()['access_token']
    assert other != user
    assert client.get(path, headers=_headers(other_token), params=params).status_code == 409
    # Both accounts have independently valid, equally sized histories; a
    # matching cursor cannot be mistaken for authority over the other account.
    other_device = _device(client, other_token)
    _enable(client, other_token)
    other_events = [_event(entity_id='other-1'), _event(entity_id='other-2')]
    for item in other_events:
        assert client.post('/api/v1/sync/encrypted/push', headers=_headers(other_token),
            json=_encrypted_request(other_device, (item, _object(ciphertext=b'other-account-ciphertext')))).status_code == 200
    assert client.post('/api/v2/sync/encrypted/cutover', headers=_headers(other_token), json={'expected_cutover_epoch': 0}).status_code == 200
    assert client.post('/api/v3/sync/encrypted/reader-ready', headers=_headers(other_token),
        json={'device_id': other_device, 'reader_transport_version': 3}).status_code == 204
    assert client.post('/api/v3/sync/encrypted/cutover', headers=_headers(other_token), json={'expected_cutover_epoch': 1}).status_code == 200
    other_page = client.get(path, headers=_headers(other_token), params=params)
    assert other_page.status_code == 200
    assert other_page.json()['items'][0]['event']['event_id'] == other_events[0]['event_id']
    assert other_page.json()['items'][0]['event']['event_id'] != page['items'][0]['event']['event_id']
    assert other_page.json()['items'][0]['object'] != page['items'][0]['object']
    assert client.get(path, headers=headers, params={**params, 'account_id': str(other)}).status_code == 422
    with Session(engine) as db:
        after = (db.get(SyncUserState, user).current_sequence,
                 db.scalar(select(SyncDevice.last_ack_sequence).where(SyncDevice.user_id == user)),
                 db.scalar(select(EncryptedObject.ciphertext).where(EncryptedObject.user_id == user)))
    assert after == before
    assert client.post('/api/v1/auth/logout', headers=headers).status_code == 204
    assert client.get(path, headers=headers, params=params).status_code == 401


def test_recovery_http_network_natural_pagination(cloud_client):
    """Actual HTTP crosses the production 100-item page boundary."""
    client, engine = cloud_client
    create_user(engine)
    token = login(client).json()['access_token']
    headers = _headers(token)
    device = _device(client, token)
    _enable(client, token)
    events = [_event(entity_id=f'page-note-{i}') for i in range(102)]
    for start in (0, 100):
        pairs = [(item, _object(ciphertext=f'encrypted-page-{i:03}'.encode()))
                 for i, item in enumerate(events[start:start + 100], start)]
        response = client.post('/api/v1/sync/encrypted/push', headers=headers, json=_encrypted_request(device, *pairs))
        assert response.status_code == 200, response.text
    assert client.post('/api/v2/sync/encrypted/cutover', headers=headers, json={'expected_cutover_epoch': 0}).status_code == 200
    assert client.post('/api/v3/sync/encrypted/reader-ready', headers=headers,
        json={'device_id': device, 'reader_transport_version': 3}).status_code == 204
    assert client.post('/api/v3/sync/encrypted/cutover', headers=headers, json={'expected_cutover_epoch': 1}).status_code == 200
    api_socket = socket.socket(); api_socket.bind(('127.0.0.1', 0))
    port = api_socket.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(client.app, lifespan='off', access_log=False, log_level='warning'))
    thread = threading.Thread(target=server.run, kwargs={'sockets': [api_socket]}, daemon=True); thread.start()
    try:
        script = '''import {chromium} from '@playwright/test';
const b=await chromium.launch({headless:true});try{const p=await b.newPage();await p.goto(process.env.RECOVERY_URL+'/docs');
const result=await p.evaluate(async token=>{const get=async since=>{const r=await fetch(`/api/v3/recovery/encrypted/history?since=${since}&limit=100&expected_cursor=102&expected_epoch=2`,{headers:{Authorization:`Bearer ${token}`}});if(!r.ok)throw Error(`status:${r.status}`);return r.json()};return [await get(0),await get(100),await get(0),await get(102)]},process.env.RECOVERY_TOKEN);console.log(JSON.stringify(result));}finally{await b.close()}'''
        import os
        result = subprocess.run(['node', '--input-type=module', '-e', script], cwd=ROOT / 'frontend',
            env={**os.environ, 'RECOVERY_URL': f'http://127.0.0.1:{port}', 'RECOVERY_TOKEN': token},
            capture_output=True, text=True, timeout=90)
        assert result.returncode == 0, result.stderr
        first, second, duplicate, tail = json.loads(result.stdout.strip().splitlines()[-1])
        assert first == duplicate and len(first['items']) == 100 and first['next_cursor'] == 100 and first['has_more']
        assert len(second['items']) == 2 and second['next_cursor'] == 102 and not second['has_more']
        assert tail['items'] == [] and tail['next_cursor'] == 102 and not tail['has_more']
        rows = first['items'] + second['items']
        assert [row['event']['server_sequence'] for row in rows] == list(range(1, 103))
        assert [row['event']['event_id'] for row in rows] == [event['event_id'] for event in events]
        assert [row['object']['ciphertext'] for row in rows] == [_object(ciphertext=f'encrypted-page-{i:03}'.encode())['ciphertext'] for i in range(102)]
    finally:
        server.should_exit = True; thread.join(timeout=15); api_socket.close()
