"""Bounded C18 metadata acceptance: production crypto, file-backed SQLite and PostgreSQL."""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

import pytest

from nfprogress.core.sqlite.connection import register_remote_apply_authorization_guard

from test_cloud_auth import cloud_client, create_user, login, migrated_database
from test_cloud_c15_headless_cross_runtime import PROJECT_ID, _crypto_bridge, _headers, _native_bridge


def native(tmp_path, path, identity, user, step, **values):
    return _native_bridge(tmp_path, dict(action='metadata_authority', database_path=str(path),
        local_account_id=identity['local_account_id'], device_id=identity['device_id'],
        canonical_user_id=user, project_id=PROJECT_ID, step=step, **values))


def provision(tmp_path, name, user, create):
    root = tmp_path / name
    path = root / 'nfprogress.db'
    identity = _native_bridge(tmp_path, dict(action='provision', database_path=str(path),
        data_root=str(root), canonical_user_id=user, project_id=PROJECT_ID,
        create_project=create, bind_project=False))
    return path, identity


def bootstrap(tmp_path, path, identity, action, **values):
    return _native_bridge(tmp_path, dict(action=action, database_path=str(path),
        local_account_id=identity['local_account_id'], device_id=identity['device_id'], project_id=PROJECT_ID, **values))


def publish(client, tmp_path, token, path, identity, user, amk):
    event = native(tmp_path, path, identity, user, 'read')['unsealed'][0]
    sealed = _crypto_bridge(tmp_path, dict(action='metadata_seal', payload=event, amk=amk))
    native(tmp_path, path, identity, user, 'seal', event_id=event['header']['event_id'],
        nonce=sealed['nonce'], ciphertext=sealed['ciphertext'])
    header = event['header']
    wire = {key: header[key] for key in ('event_id', 'project_id', 'entity_id', 'revision', 'updated_at')}
    wire.update(entity_type='project_metadata', operation='upsert', deleted_at=None)
    request = dict(protocol_version=3, encrypted_sync_version=3, device_id=identity['device_id'],
        items=[dict(event=wire, object=sealed['object'])])
    response = client.post('/api/v3/sync/encrypted/push', headers=_headers(token), json=request)
    assert response.status_code == 200, response.text
    replay = client.post('/api/v3/sync/encrypted/push', headers=_headers(token), json=request)
    assert replay.status_code == 200 and replay.json()['results'][0]['duplicate']
    assert replay.json()['results'][0]['server_sequence'] == response.json()['results'][0]['server_sequence']
    return event, request


def sync(client, tmp_path, token, path, identity, user, amk):
    with sqlite3.connect(path) as db:
        cursor = db.execute('SELECT pull_cursor FROM cloud_sync_state').fetchone()[0]
    response = client.get('/api/v3/sync/encrypted/pull', headers=_headers(token), params=dict(
        device_id=identity['device_id'], since=cursor, limit=100, protocol_version=3, encrypted_sync_version=3))
    assert response.status_code == 200, response.text
    for item in response.json()['items']:
        opened = _crypto_bridge(tmp_path, dict(action='metadata_open', canonical_user_id=user, amk=amk, item=item))
        descriptor = item['event']
        row = dict(descriptor)
        row['source_device_id'] = row.pop('device_id')
        row['envelope'] = item['object']
        row['updated_at'] = datetime.fromisoformat(row['updated_at'].replace('Z', '+00:00')).astimezone(timezone.utc).isoformat(timespec='microseconds').replace('+00:00', 'Z')
        command = dict(account_id=identity['local_account_id'], device_id=identity['device_id'], canonical_user_id=user,
            expected_cursor=cursor, next_cursor=descriptor['server_sequence'], has_more=False, items=[row])
        native(tmp_path, path, identity, user, 'receive', command=command, opened=opened)
        cursor = descriptor['server_sequence']
    return native(tmp_path, path, identity, user, 'read')


def _recover_project_binding(client, tmp_path, token, path, identity, user):
    response = client.get('/api/v1/cloud/projects/bootstrap', headers=_headers(token))
    assert response.status_code == 200
    registry = response.json()
    project, = registry['projects']
    assert project['project_id'] == PROJECT_ID and project['state'] == 'active'
    cursor = registry['current_cursor']
    before = native(tmp_path, path, identity, user, 'read')

    # Lose only the bootstrap row after authenticated apply and before the first ACK.
    ledger = 'SELECT event_id, outcome, canonical_payload FROM cloud_sync_metadata_apply_ledger ORDER BY event_id'
    with sqlite3.connect(path) as db:
        applied = db.execute(ledger).fetchall()
        assert applied
        removed = db.execute('DELETE FROM cloud_sync_project_bootstraps WHERE project_id=?', (PROJECT_ID,))
        assert removed.rowcount == 1
    restored = bootstrap(
        tmp_path, path, identity, 'bootstrap_import', bootstrap_id=project['bootstrap_id'],
        remote_high_water=cursor, display_name=before['view']['local']['name'],
        recover_existing={key: project[key] for key in (
            'origin_device_id', 'initial_event_count', 'initial_max_server_sequence',
        )},
    )
    if project['origin_device_id'] == identity['device_id']:
        assert (restored['mode'], restored['phase']) == ('upload_existing', 'completing')
    else:
        assert (restored['mode'], restored['phase']) == ('import_remote', 'captured')
    assert restored['bootstrap_id'] == project['bootstrap_id'] and restored['remote_high_water'] == cursor
    assert native(tmp_path, path, identity, user, 'read') == before
    with sqlite3.connect(path) as db:
        assert db.execute('SELECT pull_cursor,ack_cursor FROM cloud_sync_state').fetchone() == (cursor, 0)
        assert db.execute(ledger).fetchall() == applied

    _confirm_binding(client, tmp_path, token, path, identity, user, project['bootstrap_id'], cursor)


def _confirm_binding(client, tmp_path, token, path, identity, user, boot, cursor):
    # Only a confirmed ACK can complete the restored binding.
    proof = bootstrap(tmp_path, path, identity, 'structural', step='ack', canonical_user_id=user)
    assert proof['candidate_cursor'] == cursor
    response = client.post('/api/v3/sync/encrypted/ack', headers=_headers(token), json={
        'protocol_version': 3, 'encrypted_sync_version': 3, 'device_id': identity['device_id'], 'cursor': cursor,
    })
    assert response.status_code == 204
    committed = bootstrap(tmp_path, path, identity, 'commit_ack', canonical_user_id=user,
        expected_old_ack_cursor=proof['current_ack_cursor'], acknowledged_cursor=cursor)
    assert committed['ack_cursor'] == cursor
    ready = bootstrap(tmp_path, path, identity, 'bootstrap_mark_ready', bootstrap_id=boot)
    assert ready['phase'] == 'ready'


def _publish_genesis(client, tmp_path, token, user, a, ia, *peers):
    headers = _headers(token)
    for identity in (ia, *peers):
        assert client.put(f"/api/v1/sync/devices/{identity['device_id']}", headers=headers).status_code == 200
    prepared = bootstrap(tmp_path, a, ia, 'bootstrap_prepare')
    boot = prepared['bootstrap_id']
    assert client.post(f'/api/v1/cloud/projects/{PROJECT_ID}/bootstrap', headers=headers,
        json=dict(bootstrap_id=boot, device_id=ia['device_id'])).status_code == 200
    captured = bootstrap(tmp_path, a, ia, 'bootstrap_prepare_capture', bootstrap_id=boot, remote_high_water=0)
    assert captured['record']['initial_event_count'] == 0
    assert client.post(f'/api/v1/cloud/projects/{PROJECT_ID}/bootstrap/complete', headers=headers,
        json=dict(bootstrap_id=boot, device_id=ia['device_id'], initial_event_count=0, initial_max_server_sequence=0)).status_code == 200
    bootstrap(tmp_path, a, ia, 'bootstrap_confirm_active', bootstrap_id=boot, remote_high_water=0)
    assert native(tmp_path, a, ia, user, 'read')['view']['state'] == 'local_legacy_only'
    assert client.post('/api/v2/sync/encrypted/cutover', headers=headers, json=dict(expected_cutover_epoch=0)).status_code == 200
    for identity in (ia, *peers):
        assert client.post('/api/v3/sync/encrypted/reader-ready', headers=headers,
            json=dict(device_id=identity['device_id'], reader_transport_version=3)).status_code == 204
    assert client.post('/api/v3/sync/encrypted/cutover', headers=headers, json=dict(expected_cutover_epoch=1)).status_code == 200
    native(tmp_path, a, ia, user, 'begin'); amk = list(os.urandom(32))
    genesis, _ = publish(client, tmp_path, token, a, ia, user, amk)
    assert sync(client, tmp_path, token, a, ia, user, amk)['view']['state'] == 'active'
    return boot, amk, genesis


def test_metadata_recovery_on_fresh_device_needs_verified_history(cloud_client, tmp_path: Path):
    client, engine = cloud_client
    user = str(create_user(engine))
    token = login(client).json()['access_token']
    headers = _headers(token)
    a, ia = provision(tmp_path, 'origin', user, True)
    b, ib = provision(tmp_path, 'legacy-copy', user, True)
    with sqlite3.connect(b) as db:
        db.execute("INSERT INTO projects(id,name,infinite,unit,status,payload_json) "
                   "VALUES('local','Only here',1,'symbols','active','{}')")
        db.execute("INSERT INTO project_order VALUES('local',1)")
        original = db.execute('SELECT * FROM projects WHERE id=?', (PROJECT_ID,)).fetchone()
        unrelated = db.execute("SELECT * FROM projects WHERE id='local'").fetchone()
        order = db.execute('SELECT * FROM project_order ORDER BY position').fetchall()

    boot, amk, genesis = _publish_genesis(client, tmp_path, token, user, a, ia, ib)
    changed = {**genesis['metadata'], 'name': 'Renamed on the origin'}
    native(tmp_path, a, ia, user, 'normal_edit', proposed=changed)
    latest, _ = publish(client, tmp_path, token, a, ia, user, amk)
    response = client.get('/api/v1/cloud/projects/bootstrap', headers=headers)
    assert response.status_code == 200
    registry = response.json()
    project, = registry['projects']
    assert project['bootstrap_id'] == boot and project['state'] == 'active'
    assert project['origin_device_id'] == ia['device_id'] != ib['device_id']
    assert registry['current_cursor'] == 2
    recovery = dict(bootstrap_id=boot, remote_high_water=registry['current_cursor'],
        display_name=genesis['metadata']['name'], recover_existing={key: project[key] for key in (
            'origin_device_id', 'initial_event_count', 'initial_max_server_sequence',
        )})

    # Neither a matching name nor caller-supplied metadata proves the local copy.
    for fields in ({}, {'authenticated_metadata': changed}):
        with pytest.raises(AssertionError, match='UnprovenLocalBinding'):
            bootstrap(tmp_path, b, ib, 'bootstrap_import', **recovery, **fields)
    with sqlite3.connect(b) as db:
        assert db.execute('SELECT * FROM projects WHERE id=?', (PROJECT_ID,)).fetchone() == original
        assert db.execute('SELECT * FROM cloud_sync_project_bindings').fetchall() == []
        assert db.execute('SELECT * FROM cloud_sync_project_bootstraps').fetchall() == []

    response = client.get('/api/v3/sync/encrypted/pull', headers=headers, params={
        'device_id': ib['device_id'], 'since': 0, 'limit': 100, 'protocol_version': 3, 'encrypted_sync_version': 3,
    })
    assert response.status_code == 200
    wire = response.json()
    events = []
    for item in wire['items']:
        opened = _crypto_bridge(tmp_path, dict(action='metadata_open', canonical_user_id=user, amk=amk, item=item))
        events.append(dict(server_sequence=item['event']['server_sequence'], plaintext=opened['plaintext']))
    page = dict(expected_cursor=0, next_cursor=wire['next_cursor'], has_more=wire['has_more'],
        page_events=len(wire['items']), page_identity=hashlib.sha256(json.dumps(wire, sort_keys=True).encode()).hexdigest(),
        events=events)
    progress = native(tmp_path, b, ib, user, 'import_page', bootstrap_id=boot, page=page)
    assert progress['state'] == 'complete' and progress['head'] == latest['header']['event_id']
    assert progress['tips'] == [progress['head']] and progress['event_count'] == 2
    assert progress['metadata'] == changed
    with pytest.raises(AssertionError, match='UnprovenLocalBinding'):
        bootstrap(tmp_path, b, ib, 'bootstrap_import', **recovery, authenticated_metadata=genesis['metadata'])
    restored = bootstrap(tmp_path, b, ib, 'bootstrap_import', **recovery, authenticated_metadata=progress['metadata'])
    assert (restored['mode'], restored['phase']) == ('import_remote', 'captured')
    with sqlite3.connect(b) as db:
        assert db.execute('SELECT pull_cursor,ack_cursor FROM cloud_sync_state').fetchone() == (0, 0)
        assert db.execute('SELECT project_id FROM cloud_sync_project_bindings').fetchall() == [(PROJECT_ID,)]
        assert db.execute('SELECT * FROM projects WHERE id=?', (PROJECT_ID,)).fetchone() == original
    view = sync(client, tmp_path, token, b, ib, user, amk)['view']
    assert view['state'] == 'active' and view['local'] == changed
    _confirm_binding(client, tmp_path, token, b, ib, user, boot, registry['current_cursor'])
    with sqlite3.connect(b) as db:
        assert db.execute('SELECT * FROM project_order ORDER BY position').fetchall() == order
        assert db.execute("SELECT * FROM projects WHERE id='local'").fetchone() == unrelated
        assert db.execute('SELECT COUNT(*) FROM cloud_sync_metadata_apply_ledger').fetchone()[0] == 2
        assert db.execute('SELECT COUNT(*) FROM cloud_sync_outbox').fetchone()[0] == 0


def test_metadata_migration_import_mismatch_and_concurrent_rename(cloud_client, tmp_path: Path):
    client, engine = cloud_client
    user = str(create_user(engine)); token = login(client).json()['access_token']; headers = _headers(token)
    a, ia = provision(tmp_path, 'A', user, True)
    with sqlite3.connect(a) as db:
        register_remote_apply_authorization_guard(db)
        db.execute("UPDATE projects SET goal=1234.0,infinite=0,payload_json=json_set(payload_json,'$.personal_goal',200.0)")
    b, ib = provision(tmp_path, 'B', user, False)
    c, ic = provision(tmp_path, 'C-legacy-shell', user, False)
    boot, amk, genesis = _publish_genesis(client, tmp_path, token, user, a, ia, ib, ic)
    # New shell uses authenticated portable values; no invented competing authoritative name.
    bootstrap(tmp_path, b, ib, 'bootstrap_import', bootstrap_id=boot, remote_high_water=1,
        display_name=genesis['metadata']['name'], authenticated_metadata=genesis['metadata'])
    rb = sync(client, tmp_path, token, b, ib, user, amk)
    assert rb['view']['state'] == 'active' and rb['view']['local'] == genesis['metadata']
    _recover_project_binding(client, tmp_path, token, b, ib, user)
    # A pre-existing legacy import shell remains visible until its explicit decision.
    bootstrap(tmp_path, c, ic, 'bootstrap_import', bootstrap_id=boot, remote_high_water=1, display_name='Different legacy name')
    rc = sync(client, tmp_path, token, c, ic, user, amk)
    assert rc['view']['state'] == 'local_differs_from_authenticated'
    assert rc['view']['local']['name'] == 'Different legacy name'
    native(tmp_path, c, ic, user, 'change', kind='keep_local')
    descendant, _ = publish(client, tmp_path, token, c, ic, user, amk)
    assert descendant['header']['parent_event_ids'] == [genesis['header']['event_id']]
    for path, identity in ((a, ia), (b, ib), (c, ic)):
        view = sync(client, tmp_path, token, path, identity, user, amk)['view']
        assert view['state'] == 'active' and view['local']['name'] == 'Different legacy name'
    # Both writers edit the same authenticated parent before either peer update arrives.
    for path, identity, name in ((a, ia, 'Project Beta'), (b, ib, 'Project Gamma')):
        proposed = native(tmp_path, path, identity, user, 'read')['view']['local']
        proposed['name'] = name
        native(tmp_path, path, identity, user, 'normal_edit', proposed=proposed)
    # The origin must retain its pending local rename and publish it exactly once.
    _recover_project_binding(client, tmp_path, token, a, ia, user)
    beta, _ = publish(client, tmp_path, token, a, ia, user, amk)
    gamma, _ = publish(client, tmp_path, token, b, ib, user, amk)
    assert beta['header']['parent_event_ids'] == gamma['header']['parent_event_ids']
    for path, identity, name in ((a, ia, 'Project Beta'), (b, ib, 'Project Gamma')):
        view = sync(client, tmp_path, token, path, identity, user, amk)['view']
        assert view['state'] == 'metadata_conflict' and view['local']['name'] == name
        assert {branch['event_id'] for branch in view['branches']} == {beta['header']['event_id'], gamma['header']['event_id']}
    native(tmp_path, a, ia, user, 'change', kind='choose_branch', selected=gamma['header']['event_id'])
    resolution, request = publish(client, tmp_path, token, a, ia, user, amk)
    assert resolution['header']['parent_event_ids'] == sorted([beta['header']['event_id'], gamma['header']['event_id']])
    for path, identity in ((a, ia), (b, ib), (c, ic)):
        view = sync(client, tmp_path, token, path, identity, user, amk)['view']
        assert view['state'] == 'active' and view['local']['name'] == 'Project Gamma'
        # Each bridge call reopens its file-backed database; restart/replay cannot change the result.
        assert native(tmp_path, path, identity, user, 'read')['view'] == view
        with sqlite3.connect(path) as db:
            assert db.execute('SELECT COUNT(*) FROM cloud_sync_metadata_events').fetchone()[0] == 5
            assert db.execute('SELECT COUNT(*) FROM cloud_sync_metadata_reconciliation').fetchone()[0] == 1
    assert client.post('/api/v3/sync/encrypted/push', json=request).status_code == 401
    altered = {**request, 'items': [{**request['items'][0], 'event': {**request['items'][0]['event'], 'revision': 99}}]}
    assert client.post('/api/v3/sync/encrypted/push', headers=headers, json=altered).status_code == 409
