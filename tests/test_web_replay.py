"""Real Chromium profile restart and ciphertext receiver against disposable PostgreSQL16."""
from __future__ import annotations

from sqlalchemy.orm import Session

from backend.app.cloud.models import EncryptedObject, SyncDevice, SyncEvent
from test_cloud_auth import cloud_client, create_user, migrated_database


def test_browser_replay_receiver_real_api_postgresql(cloud_client, browser_scenario):
    client, engine = cloud_client
    for username in ('Receiver', 'ReplayGate'):
        create_user(engine, username=username, email=f'{username.lower()}@example.test')
    evidence = browser_scenario('browser-replay-receiver-acceptance.mjs', client, timeout=180)
    assert evidence['scenarios'] == 10 and evidence['readerWrites'] == 0
    with Session(engine) as session:
        devices = session.query(SyncDevice).filter(SyncDevice.device_id.in_(evidence['identities'])).all()
        assert len(devices) == 2
        for device in devices:
            assert device.last_ack_sequence == 0
            assert device.reader_transport_version == 2
            assert not device.compression_id1
            assert device.note_ordinary_reader_version == 0
            assert device.note_resolution_reader_version == 0
        assert session.query(SyncEvent).count() == 103
        assert session.query(EncryptedObject).count() == 103
        for row in session.query(EncryptedObject):
            assert b'PRIVATE_REPLAY_' not in row.ciphertext
