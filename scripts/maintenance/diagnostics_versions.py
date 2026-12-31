"""Remote part of release registration. Run over SSH on the diagnostics VPS."""
from __future__ import annotations

import fcntl
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

VERSION = re.compile(r'(?:0|[1-9][0-9]{0,3})(?:\.(?:0|[1-9][0-9]{0,3})){2}')
UNIT = 'worta-diagnostics.service'
SOCKETS = ('worta-diagnostics-admin.socket', 'worta-diagnostics-report.socket')
DIRECTORY = Path('/etc/worta-diagnostics')


def _restart() -> None:
    subprocess.run(['systemctl', 'restart', UNIT], timeout=45, check=True)


def _ready() -> tuple[int, int]:
    # Type=simple can be active before the collector has read its configuration.
    subprocess.run(['systemctl', 'is-active', '--quiet', UNIT], check=True, timeout=5)
    states = subprocess.check_output(['systemctl', 'is-active', *SOCKETS], timeout=5).split()
    if states != [b'active', b'active']:
        raise RuntimeError('Diagnostics sockets unavailable')
    info = subprocess.check_output(['systemctl', 'show', '-p', 'MainPID',
                                    '-p', 'ExecMainStartTimestampMonotonic', UNIT], timeout=5)
    props = dict(line.split(b'=', 1) for line in info.splitlines())
    pid, started = int(props[b'MainPID']), int(props[b'ExecMainStartTimestampMonotonic'])
    if pid <= 0 or started <= 0:
        raise RuntimeError('No diagnostics process')
    start_ns = time.time_ns() - time.monotonic_ns() + started * 1000
    for attempt in range(3):
        result = subprocess.run(
            ['curl', '-q', '-fs', '--max-time', '3', '--max-filesize', '4194304', '--noproxy', '*',
             '--unix-socket', '/run/worta-diagnostics-admin.sock', 'http://localhost/summary'],
            capture_output=True, timeout=5)
        if result.returncode == 0:
            data = json.loads(result.stdout)
            today = datetime.now(timezone.utc).date()
            if (data.get('schema') == 1 and isinstance(data.get('issues'), list)
                    and data.get('to') == today.isoformat()
                    and data.get('from') == (today - timedelta(days=29)).isoformat()):
                return pid, start_ns
            break
        if attempt < 2:
            time.sleep(0.5)
    raise RuntimeError('Diagnostics summary unavailable')


def _read(path: Path) -> bytes:
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
            or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o644):
        raise ValueError('Unsafe diagnostics version file')
    return path.read_bytes()


def _replace(path: Path, expected: bytes, updated: bytes, directory_fd: int) -> None:
    with tempfile.TemporaryDirectory(prefix='.versions-', dir=path.parent) as temp:
        candidate = Path(temp) / 'versions'
        with candidate.open('xb') as stream:
            stream.write(updated)
            stream.flush()
            os.fchmod(stream.fileno(), 0o644)
            os.fsync(stream.fileno())
        if _read(candidate) != updated or _read(path) != expected:
            raise RuntimeError('Diagnostics versions changed during deployment')
        os.replace(candidate, path)
        os.fsync(directory_fd)


def register(path: Path, version: str) -> str:
    if not VERSION.fullmatch(version):
        raise ValueError('Invalid release version')
    fd = os.open(path.parent, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        # The versions inode changes on each replacement. Lock the stable directory instead.
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        original = _read(path)
        versions = original.decode('ascii').split()
        if not versions or not all(VERSION.fullmatch(v) for v in versions):
            raise ValueError('Invalid installed diagnostics versions')
        pid, started = _ready()
        changed = version not in versions
        if not changed and started >= path.stat().st_ctime_ns:
            return 'unchanged'
        updated = original
        if changed:
            updated += (b'' if original.endswith(b'\n') else b'\n') + version.encode('ascii') + b'\n'
        try:
            if changed:
                _replace(path, original, updated, fd)
            _restart()
            new_pid, new_start = _ready()
            if new_pid == pid or new_start < path.stat().st_ctime_ns or _read(path) != updated:
                raise RuntimeError('Could not confirm diagnostics version activation')
        except BaseException:
            if changed and _read(path) == updated:
                _replace(path, updated, original, fd)
                _restart()
                _ready()
            raise
        return 'added' if changed else 'reloaded'
    finally:
        os.close(fd)


def main() -> None:
    version, catalog_digest = sys.argv[1:]
    for directory in (DIRECTORY, Path('/opt/worta'), Path('/opt/worta/diagnostics')):
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError('Unsafe diagnostics directory')
    import hashlib
    sys.path.insert(0, '/opt/worta')
    from diagnostics.store import VERSION as installed_version, _catalog, check_capacity
    catalog = _read(Path('/opt/worta/diagnostics/reportCatalog.json'))
    _catalog(catalog)
    if hashlib.sha256(catalog).hexdigest() != catalog_digest:
        raise SystemExit('Обновите справочник диагностики до версии из ревизии выпуска.')
    if not installed_version.fullmatch(version):
        raise SystemExit('Приёмник не поддерживает формат версии.')
    check_capacity(Path('/var/lib/worta-diagnostics'))
    print(register(DIRECTORY / 'versions', version))


if __name__ == '__main__':
    main()
