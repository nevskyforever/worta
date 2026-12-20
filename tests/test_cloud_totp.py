"""Exercise the administrator proof at the HTTP boundary against PostgreSQL."""
from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from urllib.parse import parse_qs, urlsplit

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import select, text
from sqlalchemy.orm import Session

from backend.app.cloud import totp
from backend.app.cloud.admin_access import invalidate_access
from backend.app.cloud.models import AdminTotp, AuthRefreshToken, AuthSession, User
from backend.app.cloud.tokens import utc_now
from test_cloud_auth import (ROOT, _database_url, authenticator_code, cloud_client,
                             create_user, login, migrated_database)
from test_cloud_email_recovery import _token_from


LOGIN = '/api/v1/auth/login'
BROWSER = '/api/v1/auth/browser/login'
BROWSER_HEADERS = {'X-Worta-Browser': '1', 'Sec-Fetch-Site': 'same-origin'}
PASSWORD = 'correct horse battery staple'


def promote(engine, user_id, *, revoke=True):
    with Session(engine) as db:
        user = db.get(User, user_id)
        if revoke:
            invalidate_access(db, user)
        user.role = 'admin'
        user.email_verified = True
        db.commit()


def begin(client):
    result = client.post(LOGIN, json=dict(username='Arthur', password=PASSWORD, admin_mode=True))
    assert result.status_code == 401
    assert result.headers['cache-control'] == 'no-store'
    assert 'set-cookie' not in result.headers
    data = result.json()['detail']
    assert data['code'] == 'totp_required'
    assert set(data) <= {'code', 'uri', 'challenge'}
    return data


def complete(client, details, code, *, browser=False):
    return client.post(BROWSER if browser else LOGIN, headers=BROWSER_HEADERS if browser else {},
                       json=dict(challenge=details['challenge'], code=code))


@pytest.mark.parametrize('timestamp,expected', [(59, '287082'), (1111111109, '081804'),
                                                 (1234567890, '005924'), (20000000000, '353130')])
def test_rfc_6238_sha1_six_digit_suffix(timestamp, expected):
    assert totp._totp(b'12345678901234567890', timestamp // 30) == expected


def test_enrollment_guard_channel_replay_and_cookie(cloud_client, monkeypatch):
    client, engine = cloud_client
    user_id = create_user(engine)
    promote(engine, user_id)
    now = utc_now()
    step = int(now.timestamp()) // 30
    monkeypatch.setattr(totp, 'utc_now', lambda: now)
    denied = client.post(LOGIN, json=dict(username='Arthur', password='wrong', admin_mode=True))
    assert denied.json()['detail']['code'] == 'invalid_credentials'
    detail = begin(client)
    assert detail['uri'].startswith('otpauth://totp/worta:arthur%40example.test?')
    with Session(engine) as db:
        state = db.get(AdminTotp, user_id)
        seed = parse_qs(urlsplit(detail['uri']).query)['secret'][0]
        assert state.confirmed_at is None and state.challenge_hash != detail['challenge']
        assert base64.b32decode(seed) not in state.encrypted_seed and seed.encode() not in state.encrypted_seed
        assert db.scalar(select(AuthSession)) is None and db.scalar(select(AuthRefreshToken)) is None
    otp = authenticator_code(detail['uri'], step)
    assert complete(client, detail, otp, browser=True).status_code == 401
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: complete(client, detail, otp), range(2)))
    assert sorted(result.status_code for result in results) == [200, 401]
    token = next(result.json()['access_token'] for result in results if result.status_code == 200)
    assert client.get('/api/v1/account/me', headers={'Authorization': f'Bearer {token}'}).json()['role'] == 'admin'
    another = begin(client)
    assert 'uri' not in another
    assert complete(client, another, otp).json()['detail']['code'] == 'totp_invalid'
    next_otp = authenticator_code(detail['uri'], step + 1)
    assert complete(client, another, next_otp, browser=True).status_code == 401
    for browser in (False, True):
        reply = client.post(BROWSER if browser else LOGIN, headers=BROWSER_HEADERS if browser else {},
                            json=dict(username='Arthur', password=PASSWORD, admin_mode=browser))
        assert reply.status_code == 200
        access = {'Authorization': 'Bearer ' + reply.json()['access_token']}
        assert client.get('/api/v1/account/me', headers=access).json()['role'] == 'user'
        assert client.get('/api/v1/admin/users', headers=access).status_code == 403
        if browser:
            assert 'refresh_token' not in reply.json()
            cookie = reply.headers['set-cookie']
            assert 'HttpOnly' in cookie and 'Secure' in cookie
            refreshed = client.post('/api/v1/auth/browser/restore', headers={
                **BROWSER_HEADERS, 'Cookie': cookie.split(';')[0],
            })
        else:
            refreshed = client.post('/api/v1/auth/refresh', json={'refresh_token': reply.json()['refresh_token']})
        assert refreshed.status_code == 200
        access = {'Authorization': 'Bearer ' + refreshed.json()['access_token']}
        assert client.get('/api/v1/account/me', headers=access).json()['role'] == 'user'
        assert client.get('/api/v1/admin/access', headers=access).status_code == 403
        assert client.post('/api/v1/auth/logout', headers=access).status_code == 204
        assert client.get('/api/v1/account/me', headers=access).status_code == 401
    # Signing into the workspace cannot consume or replace the panel's challenge.
    assert complete(client, another, next_otp).status_code == 200
    with Session(engine) as db:
        assert db.get(AdminTotp, user_id).confirmed_at is not None
        assert all(session.totp_verified == session.admin_mode for session in db.scalars(select(AuthSession)))
    monkeypatch.setenv('NFPROGRESS_DATABASE_URL', _database_url())
    with pytest.raises(RuntimeError, match='Cannot discard enrolled administrator authenticators'):
        command.downgrade(Config(str(ROOT / 'alembic.ini')), 'merge_sync_game')
    assert 'uri' not in begin(client)


def test_limited_attempts_survive_reissue_and_timeout(cloud_client, monkeypatch):
    client, engine = cloud_client
    promote(engine, create_user(engine))
    now = utc_now()
    monkeypatch.setattr(totp, 'utc_now', lambda: now)
    detail = begin(client)
    stale = begin(client)
    assert complete(client, detail, '000000').json()['detail']['code'] == 'totp_expired'
    now += timedelta(minutes=5)
    assert complete(client, stale, '000000').json()['detail']['code'] == 'totp_expired'
    for attempt in range(5):
        detail = begin(client)
        failed = complete(client, detail, 'xxxxxx')
        assert failed.status_code == (401 if attempt < 4 else 429)
    assert client.post(LOGIN, json=dict(username='Arthur', password=PASSWORD, admin_mode=True)).status_code == 429
    now += timedelta(minutes=10)
    detail = begin(client)
    assert complete(client, detail, authenticator_code(detail['uri'], int(now.timestamp()) // 30)).status_code == 200


def test_workspace_session_cannot_be_upgraded_without_proof(cloud_client):
    client, engine = cloud_client
    promote(engine, create_user(engine))
    tokens = client.post(LOGIN, json=dict(username='Arthur', password=PASSWORD)).json()
    with Session(engine) as db:
        workspace = db.scalars(select(AuthSession)).one()
        assert not workspace.totp_verified and not workspace.admin_mode
        workspace.admin_mode = True
        db.commit()
    headers = {'Authorization': 'Bearer ' + tokens['access_token']}
    assert client.get('/api/v1/admin/users', headers=headers).status_code == 401
    assert client.post('/api/v1/auth/refresh', json={'refresh_token': tokens['refresh_token']}).status_code == 401


def test_old_sessions_and_password_reset_cannot_skip_second_factor(cloud_client):
    client, engine = cloud_client
    user_id = create_user(engine)
    previous = login(client).json()
    promote(engine, user_id)
    headers = {'Authorization': 'Bearer ' + previous['access_token']}
    assert client.get('/api/v1/account/me', headers=headers).status_code == 401
    assert client.post('/api/v1/auth/refresh', json={'refresh_token': previous['refresh_token']}).status_code == 401
    pending = begin(client)
    response = client.post('/api/v1/auth/password-reset/request', json={'email': 'arthur@example.test'})
    assert response.status_code == 202
    raw = _token_from(client.app.state.email_sender, '/reset-password')
    reset = client.post('/api/v1/auth/password-reset/confirm', json={
        'token': raw, 'new_password': 'replacement passphrase with adequate length',
    })
    assert reset.status_code == 200
    code = authenticator_code(pending['uri'], int(utc_now().timestamp()) // 30)
    assert complete(client, pending, code).json()['detail']['code'] == 'totp_expired'


def test_migration_revokes_only_administrators_and_repeats(cloud_client, monkeypatch):
    client, engine = cloud_client
    promoted = create_user(engine)
    create_user(engine, username='Writer', email='writer@example.test')
    assert login(client).status_code == login(client, 'Writer').status_code == 200
    # Leave the historical administrator session for the migration itself to revoke.
    promote(engine, promoted, revoke=False)
    monkeypatch.setenv('NFPROGRESS_DATABASE_URL', _database_url())
    cfg = Config(str(ROOT / 'alembic.ini'))
    command.downgrade(cfg, 'merge_sync_game')
    for _ in range(2):
        command.upgrade(cfg, 'head')
    with engine.connect() as db:
        assert db.execute(text('SELECT username FROM users JOIN auth_sessions ON user_id = users.id '
                               'WHERE revoked_at IS NULL')).scalars().all() == ['Writer']
    assert 'uri' in begin(client)
