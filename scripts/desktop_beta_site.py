"""Run over SSH in the worta hosting root. Activate a complete beta atomically."""
import hashlib
import json
from datetime import datetime, timezone
import os
from pathlib import Path
import re
import sys
import tempfile

INSTALLERS = {
    'windows-x64.exe': 'Windows x64',
    'macos-arm64.zip': 'macOS Apple Silicon',
    'macos-intel.zip': 'macOS Intel',
}
PREFIX = 'worta-6.0.0-beta.3-'
HEADING = '<h2 id="beta-downloads">worta 6.0 beta 3</h2>'


PREVIOUS_HEADING = '<h2 id="beta-downloads">worta 6.0 beta 2</h2>'
NOTES = """Обновление 6.0 beta 3

Продолжаем совершенствовать игровой режим и веб-версию worta.

- Обновили оформление шести разделов игрового режима. Добавили иллюстрации предметов, компактные карточки с подробными описаниями, 33 значка наград и новые иконки статусов стрика.
- Добавили интерактивный трёхмерный Кабинет с рабочим столом, коллекцией реликвий и книжным шкафом, который постепенно заполняется завершёнными рукописями с обложками ваших проектов.
- Добавили дневное и ночное освещение, интерактивную лампу и объёмный пейзаж за окном, который меняется при повороте камеры.
- Улучшили управление кабинетом на компьютерах и мобильных устройствах. Теперь комнату можно вращать, приближать и перемещать.
- Ускорили загрузку веб-версии, улучшили кеширование и добавили экран загрузки приложения.
- Исправили отображение стриков проектов и этапов в веб-версии.

Все игровые механики и накопленный прогресс сохранены."""


def render(page: str, release: str) -> str:
    page = page.replace(PREVIOUS_HEADING, HEADING)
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
        '          <p>Запущено бета-тестирование веб-версии и облачной синхронизации по специальным приглашениям.</p>',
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
    files.append(PREFIX + 'windows-x64.exe.sig')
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
    manifests = ['latest.json', 'update_manifest.json']
    paths = [target.parent / name for name in manifests] + [index]
    if action == 'activate':
        if not all((target / name).is_file() for name in files):
            raise ValueError('Missing installer')
        updated = render(current, release)
        base = f'https://worta.ru/app/beta/{release}/{PREFIX}'
        common = dict(version='6.0.3', notes=NOTES)
        windows = dict(common, pub_date=datetime.now(timezone.utc).isoformat(),
                       platforms={'windows-x86_64': {
                           'url': base + 'windows-x64.exe',
                           'signature': (target / files[-1]).read_text().strip(),
                       }})
        if not windows['platforms']['windows-x86_64']['signature']:
            raise ValueError('Missing updater signature')
        mac = common.copy()
        for key, suffix in [('macos_arm', 'macos-arm64.zip'), ('macos_intel', 'macos-intel.zip')]:
            path = target / (PREFIX + suffix)
            with path.open('rb') as stream:
                digest = hashlib.file_digest(stream, 'sha256').hexdigest()
            mac[key] = dict(version=common['version'], url=base + suffix,
                            sha256=digest, size=path.stat().st_size)
        values = [json.dumps(windows), json.dumps(mac), updated]
        old = [path.read_text() if path.exists() else None for path in paths]
        if old[-1] != current:
            raise ValueError('Concurrent site edit')
        with backup.open('x') as stream:
            json.dump([old, values], stream)
    elif action == 'rollback':
        values, old = json.loads(backup.read_text())
        if any(path.read_text() != value for path, value in zip(paths, old)):
            raise ValueError('Site changed after activation')
    else:
        raise ValueError('Unknown action')
    changed = []
    try:
        for path, previous, value in zip(paths, old, values):
            replace_file(root, path, previous, value)
            changed.append((path, value, previous))
    except Exception:
        for entry in reversed(changed):
            replace_file(root, *entry)
        raise


def replace_file(root: Path, index: Path, current: str | None, updated: str | None) -> None:
    if updated is None:
        if (index.read_text() if index.exists() else None) != current:
            raise ValueError('Concurrent site edit')
        index.unlink()
        return
    with tempfile.NamedTemporaryFile(mode='w', dir=root, delete=False) as stream:
        temp = Path(stream.name)
        stream.write(updated)
    try:
        temp.chmod(0o644)
        if (index.read_text() if index.exists() else None) != current:
            raise ValueError('Concurrent site edit')
        os.replace(temp, index)
    finally:
        temp.unlink(missing_ok=True)


if __name__ == '__main__':
    publish(Path.cwd(), sys.argv[1], sys.argv[2])
