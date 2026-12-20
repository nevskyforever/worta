from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

import pytest
from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from backend.app.cloud.legal_documents import (BETA_WARNING_RU,
                                               DEFAULT_LEGAL_DOCUMENTS,
                                               LegalAcceptanceService,
                                               LegalDocumentError,
                                               LegalDocumentRegistry,
                                               LegalDocumentVersion,
                                               REVIEW_DOCUMENTS,
                                               configured_registry, review_digest)
from backend.app.cloud.models import AdminInvitation, User, UserDocumentAcceptance
from test_cloud_auth import cloud_client, create_user, login, migrated_database
from test_cloud_registration import _registration_documents, _set_policy, _token
from test_cloud_invitations import _accept_payload, _admin, _issued_token


def _headers(client, username: str, password: str = 'correct horse battery staple') -> dict[str, str]:
    token = login(client, username, password).json()['access_token']
    return {'Authorization': f'Bearer {token}'}


def _second_registry() -> LegalDocumentRegistry:
    return LegalDocumentRegistry((*DEFAULT_LEGAL_DOCUMENTS, LegalDocumentVersion(
        document_id='wotra.beta_terms',
        document_type='beta_terms',
        revision='private-beta-warning-2',
        language='ru',
        title='Закрытое тестирование worta',
        content=f'{BETA_WARNING_RU}\n\nРедакция для проверки повторного подтверждения.',
        mandatory=True,
        requires_explicit_acceptance=True,
        approved=True,
    )))


def test_invitation_requires_exact_documents_and_records_server_evidence(cloud_client):
    client, engine = cloud_client
    headers = _admin(client, engine)
    assert client.post('/api/v1/admin/invitations', headers=headers, json={
        'username': 'LegalInvite', 'email': 'legal-invite@example.com',
    }).status_code == 201
    token = _issued_token(client)
    documents = client.post('/api/v1/auth/invitations/documents', json={
        'token': token, 'language': 'en',
    }).json()['documents']
    assert [item['document_type'] for item in documents] == ['beta_terms']
    assert documents[0]['language'] == 'ru'
    assert documents[0]['title'] == 'Закрытое тестирование worta'
    assert documents[0]['content'] == BETA_WARNING_RU

    missing = client.post('/api/v1/auth/invitations/accept', json={
        'token': token, 'password': 'new private password long', 'language': 'en', 'documents': [],
    })
    assert missing.status_code == 422
    payload = _accept_payload(client, token)
    payload['documents'][0]['content_checksum'] = '0' * 64
    tampered = client.post('/api/v1/auth/invitations/accept', json=payload)
    assert tampered.status_code == 409
    assert tampered.json()['detail']['code'] == 'legal_document_version_changed'

    accepted = client.post('/api/v1/auth/invitations/accept', json=_accept_payload(client, token))
    assert accepted.status_code == 200
    with Session(engine) as session:
        user = session.scalar(select(User).where(User.username_normalized == 'legalinvite'))
        evidence = session.scalars(select(UserDocumentAcceptance).where(
            UserDocumentAcceptance.user_id == user.id)).all()
        assert len(evidence) == 1
        assert evidence[0].document_type == 'beta_terms'
        assert evidence[0].revision == documents[0]['revision']
        assert evidence[0].content_checksum == documents[0]['content_checksum']
        assert evidence[0].language == 'ru'
        assert evidence[0].acceptance_method == 'invitation'
        assert evidence[0].accepted_at is not None


def test_old_account_is_gated_then_new_revision_is_append_only(cloud_client):
    client, engine = cloud_client
    user_id = create_user(
        engine, username='LegacyLegal', email='legacy-legal@example.test', accept_legal=False,
    )
    headers = _headers(client, 'LegacyLegal')
    status = client.get('/api/v1/legal/documents/status?language=ru', headers=headers)
    assert status.status_code == 200
    assert status.json()['missing_required_document_ids'] == ['wotra.beta_terms']
    assert client.get('/api/v1/account/crypto', headers=headers).status_code == 451
    assert client.post('/api/v1/auth/logout', headers=headers).status_code == 204

    headers = _headers(client, 'LegacyLegal')
    document = status.json()['documents'][0]
    confirmation = {key: document[key] for key in (
        'document_id', 'revision', 'content_checksum', 'language',
    )}
    first = client.post('/api/v1/legal/documents/accept', headers=headers, json={
        'language': 'ru', 'documents': [confirmation],
    })
    assert first.status_code == 200 and first.json()['missing_required_document_ids'] == []
    duplicate = client.post('/api/v1/legal/documents/accept', headers=headers, json={
        'language': 'ru', 'documents': [confirmation],
    })
    assert duplicate.status_code == 200
    with Session(engine) as session:
        assert session.scalar(select(func.count()).select_from(UserDocumentAcceptance).where(
            UserDocumentAcceptance.user_id == user_id)) == 1

    client.app.state.legal_document_registry = _second_registry()
    changed = client.get('/api/v1/legal/documents/status?language=ru', headers=headers).json()
    assert changed['documents'][0]['revision'] == 'private-beta-warning-2'
    assert changed['missing_required_document_ids'] == ['wotra.beta_terms']
    blocked = client.get('/api/v1/account/crypto', headers=headers)
    assert blocked.status_code == 451 and blocked.json()['detail']['code'] == 'legal_acceptance_required'
    second_document = changed['documents'][0]
    second_confirmation = {key: second_document[key] for key in (
        'document_id', 'revision', 'content_checksum', 'language',
    )}
    assert client.post('/api/v1/legal/documents/accept', headers=headers, json={
        'language': 'ru', 'documents': [second_confirmation],
    }).status_code == 200
    with Session(engine) as session:
        rows = session.scalars(select(UserDocumentAcceptance).where(
            UserDocumentAcceptance.user_id == user_id).order_by(
                UserDocumentAcceptance.accepted_at)).all()
        assert [row.revision for row in rows] == [
            'private-beta-warning-brand-2', 'private-beta-warning-2',
        ]


def test_current_revision_acceptance_survives_interface_language_change(cloud_client):
    client, engine = cloud_client
    create_user(engine, username='LocalizedLegal', email='localized-legal@example.test')
    client.app.state.legal_document_registry = LegalDocumentRegistry((
        *DEFAULT_LEGAL_DOCUMENTS,
        LegalDocumentVersion(
            document_id='wotra.beta_terms',
            document_type='beta_terms',
            revision='private-beta-warning-brand-2',
            language='en',
            title='Private beta fixture translation',
            content='Test-only approved translation fixture.',
            mandatory=True,
            requires_explicit_acceptance=True,
            approved=True,
        ),
    ))
    headers = _headers(client, 'LocalizedLegal')
    status = client.get('/api/v1/legal/documents/status?language=en', headers=headers)
    assert status.status_code == 200
    assert status.json()['documents'][0]['language'] == 'en'
    assert status.json()['documents'][0]['accepted'] is True
    assert status.json()['missing_required_document_ids'] == []
    assert client.get('/api/v1/account/crypto', headers=headers).status_code == 200


def test_invitation_activation_rolls_back_when_evidence_write_fails(cloud_client, monkeypatch):
    client, engine = cloud_client
    headers = _admin(client, engine)
    assert client.post('/api/v1/admin/invitations', headers=headers, json={
        'username': 'AtomicLegal', 'email': 'atomic-legal@example.com',
    }).status_code == 201
    token = _issued_token(client)
    payload = _accept_payload(client, token)

    def fail_record(*_args, **_kwargs):
        raise LegalDocumentError('evidence_write_failed', 503)

    monkeypatch.setattr(LegalAcceptanceService, 'record', fail_record)
    response = client.post('/api/v1/auth/invitations/accept', json=payload)
    assert response.status_code == 503
    with Session(engine) as session:
        user = session.scalar(select(User).where(User.username_normalized == 'atomiclegal'))
        invitation = session.scalar(select(AdminInvitation).where(AdminInvitation.user_id == user.id))
        assert user.status == 'pending' and not user.email_verified
        assert invitation.used_at is None
        assert session.scalar(select(func.count()).select_from(UserDocumentAcceptance).where(
            UserDocumentAcceptance.user_id == user.id)) == 0


def test_append_only_trigger_rejects_mutation(cloud_client):
    _client, engine = cloud_client
    user_id = create_user(engine, username='AppendOnlyLegal', email='append-only@example.test')
    with engine.begin() as connection:
        try:
            connection.execute(text(
                "UPDATE user_document_acceptances SET language='en' WHERE user_id=:user_id"
            ), {'user_id': user_id})
        except Exception as error:
            assert 'append-only' in str(error)
        else:
            raise AssertionError('Append-only legal evidence was mutable.')
    with engine.begin() as connection:
        try:
            connection.execute(text(
                'DELETE FROM user_document_acceptances WHERE user_id=:user_id'
            ), {'user_id': user_id})
        except Exception as error:
            assert 'append-only' in str(error)
        else:
            raise AssertionError('Append-only legal evidence was deletable directly.')


def test_concurrent_invitation_activation_has_one_winner(cloud_client):
    client, engine = cloud_client
    headers = _admin(client, engine)
    assert client.post('/api/v1/admin/invitations', headers=headers, json={
        'username': 'ConcurrentLegal', 'email': 'concurrent-legal@example.com',
    }).status_code == 201
    token = _issued_token(client)
    payload = _accept_payload(client, token)
    with ThreadPoolExecutor(max_workers=2) as executor:
        responses = list(executor.map(
            lambda _index: client.post('/api/v1/auth/invitations/accept', json=payload), range(2),
        ))
    assert sorted(response.status_code for response in responses) == [200, 400]
    with Session(engine) as session:
        user = session.scalar(select(User).where(User.username_normalized == 'concurrentlegal'))
        assert user.status == 'active'
        assert session.scalar(select(func.count()).select_from(UserDocumentAcceptance).where(
            UserDocumentAcceptance.user_id == user.id)) == 1


def test_unapproved_mandatory_registry_fails_closed(cloud_client):
    client, engine = cloud_client
    headers = _admin(client, engine)
    client.app.state.legal_document_registry = LegalDocumentRegistry((LegalDocumentVersion(
        document_id='wotra.beta_terms',
        document_type='beta_terms',
        revision='owner-review-required',
        language='ru',
        title='Закрытое тестирование worta',
        content='DRAFT',
        mandatory=True,
        requires_explicit_acceptance=True,
        approved=False,
    ),))
    assert client.post('/api/v1/admin/invitations', headers=headers, json={
        'username': 'UnapprovedLegal', 'email': 'unapproved-legal@example.com',
    }).status_code == 201
    token = _issued_token(client)
    preview = client.post('/api/v1/auth/invitations/documents', json={
        'token': token, 'language': 'ru',
    })
    assert preview.status_code == 503
    assert preview.json()['detail']['code'] == 'legal_documents_unavailable'

    user_id = create_user(
        engine, username='BlockedLegal', email='blocked-legal@example.test', accept_legal=False,
    )
    user_headers = _headers(client, 'BlockedLegal')
    status = client.get('/api/v1/legal/documents/status?language=ru', headers=user_headers)
    assert status.status_code == 503
    assert status.json()['detail']['code'] == 'legal_documents_unavailable'
    blocked = client.get('/api/v1/account/crypto', headers=user_headers)
    assert blocked.status_code == 503
    assert blocked.json()['detail']['code'] == 'legal_documents_unavailable'
    with Session(engine) as session:
        assert session.get(User, user_id).status == 'active'
        invitation = session.scalar(select(AdminInvitation).where(
            AdminInvitation.token_hash.is_not(None),
            AdminInvitation.used_at.is_(None),
        ).order_by(AdminInvitation.created_at.desc()))
        assert invitation is not None
        assert session.scalar(select(func.count()).select_from(UserDocumentAcceptance).where(
            UserDocumentAcceptance.user_id == invitation.user_id)) == 0


def test_release_is_pinned_and_drafts_are_never_returned():
    assert not any(doc.approved for doc in REVIEW_DOCUMENTS)
    assert not LegalDocumentRegistry(REVIEW_DOCUMENTS).current('ru')
    assert [doc.document_type for doc in configured_registry(None).current('ru')] == ['beta_terms']
    with pytest.raises(ValueError):
        configured_registry('0' * 64)
    assert {doc.document_id for doc in configured_registry(review_digest()).current('en')} == {
        'wotra.user_agreement', 'wotra.privacy_policy', 'wotra.personal_data_consent', 'wotra.beta_terms',
    }


def test_public_registration_checks_exact_version_before_creating_a_pending_account(cloud_client):
    client, engine = cloud_client
    client.app.state.legal_document_registry = configured_registry(review_digest())
    public = client.get('/api/v1/legal/documents/public?language=de')
    assert public.status_code == 200 and public.headers['cache-control'] == 'no-store'
    docs = public.json()['documents']
    assert len(docs) == 4 and all(not doc['accepted'] and doc['language'] == 'ru' for doc in docs)
    assert all(doc['document_id'] != 'wotra.activity_consent' for doc in docs)
    assert public.json().get('activity_mode') is None
    confirmations = _registration_documents(client)
    assert {doc['document_id'] for doc in confirmations} == {
        'wotra.user_agreement', 'wotra.beta_terms', 'wotra.personal_data_consent',
    }
    path = '/api/v1/auth/register'
    payload = dict(username='NewTester', email='newtester@example.com', password='a valid private passphrase')
    assert client.post(path, json=dict(payload, documents=confirmations)).status_code == 403
    _set_policy(engine, mode='open')
    assert client.post(path, json=payload).status_code == 422
    assert client.post(path, json=dict(payload, documents=confirmations[:-1])).status_code == 409
    assert client.post(path, json=dict(payload, documents=confirmations + confirmations[:1])).status_code == 422
    for doc in docs:
        if not doc['mandatory']:
            extra = {key: doc[key] for key in confirmations[0]}
            assert client.post(path, json=dict(payload, documents=confirmations + [extra])).status_code == 409
    with Session(engine) as session:
        assert not session.scalar(select(func.count()).select_from(User))
    assert not client.app.state.email_sender.messages
    assert client.post(path, json=dict(payload, documents=confirmations)).status_code == 202
    assert client.post('/api/v1/auth/email/verify', json={
        'token': _token(client.app.state.email_sender),
    }).status_code == 200
    with Session(engine) as session:
        assert not session.scalar(select(func.count()).select_from(UserDocumentAcceptance))
    headers = _headers(client, payload['username'], payload['password'])
    assert client.get('/api/v1/account/crypto', headers=headers).status_code == 451
    for _ in range(2):
        response = client.post('/api/v1/legal/documents/accept', headers=headers, json={
            'language': 'en', 'documents': confirmations,
        })
        assert response.status_code == 200
        assert all(doc['accepted'] == doc['mandatory'] for doc in response.json()['documents'])
    assert client.get('/api/v1/account/crypto', headers=headers).status_code == 200
    with Session(engine) as session:
        assert session.scalar(select(func.count()).select_from(UserDocumentAcceptance)) == 3


def test_release_requires_fresh_consent_for_old_users_and_binds_an_invitation_atomically(cloud_client):
    client, engine = cloud_client
    create_user(engine, username='LegacyTester', email='oldtester@example.com')
    headers = _headers(client, 'LegacyTester')
    assert client.get('/api/v1/account/crypto', headers=headers).status_code == 200
    client.app.state.legal_document_registry = configured_registry(review_digest())
    assert client.get('/api/v1/account/crypto', headers=headers).status_code == 451
    assert client.post('/api/v1/admin/invitations', headers=_admin(client, engine), json={
        'username': 'NewInvite', 'email': 'newinvite@example.com',
    }).status_code == 201
    token = _issued_token(client)
    payload = _accept_payload(client, token)
    assert len(payload['documents']) == 3
    path = '/api/v1/auth/invitations/accept'
    stale = [*payload['documents'][:-1], dict(payload['documents'][-1], revision='previous')]
    assert client.post(path, json=dict(payload, documents=stale)).status_code == 409
    assert client.post(path, json=payload).status_code == 200
    assert client.post(path, json=payload).status_code == 400
    with Session(engine) as session:
        user = session.scalar(select(User).where(User.username_normalized == 'newinvite'))
        rows = session.scalars(select(UserDocumentAcceptance).where(
            UserDocumentAcceptance.user_id == user.id)).all()
        assert len(rows) == 3 and all(row.acceptance_method == 'invitation' for row in rows)
        assert {row.content_checksum for row in rows} == {doc['content_checksum'] for doc in payload['documents']}
