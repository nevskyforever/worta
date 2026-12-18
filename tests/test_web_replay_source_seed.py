"""Private encrypted Note source seed against disposable PostgreSQL16 and real Chromium."""
from __future__ import annotations

from sqlalchemy.orm import Session

from backend.app.cloud.models import EncryptedObject, SyncDevice
from test_cloud_auth import cloud_client, create_user, migrated_database


def _assert_private_history(engine, marker: bytes):
    with Session(engine) as session:
        devices = session.query(SyncDevice).all()
        encrypted = session.query(EncryptedObject).all()
        assert devices and encrypted, 'Expected published history for the reader checks'
        for device in devices:
            assert device.last_ack_sequence == 0
            assert device.note_ordinary_reader_version == 0
        for row in encrypted:
            assert marker not in row.ciphertext


def test_browser_replay_source_seed_real_api_postgresql(cloud_client, browser_scenario):
    client, engine = cloud_client
    create_user(engine, username='SourceSeed', email='sourceseed@example.test')
    evidence = browser_scenario('browser-replay-source-seed-acceptance.mjs', client)
    assert evidence['sourceRows'] == 2 and evidence['events'] == 104
    assert evidence['readerWrites'] == 0
    print(f"Encrypted source seed: {evidence['scenarios']} Chromium scenarios; two real sources; zero reader writes")
    _assert_private_history(engine, b'PRIVATE_SEED_CONTENT_')


def test_browser_replay_initial_notes_real_api_postgresql(cloud_client, browser_scenario):
    client, engine = cloud_client
    create_user(engine, username='InitialNotes', email='initialnotes@example.test')
    evidence = browser_scenario('browser-replay-initial-notes-acceptance.mjs', client)
    assert evidence['noteProofs'] == 3 and evidence['structuralProofs'] == 4
    assert evidence['readerWrites'] == 0
    print(f"Initial Legacy Note replay: {evidence['scenarios']} Chromium scenarios; zero reader writes")
    _assert_private_history(engine, b'PRIVATE_SEED_CONTENT_')


def test_browser_replay_note_updates_real_api_postgresql(cloud_client, browser_scenario):
    client, engine = cloud_client
    create_user(engine, username='NoteUpdates', email='noteupdates@example.test')
    for suffix in ('WrongParent', 'RevisionGap', 'Fork'):
        create_user(engine, username=f'NoteUpdates{suffix}', email=f'noteupdates{suffix.lower()}@example.test')
    evidence = browser_scenario('browser-replay-note-updates-acceptance.mjs', client)
    assert evidence['noteProofs'] == 7 and evidence['readerWrites'] == 0
    print(f"Post-initial Legacy Note replay: {evidence['scenarios']} Chromium scenarios; zero reader writes")
    _assert_private_history(engine, b'PRIVATE_SEED_UPDATED_CONTENT_')


def test_browser_replay_note_deletion_real_api_postgresql(cloud_client, browser_scenario):
    client, engine = cloud_client
    create_user(engine, username='NoteDeletion', email='notedeletion@example.test')
    for kind in ('wrong_parent', 'revision_gap', 'unknown_note', 'repeat'):
        suffix = kind.replace('_', '')
        create_user(engine, username=f'NoteDelete{suffix}', email=f'notedelete{suffix}@example.test')
    for suffix in ('WrongParent', 'RevisionGap', 'Fork'):
        create_user(engine, username=f'NoteUpdates{suffix}', email=f'notedeletion{suffix.lower()}@example.test')
    evidence = browser_scenario('browser-replay-note-deletion-acceptance.mjs', client)
    assert evidence['noteProofs'] == 9 and evidence['tombstones'] == 2
    assert evidence['readerWrites'] == 0
    print(f"Legacy Note deletion replay: {evidence['scenarios']} Chromium scenarios; two tombstones; zero reader writes")
    _assert_private_history(engine, b'PRIVATE_SEED_BAD_CONTENT_')
