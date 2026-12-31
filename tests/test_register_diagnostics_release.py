"""Release input and disk-guard checks without network access."""
import hashlib
import json
import subprocess
import sys

import pytest

from scripts.maintenance import register_diagnostics_release as release


REV = 'a' * 40


@pytest.fixture
def checkout(monkeypatch, tmp_path):
    def source(command, cwd, text=False):
        assert cwd == release.ROOT
        if command[0] == 'node':
            assert command == ['node', 'scripts/sync-tauri-versions.mjs', '--version-only'] and text
            return '6.1.1\n'
        assert command[:2] == ['git', 'show']
        return {
            f'{REV}:frontend/src-tauri/tauri.conf.json': b'{"version":"6.0.15"}',
            f'{REV}:frontend/src/diagnostics/reportCatalog.json': b'catalog from commit',
        }[command[2]]

    def check_inputs(command, cwd):
        assert cwd == release.ROOT
        assert command == ['git', 'diff', '--quiet', REV, '--', 'engine.py', 'scripts/sync-tauri-versions.mjs']

    monkeypatch.setattr(subprocess, 'check_call', check_inputs)
    monkeypatch.setattr(subprocess, 'check_output', source)
    monkeypatch.setenv('HOME', str(tmp_path))


@pytest.mark.parametrize('args,version', [(['--web'], '6.0.15'), (['--version', '6.1.1'], '6.1.1')])
def test_registration_uses_only_committed_inputs(checkout, monkeypatch, args, version):
    calls = []
    monkeypatch.setattr(sys, 'argv', ['register', '--revision', REV, *args])
    monkeypatch.setattr(release, 'deploy', lambda v, sha, audit: calls.append((v, sha)) or 'added')
    release.main()
    assert calls == [(version, hashlib.sha256(b'catalog from commit').hexdigest())]


@pytest.mark.parametrize('rev, version', [('HEAD', None), (REV, '6.1.10'), (REV, '6.1.1-beta')])
def test_rejects_mismatched_release_before_connecting(checkout, rev, version):
    with pytest.raises(ValueError):
        release.release_info(rev, version)


@pytest.mark.parametrize('fault', ['none', 'preflight', 'registration', 'postflight'])
def test_registration_guard_on_every_mount_and_after_failure(monkeypatch, tmp_path, fault):
    phases = []

    def remote(command, payload=b''):
        if 'df -B1' in command:
            assert 'df -i' in command
            return 'df'
        if 'stat -Lc' in command:
            return '1\n2\n1'
        if ' before ' in command:
            device = 1 if release.PATHS[0] in command else 2
            phases.append(f'before-{device}')
            if device == 2 and fault == 'preflight':
                raise subprocess.CalledProcessError(1, 'guard')
            return json.dumps({'device': device})
        if ' after ' in command:
            device = 1 if release.PATHS[0] in command else 2
            assert json.dumps({'device': device}) in command
            phases.append(f'after-{device}')
            if device == 1 and fault == 'postflight':
                raise subprocess.CalledProcessError(1, 'guard')
            return '{}'
        assert command.endswith('6.1.1 ' + 'b' * 64)
        assert payload == (release.HERE / 'diagnostics_versions.py').read_bytes()
        assert len(list(tmp_path.glob('*-before.json'))) == 2
        phases.append('activate')
        return 'unverified' if fault == 'registration' else 'unchanged'

    monkeypatch.setattr(release, 'remote', remote)
    if fault == 'none':
        assert release.deploy('6.1.1', 'b' * 64, tmp_path) == 'unchanged'
    else:
        with pytest.raises((subprocess.CalledProcessError, RuntimeError)):
            release.deploy('6.1.1', 'b' * 64, tmp_path)
    if fault == 'preflight':
        assert phases == ['before-1', 'before-2', 'after-1']
    else:
        assert phases == ['before-1', 'before-2', 'activate', 'after-1', 'after-2']
