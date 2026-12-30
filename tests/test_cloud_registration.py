from __future__ import annotations

import re
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from unittest.mock import Mock

import altcha
import pytest
from alembic import command
from alembic.config import Config as AlembicConfig
from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from backend.app.cloud.models import (AuthRefreshToken, AuthSession,
                                      EmailVerificationToken,
                                      RegistrationSettings, User)
from backend.app.cloud.passwords import PasswordService
from backend.app.cloud.services import (AccountEmailService,
                                        RegistrationService,
                                        RegistrationUnavailableError)
from backend.app.cloud.tokens import TokenService, utc_now
from backend.app.config import RuntimeConfig
from backend.app.main import create_app
from test_cloud_auth import (AUTH_SECRET, ROOT, _database_url, cloud_client,
                             create_user, login, migrated_database)


def _set_policy(engine, *, mode: str, max_users: int | None = None) -> None:
    with Session(engine) as session:
        settings = session.get(RegistrationSettings, 1)
        assert settings is not None
        settings.mode, settings.max_users = mode, max_users
        session.commit()


def _token(sender) -> str:
    match = re.search(r'/verify-email#token=([^\s]+)', sender.messages[-1].body)
    assert match
    return match.group(1)


def _publish_registration_documents(client) -> None:
    from backend.app.cloud.legal_documents import configured_registry, stable_digest
    client.app.state.legal_document_registry = configured_registry(stable_digest())


def _captcha(client) -> str:
    response = client.get('/api/v1/auth/registration/captcha')
    assert response.status_code == 200 and 'no-store' in response.headers['cache-control']
    challenge = altcha.Challenge.from_dict(response.json())
    solution = altcha.solve_challenge(challenge)
    assert solution is not None
    return altcha.Payload(challenge, solution).to_base64()


def _registration_documents(client) -> list[dict]:
    response = client.get('/api/v1/legal/documents/public')
    assert response.status_code == 200
    return [{key: doc[key] for key in ('document_id', 'revision', 'content_checksum', 'language')}
            for doc in response.json()['documents'] if doc['mandatory']]


def _register(client, *, username='NewWriter', email='new@example.com', password='пароль с Unicode достаточно длинный'):
    policy = client.get('/api/v1/auth/registration').json()
    return client.post('/api/v1/auth/register', json={
        'captcha': _captcha(client) if policy['registration_enabled'] else None,
        'username': username, 'email': email, 'password': password,
        'documents': _registration_documents(client),
    })


def test_c4_migration_seed_and_downgrade_upgrade(migrated_database, monkeypatch):
    monkeypatch.setenv('NFPROGRESS_DATABASE_URL', _database_url())
    config = AlembicConfig(str(ROOT / 'alembic.ini'))
    command.downgrade(config, 'base')
    for revision in ('c1_postgresql_foundation', 'c2_account_auth_core',
                     'c3_email_account_recovery', 'c4_registration_controls'):
        command.upgrade(config, revision)
    with Session(migrated_database) as session:
        settings = session.get(RegistrationSettings, 1)
        assert settings is not None and settings.mode == 'closed' and settings.max_users is None
    command.downgrade(config, 'c3_email_account_recovery')
    with migrated_database.connect() as connection:
        assert connection.execute(text('SELECT version_num FROM alembic_version')).scalar_one() == 'c3_email_account_recovery'
    command.upgrade(config, 'c4_registration_controls')
    with Session(migrated_database) as session:
        settings = session.get(RegistrationSettings, 1)
        assert settings is not None and settings.mode == 'closed' and settings.max_users is None


def test_closed_policy_and_public_policy_are_safe(cloud_client):
    client, engine = cloud_client
    assert client.get('/api/v1/auth/registration').json() == {
        'mode': 'closed', 'registration_enabled': False, 'requires_approval': False,
    }
    response = _register(client)
    assert response.status_code == 403 and response.json()['detail']['code'] == 'registration_closed'
    with Session(engine) as session:
        assert session.scalar(select(func.count()).select_from(User)) == 0
    create_user(engine)
    assert login(client).status_code == 200


def test_registration_policy_gate_avoids_hash_only_when_publicly_unavailable(migrated_database):
    passwords = Mock(spec=PasswordService)
    passwords.hash.return_value = 'test-password-hash'
    tokens = Mock(spec=TokenService)
    tokens.issue_email_verification_token.side_effect = lambda: (
        uuid.uuid4(), 'ev1.test-token.secret', 'a' * 64,
    )
    service = RegistrationService(tokens, passwords=passwords)

    with Session(migrated_database) as session:
        assert service.register(session, username='Closed', email='closed@example.com', password='x' * 15,
                                email_delivery_available=True).code == 'registration_closed'
    assert passwords.hash.call_count == 0
    assert tokens.issue_email_verification_token.call_count == 0

    _set_policy(migrated_database, mode='open')
    with Session(migrated_database) as session, pytest.raises(RegistrationUnavailableError):
        service.register(session, username='Unavailable', email='unavailable@example.com', password='x' * 15,
                         email_delivery_available=False)
    assert passwords.hash.call_count == 0
    assert tokens.issue_email_verification_token.call_count == 0

    with Session(migrated_database) as session:
        assert service.register(session, username='Open', email='open@example.com', password='x' * 15,
                                email_delivery_available=True).code == 'registration_request_accepted'
    with Session(migrated_database) as session:
        assert service.register(session, username=' OPEN ', email='other@example.com', password='x' * 15,
                                email_delivery_available=True).code == 'username_unavailable'
    assert passwords.hash.call_count == 2
    tokens.issue_email_verification_token.assert_called_once()
    with Session(migrated_database) as session:
        assert session.scalar(select(func.count()).select_from(User)) == 1
        assert session.scalar(select(func.count()).select_from(EmailVerificationToken)) == 1


def test_open_registration_verification_and_duplicate_contract(cloud_client):
    client, engine = cloud_client
    _publish_registration_documents(client)
    _set_policy(engine, mode='open')
    first = _register(client)
    invalid_password = _register(client, username='NewWriter', password='short')
    assert invalid_password.status_code == 422 and invalid_password.json()['detail']['code'] == 'invalid_password'
    duplicate_username = _register(client, username=' newwriter ', email='other@example.com')
    duplicate_email = _register(client, username='OtherWriter', email=' NEW@EXAMPLE.COM ')
    assert duplicate_username.status_code == 409
    assert duplicate_username.json()['detail']['code'] == 'username_unavailable'
    assert first.status_code == duplicate_email.status_code == 202
    assert first.json() == duplicate_email.json() == {'code': 'registration_request_accepted'}
    sender = client.app.state.email_sender
    assert len(sender.messages) == 1
    with Session(engine) as session:
        user = session.scalar(select(User).where(User.username_normalized == 'newwriter'))
        assert user is not None
        assert user.role == 'user' and user.status == 'pending' and not user.email_verified
        assert user.registration_mode_at_signup == 'open'
        assert session.scalar(select(func.count()).select_from(User)) == 1
        assert session.scalar(select(func.count()).select_from(AuthSession)) == 0
        assert session.scalar(select(func.count()).select_from(AuthRefreshToken)) == 0
    assert login(client, 'NewWriter', 'пароль с Unicode достаточно длинный').status_code == 401
    verified = client.post('/api/v1/auth/email/verify', json={'token': _token(sender)})
    assert verified.json() == {'code': 'email_verified', 'account_status': 'active', 'activation': 'active'}
    with Session(engine) as session:
        assert session.scalar(select(func.count()).select_from(AuthSession)) == 0
        assert session.scalar(select(func.count()).select_from(AuthRefreshToken)) == 0
    assert login(client, 'NewWriter', 'пароль с Unicode достаточно длинный').status_code == 200
    with Session(engine) as session:
        assert session.scalar(select(func.count()).select_from(AuthSession)) == 1
        assert session.scalar(select(func.count()).select_from(AuthRefreshToken)) == 1


@pytest.mark.parametrize('start_mode,end_mode,expected', [
    ('open', 'closed', ('active', 'active')),
    ('open', 'approval', ('active', 'active')),
    ('approval', 'open', ('pending', 'approval_required')),
    ('approval', 'closed', ('pending', 'approval_required')),
])
def test_signup_policy_snapshot_survives_global_change(cloud_client, start_mode, end_mode, expected):
    client, engine = cloud_client
    _publish_registration_documents(client)
    _set_policy(engine, mode=start_mode)
    assert _register(client, username=f'{start_mode}{end_mode}', email=f'{start_mode}-{end_mode}@example.com').status_code == 202
    raw = _token(client.app.state.email_sender)
    _set_policy(engine, mode=end_mode)
    response = client.post('/api/v1/auth/email/verify', json={'token': raw})
    assert (response.json()['account_status'], response.json()['activation']) == expected


def test_approval_and_capacity_results(cloud_client):
    client, engine = cloud_client
    _publish_registration_documents(client)
    _set_policy(engine, mode='approval')
    _register(client, username='Approval', email='approval@example.com')
    assert client.post('/api/v1/auth/email/verify', json={'token': _token(client.app.state.email_sender)}).json()['activation'] == 'approval_required'
    assert login(client, 'Approval', 'пароль с Unicode достаточно длинный').status_code == 401
    _set_policy(engine, mode='open', max_users=0)
    _register(client, username='NoCapacity', email='capacity@example.com')
    response = client.post('/api/v1/auth/email/verify', json={'token': _token(client.app.state.email_sender)})
    assert response.json() == {'code': 'email_verified', 'account_status': 'pending', 'activation': 'capacity_reached'}
    with Session(engine) as session:
        assert session.scalar(select(User).where(User.username_normalized == 'nocapacity')).email_verified


def test_unlimited_capacity_and_only_active_users_count_toward_limit(cloud_client):
    client, engine = cloud_client
    _publish_registration_documents(client)
    _set_policy(engine, mode='open', max_users=None)
    for status in ('active', 'pending', 'rejected', 'blocked'):
        create_user(engine, username=f'Existing{status}', email=f'existing-{status}@example.test', status=status)
    _register(client, username='Unlimited', email='unlimited@example.com')
    assert client.post('/api/v1/auth/email/verify', json={'token': _token(client.app.state.email_sender)}).json()['activation'] == 'active'

    _set_policy(engine, mode='open', max_users=3)
    _register(client, username='SecondActive', email='second-active@example.com')
    assert client.post('/api/v1/auth/email/verify', json={'token': _token(client.app.state.email_sender)}).json()['activation'] == 'active'
    _register(client, username='OverCapacity', email='over-capacity@example.com')
    result = client.post('/api/v1/auth/email/verify', json={'token': _token(client.app.state.email_sender)})
    assert result.json()['activation'] == 'capacity_reached'


def test_lowering_capacity_preserves_existing_active_users_and_blocks_next_activation(cloud_client):
    client, engine = cloud_client
    _publish_registration_documents(client)
    _set_policy(engine, mode='open', max_users=None)
    for index in range(5):
        create_user(engine, username=f'Kept{index}', email=f'kept-{index}@example.test')
    _set_policy(engine, mode='open', max_users=2)
    _register(client, username='AfterLowering', email='after-lowering@example.com')
    result = client.post('/api/v1/auth/email/verify', json={'token': _token(client.app.state.email_sender)})
    assert result.json()['activation'] == 'capacity_reached'
    with Session(engine) as session:
        assert session.scalar(select(func.count()).select_from(User).where(User.status == 'active')) == 5
    assert login(client, 'Kept0').status_code == 200


def test_registration_validation_and_privilege_fields_are_rejected(cloud_client):
    client, _engine = cloud_client
    _publish_registration_documents(client)
    _set_policy(_engine, mode='open')
    cases = [
        {'username': '   ', 'email': 'valid@example.com', 'password': 'x' * 15},
        {'username': 'x' * 129, 'email': 'valid@example.com', 'password': 'x' * 15},
        {'username': 'Valid', 'email': 'bad-address', 'password': 'x' * 15},
        {'username': 'Valid', 'email': 'valid@example.com', 'password': 'too short'},
        {'username': 'Valid', 'email': 'valid@example.com', 'password': 'x' * 1025},
        {'username': 'Valid', 'email': 'valid@example.com', 'password': 'x' * 15, 'role': 'admin'},
        {'username': 'Valid', 'email': 'valid@example.com', 'password': 'x' * 15, 'status': 'active'},
        {'username': 'Valid', 'email': 'valid@example.com', 'password': 'x' * 15, 'email_verified': True},
        {'username': 'Valid', 'email': 'valid@example.com', 'password': 'x' * 15, 'registration_mode_at_signup': 'open'},
    ]
    confirmations = _registration_documents(client)
    assert all(client.post('/api/v1/auth/register', json={**payload, 'documents': confirmations}).status_code == 422
               for payload in cases)


def test_public_resend_is_generic_and_only_delivers_to_eligible_public_pending(cloud_client):
    client, engine = cloud_client
    _publish_registration_documents(client)
    _set_policy(engine, mode='open')
    _register(client, username='Resend', email='resend@example.com')
    sender = client.app.state.email_sender
    with Session(engine) as session:
        token = session.scalar(select(EmailVerificationToken))
        token.created_at = utc_now().replace(year=utc_now().year - 1)
        session.commit()
    eligible = client.post('/api/v1/auth/email/verification/request', json={'email': 'RESEND@example.com'})
    unknown = client.post('/api/v1/auth/email/verification/request', json={'email': 'unknown@example.com'})
    assert eligible.status_code == unknown.status_code == 202
    assert eligible.json() == unknown.json() == {'code': 'verification_request_accepted'}
    assert len(sender.messages) == 2
    with Session(engine) as session:
        user = session.scalar(select(User).where(User.username_normalized == 'resend'))
        user.status = 'blocked'
        session.commit()
    blocked = client.post('/api/v1/auth/email/verification/request', json={'email': 'resend@example.com'})
    assert blocked.status_code == 202 and blocked.json() == unknown.json() and len(sender.messages) == 2


def test_public_resend_inherits_c3_throttle_with_controlled_clock(migrated_database):
    _set_policy(migrated_database, mode='open')
    with Session(migrated_database) as session:
        registered = RegistrationService(TokenService(AUTH_SECRET)).register(
            session, username='ThrottlePublic', email='throttle-public@example.com', password='x' * 15,
            email_delivery_available=True,
        )
        assert registered.verification_token
    clock = [utc_now()]
    with Session(migrated_database) as session:
        initial = session.scalar(select(EmailVerificationToken))
        initial.created_at = clock[0] - timedelta(hours=2)
        session.commit()
    service = AccountEmailService(TokenService(AUTH_SECRET), now_provider=lambda: clock[0])

    def issue():
        with Session(migrated_database) as session:
            return service.issue_verification_for_public_email(session, 'throttle-public@example.com')

    assert issue() is not None
    assert issue() is None
    for _ in range(4):
        clock[0] += timedelta(seconds=61)
        assert issue() is not None
    clock[0] += timedelta(seconds=61)
    assert issue() is None
    clock[0] += timedelta(hours=1)
    assert issue() is not None


def test_concurrent_public_resend_keeps_one_usable_verification_token(migrated_database):
    _set_policy(migrated_database, mode='open')
    with Session(migrated_database) as session:
        assert RegistrationService(TokenService(AUTH_SECRET)).register(
            session, username='PublicResendRace', email='public-resend-race@example.com', password='x' * 15,
            email_delivery_available=True,
        ).verification_token
    with Session(migrated_database) as session:
        initial = session.scalar(select(EmailVerificationToken))
        initial.created_at = utc_now() - timedelta(hours=2)
        session.commit()
    barrier = threading.Barrier(2)

    def issue():
        with Session(migrated_database) as session:
            barrier.wait(timeout=10)
            return AccountEmailService(TokenService(AUTH_SECRET)).issue_verification_for_public_email(
                session, 'public-resend-race@example.com',
            )

    with ThreadPoolExecutor(max_workers=2) as executor:
        issued = list(executor.map(lambda _: issue(), range(2)))
    assert sum(item is not None for item in issued) == 1
    with Session(migrated_database) as session:
        assert session.scalar(select(func.count()).select_from(EmailVerificationToken).where(
            EmailVerificationToken.revoked_at.is_(None), EmailVerificationToken.used_at.is_(None),
        )) == 1


def test_production_open_registration_fails_closed_without_smtp(migrated_database, tmp_path):
    _set_policy(migrated_database, mode='open')
    app = create_app(RuntimeConfig(data_dir=tmp_path, environment='production', database_url=_database_url(),
        auth_secret=AUTH_SECRET, public_web_url='https://app.example.test'))
    from fastapi.testclient import TestClient
    with TestClient(app) as client:
        _publish_registration_documents(client)
        response = _register(client)
    assert response.status_code == 503 and response.json()['detail']['code'] == 'registration_unavailable'
    with Session(migrated_database) as session:
        assert session.scalar(select(func.count()).select_from(User)) == 0


def test_concurrent_duplicate_registration_has_one_user(migrated_database):
    _set_policy(migrated_database, mode='open')
    barrier = threading.Barrier(2)

    def register() -> str:
        with Session(migrated_database) as session:
            barrier.wait(timeout=10)
            return RegistrationService(TokenService(AUTH_SECRET)).register(
                session, username='Race', email='race@example.com', password='x' * 15,
                email_delivery_available=True,
            ).code

    with ThreadPoolExecutor(max_workers=2) as executor:
        assert sorted(executor.map(lambda _: register(), range(2))) == [
            'registration_request_accepted', 'username_unavailable',
        ]
    with Session(migrated_database) as session:
        assert session.scalar(select(func.count()).select_from(User)) == 1
        assert session.scalar(select(func.count()).select_from(EmailVerificationToken)) == 1


def test_concurrent_last_slot_activation_never_exceeds_limit(migrated_database):
    _set_policy(migrated_database, mode='open', max_users=10)
    for index in range(9):
        create_user(migrated_database, username=f'Active{index}', email=f'active{index}@example.test')
    raw_tokens = []
    for index in range(2):
        with Session(migrated_database) as session:
            result = RegistrationService(TokenService(AUTH_SECRET)).register(
                session, username=f'Candidate{index}', email=f'candidate{index}@example.com', password='x' * 15,
                email_delivery_available=True,
            )
            raw_tokens.append(result.verification_token)
    barrier = threading.Barrier(2)

    def verify(raw: str):
        with Session(migrated_database) as session:
            barrier.wait(timeout=10)
            return AccountEmailService(TokenService(AUTH_SECRET)).verify_email(session, raw)

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(verify, raw_tokens))
    assert sum(result.account_status == 'active' for result in results) == 1
    with Session(migrated_database) as session:
        assert session.scalar(select(func.count()).select_from(User).where(User.status == 'active')) == 10
        candidates = session.scalars(select(User).where(User.username_normalized.like('candidate%'))).all()
        assert sorted((user.status, user.email_verified) for user in candidates) == [('active', True), ('pending', True)]


def test_public_registration_mode_is_readable_only_from_approved_landing_origins(cloud_client):
    client, _ = cloud_client
    url = '/api/v1/auth/registration'
    for host in ('https://worta.ru', 'https://www.worta.ru'):
        result = client.get(url, headers={'Origin': host})
        assert result.headers['access-control-allow-origin'] == host
        assert 'no-store' in result.headers['cache-control']
        assert 'access-control-allow-credentials' not in result.headers
    assert 'access-control-allow-origin' not in client.get(
        url, headers={'Origin': 'https://elsewhere.example'}).headers


def test_public_signup_and_resend_share_bounded_attempts(cloud_client):
    client, _ = cloud_client
    for _ in range(12):
        assert _register(client).status_code == 403
    response = client.post('/api/v1/auth/email/verification/request',
                           json={'email': 'new@example.com'}, headers={'X-Forwarded-For': '192.0.2.1'})
    assert response.status_code == 429
    assert response.headers['retry-after'] == '60'
    assert not client.app.state.email_sender.messages


def test_public_registration_requires_stable_documents_even_if_database_is_open(cloud_client):
    client, engine = cloud_client
    _set_policy(engine, mode='open')
    assert client.get('/api/v1/auth/registration').json()['mode'] == 'closed'
    assert client.get('/api/v1/auth/registration/captcha').status_code == 403
    assert _register(client).status_code == 403
    assert not client.app.state.email_sender.messages


@pytest.mark.parametrize('mode', ['open', 'approval'])
def test_proof_checked_before_account_creation_and_email_and_consumed_once(cloud_client, mode):
    client, engine = cloud_client
    _publish_registration_documents(client)
    _set_policy(engine, mode=mode)
    body = dict(username='Writer', email='new@example.com', password='a valid private passphrase',
                documents=_registration_documents(client))
    url = '/api/v1/auth/register'
    for invalid in [None, '', 'not-a-proof', 'e30=', '[]', 'ñ']:
        response = client.post(url, json=dict(body, captcha=invalid))
        assert response.status_code == 422 and response.json()['detail']['code'] == 'invalid_captcha'
    with Session(engine) as session:
        assert not session.scalar(select(func.count()).select_from(User))
    assert not client.app.state.email_sender.messages
    proof = _captcha(client)
    assert client.post(url, json=dict(body, captcha=proof)).status_code == 202
    result = client.post(url, json=dict(body, username='Other', email='other@example.com', captcha=proof))
    assert result.status_code == 422 and result.json()['detail']['code'] == 'invalid_captcha'
    assert len(client.app.state.email_sender.messages) == 1


def test_captcha_expiry_and_concurrent_single_use(monkeypatch):
    from backend.app.cloud import registration_captcha
    captcha = registration_captcha.RegistrationCaptcha()

    def proof():
        challenge = altcha.Challenge.from_dict(captcha.issue())
        solution = altcha.solve_challenge(challenge)
        assert solution
        return altcha.Payload(challenge, solution).to_base64()

    payload = proof()
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(captcha.consume, (payload, payload))) == [False, True]
    expired = proof()
    later = registration_captcha.time.time() + captcha.lifetime + 1
    monkeypatch.setattr(registration_captcha.time, 'time', lambda: later)
    assert not captcha.consume(expired)


def test_signup_window_is_atomic_and_forgets_expired_attempts(monkeypatch):
    from fastapi import HTTPException
    from backend.app.cloud import router

    clock = Mock()
    clock.monotonic.return_value = 10.0
    monkeypatch.setattr(router, 'time', clock)
    throttle = router.SignupThrottle(12)

    def attempt(_):
        try:
            throttle.check()
        except HTTPException as error:
            assert error.status_code == 429
            assert error.detail == {'code': 'registration_rate_limited'}
            assert error.headers == {'Retry-After': '60'}
            return False
        return True

    with ThreadPoolExecutor(max_workers=16) as pool:
        assert sum(pool.map(attempt, range(75))) == 12
    assert list(throttle._attempts) == [10.0] * 12
    clock.monotonic.return_value = 69.999
    assert not attempt(None)
    clock.monotonic.return_value = 70.0
    assert attempt(None)
    assert list(throttle._attempts) == [70.0]


def test_signup_removes_peer_and_untrusted_headers_only_on_public_paths():
    import asyncio
    from backend.app.main import _ApiResponseHeaders, _PUBLIC_SIGNUP_PATHS

    received = []

    async def record(scope, receive, send):
        received.append(scope)

    app = _ApiResponseHeaders(record)
    safe = [(b'host', b'app.worta.ru'), (b'origin', b'https://worta.ru'),
            (b'content-type', b'application/json')]
    private = [(b'forwarded', b'for=192.0.2.10'), (b'x-forwarded-for', b'192.0.2.11'),
               (b'X-Real-IP', b'192.0.2.12'), (b'x-client-ip', b'192.0.2.13'),
               (b'cookie', b'test'), (b'authorization', b'test'), (b'user-agent', b'browser')]
    assert {'/api/v1/auth/register', '/api/v1/auth/registration/captcha',
            '/api/v1/auth/email/verification/request'} <= _PUBLIC_SIGNUP_PATHS
    for path in (*_PUBLIC_SIGNUP_PATHS, '/api/v1/auth/register/', '/internal/metrics',
                 '/api/v1/legal/documents/status', '/api/v1/account/email/verification/request'):
        scope = {'type': 'http', 'path': path, 'client': ('192.0.2.1', 42), 'headers': safe + private}
        asyncio.run(app(scope, None, None))
        seen = received.pop()
        if path.rstrip('/') in _PUBLIC_SIGNUP_PATHS:
            assert seen['client'] is None and seen['headers'] == safe
        else:
            assert seen['client'] == ('192.0.2.1', 42) and seen['headers'] == safe + private


def test_captcha_burst_is_separate_from_post_and_does_not_evict_a_proof(cloud_client, monkeypatch):
    from backend.app.cloud import router

    client, engine = cloud_client
    _publish_registration_documents(client)
    _set_policy(engine, mode='open')
    clock = Mock()
    clock.monotonic.return_value = 123.0
    monkeypatch.setattr(router, 'time', clock)
    url = '/api/v1/auth/registration/captcha'
    proof = _captcha(client)
    for i in range(11):
        assert client.get(url, headers={'X-Forwarded-For': f'192.0.2.{i}'}).status_code == 200
    assert len(client.app.state.registration_captcha._pending) == 12
    limited = client.get(url)
    assert limited.status_code == 429 and limited.headers['retry-after'] == '6'
    assert len(client.app.state.registration_captcha._pending) == 12
    assert client.post('/api/v1/auth/register', json={
        'captcha': proof, 'username': 'Writer', 'email': 'writer@example.com',
        'password': 'this is a secure test password', 'documents': _registration_documents(client),
    }).status_code == 202
    clock.monotonic.return_value = 129.0
    assert client.get(url).status_code == 200


def test_resends_and_invalid_proofs_cannot_spend_all_signup_slots(cloud_client):
    client, engine = cloud_client
    _publish_registration_documents(client)
    _set_policy(engine, mode='approval')
    resend = '/api/v1/auth/email/verification/request'
    for i in range(6):
        assert client.post(resend, json={'email': f'resend{i}@example.com'}).status_code == 202
    assert client.post(resend, json={'email': 'unknown@example.com'}).status_code == 429
    for _ in range(6):
        assert client.post('/api/v1/auth/register', json={
            'captcha': 'invalid', 'username': 'Writer', 'email': 'writer@example.com',
            'password': 'this is a secure test password', 'documents': _registration_documents(client),
        }).status_code == 422
    assert not client.app.state.email_sender.messages
    assert _register(client).status_code == 202
    assert len(client.app.state.email_sender.messages) == 1
    # Use up the remaining five expensive slots without hashing real passwords.
    for _ in range(5):
        client.app.state.signup_throttle.check()
    blocked = _register(client, username='OverBudget', email='second@example.com')
    assert blocked.status_code == 429 and blocked.headers['retry-after'] == '60'
    assert len(client.app.state.email_sender.messages) == 1
    with Session(engine) as session:
        assert session.scalar(select(func.count()).select_from(User)) == 1


def test_proof_burst_recovers_without_consuming_the_throttled_proof(cloud_client, monkeypatch):
    from backend.app.cloud import router

    client, engine = cloud_client
    _publish_registration_documents(client)
    _set_policy(engine, mode='open')
    clock = Mock()
    clock.monotonic.return_value = 10.0
    monkeypatch.setattr(router, 'time', clock)
    url = '/api/v1/auth/register'
    body = dict(username='Writer', email='writer@example.com', password='a valid private passphrase',
                documents=_registration_documents(client))
    for _ in range(9):
        assert client.post(url, json=dict(body, captcha='invalid')).status_code == 422
    proof = _captcha(client)
    limited = client.post(url, json=dict(body, captcha=proof))
    assert limited.status_code == 429 and limited.headers['retry-after'] == '5'
    assert not client.app.state.email_sender.messages
    assert not client.app.state.signup_throttle._attempts
    clock.monotonic.return_value = 15.0
    assert client.post(url, json=dict(body, captcha=proof)).status_code == 202
    assert len(client.app.state.email_sender.messages) == 1
