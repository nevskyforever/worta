"""Exercise the macOS launcher with an isolated home and a local stand-in for npm."""

import json
import os
import re
import signal
import sqlite3
import subprocess
import sys
import time
from contextlib import closing
from pathlib import Path

import pytest


pytestmark = pytest.mark.skipif(os.name != 'posix', reason='macOS launcher uses POSIX process groups')
_ROOT = Path(__file__).resolve().parents[1]
_COMMAND = _ROOT / 'Run Tauri Preview.command'
_FAKE_NPM = r"""
import json, os, signal, sqlite3, subprocess, sys, time
from pathlib import Path

home = Path.home()
mode = os.environ['PREVIEW_TEST_MODE']
config = json.loads(Path(sys.argv[-1]).read_text())
data = Path(os.environ['NFPROGRESS_DATA_DIR'])
run = data.parent
support = home / 'Library' / 'Application Support' / config['identifier']
assert support.is_dir()
(support / 'main-window.json').write_text('{}')
db = sqlite3.connect(data / 'nfprogress.db')
document = Path(db.execute('SELECT external_path FROM document_bindings').fetchone()[0])
binding = db.execute('SELECT id FROM document_bindings').fetchone()[0]
db.close()
assert document.is_relative_to(run / 'documents')
assert document.read_bytes() == b'original'
document.write_bytes(b'preview')
(run / 'link').symlink_to(home / 'untouched', target_is_directory=True)
(run / 'documents' / 'read-only').mkdir(mode=0o500)
record = {
    'binding': binding,
    'run': str(run), 'support': str(support), 'config': config, 'mode': run.stat().st_mode & 0o777,
    'args': sys.argv[1:], 'cwd': os.getcwd(), 'leader': os.getpid() == os.getpgrp(),
    'env': {k: os.environ[k] for k in os.environ if k.startswith(('CARGO_', 'NFPROGRESS_', 'VITE_', 'WORTA_', 'TAURI_'))},
}
(home / 'record.json').write_text(json.dumps(record))
if mode == 'error':
    sys.exit(37)
if mode == 'child':
    code = "import time,sys; from pathlib import Path; time.sleep(.5); assert all(Path(p).is_dir() for p in sys.argv[1:]); (Path.home() / 'child-finished').touch()"
    subprocess.Popen([sys.executable, '-c', code, str(data), str(support)])
if mode == 'signal':
    def stopped(*_):
        assert data.is_dir() and support.is_dir()
        (home / 'stopped').touch()
        sys.exit(0)
    signal.signal(signal.SIGTERM, stopped)
    (home / 'ready').touch()
    time.sleep(8)
if mode == 'swap-run':
    run.rename(home / 'moved')
    run.symlink_to(home / 'untouched', target_is_directory=True)
if mode == 'swap-support':
    support.rename(home / 'moved')
    support.mkdir()
    (support / 'replacement').touch()
"""


@pytest.fixture
def home(tmp_path: Path) -> Path:
    directory = tmp_path.resolve() / 'Тест worta'
    profile = directory / 'Documents' / 'nfprogress'
    (profile / 'test-runs' / 'worta-existing').mkdir(parents=True)
    (directory / 'Library' / 'Application Support' / 'app.nfprogress.tracker').mkdir(parents=True)
    (directory / 'untouched').mkdir()
    (directory / 'untouched' / 'keep').touch()
    document = directory / 'original.docx'
    document.write_bytes(b'original')
    with closing(sqlite3.connect(profile / 'nfprogress.db')) as db, db:
        for table in ('document_bindings', 'project_bindings', 'projects', 'stages'):
            db.execute(f'CREATE TABLE {table}(id TEXT PRIMARY KEY, payload_json TEXT, external_path TEXT)')
        db.execute("INSERT INTO document_bindings VALUES('one', '{}', ?)", (str(document),))
    binaries = directory / 'bin'
    binaries.mkdir()
    (binaries / 'python3.13').symlink_to(sys.executable)
    (binaries / 'npm').write_text('#!/bin/bash\nexec python3.13 "$HOME/npm.py" "$@"\n')
    (binaries / 'npm').chmod(0o700)
    (directory / 'npm.py').write_text(_FAKE_NPM)
    return directory


def _start(home: Path, mode: str) -> subprocess.Popen:
    env = {
        'HOME': str(home), 'PATH': f'{home / "bin"}:/usr/bin:/bin', 'PYTHONDONTWRITEBYTECODE': '1',
        'PREVIEW_TEST_MODE': mode, 'VITE_DESKTOP_CLOUD': '1', 'VITE_WORTA_ERROR_REPORTS': '1',
        'NFPROGRESS_UPDATER_ENABLED': '1', 'WORTA_DESKTOP_STAGING': '1', 'TAURI_CONFIG': 'stale',
        'NFPROGRESS_DATA_DIR': str(home / 'untouched'), 'CARGO_TARGET_DIR': 'stale',
    }
    return subprocess.Popen([str(_COMMAND)], env=env, cwd=home, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True)


def _finish(process: subprocess.Popen, code: int) -> str:
    stdout, stderr = process.communicate(timeout=15)
    assert process.returncode == code, (stdout, stderr)
    return stdout + stderr


def _assert_clean(home: Path, *, has_profile: bool = False) -> None:
    runs = home / 'Documents' / 'nfprogress' / 'test-runs'
    support = home / 'Library' / 'Application Support'
    assert list(runs.iterdir()) == [runs / 'worta-existing']
    expected = {support / 'app.nfprogress.tracker'}
    if has_profile:
        expected.add(support / 'nfprogress')
    assert set(support.iterdir()) == expected
    assert (home / 'untouched' / 'keep').is_file()
    assert (home / 'original.docx').read_bytes() == b'original'


@pytest.mark.parametrize('keep_legacy', [True, False])
def test_preview_uses_migrated_profile_even_with_old_documents_copy(home: Path, keep_legacy: bool) -> None:
    legacy = home / 'Documents' / 'nfprogress' / 'nfprogress.db'
    stable = home / 'Library' / 'Application Support' / 'nfprogress' / 'stable'
    stable.mkdir(parents=True)
    original = legacy.read_bytes()
    source = legacy.rename(stable / 'nfprogress.db')
    if keep_legacy:
        legacy.write_bytes(original)
    with closing(sqlite3.connect(source)) as db, db:
        db.execute("UPDATE document_bindings SET id='current'")
    migrated = source.read_bytes()
    _finish(_start(home, 'success'), 0)
    assert json.loads((home / 'record.json').read_text())['binding'] == 'current'
    assert source.read_bytes() == migrated
    assert (legacy.read_bytes() if legacy.exists() else None) == (original if keep_legacy else None)
    _assert_clean(home, has_profile=True)


def test_preview_uses_documents_before_stable_migration_even_if_beta_exists(home: Path) -> None:
    beta = home / 'Library' / 'Application Support' / 'nfprogress' / 'beta-6'
    beta.mkdir(parents=True)
    (beta / 'nfprogress.db').write_bytes(b'unrelated beta')
    _finish(_start(home, 'success'), 0)
    assert json.loads((home / 'record.json').read_text())['binding'] == 'one'
    assert not (beta.parent / 'stable').exists()
    _assert_clean(home, has_profile=True)


@pytest.mark.parametrize('invalid', ['missing-db', 'empty-db', 'db-link', 'profile-link', 'file'])
def test_invalid_stable_profile_never_falls_back_to_documents(home: Path, invalid: str) -> None:
    legacy = home / 'Documents' / 'nfprogress' / 'nfprogress.db'
    original = legacy.read_bytes()
    stable = home / 'Library' / 'Application Support' / 'nfprogress' / 'stable'
    stable.parent.mkdir()
    if invalid == 'profile-link':
        stable.symlink_to(legacy.parent, target_is_directory=True)
    elif invalid == 'file':
        stable.touch()
    else:
        stable.mkdir()
        if invalid == 'empty-db':
            (stable / 'nfprogress.db').touch()
        elif invalid == 'db-link':
            (stable / 'nfprogress.db').symlink_to(legacy)
    _finish(_start(home, 'success'), 1)
    assert not (home / 'record.json').exists()
    assert legacy.read_bytes() == original
    _assert_clean(home, has_profile=True)


def test_fresh_isolated_profile_on_each_launch(home: Path) -> None:
    source = home / 'Documents' / 'nfprogress' / 'nfprogress.db'
    original = source.read_bytes()
    runs = set()
    for _ in range(2):
        output = _finish(_start(home, 'success'), 0)
        record = json.loads((home / 'record.json').read_text())
        run = Path(record['run'])
        runs.add(run)
        assert run.parent == source.parent / 'test-runs'
        assert re.fullmatch(r'worta-\d{8}-\d{6}-[a-f0-9]+', run.name)
        assert str(run / 'data') in output
        assert record['mode'] == 0o700 and record['leader']
        assert record['cwd'] == str(_ROOT / 'frontend')
        assert record['args'] == ['run', 'tauri:dev', '--', '--no-watch', '--config', str(run / 'tauri.test.json')]
        assert record['env'] == {
            'NFPROGRESS_DATA_DIR': str(run / 'data'), 'NFPROGRESS_BUILD_PROFILE': 'test',
            'VITE_DESKTOP_CLOUD': '0', 'VITE_WORTA_ERROR_REPORTS': '0', 'VITE_API_BASE_URL': '',
            'CARGO_TARGET_DIR': str(_ROOT / 'frontend' / 'src-tauri' / 'target'),
            'CARGO_INCREMENTAL': '0', 'CARGO_PROFILE_DEV_DEBUG': '0',
        }
        config = record['config']
        label = run.name.split('-')[-1]
        assert config['identifier'] == 'app.nfprogress.tracker.test.run' + label
        assert all(w['incognito'] and label in w['title'] for w in config['app']['windows'])
        port = int(config['build']['devUrl'].split(':')[-1])
        assert 0 < port < 65536
        assert config['build']['devUrl'] == f'http://127.0.0.1:{port}'
        assert config['build']['beforeDevCommand'].endswith(f'--host 127.0.0.1 --strictPort --port {port}')
        csp = config['app']['security']['csp']
        assert f'ws://127.0.0.1:{port}' in csp and 'localhost:5173' not in csp
        assert source.read_bytes() == original
        _assert_clean(home)
    assert len(runs) == 2


def test_waits_for_descendant_after_npm_exits(home: Path) -> None:
    _finish(_start(home, 'child'), 0)
    assert (home / 'child-finished').is_file()
    _assert_clean(home)


@pytest.mark.parametrize('signum', [signal.SIGINT, signal.SIGHUP, signal.SIGTERM])
def test_signal_stops_group_before_cleanup(home: Path, signum: int) -> None:
    process = _start(home, 'signal')
    deadline = time.monotonic() + 5
    while not (home / 'ready').exists() and process.poll() is None and time.monotonic() < deadline:
        time.sleep(0.02)
    process.send_signal(signum)
    _finish(process, 128 + signum)
    assert (home / 'stopped').is_file()
    _assert_clean(home)


def test_failed_copy_and_failed_launch_remove_only_the_new_directories(home: Path) -> None:
    document = home / 'original.docx'
    document.unlink()
    output = _finish(_start(home, 'missing'), 1)
    assert str(document) not in output
    assert not (home / 'record.json').exists()
    document.write_bytes(b'original')
    _assert_clean(home)
    _finish(_start(home, 'error'), 37)
    _assert_clean(home)


@pytest.mark.parametrize('mode', ['swap-run', 'swap-support'])
def test_replaced_directory_is_never_removed(home: Path, mode: str) -> None:
    _finish(_start(home, mode), 1)
    record = json.loads((home / 'record.json').read_text())
    run, support = Path(record['run']), Path(record['support'])
    assert (home / 'untouched' / 'keep').is_file()
    if mode == 'swap-run':
        assert run.is_symlink() and (home / 'moved' / 'data' / 'nfprogress.db').is_file()
        assert not support.exists()
    else:
        assert not run.exists()
        assert (support / 'replacement').is_file()
        assert (home / 'moved' / 'main-window.json').is_file()
