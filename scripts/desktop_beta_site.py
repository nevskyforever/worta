"""Run over SSH in the worta hosting root. Activate a complete beta atomically."""
import hashlib
import os
from pathlib import Path
import re
import sys
import tempfile

INSTALLERS = {
    'windows-x64.exe': 'Windows x64',
    'macos-arm64.dmg': 'macOS Apple Silicon',
    'macos-intel.dmg': 'macOS Intel',
}
PREFIX = 'worta-6.0.0-beta.1-'
HEADING = '<h2 id="beta-downloads">worta 6.0 beta 1</h2>'


def render(page: str, release: str) -> str:
    if page.count(HEADING) != 1:
        raise ValueError('Missing or ambiguous beta heading')
    start = page.index(HEADING) + len(HEADING)
    before, after = page[:start], page[start:]
    grid = '<div class="download-grid" role="group" aria-labelledby="beta-downloads">'
    end = after.index('</div>', after.index(grid))
    if after[:end].count('Скачать для ') != 3 or '</section>' in after[:end]:
        raise ValueError('Unexpected beta download layout')
    buttons = [
        f'          <a class="button button-primary" href="/app/beta/{release}/{PREFIX}{suffix}" download>Скачать для {platform}</a>'
        for suffix, platform in INSTALLERS.items()
    ]
    return before + '\n' + '\n'.join([
        '          <p>Установщики доступны всем. Для облачной синхронизации нужен аккаунт по приглашению.</p>',
        '        </div>', '        ' + grid, *buttons, '        ',
    ]) + after[end:]


def publish(root: Path, release: str, action: str) -> None:
    if not re.fullmatch(r'[0-9a-f]{40}-[0-9]+-[0-9]+', release):
        raise ValueError('Invalid release')
    stage = root / ('.beta-' + release)
    site = root / 'public_html'
    index = site / 'index.html'
    target = site / 'app' / 'beta' / release
    backup = root / ('.index-before-' + release)
    files = [PREFIX + suffix for suffix in INSTALLERS]
    if action == 'cleanup':
        if stage.is_dir() and not stage.is_symlink():
            for name in files:
                for suffix in ('', '.part'):
                    (stage / (name + suffix)).unlink(missing_ok=True)
            stage.rmdir()
        return
    if action == 'prepare':
        if stage.is_symlink() or sorted(p.name for p in stage.iterdir()) != sorted(files):
            raise ValueError('Incomplete beta upload')
        render(index.read_text(), release)
        for name in files:
            path = stage / name
            if path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size <= 256 * 1024**2:
                raise ValueError('Invalid installer')
            with path.open('rb') as stream:
                digest = hashlib.file_digest(stream, 'sha256').hexdigest()
            print(digest, name)
            path.chmod(0o644)
        target.parent.mkdir(exist_ok=True)
        stage.chmod(0o755)
        stage.rename(target)
        return
    current = index.read_text()
    if action == 'activate':
        if not all((target / name).is_file() for name in files):
            raise ValueError('Missing installer')
        updated = render(current, release)
        with backup.open('x') as stream:
            stream.write(current)
    elif action == 'rollback':
        updated = backup.read_text()
        if current != render(updated, release):
            raise ValueError('Site changed after activation')
    else:
        raise ValueError('Unknown action')
    with tempfile.NamedTemporaryFile(mode='w', dir=root, delete=False) as stream:
        temp = Path(stream.name)
        stream.write(updated)
    try:
        temp.chmod(0o644)
        if index.read_text() != current:
            raise ValueError('Concurrent site edit')
        os.replace(temp, index)
    finally:
        temp.unlink(missing_ok=True)


if __name__ == '__main__':
    publish(Path.cwd(), sys.argv[1], sys.argv[2])
