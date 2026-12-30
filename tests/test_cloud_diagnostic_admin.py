"""Owner diagnostics do not share cookies, identities or database access with the collector."""
import asyncio
import json
import socketserver
import tempfile
import threading
from functools import partial
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from unittest.mock import Mock

import pytest
from fastapi import HTTPException

from backend.app.cloud import diagnostic_admin as bridge
from test_cloud_admin import _admin, _headers
from test_cloud_auth import cloud_client, login, migrated_database


_BASE = '/api/v1/admin/diagnostics'
_STATUS = dict(id='a' * 32, revision=3, status='fixed', fixed_version='6.0.15')
_CHANGES = dict(schema=1, updates=[_STATUS])
_ISSUE = dict(**_STATUS, platform='web', subsystem='sync', operation='save', location='sync_save',
              error='unknown_error', daily=[dict(date='2026-12-30', version='6.0.14', count=2)])
_SUMMARY = {'schema': 1, 'from': '2026-12-01', 'to': '2026-12-30', 'issues': [_ISSUE]}


@pytest.fixture
def local_service(monkeypatch):
    if not hasattr(socketserver, 'UnixStreamServer'):
        pytest.skip('diagnostics service requires Unix sockets')
    calls = []
    reply = Mock(status=200, payload=_SUMMARY, extra_bytes=0)

    class Handler(BaseHTTPRequestHandler):
        def address_string(self):
            return 'test-unix'

        def do_GET(self):
            calls.append((self.path, dict(self.headers), self.rfile.read(int(self.headers.get('Content-Length', 0)))))
            payload = json.dumps(reply.payload).encode()
            self.send_response(reply.status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(payload) + reply.extra_bytes))
            self.end_headers()
            self.wfile.write(payload)

        do_POST = do_GET

    # macOS Unix socket names are limited to 103 bytes.
    with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
        path = tmp + '/reports.sock'
        monkeypatch.setattr(bridge, '_SOCKET', path)
        with socketserver.UnixStreamServer(path, Handler) as server:
            thread = threading.Thread(target=server.serve_forever, args=(.03,))
            thread.start()
            try:
                yield calls, reply
            finally:
                server.shutdown()
                thread.join()


def test_bounded_unix_protocol_and_no_pass_through(local_service):
    calls, reply = local_service
    assert json.loads(bridge._exchange().body) == _SUMMARY
    assert calls[0][0] == '/summary' and calls[0][2] == b''
    changes = bridge._Changes.model_validate(_CHANGES)
    reply.payload = {'updated': 1}
    assert json.loads(bridge._exchange(changes).body) == {'updated': 1}
    assert calls[1][0] == '/statuses' and json.loads(calls[1][2]) == _CHANGES
    for ack in ({'updated': True}, {'updated': 0}, {'updated': 1, 'message': 'private'}):
        reply.payload = ack
        with pytest.raises(HTTPException) as exception:
            bridge._exchange(changes)
        assert exception.value.status_code == 503
    reply.status = 409
    with pytest.raises(HTTPException) as exception:
        bridge._exchange(changes)
    assert exception.value.status_code == 409 and exception.value.detail == {'code': 'diagnostics_changed'}
    reply.status = 200
    for issue in ({**_ISSUE, 'extra': 'private'}, {**_ISSUE, 'daily': _ISSUE['daily'] * 2},
                  {**_ISSUE, 'location': '/private/path'}, {**_ISSUE, 'fixed_version': None}):
        reply.payload = {**_SUMMARY, 'issues': [issue]}
        with pytest.raises(HTTPException) as exception:
            bridge._exchange()
        assert exception.value.status_code == 503
    reply.payload = _SUMMARY
    reply.extra_bytes = 12
    with pytest.raises(HTTPException) as exception:
        bridge._exchange()
    assert exception.value.status_code == 503


@pytest.mark.skipif(not hasattr(socketserver, 'UnixStreamServer'), reason='requires Unix sockets')
def test_real_collector_and_bridge_round_trip(monkeypatch, tmp_path):
    from services.diagnostics.collector import Collector
    from services.diagnostics.store import Store

    async def verify(path):
        catalog = Path(__file__).resolve().parents[1] / 'frontend/src/diagnostics/reportCatalog.json'
        store = Store(tmp_path / 'reports.sqlite3', catalog.read_bytes(), ['6.0.14', '6.0.15'])
        try:
            collector = Collector(store)
            report = dict(platform='windows', version='6.0.14', subsystem='sync', operation='save',
                          location='desktop_sync', error='Database')
            store.report(report)
            async with await asyncio.start_unix_server(partial(collector.serve, 'admin'), path) as server:
                assert server.is_serving()
                initial = await asyncio.to_thread(bridge._exchange)
                item, = json.loads(initial.body)['issues']
                changes = bridge._Changes.model_validate(dict(schema=1, updates=[
                    dict(_STATUS, id=item['id'], revision=item['revision'])]))
                ack = await asyncio.to_thread(bridge._exchange, changes)
                assert json.loads(ack.body) == {'updated': 1}
                with pytest.raises(HTTPException) as stale:
                    await asyncio.to_thread(bridge._exchange, changes)
                assert stale.value.status_code == 409
                store.report(dict(report, version='6.0.15'))
                latest = await asyncio.to_thread(bridge._exchange)
                current, = json.loads(latest.body)['issues']
                assert current['status'] == 'reopened' and current['revision'] == 3
                assert sum(row['count'] for row in current['daily']) == 2
        finally:
            store.close()

    with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
        monkeypatch.setattr(bridge, '_SOCKET', tmp + '/admin.sock')
        asyncio.run(verify(bridge._SOCKET))


def test_owner_only_no_ids_forwarded_and_atomic_input(cloud_client, monkeypatch, local_service):
    client, engine = cloud_client
    calls, reply = local_service
    _admin(engine, monkeypatch)
    summary, statuses = _BASE + '/summary', _BASE + '/statuses'
    owner = _headers(client)
    monkeypatch.delenv('WORTA_DIAGNOSTICS_ADMIN', raising=False)
    assert client.get(summary, headers=owner).status_code == 503
    monkeypatch.setenv('WORTA_DIAGNOSTICS_ADMIN', '1')
    ordinary = {'Authorization': f"Bearer {login(client, 'Admin').json()['access_token']}"}
    for headers, code in (({}, 401), (ordinary, 403)):
        assert client.get(summary, headers=headers).status_code == code
        assert client.post(statuses, headers=headers, json=_CHANGES).status_code == code
    with monkeypatch.context() as context:
        context.delenv('WORTA_OWNER_USER_ID')
        assert client.get(summary, headers=owner).status_code == 403
        assert client.post(statuses, headers=owner, json=_CHANGES).status_code == 403

    for bad in ([{**_STATUS, 'note': 'free text'}], [_STATUS, _STATUS], [],
                [{**_STATUS, 'fixed_version': None}], [{**_STATUS, 'revision': True}],
                [{**_STATUS, 'status': 'unexpected'}], [{**_STATUS, 'fixed_version': '06.4'}]):
        assert client.post(statuses, headers=owner, json=dict(schema=1, updates=bad)).status_code == 422
    as_json = {**owner, 'Content-Type': 'application/json'}
    assert client.post(statuses, headers=as_json, content=b'x' * (bridge._MAX_UPDATES + 1)).status_code == 413
    duplicate = json.dumps(_CHANGES).replace('"schema": 1', '"schema": 1, "schema": 1')
    assert client.post(statuses, headers=as_json, content=duplicate).status_code == 422
    assert calls == []

    headers = {**owner, 'Cookie': 'dummy=ignored', 'X-Forwarded-For': '192.0.2.1'}
    result = client.get(summary + '?actor=ignored', headers=headers)
    assert result.status_code == 200 and result.json() == _SUMMARY
    assert result.headers['cache-control'] == 'no-store'
    reply.payload = {'updated': 1}
    assert client.post(statuses, headers=headers, json=_CHANGES).json() == reply.payload
    assert [path for path, _, _ in calls] == ['/summary', '/statuses']
    for _, sent, _ in calls:
        assert not set(map(str.lower, sent)) & {'authorization', 'cookie', 'x-forwarded-for'}
    monkeypatch.setattr(bridge, '_SOCKET', bridge._SOCKET + '.not-running')
    assert client.get(summary, headers=owner).status_code == 503
    assert client.get('/api/v1/admin/access', headers=owner).status_code == 200
