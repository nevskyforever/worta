"""Only aggregates cross the admin endpoint. No user-supplied identity or time."""
from test_cloud_admin import _admin, _headers
from test_cloud_auth import cloud_client, migrated_database, create_user, login
from backend.app.cloud import monitoring


def test_foreground_activity_and_monitoring_access(cloud_client, monkeypatch):
    client, engine = cloud_client
    monkeypatch.delenv('WORTA_MONITORING', raising=False)
    _admin(engine, monkeypatch)
    create_user(engine)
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
        assert client.post('/api/v1/account/activity', headers=headers).status_code == 204
    for span in monitoring.WINDOWS:
        response = client.get(url, params={'span': span}, headers=admin)
        assert response.status_code == 200 and 'no-store' in response.headers['cache-control']
        values = response.json()
        assert values['total'] == values['registrations'][-1] == 2
        assert values['unique'] == values['recent'] == values['activity'][-1] == 1
        assert values['last_hour'][-1] == 1 and 'arthur' not in response.text.lower()
        assert 'host' not in values  # Never fabricate measurements.


def test_collect_no_metrics_after_scrape_failure(monkeypatch):
    def offline(*args):
        raise ConnectionRefusedError()
    monkeypatch.setenv('WORTA_MONITORING', '1')
    monkeypatch.setattr(monitoring, '_values', offline)
    monkeypatch.setattr(monitoring, '_cached', {})
    assert monitoring.telemetry('24h', 1234) == {'sampled': 1234, 'host': {}, 'api': {}}
