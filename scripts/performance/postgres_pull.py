"""Run from the repo root: python3 -m scripts.performance.postgres_pull.

Each run starts its own disposable PostgreSQL 16. No existing data or DSN is used.
"""
from __future__ import annotations

import hashlib
import json
import os
import random
import secrets
import statistics
import subprocess
import sys
import tempfile
import time
import zlib
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import TYPE_CHECKING
from uuid import UUID

from sqlalchemy import event, func, select

if TYPE_CHECKING:
    from backend.app.db import CloudDatabase


@contextmanager
def postgres():
    password = secrets.token_hex(24)
    container = subprocess.check_output(
        ['docker', 'run', '--rm', '-d', '-e', 'POSTGRES_PASSWORD', '-p', '127.0.0.1::5432', 'postgres:16'],
        env={**os.environ, 'POSTGRES_PASSWORD': password}, text=True,
    ).strip()
    try:
        for _ in range(45):
            if subprocess.run(['docker', 'exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'],
                              stdout=subprocess.DEVNULL).returncode == 0:
                break
            time.sleep(1)
        else:
            raise TimeoutError('PostgreSQL startup timed out')
        address = subprocess.check_output(['docker', 'port', container, '5432/tcp'], text=True).strip()
        if not address.startswith('127.0.0.1:') or not address[10:].isdigit():
            raise RuntimeError('Expected a loopback port')
        yield f'postgresql+psycopg://postgres:{password}@{address}/postgres'
    finally:
        subprocess.run(['docker', 'stop', container], check=True, stdout=subprocess.DEVNULL)


def measure(database: CloudDatabase, count: int, size: int) -> dict:
    from backend.app.cloud.models import EncryptedObject, SyncDevice, SyncEvent, SyncUserState, User
    from backend.app.cloud.schemas import (V3EncryptedSyncPullResponse, V3EncryptedSyncPushRequest,
                                           decode_canonical_base64url)
    from backend.app.cloud.services import SyncService
    from backend.app.cloud.sync_v3_router import _v3_pull_items

    user_id, device_id = UUID(int=count), UUID(int=1)
    rng = random.Random(20261216)
    payloads = [rng.randbytes(size) for _ in range(count)]  # Synthetic opaque bytes, never keys.
    with database.open_session() as session, session.begin():
        name = f'bench{count}'
        session.add(User(id=user_id, username=name, username_normalized=name, email=f'{name}@example.test',
                         email_normalized=f'{name}@example.test', password_hash='unused', status='active'))
        session.flush()
        session.add(SyncUserState(user_id=user_id, current_sequence=count, writer_transport_version=3))
        session.add(SyncDevice(
            user_id=user_id, device_id=device_id, reader_transport_version=3,
            note_frame_version=1, note_codec_version=1, note_compression_zero=True,
            note_ordinary_reader_version=1, note_resolution_reader_version=2,
            map_frame_version=1, map_codec_version=1, map_reader_version=1, map_compression_zero=True,
            document_frame_version=1, document_codec_version=1, document_reader_version=1, document_compression_zero=True,
            progress_frame_version=1, progress_codec_version=1, progress_reader_version=1, progress_compression_zero=True,
        ))
        for index in range(1, count + 1):
            session.add(SyncEvent(
                user_id=user_id, event_id=UUID(int=index), device_id=device_id, project_id='project-1',
                entity_id=f'note-{index}', entity_type='note', operation='upsert', revision=1,
                updated_at=datetime(2026, 12, 16, tzinfo=timezone.utc), server_sequence=index,
            ))
        session.flush()
        for index, payload in enumerate(payloads, 1):
            session.add(EncryptedObject(user_id=user_id, event_id=UUID(int=index), crypto_version=1, aad_version=1,
                                        nonce=index.to_bytes(24, 'big'), ciphertext=payload))

    raw_sizes = []

    def observe(_connection, cursor, _statement, _parameters, _context, _many):
        result = cursor.pgresult
        for column in range(result.nfields):
            if result.fname(column) == b'ciphertext':
                raw_sizes.append(sum(len(result.get_value(row, column)) for row in range(result.ntuples)))

    samples = {'pull_ms': [], 'json_ms': [], 'total_ms': [], 'push_validation_ms': []}
    service = SyncService()
    for iteration in range(-4, 15):
        with database.open_session() as session:
            if iteration == -4:
                event.listen(database.engine, 'after_cursor_execute', observe)
            start = time.perf_counter_ns()
            rows, cursor, more, high = service.pull_encrypted_v3(session, user_id, device_id, 0, 200)
            split = time.perf_counter_ns()
            body = V3EncryptedSyncPullResponse(items=_v3_pull_items(rows, user_id),
                                                next_cursor=cursor, has_more=more).model_dump_json()
            end = time.perf_counter_ns()
            if iteration == -4:
                event.remove(database.engine, 'after_cursor_execute', observe)
                pending = json.loads(body)
                for item in pending['items']:
                    del item['event']['server_sequence'], item['event']['device_id']
                push = json.dumps({'protocol_version': 3, 'encrypted_sync_version': 3,
                                   'device_id': str(device_id), 'items': pending['items']}).encode()
            assert cursor == high == count and not more
            assert [obj.ciphertext for _, obj in rows] == payloads
            start_validation = time.perf_counter_ns()
            request = V3EncryptedSyncPushRequest.model_validate_json(push)
            service._validate_encrypted_batch(request.items, transport_version=3)
            decoded = [decode_canonical_base64url(item.object.ciphertext, minimum_length=16)
                       for item in request.items]
            end_validation = time.perf_counter_ns()
            assert decoded == payloads
            del request, decoded
            if iteration >= 0:
                samples['pull_ms'].append(round((split - start) / 1e6, 3))
                samples['json_ms'].append(round((end - split) / 1e6, 3))
                samples['total_ms'].append(round((end - start) / 1e6, 3))
                samples['push_validation_ms'].append(round((end_validation - start_validation) / 1e6, 3))
        del rows
    assert len(raw_sizes) == 1
    with database.open_session() as session:
        stored = session.scalar(select(func.sum(func.pg_column_size(EncryptedObject.ciphertext)))
                                .where(EncryptedObject.user_id == user_id))
    return {'count': count, 'size': size, 'pg_ciphertext_bytes': raw_sizes[0], 'json_bytes': len(body.encode()),
            'pg_column_bytes': stored, 'zlib6_bytes': sum(len(zlib.compress(p, 6)) for p in payloads),
            'sha256': hashlib.sha256(body.encode()).hexdigest(), 'samples': samples,
            'median': {key: statistics.median(values) for key, values in samples.items()}}


if __name__ == '__main__':
    with postgres() as url, tempfile.TemporaryDirectory(prefix='worta-pull-') as profile:
        # Importing backend.app builds its global app. Isolate that first.
        os.environ.update(NFPROGRESS_ENV='test', NFPROGRESS_DATABASE_URL=url, NFPROGRESS_PLATFORM='web',
                          NFPROGRESS_DATA_DIR=profile, NFPROGRESS_CLOUD_BLOB_DIR=f'{profile}/blobs')
        from backend.app.db import CloudDatabase

        subprocess.run([sys.executable, '-m', 'alembic', 'upgrade', 'head'], check=True)
        db = CloudDatabase(url)
        try:
            print(json.dumps([measure(db, 100, 1024), measure(db, 8, 524288)], indent=2))
        finally:
            db.dispose()
