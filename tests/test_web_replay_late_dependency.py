"""One real protected-reader dependency-order reproduction, without capability writes."""

from sqlalchemy import text

from test_cloud_auth import cloud_client, create_user, migrated_database


def test_stage_waiting_for_later_metadata_preserves_ciphertext_on_restart(cloud_client, browser_scenario):
    client, engine = cloud_client
    create_user(engine, username='LateDependency', email='late@example.test')
    evidence = browser_scenario('browser-replay-late-dependency-acceptance.mjs', client, timeout=120)
    assert evidence['events'] == 3 and evidence['ownerProofs'] == 1
    assert evidence['readerWrites'] == 0 and evidence['projectResultReturned'] is False
    with engine.connect() as connection:
        assert connection.scalar(text('SELECT count(*) FROM sync_events')) == 3
        assert connection.scalar(text('SELECT count(*) FROM encrypted_objects')) == 3
        assert connection.scalar(text('SELECT max(last_ack_sequence) FROM sync_devices')) == 0
        assert connection.scalar(text('SELECT max(note_ordinary_reader_version) FROM sync_devices')) == 0
    print('Late Metadata dependency:', evidence)
