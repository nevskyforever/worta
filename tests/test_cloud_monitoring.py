"""Only aggregates cross the admin endpoint. No user-supplied identity or time."""
import sys
from types import SimpleNamespace
from unittest.mock import Mock
from datetime import datetime, timezone

import pytest
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from test_cloud_admin import _admin, _headers
from test_cloud_auth import cloud_client, migrated_database, create_user, login
from test_cloud_registration import _registration_documents
from backend.app.cloud import aggregate_usage, monitoring
from backend.app.cloud.legal_documents import configured_registry, review_digest
from backend.app.cloud.models import UserActivity, UserDocumentAcceptance


def test_foreground_activity_and_monitoring_access(cloud_client, monkeypatch):
    client, engine = cloud_client
    monkeypatch.delenv('WORTA_MONITORING', raising=False)
    _admin(engine, monkeypatch)
    user_id = create_user(engine)
    headers = {'Authorization': f"Bearer {login(client).json()['access_token']}"}
    url = '/api/v1/admin/monitoring'
    assert client.get(url).status_code == 401
    assert client.get(url, headers=headers).status_code == 403
    assert client.get('/internal/metrics').status_code == 404
    admin = _headers(client)
    assert client.get(url + '?span=wrong', headers=admin).status_code == 422
    now = int(datetime.now(timezone.utc).timestamp())
    with Session(engine) as session, session.begin():
        session.add(UserActivity(user_id=user_id, minute=(now-900)//60, seen_at=now-900))
    disabled = client.get(url, headers=admin).json()
    assert disabled['activity_enabled'] is False
    assert disabled['unique'] is disabled['recent'] is None
    assert disabled['activity'] == disabled['last_hour'] == []
    path = '/api/v1/account/activity/aggregate'
    status = '/api/v1/legal/documents/status'
    assert client.post(path, json={}).status_code == 401
    assert client.post(path, headers=admin, json={}).status_code == 403
    assert client.post(path, headers=headers, json={}).status_code == 409
    assert client.post('/api/v1/account/activity', headers=headers, json={}).status_code == 404
    assert client.get(status, headers=headers).json()['activity_mode'] is None
    state = client.app.state
    state.legal_document_registry = configured_registry(review_digest())
    # The HTTP boundary is tested independently from the restricted processor.
    service = state.aggregate_usage = Mock(registry=state.legal_document_registry, available=True)
    service.report.side_effect = lambda now, duration, bucket: dict(
        activity_mode='aggregate_v2', activity_enabled=True, activity_partial=True,
        activity_until=now // 300 * 300, unique=None, recent=None,
        activity=[None] * (duration // bucket), last_hour=[None] * 12)
    assert client.post(path, headers=headers, json={}).status_code == 451
    assert client.get(status, headers=headers).json()['activity_mode'] is None
    accepted = client.post('/api/v1/legal/documents/accept', headers=headers, json={
        'language': 'ru', 'documents': _registration_documents(client),
    })
    assert accepted.json()['activity_mode'] == 'aggregate_v2'
    assert client.get(status, headers=headers).json()['activity_mode'] == 'aggregate_v2'
    for field in ('user_id', 'seen_at', 'consent', 'text'):
        assert client.post(path, headers=headers, json={field: 7}).status_code == 422
    assert client.post(path + '?uid=7', headers=headers, json={}).status_code == 409
    for _ in range(2):
        response = client.post(path, headers=headers, json={})
        assert response.status_code == 204 and 'no-store' in response.headers['cache-control']
    assert service.record.call_count == 2
    service.record.assert_called_with(user_id)
    with monkeypatch.context() as context:
        context.delenv('WORTA_OWNER_USER_ID')
        limited = client.get(url, headers=admin).json()
        assert not limited['activity_enabled'] and limited['total'] == 2
        service.report.assert_not_called()
    for span in monitoring.WINDOWS:
        response = client.get(url, params={'span': span}, headers=admin)
        assert response.status_code == 200 and 'no-store' in response.headers['cache-control']
        values = response.json()
        assert values['activity_mode'] == 'aggregate_v2' and values['activity_enabled']
        assert values['total'] == values['registrations'][-1] == 2
        assert values['recent'] is values['unique'] is None
        assert values['activity_partial'] and values['activity_until'] == values['timestamp'] // 300 * 300
        assert values['last_hour'] == [None] * 12 and not any(values['activity'])
        assert 'arthur' not in response.text.lower() and str(user_id) not in response.text
        assert 'host' not in values
    with Session(engine) as session:
        legacy = session.scalars(select(UserActivity)).one()
        assert legacy.seen_at == now - 900
        assert not session.scalar(select(func.count()).select_from(UserDocumentAcceptance).where(
            UserDocumentAcceptance.document_id == 'wotra.activity_consent'))
    service.available = False
    assert client.get(url, headers=admin).json()['activity_enabled'] is False
    assert client.post(path, headers=headers, json={}).status_code == 409
    service.available = True
    state.legal_document_registry = configured_registry(None)
    assert client.get(url, headers=admin).json()['activity_enabled'] is False
    assert client.post(path, headers=headers, json={}).status_code == 409


def test_aggregate_requires_independent_approval_and_exact_release():
    release = configured_registry(review_digest())
    assert aggregate_usage.configured_usage(release, None) is None
    for registry, digest in ((configured_registry(None), review_digest()), (release, '0' * 64), (release, '')):
        with pytest.raises(ValueError):
            aggregate_usage.configured_usage(registry, digest)


def test_previous_statistics_processor_cannot_be_enabled(monkeypatch):
    legacy = SimpleNamespace(AggregateUsage=Mock(), MODE='aggregate_v1')
    monkeypatch.setitem(sys.modules, 'backend.app.cloud._usage_private', legacy)
    with pytest.raises(ValueError, match='version mismatch'):
        aggregate_usage.configured_usage(configured_registry(review_digest()), review_digest())
    legacy.AggregateUsage.assert_not_called()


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
