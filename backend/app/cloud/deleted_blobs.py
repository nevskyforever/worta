"""Maintenance-only cleanup of one confirmed deletion. No database rows are changed."""
from __future__ import annotations

import os
import re
import stat
from contextlib import ExitStack
from pathlib import Path
from uuid import UUID

from sqlalchemy import Engine, select, text

from .encrypted_blobs_service import MAX_COVER_CIPHERTEXT_BYTES
from .models import EncryptedBlob, User


def _directory(name: str, parent: int | None, handles: ExitStack) -> int:
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    handles.callback(os.close, fd)
    return fd


def _check_owner(info: os.stat_result) -> None:
    if info.st_uid != os.geteuid() or info.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
        raise ValueError('Unsafe ownership or permissions.')


def _file(directory: int, name: str) -> os.stat_result:
    if not re.fullmatch(r'[0-9a-f]{32}\.blob', name):
        raise ValueError('Unexpected entry or upload in progress.')
    info = os.stat(name, dir_fd=directory, follow_symlinks=False)
    _check_owner(info)
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
            or not 16 <= info.st_size <= MAX_COVER_CIPHERTEXT_BYTES):
        raise ValueError('Unexpected file type, link count or size.')
    return info


def _clean_directory(root: Path, user_id: UUID, apply: bool) -> int:
    # Never resolve a symlink, including in an ancestor of the configured root.
    with ExitStack() as handles:
        base = _directory('/', None, handles)
        for part in root.parts[1:]:
            base = _directory(part, base, handles)
        base_info = os.fstat(base)
        _check_owner(base_info)
        try:
            directory = _directory(user_id.hex, base, handles)
        except FileNotFoundError:
            return 0
        original = os.fstat(directory)
        _check_owner(original)
        if original.st_dev != base_info.st_dev:
            raise ValueError('Unexpected mount.')

        # Inspect the entire account before removing anything. No recursion.
        files = {name: _file(directory, name) for name in os.listdir(directory)}
        if not apply:
            return len(files)
        if os.fstat(directory).st_ctime_ns != original.st_ctime_ns:
            raise ValueError('Directory changed during inspection.')

        def verify_directory() -> None:
            current = os.stat(user_id.hex, dir_fd=base, follow_symlinks=False)
            if not os.path.samestat(current, original):
                raise ValueError('Account directory replaced.')

        for name, previous in files.items():
            verify_directory()
            current = _file(directory, name)
            if not os.path.samestat(current, previous) or current.st_ctime_ns != previous.st_ctime_ns:
                raise ValueError('Blob changed during inspection.')
            os.unlink(name, dir_fd=directory)
        verify_directory()
        os.rmdir(user_id.hex, dir_fd=base)  # Only succeeds if still empty.
        return len(files)


def cleanup_deleted_blobs(engine: Engine, root: Path | None, user_id: UUID, *, apply: bool = False) -> int:
    """Run offline as the blob owner against the primary, after matching the deletion log."""
    if (os.name != 'posix' or not root or root.anchor != '/' or len(root.parts) < 2
            or '..' in root.parts or not isinstance(user_id, UUID) or not user_id.int):
        raise ValueError('Invalid blob root, platform or user ID.')
    owner = os.environ.get('WORTA_OWNER_USER_ID')
    if owner and UUID(owner) == user_id:
        raise ValueError('Owner protected.')
    with engine.connect().execution_options(isolation_level='READ COMMITTED') as db, db.begin():
        if not apply:
            db.execute(text('SET TRANSACTION READ ONLY'))
        db.execute(text('SET LOCAL row_security = off'))
        db.execute(text("SET LOCAL statement_timeout = '10s'"))
        if db.scalar(text('SELECT pg_is_in_recovery()')):
            raise ValueError('Primary required.')
        if apply:
            # Prevent account recreation and serialize maintenance. Upload reads
            # encrypted_blobs before creating a file, holding ACCESS SHARE through
            # commit. Refuse even a concurrent reader rather than racing that gap.
            db.execute(text('LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE NOWAIT'))
            db.execute(text('LOCK TABLE encrypted_blobs IN ACCESS EXCLUSIVE MODE NOWAIT'))
        if (db.scalar(select(User.id).where(User.id == user_id))
                or db.scalar(select(EncryptedBlob.user_id).where(EncryptedBlob.user_id == user_id).limit(1))):
            raise ValueError('Account or blob metadata still present.')
        return _clean_directory(root, user_id, apply)
