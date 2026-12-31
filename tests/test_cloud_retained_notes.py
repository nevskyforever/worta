"""First Web writes of the retained output of an encrypted Note resolution."""
from uuid import uuid4

import pytest
from sqlalchemy import text

from test_cloud_auth import cloud_client, migrated_database
from test_cloud_c18_content_note_gate import capabilities
from test_cloud_c18_map_gate import map_capabilities
from test_cloud_encrypted_sync import _event, _object
from test_web_workspace_push import workspace_sender


@pytest.fixture
def notes(cloud_client):
    client, headers, device, api, _, _ = workspace_sender(cloud_client)
    browser = str(uuid4())
    assert client.put(api + 'note-reader-capabilities', headers=headers, json=capabilities(device)).status_code == 204
    assert client.put(api + 'map-reader-capabilities', headers=headers, json=map_capabilities(device)).status_code == 204

    def desktop(*events, version=3):
        body = dict(protocol_version=version, encrypted_sync_version=version, device_id=device,
                    items=[dict(event=e, object=_object()) for e in events])
        response = client.post(f'/api/v{version}/sync/encrypted/push', headers=headers, json=body)
        assert response.status_code == 200, response.text
        return response.json()['current_cursor']

    def web(cursor, *events, profile=True, material=True, encrypted=None, **params):
        write = headers.copy()
        if profile:
            write.update({'X-Worta-Sync-Profile': '1', 'X-Worta-Producers': ','.join(['6.2.0'] * len(events))})
        body = dict(protocol_version=3, encrypted_sync_version=3, device_id=browser,
                    items=[dict(event=e, object=encrypted or _object()) for e in events])
        if material:
            params['material_version'] = 1
        return client.post(api + 'workspace/push', headers=write, json=body, params={
            'expected_cursor': cursor, 'expected_epoch': 2, **params,
        })

    return desktop, web


@pytest.mark.parametrize('version', [2, 3])
def test_retained_note_uses_real_resolution_after_original_advanced(notes, version):
    desktop, web = notes
    # One branch advanced another revision before the automatic decision.
    history = [_event(revision=r, operation='upsert' if version == 2 else 'event') for r in (1, 2, 2, 3)]
    decision = _event(operation='resolution' if version == 2 else 'event', revision=4)
    assert desktop(*history, decision, version=version) == 5
    parent = decision['event_id']
    original = _event(operation='event', revision=5)
    copy = _event(operation='event', revision=5, entity_id='copy')
    params = dict(workspace_parent=parent, retained_note=0)
    assert web(5, original, workspace_parent=parent).status_code == 200
    assert web(5, copy, **params).status_code == 409
    assert web(6, copy, workspace_parent=parent).status_code == 409
    first = web(6, copy, **params)
    assert first.status_code == 200, first.text
    assert first.json()['results'] == [dict(event_id=copy['event_id'], server_sequence=7, duplicate=False)]
    following = _event(operation='event', revision=6, entity_id='copy')
    assert web(7, following, **params).status_code == 409
    assert web(7, following, workspace_parent=copy['event_id']).status_code == 200
    assert web(6, copy, **params).json()['results'][0]['duplicate']
    assert web(6, copy, **params, encrypted=_object(ciphertext=b'x' * 24)).status_code == 409
    assert web(6, copy, workspace_parent=parent).status_code == 409
    assert web(6, copy, workspace_parent=original['event_id'], retained_note=0).status_code == 409
    assert web(5, original, **params).status_code == 409
    future = _event(operation='event', entity_id='other', revision=4)
    desktop(*[_event(entity_id='other', revision=r) for r in (1, 2, 2, 3)], future)
    assert web(6, copy, workspace_parent=future['event_id'], retained_note=0).status_code == 409


def test_retained_note_batch_is_atomic_with_distinct_copies_and_one_owner_per_parent(notes):
    desktop, web = notes
    a, b = [_event(operation='event', entity_id=name, revision=3) for name in ('a', 'b')]
    drawing = _event(operation='event', entity_type='map', entity_id='project-map')
    roots = [_event(entity_id=name, revision=r) for name in ('a', 'b') for r in (1, 2, 2)]
    cursor = desktop(*roots, a, b, drawing)
    events = [_event(operation='event', entity_id=name, revision=4) for name in ('copy-a', 'a', 'copy-b')]
    events.append(dict(drawing, event_id=str(uuid4()), revision=2))
    parents = [e['event_id'] for e in (a, a, b, drawing)]
    params = dict(note_parent=parents, retained_note=[0, 2])
    for indices in ([2, 0], [0, 0], [0, 1, 2], [0, 2, 3], [0, 4]):
        assert web(cursor, *events, note_parent=parents, retained_note=indices).status_code == 422
    for indices in ([0], [1, 2]):
        assert web(cursor, *events, note_parent=parents, retained_note=indices).status_code == 409
    wrong_map = dict(note_parent=[*parents[:3], str(uuid4())], retained_note=[0, 2])
    assert web(cursor, *events, **wrong_map).status_code == 409
    result = web(cursor, *events, **params)
    assert result.status_code == 200, result.text
    assert [row['server_sequence'] for row in result.json()['results']] == [10, 11, 12, 13]
    assert all(row['duplicate'] for row in web(cursor, *events, **params).json()['results'])
    assert web(cursor, *events, note_parent=parents, retained_note=[1, 2]).status_code == 409
    assert web(cursor, *events, **wrong_map).status_code == 409
    assert web(cursor, *events[:3], dict(events[-1], event_id=str(uuid4())), **params).status_code == 409


def test_retained_note_requires_canonical_marker_and_readable_fork(notes, cloud_client):
    desktop, web = notes
    _, engine = cloud_client
    first, sibling = _event(revision=2), _event(revision=2)
    linear = _event(entity_id='linear', operation='event', revision=3)
    late = _event(operation='resolution', revision=3)
    copy = _event(operation='event', revision=4, entity_id='copy')
    params = dict(workspace_parent=late['event_id'], retained_note=0)
    cursor = desktop(_event(), first, sibling, late,
                     _event(entity_id='linear'), _event(entity_id='linear', revision=2), linear)
    for invalid in ('00', '0.0', '0,1', '', '-1', 1, 100, [0, 0]):
        assert web(cursor, copy, workspace_parent=late['event_id'], retained_note=invalid).status_code == 422
    assert web(cursor, copy, retained_note=0).status_code == 422
    assert web(cursor, copy, **params, profile=False).status_code == 422
    assert web(cursor, copy, **params, material=False).status_code == 422
    assert web(cursor, copy, **params, expected_epoch=1).status_code == 409
    assert web(cursor, copy, retained_note=0, workspace_parent=[first['event_id'], late['event_id']]).status_code == 422
    assert web(cursor, copy, retained_note=0, workspace_parent=linear['event_id']).status_code == 409
    assert web(cursor, copy, retained_note=0, workspace_parent=str(uuid4())).status_code == 409
    assert web(cursor, dict(copy, revision=5), **params).status_code == 409
    assert web(cursor, dict(copy, entity_id='note-1'), **params).status_code == 409
    for table, field, key in [('encrypted_objects', 'crypto_version', late['event_id']),
                              ('encrypted_objects', 'aad_version', sibling['event_id']),
                              ('sync_events', 'format_profile', late['event_id'])]:
        with engine.begin() as db:
            db.execute(text(f'UPDATE {table} SET {field}=2 WHERE event_id=:key'), dict(key=key))
        assert web(cursor, copy, **params).status_code == 409
        with engine.begin() as db:
            db.execute(text(f'UPDATE {table} SET {field}=1 WHERE event_id=:key'), dict(key=key))
    assert web(cursor, copy, **params).status_code == 200
