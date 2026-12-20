from __future__ import annotations

from datetime import timedelta
from uuid import uuid4

import pytest
from sqlalchemy import event, func, select, text
from sqlalchemy.orm import Session

from backend.app import admin_cli
from backend.app.cloud.models import (AdminInvitation, AuthSession, CloudProject,
                                      EmailVerificationToken, RegistrationSettings,
                                      User, UserActivity, UserDocumentAcceptance)
from backend.app.cloud.pending_cleanup import cleanup_pending
from backend.app.cloud.tokens import utc_now
from test_cloud_auth import migrated_database


def _pending(session, name, mode=None, *, status='pending', verified=False, role='user'):
    created = utc_now() - timedelta(days=45)
    email = f'{name}@example.test'
    user = User(username=name, username_normalized=name, email=email, email_normalized=email,
                password_hash='test-only', role=role, status=status, email_verified=verified,
                registration_mode_at_signup=mode, created_at=created, updated_at=created)
    session.add(user)
    session.flush()
    return user


def _link(session, user, *, days=40, used=False, revoked=None, admin_level=None):
    expires = utc_now() - timedelta(days=days)
    fields = dict(id=uuid4(), user_id=user.id, token_hash='0' * 64, expires_at=expires,
                  created_at=expires - timedelta(days=3),
                  used_at=expires - timedelta(hours=1) if used else None,
                  revoked_at=utc_now() - timedelta(days=revoked) if revoked is not None else None)
    if user.registration_mode_at_signup is None:
        row = AdminInvitation(**fields, admin_level=admin_level)
    else:
        row = EmailVerificationToken(**fields, email_normalized=user.email_normalized)
    session.add(row)
    return row


def test_cleanup_is_preview_by_default_and_apply_is_bounded(migrated_database, capsys):
    engine = migrated_database
    with Session(engine) as session, session.begin():
        _link(session, _pending(session, 'expired'))
        _link(session, _pending(session, 'revoked'), days=20, revoked=22)
        _link(session, _pending(session, 'unverified', 'open'), days=22, revoked=15)

    for args in ([], ['--dry-run']):
        assert admin_cli.main(['cleanup-pending', *args]) == 0
        assert capsys.readouterr().out == 'dry-run candidates=3\n'
    assert admin_cli.main(['cleanup-pending', '--apply', '--limit', '1']) == 0
    assert capsys.readouterr().out == 'apply deleted=1\n'
    assert cleanup_pending(engine) == 2
    assert cleanup_pending(engine, apply=True) == 2
    assert cleanup_pending(engine, apply=True) == 0
    with Session(engine) as session:
        for model in (User, AdminInvitation, EmailVerificationToken):
            assert session.scalar(select(func.count()).select_from(model)) == 0


def test_cleanup_preserves_people_with_access_history_data_or_live_links(migrated_database, monkeypatch):
    engine = migrated_database
    with Session(engine) as session, session.begin():
        for status in ('active', 'blocked', 'rejected'):
            _link(session, _pending(session, status, status=status))
        _link(session, _pending(session, 'admin', role='admin'))
        _link(session, _pending(session, 'admin-invitation'), admin_level=1)
        owner = _pending(session, 'owner')
        monkeypatch.setenv('WORTA_OWNER_USER_ID', str(owner.id))
        _link(session, owner)
        _link(session, _pending(session, 'verified', 'open', verified=True))
        _link(session, _pending(session, 'approval', 'approval'))
        _link(session, _pending(session, 'awaiting', 'approval', verified=True))
        _link(session, _pending(session, 'used'), used=True)
        _link(session, _pending(session, 'confirmed', 'open'), used=True)
        _link(session, _pending(session, 'recent'), days=20)
        _link(session, _pending(session, 'recent-revoke'), days=18, revoked=20)
        _pending(session, 'missing')
        for name, mode in (('reissued', None), ('resent', 'open')):
            user = _pending(session, name, mode)
            _link(session, user)
            _link(session, user, days=-1)
        changed = _pending(session, 'changed')
        _link(session, changed)
        changed.updated_at = changed.created_at + timedelta(days=1)
        account = _pending(session, 'former')
        _link(session, account)
        session.add(AuthSession(user_id=account.id, expires_at=utc_now() - timedelta(days=40)))
        accepted = _pending(session, 'accepted')
        _link(session, accepted)
        session.add(UserDocumentAcceptance(user_id=accepted.id, document_id='beta',
                    document_type='beta_terms', revision='test', language='ru',
                    content_checksum='0' * 64, acceptance_method='invitation'))
        project = _pending(session, 'project')
        _link(session, project)
        session.add(CloudProject(user_id=project.id, project_id='protected'))
        activity = _pending(session, 'activity')
        _link(session, activity)
        session.add(UserActivity(user_id=activity.id, minute=1, seen_at=60))
        settings = _pending(session, 'settings')
        _link(session, settings)
        session.execute(text('INSERT INTO web_preferences (user_id,revision,nonce,ciphertext) '
                             'VALUES (:uid,1,:nonce,:data)'),
                        {'uid': settings.id, 'nonce': bytes(24), 'data': bytes(1040)})
        before = set(session.scalars(select(User.id)))
        _link(session, _pending(session, 'remove'))
    assert cleanup_pending(engine, apply=True) == 1
    with Session(engine) as session:
        assert set(session.scalars(select(User.id))) == before


def test_cleanup_respects_registration_and_token_locks(migrated_database, capsys):
    engine = migrated_database
    with Session(engine) as session, session.begin():
        pending = _pending(session, 'busy')
        uid = pending.id
        _link(session, pending)
    for model in (RegistrationSettings, AdminInvitation):
        with Session(engine) as busy, busy.begin():
            busy.scalar(select(model.id).with_for_update())
            assert admin_cli.main(['cleanup-pending', '--apply']) == 2
            assert 'busy' not in capsys.readouterr().out
        assert cleanup_pending(engine) == 1
    with Session(engine) as busy, busy.begin():
        user = busy.get(User, uid, with_for_update=True)
        assert cleanup_pending(engine, apply=True) == 0
        _link(busy, user, days=-1)
    assert cleanup_pending(engine, apply=True) == 0
    with Session(engine) as session:
        assert session.get(User, uid) is not None


def test_cleanup_rechecks_links_and_data_committed_after_selection(migrated_database):
    engine = migrated_database
    with Session(engine) as session, session.begin():
        invite = _pending(session, 'reissue')
        project = _pending(session, 'new-data', 'open')
        invite_id, project_id = invite.id, project.id
        for user in (invite, project, _pending(session, 'unchanged')):
            _link(session, user)

    def before_lock(connection, cursor, statement, parameters, context, executemany):
        if 'FROM registration_settings' in statement and 'FOR UPDATE' in statement:
            with Session(engine) as other, other.begin():
                _link(other, other.get(User, invite_id), days=-1)
                other.add(CloudProject(user_id=project_id, project_id='new'))

    event.listen(engine, 'before_cursor_execute', before_lock)
    try:
        assert cleanup_pending(engine, apply=True) == 1
    finally:
        event.remove(engine, 'before_cursor_execute', before_lock)
    with Session(engine) as session:
        assert set(session.scalars(select(User.id))) == {invite_id, project_id}


def test_cleanup_refuses_new_cascades(migrated_database):
    engine = migrated_database
    with Session(engine) as session, session.begin():
        _link(session, _pending(session, 'future'))
    with engine.begin() as db:
        db.execute(text('CREATE TABLE future_user_records (user_id uuid REFERENCES users ON DELETE CASCADE)'))
    try:
        with pytest.raises(RuntimeError, match='Unexpected account dependencies'):
            cleanup_pending(engine, apply=True)
    finally:
        with engine.begin() as db:
            db.execute(text('DROP TABLE future_user_records'))
    assert cleanup_pending(engine) == 1


def test_cleanup_requires_explicit_apply_and_valid_batch():
    for args in (['--a'], ['--apply', '--dry-run']):
        with pytest.raises(SystemExit):
            admin_cli.main(['cleanup-pending', *args])
    for limit in ('0', '-1', '501'):
        assert admin_cli.main(['cleanup-pending', '--apply', '--limit', limit]) == 2
