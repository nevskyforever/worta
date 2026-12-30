from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace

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
                                               STABLE_DOCUMENTS, choice_digest, closed_digest,
                                               configured_registry, registration_digest, review_digest,
                                               stable_digest)
from backend.app.cloud.models import AdminInvitation, User, UserDocumentAcceptance
from test_cloud_auth import cloud_client, create_user, login, migrated_database
from test_cloud_registration import _captcha, _registration_documents, _set_policy, _token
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


def test_only_the_approved_stable_release_can_open_registration():
    # Keep both existing approvals readable with their original document IDs,
    # checksum, revision labels and checkbox requirements.
    assert closed_digest() == '69e4205114e118ed62c459741518a405a1df75f8b6babcf8ad3c7410f142473d'
    assert review_digest() == 'e0e40e3a69b2214b46e84c4690fd87b96d750ebc6aebbe31fc2bb5f2f4b2e04b'
    assert stable_digest() == '3fd2a58cf2e4712fcf0a4e25e8a6114c4b5a37b36548596126a2f3667b4890c5'
    for approval in (None, closed_digest(), review_digest()):
        assert not configured_registry(approval).public_registration_ready
    assert not LegalDocumentRegistry(STABLE_DOCUMENTS).current('ru')
    published = configured_registry(stable_digest())
    assert published.public_registration_ready
    privacy, agreement = published.current('ru')
    assert not LegalDocumentRegistry((privacy, agreement)).public_registration_ready
    for wrong in ((agreement,), (privacy, agreement, DEFAULT_LEGAL_DOCUMENTS[0]),
                  (privacy, replace(agreement, mandatory=False)),
                  (privacy, replace(agreement, content='changed'))):
        assert not LegalDocumentRegistry(wrong, approved_digest=stable_digest()).public_registration_ready
    assert 'CAPTCHA' in privacy.content and 'только по приглашению' not in agreement.content
    assert 'запрещено хранить материалы' in agreement.content
    assert 'не освобождают оператора' in agreement.content
    assert 'не оформляет подписку' in agreement.content


def test_public_registration_checks_exact_version_before_creating_a_pending_account(cloud_client):
    client, engine = cloud_client
    client.app.state.legal_document_registry = configured_registry(closed_digest())
    previous = _registration_documents(client)
    assert [doc['document_id'] for doc in previous] == ['wotra.beta_terms', 'wotra.user_agreement']
    client.app.state.legal_document_registry = configured_registry(stable_digest())
    public = client.get('/api/v1/legal/documents/public?language=de')
    assert public.status_code == 200 and public.headers['cache-control'] == 'no-store'
    docs = public.json()['documents']
    assert [(doc['document_type'], doc['mandatory'], doc['requires_explicit_acceptance']) for doc in docs] == [
        ('privacy_policy', False, False), ('user_agreement', True, True),
    ]
    assert all(not doc['accepted'] and doc['language'] == 'ru' for doc in docs)
    assert public.json().get('activity_mode') is None
    confirmations = _registration_documents(client)
    assert [doc['document_id'] for doc in confirmations] == ['wotra.user_agreement']
    path = '/api/v1/auth/register'
    payload = dict(username='NewTester', email='newtester@example.com', password='a valid private passphrase')
    assert client.post(path, json=dict(payload, documents=confirmations)).status_code == 403
    _set_policy(engine, mode='open')
    assert client.post(path, json=payload).status_code == 422
    assert client.post(path, json=dict(payload, documents=confirmations * 2)).status_code == 422
    policy = {key: docs[0][key] for key in confirmations[0]}
    for bad in (previous, previous[-1:], confirmations + [policy],
                [dict(confirmations[0], content_checksum='0' * 64)]):
        response = client.post(path, json=dict(payload, documents=bad))
        assert response.status_code == 409 and response.json()['detail']['code'] == 'legal_document_version_changed'
    with Session(engine) as session:
        assert not session.scalar(select(func.count()).select_from(User))
    assert not client.app.state.email_sender.messages
    assert client.post(path, json=dict(payload, documents=confirmations, captcha=_captcha(client))).status_code == 202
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
        row = session.scalars(select(UserDocumentAcceptance)).one()
        assert row.document_id == 'wotra.user_agreement'
        assert row.acceptance_method == 'authenticated_confirmation'
        assert row.content_checksum == confirmations[0]['content_checksum']


def test_active_session_requires_stable_agreement_and_preserves_closed_acceptances(cloud_client):
    client, engine = cloud_client
    identity = create_user(engine, username='PriorReader', email='prior@example.test')
    headers = _headers(client, 'PriorReader')
    url = '/api/v1/legal/documents'
    client.app.state.legal_document_registry = configured_registry(closed_digest())
    previous = _registration_documents(client)
    assert previous[-1]['revision'] == '2026-12-20.2'
    assert client.post(url + '/accept', headers=headers, json={'documents': previous}).status_code == 200
    crypto = '/api/v1/account/crypto'
    assert client.get(crypto, headers=headers).status_code == 200

    # This is not the first release of terms. An already authorized session
    # must immediately satisfy today's exact agreement, with no grace bypass.
    client.app.state.legal_document_registry = configured_registry(stable_digest())
    assert client.get(crypto, headers=headers).status_code == 451
    pending = client.get(url + '/status', headers=headers).json()
    assert pending['missing_required_document_ids'] == ['wotra.user_agreement']
    assert client.post(url + '/accept', headers=headers, json={'documents': previous}).status_code == 409
    current = _registration_documents(client)
    assert client.post(url + '/accept', headers=headers, json={'documents': current}).status_code == 200
    assert client.get(crypto, headers=headers).status_code == 200
    assert client.get(crypto, headers=_headers(client, 'PriorReader')).status_code == 200
    with Session(engine) as session:
        rows = session.scalars(select(UserDocumentAcceptance).where(
            UserDocumentAcceptance.user_id == identity)).all()
        assert len(rows) == 3
        assert {row.content_checksum for row in rows} == {
            item['content_checksum'] for item in previous + current
        }


@pytest.mark.parametrize(('digest', 'required'), [
    (review_digest, 3), (closed_digest, 2), (stable_digest, 1), (registration_digest, 1),
    (choice_digest, 1),
])
def test_release_requires_current_terms_and_binds_an_invitation_atomically(cloud_client, digest, required):
    client, engine = cloud_client
    create_user(engine, username='LegacyTester', email='oldtester@example.com')
    headers = _headers(client, 'LegacyTester')
    assert client.get('/api/v1/account/crypto', headers=headers).status_code == 200
    client.app.state.legal_document_registry = configured_registry(digest())
    assert client.get('/api/v1/account/crypto', headers=headers).status_code == 451
    assert client.post('/api/v1/admin/invitations', headers=_admin(client, engine), json={
        'username': 'NewInvite', 'email': 'newinvite@example.com',
    }).status_code == 201
    token = _issued_token(client)
    payload = _accept_payload(client, token)
    assert len(payload['documents']) == required
    path = '/api/v1/auth/invitations/accept'
    stale = [*payload['documents'][:-1], dict(payload['documents'][-1], revision='previous')]
    assert client.post(path, json=dict(payload, documents=stale)).status_code == 409
    assert client.post(path, json=payload).status_code == 200
    assert client.post(path, json=payload).status_code == 400
    with Session(engine) as session:
        user = session.scalar(select(User).where(User.username_normalized == 'newinvite'))
        rows = session.scalars(select(UserDocumentAcceptance).where(
            UserDocumentAcceptance.user_id == user.id)).all()
        assert len(rows) == required and all(row.acceptance_method == 'invitation' for row in rows)
        assert {row.content_checksum for row in rows} == {doc['content_checksum'] for doc in payload['documents']}


def test_diagnostics_release_does_not_conflate_optional_consent_with_cloud_access():
    from backend.app.cloud.legal_documents import diagnostics_digest
    assert diagnostics_digest() == '4392c62cb08506e0829161bb77572d5f27965fb4ae7d66bbbb2a90a93958ed59'
    registry = configured_registry(diagnostics_digest())
    assert registry.public_registration_ready
    privacy, agreement = registry.current('ru')
    assert not privacy.mandatory and not privacy.requires_explicit_acceptance
    assert '4.1. Краткие отчёты' in privacy.content and 'до 30 дней' in privacy.content
    assert agreement.mandatory and agreement.requires_explicit_acceptance
    assert 'отдельного согласия' in agreement.content
    assert privacy.revision == agreement.revision == '2026-12-30.1'
    assert configured_registry(stable_digest()).current('ru')[0].revision == '2026-12-20.7'


def test_registration_release_keeps_reporting_off_and_preserves_prior_acceptance(cloud_client):
    client, engine = cloud_client
    identity = create_user(engine, username='PriorWriter', email='writer@example.test', accept_legal=False)
    headers = _headers(client, 'PriorWriter')
    url = '/api/v1/legal/documents'
    client.app.state.legal_document_registry = configured_registry(stable_digest())
    old = _registration_documents(client)
    assert client.post(url + '/accept', headers=headers, json={'documents': old}).status_code == 200
    assert registration_digest() == '2c46b430e77163905db5e914a4b0bff7b4d9940477853bd575477a10dce26526'
    registry = configured_registry(registration_digest())
    assert registry.public_registration_ready
    client.app.state.legal_document_registry = registry
    privacy, agreement = registry.current('ru')
    assert privacy.revision == agreement.revision == '2026-12-30.3'
    assert not privacy.mandatory and not privacy.requires_explicit_acceptance
    assert agreement.mandatory and agreement.requires_explicit_acceptance
    assert 'IP-адрес, его хеш' in privacy.content and 'без привязки к IP-адресу' in agreement.content
    assert 'не записывают IP-адреса посетителей в журналы запросов и ошибок' in privacy.content
    assert 'могут содержать сетевой адрес' not in privacy.content
    for doc in (privacy, agreement):
        assert 'Автоматическая отправка отчётов об ошибках с' in doc.content
        assert 'отключена' in doc.content
    public = client.get(url + '/public?language=pt_BR').json()
    assert not public.get('activity_mode')
    assert client.get('/api/v1/account/crypto', headers=headers).status_code == 451
    assert client.post(url + '/accept', headers=headers, json={'documents': old}).status_code == 409
    current = _registration_documents(client)
    assert [doc['document_id'] for doc in current] == ['wotra.user_agreement']
    assert client.post(url + '/accept', headers=headers, json={'documents': current}).status_code == 200
    assert client.get('/api/v1/account/crypto', headers=headers).status_code == 200
    with Session(engine) as session:
        rows = session.scalars(select(UserDocumentAcceptance).where(
            UserDocumentAcceptance.user_id == identity)).all()
        assert len(rows) == 2
        assert {row.content_checksum for row in rows} == {item['content_checksum'] for item in old + current}


def test_local_report_choice_never_becomes_an_account_confirmation(cloud_client):
    client, engine = cloud_client
    identity = create_user(engine, username='Optional', email='optional@example.test', accept_legal=False)
    headers = _headers(client, 'Optional')
    url = '/api/v1/legal/documents'
    client.app.state.legal_document_registry = configured_registry(registration_digest())
    old = _registration_documents(client)
    assert client.post(url + '/accept', headers=headers, json={'documents': old}).status_code == 200
    assert choice_digest() == '19708e41012ab2000714ed2c5bddcf3002799ebd56f9275c4ff23b792c2c2f2f'
    registry = configured_registry(choice_digest())
    assert registry.public_registration_ready
    client.app.state.legal_document_registry = registry
    privacy, agreement = registry.current('ru')
    assert privacy.revision == agreement.revision == '2026-12-30.4'
    assert not privacy.mandatory and not privacy.requires_explicit_acceptance
    assert agreement.mandatory and agreement.requires_explicit_acceptance
    assert 'не записывают IP-адреса посетителей' in privacy.content
    assert 'не передаёт отметку на сервер' in privacy.content
    assert 'Принятие соглашения само по себе её не включает' in agreement.content
    assert 'из шести полей' in privacy.content and 'до 30 дней' in privacy.content
    assert 'не сохраняет отдельные отчёты' in privacy.content
    assert all('Отключить и отозвать согласие' in doc.content for doc in (privacy, agreement))
    assert all('отдельное подтверждение' in doc.content for doc in (privacy, agreement))
    for language in ('ru', 'en', 'fr', 'es', 'de', 'pt_BR'):
        response = client.get(url + '/public', params={'language': language})
        assert response.status_code == 200 and not response.json().get('activity_mode')
        assert [doc['content_checksum'] for doc in response.json()['documents']] == [
            privacy.content_checksum, agreement.content_checksum,
        ]
    assert client.get('/api/v1/account/crypto', headers=headers).status_code == 451
    current = _registration_documents(client)
    assert [doc['document_id'] for doc in current] == ['wotra.user_agreement']
    extra = dict(current[0], document_id='wotra.optional_reports')
    for rejected in (old, current + [extra]):
        assert client.post(url + '/accept', headers=headers, json={'documents': rejected}).status_code == 409
    assert client.post(url + '/accept', headers=headers, json={'documents': current}).status_code == 200
    assert client.get('/api/v1/account/crypto', headers=headers).status_code == 200
    with Session(engine) as session:
        rows = session.scalars(select(UserDocumentAcceptance).where(
            UserDocumentAcceptance.user_id == identity)).all()
        assert sorted((row.document_id, row.revision) for row in rows) == [
            ('wotra.user_agreement', '2026-12-30.3'), ('wotra.user_agreement', '2026-12-30.4'),
        ]
