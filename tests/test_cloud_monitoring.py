"""Only aggregates cross the admin endpoint. No user-supplied identity or time."""
import time

from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.app.cloud.models import UserActivity
from test_cloud_admin import _admin, _headers
from test_cloud_auth import cloud_client, migrated_database, create_user, login
from backend.app.cloud import monitoring


def test_activity_disabled_without_removing_history_or_host_monitoring(cloud_client, monkeypatch):
    client, engine = cloud_client
    monkeypatch.delenv('WORTA_MONITORING', raising=False)
    _admin(engine, monkeypatch)
    account = create_user(engine)
    old = int(time.time()) - 31 * 86400
    with Session(engine) as session, session.begin():
        session.add(UserActivity(user_id=account, minute=old // 60, seen_at=old))
    headers = {'Authorization': f"Bearer {login(client).json()['access_token']}"}
    url = '/api/v1/admin/monitoring'
    assert client.get(url).status_code == 401
    assert client.get(url, headers=headers).status_code == 403
    assert client.get('/internal/metrics').status_code == 404
    admin = _headers(client)
    assert client.get(url + '?span=wrong', headers=admin).status_code == 422
    for path in ('/api/v1/account/activity', '/api/v1/account/activity/aggregate'):
        for auth in ({}, headers, admin):
            assert client.post(path, headers=auth, json={}).status_code == 404
    for span in monitoring.WINDOWS:
        response = client.get(url, params={'span': span}, headers=admin)
        assert response.status_code == 200 and 'no-store' in response.headers['cache-control']
        values = response.json()
        assert values['total'] == values['registrations'][-1] == 2
        assert values['activity_enabled'] is False
        assert values['unique'] is values['recent'] is None
        assert values['activity'] == values['last_hour'] == []
        assert 'arthur' not in response.text.lower() and str(account) not in response.text
        assert 'host' not in values  # Never fabricate measurements.
    with Session(engine) as session:
        legacy = session.scalars(select(UserActivity)).one()
        assert (legacy.user_id, legacy.minute, legacy.seen_at) == (account, old // 60, old)


def test_collect_no_metrics_after_scrape_failure(monkeypatch):
    def offline(*args):
        raise ConnectionRefusedError()
    monkeypatch.setenv('WORTA_MONITORING', '1')
    monkeypatch.setattr(monitoring, '_values', offline)
    monkeypatch.setattr(monitoring, '_cached', {})
    assert monitoring.telemetry('24h', 1234) == {'sampled': 1234, 'host': {}, 'api': {}}
