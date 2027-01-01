"""Optimistic updates on the encrypted v3 transport with real PostgreSQL locking."""
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import text

from test_cloud_auth import cloud_client, create_user, login, migrated_database
from test_cloud_encrypted_sync import _device, _event, _headers, _object
from test_cloud_c18_content_note_gate import capabilities
from test_cloud_c18_document_acceptance import support
from test_cloud_c18_game_gate import declaration
from test_cloud_c18_map_gate import map_capabilities
from test_cloud_c18_progress_acceptance import support as progress_support


def workspace_sender(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    token = login(client).json()['access_token']
    headers = _headers(token)
    device = _device(client, token)
    boot = dict(bootstrap_id=str(uuid4()), device_id=device)
    start = '/api/v1/cloud/projects/project-1/bootstrap'
    assert client.post(start, headers=headers, json=boot).status_code == 200
    assert client.post(start + '/complete', headers=headers, json={
        **boot, 'initial_event_count': 0, 'initial_max_server_sequence': 0,
    }).status_code == 200
    api = '/api/v3/sync/encrypted/'
    assert client.post('/api/v2/sync/encrypted/cutover', headers=headers, json={'expected_cutover_epoch': 0}).status_code == 200
    assert client.post(api + 'reader-ready', headers=headers, json=dict(device_id=device, reader_transport_version=3)).status_code == 204
    assert client.post(api + 'cutover', headers=headers, json={'expected_cutover_epoch': 1}).status_code == 200

    def send(event, cursor, *extra, sender=device, **params):
        body = dict(protocol_version=3, encrypted_sync_version=3, device_id=sender,
                    items=[dict(event=value, object=dict(_object(), crypto_version=2, aad_version=2)
                                if value.get('scope') == 'account' else _object()) for value in (event, *extra)])
        return client.post(api + 'workspace/push', headers=headers, json=body, params={
            'expected_cursor': cursor, 'expected_epoch': 2, **params,
        })

    return client, headers, device, api, boot, send


def test_workspace_push_checks_snapshot_parent_reader_and_retry(cloud_client):
    client, headers, device, api, boot, send = workspace_sender(cloud_client)
    note = _event(operation='event')
    gate = api + 'workspace/materials'
    assert client.get(gate).status_code == 401
    assert client.get(gate, headers=headers).json() == {'version': 1, 'stage': True, 'note': False, 'map': False, 'document': False}
    browser = str(uuid4())
    project = _event(project_id='online', entity_id='online', entity_type='project_metadata')
    bootstrap_id = str(uuid4())
    assert send(project, 0, sender=browser, workspace_bootstrap=bootstrap_id).status_code == 409
    assert send(note, 0, sender=browser, workspace_bootstrap=bootstrap_id).status_code == 422
    manuscript = _event(entity_type='document', entity_id='draft', operation='event')
    assert send(manuscript, 0, sender=browser, material_version=1).status_code == 409
    assert send(note, 0, sender=browser, material_version=1).status_code == 409
    assert send(note, 0, sender=browser, structure_version=1).status_code == 422
    assert send(note, 0).status_code == 409
    assert send(note, 0, expected_epoch=-1).status_code == 422
    assert client.put(api + 'note-reader-capabilities', headers=headers, json=capabilities(device)).status_code == 204
    assert client.put(api + 'map-reader-capabilities', headers=headers, json=map_capabilities(device)).status_code == 204
    support(client, headers, device)
    stage = _event(entity_id='S1', entity_type='stage')
    order = _event(entity_id='stage_order', entity_type='stage_order')
    metadata = _event(entity_id='project-1', entity_type='project_metadata', revision=2)
    assert send(metadata, 0, sender=browser, cover_version=2).status_code == 422
    assert send(stage, 0, order, sender=browser, structure_version=1, cover_version=2).status_code == 422
    blocked = send(metadata, 0, sender=browser, structure_version=1, cover_version=2)
    assert blocked.status_code == 409 and 'cover_readers_not_ready' in blocked.text
    assert send(metadata, 0, stage, sender=browser, structure_version=1).status_code == 422
    assert send(metadata, 0, stage, order, sender=browser).status_code == 422
    assert send(metadata, 0, stage, dict(order, project_id='other'), sender=browser, structure_version=1).status_code == 422
    assert send(metadata, 0, stage, order, sender=browser, structure_version=1).status_code == 409
    assert send(stage, 0, order, sender=browser, structure_version=1).status_code == 409
    assert send(stage, 0, order, sender=str(uuid4())).status_code == 409
    assert send(stage, 0, dict(order, project_id='other')).status_code == 422
    assert send(_event(entity_type='progress', operation='event'), 0).status_code == 422
    assert send(stage, 0).status_code == 422
    assert send(stage, 0, dict(order, revision=2)).status_code == 409
    assert send(stage, 0, order).status_code == 200
    assert all(row['duplicate'] for row in send(stage, 0, order).json()['results'])
    assert send(stage, 2, dict(order, event_id=str(uuid4()))).status_code == 409
    assert send(dict(stage, event_id=str(uuid4()), revision=2), 2, workspace_parent=stage['event_id']).status_code == 200
    cursor = 3
    for family, entity in [('project_metadata', 'project-1'),
                           ('note', 'N'), ('map', 'project-map'), ('document', 'D')]:
        event = _event(entity_id=entity, entity_type=family,
                       operation='event' if family in ('document', 'map', 'note') else 'upsert')
        assert send(event, cursor, expected_epoch=1).status_code == 409
        first = send(event, cursor)
        assert first.status_code == 200, first.text
        assert send(event, cursor).json()['results'][0]['duplicate']
        update = dict(event, event_id=str(uuid4()), revision=2)
        assert 'workspace_snapshot_changed' in send(update, cursor).text
        assert 'workspace_parent_changed' in send(update, cursor + 1, workspace_parent=str(uuid4())).text
        assert send(update, cursor + 1, workspace_parent=event['event_id']).status_code == 200
        cursor += 2

    assert client.get(gate, headers=headers).json() == {'version': 1, 'stage': True, 'note': True, 'map': True, 'document': True}
    assert send(stage, cursor, sender=browser, material_version=1).status_code == 422
    assert send(stage, cursor, order, sender=browser, material_version=1).status_code == 422
    assert send(manuscript, cursor, sender=browser, material_version=2).status_code == 422
    assert send(manuscript, cursor, sender=browser).status_code == 409
    assert send(manuscript, cursor, sender=browser, material_version=1).status_code == 200
    assert send(manuscript, cursor, sender=browser, material_version=1).json()['results'][0]['duplicate']
    assert send(dict(manuscript, event_id=str(uuid4())), cursor, sender=browser, material_version=1).status_code == 409
    assert client.get(api + 'pull', headers=headers, params={
        'protocol_version': 3, 'encrypted_sync_version': 3, 'device_id': browser, 'since': 0,
    }).status_code == 409

    # An online-only author can atomically create one project, but cannot
    # claim another bootstrap, skip the cursor or gain device permissions.
    cursor += 1
    def create(**params):
        return send(project, params.pop('cursor', cursor), sender=browser,
                    workspace_bootstrap=params.pop('bootstrap', bootstrap_id), **params)

    assert create(cursor=cursor - 1).status_code == 409
    assert create(material_version=1).status_code == 422
    assert create(workspace_parent=str(uuid4())).status_code == 422
    assert create(bootstrap=boot['bootstrap_id']).status_code == 409
    accepted = create()
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()['results'][0]['server_sequence'] == cursor + 1
    assert create().json()['results'][0]['duplicate']
    assert create(bootstrap=str(uuid4())).status_code == 409
    assert client.get(api + 'pull', headers=headers, params={
        'protocol_version': 3, 'encrypted_sync_version': 3, 'device_id': browser, 'since': 0,
    }).status_code == 409

    # Desktop has already published the empty order for this Web project.
    empty = dict(order, project_id='online', event_id=str(uuid4()))
    assert send(empty, cursor + 1).status_code == 200
    enable = dict(project, revision=2, event_id=str(uuid4()))
    chapter = dict(stage, project_id='online', event_id=str(uuid4()))
    ordered = dict(empty, revision=2, event_id=str(uuid4()))
    pin = dict(sender=browser, structure_version=1, workspace_parent=project['event_id'])
    assert send(enable, cursor + 2, chapter, ordered, **pin).status_code == 422
    assert send(enable, cursor + 2, chapter, ordered, order_parent=str(uuid4()), **pin).status_code == 409
    updated = send(enable, cursor + 2, chapter, ordered, order_parent=empty['event_id'], **pin)
    assert updated.status_code == 200, updated.text
    assert [row['server_sequence'] for row in updated.json()['results']] == [cursor + 3, cursor + 4, cursor + 5]

    # A new stage and its starting balance must either both commit or neither.
    second = dict(chapter, entity_id='S2', event_id=str(uuid4()))
    reorder = dict(ordered, revision=3, event_id=str(uuid4()))
    balance = _event(entity_type='progress', operation='event', entity_id='stage:S2', project_id='online')
    scope = dict(sender=browser, structure_version=1, progress_version=1, workspace_parent=ordered['event_id'])
    cursor += 5
    assert send(second, cursor, reorder, dict(balance, entity_id='stage:S3'), **scope).status_code == 422
    assert send(second, cursor, reorder, balance, **scope).status_code == 409
    from test_cloud_c18_progress_acceptance import support as enable_progress
    enable_progress(client, headers, device)
    saved = send(second, cursor, reorder, balance, **scope)
    assert saved.status_code == 200, saved.text
    assert all(row['duplicate'] for row in send(second, cursor, reorder, balance, **scope).json()['results'])
    cursor += 3
    entry = dict(balance, revision=2, event_id=str(uuid4()))
    write = dict(sender=browser, progress_version=1)
    assert send(dict(balance, entity_id='stage:missing', event_id=str(uuid4())), cursor, **write).status_code == 409
    assert send(entry, cursor, **write).status_code == 422
    assert send(entry, cursor, progress_parent=str(uuid4()), **write).status_code == 409
    assert send(entry, cursor - 1, progress_parent=balance['event_id'], **write).status_code == 409
    assert send(entry, cursor, progress_parent=balance['event_id'], **write).status_code == 200
    assert send(dict(balance, event_id=str(uuid4())), cursor + 1, **write).status_code == 409

    receipts = api + 'notifications/receipts'
    selection = {'events': [balance['event_id'], str(uuid4())]}
    assert client.post(receipts, json=selection).status_code == 401
    assert client.post(receipts, headers=headers, json=selection).json() == []
    for _ in range(2):
        assert client.post(receipts + '?mark=true', headers=headers, json=selection).json() == [balance['event_id']]
    assert client.post(receipts, headers=headers, json=selection).json() == [balance['event_id']]

    config = Config('alembic.ini')
    with pytest.raises(RuntimeError, match='would lose notification receipts'):
        command.downgrade(config, 'game_loss_v2')
    command.upgrade(config, 'head')
    assert client.post(receipts, headers=headers, json=selection).json() == [balance['event_id']]


@pytest.mark.parametrize('version', [23, 24])
def test_streak_and_completion_credits_require_readers_and_commit_atomically(cloud_client, version):
    client, headers, device, api, _, send = workspace_sender(cloud_client)
    with cloud_client[1].connect() as db:
        user = str(db.scalar(text('SELECT user_id FROM sync_devices')))
    browser = str(uuid4())
    progress_support(client, headers, device)
    readers = api + 'game-reader-capabilities'
    base = declaration(device)
    current = declaration(device)
    current['account']['streak_reward_events'] = True
    if version == 24:
        current['account']['activity_events'] = True
        base['account']['streak_reward_events'] = True
    assert client.put(readers, headers=headers, json=base).status_code == 204
    metadata = _event(entity_id='project-1', entity_type='project_metadata')
    assert send(metadata, 0, web_game_version=23).status_code == 422
    assert send(metadata, 0).status_code == 200

    def credit(revision):
        key = str(uuid4())
        event = _event(event_id=key, scope='account', canonical_user_id=user, entity_type='account_game',
                       entity_id='game:' + key, revision=revision)
        event.pop('project_id')
        return event

    def action(revision):
        key = str(uuid4())
        return _event(event_id=key, entity_type='project_game', entity_id='game:project:' + key,
                      operation='event', revision=revision)

    genesis = credit(1)
    start = dict(protocol_version=3, encrypted_sync_version=3, device_id=browser,
                 items=[dict(event=genesis, object=dict(_object(), crypto_version=2, aad_version=2))])
    assert client.post(api + 'account/push', headers=headers, json=start,
                       params=dict(web_game_version=2, expected_cursor=1, expected_epoch=2)).status_code == 200
    # An unversioned batch from an older writer still works with the base readers.
    initial = _event(entity_type='progress', operation='event', entity_id='project')
    opening_credit = credit(2)
    scope = dict(sender=browser, progress_version=1, reward_parent=genesis['event_id'])
    assert send(initial, 2, action(1), opening_credit, **scope).status_code == 200

    def publish(cursor, events, **params):
        scope = dict(sender=browser, progress_version=1, **params)
        assert send(events[0], cursor, *events[1:], **scope, web_game_version=25).status_code == 422
        assert client.put(readers, headers=headers, json=current).status_code == 204
        assert client.get(readers, headers=headers, params={'web_game_version': version}).json()['ready']
        # A downgrade between the browser preflight and the push invalidates the entire batch.
        assert client.put(readers, headers=headers, json=base).status_code == 204
        scope['web_game_version'] = version
        denied = send(events[0], cursor, *events[1:], **scope)
        assert denied.status_code == 409 and denied.json()['detail']['code'] == 'game_readers_not_ready'
        with cloud_client[1].connect() as db:
            assert db.scalar(text('SELECT count(*) FROM sync_events')) == cursor
        assert client.put(readers, headers=headers, json=current).status_code == 204
        for duplicate in (False, True):
            result = send(events[0], cursor, *events[1:], **scope)
            assert result.status_code == 200, result.text
            assert result.json()['results'] == [
                dict(event_id=event['event_id'], server_sequence=number, duplicate=duplicate)
                for number, event in enumerate(events, cursor + 1)
            ]

    local = dict(initial, event_id=str(uuid4()), revision=2)
    local_credit = credit(3)
    publish(5, [local, action(2), local_credit], progress_parent=initial['event_id'],
            reward_parent=opening_credit['event_id'])
    writing = dict(initial, event_id=str(uuid4()), revision=3)
    streak = credit(5)
    publish(8, [writing, action(3), credit(4), streak], progress_parent=local['event_id'],
            reward_parent=local_credit['event_id'])
    completion = dict(metadata, event_id=str(uuid4()), revision=2)
    completion_credit = credit(6)
    publish(12, [completion, action(4), completion_credit], progress_parent=writing['event_id'],
            reward_parent=streak['event_id'], structure_version=1, workspace_parent=metadata['event_id'])
    with cloud_client[1].connect() as db:
        assert db.scalar(text('SELECT activity_required FROM sync_user_state')) is (version == 24)
    if version == 24:
        # A previous installation's capability alone is not evidence that the
        # executable currently pulling and acknowledging can read a v24 fact.
        pull = dict(protocol_version=3, encrypted_sync_version=3, device_id=device, since=0)
        denied = client.get(api + 'pull', headers=headers, params=pull)
        assert denied.status_code == 409 and denied.json()['detail']['code'] == 'game_reader_required'
        headers['X-Worta-Game-Reader'] = '24'
        assert client.get(api + 'pull', headers=headers, params=pull).status_code == 200
        stage = _event(entity_id='S1', entity_type='stage')
        order = _event(entity_id='stage_order', entity_type='stage_order')
        assert send(stage, 15, order).status_code == 200
        entry = _event(entity_type='progress', operation='event', entity_id='stage:S1')
        batch = [entry, action(5), credit(7)]
        owner = batch[1]
        assert send(entry, 17, *batch[1:], sender=browser, progress_version=1,
                    reward_parent=completion_credit['event_id'], web_game_version=23).status_code == 422
        wrong = dict(owner, entity_id='game:stage:S2:' + owner['event_id'])
        assert send(entry, 17, wrong, batch[2], sender=browser, progress_version=1,
                    reward_parent=completion_credit['event_id'], web_game_version=24).status_code == 422
        publish(17, batch, reward_parent=completion_credit['event_id'])
        with pytest.raises(RuntimeError, match='version 24 activity reader support'):
            command.downgrade(Config('alembic.ini'), 'sync_profiles')


def test_activity_preferences_and_native_events_pin_the_reader_under_account_lock(cloud_client):
    client, engine = cloud_client
    client, headers, device, api, _, _ = workspace_sender(cloud_client)
    progress_support(client, headers, device)
    readers = api + 'game-reader-capabilities'
    current = declaration(device)
    current['account']['streak_reward_events'] = True
    assert client.put(readers, headers=headers, json=current).status_code == 204
    prefs = dict(revision=1, object=dict(_object(ciphertext=b'x' * 1040), crypto_version=2, aad_version=2))
    def save():
        return client.put(api + 'preferences', headers=headers, json=prefs, params={'web_game_version': 24})

    def push(event):
        body = dict(protocol_version=3, encrypted_sync_version=3, device_id=device,
                    items=[dict(event=event, object=_object())])
        return client.post(api + 'push', headers=headers, json=body, params={'native_game_version': 24})

    entry = _event(entity_type='progress', operation='event', entity_id='project')
    key = str(uuid4())
    action = _event(event_id=key, entity_type='project_game', entity_id='game:project:' + key, operation='event')
    assert push(_event(entity_type='note', operation='event')).status_code == 422
    for result in [save(), push(entry), push(action)]:
        assert result.status_code == 409 and result.json()['detail']['code'] == 'game_readers_not_ready'
    with engine.connect() as db:
        assert not db.scalar(text('SELECT activity_required FROM sync_user_state'))
        assert db.scalar(text('SELECT count(*) FROM web_preferences')) == 0
    current['account']['activity_events'] = True
    assert client.put(readers, headers=headers, json=current).status_code == 204
    assert save().json() == 1
    assert save().status_code == 409
    with engine.connect() as db:
        assert db.scalar(text('SELECT activity_required FROM sync_user_state'))
    for event in [entry, action]:
        assert push(event).status_code == 200
        assert push(event).json()['results'][0]['duplicate']


def test_web_catalog_is_scoped_and_pinned(cloud_client):
    client, engine = cloud_client
    user = create_user(engine)
    token = login(client).json()['access_token']
    headers = _headers(token)
    device = _device(client, token)
    api = '/api/v3/sync/encrypted/'
    assert client.post('/api/v2/sync/encrypted/cutover', headers=headers, json={'expected_cutover_epoch': 0}).status_code == 200
    assert client.post(api + 'reader-ready', headers=headers, json=dict(device_id=device, reader_transport_version=3)).status_code == 204
    assert client.post(api + 'cutover', headers=headers, json={'expected_cutover_epoch': 1}).status_code == 200
    browser = str(uuid4())
    event = _event(scope='account', canonical_user_id=str(user), entity_type='folder', entity_id='drafts')
    event.pop('project_id')

    def send(*events, cursor=0, **extra):
        body = dict(protocol_version=3, encrypted_sync_version=3, device_id=browser,
                    items=[dict(event=value, object=dict(_object(), crypto_version=2, aad_version=2)) for value in events])
        return client.post(api + 'account/push', headers=headers, json=body,
                           params=dict(catalog_version=1, expected_cursor=cursor, expected_epoch=2, **extra))

    assert send(event, web_game_version=2).status_code == 422
    assert send(dict(event, canonical_user_id=str(uuid4()))).status_code == 403
    assert send(dict(event, entity_type='account_game', entity_id='game:' + event['event_id'])).status_code == 422
    assert send(dict(event, entity_type='folder_membership')).status_code == 409
    assert send(event).status_code == 200
    assert send(event).json()['results'][0]['duplicate']
    next_event = dict(event, event_id=str(uuid4()), revision=2)
    assert send(next_event).status_code == 409
    assert send(event, dict(next_event, entity_id='other'), cursor=1).status_code == 409
    assert send(dict(next_event, revision=3), cursor=1).status_code == 409
    assert send(next_event, cursor=1).status_code == 200


def test_desktop_plan_requires_origin_genesis_and_current_parent(cloud_client):
    *_, send = workspace_sender(cloud_client)
    browser = str(uuid4())
    genesis = _event(entity_id='project-1', entity_type='project_metadata')
    assert send(genesis, 0).status_code == 200
    update = _event(entity_id='project-1', entity_type='project_metadata', revision=2)
    scope = dict(structure_version=1, workspace_parent=genesis['event_id'])
    assert send(update, 1, **scope).status_code == 409
    assert send(update, 1, sender=browser, structure_version=1, workspace_parent=str(uuid4())).status_code == 409
    assert send(update, 0, sender=browser, **scope).status_code == 409
    assert send(dict(update, revision=3), 1, sender=browser, **scope).status_code == 409
    assert send(update, 1, sender=browser, **scope).status_code == 200
    assert send(update, 1, sender=browser, **scope).json()['results'][0]['duplicate']


def test_combined_map_parents_are_checked_atomically(cloud_client):
    client, headers, device, api, _, send = workspace_sender(cloud_client)
    first, second = [_event(entity_type='map', entity_id=owner, operation='event')
                     for owner in ('project-map', 'stage-map-' + 'a' * 64)]
    browser = str(uuid4())
    params = dict(sender=browser, material_version=1, map_parent=['new', 'new'])
    assert send(first, 0, second, **params).status_code == 409
    assert client.put(api + 'note-reader-capabilities', headers=headers, json=capabilities(device)).status_code == 204
    assert client.put(api + 'map-reader-capabilities', headers=headers, json=map_capabilities(device)).status_code == 204
    support(client, headers, device)
    assert send(first, 0, second, sender=browser, material_version=1).status_code == 422
    assert send(first, 0, second, **dict(params, map_parent=['new'])).status_code == 422
    assert send(first, 0, dict(second, project_id='other'), **params).status_code == 422
    assert send(first, 0, dict(second, entity_id='project-map'), **params).status_code == 422
    assert send(first, 0, _event(operation='event'), **params).status_code == 422
    assert send(first, 0, second, **dict(params, map_parent=['new', str(uuid4())])).status_code == 409
    accepted = send(first, 0, second, **params)
    assert accepted.status_code == 200, accepted.text
    assert [r['server_sequence'] for r in accepted.json()['results']] == [1, 2]
    assert all(r['duplicate'] for r in send(first, 0, second, **params).json()['results'])
    updates = [dict(row, event_id=str(uuid4()), revision=2) for row in (first, second)]
    assert send(first, 2, updates[1], **params).status_code == 409
    params['map_parent'] = [first['event_id'], str(uuid4())]
    assert send(updates[0], 2, updates[1], **params).status_code == 409
    params['map_parent'][1] = second['event_id']
    assert send(updates[0], 2, updates[1], **params).status_code == 200


def test_project_opening_balance_requires_both_reader_gates_and_same_owner(cloud_client):
    from test_cloud_c18_progress_acceptance import support as enable_progress

    client, headers, device, api, _, send = workspace_sender(cloud_client)
    project = _event(project_id='novel', entity_id='novel', entity_type='project_metadata')
    balance = _event(project_id='novel', entity_id='project', entity_type='progress', operation='event')
    pin = dict(sender=str(uuid4()), workspace_bootstrap=str(uuid4()), progress_version=1)
    assert client.put(api + 'note-reader-capabilities', headers=headers, json=capabilities(device)).status_code == 204
    assert client.put(api + 'map-reader-capabilities', headers=headers, json=map_capabilities(device)).status_code == 204
    support(client, headers, device)
    assert send(project, 0, balance, **pin).status_code == 409
    enable_progress(client, headers, device)
    for wrong in [dict(project_id='project-1'), dict(entity_id='stage:S1'), dict(revision=2)]:
        assert send(project, 0, dict(balance, **wrong), **pin).status_code == 422
    assert send(project, 0, balance, progress_parent=str(uuid4()), **pin).status_code == 422
    assert send(project, 0, balance, balance, **pin).status_code == 422
    saved = send(project, 0, balance, **pin)
    assert saved.status_code == 200, saved.text
    assert [row['server_sequence'] for row in saved.json()['results']] == [1, 2]
    assert all(row['duplicate'] for row in send(project, 0, balance, **pin).json()['results'])
    assert send(project, 0, dict(balance, event_id=str(uuid4())), **pin).status_code == 409


def test_note_reorder_checks_all_parents_before_commit(cloud_client):
    client, headers, device, api, _, send = workspace_sender(cloud_client)
    assert client.put(api + 'note-reader-capabilities', headers=headers, json=capabilities(device)).status_code == 204
    assert client.put(api + 'map-reader-capabilities', headers=headers, json=map_capabilities(device)).status_code == 204
    support(client, headers, device)
    params = dict(sender=str(uuid4()), material_version=1)
    owners = [_event(operation='event'), _event(entity_type='map', entity_id='project-map', operation='event')]
    for index, owner in enumerate(owners):
        assert send(owner, index, **params).status_code == 200
    a, b = [dict(row, event_id=str(uuid4()), revision=2) for row in owners]
    parents = [row['event_id'] for row in owners]
    assert send(a, 2, b, note_parent=parents[:1], **params).status_code == 422
    assert send(a, 2, b, note_parent=parents, map_parent=parents, **params).status_code == 422
    assert send(a, 2, dict(b, revision=1), note_parent=parents, **params).status_code == 422
    assert send(a, 2, dict(b, entity_type='document'), note_parent=parents, **params).status_code == 422
    assert send(a, 2, dict(b, project_id='other'), note_parent=parents, **params).status_code == 422
    assert send(a, 2, b, note_parent=[parents[0], str(uuid4())], **params).status_code == 409
    accepted = send(a, 2, b, note_parent=parents, **params)
    assert accepted.status_code == 200, accepted.text
    assert [r['server_sequence'] for r in accepted.json()['results']] == [3, 4]
    assert all(r['duplicate'] for r in send(a, 2, b, note_parent=parents, **params).json()['results'])


def test_activity_preferences_preserve_legacy_history_until_reader_upgrade(cloud_client):
    client, headers, device, api, _, send = workspace_sender(cloud_client)
    engine = cloud_client[1]
    legacy = str(uuid4())
    registration = f'/api/v1/sync/devices/{legacy}'
    assert client.put(registration, headers=headers).status_code == 200
    readers = api + 'game-reader-capabilities'
    current = declaration(device)
    current['account'].update(streak_reward_events=True, activity_events=True)
    for reader in (declaration(legacy), current):
        progress_support(client, headers, reader['device_id'])
        assert client.put(readers, headers=headers, json=reader).status_code == 204

    protocol = dict(protocol_version=3, encrypted_sync_version=3)

    def ack(target, cursor, auth):
        return client.post(api + 'ack', headers=auth, json=dict(protocol, device_id=target, cursor=cursor))

    first = _event(entity_id='project-1', entity_type='project_metadata')
    second = dict(first, event_id=str(uuid4()), revision=2)
    assert send(first, 0).status_code == 200
    assert ack(legacy, 1, headers).status_code == 204
    assert send(second, 1, workspace_parent=first['event_id']).status_code == 200
    assert not client.get(readers + '?web_game_version=24', headers=headers).json()['ready']
    assert ack(device, 2, headers).status_code == 204

    prefs = api + 'preferences'
    old = dict(revision=1, object=dict(_object(ciphertext=b'x' * 1040), crypto_version=2, aad_version=2))
    assert client.put(prefs, headers=headers, json=old).json() == 1
    read = {**headers, 'X-Worta-Game-Reader': '24', 'X-Worta-Sync-Profile': '1'}
    write = {**read, 'X-Worta-Producers': '6.4.1'}
    assert client.get(prefs, headers=read).json() == old
    assert client.get(readers + '?web_game_version=24', headers=headers).json()['ready']

    # A rejected compare-and-swap must leave the previous reader contract intact.
    updated = dict(revision=2, object=dict(_object(b'a' * 24, b'y' * 1040), crypto_version=2, aad_version=2))
    save = prefs + '?web_game_version=24'
    assert client.put(save, headers=headers, json=updated).status_code == 409
    stale = client.put(save, headers=write, json=dict(updated, revision=3))
    assert stale.status_code == 409 and stale.json()['detail']['code'] == 'preferences_changed'
    assert client.get(prefs, headers=headers).json() == old
    with engine.connect() as db:
        assert not db.scalar(text('SELECT activity_required FROM sync_user_state'))
    assert client.put(save, headers=write, json=updated).json() == 2
    assert client.put(save, headers=write, json=updated).status_code == 409
    with engine.connect() as db:
        assert db.scalar(text('SELECT activity_required FROM sync_user_state'))
    for path in (prefs, api + 'compatibility'):
        refused = client.get(path, headers=headers)
        assert refused.status_code == 409 and refused.json()['detail']['code'] == 'sync_format_unsupported'
    assert client.get(api + 'compatibility', headers=read).json()['blocked'] == []
    recovery = '/api/v3/recovery/encrypted/history'
    page = dict(since=0, expected_cursor=2, expected_epoch=2)
    assert client.get(recovery, headers=headers, params=page).status_code == 409
    assert len(client.get(recovery, headers=read, params=page).json()['items']) == 2
    assert client.put(prefs, headers=headers, json=dict(old, revision=3)).status_code == 409
    assert client.get(prefs, headers=read).json() == updated
    assert client.put(registration, headers=headers).json()['last_ack_cursor'] == 1
    assert client.get(readers + '?web_game_version=23', headers=headers).json()['ready']

    entry = _event(entity_type='progress', operation='event', entity_id='project')
    batch = dict(protocol, device_id=device, items=[dict(event=entry, object=_object())])
    for duplicate in (False, True):
        result = client.post(api + 'push?native_game_version=24', headers=write, json=batch)
        assert result.json()['results'] == [dict(event_id=entry['event_id'], server_sequence=3, duplicate=duplicate)]

    pull = dict(protocol, device_id=legacy, since=1)

    def blocked(auth):
        for result in (client.get(api + 'pull', headers=auth, params=pull), ack(legacy, 3, auth)):
            assert result.status_code == 409 and result.json()['detail']['code'] == 'game_reader_required'

    blocked(read)
    assert client.put(readers, headers=read, json=dict(current, device_id=legacy)).status_code == 204
    blocked(headers)
    assert client.put(registration, headers=read).json()['last_ack_cursor'] == 1
    page = client.get(api + 'pull', headers=read, params=pull).json()
    assert [row['event']['event_id'] for row in page['items']] == [second['event_id'], entry['event_id']]
    assert ack(legacy, 3, read).status_code == 204


def test_legacy_streak_credit_retry_and_reader_return_during_upgrade(cloud_client):
    client, headers, device, api, _, send = workspace_sender(cloud_client)
    engine = cloud_client[1]
    with engine.connect() as db:
        user = str(db.scalar(text('SELECT user_id FROM sync_devices')))
    readers = api + 'game-reader-capabilities'
    current = declaration(device)
    current['account'].update(streak_reward_events=True, activity_events=True)
    progress_support(client, headers, device)
    assert client.put(readers, headers=headers, json=current).status_code == 204
    write = {**headers, 'X-Worta-Game-Reader': '24', 'X-Worta-Sync-Profile': '1', 'X-Worta-Producers': '6.4.1'}
    protocol = dict(protocol_version=3, encrypted_sync_version=3)
    url = api + 'account/push?native_game_version=23'

    def credit(revision):
        key = str(uuid4())
        event = _event(scope='account', canonical_user_id=user, entity_type='account_game',
                       entity_id='game:' + key, event_id=key, revision=revision)
        del event['project_id']
        return dict(protocol, device_id=device, items=[
            dict(event=event, object=dict(_object(), crypto_version=2, aad_version=2)),
        ])

    def ack(target, cursor):
        body = dict(protocol, device_id=target, cursor=cursor)
        assert client.post(api + 'ack', headers=headers, json=body).status_code == 204

    previous = credit(1)
    assert client.post(url, headers=write, json=previous).status_code == 200
    legacy = str(uuid4())
    assert client.put(f'/api/v1/sync/devices/{legacy}', headers=headers).status_code == 200
    progress_support(client, headers, legacy)
    assert client.put(readers, headers=headers, json=declaration(legacy)).status_code == 204
    first = _event(entity_id='project-1', entity_type='project_metadata')
    assert send(first, 1).status_code == 200
    ack(device, 2)
    gate = readers + '?web_game_version=23'
    # Neither a registration with no history nor one catching up is dormant.
    assert not client.get(gate, headers=headers).json()['ready']
    ack(legacy, 1)
    assert not client.get(gate, headers=headers).json()['ready']
    second = dict(first, event_id=str(uuid4()), revision=2)
    assert send(second, 2, workspace_parent=first['event_id']).status_code == 200
    ack(device, 3)
    assert client.get(gate, headers=headers).json()['ready']
    assert client.post(url, headers=write, json=previous).json()['results'][0]['duplicate']
    pending = credit(2)
    # The reader returns between the preflight and the write.
    ack(legacy, 2)
    assert client.post(url, headers=write, json=pending).status_code == 409
    with engine.connect() as db:
        assert not db.scalar(text('SELECT activity_required FROM sync_user_state'))
        assert db.scalar(text('SELECT count(*) FROM sync_events')) == 3
    third = dict(first, event_id=str(uuid4()), revision=3)
    assert send(third, 3, workspace_parent=second['event_id']).status_code == 200
    ack(device, 4)
    for duplicate in (False, True):
        result = client.post(url, headers=write, json=pending)
        assert result.json()['results'][0]['duplicate'] is duplicate
    with engine.connect() as db:
        assert db.scalar(text('SELECT activity_required FROM sync_user_state'))
        assert db.scalar(text("SELECT count(*) FROM sync_events WHERE entity_type='account_game'")) == 2
