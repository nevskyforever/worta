"""The 6.2 reader can defer independent histories without changing legacy ACKs."""
from uuid import uuid4

import pytest
from sqlalchemy import text

from backend.app.cloud.services import SyncProtocolError, require_compatible_write
from test_cloud_auth import cloud_client, create_user, login, migrated_database
from test_cloud_c18_cover_gate import mode3
from test_cloud_c18_map_gate import map_capabilities
from test_cloud_c18_metadata import _event, _headers, _request
from test_cloud_document_delta import (ACCEPT, RECOVERY, SYNC, VERSION, _authorize, _delta,
                                       _document, _support)

PROFILE = {'X-Worta-Sync-Profile': '1'}
SELECTIVE = {**PROFILE, 'X-Worta-Selective': '1', **ACCEPT}


def setup_history(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    auth = _headers(login(client).json()['access_token'])
    device = str(uuid4())
    mode3(client, auth, [device])
    assert client.post('/api/v1/cloud/projects/project-1', headers=auth).status_code == 200
    _support(client, auth, device)
    assert client.put(SYNC + '/map-reader-capabilities', headers=auth, json=map_capabilities(device)).status_code == 204
    return client, engine, auth, device


def test_selective_history_legacy_refusal_cursor_and_replay(cloud_client):
    client, engine, auth, device = setup_history(cloud_client)
    write = {**auth, **PROFILE, **ACCEPT, 'X-Worta-Producers': '6.2.0'}
    compatible = {**auth, **SELECTIVE}
    pull = dict(VERSION, device_id=device, since=0)
    page = dict(expected_cursor=3, expected_epoch=2, since=0)

    def push(request, headers=write):
        return client.post(SYNC + '/push', json=request, headers=headers)

    first = _request(device, _event())
    second = _request(device, _event(entity_type='map', entity_id='project-map', operation='event'))
    third = _request(device, _document())
    assert push(first, auth).status_code == 200
    assert push(second).status_code == 200
    assert push(third, {**write, 'X-Worta-Producers': '6.3.8'}).status_code == 200
    legacy = client.get(SYNC + '/pull', headers=auth, params=pull).json()
    assert 'compatibility' not in legacy
    assert len(legacy['items']) == 3
    assert push(third).status_code == 409
    assert push(second).json()['results'][0]['duplicate'] is True
    assert push(first).json()['results'][0]['duplicate'] is True
    before = client.get(SYNC + '/pull', headers=compatible, params=pull).json()
    assert before['items'] == legacy['items']
    assert before['compatibility'] == dict(profile=1, blocked=[], deferred=[], producers=[None, '6.2.0', '6.3.8'])
    # Simulate the same account after a future writer stored a newer map.
    with engine.begin() as db:
        db.execute(text("UPDATE sync_events SET format_profile=2 WHERE entity_type='map'"))
    assert client.get(SYNC + '/compatibility', headers=compatible).json() == dict(profile=1, blocked=['map'])
    for path, query in [(SYNC + '/pull', pull), (RECOVERY, page)]:
        denied = client.get(path, headers=auth, params=query)
        assert denied.status_code == 409 and 'items' not in denied.json()
        result = client.get(path, headers=compatible, params=query).json()
        assert result['compatibility'] == dict(profile=1, blocked=['map'], deferred=[2], producers=[None, '6.3.8'])
        assert result['items'] == legacy['items'][::2] and result['next_cursor'] == 3
        held = client.get(path, headers=compatible, params={**query, 'since': 1, 'limit': 1}).json()
        assert held['next_cursor'] == 2 and held['has_more'] and not held['items']
        assert held['compatibility']['deferred'] == [2]
    assert client.post(SYNC + '/ack', headers=auth, json=dict(VERSION, device_id=device, cursor=1)).status_code == 409
    for cursor, expected in [(1, 204), (2, 409), (3, 409)]:
        assert client.post(SYNC + '/ack', headers=compatible,
                           json=dict(VERSION, device_id=device, cursor=cursor)).status_code == expected
    assert push(second).json()['results'][0]['duplicate'] is True
    assert push(_request(device, _event(revision=2))).status_code == 409
    assert push(_request(device, _document(2)), auth).status_code == 409
    assert push(_request(device, _document(2))).status_code == 200
    with engine.begin() as db:
        assert db.scalar(text('SELECT last_ack_sequence FROM sync_devices')) == 1
        db.execute(text("UPDATE sync_events SET format_profile=2 WHERE entity_type='project_metadata'"))
    for path, query in [(SYNC + '/pull', pull), (SYNC + '/compatibility', {}),
                        (RECOVERY, dict(page, expected_cursor=4))]:
        assert client.get(path, headers=compatible, params=query).status_code == 409
    assert push(_request(device, _document(3))).status_code == 409


def test_write_profile_negotiation_and_current_process(cloud_client):
    client, engine, auth, device = setup_history(cloud_client)
    write = {**auth, **PROFILE, 'X-Worta-Producers': '6.2.0'}
    req = _request(device, _document())
    for bad in [{**auth, **PROFILE}, {**write, 'X-Worta-Producers': '6.2.0,-'},
                {**write, 'X-Worta-Producers': 'private'}, {**write, 'X-Worta-Sync-Profile': '01'}]:
        assert client.post(SYNC + '/push', headers=bad, json=req).status_code == 422
    assert client.post(SYNC + '/push', headers={**write, 'X-Worta-Sync-Profile': '2'}, json=req).status_code == 409
    assert _delta(client, auth, device).status_code == 204
    assert _authorize(client, auth, device).json()['document_delta_v1']
    assert client.post(SYNC + '/push', headers=write, json=req).status_code == 409
    assert client.post(SYNC + '/push', headers={**write, **ACCEPT}, json=req).status_code == 200
    assert client.post(SYNC + '/push', headers=write, json=req).json()['results'][0]['duplicate']
    with engine.connect() as db:
        assert db.execute(text('SELECT producer_app_version, format_profile FROM sync_events')).one() == ('6.2.0', 1)


@pytest.mark.parametrize('kind', ['folder', 'folder_order', 'folder_membership', 'project_order',
                                   'project_metadata', 'stage', 'stage_order', 'note', 'map', 'document',
                                   'progress', 'account_game', 'project_game'])
def test_all_families_require_complete_dependencies(kind):
    require_compatible_write([], kind, 1)
    group = kind if kind in ('map', 'note', 'document') else 'activity'
    with pytest.raises(SyncProtocolError):
        require_compatible_write([group], kind, 1)
    with pytest.raises(SyncProtocolError):
        require_compatible_write(['structure'], kind, 1)


def test_metadata_transport_and_legacy_ack_require_an_unbroken_compatible_history(cloud_client):
    from test_cloud_sync import _device, _enable, _event as note
    client, engine = cloud_client
    create_user(engine)
    token = login(client).json()['access_token']
    auth = _headers(token)
    device = _device(client, token)
    _enable(client, token)
    root = '/api/v1/sync'
    declared = {**auth, **PROFILE, 'X-Worta-Producers': '6.2.0,-'}
    body = dict(protocol_version=1, device_id=device, events=[note('project-1'), note('project-1')])
    assert client.post(root + '/push', headers=declared, json=body).status_code == 200
    with engine.begin() as db:
        assert db.scalars(text('SELECT producer_app_version FROM sync_events ORDER BY server_sequence')).all() == [
            '6.2.0', None]
        db.execute(text('UPDATE sync_events SET format_profile=2 WHERE server_sequence=2'))
    for headers in [auth, {**auth, **SELECTIVE}]:
        for endpoint in ['/pull', '/encrypted/pull']:
            assert client.get(root + endpoint, headers=headers, params=dict(device_id=device, since=0)).status_code == 409
        assert client.post(root + '/ack', headers=headers, json=dict(protocol_version=1, device_id=device, cursor=1)).status_code == 409
    assert client.post(root + '/push', headers=auth, json=dict(body, events=[note('project-1')])).status_code == 409
    assert client.post(root + '/push', headers=declared, json=body).json()['results'][0]['duplicate']


def test_frozen_note_decisions_and_dependent_operations(cloud_client):
    client, engine, auth, device = setup_history(cloud_client)
    endpoint = '/api/v2/sync/encrypted/push'
    write = {**auth, **PROFILE, **ACCEPT, 'X-Worta-Producers': '6.2.0'}
    def decision():
        event = _event(entity_type='note', entity_id='note-1', revision=2, operation='resolution')
        return dict(_request(device, event), protocol_version=2, encrypted_sync_version=2)
    first = decision()
    assert client.post(endpoint, headers=write, json=first).status_code == 200
    with engine.begin() as db:
        assert db.scalar(text('SELECT producer_app_version FROM sync_events')) == '6.2.0'
        db.execute(text('UPDATE sync_events SET format_profile=2'))
    assert client.post(endpoint, headers=write, json=first).json()['results'][0]['duplicate']
    assert client.post(endpoint, headers=write, json=decision()).status_code == 409
    assert client.post(SYNC + '/push', headers=write, json=_request(device, _document())).status_code == 200


def test_unreadable_envelope_refused_before_delivery_and_ack(cloud_client):
    client, engine, auth, device = setup_history(cloud_client)
    assert client.post(SYNC + '/push', headers=auth, json=_request(device, _document())).status_code == 200
    with engine.begin() as db:
        db.execute(text('UPDATE encrypted_objects SET aad_version=4'))
    for headers in (auth, {**auth, **SELECTIVE}):
        for path, query in [(SYNC + '/pull', dict(VERSION, device_id=device, since=0)),
                            (RECOVERY, dict(expected_cursor=1, expected_epoch=2, since=0))]:
            assert client.get(path, headers=headers, params=query).status_code == 409
        assert client.post(SYNC + '/ack', headers=headers, json=dict(VERSION, device_id=device, cursor=1)).status_code == 409
    with engine.begin() as db:
        db.execute(text('UPDATE sync_events SET format_profile=2'))
    response = client.get(SYNC + '/pull', headers={**auth, **SELECTIVE}, params=dict(VERSION, device_id=device, since=0))
    assert response.json()['compatibility']['deferred'] == [1] and response.json()['items'] == []


def test_activity_receipts_stop_with_game_dependencies(cloud_client):
    from test_cloud_c18_game_gate import declaration
    from test_cloud_c18_progress_acceptance import support
    client, engine, auth, device = setup_history(cloud_client)
    support(client, auth, device)
    progress = _event(entity_type='progress', entity_id='project', operation='event')
    game = _event(entity_type='project_game', operation='event')
    game['entity_id'] = f"game:project:{game['event_id']}"
    game_gate = SYNC + '/game-reader-capabilities'
    assert client.put(game_gate, headers=auth, json=declaration(device)).status_code == 204
    for event in [progress, game, _document()]:
        assert client.post(SYNC + '/push', headers=auth, json=_request(device, event)).status_code == 200
    receipts = SYNC + '/notifications/receipts'
    body = {'events': [progress['event_id']]}
    assert client.post(receipts, headers=auth, json=body).json() == []

    # A late reader cannot infer game capability from its progress declaration.
    new_device = str(uuid4())
    assert client.put(f'/api/v1/sync/devices/{new_device}', headers=auth).status_code == 200
    _support(client, auth, new_device)
    support(client, auth, new_device)
    query = dict(VERSION, device_id=new_device, since=0)
    selective = {**auth, **SELECTIVE}
    refused = client.get(SYNC + '/pull', headers=selective, params=query)
    assert refused.status_code == 409 and refused.json()['detail']['code'] == 'game_reader_required'
    assert client.put(game_gate, headers=auth, json=declaration(new_device)).status_code == 204
    assert len(client.get(SYNC + '/pull', headers=selective, params=query).json()['items']) == 3

    with engine.begin() as db:
        db.execute(text("UPDATE sync_events SET format_profile=2 WHERE entity_type='project_game'"))
    # Never present the eligible progress without its dependent reward.
    page = client.get(SYNC + '/pull', headers=selective, params=query).json()
    assert page['compatibility'] == dict(profile=1, blocked=['activity'], deferred=[1, 2], producers=[None])
    assert [row['event']['entity_type'] for row in page['items']] == ['document']
    for mark in [True, False]:
        assert client.post(receipts, headers=auth, json=body, params=dict(mark=mark)).status_code == 409
    with engine.connect() as db:
        assert db.scalar(text('SELECT count(*) FROM notification_reads')) == 0


def test_project_game_identity_matches_the_baseline_reader():
    from backend.app.cloud.schemas import V3SyncEventEnvelope
    event = _event(entity_type='project_game', operation='event')
    for owner in ('project', 'stage:1'):
        V3SyncEventEnvelope.model_validate(dict(event, entity_id=f"game:{owner}:{event['event_id']}"))
    for owner in ('unknown', 'stage:'):
        with pytest.raises(ValueError):
            V3SyncEventEnvelope.model_validate(dict(event, entity_id=f"game:{owner}:{event['event_id']}"))
