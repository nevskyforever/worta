"""An encrypted view position belongs to one account and one immutable event."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import inspect, text
from sqlalchemy.exc import IntegrityError, OperationalError

from backend.app.cloud.models import WorkPosition
from test_cloud_auth import ROOT, cloud_client, create_user, login, migrated_database
from test_cloud_c18_content_note_gate import capabilities
from test_cloud_c18_cover_gate import mode3
from test_cloud_c18_document_gate import document_capabilities
from test_cloud_c18_map_gate import map_capabilities
from test_cloud_c18_metadata import _event, _request
from test_cloud_encrypted_sync import _headers, _object
from test_cloud_project_bootstrap import _complete, _register


SYNC = '/api/v3/sync/encrypted'
PATH = SYNC + '/work-positions/'


def _envelope(marker=b'a'):
    return dict(_object(marker * 24, marker * 2064), crypto_version=2, aad_version=2)


def _workspace(client, token):
    headers = _headers(token)
    device, bootstrap = str(uuid4()), str(uuid4())
    mode3(client, headers, [device])
    for kind, body in [('note', capabilities), ('document', document_capabilities), ('map', map_capabilities)]:
        assert client.put(f'{SYNC}/{kind}-reader-capabilities', headers=headers, json=body(device)).status_code == 204
    assert _register(client, token, 'project-1', bootstrap, device).status_code == 200
    assert _complete(client, token, 'project-1', bootstrap, device, 0, 0).status_code == 200

    def push(kind, **changes):
        event = _event(entity_type=kind, operation='event', entity_id='project-map')
        event.update(changes)
        response = client.post(SYNC + '/push', headers=headers, json=_request(device, event))
        assert response.status_code == 200, response.text
        return event['event_id']

    return headers, device, push


def test_positions_are_opaque_idempotent_and_outside_the_transport_log(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    headers, device, push = _workspace(client, login(client).json()['access_token'])
    document = push('document')
    revision = push('document', revision=2)
    mindmap = push('map')
    params = dict(device_id=device, since=0, protocol_version=3, encrypted_sync_version=3)
    before = client.get(SYNC + '/pull', headers=headers, params=params)
    assert before.status_code == 200 and len(before.json()['items']) == 3
    for event_id, marker in [(document, b'a'), (revision, b'b'), (mindmap, b'c')]:
        path = PATH + event_id
        missing = client.get(path, headers=headers)
        assert missing.status_code == 200 and missing.json() is None
        assert missing.headers['Cache-Control'] == 'no-store'
        original = _envelope(marker)
        for body in (original, original, _envelope(b'd')):
            result = client.put(path, headers=headers, json=body)
            assert result.status_code == 200 and result.json() == original
        result = client.get(path, headers=headers)
        assert result.headers['Cache-Control'] == 'no-store'
        assert result.json() == original
    assert client.get(SYNC + '/pull', headers=headers, params=params).json() == before.json()
    with engine.connect() as db:
        assert db.scalar(text('SELECT count(*) FROM work_positions')) == 3
        assert db.scalar(text('SELECT last_ack_sequence FROM sync_devices')) == 0


def test_positions_require_accepted_owner_active_project_and_material_event(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    token = login(client).json()['access_token']
    headers, device, push = _workspace(client, token)
    document = push('document')
    path = PATH + document
    body = _envelope()
    assert client.get(path).status_code == client.put(path, json=body).status_code == 401
    create_user(engine, username='Unsigned', email='unsigned@example.test', accept_legal=False)
    pending = _headers(login(client, 'Unsigned').json()['access_token'])
    assert client.get(path, headers=pending).status_code == 451
    assert client.put(path, headers=pending, json=body).status_code == 451
    assert client.put(path, headers=headers, json=body).json() == body
    metadata = push('project_metadata', operation='upsert', entity_id='project-1')
    assert _register(client, token, 'new', str(uuid4()), device).status_code == 200
    inactive = push('document', project_id='new')
    create_user(engine, username='OtherUser', email='other@example.test')
    other, _, other_push = _workspace(client, login(client, 'OtherUser').json()['access_token'])
    for auth, event in [(headers, str(uuid4())), (headers, metadata), (headers, inactive), (other, document)]:
        assert client.get(PATH + event, headers=auth).json() is None
        denied = client.put(PATH + event, headers=auth, json=body)
        assert denied.status_code == 404
        assert denied.json() == {'detail': {'code': 'work_position_event_not_found'}}
    # Event IDs are unique per account, not globally.
    other_push('document', event_id=document)
    assert client.get(path, headers=other).json() is None
    assert client.put(path, headers=other, json=_envelope(b'b')).json() == _envelope(b'b')
    assert client.get(path, headers=headers).json() == body


def test_position_validation_and_concurrent_first_writer(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    headers, _, push = _workspace(client, login(client).json()['access_token'])
    path = PATH + push('map')
    assert client.put(PATH + 'bad-id', headers=headers, json=_envelope()).status_code == 422
    for change in [
        {'crypto_version': 1}, {'aad_version': 3}, {'nonce': '==invalid'},
        {'nonce': _object(nonce=b'n' * 23)['nonce']}, {'nonce': _object(nonce=b'n' * 25)['nonce']},
        {'ciphertext': _object(ciphertext=b'x' * 2063)['ciphertext']},
        {'ciphertext': _object(ciphertext=b'x' * 2065)['ciphertext']},
        {'ciphertext': _envelope()['ciphertext'] + '='}, {'position': 'forbidden plaintext'},
    ]:
        response = client.put(path, headers=headers, json={**_envelope(), **change})
        assert response.status_code == 422 and 'forbidden plaintext' not in response.text
    assert client.get(path, headers=headers).json() is None
    barrier = Barrier(2)

    def save(body):
        barrier.wait(timeout=10)
        response = client.put(path, headers=headers, json=body)
        assert response.status_code == 200
        return response.json()

    candidates = [_envelope(b'a'), _envelope(b'b')]
    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = pool.map(save, candidates)
    assert first in candidates and first == second == client.get(path, headers=headers).json()


def test_work_positions_upgrade_roundtrip_constraints_and_cascade(cloud_client):
    client, engine = cloud_client
    user = create_user(engine)
    headers, _, push = _workspace(client, login(client).json()['access_token'])
    config = Config(str(ROOT / 'alembic.ini'))
    previous = 'game_auto_freeze_events'
    # The current writer requires quota columns. Seed the encrypted events
    # before downgrading, then verify them on both sides of the migration.
    document, mindmap = push('document'), push('map')
    command.downgrade(config, previous)
    assert not inspect(engine).has_table('work_positions')
    history = text("""SELECT to_jsonb(e) - 'format_profile' - 'producer_app_version', o.*
                      FROM sync_events e JOIN encrypted_objects o USING(user_id,event_id) ORDER BY server_sequence""")
    with engine.connect() as db:
        before = db.execute(history).all()
    command.upgrade(config, 'head')
    command.upgrade(config, 'head')
    assert {col['name'] for col in inspect(engine).get_columns('work_positions')} == set(WorkPosition.__table__.columns.keys())
    assert client.get(PATH + document, headers=headers).json() is None
    row = dict(user_id=user, event_id=document, nonce=b'a' * 24, ciphertext=b'a' * 2064)
    for changes in [{'event_id': uuid4()}, {'user_id': uuid4()}, {'nonce': b'n' * 12}, {'ciphertext': b'x' * 2063}]:
        with pytest.raises(IntegrityError), engine.begin() as db:
            db.execute(WorkPosition.__table__.insert(), {**row, **changes})
    # An uncommitted first write must prevent a downgrade even though a
    # snapshot of the table would still be empty. Roll back this test write.
    with ThreadPoolExecutor(max_workers=1) as pool, engine.connect() as db:
        db.execute(WorkPosition.__table__.insert(), row)
        with pytest.raises(OperationalError) as locked:
            pool.submit(command.downgrade, config, previous).result(timeout=10)
        assert locked.value.orig.sqlstate == '55P03'
    for event in [document, mindmap]:
        assert client.put(PATH + event, headers=headers, json=_envelope()).json() == _envelope()
    with pytest.raises(IntegrityError), engine.begin() as db:
        db.execute(WorkPosition.__table__.insert(), row)
    command.upgrade(config, 'head')
    with pytest.raises(RuntimeError, match='lose encrypted work positions'):
        command.downgrade(config, previous)
    assert client.get(PATH + document, headers=headers).json() == _envelope()
    with engine.begin() as db:
        assert db.scalar(text('SELECT version_num FROM alembic_version')) == 'local_streak_events'
        assert db.execute(history).all() == before
        db.execute(text('DELETE FROM sync_events WHERE event_id=:event'), {'event': document})
        assert str(db.scalar(text('SELECT event_id FROM work_positions'))) == mindmap
        db.execute(text('DELETE FROM users WHERE id=:user'), {'user': user})
        assert db.scalar(text('SELECT count(*) FROM work_positions')) == 0
    command.downgrade(config, previous)
    assert not inspect(engine).has_table('work_positions')
    command.upgrade(config, 'head')
    assert inspect(engine).has_table('work_positions')
