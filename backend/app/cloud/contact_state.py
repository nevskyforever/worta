"""Private, server-encrypted folder labels and outgoing copies for the single owner."""
from __future__ import annotations

import json
import os
import re
import secrets
import stat
from contextlib import contextmanager, suppress
from datetime import datetime, timezone

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import HTTPException


MAILBOX = 'contact@worta.ru'
KEY_CHECK = 'key-check.v1'


def _unavailable() -> HTTPException:
    return HTTPException(503, detail={'code': 'contact_mail_unconfigured'})


def private_file(path: str, *, directory: int | None = None) -> bytes:
    if not hasattr(os, 'O_NOFOLLOW') or (directory is None and not os.path.isabs(path)):
        raise _unavailable()
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(fd)
        private = directory is not None
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) not in ((0o600,) if private else (0o400, 0o600))
                or (info.st_uid != os.geteuid() and (private or info.st_uid != 0))
                or info.st_size > (65536 if private else 1026)):
            raise _unavailable()
        return stream.read(info.st_size)


class ContactState:
    def __init__(self, directory: int, key: bytes, validity: str):
        self.directory = directory
        self.cipher = AESGCM(key)
        self.prefix = f'v{validity}-u'

    @staticmethod
    def _aad(name: str) -> bytes:
        return f'worta/mail/v1/{MAILBOX}/INBOX/{name}'.encode('ascii')

    def _load(self, name: str) -> dict | None:
        try:
            data = private_file(name, directory=self.directory)
        except FileNotFoundError:
            return None
        return json.loads(self.cipher.decrypt(data[:12], data[12:], self._aad(name)))

    def _save(self, name: str, value: dict) -> None:
        nonce = secrets.token_bytes(12)
        body = json.dumps(value, ensure_ascii=False).encode()
        data = nonce + self.cipher.encrypt(nonce, body, self._aad(name))
        if len(data) > 65536:
            raise _unavailable()
        temporary = '.pending-' + secrets.token_hex(16)
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                     0o600, dir_fd=self.directory)
        try:
            with os.fdopen(fd, 'wb') as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, name, src_dir_fd=self.directory, dst_dir_fd=self.directory)
            os.fsync(self.directory)
        finally:
            with suppress(FileNotFoundError):
                os.unlink(temporary, dir_fd=self.directory)

    def check_key(self, write: bool) -> None:
        check = self._load(KEY_CHECK)
        if check is None:
            if os.listdir(self.directory):
                raise _unavailable()
            if write:
                self._save(KEY_CHECK, {'version': 1})
        elif check != {'version': 1}:
            raise _unavailable()

    def get(self, uid: str) -> dict:
        return self._load(self.prefix + uid + '.state') or {'replies': []}

    def labels(self, uids: set[str]) -> dict[str, dict]:
        pattern = re.compile(self.prefix + r'([1-9][0-9]{0,9})\.state')
        labels = {}
        for name in os.listdir(self.directory):
            match = pattern.fullmatch(name)
            if match and match[1] in uids:
                flags = self.get(match[1])
                labels[match[1]] = {**flags, 'replies': bool(flags['replies'])}
        return labels

    def change(self, uid: str, action: str) -> dict:
        flags = self.get(uid)
        if action == 'read':
            flags['read'] = True
        else:
            flags['folder'] = 'inbox' if action == 'restore' else action
        self._save(self.prefix + uid + '.state', flags)
        return flags

    def reserve(self, uid: str, marker: str) -> None:
        flags = self.get(uid)
        if flags.get('folder', 'inbox') != 'inbox':
            raise HTTPException(409, detail={'code': 'contact_mail_changed'})
        if marker in flags['replies'] or self._load(f'{self.prefix}{uid}-{marker}.reply') is not None:
            raise HTTPException(409, detail={'code': 'contact_mail_reply_duplicate'})
        name = f'{self.prefix}{uid}-{marker}.attempt'
        try:
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                         0o600, dir_fd=self.directory)
        except FileExistsError:
            raise HTTPException(409, detail={'code': 'contact_mail_reply_duplicate'}) from None
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(self.directory)

    def record(self, uid: str, marker: str, text: str) -> None:
        flags = self.get(uid)
        flags['replies'].append(marker)
        # If the second write fails, the UI can still distinguish sent from unsent.
        self._save(self.prefix + uid + '.state', flags)
        self._save(f'{self.prefix}{uid}-{marker}.reply',
                   {'text': text, 'date': datetime.now(timezone.utc).isoformat()})

    def copies(self, uid: str, flags: dict) -> list[dict]:
        replies = []
        for marker in flags['replies']:
            copy = self._load(f'{self.prefix}{uid}-{marker}.reply')
            if copy is not None:
                replies.append(copy)
        return replies


@contextmanager
def contact_state(validity: str, *, write: bool = False):
    path = os.environ.get('WORTA_CONTACT_STATE_DIR', '')
    key_path = os.environ.get('WORTA_CONTACT_KEY_FILE', '')
    if not path or not key_path:
        if write:
            raise _unavailable()
        yield None
        return
    if not os.path.isabs(path) or not hasattr(os, 'O_NOFOLLOW'):
        raise _unavailable()
    try:
        import fcntl  # The backend uses one local POSIX filesystem across its workers.
        key = private_file(key_path)
        if len(key) != 32 or os.path.samefile(key_path, os.environ.get('WORTA_CONTACT_PASSWORD_FILE', '')):
            raise _unavailable()
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
                raise _unavailable()
            fcntl.flock(fd, fcntl.LOCK_EX if write else fcntl.LOCK_SH)
            state = ContactState(fd, key, validity)
            state.check_key(write)
            yield state
        finally:
            os.close(fd)
    except (OSError, InvalidTag, ValueError):
        raise _unavailable() from None
