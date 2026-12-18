"""Private encrypted Note source seed against disposable PostgreSQL16 and real Chromium."""
from __future__ import annotations

from sqlalchemy.orm import Session

from backend.app.cloud.models import EncryptedObject, SyncDevice
from test_cloud_auth import cloud_client, create_user, migrated_database


def test_browser_replay_v6_atomic_migration(browser_scenario):
    browser_scenario('browser-replay-v6-migration-acceptance.mjs', timeout=120)


def test_browser_replay_v6_owner_migration_real_api_postgresql(cloud_client, browser_scenario):
    client, engine = cloud_client
    create_user(engine, username='SourceSeed', email='sourceseed@example.test')
    evidence = browser_scenario('browser-replay-v6-owner-migration.mjs', client)
    assert evidence['ownerHeads'] > 0 and evidence['seeds'] > 0 and evidence['inboxProofs'] > 0
    with Session(engine) as session:
        devices = session.query(SyncDevice).all()
        encrypted = session.query(EncryptedObject).all()
        assert devices and encrypted, 'Expected source history before migration checks'
        for device in devices:
            assert device.last_ack_sequence == 0
            assert device.note_ordinary_reader_version == 0
        for row in encrypted:
            assert b'PRIVATE_SEED_CONTENT_' not in row.ciphertext
