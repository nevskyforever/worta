"""Desktop → Web → Desktop. The browser exits before learning the outcome of an encrypted save."""
import json
import os
import sqlite3
import subprocess
from uuid import uuid4

import pytest
from sqlalchemy import text

from nfprogress.core.sqlite.connection import register_remote_apply_authorization_guard
from test_cloud_auth import ROOT, cloud_client, create_user, login, migrated_database
from test_cloud_c15_headless_cross_runtime import PROJECT_ID, _headers
from test_cloud_c18_authority_cross_runtime import bootstrap, native, provision, publish, sync
from test_cloud_c18_content_note_acceptance import content, emit, receive
from test_cloud_c18_progress_acceptance import progress, support
from web_browser import api_server, vite_server


@pytest.mark.parametrize('scenario', ['before', 'after', 'concurrent', 'delete'])
def test_browser_restart_during_note_save(cloud_client, tmp_path, scenario):
    client, engine = cloud_client
    credentials = dict(username='NativeTrial', password=str(uuid4()))
    user = str(create_user(engine, **credentials))
    token = login(client, **credentials).json()['access_token']
    headers = _headers(token)
    db, identity = provision(tmp_path, 'native-recovery', user, True)
    with sqlite3.connect(db) as connection:
        register_remote_apply_authorization_guard(connection)
        connection.execute("UPDATE projects SET status='активен' WHERE id=?", (PROJECT_ID,))
    device = identity['device_id']
    assert client.put(f'/api/v1/sync/devices/{device}', headers=headers).status_code == 200
    boot = bootstrap(tmp_path, db, identity, 'bootstrap_prepare')['bootstrap_id']
    resource = f'/api/v1/cloud/projects/{PROJECT_ID}/bootstrap'
    body = dict(bootstrap_id=boot, device_id=device)
    assert client.post(resource, headers=headers, json=body).status_code == 200
    bootstrap(tmp_path, db, identity, 'bootstrap_prepare_capture', bootstrap_id=boot, remote_high_water=0)
    assert client.post(resource + '/complete', headers=headers, json={
        **body, 'initial_event_count': 0, 'initial_max_server_sequence': 0,
    }).status_code == 200
    bootstrap(tmp_path, db, identity, 'bootstrap_confirm_active', bootstrap_id=boot, remote_high_water=0)
    assert client.post('/api/v2/sync/encrypted/cutover', headers=headers, json={'expected_cutover_epoch': 0}).status_code == 200
    assert client.post('/api/v3/sync/encrypted/reader-ready', headers=headers,
                       json={'device_id': device, 'reader_transport_version': 3}).status_code == 204
    assert client.post('/api/v3/sync/encrypted/cutover', headers=headers, json={'expected_cutover_epoch': 1}).status_code == 200
    key = list(os.urandom(32))
    native(tmp_path, db, identity, user, 'begin')
    publish(client, tmp_path, token, db, identity, user, key)
    assert sync(client, tmp_path, token, db, identity, user, key)['view']['state'] == 'active'
    support(client, headers, device)

    def publish_note():
        assert len(emit(client, tmp_path, token, db, identity, user, key, lose=True)) == 1
        assert len(receive(client, tmp_path, token, db, identity, user, key)) == 1

    def change_note(value):
        content(tmp_path, db, identity, user, 'edit', note_id='native-note', stage_id=None, patch={'content': value})
        publish_note()

    content(tmp_path, db, identity, user, 'create', note_id='native-note', stage_id=None, content_format='plain')
    content(tmp_path, db, identity, user, 'begin')
    publish_note()
    change_note('C21-SYNTH-ORIGINAL')
    fixture = dict(**credentials, unlock=str(uuid4()), scenario=scenario)
    with vite_server(tmp_path) as origin, api_server(client) as backend:
        def run_browser(**params):
            process = subprocess.run(
                ['node', 'scripts/browser-note-recovery.mjs', origin, backend, str(tmp_path / 'chromium')],
                cwd=ROOT / 'frontend', input=json.dumps({**fixture, **params}),
                text=True, capture_output=True, timeout=100,
            )
            assert process.returncode == 0, process.stderr[-1000:]
            return json.loads(process.stdout.splitlines()[-1])

        first = run_browser(amk=key)
        if scenario == 'concurrent':
            change_note('C21-SYNTH-PEER')
        assert run_browser(expected=first['digest']) == {'completed': True}

    incoming = receive(client, tmp_path, token, db, identity, user, key)
    assert len(incoming) == (0 if scenario == 'concurrent' else 1)
    assert receive(client, tmp_path, token, db, identity, user, key) == []
    with sqlite3.connect(db) as connection:
        rows = connection.execute("SELECT payload_json FROM notes WHERE id='native-note'").fetchall()
        if scenario == 'delete':
            assert not rows
        else:
            assert len(rows) == 1
            assert json.loads(rows[0][0])['content'] == ('C21-SYNTH-PEER' if scenario == 'concurrent' else 'C21-SYNTH-EDIT')
        assert connection.execute('SELECT pull_cursor FROM cloud_sync_state').fetchone()[0] == 4
    assert progress(tmp_path, db, identity, user, 'ack')['candidate_cursor'] == 4
    with engine.connect() as connection:
        assert connection.execute(text('SELECT count(*) FROM sync_events')).scalar_one() == 4
        objects = connection.execute(text('SELECT ciphertext FROM encrypted_objects')).scalars().all()
        assert len(objects) == 4
        for value in objects:
            assert b'C21-SYNTH-' not in value and bytes(key) not in value
