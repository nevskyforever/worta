"""Real gate observation; native history stays on the isolated local transport.

This does not qualify server-to-browser encrypted pull or issue capability PUT.
"""
from __future__ import annotations

import json
import subprocess

from sqlalchemy.orm import Session

from backend.app.cloud.models import EncryptedObject, SyncDevice
from test_cloud_auth import ROOT, cloud_client, create_user, migrated_database
from test_web_replay_native_content_conflict import native_content_resolution_history
from web_browser import api_server


def test_reader_gate_observation_real_http_with_native_browser_history(cloud_client, tmp_path):
    client, engine = cloud_client
    user = create_user(engine, username='ReaderQualification', email='qualification@example.test')
    fixture = native_content_resolution_history(tmp_path, str(user))
    # The Node scenario already starts its own Vite server on an isolated port.
    with api_server(client) as backend:
        fixture['backend'] = backend
        path = tmp_path / 'reader-gate-fixture.json'
        with path.open('x', encoding='utf-8') as stream:
            path.chmod(0o600)
            json.dump(fixture, stream)
        result = subprocess.run(['node', 'scripts/browser-replay-resolution-local.mjs', str(path)],
            cwd=ROOT / 'frontend', capture_output=True, text=True, timeout=300)
        assert result.returncode == 0, result.stdout + result.stderr
        evidence = json.loads(result.stdout.strip().splitlines()[-1])
        assert evidence['pass']
        with Session(engine) as session:
            devices = list(session.query(SyncDevice))
            assert len(devices) == 1
            assert all(device.last_ack_sequence == 0 for device in devices)
            assert all(device.note_ordinary_reader_version == 0 and device.note_resolution_reader_version == 0 for device in devices)
            # Native ciphertext is exercised locally; there is no fake server
            # capability or encrypted-feed eligibility in this observation test.
            assert session.query(EncryptedObject).count() == 0
