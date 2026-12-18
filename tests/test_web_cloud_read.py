"""Real Vue/Chromium -> FastAPI -> disposable PostgreSQL Metadata read and gates."""
from __future__ import annotations

from sqlalchemy.orm import Session

from backend.app.cloud.models import SyncDevice, SyncEvent, EncryptedObject
from test_cloud_auth import cloud_client, create_user, migrated_database


def test_browser_cloud_metadata_read_real_api_postgresql(cloud_client, browser_scenario):
    client, engine = cloud_client
    for username in ('Valid', 'Corrupt', 'Foreign', 'Dependency', 'Gate'):
        create_user(engine, username=username, email=f'{username.lower()}@example.test')
    evidence = browser_scenario('browser-cloud-read-acceptance.mjs', client, timeout=180)
    assert evidence['scenarios'] == 5 and evidence['readerWrites'] == 0
    with Session(engine) as session:
        devices = session.query(SyncDevice).filter(SyncDevice.device_id.in_(evidence['identities'])).all()
        assert len(devices) == 5
        for device in devices:
            assert device.last_ack_sequence == 0
            assert device.reader_transport_version == 2
            assert not device.compression_id1
            assert device.note_ordinary_reader_version == 0
            assert device.note_resolution_reader_version == 0
        assert session.query(SyncEvent).count() == 10
        for row in session.query(EncryptedObject):
            assert b'PRIVATE_CLOUD_' not in row.ciphertext
