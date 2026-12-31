"""The 6.2 reader can defer independent histories without changing legacy ACKs."""
from uuid import uuid4

import pytest
from sqlalchemy import text

from backend.app.cloud.repositories import SyncRepository
from backend.app.cloud.schemas import MAX_ENCRYPTED_SYNC_CIPHERTEXT_BYTES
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


def test_withheld_objects_do_not_limit_or_enter_the_materialized_page(cloud_client, monkeypatch):
    client, engine, auth, device = setup_history(cloud_client)
    first = _event(entity_type='map', entity_id='project-map', operation='event')
    doc = _document()
    latest = _event(entity_type='map', entity_id='project-map', operation='event', revision=2)
    for event in (first, doc, latest):
        assert client.post(SYNC + '/push', headers=auth, json=_request(device, event)).status_code == 200
    with engine.begin() as db:
        db.execute(text('UPDATE sync_events SET format_profile=2 WHERE server_sequence=3'))
        db.execute(text("UPDATE encrypted_objects SET ciphertext=repeat('x', :size)::bytea WHERE event_id=:id"),
                   {'size': MAX_ENCRYPTED_SYNC_CIPHERTEXT_BYTES + 1, 'id': latest['event_id']})
    original = SyncRepository.pull_encrypted_objects
    loaded = []

    def capture(self, session, user_id, event_ids):
        loaded.extend(map(str, event_ids))
        return original(self, session, user_id, event_ids)

    monkeypatch.setattr(SyncRepository, 'pull_encrypted_objects', capture)
    for endpoint, query in [(SYNC + '/pull', dict(VERSION, device_id=device, since=0)),
                            (RECOVERY, dict(expected_cursor=3, expected_epoch=2, since=0))]:
        denied = client.get(endpoint, headers=auth, params=dict(query, since=2))
        assert denied.status_code == 409 and denied.json()['detail']['code'] == 'sync_format_unsupported'
        for since in (0, 2):
            page = client.get(endpoint, headers={**auth, **SELECTIVE}, params=dict(query, since=since))
            assert page.status_code == 200, page.text
            data = page.json()
            assert data['next_cursor'] == 3 and not data['has_more']
            assert data['compatibility']['deferred'] == ([1, 3] if since == 0 else [3])
            assert [i['event']['event_id'] for i in data['items']] == ([doc['event_id']] if since == 0 else [])
    assert loaded == [doc['event_id'], doc['event_id']]


def test_reader_withdrawal_during_pull_also_blocks_ack(cloud_client, monkeypatch):
    from test_cloud_c18_document_gate import document_capabilities
    client, engine, auth, device = setup_history(cloud_client)
    assert client.post(SYNC + '/push', headers=auth, json=_request(device, _document())).status_code == 200
    original = SyncRepository.pull_encrypted_objects
    endpoint = SYNC + '/document-reader-capabilities'

    def withdraw(self, session, user_id, event_ids):
        assert client.put(endpoint, headers=auth,
                          json=document_capabilities(device, reader_version=0)).status_code == 204
        return original(self, session, user_id, event_ids)

    with monkeypatch.context() as patch:
        patch.setattr(SyncRepository, 'pull_encrypted_objects', withdraw)
        refused = client.get(SYNC + '/pull', headers=auth, params=dict(VERSION, device_id=device, since=0))
    for headers in (auth, {**auth, **SELECTIVE}):
        ack = client.post(SYNC + '/ack', headers=headers, json=dict(VERSION, device_id=device, cursor=1))
        assert ack.status_code == 409 and ack.json()['detail']['code'] == 'document_reader_required'
    assert refused.status_code == 409 and refused.json()['detail']['code'] == 'document_reader_required'
    with engine.connect() as db:
        assert db.scalar(text('SELECT last_ack_sequence FROM sync_devices')) == 0
    assert client.put(endpoint, headers=auth, json=document_capabilities(device)).status_code == 204
    assert client.get(SYNC + '/pull', headers=auth, params=dict(VERSION, device_id=device, since=0)).status_code == 200
    assert client.post(SYNC + '/ack', headers=auth, json=dict(VERSION, device_id=device, cursor=1)).status_code == 204


def test_delta_admission_without_cursor_change_is_observed_during_pull(cloud_client, monkeypatch):
    client, _, auth, device = setup_history(cloud_client)
    assert client.post(SYNC + '/push', headers=auth, json=_request(device, _document())).status_code == 200
    assert _delta(client, auth, device).status_code == 204
    original = SyncRepository.pull_encrypted_objects

    def admit(self, session, user_id, event_ids):
        assert _authorize(client, auth, device).json()['document_delta_v1']
        return original(self, session, user_id, event_ids)

    query = dict(VERSION, device_id=device, since=0)
    with monkeypatch.context() as patch:
        patch.setattr(SyncRepository, 'pull_encrypted_objects', admit)
        denied = client.get(SYNC + '/pull', headers=auth, params=query)
    assert denied.status_code == 409 and denied.json()['detail']['code'] == 'document_delta_reader_required'
    # 6.2.0 sends Accept on pull, but never on push.
    assert client.get(SYNC + '/pull', headers={**auth, **ACCEPT}, params=query).status_code == 200
    assert client.post(SYNC + '/push', headers=auth, json=_request(device, _document(2))).status_code == 200


@pytest.mark.parametrize('transport', [1, 2])
def test_frozen_transports_cannot_skip_a_missing_sequence(cloud_client, transport):
    from test_cloud_encrypted_sync_v2 import _device, _enable, _event as note, _object, _v1_request
    client, engine = cloud_client
    create_user(engine)
    token = login(client).json()['access_token']
    auth = _headers(token)
    device = _device(client, token)
    _enable(client, token)
    root = f'/api/v{transport}/sync/encrypted'
    if transport == 2:
        assert client.post(root + '/cutover', headers=auth, json={'expected_cutover_epoch': 0}).status_code == 200
    version = dict(protocol_version=transport, encrypted_sync_version=transport)
    for i in (1, 2):
        body = dict(_v1_request(device, note(revision=i), _object()), **version)
        assert client.post(root + '/push', headers=auth, json=body).status_code == 200
    with engine.begin() as db:
        db.execute(text('DELETE FROM sync_events WHERE server_sequence=1'))
    params = dict(version, device_id=device, since=0)
    assert client.get(root + '/pull', headers=auth, params=params).status_code == 409
    if transport == 1:
        assert client.get('/api/v1/sync/pull', headers=auth, params=dict(device_id=device, since=0)).status_code == 409
    ack = '/api/v1/sync/ack' if transport == 1 else root + '/ack'
    body = dict(version if transport == 2 else {'protocol_version': 1}, device_id=device, cursor=2)
    assert client.post(ack, headers=auth, json=body).status_code == 409
    with engine.connect() as db:
        assert db.scalar(text('SELECT last_ack_sequence FROM sync_devices')) == 0


def test_frozen_resolution_requires_retained_compression_even_on_legacy_push(cloud_client):
    from test_cloud_c18_compression_gate import declare
    client, engine, auth, device = setup_history(cloud_client)
    assert _authorize(client, auth, device, delta=False).json()['compression_id1']
    endpoint = '/api/v2/sync/encrypted/push'
    note = _event(entity_type='note', entity_id='note-1')
    first = dict(_request(device, note), protocol_version=2, encrypted_sync_version=2)
    assert client.post(endpoint, headers=auth, json=first).status_code == 200
    assert declare(client, auth, device, False).status_code == 204
    choice = dict(note, event_id=str(uuid4()), revision=2, operation='resolution')
    body = dict(_request(device, choice), protocol_version=2, encrypted_sync_version=2)
    marked = {**auth, **PROFILE, 'X-Worta-Producers': '6.3.1'}
    for headers in (auth, marked):
        assert client.post(endpoint, headers=headers, json=first).json()['results'][0]['duplicate']
        refused = client.post(endpoint, headers=headers, json=body)
        assert refused.status_code == 409 and refused.json()['detail']['code'] == 'compression_reader_required'
    assert declare(client, auth, device).status_code == 204
    assert client.post(endpoint, headers=marked, json=body).status_code == 200
    assert client.post(endpoint, headers=auth, json=body).json()['results'][0]['duplicate']
    query = dict(VERSION, device_id=device, since=0)
    old_page = client.get(SYNC + '/pull', headers=auth, params=query).json()
    current = client.get(SYNC + '/pull', headers={**auth, **SELECTIVE}, params=query).json()
    assert old_page['items'] == current['items']
    assert current['compatibility']['producers'] == [None, '6.3.1']
    with engine.connect() as db:
        assert db.scalar(text('SELECT current_sequence FROM sync_user_state')) == 2


def test_mixed_push_dependency_failure_rolls_back_independent_sibling(cloud_client):
    client, engine, auth, device = setup_history(cloud_client)
    drawing = _event(entity_type='map', entity_id='project-map', operation='event')
    assert client.post(SYNC + '/push', headers=auth, json=_request(device, drawing)).status_code == 200
    with engine.begin() as db:
        db.execute(text('UPDATE sync_events SET format_profile=2'))
    body = _request(device, _document())
    note = _event(entity_type='note', entity_id='note-1', revision=2, operation='resolution')
    body['items'].extend(_request(device, note)['items'])
    write = {**auth, **PROFILE, 'X-Worta-Producers': '6.2.0,6.3.1'}
    refused = client.post(SYNC + '/push', headers=write, json=body)
    assert refused.status_code == 409 and refused.json()['detail']['code'] == 'sync_group_unsupported'
    with engine.begin() as db:
        assert db.scalar(text('SELECT current_sequence FROM sync_user_state')) == 1
        assert db.scalar(text('SELECT count(*) FROM encrypted_objects')) == 1
        db.execute(text('UPDATE sync_events SET format_profile=1'))
    assert client.post(SYNC + '/push', headers=write, json=body).status_code == 200
    assert all(r['duplicate'] for r in client.post(SYNC + '/push', headers=auth, json=body).json()['results'])
    with engine.connect() as db:
        assert db.scalars(text('SELECT producer_app_version FROM sync_events ORDER BY server_sequence')).all() == [
            None, '6.2.0', '6.3.1']


def test_workspace_retry_cannot_reorder_or_rebase_existing_pair(cloud_client):
    from test_web_workspace_push import workspace_sender
    client, auth, device, _, _, send = workspace_sender(cloud_client)
    _support(client, auth, device)
    assert client.put(SYNC + '/map-reader-capabilities', headers=auth, json=map_capabilities(device)).status_code == 204
    a, b = [_event(entity_type='map', entity_id=owner, operation='event')
            for owner in ('project-map', 'stage-map-' + 'b' * 64)]
    params = dict(sender=str(uuid4()), material_version=1, map_parent=['new', 'new'])
    assert send(a, 0, b, **params).status_code == 200
    assert send(b, 0, a, **params).status_code == 409
    assert send(a, 1, b, **params).status_code == 409
    assert send(a, 0, b, **params, expected_epoch=1).status_code == 409
    assert client.post(SYNC + '/push', headers=auth, json=_request(device, _document())).status_code == 200
    replay = send(a, 0, b, **params).json()
    assert replay['current_cursor'] == 3
    assert [r['server_sequence'] for r in replay['results']] == [1, 2]
    assert all(r['duplicate'] for r in replay['results'])


def test_provenance_change_between_descriptor_and_ciphertext_fails_closed(cloud_client, monkeypatch):
    client, engine, auth, device = setup_history(cloud_client)
    write = {**auth, **PROFILE, 'X-Worta-Producers': '6.2.0'}
    assert client.post(SYNC + '/push', headers=write, json=_request(device, _document())).status_code == 200
    original = SyncRepository.pull_encrypted_objects

    def replace(self, session, user_id, event_ids):
        with engine.begin() as db:
            db.execute(text("UPDATE sync_events SET producer_app_version='6.3.1'"))
        return original(self, session, user_id, event_ids)

    monkeypatch.setattr(SyncRepository, 'pull_encrypted_objects', replace)
    denied = client.get(RECOVERY, headers={**auth, **SELECTIVE},
                        params=dict(expected_cursor=1, expected_epoch=2, since=0))
    assert denied.status_code == 409 and denied.json()['detail']['code'] == 'encrypted_sync_pull_inconsistent'
