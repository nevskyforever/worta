from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from unittest.mock import Mock

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.app import admin_cli
from backend.app.cloud.models import AuthRefreshToken, AuthSession, RegistrationSettings, ReservedUsername, User
from backend.app.cloud.services import RegistrationService
from backend.app.cloud.tokens import TokenService
from test_cloud_auth import AUTH_SECRET, cloud_client, create_user, login, migrated_database


def _admin(engine, monkeypatch, username='Admin', email='admin@example.test'):
    user_id = create_user(engine, username=username, email=email)
    with Session(engine) as session:
        user = session.get(User, user_id)
        user.role = 'admin'
        user.email_verified = True
        session.commit()
    monkeypatch.setenv('WORTA_OWNER_USER_ID', str(user_id))
    return user_id


def _headers(client, username='Admin'):
    return {'Authorization': f"Bearer {login(client, username, admin=True).json()['access_token']}"}


def test_admin_authorization_list_and_safe_metadata(cloud_client, monkeypatch):
    client, engine = cloud_client
    create_user(engine, username='Normal', email='normal@example.test')
    _admin(engine, monkeypatch)
    assert client.get('/api/v1/admin/users').status_code == 401
    denied = client.get('/api/v1/admin/users', headers={'Authorization': f"Bearer {login(client, 'Normal').json()['access_token']}"})
    assert denied.status_code == 403 and denied.json()['detail']['code'] == 'admin_required'
    response = client.get('/api/v1/admin/users?limit=1&search=normal', headers=_headers(client))
    assert response.status_code == 200
    payload = response.json()
    assert payload['total'] == 1 and payload['users'][0]['username'] == 'Normal'
    assert 'password_hash' not in payload['users'][0] and 'refresh_token' not in payload['users'][0]


def test_admin_lifecycle_capacity_revocation_and_protection(cloud_client, monkeypatch):
    client, engine = cloud_client
    admin_id = _admin(engine, monkeypatch)
    pending_id = create_user(engine, username='Pending', email='pending@example.test', status='pending')
    with Session(engine) as session:
        session.get(User, pending_id).email_verified = True
        settings = session.get(RegistrationSettings, 1)
        settings.max_users = 2
        session.commit()
    headers = _headers(client)
    approved = client.post(f'/api/v1/admin/users/{pending_id}/approve', headers=headers)
    assert approved.status_code == 200 and approved.json()['status'] == 'active'
    token = login(client, 'Pending').json()['access_token']
    blocked = client.post(f'/api/v1/admin/users/{pending_id}/block', headers=headers)
    assert blocked.status_code == 200 and blocked.json()['status'] == 'blocked'
    assert client.get('/api/v1/account/me', headers={'Authorization': f'Bearer {token}'}).status_code == 401
    with Session(engine) as session:
        assert session.scalars(select(AuthSession).where(AuthSession.user_id == pending_id)).one().revoked_at is not None
        assert session.scalars(select(AuthRefreshToken).where(AuthRefreshToken.session_id.in_(
            select(AuthSession.id).where(AuthSession.user_id == pending_id),
        ))).one().revoked_at is not None
    assert login(client, 'Pending').json()['detail']['code'] == 'account_blocked'
    assert client.post(f'/api/v1/admin/users/{pending_id}/unblock', headers=headers).status_code == 200
    assert login(client, 'Pending').status_code == 200
    assert client.post(f'/api/v1/admin/users/{admin_id}/block', headers=headers).json()['detail']['code'] == 'admin_account_protected'
    assert client.post(f'/api/v1/admin/users/{admin_id}/sessions/revoke', headers=headers).json()['detail']['code'] == 'admin_account_protected'


def test_admin_own_limit_applies_to_writer_session(cloud_client, monkeypatch):
    client, engine = cloud_client
    admin_id = _admin(engine, monkeypatch)
    headers = _headers(client)
    writer = {'Authorization': f"Bearer {login(client, 'Admin').json()['access_token']}"}
    url = f'/api/v1/admin/users/{admin_id}/limits'
    assert client.patch(url, json={'max_cloud_projects_override': 7}, headers=writer).status_code == 403
    for limit, effective in [(7, 7), (0, 0), (None, 20)]:
        result = client.patch(url, json={'max_cloud_projects_override': limit}, headers=headers)
        assert result.json()['effective_max_cloud_projects'] == effective
        assert client.get('/api/v1/cloud/projects', headers=writer).json()['max_cloud_projects'] == effective


def test_admin_policy_limits_and_reservations(cloud_client, monkeypatch):
    client, engine = cloud_client
    user_id = create_user(engine, username='Writer', email='writer@example.test')
    _admin(engine, monkeypatch)
    headers = _headers(client)
    from test_cloud_registration import _publish_registration_documents
    assert client.patch('/api/v1/admin/registration', json={'mode': 'open'}, headers=headers).status_code == 409
    _publish_registration_documents(client)
    assert client.patch('/api/v1/admin/registration', json={'mode': 'approval'}, headers=headers).json()['mode'] == 'approval'
    assert client.patch('/api/v1/admin/registration', json={'mode': 'closed', 'max_users': 0}, headers=headers).json()['max_users'] == 0
    assert client.patch('/api/v1/admin/limits', json={'max_cloud_projects': 0}, headers=headers).json() == {'max_cloud_projects': 0}
    for bad_limit in [True, -1, 2**31]:
        for route, key in [('limits', 'max_cloud_projects'), ('registration', 'max_users'),
                           (f'users/{user_id}/limits', 'max_cloud_projects_override')]:
            assert client.patch('/api/v1/admin/' + route, json={key: bad_limit}, headers=headers).status_code == 422
    for username in ['  ', '\x00', 'ß' * 128]:
        assert client.post('/api/v1/admin/reserved-usernames', json={'username': username}, headers=headers).status_code == 422
    assert client.patch(f'/api/v1/admin/users/{user_id}/limits', json={'max_cloud_projects_override': 7}, headers=headers).json()['effective_max_cloud_projects'] == 7
    assert client.patch(f'/api/v1/admin/users/{user_id}/limits', json={'max_cloud_projects_override': None}, headers=headers).json()['effective_max_cloud_projects'] == 0
    added = client.post('/api/v1/admin/reserved-usernames', json={'username': ' Example '}, headers=headers)
    assert added.status_code == 200 and added.json()['username_normalized'] == 'example'
    assert client.delete('/api/v1/admin/reserved-usernames?username=example', headers=headers).status_code == 200
    assert client.post('/api/v1/admin/reserved-usernames', json={'username': 'Writer'}, headers=headers).json()['detail']['code'] == 'username_in_use'


def test_registration_and_reservation_race_has_one_namespace_claim(cloud_client, monkeypatch):
    """Real independent PostgreSQL sessions exercise C6/C7 advisory locking."""
    client, migrated_database = cloud_client
    _admin(migrated_database, monkeypatch)
    auth = _headers(client)
    with Session(migrated_database) as session:
        settings = session.get(RegistrationSettings, 1)
        assert settings is not None
        settings.mode = 'open'
        settings.max_users = None
        session.commit()
    barrier = threading.Barrier(2)
    outcomes: dict[str, object] = {}

    def register() -> None:
        with Session(migrated_database) as session:
            barrier.wait()
            outcomes['registration'] = RegistrationService(TokenService(AUTH_SECRET)).register(
                session, username='RaceName', email='race@example.test', password='x' * 15,
                email_delivery_available=True,
            ).code

    def reserve() -> None:
        barrier.wait()
        result = client.post('/api/v1/admin/reserved-usernames', headers=auth, json={'username': ' RaceName '})
        outcomes['reservation'] = result.status_code if result.is_success else result.json()['detail']['code']

    left = threading.Thread(target=register)
    right = threading.Thread(target=reserve)
    left.start(); right.start(); left.join(); right.join()
    with Session(migrated_database) as session:
        user = session.scalar(select(User).where(User.username_normalized == 'racename'))
        reservation = session.get(ReservedUsername, 'racename')
    assert (user is None) != (reservation is None)
    if user is not None:
        assert outcomes['registration'] == 'registration_request_accepted'
        assert outcomes['reservation'] == 'username_in_use'
    else:
        assert outcomes['registration'] == 'username_reserved'
        assert outcomes['reservation'] == 200


def test_admin_cli_create_promote_restore_and_no_password_argv(migrated_database, monkeypatch, capsys):
    monkeypatch.setenv(
        'NFPROGRESS_DATABASE_URL',
        migrated_database.url.render_as_string(hide_password=False),
    )
    values = iter(['admin', 'admin-cli@example.test', 'another-admin', 'another@example.test'])
    passwords = iter(['x' * 15] * 4)
    monkeypatch.setattr('builtins.input', lambda _prompt: next(values))
    monkeypatch.setattr('getpass.getpass', lambda _prompt: next(passwords))
    assert admin_cli.main(['create']) == 0
    assert admin_cli.main(['create']) == 2
    with Session(migrated_database) as session:
        created = session.scalar(select(User).where(User.username_normalized == 'admin'))
        assert created is not None and created.role == 'admin' and created.status == 'active' and created.email_verified
        original_hash = created.password_hash
    assert 'x' * 15 not in capsys.readouterr().out
    normal_id = create_user(migrated_database, username='Promote', email='promote@example.test', status='blocked')
    with Session(migrated_database) as session:
        normal = session.get(User, normal_id); password_hash = normal.password_hash; verified = normal.email_verified
    assert admin_cli.main(['promote', 'Promote']) == 0
    assert admin_cli.main(['promote', 'Promote']) == 0
    assert admin_cli.main(['restore', 'Promote']) == 0
    with Session(migrated_database) as session:
        promoted = session.get(User, normal_id)
        assert promoted.role == 'admin' and promoted.status == 'active'
        assert promoted.password_hash == password_hash and promoted.email_verified == verified
        assert session.scalar(select(User).where(User.username_normalized == 'admin')).password_hash == original_hash
    with pytest.raises(SystemExit):
        admin_cli._parser().parse_args(['create', '--password', 'secret'])


def test_separate_workspace_and_admin_sessions(cloud_client, monkeypatch):
    client, engine = cloud_client
    _admin(engine, monkeypatch)
    create_user(engine, username='Normal', email='normal@example.test')
    assert login(client, 'Normal', admin=True).status_code == 401
    for admin in (False, True):
        tokens = login(client, 'Admin', admin=admin).json()
        for attempt in range(2):
            headers = {'Authorization': 'Bearer ' + tokens['access_token']}
            me = client.get('/api/v1/account/me', headers=headers).json()
            assert me['can_administer'] is True
            assert me['role'] == ('admin' if admin else 'user')
            assert client.get('/api/v1/admin/users', headers=headers).status_code == (200 if admin else 403)
            projects = client.get('/api/v1/cloud/projects', headers=headers)
            crypto = client.get('/api/v1/account/crypto', headers=headers)
            assert projects.status_code == crypto.status_code == (403 if admin else 200)
            if not admin:
                assert crypto.json()['provisioned'] is False
                assert projects.json() == {
                    'cloud_project_ids': [], 'cloud_project_count': 0, 'max_cloud_projects': 20,
                }
            else:
                assert client.get('/api/v1/admin/limits', headers=headers).json()['max_cloud_projects'] == 20
            if not attempt:
                tokens = client.post('/api/v1/auth/refresh', json={'refresh_token': tokens['refresh_token']}).json()


def test_admin_activity_requires_a_separate_verified_panel_session(cloud_client, monkeypatch):
    client, engine = cloud_client
    _admin(engine, monkeypatch)
    target = create_user(engine, username='Normal', email='normal@example.test')
    workspace = login(client, 'Admin').json()
    headers = {'Authorization': 'Bearer ' + workspace['access_token']}
    activity = '/api/v1/admin/activity'
    assert client.post(activity).status_code == 401
    assert client.post(activity, headers=headers).status_code == 403
    assert client.patch(f'/api/v1/admin/users/{target}/role', headers=headers, json={'admin_level': 1}).status_code == 403
    assert client.patch('/api/v1/admin/registration', headers=headers, json={'mode': 'open'}).status_code == 403
    assert client.post('/api/v1/admin/invitations', headers=headers, json={'email': 'new@example.com'}).status_code == 403
    panel = login(client, 'Admin', admin=True).json()
    assert client.post('/api/v1/auth/browser/restore', headers={
        'X-Worta-Browser': '1', 'Cookie': '__Host-worta-session=' + panel['refresh_token'],
    }).status_code == 401
    access = {'Authorization': 'Bearer ' + panel['access_token']}
    with Session(engine) as db:
        work = db.scalar(select(AuthSession).where(AuthSession.admin_mode.is_(False)))
        work.last_used_at -= timedelta(hours=2)
        actor = db.scalar(select(AuthSession).where(AuthSession.admin_mode.is_(True)))
        actor.last_used_at -= timedelta(minutes=59)
        before, absolute_expiry = actor.last_used_at, actor.expires_at
        db.commit()
    assert client.post(activity, headers=access).status_code == 204
    with Session(engine) as db:
        actor = db.scalar(select(AuthSession).where(AuthSession.admin_mode.is_(True)))
        assert actor.last_used_at > before and actor.expires_at == absolute_expiry
    assert client.post('/api/v1/auth/logout', headers=access).status_code == 204
    assert client.post(activity, headers=access).status_code == 401
    assert client.post('/api/v1/auth/refresh', json={'refresh_token': panel['refresh_token']}).status_code == 401
    assert client.get('/api/v1/account/me', headers=headers).json()['role'] == 'user'
    assert client.post('/api/v1/auth/refresh', json={'refresh_token': workspace['refresh_token']}).status_code == 200


def test_admin_idle_cutoff_is_exact_and_unaffected_by_polling_or_refresh(cloud_client, monkeypatch):
    from backend.app.cloud import admin_access, admin_router, services, tokens
    client, engine = cloud_client
    _admin(engine, monkeypatch)
    panel = login(client, 'Admin', admin=True).json()
    now = tokens.utc_now()
    for module in (admin_access, admin_router, services, tokens):
        monkeypatch.setattr(module, 'utc_now', lambda: now)
    last_action = now - timedelta(seconds=3599)
    with Session(engine) as db:
        db.scalars(select(AuthSession)).one().last_used_at = last_action
        db.commit()
    access = {'Authorization': 'Bearer ' + panel['access_token']}
    assert client.get('/api/v1/admin/access', headers=access).status_code == 200
    refreshed = client.post('/api/v1/auth/refresh', json={'refresh_token': panel['refresh_token']})
    assert refreshed.status_code == 200
    access = {'Authorization': 'Bearer ' + refreshed.json()['access_token']}
    assert client.get('/api/v1/admin/users', headers=access).status_code == 200
    now += timedelta(seconds=1)
    assert client.get('/api/v1/admin/users', headers=access).status_code == 401
    assert client.get('/api/v1/account/me', headers=access).status_code == 401
    assert client.post('/api/v1/admin/activity', headers=access).status_code == 401
    assert client.post('/api/v1/auth/refresh', json={'refresh_token': refreshed.json()['refresh_token']}).status_code == 401
    with Session(engine) as db:
        assert db.scalars(select(AuthSession)).one().last_used_at == last_action


def test_workspace_admin_downgrade_never_elevates_sessions(cloud_client, monkeypatch):
    from test_cloud_auth import _database_url, ROOT, command, AlembicConfig
    from sqlalchemy import text
    client, engine = cloud_client
    from backend.app.cloud.tokens import utc_now, SESSION_LIFETIME
    admin_id = _admin(engine, monkeypatch)
    create_user(engine, username='Normal', email='normal@example.test')
    assert login(client, 'Normal').status_code == 200
    # Seed a historical pre-MFA workspace session. Downgrading an enrolled
    # administrator is forbidden and covered separately by test_cloud_totp.
    with Session(engine) as session:
        session.add(AuthSession(user_id=admin_id, admin_mode=False, expires_at=utc_now() + SESSION_LIFETIME))
        session.commit()
    monkeypatch.setenv('NFPROGRESS_DATABASE_URL', _database_url())
    cfg = AlembicConfig(str(ROOT / 'alembic.ini'))
    command.downgrade(cfg, 'project_pause')
    with engine.connect() as db:
        assert db.execute(text('SELECT username FROM users JOIN auth_sessions ON users.id = user_id '
                               'WHERE revoked_at IS NULL')).scalars().all() == ['Normal']
    command.upgrade(cfg, 'head')
    with engine.connect() as db:
        assert db.execute(text('SELECT admin_mode FROM auth_sessions')).scalars().all() == [False, False]


@pytest.mark.parametrize('level', [1, 2, 3])
def test_delegated_rights_are_enforced_by_server(cloud_client, monkeypatch, level):
    client, engine = cloud_client
    owner = _admin(engine, monkeypatch)
    deputy = create_user(engine, username='Deputy', email='deputy@example.test')
    writer = create_user(engine, username='User', email='normal@example.test')
    with Session(engine) as session:
        delegated = session.get(User, deputy)
        delegated.role, delegated.admin_level, delegated.email_verified = 'admin', level, True
        session.commit()
    auth = _headers(client, 'Deputy')
    base = '/api/v1/admin'
    access = client.get(base + '/access', headers=auth).json()
    assert access['admin_level'] == level and not access['is_owner']
    assert client.get(base + '/users', headers=auth).status_code == (200 if level >= 2 else 403)
    assert client.get(base + '/reserved-usernames', headers=auth).status_code == 403
    assert client.patch(base + '/registration', json={'mode': 'open'}, headers=auth).status_code == 403
    assert client.patch(base + '/registration', json={'max_users': 20}, headers=auth).status_code == (200 if level >= 2 else 403)
    assert client.patch(base + '/limits', json={'max_cloud_projects': 3}, headers=auth).status_code == (200 if level >= 2 else 403)
    user = base + f'/users/{writer}'
    assert client.patch(user + '/limits', json={'max_cloud_projects_override': 3}, headers=auth).status_code == (200 if level >= 2 else 403)
    assert client.post(user + '/block', headers=auth).status_code == (200 if level == 3 else 403)
    assert client.patch(user + '/role', headers=auth, json={'admin_level': 1}).status_code == 403
    assert client.post(base + '/invitations', headers=auth,
                       json={'email': 'new@example.com', 'admin_level': 1}).status_code == 403
    for target, name in [(owner, 'Admin'), (deputy, 'Deputy')]:
        url = base + f'/users/{target}'
        for action in ['approve', 'reject', 'block', 'unblock', 'sessions/revoke']:
            assert client.post(url + '/' + action, headers=auth).status_code == 403
        assert client.patch(url + '/role', headers=auth, json={'admin_level': None}).status_code == 403
        assert client.patch(url + '/limits', headers=auth, json={'max_cloud_projects_override': 3}).status_code == 403
        assert client.request('DELETE', url, headers=auth, json={'confirm_username': name}).status_code == 403
    assert client.request('DELETE', user, headers=auth, json={'confirm_username': 'User'}).status_code == (200 if level == 3 else 403)


def test_owner_only_protected_role_lifecycle_and_delete(cloud_client, monkeypatch):
    client, engine = cloud_client
    owner = _admin(engine, monkeypatch)
    admin = _headers(client)
    target = create_user(engine, username='Deputy', email='deputy@example.com')
    with Session(engine) as session:
        session.get(User, target).email_verified = True
        session.commit()
    url = f'/api/v1/admin/users/{target}'
    old = {'Authorization': f"Bearer {login(client, 'Deputy').json()['access_token']}"}
    assert client.post('/api/v1/auth/password-reset/request', json={'email': 'deputy@example.com'}).status_code == 202
    reset_link = client.app.state.email_sender.messages[-1].body.split('#token=')[1].split()[0]
    assert client.patch(url + '/role', headers=admin, json={'admin_level': True}).status_code == 422
    assert client.patch(url + '/role', headers=admin, json={'admin_level': 4}).status_code == 422
    assert client.patch(url + '/role', headers=admin, json={'admin_level': 1}).json()['admin_level'] == 1
    assert client.post('/api/v1/auth/password-reset/confirm', json={
        'token': reset_link, 'new_password': 'replaced password from old link',
    }).status_code == 400
    assert client.get('/api/v1/account/me', headers=old).status_code == 401
    first = _headers(client, 'Deputy')
    assert client.post('/api/v1/admin/invitations', json={'email': 'sub@example.com'}, headers=first).status_code == 201
    assert client.patch(url + '/role', headers=admin, json={'admin_level': 3}).status_code == 200
    assert client.get('/api/v1/admin/access', headers=first).status_code == 401
    second = _headers(client, 'Deputy')
    assert client.post(url + '/block', headers=admin).json()['status'] == 'blocked'
    assert client.get('/api/v1/admin/access', headers=second).status_code == 401
    blocked = login(client, 'Deputy', admin=True)
    assert blocked.status_code == 403 and blocked.json()['detail']['code'] == 'account_blocked'
    assert client.post(url + '/unblock', headers=admin).json()['status'] == 'active'
    assert client.patch(url + '/role', headers=admin, json={'admin_level': None}).json()['role'] == 'user'
    assert client.patch(url + '/role', headers=admin, json={'admin_level': 2}).json()['totp_enabled']
    self_url = f'/api/v1/admin/users/{owner}'
    assert client.patch(self_url + '/role', headers=admin, json={'admin_level': None}).status_code == 403
    assert client.request('DELETE', self_url, headers=admin, json={'confirm_username': 'Admin'}).status_code == 403
    assert client.request('DELETE', url, headers=admin, json={'confirm_username': 'wrong'}).status_code == 409
    assert client.request('DELETE', url, headers=admin, json={'confirm_username': 'Deputy'}).status_code == 200
    assert client.request('DELETE', url, headers=admin, json={'confirm_username': 'Deputy'}).status_code == 404
    assert client.get('/api/v1/admin/invitations', headers=admin).json()[0]['status'] == 'revoked'
    with Session(engine) as session:
        assert session.get(User, target) is None
        assert session.get(User, owner).role == 'admin'
        assert session.scalar(select(User).where(User.email == 'sub@example.com')) is not None


def test_rejected_application_cannot_be_activated_by_old_email(cloud_client, monkeypatch):
    from test_cloud_registration import _register, _token

    client, engine = cloud_client
    _admin(engine, monkeypatch)
    auth = _headers(client)
    from test_cloud_registration import _publish_registration_documents
    _publish_registration_documents(client)
    for mode in ('approval', 'open'):
        assert client.patch('/api/v1/admin/registration', headers=auth, json={'mode': mode}).status_code == 200
        assert _register(client, username=mode, email=f'{mode}@example.com').status_code == 202
        link = _token(client.app.state.email_sender)
        with Session(engine) as session:
            target = session.scalar(select(User.id).where(User.username == mode))
        assert client.post(f'/api/v1/admin/users/{target}/reject', headers=auth).status_code == 200
        assert client.post('/api/v1/auth/email/verify', json={'token': link}).status_code == 400
        with Session(engine) as session:
            user = session.get(User, target)
            assert user.status == 'rejected' and not user.email_verified


def test_registration_closing_during_hash_is_enforced_in_live_request_session(cloud_client, monkeypatch):
    client, engine = cloud_client
    _admin(engine, monkeypatch)
    auth = _headers(client)
    from test_cloud_registration import _publish_registration_documents
    _publish_registration_documents(client)
    endpoint = '/api/v1/admin/registration'
    assert client.patch(endpoint, headers=auth, json={'mode': 'open'}).status_code == 200

    def close_while_hashing(_password):
        assert client.patch(endpoint, headers=auth, json={'mode': 'closed'}).status_code == 200
        return 'irrelevant'

    passwords = Mock()
    passwords.hash.side_effect = close_while_hashing
    service = RegistrationService(TokenService(AUTH_SECRET), passwords=passwords)
    with Session(engine, expire_on_commit=False, autoflush=False) as session:
        result = service.register(session, username='Late', email='late@example.com',
                                  password='test registration password', email_delivery_available=True)
        assert result.code == 'registration_closed' and result.verification_token is None
        assert session.scalar(select(User.id).where(User.username == 'Late')) is None


def test_registration_rechecks_substring_reserved_during_hash(cloud_client, monkeypatch):
    from test_cloud_registration import _publish_registration_documents

    client, engine = cloud_client
    _admin(engine, monkeypatch)
    auth = _headers(client)
    _publish_registration_documents(client)
    assert client.patch('/api/v1/admin/registration', headers=auth, json={'mode': 'open'}).status_code == 200

    def reserve_while_hashing(_password):
        response = client.post('/api/v1/admin/reserved-usernames', headers=auth, json={'username': ' PenName '})
        assert response.status_code == 200
        return 'irrelevant'

    passwords = Mock()
    passwords.hash.side_effect = reserve_while_hashing
    tokens = Mock(spec=TokenService)
    service = RegistrationService(tokens, passwords=passwords)
    with Session(engine, expire_on_commit=False, autoflush=False) as session:
        result = service.register(session, username='MyPenName42', email='writer@example.com',
                                  password='test registration password', email_delivery_available=True)
        assert result.code == 'username_reserved' and result.verification_token is None
        assert session.scalar(select(User.id).where(User.username == 'MyPenName42')) is None
    passwords.hash.assert_called_once()
    tokens.issue_email_verification_token.assert_not_called()


def test_new_registrations_and_invites_do_not_shadow_login_identifiers(cloud_client, monkeypatch):
    from test_cloud_registration import _register

    client, engine = cloud_client
    _admin(engine, monkeypatch, email='owner@example.com')
    auth = _headers(client)
    from test_cloud_registration import _publish_registration_documents
    _publish_registration_documents(client)
    create_user(engine, username='occupied@example.com', email='writer@example.test')
    assert client.patch('/api/v1/admin/registration', headers=auth, json={'mode': 'open'}).status_code == 200
    for name, email in [('OWNER@example.com', 'other@example.com'), ('Other', 'occupied@example.com')]:
        registered = _register(client, username=name, email=email)
        assert registered.status_code == 202 and registered.json() == {'code': 'registration_request_accepted'}
        assert client.post('/api/v1/admin/invitations', headers=auth,
                            json={'username': name, 'email': email}).status_code == 409
    assert not client.app.state.email_sender.messages


def test_concurrent_promotion_and_delegated_deletion_are_serialized(cloud_client, monkeypatch):
    client, engine = cloud_client
    _admin(engine, monkeypatch)
    auth = _headers(client)
    deputy = create_user(engine, username='Deputy', email='deputy@example.test')
    target = create_user(engine, username='Writer', email='writer@example.test')
    with Session(engine) as session:
        user = session.get(User, deputy)
        user.role, user.admin_level, user.email_verified = 'admin', 3, True
        session.get(User, target).email_verified = True
        session.commit()
    moderator = _headers(client, 'Deputy')
    start = threading.Barrier(2)
    url = f'/api/v1/admin/users/{target}'

    def promote():
        start.wait(timeout=10)
        return client.patch(url + '/role', headers=auth, json={'admin_level': 1}).status_code

    def remove():
        start.wait(timeout=10)
        return client.request('DELETE', url, headers=moderator, json={'confirm_username': 'Writer'}).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        promotion, deletion = pool.submit(promote), pool.submit(remove)
        outcomes = (promotion.result(timeout=15), deletion.result(timeout=15))
    assert outcomes in [(200, 403), (404, 200)]
    with Session(engine) as session:
        row = session.get(User, target)
        if outcomes[0] == 200:
            assert row.role == 'admin' and row.admin_level == 1
        else:
            assert row is None
