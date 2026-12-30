"""One strict JSON request per connection. Only systemd-provided Unix sockets."""
from __future__ import annotations

import asyncio
import json
import os
import socket
import sqlite3
import time
from functools import partial
from http import HTTPStatus
from pathlib import Path

from .store import Rejected, Store, parse_json

REPORT_PATH = '/diagnostics/v1/report'
ORIGINS = frozenset({'https://app.worta.ru', 'tauri://localhost',
                     'http://tauri.localhost', 'https://tauri.localhost'})
SOCKETS = {'report': '/run/worta-diagnostics-report.sock', 'admin': '/run/worta-diagnostics-admin.sock'}


def _headers(raw: bytes) -> tuple[str, str, dict[str, str]]:
    try:
        start, *lines = raw[:-4].decode('ascii').split('\r\n')
        method, path, protocol = start.split(' ')
    except ValueError as exc:
        raise Rejected() from exc
    if protocol != 'HTTP/1.1':
        raise Rejected()
    headers = {}
    for line in lines:
        name, sep, value = line.partition(':')
        key = name.lower()
        if (not sep or not key or key.strip() != key or key in headers
                or key in ('transfer-encoding', 'content-encoding', 'expect', 'authorization',
                           'cookie', 'forwarded', 'x-forwarded-for', 'x-real-ip', 'referer')):
            raise Rejected()
        headers[key] = value.strip()
    return method, path, headers


async def _payload(reader: asyncio.StreamReader, headers: dict[str, str], limit: int) -> dict:
    if headers.get('content-type', '').partition(';')[0].strip().lower() != 'application/json':
        raise Rejected(415)
    length = headers.get('content-length', '')
    if not length.isdecimal():
        raise Rejected(411)
    size = int(length)
    if size > limit:
        raise Rejected(413)
    return parse_json(await reader.readexactly(size))


class Collector:
    def __init__(self, store: Store) -> None:
        self.store = store
        self.available = {'report': 8, 'admin': 1}
        self.tokens = 10.0
        self.last = time.monotonic()

    def _limit(self) -> None:
        # Global bucket, no network addresses, identifiers or per-client state.
        now = time.monotonic()
        self.tokens = min(10, self.tokens + (now - self.last) * 2)
        self.last = now
        if self.tokens < 1:
            raise Rejected(429)
        self.tokens -= 1

    async def dispatch(self, channel: str, reader: asyncio.StreamReader) -> tuple[int, dict | None, str]:
        method, path, headers = _headers(await reader.readuntil(b'\r\n\r\n'))
        if channel == 'report' and path == REPORT_PATH:
            origin = headers.get('origin', '')
            if origin and origin not in ORIGINS:
                raise Rejected(403)
            if method == 'OPTIONS' and origin and headers.get('access-control-request-method') == 'POST':
                return 204, None, origin
            if method == 'POST':
                self._limit()
                self.store.report(await _payload(reader, headers, 1024))
                return 204, None, origin
        elif channel == 'admin':
            if (method, path) == ('GET', '/summary'):
                return 200, self.store.summary(), ''
            if (method, path) == ('POST', '/statuses'):
                return 200, self.store.statuses(await _payload(reader, headers, 512 * 1024)), ''
        raise Rejected(404)

    async def serve(self, channel: str, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        if not self.available[channel]:
            writer.close()
            return
        self.available[channel] -= 1
        try:
            try:
                status, result, origin = await asyncio.wait_for(self.dispatch(channel, reader), 1)
            except Rejected as exc:
                status, result, origin = exc.status, {}, ''
            except (asyncio.LimitOverrunError, asyncio.IncompleteReadError, ValueError):
                status, result, origin = 400, {}, ''
            except (OSError, sqlite3.Error):
                status, result, origin = 503, {}, ''
            body = b'' if result is None else json.dumps(result, separators=(',', ':')).encode('ascii')
            cors = (f'Access-Control-Allow-Origin: {origin}\r\nVary: Origin\r\n'
                    'Access-Control-Allow-Methods: POST\r\nAccess-Control-Allow-Headers: Content-Type\r\n'
                    if origin else '')
            content = (f'Content-Type: application/json\r\nContent-Length: {len(body)}\r\n'
                       if result is not None else '')
            writer.write((f'HTTP/1.1 {status} {HTTPStatus(status).phrase}\r\n'
                          f'{cors}{content}Cache-Control: no-store\r\nConnection: close\r\n\r\n').encode())
            writer.write(body)
            await asyncio.wait_for(writer.drain(), 1)
        except OSError:
            # The peer disconnected. Do not retry or log request metadata.
            return
        finally:
            writer.close()
            self.available[channel] += 1


def activated_sockets() -> dict[str, socket.socket]:
    names = os.environ.get('LISTEN_FDNAMES', '').split(':')
    if (os.environ.get('LISTEN_PID') != str(os.getpid()) or os.environ.get('LISTEN_FDS') != '2'
            or set(names) != set(SOCKETS) or len(names) != 2):
        raise RuntimeError('Both diagnostics sockets must be provided by systemd')
    sockets = {}
    for fd, name in enumerate(names, 3):
        sock = socket.socket(fileno=fd)
        if sock.family != socket.AF_UNIX or sock.getsockname() != SOCKETS[name]:
            raise RuntimeError('Unexpected diagnostics socket')
        sockets[name] = sock
    return sockets


async def run() -> None:
    sockets = activated_sockets()
    store = Store(Path('/var/lib/worta-diagnostics/errors.sqlite3'),
                  Path(__file__).with_name('reportCatalog.json').read_bytes(),
                  Path('/etc/worta-diagnostics/versions').read_text(encoding='ascii').split())
    try:
        app = Collector(store)
        for channel, sock in sockets.items():
            await asyncio.start_unix_server(partial(app.serve, channel), sock=sock, backlog=12, limit=4096)
        while True:
            # Expire old data even when there are no reports or admin requests.
            try:
                store.rotate()
            except (Rejected, sqlite3.Error, OSError):
                # Admission stays closed until rotation succeeds.
                await asyncio.sleep(60)
            else:
                await asyncio.sleep(300)
    finally:
        store.close()


if __name__ == '__main__':
    asyncio.run(run())
