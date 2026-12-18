"""Real Imported Metadata owner, replay migration and Chromium restart against disposable PostgreSQL16."""
from __future__ import annotations

from sqlalchemy.orm import Session

from backend.app.cloud.models import EncryptedObject, SyncDevice, SyncEvent
from test_cloud_auth import cloud_client, create_user, migrated_database


def test_browser_replay_metadata_owner_real_api_postgresql(cloud_client, browser_scenario):
    client, engine = cloud_client
    for username in ['Metadata', 'MetadataOther', 'MetaSelf', *('Meta' + kind for kind in ('corrupt', 'descriptor', 'bootstrap', 'account', 'device', 'missing', 'conflict', 'delete', 'cover', 'generation', 'mixed'))]:
        create_user(engine, username=username, email=f'{username.lower()}@example.test')
    evidence = browser_scenario('browser-replay-metadata-acceptance.mjs', client)
    assert evidence['scenarios'] == 47 and evidence['ownerProofs'] == 102 and evidence['readerWrites'] == 0
    print(f"Metadata replay: {evidence['scenarios']} Chromium scenarios; {evidence['ownerProofs']} real owner proofs; zero reader writes")
    with Session(engine) as session:
        devices = session.query(SyncDevice).filter(SyncDevice.device_id.in_(evidence['identities'])).all()
        assert len(devices) == len(evidence['identities'])
        for device in devices:
            assert device.last_ack_sequence == 0
            assert device.reader_transport_version == (3 if str(device.device_id) == evidence['selfEchoDevice'] else 2)
            assert not device.compression_id1
            assert device.note_ordinary_reader_version == 0
            assert device.note_resolution_reader_version == 0
        assert session.query(SyncEvent).count() == 123
        assert session.query(EncryptedObject).count() == 123
        for row in session.query(EncryptedObject):
            assert b'PRIVATE_METADATA_' not in row.ciphertext
