from __future__ import annotations

from pathlib import Path
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select, text
from sqlalchemy.orm import Session

from backend.app import admin_cli
from backend.app.cloud import deleted_blobs
from backend.app.cloud.blob_store import FileSystemBlobStore
from backend.app.cloud.models import EncryptedBlob, User
from backend.app.config import RuntimeConfig
from backend.app.main import create_app
from test_cloud_admin import _admin, _headers as admin_headers
from test_cloud_auth import AUTH_SECRET, _database_url, create_user, login, migrated_database
from test_cloud_encrypted_blobs import BLOB, _headers as cover_headers


@pytest.fixture
def store(tmp_path, monkeypatch):
    root = tmp_path.resolve() / 'blobs'
    root.mkdir(mode=0o700)
    monkeypatch.setenv('NFPROGRESS_CLOUD_BLOB_DIR', str(root))
    monkeypatch.delenv('WORTA_OWNER_USER_ID', raising=False)
    return FileSystemBlobStore(root)


def _run(user_id: UUID, *args: str) -> int:
    return admin_cli.main(['cleanup-deleted-blobs', '--user-id', str(user_id), *args])


def test_admin_delete_then_preview_apply_and_retry(migrated_database, store, tmp_path, monkeypatch, capsys):
    engine = migrated_database
    user_id = create_user(engine)
    owner = _admin(engine, monkeypatch)
    target = store.path_for(user_id, BLOB)
    other = store.path_for(owner, BLOB)
    store.create(owner, BLOB, b'y' * 16)
    app = create_app(RuntimeConfig(data_dir=tmp_path, environment='test', database_url=_database_url(),
                                   auth_secret=AUTH_SECRET, cloud_blob_dir=target.parent.parent))
    with TestClient(app) as client:
        token = login(client).json()['access_token']
        headers = {'Authorization': f'Bearer {token}'}
        assert client.post('/api/v1/cloud/projects/p', headers=headers).status_code == 200
        assert client.put(f'/api/v1/cloud/projects/p/covers/{BLOB}', content=b'x' * 16,
                          headers=cover_headers(token)).status_code == 200
        assert _run(user_id) == _run(user_id, '--apply') == 2
        assert target.read_bytes() == b'x' * 16
        assert client.request('DELETE', f'/api/v1/admin/users/{user_id}', headers=admin_headers(client),
                              json={'confirm_username': 'Arthur'}).status_code == 200
        assert client.get('/api/v1/account/me', headers=headers).status_code == 401
    with Session(engine) as session:
        assert session.get(User, user_id) is None
        assert session.scalar(select(EncryptedBlob).where(EncryptedBlob.user_id == user_id)) is None
    assert str(user_id) not in capsys.readouterr().out
    for mode in ([], ['--dry-run']):
        assert _run(user_id, *mode) == 0
        assert capsys.readouterr().out == 'dry-run candidates=1\n'
        assert target.read_bytes() == b'x' * 16
    assert _run(user_id, '--apply') == 0
    assert capsys.readouterr().out == 'apply deleted=1\n'
    assert not target.parent.exists()
    assert _run(user_id, '--apply') == 0
    assert capsys.readouterr().out == 'apply deleted=0\n'
    assert other.read_bytes() == b'y' * 16


def test_cleanup_rejects_live_account_even_without_blob_metadata(migrated_database, store):
    for status in ('pending', 'blocked', 'active'):
        user_id = create_user(migrated_database, username=status, email=f'{status}@example.test', status=status)
        store.create(user_id, BLOB, b'a' * 16)
        assert _run(user_id, '--apply') == 2
        assert store.path_for(user_id, BLOB).is_file()


def test_cleanup_rejects_unsafe_paths_and_owner(migrated_database, store, monkeypatch):
    user_id = uuid4()
    store.create(user_id, BLOB, b'x' * 16)
    target = store.path_for(user_id, BLOB)
    root = target.parent.parent
    other = uuid4()
    store.path_for(other, BLOB).parent.symlink_to(target.parent, target_is_directory=True)
    assert _run(other, '--apply') == 2
    alias = root.parent / 'alias'
    alias.symlink_to(root.parent, target_is_directory=True)
    monkeypatch.setenv('WORTA_OWNER_USER_ID', str(user_id))
    assert _run(user_id, '--apply') == 2
    monkeypatch.delenv('WORTA_OWNER_USER_ID')
    for unsafe in ('', '/', 'blobs', alias / 'blobs', root / '..' / 'blobs', root / 'missing'):
        monkeypatch.setenv('NFPROGRESS_CLOUD_BLOB_DIR', str(unsafe))
        assert _run(user_id, '--apply') == 2
    assert target.read_bytes() == b'x' * 16


def test_unknown_entries_abort_whole_inventory(migrated_database, store):
    user_id = uuid4()
    store.create(user_id, BLOB, b'x' * 16)
    target = store.path_for(user_id, BLOB)
    another = store.path_for(user_id, uuid4())
    external = target.parent.parent / 'outside'
    external.write_bytes(b'y' * 16)

    def refused(entry: Path):
        assert _run(user_id) == _run(user_id, '--apply') == 2
        assert target.read_bytes() == b'x' * 16
        assert external.read_bytes() == b'y' * 16
        assert entry.exists()
        entry.unlink()

    for name in ('.upload-temp', 'notes.txt', 'wrong.blob', 'A' * 32 + '.blob'):
        entry = target.parent / name
        entry.write_bytes(b'?' * 16)
        refused(entry)
    another.symlink_to(external)
    refused(another)
    another.hardlink_to(external)
    refused(another)
    another.write_bytes(b'short')
    refused(another)
    another.mkdir()
    assert _run(user_id, '--apply') == 2
    assert another.is_dir() and target.exists()


def test_apply_refuses_inflight_upload_and_account_writes(migrated_database, store):
    user_id = uuid4()
    store.create(user_id, BLOB, b'x' * 16)
    for query in ('SELECT 1 FROM encrypted_blobs LIMIT 1', 'LOCK TABLE users IN ROW EXCLUSIVE MODE'):
        with migrated_database.begin() as db:
            db.execute(text(query))
            assert _run(user_id, '--apply') == 2
            assert store.path_for(user_id, BLOB).exists()
    assert _run(user_id, '--apply') == 0


def test_apply_rechecks_files_and_can_resume_after_interruption(migrated_database, store, monkeypatch):
    user_id = uuid4()
    for blob in (BLOB, uuid4()):
        store.create(user_id, blob, b'x' * 16)
    directory = store.path_for(user_id, BLOB).parent
    original = deleted_blobs._file
    checks = 0

    def replace_before_last_check(fd: int, name: str):
        nonlocal checks
        checks += 1
        if checks == 4:
            (directory / name).unlink()
            (directory / name).symlink_to(directory.parent, target_is_directory=True)
        return original(fd, name)

    with monkeypatch.context() as local:
        local.setattr(deleted_blobs, '_file', replace_before_last_check)
        assert _run(user_id, '--apply') == 2
    remaining, = directory.iterdir()
    assert remaining.is_symlink()
    remaining.unlink()
    assert _run(user_id, '--apply') == 0
    assert not directory.exists()


def test_cleanup_requires_exactly_one_canonical_uuid_and_full_apply_flag():
    user_id = uuid4()
    for value in ('../users', user_id.hex, str(UUID(int=0)), 'ALL'):
        assert admin_cli.main(['cleanup-deleted-blobs', '--user-id', value, '--apply']) == 2
    assert _run(user_id, '--user-id', str(user_id), '--apply') == 2
    for args in (['--app'], ['--dry-run', '--apply']):
        with pytest.raises(SystemExit):
            _run(user_id, *args)
    with pytest.raises(SystemExit):
        admin_cli.main(['cleanup-deleted-blobs', '--apply'])
