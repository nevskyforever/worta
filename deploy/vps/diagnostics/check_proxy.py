"""Offline TLS check of both site fragments and the actual Unix socket collector."""
from __future__ import annotations

import asyncio
import http.client
import io
import json
import socket
import ssl
import subprocess
import sys
import threading
import time
from http.server import ThreadingHTTPServer
from pathlib import Path


async def exercise(context: ssl.SSLContext) -> None:
    # These modules are copied into the isolated test container, without project data.
    from diagnostics.collector import Collector, ORIGINS, REPORT_PATH, SOCKETS
    from diagnostics.store import Store
    from registration_check import IPV4, IPV6, LocalTLS, PREFIX, PRIVATE, WEB

    report = dict(version='6.0.14', platform='web', subsystem='sync', operation='map_writer',
                  location='web_material', error='invalid_map_payload')
    payload = json.dumps(report).encode()
    private = {**PRIVATE, 'Accept-Language': 'PRIVATE', 'Sec-CH-UA': 'PRIVATE',
               'Baggage': 'PRIVATE', 'Arbitrary-Metadata': IPV6, 'DNT': '1'}
    post = {**private, 'Origin': WEB, 'Content-Type': 'application/json'}
    cors = {**private, 'Origin': WEB, 'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'content-type'}
    seen: list[bytes] = []

    class RecordingReader:
        def __init__(self, reader):
            self.reader = reader
            self.readexactly = reader.readexactly

        async def readuntil(self, separator):
            data = await self.reader.readuntil(separator)
            seen.append(data)
            return data

    def request(expected, method, path, headers, body):
        client = LocalTLS('app.worta.ru', context=context)
        try:
            client.request(method, path, headers=headers, body=body)
            response = client.getresponse()
            data = response.read()
            assert response.status == expected, (method, path, expected, response.status)
            if expected == 204:
                assert not data
                assert response.getheader('Access-Control-Allow-Origin') == headers['Origin']
                assert response.getheader('Access-Control-Allow-Methods') == 'POST'
                assert response.getheader('Access-Control-Allow-Headers') == 'Content-Type'
                assert response.getheader('Access-Control-Allow-Credentials') is None
                assert response.getheader('Set-Cookie') is None
                assert response.getheader('Vary') == 'Origin'
                assert response.getheader('Cache-Control') == 'no-store'
            elif expected != 200:
                assert response.getheader('Access-Control-Allow-Origin') is None
            return data
        finally:
            client.close()

    async def send(status, *, method='POST', path=REPORT_PATH, headers=post, body=payload):
        return await asyncio.to_thread(request, status, method, path, headers, body)

    db = Path('counters.sqlite3')
    store = Store(db, Path('reportCatalog.json').read_bytes(), [report['version']])
    collector = Collector(store)

    async def collect(reader, writer):
        await collector.serve('report', RecordingReader(reader), writer)

    try:
        async with await asyncio.start_unix_server(collect, SOCKETS['report'], limit=4096):
            for origin in sorted(ORIGINS):
                await send(204, method='OPTIONS', headers=dict(cors, Origin=origin), body=None)
            for name, value in (('Access-Control-Request-Headers', 'content-type, cookie'),
                                ('Access-Control-Request-Method', 'GET'), ('Origin', 'null')):
                await send(403, method='OPTIONS', headers={**cors, name: value}, body=None)
            await send(403, method='OPTIONS', headers=cors)
            for origin in ('null', '', 'https://app.worta.ru.example', 'https://' + IPV4):
                await send(403, headers=dict(post, Origin=origin))
            await send(403, headers={k: v for k, v in post.items() if k != 'Origin'})
            await send(403, headers=dict(post, origin='https://' + IPV4))
            await send(405, method='GET', body=None)
            await send(400, path=REPORT_PATH + '?source=PRIVATE')
            await send(400, path=REPORT_PATH.replace('/v1/', '/v1%2F'))
            await send(415, headers={**post, 'Content-Type': 'text/plain'})
            await send(415, headers={**post, 'Content-Encoding': 'gzip'})
            await send(411, body=iter([payload]))  # chunked, no Content-Length
            await send(413, body=payload.ljust(1025))
            for path in ('/summary', '/statuses', '/internal/metrics', REPORT_PATH + '/',
                         '/diagnostics/v1/summary', '/diagnostics/v1/statuses'):
                await send(404, method='GET', path=path, body=None)
            registration = await send(200, method='GET', path=PREFIX + 'registration', body=None)
            assert all(value not in registration.decode() for value in (IPV4, IPV6, 'PRIVATE'))
            assert not seen

            for origin in sorted(ORIGINS):
                body = payload.ljust(1024) if origin == WEB else payload
                await send(204, headers=dict(post, Origin=origin), body=body)
                start, headers = seen.pop().split(b'\r\n', 1)
                assert start == f'POST {REPORT_PATH} HTTP/1.1'.encode()
                upstream = http.client.parse_headers(io.BytesIO(headers))
                expected = {'host': 'app.worta.ru', 'origin': origin, 'connection': 'close',
                            'content-type': 'application/json', 'content-length': str(len(body))}
                assert len(upstream) == len(expected), upstream.items()
                assert {k.lower(): v for k, v in upstream.items()} == expected, upstream.items()
                assert not seen
            await send(400, body=json.dumps(dict(report, address=IPV4)).encode())
            assert len(seen) == 1
            issues = store.summary()['issues']
            assert len(issues) == 1 and sum(d['count'] for d in issues[0]['daily']) == len(ORIGINS)
        await send(502)
        await send(204, method='OPTIONS', headers=cors, body=None)
    finally:
        store.close()
    assert all(value.encode() not in db.read_bytes() for value in (IPV4, IPV6, 'PRIVATE', *ORIGINS))


def isolated_check() -> None:
    from registration_check import IPV4, IPV6, PREFIX, SITE, Upstream

    if not __debug__:
        raise RuntimeError('Assertions must be enabled')
    site = SITE.replace('import Caddyfile.example', 'import registration.caddy\n\timport Caddyfile.example')
    Path('Caddyfile').write_text(site)
    subprocess.run(['caddy', 'validate', '--config', 'Caddyfile'], check=True)
    with ThreadingHTTPServer(('127.0.0.1', 8000), Upstream) as upstream:
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        with open('runtime.log', 'wb') as log:
            proxy = subprocess.Popen(['caddy', 'run', '--config', 'Caddyfile'],
                                     stdout=log, stderr=subprocess.STDOUT)
            try:
                ca = Path('/root/.local/share/caddy/pki/authorities/local/root.crt')
                for _ in range(100):
                    if proxy.poll() is not None:
                        raise RuntimeError('Test Caddy exited')
                    if ca.is_file():
                        try:
                            with socket.create_connection(('127.0.0.1', 8443), timeout=.2):
                                break
                        except OSError:
                            pass
                    time.sleep(.05)
                asyncio.run(exercise(ssl.create_default_context(cafile=str(ca))))
            finally:
                proxy.terminate()
                proxy.wait(timeout=5)
    logs = Path('runtime.log').read_text()
    assert 'serving initial configuration' in logs
    assert all(value not in logs for value in (
        '"request":', '"remote_ip":', '"client_ip":', '"headers":',
        PREFIX, '/diagnostics/', '127.0.0.1', IPV4, IPV6, 'PRIVATE',
    ))
    print('OK: HTTPS, registration, diagnostics socket, CORS, exact headers, aggregates and 413/502 privacy')


def docker_check() -> None:
    containers = []

    def create(*args):
        ident = subprocess.check_output(
            ['docker', 'create', '--network=none', '--pull=never', *args], text=True,
        ).strip()
        containers.append(ident)
        return ident

    try:
        caddy = create('caddy:2.6.2')
        test = create('-w', '/test', 'python:3.13-slim', 'python3', '-B', 'check_proxy.py', '--isolated')
        with subprocess.Popen(['docker', 'cp', f'{caddy}:/usr/bin/caddy', '-'], stdout=subprocess.PIPE) as binary:
            subprocess.run(['docker', 'cp', '-', f'{test}:/usr/local/bin/'], stdin=binary.stdout, check=True)
            if binary.wait() != 0:
                raise RuntimeError('Cannot copy test proxy')
        directory = Path(__file__).resolve().parent
        root = directory.parents[2]
        registration = directory.parent / 'registration'
        for source, target in (
            (directory / 'check_proxy.py', 'check_proxy.py'),
            (directory / 'Caddyfile.example', 'Caddyfile.example'),
            (registration / 'check_proxy.py', 'registration_check.py'),
            (registration / 'Caddyfile.example', 'registration.caddy'),
            (root / 'frontend/src/diagnostics/reportCatalog.json', 'reportCatalog.json'),
            (root / 'services/diagnostics', 'diagnostics'),
        ):
            subprocess.run(['docker', 'cp', str(source), f'{test}:/test/{target}'], check=True)
        subprocess.run(['docker', 'start', '-a', test], check=True)
        if subprocess.check_output(['docker', 'inspect', '--format', '{{.State.ExitCode}}', test]).strip() != b'0':
            raise RuntimeError('Proxy check failed')
    finally:
        if containers:
            subprocess.run(['docker', 'rm', '-f', *containers], check=True, stdout=subprocess.DEVNULL)


if __name__ == '__main__':
    if sys.argv[1:] == ['--isolated'] and Path('/.dockerenv').exists():
        isolated_check()
    elif not sys.argv[1:]:
        docker_check()
    else:
        raise SystemExit('Run check_proxy.py without arguments')
