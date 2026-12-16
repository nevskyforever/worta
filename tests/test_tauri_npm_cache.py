import os
from pathlib import Path
import subprocess
import sys

import pytest


SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/maintenance/tauri_npm_cache.py'


@pytest.fixture
def npm_cache(tmp_path, monkeypatch):
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    monkeypatch.setenv('PATH', f'{bin_dir}{os.pathsep}{os.environ["PATH"]}')
    monkeypatch.setenv('WORTA_BUILD_CACHE_DIR', str(tmp_path.resolve() / 'cache'))
    monkeypatch.setenv('INSTALL_LOG', str(tmp_path / 'installs'))
    node = bin_dir / 'node'
    node.write_text('#!/bin/sh\necho darwin/arm64/v24\n')
    node.chmod(0o755)
    npm = bin_dir / 'npm'
    npm.write_text("""#!/bin/sh
set -eu
if [ "$1" = --version ]; then echo 11; exit 0; fi
test "$1" = ci
mkdir node_modules
cat package-lock.json >> "$INSTALL_LOG"
cat package-lock.json > node_modules/.package-lock.json
""")
    npm.chmod(0o755)

    def frontend(name, version='v1'):
        path = tmp_path / name / 'frontend'
        path.mkdir(parents=True)
        (path / 'package.json').write_text('{}')
        (path / 'package-lock.json').write_text(version + '\n')
        return path

    return frontend


def test_worktrees_share_one_install_with_private_files(npm_cache, tmp_path):
    first, second = npm_cache('first'), npm_cache('second')
    command = [sys.executable, SCRIPT, '--if-missing']
    processes = [subprocess.Popen([*command, path]) for path in (first, second)]
    for process in processes:
        assert process.wait(timeout=15) == 0
    lock = 'node_modules/.package-lock.json'
    (first / lock).write_text('local')
    subprocess.run([*command, first], check=True)
    assert (first / lock).read_text() == 'local'
    assert (second / lock).read_text() == 'v1\n'
    assert (tmp_path / 'cache/tauri-npm/install' / lock).read_text() == 'v1\n'
    assert (tmp_path / 'installs').read_text() == 'v1\n'

    # A release still gets a fresh install for changed manifests.
    (second / 'package-lock.json').write_text('v2\n')
    subprocess.run([sys.executable, SCRIPT, second], check=True)
    assert (second / lock).read_text() == 'v2\n'
    assert (first / lock).read_text() == 'local'
    assert (tmp_path / 'installs').read_text() == 'v1\nv2\n'


def test_failed_clone_leaves_no_partial_install(npm_cache, tmp_path):
    path = npm_cache('worktree')
    cp = tmp_path / 'bin/cp'
    cp.write_text('#!/bin/sh\nmkdir "$3"\nexit 1\n')
    cp.chmod(0o755)
    result = subprocess.run([sys.executable, SCRIPT, '--if-missing', path], capture_output=True)
    assert result.returncode != 0
    assert (tmp_path / 'installs').read_text() == 'v1\n'
    assert not (path / 'node_modules').exists()
    assert not list(path.glob('.worta-npm-*'))
