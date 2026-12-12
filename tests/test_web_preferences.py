"""Authenticated, versioned Web preferences on isolated PostgreSQL."""
import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import text

from test_cloud_auth import cloud_client, create_user, login, migrated_database
from test_cloud_encrypted_sync import _headers, _object


def test_preferences_revision_isolation_and_upgrade(cloud_client):
    client, engine = cloud_client
    user = create_user(engine)
    create_user(engine, username='BeaWriter', email='bea@example.test')
    headers = _headers(login(client).json()['access_token'])
    other = _headers(login(client, username='BeaWriter').json()['access_token'])
    endpoint = '/api/v3/sync/encrypted/preferences'
    config = Config('alembic.ini')
    command.downgrade(config, 'notification_reads')
    command.upgrade(config, 'head')
    body = dict(revision=1, object=dict(_object(ciphertext=b'x' * 1040), crypto_version=2, aad_version=2))
    assert client.get(endpoint).status_code == 401
    assert client.put(endpoint, json=body).status_code == 401
    assert client.get(endpoint, headers=headers).json() is None

    def send(payload):
        return client.put(endpoint, headers=headers, json=payload)

    assert send(dict(body, language='ru')).status_code == 422
    assert send(dict(body, object=_object())).status_code == 422
    assert send(dict(body, revision=2)).status_code == 409
    assert send(body).json() == 1
    assert send(body).status_code == 409
    assert client.get(endpoint, headers=other).json() is None
    assert send(dict(body, revision=2)).status_code == 409
    update = dict(revision=2, object=dict(_object(b'm' * 24, b'y' * 1040), crypto_version=2, aad_version=2))
    assert send(update).json() == 2
    assert send(update).status_code == 409
    command.upgrade(config, 'head')
    with pytest.raises(RuntimeError, match='lose encrypted Web preferences'):
        command.downgrade(config, 'notification_reads')
    assert client.get(endpoint, headers=headers).json() == update
    with engine.connect() as db:
        assert db.scalar(text('SELECT count(*) FROM sync_events WHERE user_id=:uid'), {'uid':user}) == 0
