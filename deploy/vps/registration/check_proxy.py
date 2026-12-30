"""Offline proxy check in an isolated Docker container. Only synthetic requests."""
from __future__ import annotations

import http.client
import json
import socket
import ssl
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


PREFIX = '/api/v1/auth/'
PUBLIC_DOCS = '/api/v1/legal/documents/public'
GET = (PREFIX + 'registration', PREFIX + 'registration/captcha', PUBLIC_DOCS)
POST = {
    PREFIX + 'register': 65536,
    PREFIX + 'email/verification/request': 8192,
    PREFIX + 'email/verify': 8192,
    PREFIX + 'invitations/documents': 65536,
    PREFIX + 'invitations/username': 65536,
    PREFIX + 'invitations/accept': 65536,
}
WEB = 'https://app.worta.ru'
IPV4, IPV6 = '192.0.2.19', '2001:db8::19'
PRIVATE = {
    'Forwarded': 'for=' + IPV4, 'X-Forwarded-For': IPV6, 'X-Real-IP': IPV4,
    'X-Forwarded-Proto': 'http', 'True-Client-IP': IPV4, 'Fastly-Client-IP': IPV6,
    'CF-Connecting-IP': IPV4, 'Client-IP': IPV4, 'Via': IPV4, 'Private-Test': IPV6,
    'Referer': 'https://example.test/PRIVATE', 'Cookie': 'dummy=PRIVATE',
    'Authorization': 'Bearer PRIVATE', 'User-Agent': 'PRIVATE',
}
SITE = """{
	admin off
	skip_install_trust
	auto_https disable_redirects
}
https://app.worta.ru:8443 {
	tls internal
	import Caddyfile.example
	handle /synthetic/gateway-4xx {
		error "test failure" 429
	}
	handle /synthetic/gateway-5xx {
		error "test failure" 503
	}
	handle /api/* {
		reverse_proxy 127.0.0.1:8000
	}
	handle {
		respond 404
	}
}
"""


class Upstream(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return

    def do_GET(self):
        if self.path.startswith('/api/synthetic/'):
            status = int(self.path.split('/')[-1])
            self.send_response(status)
            self.send_header('Retry-After', '60')
            self.end_headers()
            self.wfile.write(b'upstream response')
            return
        size = int(self.headers.get('Content-Length', 0))
        data = self.rfile.read(size)
        if len(data) != size:
            return
        response = json.dumps({
            'path': self.path, 'length': size,
            'headers': {k.lower(): v for k, v in self.headers.items()},
        }).encode()
        self.send_response(200)
        self.send_header('Content-Length', str(len(response)))
        self.end_headers()
        self.wfile.write(response)

    do_POST = do_OPTIONS = do_GET


class LocalTLS(http.client.HTTPSConnection):
    def connect(self) -> None:
        raw = socket.create_connection(('127.0.0.1', 8443), timeout=4)
        self.sock = self._context.wrap_socket(raw, server_hostname='app.worta.ru')


def exercise(context: ssl.SSLContext, upstream: ThreadingHTTPServer) -> None:
    def send(path, method='GET', expected=200, *, headers=None, size=0):
        client = LocalTLS('app.worta.ru', context=context)
        try:
            body = b'{}'.ljust(size) if size else None
            client.request(method, path, body=body, headers=headers if headers is not None else PRIVATE)
            response = client.getresponse()
            data = response.read()
            assert response.status == expected, (method, path, expected, response.status)
            if path.startswith('/api/synthetic/'):
                assert data == b'upstream response' and response.getheader('Retry-After') == '60'
            if expected == 200:
                result = json.loads(data)
                assert (result['path'], result['length']) == (path, size)
                return result['headers']
        finally:
            client.close()

    def check_headers(actual, origin):
        assert actual['host'] == 'app.worta.ru' and actual['x-forwarded-proto'] == 'https'
        assert actual.get('origin', '') == origin
        assert not set(actual).difference({
            'host', 'user-agent', 'content-type', 'content-length', 'origin', 'accept-encoding',
            'access-control-request-headers', 'access-control-request-method', 'x-forwarded-proto',
        }), actual.keys()
        assert all(t not in str(actual) for t in (IPV4, IPV6, 'PRIVATE', '127.0.0.1'))

    for path in (*GET, *POST):
        method = 'GET' if path in GET else 'POST'
        size = POST.get(path, 0)
        headers = dict(PRIVATE, Origin=WEB)
        if size:
            headers['Content-Type'] = 'application/json'
            send(path, method, 413, headers=headers, size=size + 1)
        check_headers(send(path, method, headers=headers, size=size), WEB)
        check_headers(send(path, method, headers={k: v for k, v in headers.items() if k != 'Origin'},
                           size=size), '')
        send(path, method, 403, headers=dict(headers, Origin='https://' + IPV4), size=2 if size else 0)
        send(path + '/', method, 400, headers=headers)
        send(path + '?unexpected=PRIVATE', method, 400, headers=headers)
        send(path.replace('/api/', '/%61pi/'), method, 400, headers=headers)
        send(path.replace('/v1/', '/v1%2F'), method, 400, headers=headers)
    for language in ('ru', 'en', 'de', 'es', 'fr', 'pt_BR'):
        check_headers(send(PUBLIC_DOCS + '?language=' + language), '')
    send(PUBLIC_DOCS + '?language=ru&language=en', expected=400)
    send(PUBLIC_DOCS + '?language=ru%26unexpected%3DPRIVATE', expected=400)
    for origin in ('https://worta.ru', 'https://www.worta.ru'):
        check_headers(send(PREFIX + 'registration', headers=dict(PRIVATE, Origin=origin)), origin)
    for origin in ('http://tauri.localhost', 'tauri://localhost', WEB):
        preflight = {'Origin': origin, 'Access-Control-Request-Method': 'POST',
                     'Access-Control-Request-Headers': 'content-type'}
        headers = send(PREFIX + 'register', 'OPTIONS', headers={**PRIVATE, **preflight})
        check_headers(headers, origin)
        assert all(headers[k.lower()] == v for k, v in preflight.items())
    send(PREFIX + 'register', 'OPTIONS', 403, headers={
        **PRIVATE, 'Origin': WEB, 'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'X-Forwarded-For',
    })
    send(PREFIX + 'register', 'POST', 415, headers={**PRIVATE, 'Content-Type': 'text/plain'}, size=2)
    send(PREFIX + 'register', 'POST', 415,
         headers={**PRIVATE, 'Content-Type': 'application/json', 'Content-Encoding': 'gzip'}, size=2)
    send(PREFIX + 'registration%2fcaptcha', 'GET', 400)
    send('/api/v1/./auth/register', 'POST', 400, headers={'Content-Type': 'application/json'})
    send('/api//v1/auth/registration', 'GET', 400)
    # This route requires the existing authenticated headers. Do not disturb it.
    login = send(PREFIX + 'browser/login', 'POST', headers={**PRIVATE, 'X-Worta-Browser': '1'}, size=2)
    assert login['x-worta-browser'] == '1' and login['cookie'] == PRIVATE['Cookie']
    assert login['authorization'] == PRIVATE['Authorization']
    for status in (400, 401, 403, 404, 429, 500, 503):
        send(f'/api/synthetic/{status}', expected=status)
    send('/synthetic/gateway-4xx', expected=429)
    send('/synthetic/gateway-5xx', expected=503)
    for path in ('/internal/metrics', '/summary', '/statuses', '/diagnostics/v1/report'):
        send(path, expected=404)
    upstream.shutdown()
    upstream.server_close()
    for path in GET:
        send(path, expected=502)
    for path in POST:
        send(path, 'POST', 502, headers={**PRIVATE, 'Content-Type': 'application/json'}, size=2)
    send('/api/unrelated?hidden=PRIVATE', expected=502)


def isolated_check() -> None:
    assert __debug__, 'run without -O'
    Path('Caddyfile').write_text(SITE)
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
                exercise(ssl.create_default_context(cafile=str(ca)), upstream)
            finally:
                proxy.terminate()
                proxy.wait(timeout=5)
    logs = Path('runtime.log').read_text()
    assert 'serving initial configuration' in logs
    assert all(t not in logs for t in (
        '"request":', '"remote_ip":', '"client_ip":', '"headers":',
        PREFIX, PUBLIC_DOCS, '/synthetic/', '/api/unrelated', IPV4, IPV6, 'PRIVATE',
    ))
    print('OK: nine registration endpoints, HTTPS, CORS, body limits and site-wide 4xx/5xx privacy')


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
        for path in (Path(__file__), Path(__file__).with_name('Caddyfile.example')):
            subprocess.run(['docker', 'cp', str(path), f'{test}:/test/'], check=True)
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
