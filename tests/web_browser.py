"""Loopback services for isolated Playwright tests."""

from __future__ import annotations

import json
import socket
import subprocess
import threading
import time
from contextlib import contextmanager, nullcontext
from pathlib import Path

import uvicorn

FRONTEND = Path(__file__).resolve().parents[1] / 'frontend'


@contextmanager
def vite_server(directory: Path):
    # Let the OS choose the port on the actual listener. Allocating a free
    # port in Python and releasing it before Node starts races parallel tests.
    ready = directory / 'port'
    command = ['node', 'scripts/serve-test-harness.mjs', str(ready)]
    with (directory / 'vite.log').open('w+') as log, subprocess.Popen(
        command, cwd=FRONTEND, stdin=subprocess.PIPE, stdout=log, stderr=log,
    ) as vite:
        try:
            deadline = time.monotonic() + 30
            while vite.poll() is None and time.monotonic() < deadline:
                if ready.exists() and (port := ready.read_text()).isdigit():
                    yield f'http://127.0.0.1:{port}'
                    return
                time.sleep(.05)
            log.seek(0)
            raise AssertionError(f'Vite did not start: {log.read()[-2000:]}')
        finally:
            vite.stdin.close()
            try:
                vite.wait(timeout=10)
            except subprocess.TimeoutExpired:
                vite.kill()
                raise


@contextmanager
def api_server(client):
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        url = f'http://127.0.0.1:{listener.getsockname()[1]}'
        config = uvicorn.Config(client.app, lifespan='off', access_log=False, log_level='warning')
        server = uvicorn.Server(config)
        thread = threading.Thread(target=server.run, kwargs={'sockets': [listener]}, daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 15
            while not server.started:
                if not thread.is_alive() or time.monotonic() >= deadline:
                    raise AssertionError('Isolated API did not start')
                time.sleep(.02)
            yield url
        finally:
            server.should_exit = True
            thread.join(timeout=15)
            assert not thread.is_alive(), 'Isolated API did not stop'


def run_scenario(origin: str, script: str, client=None, *, timeout: int = 300) -> dict:
    with api_server(client) if client is not None else nullcontext() as backend:
        command = ['node', f'scripts/{script}', origin]
        if backend:
            command.append(backend)
        result = subprocess.run(command, cwd=FRONTEND, capture_output=True, text=True, timeout=timeout)
        assert result.returncode == 0, result.stdout + result.stderr
        evidence = json.loads(result.stdout.strip().splitlines()[-1])
        assert evidence['pass'] is True, script
        return evidence
