#!/usr/bin/env python3
"""Standard Cargo target cache runner and conservative size/cleanup report.

Release targets remain worktree-local to preserve Tauri bundle provenance.
Cargo registry and npm cache retain their standard, already shared locations.
"""
import argparse
import hashlib
import fcntl
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import time
import sys
import uuid


def root():
    if os.environ.get('WORTA_BUILD_CACHE_DIR'):
        path = Path(os.environ['WORTA_BUILD_CACHE_DIR']).expanduser()
        if not path.is_absolute() or path.resolve() != path:
            raise ValueError('WORTA_BUILD_CACHE_DIR must be an absolute path without symlinks')
        return path
    return Path.home() / 'Library/Caches/worta/build' if os.uname().sysname == 'Darwin' else Path.home() / '.cache/worta/build'


def cargo_root():
    """Use a locally enrolled macOS volume only while it is actually mounted."""
    local = root()
    if os.environ.get('WORTA_BUILD_CACHE_DIR') or sys.platform != 'darwin':
        return local
    configured = subprocess.run(['git', 'config', '--local', '--get', 'worta.cargoCacheVolume'],
                                text=True, capture_output=True)
    if configured.returncode:
        return local
    try:
        volume = str(uuid.UUID(configured.stdout.strip())).upper()
        info = plistlib.loads(subprocess.check_output(
            ['/usr/sbin/diskutil', 'info', '-plist', volume], stderr=subprocess.DEVNULL))
        mount = Path(info.get('MountPoint', ''))
        # Only use a pre-created directory. Never create a missing mount point.
        cache = mount / 'worta-build-cache'
        if (info.get('VolumeUUID') == volume and info.get('WritableVolume')
                and mount.parent == Path('/Volumes') and mount.is_mount()
                and cache.is_dir() and cache.resolve() == cache
                and cache.stat().st_dev == mount.stat().st_dev and os.access(cache, os.W_OK | os.X_OK)):
            return cache
    except (ValueError, OSError, subprocess.CalledProcessError, plistlib.InvalidFileException):
        pass
    print(f'Configured Cargo volume unavailable, using {local}', file=sys.stderr)
    return local


def usage(path):
    return int(subprocess.check_output(['du', '-sk', str(path)], text=True).split()[0]) * 1024 if path.exists() else 0


def contains_protected_files(path):
    if __package__:
        from .clean_generated import fail_scan, protected_name, protected_profile
    else:
        from clean_generated import fail_scan, protected_name, protected_profile
    return protected_profile(path) is not None or any(
        protected_name(name) for _, dirs, files in os.walk(path, onerror=fail_scan)
        for name in dirs + files)


def host_target():
    version = subprocess.check_output(['rustc', '-vV'], text=True)
    return next((line[6:] for line in version.splitlines() if line.startswith('host: ')), '')


def target_path(base, target):
    if not re.fullmatch(r'[a-zA-Z0-9_-]+', target):
        raise ValueError('Invalid Rust target')
    return base / 'targets' / target


def locked(base, target, *, wait=False):
    if base == root():
        base.mkdir(parents=True, exist_ok=True)
    locks = base / 'locks'
    locks.mkdir(exist_ok=True)
    lock_path = locks / (target + '.lock')
    if locks.resolve() != locks or lock_path.is_symlink():
        raise ValueError('Symlinked lock refused')
    handle = lock_path.open('a')
    try:
        fcntl.flock(handle, fcntl.LOCK_EX if wait else fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        raise
    return handle


def managed(path):
    marker = path / '.worta-cache'
    return (re.fullmatch(r'[a-zA-Z0-9_-]+', path.name) and path.resolve() == path
            and not marker.is_symlink() and marker.is_file())


def managed_targets(base):
    parent = base / 'targets'
    if parent.resolve() != parent:
        raise ValueError('Symlinked targets parent refused')
    for path in sorted(parent.glob('*')):
        if not path.is_dir() and not path.is_symlink():
            continue  # Finder may leave .DS_Store beside the targets.
        if not managed(path):
            print('REFUSED', path, file=sys.stderr)
            continue
        yield path


def trim_idle(base, budget):
    """Keep the most recently used idle targets within the per-volume budget."""
    with locked(base, 'trim', wait=True):
        sizes = []
        for path in managed_targets(base):
            try:
                with locked(base, path.name):
                    if managed(path):
                        sizes.append(((path / '.worta-cache').stat().st_mtime_ns, path, usage(path)))
            except BlockingIOError:
                continue  # Running targets are accounted for when their build exits.
        total = sum(size for _, _, size in sizes)
        for stamp, path, size in sorted(sizes):
            if total <= budget:
                break
            try:
                with locked(base, path.name):
                    if (not managed(path) or (path / '.worta-cache').stat().st_mtime_ns != stamp
                            or contains_protected_files(path)):
                        continue
                    print(f'Removing idle Cargo cache over budget: {path}', file=sys.stderr)
                    shutil.rmtree(path)
                    total -= size
            except BlockingIOError:
                continue
        if total > budget:
            print('Cargo budget exceeded, retained protected or busy targets.', file=sys.stderr)


def run_cached(base, target, command, max_mb):
    key = target.name
    with locked(base, key) as lock:
        parent = base / 'targets'
        if parent.resolve() != parent:
            raise ValueError('Symlinked targets parent refused')
        parent.mkdir(exist_ok=True)
        target.mkdir(exist_ok=True)
        if target.is_symlink() or target.resolve() != target:
            raise ValueError('Symlinked target refused')
        marker = target / '.worta-cache'
        if marker.is_symlink():
            raise ValueError('Symlinked cache marker refused')
        if not marker.is_file() and any(target.iterdir()):
            raise ValueError('Refusing unmanaged Cargo target')
        if marker.is_file() and usage(target) >= max_mb * 1024 * 1024 and not contains_protected_files(target):
            shutil.rmtree(target)
            target.mkdir()
        marker.touch()
        env = dict(os.environ, CARGO_TARGET_DIR=str(target), CARGO_INCREMENTAL='0', WORTA_MANAGED_CACHE='1')
        env.setdefault('CARGO_PROFILE_DEV_DEBUG', '0')
        env.setdefault('CARGO_PROFILE_TEST_DEBUG', '0')
        try:
            return subprocess.call(command, env=env, pass_fds=(lock.fileno(),))
        finally:
            if managed(target) and usage(target) >= max_mb * 1024 * 1024 and not contains_protected_files(target):
                print(f'Removing oversized Cargo cache: {target}', file=sys.stderr)
                shutil.rmtree(target)
            elif managed(target):
                marker.touch()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['run', 'report', 'clean', 'clean-current'])
    parser.add_argument('--target', help='Cache architecture (defaults to the rustc host)')
    parser.add_argument('--days', type=int, default=30)
    parser.add_argument('--apply', action='store_true')
    argv = sys.argv[1:]
    split = argv.index('--') if '--' in argv else len(argv)
    command = argv[split + 1:]
    args = parser.parse_args(argv[:split])
    base = cargo_root()
    if base.is_symlink() or base.resolve() != base:
        raise ValueError('Cache root must be a literal path')
    total_mb = int(os.environ.get('WORTA_CARGO_CACHE_MAX_MB', '4096'))
    if total_mb <= 0:
        parser.error('WORTA_CARGO_CACHE_MAX_MB must be a positive integer')
    if args.action in ('run', 'clean-current'):
        max_mb = int(os.environ.get('NFPROGRESS_TAURI_TARGET_MAX_MB', '2048'))
        if max_mb <= 0:
            parser.error('NFPROGRESS_TAURI_TARGET_MAX_MB must be a positive integer')
        if args.target is None:
            args.target = host_target()
        target_path(base, args.target)
        workspace = subprocess.check_output(['git', 'rev-parse', '--show-toplevel'], text=True).strip()
        key = args.target + '-' + os.environ.get('NFPROGRESS_BUILD_PROFILE', 'development') + '-' + hashlib.sha256(str(Path(workspace).resolve()).encode()).hexdigest()[:16]
        target = target_path(base, key)
        if args.action == 'clean-current':
            with locked(base, key):
                if not target.exists() and not target.is_symlink():
                    print('No managed target:', target)
                    return 0
                if not managed(target) or contains_protected_files(target):
                    print('REFUSED', target, file=sys.stderr)
                    return 1
                print('DELETE' if args.apply else 'CLEANABLE', target)
                if args.apply:
                    shutil.rmtree(target)
                return 0
        if command and command[0] == '--':
            command = command[1:]
        if not command:
            parser.error('run requires -- COMMAND')
        trim_idle(base, total_mb * 1024 * 1024)
        try:
            return run_cached(base, target, command, max_mb)
        finally:
            trim_idle(base, total_mb * 1024 * 1024)
    print('Managed Cargo targets:', base, 'idle budget MiB:', total_mb)
    registry = Path(os.environ.get('CARGO_HOME', str(Path.home()/'.cargo'))) / 'registry'
    print('Cargo registry:', registry, 'bytes:', usage(registry))
    npm = subprocess.check_output(['npm', 'config', 'get', 'cache'], text=True).strip()
    print('npm cache:', npm, 'bytes:', usage(Path(npm)))
    print('Shared macOS npm install:', root() / 'tauri-npm', 'bytes:', usage(root() / 'tauri-npm'))
    if base != root():
        print('Local fallback (report only):', root() / 'targets', 'bytes:', usage(root() / 'targets'))
    # Existing release targets are intentionally isolated and report-only here.
    from clean_generated import GENERATED
    repository = Path(subprocess.check_output(['git', 'rev-parse', '--show-toplevel'], text=True).strip())
    for relative in GENERATED:
        local = repository / relative
        if local.is_dir() and local.resolve() == local:
            print('LOCAL; review with clean_generated.py:', local, 'bytes:', usage(local))
    for path in managed_targets(base):
        try:
            with locked(base, path.name):
                if not managed(path):
                    continue
                age = (time.time() - (path / '.worta-cache').stat().st_mtime) / 86400
                protected = contains_protected_files(path)
                stale = age >= max(1, args.days) and not protected
                print('CLEANABLE' if stale else 'KEEP', path, 'bytes:', usage(path), 'age days:', round(age, 1))
                if args.action == 'clean' and args.apply and stale:
                    shutil.rmtree(path)
        except BlockingIOError:
            print('ACTIVE; retained:', path)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
