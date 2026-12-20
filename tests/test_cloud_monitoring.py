"""Only aggregates cross the admin endpoint. No user-supplied identity or time."""
from dataclasses import replace

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from test_cloud_admin import _admin, _headers
from test_cloud_auth import cloud_client, migrated_database, create_user, login
from backend.app.cloud import monitoring
from backend.app.cloud.legal_documents import (DEFAULT_LEGAL_DOCUMENTS, LegalDocumentRegistry,
                                               LegalDocumentVersion)
from backend.app.cloud.models import UserActivity, UserDocumentAcceptance


CONSENT = LegalDocumentVersion(
    document_id='wotra.activity_consent', document_type='personal_data_consent',
    revision='test-1', language='ru', title='Согласие на статистику',
    content='Тестовый текст отдельного согласия.', mandatory=False,
    requires_explicit_acceptance=True, approved=True,
)


def _consent(version=CONSENT):
    return {'document_id': version.document_id, 'revision': version.revision,
            'language': version.language, 'content_checksum': version.content_checksum}


def _registry(*versions):
    return LegalDocumentRegistry((
        *(item for item in DEFAULT_LEGAL_DOCUMENTS if item.document_id != CONSENT.document_id),
        *versions,
    ))


def test_foreground_activity_and_monitoring_access(cloud_client, monkeypatch):
    client, engine = cloud_client
    monkeypatch.delenv('WORTA_MONITORING', raising=False)
    _admin(engine, monkeypatch)
    user_id = create_user(engine)
    client.app.state.legal_document_registry = _registry(CONSENT)
    headers = {'Authorization': f"Bearer {login(client).json()['access_token']}"}
    url = '/api/v1/admin/monitoring'
    assert client.get(url).status_code == 401
    assert client.get(url, headers=headers).status_code == 403
    assert client.get('/internal/metrics').status_code == 404
    admin = _headers(client)
    assert client.get(url + '?span=wrong', headers=admin).status_code == 422
    assert client.get(url, headers=admin).json()['recent'] == 0
    assert client.post('/api/v1/account/activity').status_code == 401
    for _ in range(2):
        assert client.post('/api/v1/account/activity', headers=headers, json={'consent': _consent()}).status_code == 204
    with Session(engine) as session:
        evidence = session.scalars(select(UserDocumentAcceptance).where(
            UserDocumentAcceptance.user_id == user_id,
            UserDocumentAcceptance.document_id == CONSENT.document_id)).one()
        assert evidence.document_type == 'personal_data_consent'
        assert evidence.revision == CONSENT.revision and evidence.content_checksum == CONSENT.content_checksum
        assert evidence.language == 'ru' and evidence.acceptance_method == 'authenticated_confirmation'
        assert evidence.accepted_at is not None
    for span in monitoring.WINDOWS:
        response = client.get(url, params={'span': span}, headers=admin)
        assert response.status_code == 200 and 'no-store' in response.headers['cache-control']
        values = response.json()
        assert values['total'] == values['registrations'][-1] == 2
        assert values['unique'] == values['recent'] == values['activity'][-1] == 1
        assert values['last_hour'][-1] == 1 and 'arthur' not in response.text.lower()
        assert 'host' not in values  # Never fabricate measurements.


def test_activity_disabled_without_an_explicit_current_optional_document(cloud_client):
    client, engine = cloud_client
    user_id = create_user(engine)
    headers = {'Authorization': f"Bearer {login(client).json()['access_token']}"}
    activity = '/api/v1/account/activity'
    assert client.post(activity, headers=headers).status_code == 422
    assert client.post(activity, headers=headers, json={'consent': _consent(), 'seen_at': 7}).status_code == 422
    for version in (replace(CONSENT, approved=False), replace(CONSENT, requires_explicit_acceptance=False),
                    replace(CONSENT, document_type='privacy_policy')):
        client.app.state.legal_document_registry = _registry(version)
        assert client.post(activity, headers=headers, json={'consent': _consent()}).status_code == 409
    client.app.state.legal_document_registry = _registry(CONSENT)
    for change in ({'document_id': 'wotra.personal_data_consent'}, {'revision': 'stale'},
                   {'language': 'en'}, {'content_checksum': '0' * 64}):
        response = client.post(activity, headers=headers, json={'consent': {**_consent(), **change}})
        assert response.status_code == 409 and response.json()['detail']['code'] == 'legal_document_version_changed'
    assert client.get('/api/v1/account/crypto', headers=headers).status_code == 200
    assert client.post('/api/v1/legal/documents/accept', headers=headers,
                       json={'language': 'ru', 'documents': [_consent()]}).status_code == 409
    with Session(engine) as session:
        assert session.scalar(select(func.count()).select_from(UserActivity)) == 0
        assert session.scalar(select(func.count()).select_from(UserDocumentAcceptance).where(
            UserDocumentAcceptance.user_id == user_id,
            UserDocumentAcceptance.document_id == CONSENT.document_id)) == 0


def test_old_activity_consent_does_not_authorize_later_reports_or_replace_mandatory_terms(cloud_client):
    client, engine = cloud_client
    user_id = create_user(engine)
    create_user(engine, username='OtherUser', email='other@example.test', accept_legal=False)
    headers = {'Authorization': f"Bearer {login(client).json()['access_token']}"}
    other = {'Authorization': f"Bearer {login(client, 'OtherUser').json()['access_token']}"}
    activity = '/api/v1/account/activity'
    client.app.state.legal_document_registry = _registry(CONSENT)
    assert client.post(activity, headers=other, json={'consent': _consent()}).status_code == 451
    assert client.post(activity, headers=headers, json={'consent': _consent()}).status_code == 204
    assert client.post(activity, headers=headers).status_code == 422
    updated = replace(CONSENT, revision='test-2', content='Изменённый тестовый текст.')
    client.app.state.legal_document_registry = _registry(CONSENT, updated)
    assert client.get('/api/v1/account/crypto', headers=headers).status_code == 200
    assert client.post(activity, headers=headers, json={'consent': _consent()}).status_code == 409
    assert client.post(activity, headers=headers, json={'consent': _consent(updated)}).status_code == 204
    with Session(engine) as session:
        rows = session.execute(select(UserDocumentAcceptance.user_id, UserDocumentAcceptance.revision).where(
            UserDocumentAcceptance.document_id == CONSENT.document_id).order_by(UserDocumentAcceptance.revision)).all()
        assert rows == [(user_id, 'test-1'), (user_id, 'test-2')]


def test_collect_no_metrics_after_scrape_failure(monkeypatch):
    def offline(*args):
        raise ConnectionRefusedError()
    monkeypatch.setenv('WORTA_MONITORING', '1')
    monkeypatch.setattr(monitoring, '_values', offline)
    monkeypatch.setattr(monitoring, '_cached', {})
    assert monitoring.telemetry('24h', 1234) == {'sampled': 1234, 'host': {}, 'api': {}}


def test_daily_cleanup_without_new_activity_preserves_current_entries_and_evidence(migrated_database, capsys):
    from backend.app import admin_cli

    engine = migrated_database
    user_id = create_user(engine)
    with Session(engine) as session, session.begin():
        minute = int(session.scalar(select(func.extract('epoch', func.now())))) // 60
        for age in (2, 29 * 1440, 31 * 1440):
            session.add(UserActivity(user_id=user_id, minute=minute - age, seen_at=(minute - age) * 60))
    for options, message in (([], 'dry-run candidates=1'), (['--dry-run'], 'dry-run candidates=1'),
                             (['--apply'], 'apply deleted=1'), ([], 'dry-run candidates=0')):
        assert admin_cli.main(['cleanup-activity', *options]) == 0
        assert message in capsys.readouterr().out
    with Session(engine) as session:
        assert set(session.scalars(select(UserActivity.minute))) == {minute - 2, minute - 29 * 1440}
        assert session.scalar(select(func.count()).select_from(UserDocumentAcceptance)) == 1
