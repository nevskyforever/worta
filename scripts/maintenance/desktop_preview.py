"""Launch one isolated macOS Desktop preview and clean up after its process group."""

import json
import os
import secrets
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

from .desktop_preview_data import prepare_data


def _profile_directory(path: Path) -> bool:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    if not stat.S_ISDIR(info.st_mode):
        raise RuntimeError('Недопустимый каталог профиля worta.')
    return True


def _source_database(legacy: Path, support: Path) -> Path:
    # As in macos_profile::prepare, an existing stable profile is authoritative.
    # Never substitute an older Documents copy if the current one is damaged.
    stable = support / 'stable'
    if _profile_directory(support) and _profile_directory(stable):
        profile = stable
    elif _profile_directory(legacy):
        profile = legacy
    else:
        raise RuntimeError('Исходная база worta не найдена.')
    source = profile / 'nfprogress.db'
    try:
        info = source.lstat()
    except FileNotFoundError:
        raise RuntimeError('Исходная база worta не найдена.') from None
    if not stat.S_ISREG(info.st_mode) or info.st_size == 0:
        raise RuntimeError('Исходная база worta недоступна.')
    return source


def _configuration(frontend: Path, run: Path, identifier: str, label: str) -> Path:
    config = json.loads((frontend / 'src-tauri' / 'tauri.conf.json').read_text(encoding='utf-8'))
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    host = f'127.0.0.1:{port}'
    windows = config['app']['windows']
    title = f'worta — Тестовая копия · {label}'
    for window in windows:
        window.update(title=title, incognito=True)
    csp = config['app']['security']['csp'].replace('localhost:5173', host)
    overrides = {
        'identifier': identifier,
        'build': {
            'devUrl': f'http://{host}',
            'beforeDevCommand': f'npm run dev -- --host 127.0.0.1 --strictPort --port {port}',
        },
        'app': {'windows': windows, 'security': {'csp': csp}},
    }
    path = run / 'tauri.test.json'
    with path.open('x', encoding='utf-8') as output:
        json.dump(overrides, output, ensure_ascii=False, indent=2)
    print(f'{title} · порт {port}', flush=True)
    return path


def _environment(frontend: Path, data: Path) -> dict[str, str]:
    env = os.environ.copy()
    for key in ('WORTA_DESKTOP_STAGING', 'NFPROGRESS_UPDATER_ENABLED', 'TAURI_CONFIG'):
        env.pop(key, None)
    env.update(
        NFPROGRESS_BUILD_PROFILE='test',
        NFPROGRESS_DATA_DIR=str(data),
        VITE_DESKTOP_CLOUD='0',
        VITE_WORTA_ERROR_REPORTS='0',
        VITE_API_BASE_URL='',
        CARGO_TARGET_DIR=str(frontend / 'src-tauri' / 'target'),
        CARGO_INCREMENTAL='0',
        CARGO_PROFILE_DEV_DEBUG='0',
    )
    return env


def _signal_group(pid: int, signum: int) -> bool:
    try:
        os.killpg(pid, signum)
    except ProcessLookupError:
        return False
    return True


def _remove_owned(path: Path, descriptor: int) -> None:
    # Keep the original directory open until teardown, preventing inode reuse.
    original = os.fstat(descriptor)
    if not os.path.samestat(original, path.lstat()):
        raise RuntimeError('Каталог тестового запуска подменён. Его содержимое оставлено без изменений.')
    # Scrivener packages may include read-only directories copied with their modes.
    for _, _, _, child in os.fwalk('.', dir_fd=descriptor, follow_symlinks=False):
        if not os.fstat(child).st_mode & 0o200:
            os.fchmod(child, 0o700)
    with os.scandir(descriptor) as entries:
        for entry in entries:
            if entry.is_dir(follow_symlinks=False):
                shutil.rmtree(entry.name, dir_fd=descriptor)
            else:
                os.unlink(entry.name, dir_fd=descriptor)
    if not os.path.samestat(original, path.lstat()):
        raise RuntimeError('Каталог тестового запуска изменился во время очистки.')
    path.rmdir()


class _Preview:
    def __init__(self) -> None:
        self.interrupted = 0
        self.process: subprocess.Popen | None = None

    def request_stop(self, signum: int, _frame: object) -> None:
        # Do not interrupt directory creation, Popen or cleanup halfway through.
        self.interrupted = self.interrupted or signum

    @contextmanager
    def directory(self, parent: Path, name: str) -> Iterator[Path]:
        parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if parent.is_symlink():
            raise RuntimeError('Каталог для тестовых данных не должен быть ссылкой.')
        path = parent.resolve(strict=True) / name
        path.mkdir(mode=0o700)
        descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            yield path
        finally:
            try:
                if self.process is not None:
                    raise RuntimeError('Завершение процессов не подтверждено. Тестовые данные сохранены.')
                _remove_owned(path, descriptor)
            finally:
                os.close(descriptor)

    def wait(self) -> int:
        child = self.process
        if child is None:
            raise RuntimeError('Тестовое приложение не запущено.')
        deadline = None
        while True:
            code = child.poll()
            # npm can finish before the app or the Vite server.
            if code is not None and not _signal_group(child.pid, 0):
                self.process = None
                if self.interrupted:
                    return 128 + self.interrupted
                return code if code >= 0 else 128 - code
            if self.interrupted or code not in (None, 0):
                if deadline is None:
                    _signal_group(child.pid, signal.SIGTERM)
                    deadline = time.monotonic() + 5
                elif time.monotonic() >= deadline:
                    _signal_group(child.pid, signal.SIGKILL)
                    deadline = float('inf')
            time.sleep(0.1)

    def launch(self) -> int:
        frontend = Path(__file__).resolve().parents[2] / 'frontend'
        home = Path.home()
        profiles = home / 'Documents' / 'nfprogress'
        support = home / 'Library' / 'Application Support'
        source = _source_database(profiles, support / 'nfprogress')
        label = secrets.token_hex(8)
        name = f'worta-{datetime.now():%Y%m%d-%H%M%S}-{label}'
        identifier = f'app.nfprogress.tracker.test.run{label}'
        with self.directory(profiles / 'test-runs', name) as run:
            prepare_data(source, run)
            data = run / 'data'
            database = data / 'nfprogress.db'
            if not database.is_file() or database.resolve() != database or not database.stat().st_size:
                raise RuntimeError('Тестовая база worta недоступна.')
            with self.directory(support, identifier):
                if self.interrupted:
                    return 128 + self.interrupted
                config = _configuration(frontend, run, identifier, label)
                print(f'Тестовые данные worta — {data}', flush=True)
                print('После закрытия тестовая копия и изменения в ней будут удалены.', flush=True)
                self.process = subprocess.Popen(
                    ['npm', 'run', 'tauri:dev', '--', '--no-watch', '--config', str(config)],
                    cwd=frontend,
                    env=_environment(frontend, data),
                    start_new_session=True,
                )
                return self.wait()


def main() -> int:
    if sys.version_info < (3, 11) or not shutil.rmtree.avoids_symlink_attacks:
        print('Для безопасной очистки тестовых данных нужен Python 3.11 или новее с поддержкой dir_fd.', file=sys.stderr)
        return 1
    preview = _Preview()
    previous = {sig: signal.signal(sig, preview.request_stop)
                for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM)}
    try:
        return preview.launch()
    except RuntimeError as error:
        print(f'worta — {error}', file=sys.stderr)
    except (OSError, ValueError, KeyError, TypeError):
        print('worta — не удалось запустить или очистить тестовую копию.', file=sys.stderr)
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
    return 1


if __name__ == '__main__':
    sys.exit(main())
