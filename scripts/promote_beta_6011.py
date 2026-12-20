"""Promote verified 6.0.11 binaries to installed beta clients on the release host."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile

VERSION = '6.0.11'
BASE = 'https://worta.ru/app/'
NAMES = {
    'macos_arm': 'nfprogress-mac-arm-6.0.11.zip',
    'macos_intel': 'nfprogress-mac-intel-6.0.11.zip',
    'windows-x86_64': 'nfprogress-windows-x86_64-6.0.11-setup.exe',
}


def digest(path: Path) -> str:
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def promote(root: Path, qualified: list[str]) -> None:
    app = root / 'public_html/app'
    beta = app / 'beta'
    target = beta / VERSION
    files = ['update_manifest.json', 'latest.json']
    if beta.is_symlink() or target.is_symlink() or len(qualified) != 5:
        raise ValueError('Invalid beta channel or digest count')
    names = [*NAMES.values(), *files]
    for name, expected in zip(names, qualified):
        path = app / name
        if path.is_symlink() or not path.stat().st_size or digest(path) != expected:
            raise ValueError('Unverified release file: ' + name)
    mac, windows = [json.loads((app / name).read_bytes()) for name in files]
    if any(m['version'] != VERSION for m in (mac, windows)) or not mac['notes'].startswith('Обновление 6.0\n\n') or mac['notes'] != windows['notes']:
        raise ValueError('Unexpected stable release')
    result = dict(version=VERSION, notes=mac['notes'])
    for index, (platform, name) in enumerate(NAMES.items()):
        if platform == 'windows-x86_64':
            entry = windows['platforms'][platform]
            if not entry['signature'] or entry['signature'] != (app / (name + '.sig')).read_text().strip():
                raise ValueError('Unexpected Windows signature')
        else:
            entry = mac[platform]
            if (entry['version'], entry['size'], entry['sha256']) != (VERSION, (app / name).stat().st_size, qualified[index]):
                raise ValueError('Unexpected Mac artifact')
            result[platform] = entry
        if entry['url'] != BASE + name:
            raise ValueError('Unexpected stable URL')
        entry['url'] = BASE + 'beta/' + VERSION + '/' + name
    paths = [beta / name for name in files]
    old = [p.read_bytes() for p in paths]
    updated = [json.dumps(m, ensure_ascii=False).encode() for m in (result, windows)]
    for path, previous, new in zip(paths, old, updated):
        if path.is_symlink() or (previous != new and json.loads(previous)['version'] != '6.0.9'):
            raise ValueError('Unexpected beta channel state')
    with tempfile.TemporaryDirectory(dir=root) as work:
        stage = Path(work)
        if not target.exists():
            packages = stage / 'packages'
            packages.mkdir()
            packages.chmod(0o755)
            for name in NAMES.values():
                shutil.copyfile(app / name, packages / name)
                (packages / name).chmod(0o644)
            packages.rename(target)
        for name, expected in zip(NAMES.values(), qualified):
            if (target / name).is_symlink() or digest(target / name) != expected:
                raise ValueError('Beta copy mismatch')
        for path, previous, new in zip(paths, old, updated):
            if previous == new:
                continue
            backup = root / ('.before-6011-' + path.name)
            if not backup.exists():
                with backup.open('xb') as stream:
                    stream.write(previous)
            if backup.read_bytes() != previous or path.read_bytes() != previous:
                raise ValueError('Concurrent channel change')
            temp = stage / path.name
            temp.write_bytes(new)
            temp.chmod(0o644)
            os.replace(temp, path)


if __name__ == '__main__':
    promote(Path('/home/n/nevskyfore/worta'), sys.argv[1:])
