"""Account-scoped encrypted inbox, independent of projects and their sync cursors."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import inspect, text
from sqlalchemy.exc import IntegrityError, OperationalError

from backend.app.cloud.models import QuickNoteInbox
from test_cloud_admin import _admin, _headers as _admin_headers
from test_cloud_auth import ROOT, cloud_client, create_user, login, migrated_database
from test_cloud_encrypted_sync import _headers, _object

PATH = '/api/v3/sync/encrypted/quick-notes'


def _snapshot(revision=1, marker=b'a', size=4112):
    envelope = dict(_object(marker * 24, marker * size), crypto_version=2, aad_version=2)
    return {'revision': revision, 'object': envelope}


def test_quick_notes_are_private_and_use_no_project_slots_or_history(cloud_client, monkeypatch):
    client, engine = cloud_client
    owner_id = create_user(engine)
    create_user(engine, username='Pending', email='pending@example.test', accept_legal=False)
    create_user(engine, username='OtherUser', email='other@example.test')
    _admin(engine, monkeypatch)
    admin = _admin_headers(client)
    assert client.patch('/api/v1/admin/limits', headers=admin, json={'max_cloud_projects': 0}).status_code == 200
    owner = _headers(login(client).json()['access_token'])
    other = _headers(login(client, 'OtherUser').json()['access_token'])
    pending = _headers(login(client, 'Pending').json()['access_token'])
    for auth, expected in [({}, 401), (pending, 451), (admin, 403)]:
        assert client.get(PATH, headers=auth).status_code == expected
        assert client.put(PATH, headers=auth, json=_snapshot()).status_code == expected

    other_inbox = _snapshot(marker=b'z', size=524304)
    for auth, snapshot in [(owner, _snapshot()), (other, other_inbox)]:
        missing = client.get(PATH, headers=auth)
        assert missing.status_code == 200 and missing.json() is None
        assert missing.headers['Cache-Control'] == 'no-store'
        saved = client.put(PATH, headers=auth, json=snapshot)
        assert saved.status_code == 200 and saved.json() == 1
        assert saved.headers['Cache-Control'] == 'no-store'
        result = client.get(PATH, headers=auth)
        assert result.headers['Cache-Control'] == 'no-store'
        assert result.json() == snapshot
    forged = {**_snapshot(2, b'x'), 'user_id': str(owner_id)}
    assert client.put(PATH, headers=other, json=forged).status_code == 422
    assert client.get(PATH, headers=other, params={'user_id': str(owner_id)}).json() == other_inbox
    other_inbox = _snapshot(2, b'x')
    assert client.put(PATH, headers=other, json=other_inbox).json() == 2
    assert client.get(PATH, headers=owner).json() == _snapshot()
    with engine.connect() as db:
        assert db.scalar(text('SELECT count(*) FROM quick_notes')) == 2
        assert db.scalar(text('SELECT count(*) FROM cloud_projects')) == 0
        assert db.scalar(text('SELECT count(*) FROM sync_events')) == 0
        assert db.scalar(text('SELECT count(*) FROM sync_devices')) == 0
    account = f'/api/v1/admin/users/{owner_id}'
    assert client.request('DELETE', account, headers=admin, json={'confirm_username': 'Arthur'}).status_code == 200
    assert client.get(PATH, headers=owner).status_code == 401
    assert client.put(PATH, headers=owner, json=_snapshot(2, b'b')).status_code == 401
    assert client.get(PATH, headers=other).json() == other_inbox
    with engine.connect() as db:
        assert db.scalar(text('SELECT count(*) FROM quick_notes')) == 1


def test_quick_notes_reject_plaintext_malformed_envelopes_and_stale_writes(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    headers = _headers(login(client).json()['access_token'])
    first = _snapshot()
    invalid = [{**first, 'revision': value} for value in (0, -1, 2147483648, '1', True)]
    invalid.extend(_snapshot(size=size) for size in (16, 4111, 4113, 524305))
    invalid.append({**first, 'text': 'forbidden plaintext'})
    for change in [
        {'crypto_version': 1}, {'crypto_version': '2'}, {'aad_version': 3},
        {'nonce': _object(nonce=b'n' * 23)['nonce']}, {'nonce': '==invalid'},
        {'ciphertext': first['object']['ciphertext'] + '='}, {'title': 'forbidden plaintext'},
    ]:
        invalid.append({**first, 'object': {**first['object'], **change}})
    for snapshot in invalid:
        rejected = client.put(PATH, headers=headers, json=snapshot)
        assert rejected.status_code == 422 and 'forbidden plaintext' not in rejected.text
    assert client.put(PATH, headers=headers, json=_snapshot(2)).status_code == 409
    assert client.get(PATH, headers=headers).json() is None
    assert client.put(PATH, headers=headers, json=first).json() == 1
    for conflict in [_snapshot(1, b'b'), _snapshot(2, b'a'), _snapshot(3, b'c')]:
        rejected = client.put(PATH, headers=headers, json=conflict)
        assert rejected.status_code == 409 and rejected.json()['detail']['code'] == 'quick_notes_changed'
    assert client.get(PATH, headers=headers).json() == first


def test_quick_notes_only_one_concurrent_writer_wins_each_revision(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    headers = _headers(login(client).json()['access_token'])
    barrier = Barrier(2)

    def save(snapshot):
        barrier.wait(timeout=10)
        return client.put(PATH, headers=headers, json=snapshot)

    for revision, markers in [(1, (b'a', b'b')), (2, (b'c', b'd'))]:
        candidates = [_snapshot(revision, marker, 4096 * revision + 16) for marker in markers]
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(save, candidates))
        statuses = [result.status_code for result in results]
        assert sorted(statuses) == [200, 409]
        winner = statuses.index(200)
        assert results[winner].json() == revision
        assert client.get(PATH, headers=headers).json() == candidates[winner]
    with engine.connect() as db:
        assert db.scalar(text('SELECT count(*) FROM quick_notes')) == 1


def test_quick_notes_upgrade_preserves_existing_data_and_refuses_lossy_downgrade(cloud_client):
    client, engine = cloud_client
    config = Config(str(ROOT / 'alembic.ini'))
    command.downgrade(config, 'work_positions')
    assert not inspect(engine).has_table('quick_notes')
    user = create_user(engine)
    headers = _headers(login(client).json()['access_token'])
    prefs = '/api/v3/sync/encrypted/preferences'
    existing = _snapshot(size=1040)
    assert client.put(prefs, headers=headers, json=existing).json() == 1
    command.upgrade(config, 'head')
    command.upgrade(config, 'head')
    table = QuickNoteInbox.__table__
    assert {col['name'] for col in inspect(engine).get_columns('quick_notes')} == set(table.columns.keys())
    assert client.get(prefs, headers=headers).json() == existing
    assert client.get(PATH, headers=headers).json() is None
    row = dict(user_id=user, revision=1, nonce=b'a' * 24, ciphertext=b'a' * 4112)
    for changes in [{'user_id': uuid4()}, {'revision': 0}, {'nonce': b'n' * 23},
                    {'ciphertext': b'x' * 16}, {'ciphertext': b'x' * 4113}, {'ciphertext': b'x' * 528400}]:
        with pytest.raises(IntegrityError), engine.begin() as db:
            db.execute(table.insert(), {**row, **changes})
    with ThreadPoolExecutor(max_workers=1) as pool, engine.connect() as db:
        db.execute(table.insert(), row)
        with pytest.raises(OperationalError) as locked:
            pool.submit(command.downgrade, config, 'work_positions').result(timeout=10)
        assert locked.value.orig.sqlstate == '55P03'
    assert client.put(PATH, headers=headers, json=_snapshot()).json() == 1
    command.upgrade(config, 'head')
    with pytest.raises(RuntimeError, match='lose encrypted quick notes'):
        command.downgrade(config, 'work_positions')
    assert client.get(PATH, headers=headers).json() == _snapshot()
    assert client.get(prefs, headers=headers).json() == existing
    with engine.begin() as db:
        assert db.scalar(text('SELECT version_num FROM alembic_version')) == 'quick_notes'
        db.execute(text('DELETE FROM users WHERE id=:uid'), {'uid': user})
        assert db.scalar(text('SELECT count(*) FROM quick_notes')) == 0
    command.downgrade(config, 'work_positions')
    assert not inspect(engine).has_table('quick_notes')
    command.upgrade(config, 'head')
    assert inspect(engine).has_table('quick_notes')
