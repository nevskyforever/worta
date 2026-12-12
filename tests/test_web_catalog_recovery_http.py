"""Real Web UI opens one encrypted cloud project from the catalog."""
from datetime import datetime, timezone
import json
import os
import socket
import sqlite3
import subprocess
import threading
from pathlib import Path

import uvicorn
import pytest

from test_cloud_auth import ROOT, cloud_client, create_user, login, migrated_database
from test_cloud_c15_headless_cross_runtime import PROJECT_ID, _crypto_bridge, _headers
from test_cloud_c18_authority_cross_runtime import provision, bootstrap, native, publish, sync
from test_cloud_c18_structural_cross_runtime import structural, event, structural_publish, structural_sync
from test_cloud_c18_structural_integration import publish_pending, pull_structure
from test_cloud_c18_content_note_acceptance import content, note, emit, receive
from test_cloud_c18_content_note_gate import capabilities
from test_cloud_c18_document_acceptance import document, emit as emit_documents, support as support_documents
from test_cloud_c18_document_acceptance import heads as document_heads, receive as receive_documents
from nfprogress.core.sqlite.connection import register_remote_apply_authorization_guard


def test_web_catalog_recovery_http(cloud_client, tmp_path):
    client, engine = cloud_client
    user = str(create_user(engine))
    token = login(client).json()["access_token"]
    headers = _headers(token)
    db, identity = provision(tmp_path, "catalog-recovery", user, True)
    document(tmp_path, db, identity, user, 'init')
    with sqlite3.connect(db) as connection:
        register_remote_apply_authorization_guard(connection)
        connection.execute("UPDATE projects SET status='активен' WHERE id=?", (PROJECT_ID,))
        connection.execute("UPDATE projects SET payload_json=json_set(payload_json,'$.stages_enabled',json('true')) WHERE id=?", (PROJECT_ID,))
    stage = json.loads((ROOT / "frontend/src/cloud/__fixtures__/stageCodecV1.json").read_text())["event"]["stage"]
    with sqlite3.connect(db) as connection:
        details = dict(stage, name="Stage S1", work_method="app")
        connection.execute("INSERT INTO stages(id,project_id,name,goal,infinite,unit,status,created_at,payload_json) VALUES(?,?,?,?,?,?,?,?,?)",
            ("S1", PROJECT_ID, details["name"], details["goal"], int(details["infinite"]), details["unit"], details["status"], details["created_at"], json.dumps(details)))
        connection.execute("INSERT INTO stage_order VALUES(?,?,?)", ("S1", PROJECT_ID, 0))
    content(tmp_path, db, identity, user, "create", note_id="native-note", stage_id="S1", content_format="plain")
    assert client.put(f"/api/v1/sync/devices/{identity['device_id']}", headers=headers).status_code == 200
    boot = bootstrap(tmp_path, db, identity, "bootstrap_prepare")["bootstrap_id"]
    assert client.post(f"/api/v1/cloud/projects/{PROJECT_ID}/bootstrap", headers=headers,
        json={"bootstrap_id": boot, "device_id": identity["device_id"]}).status_code == 200
    captured = bootstrap(tmp_path, db, identity, "bootstrap_prepare_capture", bootstrap_id=boot, remote_high_water=0)
    assert captured["record"]["initial_event_count"] == 0
    assert captured["event_ids"] == []
    assert client.post(f"/api/v1/cloud/projects/{PROJECT_ID}/bootstrap/complete", headers=headers,
        json={"bootstrap_id": boot, "device_id": identity["device_id"], "initial_event_count": 0, "initial_max_server_sequence": 0}).status_code == 200
    bootstrap(tmp_path, db, identity, "bootstrap_confirm_active", bootstrap_id=boot, remote_high_water=0)
    assert client.post("/api/v2/sync/encrypted/cutover", headers=headers, json={"expected_cutover_epoch": 0}).status_code == 200
    assert client.post("/api/v3/sync/encrypted/reader-ready", headers=headers,
        json={"device_id": identity["device_id"], "reader_transport_version": 3}).status_code == 204
    assert client.post("/api/v3/sync/encrypted/cutover", headers=headers, json={"expected_cutover_epoch": 1}).status_code == 200
    amk = list(os.urandom(32))
    native(tmp_path, db, identity, user, "begin")
    publish(client, tmp_path, token, db, identity, user, amk)
    assert sync(client, tmp_path, token, db, identity, user, amk)["view"]["state"] == "active"

    structural(tmp_path, db, identity, user, "begin")
    assert len(publish_pending(client, tmp_path, token, db, identity, user, amk)) == 1
    pull_structure(client, tmp_path, token, db, identity, user, amk)
    assert len(publish_pending(client, tmp_path, token, db, identity, user, amk)) == 1
    pull_structure(client, tmp_path, token, db, identity, user, amk)
    pull_structure(client, tmp_path, token, db, identity, user, amk)

    content(tmp_path, db, identity, user, "begin")
    pending = content(tmp_path, db, identity, user, "pending")
    assert len(pending) == 1
    item = pending[0]
    sealed = _crypto_bridge(tmp_path, {"action": "content_note_seal", "frame": item["frame"], "amk": amk})
    header = json.loads(bytes(item["frame"][20:]))["event"]["header"]
    wire = {key: header[key] for key in ("event_id", "project_id", "entity_id", "revision", "updated_at")}
    wire.update(entity_type="note", operation="event", deleted_at=None)
    response = client.post("/api/v3/sync/encrypted/push", headers=headers, json={
        "protocol_version": 3, "encrypted_sync_version": 3, "device_id": identity["device_id"],
        "items": [{"event": wire, "object": sealed["object"]}],
    })
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "content_note_readers_not_ready"
    response = client.put("/api/v3/sync/encrypted/note-reader-capabilities", headers=headers,
        json=capabilities(identity["device_id"]))
    assert response.status_code == 204, response.text
    response = client.post("/api/v3/sync/encrypted/push", headers=headers, json={
        "protocol_version": 3, "encrypted_sync_version": 3, "device_id": identity["device_id"],
        "items": [{"event": wire, "object": sealed["object"]}],
    })
    assert response.status_code == 200, response.text
    sequence = response.json()["results"][0]["server_sequence"]
    content(tmp_path, db, identity, user, "seal", event_id=item["event_id"], frame=item["frame"], envelope=sealed["object"])
    content(tmp_path, db, identity, user, "receipt", event_id=item["event_id"], server_sequence=sequence, duplicate=False)
    receive(client, tmp_path, token, db, identity, user, amk)
    with sqlite3.connect(db) as connection:
        expected_content = json.loads(connection.execute("SELECT payload_json FROM notes WHERE id='native-note'").fetchone()[0])["content"]

    from test_cloud_c18_map_gate import map_capabilities
    assert client.put('/api/v3/sync/encrypted/map-reader-capabilities', headers=headers,
                      json=map_capabilities(identity['device_id'])).status_code == 204
    support_documents(client, headers, identity['device_id'])
    manuscript = 'Formatted manuscript from Desktop'
    text_node = {'type': 'text', 'text': manuscript, 'marks': [{'type': 'bold'},
        {'type': 'link', 'attrs': {'href': 'https://example.invalid/private'}}]}
    formatted = {'type': 'doc', 'content': [{'type': 'paragraph', 'content': [text_node]}]}
    saved = document(tmp_path, db, identity, user, 'save', stage_id='S1', content=formatted)
    assert 'error' not in saved, saved
    document(tmp_path, db, identity, user, 'begin')
    assert len(emit_documents(client, tmp_path, token, db, identity, user, amk)) == 1

    browser_project = {
        "projectId": PROJECT_ID,
        "sequence": sequence,
        "expectedContent": expected_content,
        "contentFormat": "plain",
        "stageId": "S1",
        "stages": ["S1"],
        "expectedProjectName": "Cross-runtime project",
    }
    run_browser(client, tmp_path, {**browser_project, "amk": amk, "manuscript": manuscript})

    assert receive_documents(client, tmp_path, token, db, identity, user, amk) == ['applied']
    updated_manuscript = 'Updated formatted manuscript from Desktop'
    text_node['text'] = updated_manuscript
    updated = document(tmp_path, db, identity, user, 'save', stage_id='S1', content=formatted,
        expected=document_heads(tmp_path, db, identity, user, saved['document_id']))
    assert 'error' not in updated, updated
    document(tmp_path, db, identity, user, 'begin')
    assert len(emit_documents(client, tmp_path, token, db, identity, user, amk)) == 1
    run_browser(client, tmp_path, {**browser_project, "manuscript": updated_manuscript, "reload": True})

    # Consume the exact Web ciphertext with the native owners in server order.
    from test_cloud_c18_map_acceptance import maps
    with sqlite3.connect(db) as connection:
        cursor = connection.execute('SELECT pull_cursor FROM cloud_sync_state').fetchone()[0]
    page = client.get('/api/v3/sync/encrypted/pull', headers=headers, params={
        'protocol_version': 3, 'encrypted_sync_version': 3, 'device_id': identity['device_id'], 'since': cursor,
    }).json()
    assert [item['event']['entity_type'] for item in page['items']] == ['document'] * 4 + ['map'] * 2 + ['stage', 'stage_order', 'stage', 'note', 'note']
    for item in page['items'][:6]:
        row = dict(item['event'])
        kind = row['entity_type']
        opened = _crypto_bridge(tmp_path, dict(action=kind + '_open', canonical_user_id=user, amk=amk, item=item))
        row['source_device_id'] = row.pop('device_id')
        row['envelope'] = item['object']
        row['updated_at'] = datetime.fromisoformat(row['updated_at']).astimezone(timezone.utc).isoformat(timespec='microseconds').replace('+00:00', 'Z')
        command = dict(account_id=identity['local_account_id'], device_id=identity['device_id'], canonical_user_id=user,
                       expected_cursor=cursor, next_cursor=row['server_sequence'], has_more=False, items=[row])
        owner = document if kind == 'document' else maps
        assert owner(tmp_path, db, identity, user, 'receive', command=command, opened=opened) == 'applied'
        cursor = row['server_sequence']
    with sqlite3.connect(db) as connection:
        manuscript = connection.execute('SELECT content_json FROM documents WHERE project_id=? AND stage_id IS NULL', (PROJECT_ID,)).fetchone()
        assert 'Web revision' in manuscript[0]
        stage_document = connection.execute("SELECT content_json FROM documents WHERE project_id=? AND stage_id='S1'", (PROJECT_ID,)).fetchone()
        assert updated_manuscript in stage_document[0] and 'https://example.invalid/private' in stage_document[0]
        mindmap = connection.execute('SELECT snapshot_json FROM cloud_map_projection WHERE project_id=?', (PROJECT_ID,)).fetchone()
        assert json.loads(mindmap[0])['data']['nodeData']['topic'] == 'Web revision'
    pull_structure(client, tmp_path, token, db, identity, user, amk, limit=3)
    receive(client, tmp_path, token, db, identity, user, amk)
    with sqlite3.connect(db) as connection:
        assert connection.execute("SELECT name,goal FROM stages WHERE id != 'S1'").fetchall() == [('Revised stage', 12345)]
        assert any(json.loads(row[0]).get("content") == "Updated note body" for row in connection.execute("SELECT payload_json FROM notes"))


def test_web_created_empty_project_reopens_in_fresh_browser(cloud_client, tmp_path):
    client, engine = cloud_client
    create_user(engine)
    run_browser(client, tmp_path, {"webCreate": True, "expectedProjectName": "Облачный черновик"})


def run_browser(client, tmp_path, fixture):
    fixture_path = tmp_path / "catalog-recovery-browser.json"
    fixture_path.write_text(json.dumps(fixture), encoding="utf-8")
    fixture_path.chmod(0o600)

    api_socket = socket.socket()
    api_socket.bind(("127.0.0.1", 0))
    port = api_socket.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(client.app, lifespan="off", access_log=False, log_level="warning"))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [api_socket]}, daemon=True)
    thread.start()
    try:
        profile_path = tmp_path / "persistent-browser"
        result = subprocess.run(
            ["node", "scripts/browser-catalog-recovery-http.mjs", str(fixture_path), f"http://127.0.0.1:{port}", str(profile_path)],
            cwd=ROOT / "frontend", capture_output=True, text=True, timeout=180)
        assert result.returncode == 0, result.stdout + result.stderr
        assert json.loads(result.stdout.strip().splitlines()[-1])["pass"]
    finally:
        server.should_exit = True
        thread.join(timeout=15)
        api_socket.close()
