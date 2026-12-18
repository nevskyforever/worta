"""Bounded ordered Content replay through real FastAPI, PostgreSQL 16 and Chromium."""
from __future__ import annotations

from sqlalchemy.orm import Session

from backend.app.cloud.models import EncryptedObject, SyncDevice
from test_cloud_auth import cloud_client, create_user, migrated_database


def test_bounded_ordered_content_real_server(cloud_client, browser_scenario):
    client, engine = cloud_client
    create_user(engine, username='OrderedContentServer', email='orderedcontent@example.test')
    evidence = browser_scenario('browser-replay-ordered-content-server-acceptance.mjs', client)
    assert evidence['events'] == 107 and evidence['readerWrites'] == 0
    with Session(engine) as session:
        devices = list(session.query(SyncDevice))
        assert len(devices) == 2
        assert all(device.last_ack_sequence == 0 for device in devices)
        assert all(device.note_ordinary_reader_version > 0 for device in devices)
        objects = session.query(EncryptedObject).all()
        assert len(objects) == evidence['events'] + 1
        assert all(b'PRIVATE_CONTENT_UPDATE_BODY' not in row.ciphertext for row in objects)
