#!/usr/bin/env python3
"""Clone a reusable npm install into private build or development directories."""
import argparse
import fcntl
import hashlib
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tempfile

from build_cache import root


def main(frontend: Path, *, if_missing: bool = False) -> None:
    cache = root() / 'tauri-npm'
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    if cache.resolve() != cache:
        raise ValueError(f'Symlinked cache path: {cache}')
    seed = cache / 'install'
    stamp = seed / 'fingerprint'
    manifests = ('package.json', 'package-lock.json', '.npmrc')
    fingerprint = hashlib.sha256()
    for name in manifests:
        path = frontend / name
        if path.is_file():
            fingerprint.update(name.encode() + b'\0' + hashlib.sha256(path.read_bytes()).digest())
    for command in (['node', '-p', 'process.platform + "/" + process.arch + "/" + process.version'],
                    ['npm', '--version']):
        fingerprint.update(subprocess.check_output(command, cwd=frontend))
    fingerprint.update(os.environ.get('NODE_ENV', '').encode())
    key = fingerprint.hexdigest()

    destination = frontend / 'node_modules'
    with (cache / '.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if destination.is_symlink() or (destination.exists() and not destination.is_dir()):
            raise ValueError(f'Invalid npm destination: {destination}')
        if if_missing and destination.is_dir():
            return
        if seed.is_symlink() or (seed / 'node_modules').is_symlink():
            raise ValueError(f'Symlinked npm installation: {seed}')
        if not (seed / 'node_modules/.package-lock.json').is_file() or not stamp.is_file() or stamp.read_text() != key:
            with tempfile.TemporaryDirectory(prefix='install-', dir=cache) as staging:
                install = Path(staging) / 'install'
                install.mkdir()
                for name in manifests:
                    if (frontend / name).is_file():
                        shutil.copyfile(frontend / name, install / name)
                subprocess.run(['npm', 'ci', '--prefer-offline', '--include=dev', '--include=optional'],
                               cwd=install, check=True)
                for name in manifests:
                    (install / name).unlink(missing_ok=True)
                (install / 'fingerprint').write_text(key)
                if seed.exists():
                    shutil.rmtree(seed)
                install.rename(seed)
        # APFS clones share unchanged blocks. cp falls back to a copy on
        # filesystems or volumes that cannot clone the source.
        flags = '-cRpP' if platform.system() == 'Darwin' else '-RpP'
        # Stage on the destination volume so an interrupted copy is never
        # mistaken for a usable development installation.
        with tempfile.TemporaryDirectory(prefix='.worta-npm-', dir=frontend) as staging:
            modules = Path(staging) / 'node_modules'
            subprocess.run(['cp', flags, str(seed / 'node_modules'), str(modules)], check=True)
            if destination.exists():
                if if_missing:
                    return
                shutil.rmtree(destination)
            modules.rename(destination)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('frontend', type=Path)
    parser.add_argument('--if-missing', action='store_true',
                        help='Keep existing worktree dependencies intact')
    args = parser.parse_args()
    main(args.frontend.resolve(strict=True), if_missing=args.if_missing)
