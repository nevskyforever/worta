"""HTTP contract of the optional Web registry and transport snapshot."""
from uuid import uuid4

from sqlalchemy import event as sqlalchemy_event, select
from sqlalchemy.orm import Session

from backend.app.cloud.models import AuthSession, SyncUserState
from backend.app.cloud.schemas import SYNC_MAX_WIRE_INTEGER
from backend.app.cloud.tokens import utc_now
from test_cloud_admin import _admin
from test_cloud_auth import cloud_client, create_user, login, migrated_database
from test_cloud_encrypted_sync import _device, _enable, _encrypted_request, _event, _headers, _object
from test_cloud_project_bootstrap import _complete, _register


_BOOTSTRAP = '/api/v1/cloud/projects/bootstrap'
_STATE = _BOOTSTRAP + '?sync_state=1'
_CAPABILITIES = '/api/v2/sync/encrypted/capabilities'


def _read_state(client, token):
    headers = _headers(token)
    app_engine = client.app.state.cloud_database.engine
    statements = []

    def capture(_conn, _cursor, statement, _parameters, _context, _many):
        statements.append(statement.strip().lower())

    sqlalchemy_event.listen(app_engine, 'before_cursor_execute', capture)
    try:
        response = client.get(_STATE, headers=headers)
    finally:
        sqlalchemy_event.remove(app_engine, 'before_cursor_execute', capture)
    assert response.status_code == 200
    assert response.headers['cache-control'] == 'no-store'
    assert all(sql.startswith('select ') for sql in statements)
    snapshots = [sql for sql in statements if 'cloud_projects' in sql or 'sync_user_state' in sql]
    assert len(snapshots) == 1
    assert 'cloud_projects' in snapshots[0] and 'sync_user_state' in snapshots[0]

    registry = client.get(_BOOTSTRAP, headers=headers)
    mode = client.get(_CAPABILITIES, headers=headers)
    assert registry.status_code == mode.status_code == 200
    assert set(registry.json()) == {'projects', 'current_cursor'}
    assert response.json() == {'registry': registry.json(), 'mode': mode.json()}
    return response.json()


def test_sync_state_empty_account_and_wire_boundaries(cloud_client):
    client, engine = cloud_client
    user = create_user(engine)
    token = login(client).json()['access_token']
    assert _read_state(client, token) == {
        'registry': {'projects': [], 'current_cursor': 0},
        'mode': {'supported_transport_version': 2, 'writer_transport_version': 1, 'cutover_epoch': 0},
    }
    with Session(engine) as db:
        assert db.get(SyncUserState, user) is None
        db.add(SyncUserState(user_id=user, current_sequence=SYNC_MAX_WIRE_INTEGER, cutover_epoch=SYNC_MAX_WIRE_INTEGER))
        db.commit()
    state = _read_state(client, token)
    assert state['registry']['current_cursor'] == state['mode']['cutover_epoch'] == SYNC_MAX_WIRE_INTEGER


def test_sync_state_tracks_bootstrap_and_transport_for_the_authenticated_owner(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    create_user(engine, username='Other', email='other@example.test')
    token = login(client).json()['access_token']
    other = login(client, 'Other').json()['access_token']
    headers = _headers(token)
    device = _device(client, token)
    _enable(client, token, 'legacy')
    _enable(client, other, 'foreign')
    project = 'п' * 512
    bootstrap = str(uuid4())
    assert _register(client, token, project, bootstrap, device).status_code == 200
    state = _read_state(client, token)
    assert [row['state'] for row in state['registry']['projects']] == ['legacy', 'initializing']
    assert state['mode']['writer_transport_version'] == 1
    event = _event(project_id=project)
    assert client.post('/api/v1/sync/encrypted/push', headers=headers,
                       json=_encrypted_request(device, (event, _object()))).status_code == 200
    assert _complete(client, token, project, bootstrap, device, 1, 1).status_code == 200
    assert client.post('/api/v2/sync/encrypted/cutover', headers=headers,
                       json={'expected_cutover_epoch': 0}).status_code == 200
    state = _read_state(client, token)
    assert state['registry']['current_cursor'] == 1
    assert state['registry']['projects'][1]['state'] == 'active'
    assert state['mode']['writer_transport_version'] == 2 and state['mode']['cutover_epoch'] == 1
    assert client.post('/api/v3/sync/encrypted/reader-ready', headers=headers,
                       json={'device_id': device, 'reader_transport_version': 3}).status_code == 204
    assert client.post('/api/v3/sync/encrypted/cutover', headers=headers,
                       json={'expected_cutover_epoch': 1}).status_code == 200
    state = _read_state(client, token)
    assert state['mode'] == {'supported_transport_version': 2, 'writer_transport_version': 3, 'cutover_epoch': 2}
    foreign = _read_state(client, other)
    assert [row['project_id'] for row in foreign['registry']['projects']] == ['foreign']
    assert foreign['registry']['current_cursor'] == 0
    assert foreign['mode']['writer_transport_version'] == 1


def test_sync_state_rejects_bad_options_and_unauthorized_sessions(cloud_client, monkeypatch):
    client, engine = cloud_client
    create_user(engine)
    create_user(engine, username='Unaccepted', email='unaccepted@example.test', accept_legal=False)
    _admin(engine, monkeypatch)
    headers = _headers(login(client).json()['access_token'])
    unaccepted = _headers(login(client, 'Unaccepted').json()['access_token'])
    admin = _headers(login(client, 'Admin', admin=True).json()['access_token'])
    assert client.get(_STATE).status_code == 401
    assert client.get(_STATE, headers=unaccepted).status_code == 451
    assert client.get(_STATE, headers=admin).status_code == 403
    for query in ('sync_state=', 'sync_state=0', 'sync_state=01', 'sync_state=true', 'sync_state=2',
                  'sync_state=1&sync_state=1', 'sync_state=0&sync_state=1', 'sync_state=1&user_id=other'):
        invalid = client.get(f'{_BOOTSTRAP}?{query}', headers=headers)
        assert invalid.status_code == 422 and 'registry' not in invalid.json()
    assert client.post('/api/v1/auth/logout', headers=headers).status_code == 204
    assert client.get(_STATE, headers=headers).status_code == 401


def test_sync_state_revocation_between_access_check_and_snapshot(cloud_client):
    client, engine = cloud_client
    user = create_user(engine)
    headers = _headers(login(client).json()['access_token'])
    app_engine = client.app.state.cloud_database.engine

    def revoke(_conn, _cursor, statement, _parameters, _context, _many):
        if 'user_document_acceptances' in statement:
            with Session(engine) as other:
                other.scalar(select(AuthSession).where(AuthSession.user_id == user)).revoked_at = utc_now()
                other.commit()

    sqlalchemy_event.listen(app_engine, 'after_cursor_execute', revoke)
    try:
        response = client.get(_STATE, headers=headers)
    finally:
        sqlalchemy_event.remove(app_engine, 'after_cursor_execute', revoke)
    assert response.status_code == 401 and response.json()['detail']['code'] == 'invalid_token'
