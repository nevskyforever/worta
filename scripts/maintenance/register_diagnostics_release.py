"""Register the exact stable Desktop or Web revision on the diagnostics VPS."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import shlex
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PATHS = ('/etc/worta-diagnostics', '/var/lib/worta-diagnostics', '/opt/worta/diagnostics')
VPS = 'worta-admin@195.208.60.94'


def release_info(revision: str, expected: str | None) -> tuple[str, str]:
    if not re.fullmatch('[a-f0-9]{40}', revision):
        raise ValueError('Expected the full release commit SHA')

    def source(name: str) -> bytes:
        return subprocess.check_output(['git', 'show', f'{revision}:{name}'], cwd=ROOT)

    if expected is None:
        version = json.loads(source('frontend/src-tauri/tauri.conf.json'))['version']
    else:
        # Desktop synchronizes only its build workspace. The committed Web
        # configuration can still carry a different version.
        tool = 'scripts/sync-tauri-versions.mjs'
        subprocess.check_call(['git', 'diff', '--quiet', revision, '--', 'engine.py', tool], cwd=ROOT)
        version = subprocess.check_output(['node', tool, '--version-only'], cwd=ROOT, text=True).strip()
        if version != expected:
            raise ValueError('Desktop archive and committed application versions differ')
    if not isinstance(version, str) or not re.fullmatch(r'(?:0|[1-9][0-9]{0,3})(?:\.(?:0|[1-9][0-9]{0,3})){2}', version):
        raise ValueError('Expected a stable numeric version')
    digest = hashlib.sha256(source('frontend/src/diagnostics/reportCatalog.json')).hexdigest()
    return version, digest


def remote(command: str, payload: bytes = b'') -> str:
    return subprocess.check_output([
        'ssh', '-i', str(Path.home() / '.ssh/worta_vps'), '-o', 'IdentitiesOnly=yes',
        '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ForwardAgent=no',
        '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=10',
        '-o', 'ServerAliveCountMax=3', VPS, command,
    ], input=payload).decode().strip()


def deploy(version: str, digest: str, audit: Path) -> str:
    guard = (HERE / 'vps_disk_guard.py').read_bytes()
    worker = (HERE / 'diagnostics_versions.py').read_bytes()
    paths = ' '.join(PATHS)
    usage = remote(f'sudo -n df -B1 {paths} && sudo -n df -i {paths}')
    (audit / 'df.txt').write_text(usage + '\n')
    devices = remote(f'sudo -n stat -Lc %d {paths}').split()
    if len(devices) != len(PATHS) or not all(device.isdecimal() for device in devices):
        raise RuntimeError('Cannot identify diagnostics filesystems')
    baselines = {}
    try:
        for device, path in zip(devices, PATHS):
            if device in baselines:
                continue
            command = f'sudo -n python3 - --path {path}'
            baseline = remote(command + ' before --peak-mib 64 --peak-inodes 128 '
                              '--growth-mib 16 --growth-inodes 64', guard)
            if str(json.loads(baseline)['device']) != device:
                raise RuntimeError('Diagnostics filesystem changed')
            (audit / f'{device}-before.json').write_text(baseline + '\n')
            baselines[device] = command, baseline
        result = remote(shlex.join(['sudo', '-n', '/usr/bin/python3', '-IB', '-', version, digest]), worker)
        if result not in ('added', 'unchanged', 'reloaded'):
            raise RuntimeError('Diagnostics activation not confirmed')
        (audit / 'result').write_text(result + '\n')
        return result
    finally:
        failures = []
        for device, (command, baseline) in baselines.items():
            try:
                after = remote(command + ' after --baseline ' + shlex.quote(baseline), guard)
                (audit / f'{device}-after.json').write_text(after + '\n')
                print(f'VPS {device} {after}')
            except (subprocess.CalledProcessError, OSError) as exc:
                failures.append(str(exc))
        if failures:
            raise RuntimeError('VPS disk postflight failed: ' + ', '.join(failures))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--revision', required=True, help='Full SHA of the qualified release')
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument('--version', help='Version of the qualified Desktop archive')
    target.add_argument('--web', action='store_true', help='Read the Web version from the release commit')
    args = parser.parse_args()
    version, digest = release_info(args.revision, args.version)
    state = Path.home() / '.local/state/worta/diagnostics-releases'
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    audit = Path(tempfile.mkdtemp(prefix=f'{version}-', dir=state))
    print(f'Проверка допуска отчётов worta {version} · {audit}', flush=True)
    (audit / 'source').write_text(f'{args.revision}\n{version}\n{digest}\n')
    result = deploy(version, digest, audit)
    print(f'Приём отчётов worta {version} подтверждён ({result}).')


if __name__ == '__main__':
    main()
