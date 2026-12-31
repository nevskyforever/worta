"""Public ingestion and owner data exchange with temporary, synthetic data only."""
import asyncio
import json
import socket
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import Mock

import pytest

from services.diagnostics import collector, store


CATALOG = (Path(__file__).resolve().parents[1] / 'frontend/src/diagnostics/reportCatalog.json').read_bytes()
REPORT = dict(version='6.0.14', platform='web', subsystem='sync', operation='map_writer',
              location='web_material', error='invalid_map_payload')
INTAKE = 'POST /diagnostics/v1/report'


@pytest.fixture
def counters(tmp_path):
    instance = store.Store(tmp_path / 'errors.sqlite3', CATALOG, ['6.0.9', '6.0.14', '6.0.15'])
    try:
        yield instance
    finally:
        instance.close()


def update(issue, status, fixed=None):
    return dict(id=issue['id'], revision=issue['revision'], status=status, fixed_version=fixed)


def test_days_groups_and_automatic_reopening(counters, monkeypatch):
    clock = Mock()
    monkeypatch.setattr(store, 'datetime', clock)
    first = datetime(2026, 12, 31, 23, 59, tzinfo=timezone.utc)
    clock.now.return_value = first
    counters.report(REPORT)
    counters.report(REPORT)
    group, = counters.summary()['issues']
    assert group['daily'] == [dict(date='2026-12-31', version='6.0.14', count=2)]
    assert group['status'] == 'new' and group['revision'] == 1
    assert counters.statuses(dict(schema=1, updates=[update(group, 'fixed', '6.0.15')])) == {'updated': 1}
    clock.now.return_value = first + timedelta(minutes=1)
    counters.report(dict(REPORT, version='6.0.9'))
    fixed, = counters.summary()['issues']
    assert fixed['status'] == 'fixed' and fixed['revision'] == 2
    counters.report(dict(REPORT, version='6.0.15'))
    reopened, = counters.summary()['issues']
    assert reopened['id'] == group['id'] and reopened['status'] == 'reopened'
    assert reopened['revision'] == 3 and reopened['fixed_version'] is None
    clock.now.return_value = first + timedelta(days=30)
    summary = counters.summary()
    assert summary['from'] == '2027-01-01' and summary['to'] == '2027-01-30'
    assert len(summary['issues'][0]['daily']) == 2
    clock.now.return_value = first + timedelta(days=31)
    assert counters.summary()['issues'] == []
    counters.report(REPORT)
    assert counters.summary()['issues'][0]['id'] != group['id']


def test_status_import_is_atomic(counters):
    counters.report(REPORT)
    counters.report(dict(REPORT, platform='windows'))
    one, two = counters.summary()['issues']
    edits = [update(one, 'in_progress'), update(two, 'fixed', '6.0.15')]
    for invalid in (dict(edits[1], revision=True), dict(edits[1], fixed_version=None),
                    dict(edits[1], fixed_version='6.0.015'), dict(edits[1], status='new'),
                    dict(edits[1], reason='private'), edits[0]):
        with pytest.raises(store.Rejected) as exc:
            counters.statuses(dict(schema=1, updates=[edits[0], invalid]))
        assert exc.value.status == 400
    for stale in (dict(edits[1], revision=2), dict(edits[1], id='a' * 32)):
        with pytest.raises(store.Rejected) as exc:
            counters.statuses(dict(schema=1, updates=[edits[0], stale]))
        assert exc.value.status == 409
        assert counters.summary()['issues'] == [one, two]
    assert counters.statuses(dict(schema=1, updates=edits)) == {'updated': 2}
    assert [g['status'] for g in counters.summary()['issues']] == ['in_progress', 'fixed']


def test_reject_unknown_fields_raw_content_and_unapproved_versions(counters, tmp_path):
    for obj in [dict(REPORT, **{key: 'PRIVATE_INPUT'}) for key in (*REPORT, 'message', 'trace', 'id')]:
        with pytest.raises(store.Rejected):
            counters.report(obj)
    with pytest.raises(store.Rejected):
        counters.report(dict(REPORT, version='6.0.16'))
    with pytest.raises(store.Rejected):
        counters.report(dict(REPORT, operation=['save']))
    assert counters.summary()['issues'] == []
    assert b'PRIVATE_INPUT' not in (tmp_path / 'errors.sqlite3').read_bytes()


def test_terminal_client_outcomes_are_accepted_without_raw_journal_fields(counters):
    examples = [
        ('web', 'sync', 'conflict_resolution', 'web_workspace', 'sync_unresolved_conflict'),
        ('windows', 'documents', 'documents_sync', 'desktop_word', 'external_source_missing'),
        ('macos-arm64', 'game', 'progress_writer', 'desktop_game', 'sync_failed'),
        ('macos-x64', 'sync', 'conflict_resolution', 'desktop_sync_cycle', 'game_noncommutative_conflict'),
    ]
    for platform, subsystem, operation, location, error in examples:
        packet = dict(REPORT, platform=platform, subsystem=subsystem, operation=operation,
                      location=location, error=error)
        counters.report(packet)
        for extra in ({'error': error + ':PRIVATE'}, {'correlation_id': 'PRIVATE'}, {'context': {'count': 1}}):
            with pytest.raises(store.Rejected):
                counters.report({**packet, **extra})
    assert len(counters.summary()['issues']) == len(examples)


def test_limits_do_not_truncate_or_change_existing_groups(counters, monkeypatch):
    assert counters.db.execute('PRAGMA max_page_count').fetchone()[0] * 4096 == 16 * 1024**2
    counters.report(REPORT)
    with monkeypatch.context() as cap:
        cap.setattr(store, 'MAX_ISSUES', 1)
        with pytest.raises(store.Rejected, match='503'):
            counters.report(dict(REPORT, platform='windows'))
    monkeypatch.setattr(store, 'MAX_BUCKETS', 1)
    with pytest.raises(store.Rejected, match='503'):
        counters.report(dict(REPORT, platform='windows'))
    counters.report(REPORT)
    issue, = counters.summary()['issues']
    assert issue['daily'][0]['count'] == 2
    for free, inodes in ((2048, 999), (4096, 50)):
        space = Mock(f_bavail=free, f_frsize=1024**2, f_favail=inodes, f_files=1000)
        with monkeypatch.context() as disk:
            disk.setattr(store.os, 'statvfs', lambda _: space)
            with pytest.raises(store.Rejected, match='503'):
                counters.report(REPORT)
    assert counters.summary()['issues'] == [issue]


async def request(app, channel, method_path, data=None, headers=''):
    # No public TCP listener, no real proxy, no cloud credentials.
    client, server = socket.socketpair(socket.AF_UNIX)
    reader, writer = await asyncio.open_unix_connection(sock=client)
    upstream = await asyncio.open_unix_connection(sock=server, limit=4096)
    body = b''
    if data is not None:
        body = data if isinstance(data, bytes) else json.dumps(data).encode()
        headers += f'Content-Length: {len(body)}\r\nContent-Type: application/json\r\n'
    writer.write((method_path + ' HTTP/1.1\r\n' + headers + '\r\n').encode() + body)
    await app.serve(channel, *upstream)
    head, body = (await reader.read()).split(b'\r\n\r\n')
    writer.close()
    await writer.wait_closed()
    if body:
        assert b'Content-Type: application/json' in head
        assert f'Content-Length: {len(body)}'.encode() in head
    return int(head.split()[1]), head, json.loads(body) if body else None


def test_unix_http_exchange_and_separation(counters):
    app = collector.Collector(counters)

    async def exercise():
        for origin in sorted(collector.ORIGINS):
            header = f'Origin: {origin}\r\n'
            code, headers, _ = await request(app, 'report', 'OPTIONS /diagnostics/v1/report',
                                             headers=header + 'Access-Control-Request-Method: POST\r\n')
            assert code == 204 and f'Access-Control-Allow-Origin: {origin}'.encode() in headers
            assert b'Allow-Credentials' not in headers
            assert (await request(app, 'report', INTAKE, REPORT, header))[0] == 204
        assert (await request(app, 'report', 'GET /summary'))[0] == 404
        assert (await request(app, 'report', 'POST /statuses', {}))[0] == 404
        assert (await request(app, 'admin', INTAKE, REPORT))[0] == 404
        code, _, summary = await request(app, 'admin', 'GET /summary')
        assert code == 200 and summary['schema'] == 1
        issue, = summary['issues']
        assert issue['daily'][0]['count'] == len(collector.ORIGINS)
        changes = dict(schema=1, updates=[update(issue, 'fixed', '6.0.15')])
        code, _, result = await request(app, 'admin', 'POST /statuses', changes)
        assert code == 200 and result == {'updated': 1}
        assert (await request(app, 'admin', 'POST /statuses', changes))[0] == 409

    asyncio.run(exercise())


def test_unix_ambiguous_sensitive_and_excess_input(counters, monkeypatch, capsys):
    app = collector.Collector(counters)

    async def exercise():
        for key in ('Cookie', 'Authorization', 'Referer', 'X-Forwarded-For', 'Content-Length',
                    'Transfer-Encoding', 'Content-Encoding'):
            code, _, _ = await request(app, 'report', INTAKE, REPORT, f'{key}: PRIVATE_INPUT\r\n')
            assert code == 400
        assert (await request(app, 'report', INTAKE, REPORT, 'Origin: https://example.org\r\n'))[0] == 403
        assert (await request(app, 'report', INTAKE, b'x' * 1025))[0] == 413
        huge = 'Content-Length: 524289\r\nContent-Type: application/json\r\n'
        assert (await request(app, 'admin', 'POST /statuses', headers=huge))[0] == 413
        duplicate = b'{"error":"PRIVATE_INPUT",' + json.dumps(REPORT).encode()[1:]
        assert (await request(app, 'report', INTAKE, duplicate))[0] == 400
        assert (await request(app, 'report', INTAKE, b'[' * 1024))[0] == 400
        assert (await request(app, 'report', INTAKE + '?name=PRIVATE_INPUT', REPORT))[0] == 404
        app.tokens = 0
        app.last = 0
        with monkeypatch.context() as clock:
            clock.setattr(collector, 'time', Mock(monotonic=lambda: 0))
            assert (await request(app, 'report', INTAKE, REPORT))[0] == 429
        assert not counters.summary()['issues']
        assert (await request(app, 'report', INTAKE, json.dumps(REPORT).encode().ljust(1024)))[0] == 204

    asyncio.run(exercise())
    output = capsys.readouterr()
    assert 'PRIVATE_INPUT' not in output.out + output.err


def test_activation_requires_both_named_unix_sockets(monkeypatch):
    monkeypatch.delenv('LISTEN_FDS', raising=False)
    with pytest.raises(RuntimeError, match='systemd'):
        collector.activated_sockets()
