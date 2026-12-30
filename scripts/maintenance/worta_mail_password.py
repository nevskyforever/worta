#!/usr/bin/python3 -IB
"""Check or update the configured worta contact mailbox on the Linux VPS."""

from __future__ import annotations

import getpass
import hmac
import imaplib
import os
from pathlib import Path
import shlex
import ssl
import stat
import subprocess
import sys
import tempfile
import warnings

ACCOUNT = 'contact@worta.ru'
UNIT = 'worta-staging.service'
CONFIG = Path('/etc/systemd/system') / f'{UNIT}.d/contact.conf'


def target() -> tuple[Path, os.stat_result]:
    """Only trust paths specified by root and in use by the running service."""
    import pwd

    pid = subprocess.check_output(
        ['/usr/bin/systemctl', 'show', UNIT, '-p', 'MainPID', '--value'], text=True,
    ).strip()
    if not pid.isdecimal() or int(pid) <= 1:
        raise ValueError
    entries = Path('/proc', pid, 'environ').read_bytes().split(b'\0')
    config = CONFIG.stat()
    if config.st_uid != 0 or config.st_mode & 0o022:
        raise ValueError
    configured = set()
    for line in CONFIG.read_text().splitlines():
        if line.startswith('Environment='):
            configured.update(shlex.split(line.removeprefix('Environment=')))

    def setting(key: str) -> Path:
        entry, = (value for value in entries if value.startswith(key.encode() + b'='))
        if os.fsdecode(entry) not in configured:
            raise ValueError
        return Path(os.fsdecode(entry.split(b'=', 1)[1]))

    path = setting('WORTA_CONTACT_PASSWORD_FILE')
    if (not path.is_relative_to('/opt/worta') or path.resolve(strict=True) != path
            or path.samefile(setting('WORTA_CONTACT_KEY_FILE'))):
        raise ValueError
    for parent in path.parents:
        directory = parent.stat()
        if directory.st_uid != 0 or directory.st_mode & 0o022:
            raise ValueError
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 1026
            or info.st_uid != pwd.getpwnam('worta_stage').pw_uid
            or stat.S_IMODE(info.st_mode) not in (0o400, 0o600) or os.listxattr(path)):
        raise ValueError
    return path, info


def verify(password: bytes) -> bool:
    with imaplib.IMAP4_SSL('imap.spaceweb.ru', 993, ssl_context=ssl.create_default_context(),
                           timeout=8) as client:
        try:
            if client.login(ACCOUNT, password.decode('ascii'))[0] != 'OK':
                return False
        except imaplib.IMAP4.abort:
            raise
        except imaplib.IMAP4.error:
            return False
        return client.select('INBOX', readonly=True)[0] == 'OK'


def replace_password(path: Path, original: os.stat_result, password: bytes) -> None:
    import fcntl

    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.mail-', delete=False) as out:
            pending = Path(out.name)
            try:
                out.write(password + b'\n')
                out.flush()
                os.fchmod(out.fileno(), stat.S_IMODE(original.st_mode))
                os.fchown(out.fileno(), original.st_uid, original.st_gid)
                os.fsync(out.fileno())
                current, info = target()
                if (current != path or not os.path.samestat(info, original)
                        or info.st_ctime_ns != original.st_ctime_ns):
                    raise ValueError
                os.replace(pending, path)
            finally:
                pending.unlink(missing_ok=True)
        os.fsync(directory)
    finally:
        os.close(directory)


def main(argv: list[str]) -> int:
    check = argv == ['--check']
    if argv and not check:
        print('Использование: sudo /usr/local/sbin/worta-mail-password [--check]')
        return 2
    if not check and not sys.stdin.isatty():
        print('Для скрытого ввода пароля нужен интерактивный терминал.')
        return 2
    try:
        path, info = target()
        with path.open('rb') as stream:
            if not os.path.samestat(info, os.fstat(stream.fileno())):
                raise ValueError
            stored = stream.read(1027).removesuffix(b'\n').removesuffix(b'\r')
        password = stored
        if not check:
            with warnings.catch_warnings():
                warnings.simplefilter('error', getpass.GetPassWarning)
                password = getpass.getpass(f'Действующий пароль {ACCOUNT} в SpaceWeb: ').encode('ascii')
            if not password:
                print('Отменено. Пароль не изменён.')
                return 1
        if not (1 <= len(password) <= 1024 and all(32 <= ch <= 126 for ch in password)):
            raise ValueError
        same = hmac.compare_digest(stored, password)
        if not verify(password):
            if same:
                print('SpaceWeb не подтвердил доступ с сохранённым паролем.')
            else:
                print('SpaceWeb не подтвердил доступ. Пароль на сервере не изменён.')
            return 1
        if same:
            print('Доступ к входящим подтверждён. Пароль на сервере не изменён.')
        else:
            replace_password(path, info, password)
            print('Доступ подтверждён. Пароль на сервере обновлён. Обновите вкладку «Почта».')
        return 0
    except (EOFError, getpass.GetPassWarning):
        print('Скрытый ввод недоступен. Пароль не изменён.')
    except KeyboardInterrupt:
        print('Операция прервана. Проверьте результат с помощью --check.')
    except Exception:
        # Never echo exception text from IMAP or system settings.
        print('Не удалось завершить операцию. Проверьте настройки службы и доступ к SpaceWeb.')
    return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
