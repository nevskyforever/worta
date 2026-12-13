"""Real Web UI opens one encrypted cloud project from the catalog."""
from datetime import datetime, timedelta, timezone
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


def publish_metadata(client, tmp_path, db, identity, user, token, headers):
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
    return amk


@pytest.mark.parametrize('browser', ['chromium', 'webkit'])
def test_web_edit_desktop_project(cloud_client, tmp_path, monkeypatch, browser):
    monkeypatch.setenv('WORTA_TEST_BROWSER', browser)
    client, engine = cloud_client
    user = str(create_user(engine))
    token = login(client).json()['access_token']
    headers = _headers(token)
    db, identity = provision(tmp_path, 'native-plan', user, True)
    with sqlite3.connect(db) as connection:
        register_remote_apply_authorization_guard(connection)
        connection.execute("UPDATE projects SET status='активен',goal=1234,infinite=0 WHERE id=?", (PROJECT_ID,))
    amk = publish_metadata(client, tmp_path, db, identity, user, token, headers)
    run_browser(client, tmp_path, {'nativePlan': PROJECT_ID, 'amk': amk})
    assert sync(client, tmp_path, token, db, identity, user, amk)['view']['state'] == 'active'
    with sqlite3.connect(db) as connection:
        assert connection.execute("SELECT name,goal FROM projects WHERE id=?", (PROJECT_ID,)).fetchone() == ('Из браузера', 1234)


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
    amk = publish_metadata(client, tmp_path, db, identity, user, token, headers)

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
    assert [item['event']['entity_type'] for item in page['items']] == [
        'document', 'stage', 'stage_order', 'stage', 'document', 'document', 'map', 'map', 'note', 'note', 'note']
    for index, item in enumerate(page['items'][:8]):
        if index == 1:
            pull_structure(client, tmp_path, token, db, identity, user, amk, limit=3)
            cursor = page['items'][3]['event']['server_sequence']
        if 1 <= index <= 3:
            continue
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
        manuscript = connection.execute('SELECT content_json FROM documents WHERE project_id=? AND stage_id=?', (PROJECT_ID, page['items'][1]['event']['entity_id'])).fetchone()
        assert 'Web revision' in manuscript[0]
        stage_document = connection.execute("SELECT content_json FROM documents WHERE project_id=? AND stage_id='S1'", (PROJECT_ID,)).fetchone()
        assert updated_manuscript in stage_document[0] and 'https://example.invalid/private' in stage_document[0]
        mindmap = connection.execute('SELECT snapshot_json FROM cloud_map_projection WHERE project_id=?', (PROJECT_ID,)).fetchone()
        assert json.loads(mindmap[0])['data']['nodeData']['topic'] == 'Web revision'
    receive(client, tmp_path, token, db, identity, user, amk)
    with sqlite3.connect(db) as connection:
        assert connection.execute("SELECT name,goal FROM stages WHERE id != 'S1'").fetchall() == [('Revised stage', 12345)]
        assert any(json.loads(row[0]).get("content") == "Updated note body" for row in connection.execute("SELECT payload_json FROM notes"))

    mixed = tmp_path / 'mixed-account'
    mixed.mkdir()
    run_browser(client, mixed, {'mixedAccount': PROJECT_ID})


def test_web_created_empty_project_reopens_in_fresh_browser(cloud_client, tmp_path):
    client, engine = cloud_client
    create_user(engine)
    run_browser(client, tmp_path, {"webCreate": True, "expectedProjectName": "Облачный черновик"})


@pytest.mark.parametrize("browser", ["chromium", "webkit"])
def test_web_streak_roundtrip(cloud_client, tmp_path, monkeypatch, browser):
    client, engine = cloud_client
    create_user(engine)
    monkeypatch.setenv("WORTA_TEST_BROWSER", browser)
    run_browser(client, tmp_path, {"webCreate": True, "streakRoundtrip": True, "expectedProjectName": "Серия"})


@pytest.mark.parametrize("browser", ["chromium", "webkit"])
def test_web_stage_settings_conflict(cloud_client, tmp_path, monkeypatch, browser):
    client, engine = cloud_client
    create_user(engine)
    monkeypatch.setenv("WORTA_TEST_BROWSER", browser)
    run_browser(client, tmp_path, {"webCreate": True, "stageConflict": True, "expectedProjectName": "Роман"})


@pytest.mark.parametrize("browser", ["chromium", "webkit"])
def test_web_project_settings_conflict(cloud_client, tmp_path, monkeypatch, browser):
    client, engine = cloud_client
    create_user(engine)
    monkeypatch.setenv("WORTA_TEST_BROWSER", browser)
    run_browser(client, tmp_path, {"webCreate": True, "planConflict": True, "expectedProjectName": "Черновик"})


@pytest.mark.parametrize("browser", ["chromium", "webkit"])
def test_web_shop_roundtrip(cloud_client, tmp_path, monkeypatch, browser):
    client, engine = cloud_client
    create_user(engine)
    monkeypatch.setenv("WORTA_TEST_BROWSER", browser)
    run_browser(client, tmp_path, {"webCreate": True, "shopRoundtrip": True, "expectedProjectName": "Магазин"})


@pytest.mark.parametrize("browser", ["chromium", "webkit"])
def test_web_cleared_document_roundtrip(cloud_client, tmp_path, monkeypatch, browser):
    client, engine = cloud_client
    create_user(engine)
    monkeypatch.setenv("WORTA_TEST_BROWSER", browser)
    run_browser(client, tmp_path, {"webCreate": True, "clearDocument": True, "expectedProjectName": "Черновик"})


@pytest.mark.parametrize("browser", ["chromium", "webkit"])
def test_web_progress_roundtrip(cloud_client, tmp_path, monkeypatch, browser):
    from dataclasses import replace
    client, engine = cloud_client
    client.app.state.runtime_config = replace(client.app.state.runtime_config, cloud_blob_dir=tmp_path / 'encrypted-blobs')
    create_user(engine)
    monkeypatch.setenv("WORTA_TEST_BROWSER", browser)
    run_browser(client, tmp_path, {"webCreate": True, "progressRoundtrip": True, "expectedProjectName": "Прогресс"})


@pytest.mark.parametrize("browser", ["chromium", "webkit"])
def test_web_preferences_roundtrip(cloud_client, tmp_path, monkeypatch, browser):
    client, engine = cloud_client
    create_user(engine)
    monkeypatch.setenv("WORTA_TEST_BROWSER", browser)
    run_browser(client, tmp_path, {"webCreate": True, "preferences": True})


@pytest.mark.parametrize("browser", ["chromium", "webkit"])
def test_web_folder_roundtrip(cloud_client, tmp_path, monkeypatch, browser):
    client, engine = cloud_client
    create_user(engine)
    monkeypatch.setenv("WORTA_TEST_BROWSER", browser)
    run_browser(client, tmp_path, {"webCreate": True, "folderRoundtrip": True, "expectedProjectName": "Роман"})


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


@pytest.mark.parametrize('start_in_web', [True, False, 'map', 'catalog', 'growth', 'completion', 'opening'])
def test_web_project_to_desktop(cloud_client, tmp_path, monkeypatch, start_in_web):
    from test_cloud_c18_catalog_integration import native as invoke
    from test_cloud_c18_map_gate import map_capabilities
    client, engine = cloud_client
    user = str(create_user(engine))
    token = login(client).json()['access_token']
    headers = _headers(token)
    db, identity = provision(tmp_path, 'web-import', user, False)
    document(tmp_path, db, identity, user, 'init')
    device = identity['device_id']
    api = '/api/v3/sync/encrypted/'
    assert client.put(f'/api/v1/sync/devices/{device}', headers=headers).status_code == 200
    assert client.post('/api/v2/sync/encrypted/cutover', headers=headers, json={'expected_cutover_epoch': 0}).status_code == 200
    assert client.post(api + 'reader-ready', headers=headers, json={'device_id': device, 'reader_transport_version': 3}).status_code == 204
    assert client.post(api + 'cutover', headers=headers, json={'expected_cutover_epoch': 1}).status_code == 200
    assert client.put(api + 'note-reader-capabilities', headers=headers, json=capabilities(device)).status_code == 204
    assert client.put(api + 'map-reader-capabilities', headers=headers, json=map_capabilities(device)).status_code == 204
    support_documents(client, headers, device)
    amk = list(os.urandom(32))
    if start_in_web is True:
        import test_cloud_c18_game_acceptance as games
        games.support(client, headers, device)
        assert client.put(api + 'game-reader-capabilities', headers=headers, json=games.declaration(device)).status_code == 204
        run_browser(client, tmp_path, {'onlineProject': True, 'startGame': True, 'amk': amk, 'expectedProjectName': 'Web novel'})
        return
    opening = start_in_web == 'opening'
    if opening:
        import test_cloud_c18_progress_acceptance as progress
        progress.support(client, headers, device)
    growth = start_in_web in ('growth', 'completion')
    catalog_roundtrip = start_in_web == 'catalog'
    map_roundtrip = start_in_web == 'map'
    run_browser(client, tmp_path, {'onlineProject': True, 'amk': amk, 'expectedProjectName': 'Web novel',
                                   'opening': opening, 'growth': growth, 'mapRoundtrip': map_roundtrip, 'catalogRoundtrip': catalog_roundtrip})
    page = client.get(api + 'pull', headers=headers, params={
        'protocol_version': 3, 'encrypted_sync_version': 3, 'device_id': device, 'since': 0,
    }).json()['items']
    if opening:
        assert [row['event']['entity_type'] for row in page] == ['project_metadata', 'progress'] * 2
    elif growth:
        assert [row['event']['entity_type'] for row in page] == ['project_metadata']
    elif catalog_roundtrip:
        assert [row['event']['entity_type'] for row in page] == [
            'project_metadata', 'folder', 'folder_order', 'folder_membership', 'project_order', 'folder_membership']
    elif map_roundtrip:
        assert [row['event']['entity_type'] for row in page] == ['project_metadata', 'map', 'map']
    else:
        assert [row['event']['entity_type'] for row in page] == [
            'project_metadata', 'project_metadata', 'stage', 'stage_order', 'document', 'map', 'note', 'note', 'note']
        # The shared NotesPage creates an empty note before opening the editor.
        assert len({row['event']['entity_id'] for row in page[6:]}) == 1
        assert [row['event']['revision'] for row in page[6:]] == [1, 2, 3]
    project = page[0]['event']['project_id']

    def bridge(action, step, **kwargs):
        return invoke(tmp_path, db, identity, user, action=action, step=step, project_id=project, **kwargs)

    def decode(action, item):
        return _crypto_bridge(tmp_path, dict(action=action + '_open', canonical_user_id=user, amk=amk, item=item))

    genesis = decode('metadata', page[0 if opening or growth or map_roundtrip or catalog_roundtrip else 1])['decoded']
    bridge('bootstrap_import', 'authority', bootstrap_id=genesis['header']['bootstrap_id'], remote_high_water=len(page),
           display_name='Web novel', authenticated_metadata=genesis['metadata'])
    if catalog_roundtrip:
        from test_cloud_c18_catalog_integration import pull, push
        pull(tmp_path, client, token, db, identity, user, amk)
        with sqlite3.connect(db) as connection:
            folder, name = connection.execute('SELECT f.id,f.name FROM project_folders f JOIN project_folder_members m '
                                              'ON m.folder_id=f.id WHERE m.project_id=?', (project,)).fetchone()
        assert name == 'Проза'
        assert invoke(tmp_path, db, identity, user, step='normal', entity_type='folder',
                      entity_id=folder, payload={'name':'Из Desktop'})
        push(tmp_path, client, token, db, identity, user, amk)
        (tmp_path / 'catalog-reply').mkdir()
        run_browser(client, tmp_path / 'catalog-reply', {'catalogReply': True, 'expectedProjectName': 'Web novel'})
        return
    for cursor, item in enumerate(page):
        row = dict(item['event'])
        kind = row['entity_type']
        owner = {'project_metadata': 'metadata_authority', 'stage': 'structural', 'stage_order': 'structural',
                 'note': 'content_note'}.get(kind, kind)
        opened = decode('metadata' if kind == 'project_metadata' else owner, item)
        row['source_device_id'] = row.pop('device_id')
        row['envelope'] = item['object']
        row['updated_at'] = datetime.fromisoformat(row['updated_at']).astimezone(timezone.utc).isoformat(timespec='microseconds').replace('+00:00', 'Z')
        command = dict(account_id=identity['local_account_id'], device_id=device, canonical_user_id=user,
                       expected_cursor=cursor, next_cursor=cursor + 1, has_more=False, items=[row])
        if owner == 'structural':
            bridge(owner, 'persist', command=command)
            bridge(owner, 'apply', event_id=row['event_id'], opened=opened)
            bridge(owner, 'advance')
        elif kind == 'progress':
            assert bridge(owner, 'receive', command=command, opened=opened) == 'applied'
            total, _, entries = progress.totals(db)
            assert total == (321 if cursor == 1 else 654) and entries == []
        else:
            bridge(owner, 'receive', command=command, opened=opened)
    if opening:
        with sqlite3.connect(db) as connection:
            assert connection.execute('SELECT name FROM projects WHERE id=?', (project,)).fetchone() == ('New title',)
        return
    if growth:
        import test_cloud_c18_game_acceptance as games
        import test_cloud_c18_progress_acceptance as progress
        import test_cloud_c18_authority_cross_runtime as authority
        for module in (games, progress, authority):
            monkeypatch.setattr(module, 'PROJECT_ID', project)
        games.support(client, headers, device)
        support = games.declaration(device)
        support['account']['skill_events'] = True
        support['account']['consumable_events'] = True
        support['account']['cabinet_events'] = True
        support['account']['creative_surge_events'] = True
        support['account']['awards_events'] = True
        support['account']['quests_events'] = True
        support['account']['bank_events'] = True
        support['account']['weekly_events'] = True
        support['account']['sessions_events'] = True
        support['account']['specialization_events'] = True
        support['account']['daily_events'] = True
        support['account']['creative_events'] = True
        support['account']['equipment_events'] = True
        support['account']['item_effect_events'] = True
        support['account']['route_token_events'] = True
        assert client.put(api + 'game-reader-capabilities', headers=headers, json=support).status_code == 204
        args = (tmp_path, db, identity, user)
        sync_args = (client, tmp_path, token, db, identity, user, amk)
        progress.progress(*args, 'begin')
        assert progress.emit(*sync_args)
        assert all(result == 'applied' for result in progress.receive(*sync_args))
        gamer = json.loads((ROOT / 'frontend/src/cloud/__fixtures__/gameLegacyDefaultsV1.json').read_text())
        if start_in_web == 'completion':
            gamer['items'] = {'Предметы': {'Нить ритуала': 2, 'Лотерейный билет': 1, 'Жетон новой цели': 1}, 'Зелья': {'Часовое зелье познания': 1}}
            gamer['pending_creative_event']='unexpected_idea'
            gamer['inspiration'] = 60
            choices = [dict(option_id=kind+':normal', type=kind, difficulty='normal', date='2026-12-13',
                            target=target, progress=0, completed=False, reward_coins=240, reward_exp=1000)
                       for kind,target in [('sessions',2),('symbols',3000)]]
            gamer['daily_challenge_options'] = choices
            gamer['daily_challenge'] = choices[0].copy()
        if start_in_web == 'growth':
            gamer['custom_awards'] = [{'__type__': 'game_data.Item', 'fields': {
                'award_id':'custom-1','name':'Прогулка','_price':4.0,'apply_inflation':False,
                'description':'Кастомная награда без эффекта','available_in_shop':True,
                'sellable':True,'item_type':'Награды'}}]
            gamer['custom_awards_inventory'] = {'Прогулка': 1}
            gamer['cabinet_relics'] = ['ink_candle', 'plot_map', 'turning_quill', 'final_lamp', 'first_binding']
            gamer['manuscript_journeys'] = {'project:' + project: [10, 25, 50, 75, 90, 100]}
        source = dict(gamer=gamer, project_game_state={}, global_streak={'global_streak_status': True})
        assert games.game(*args, 'init', source=source) is True
        games.command(*args, 'begin', now=games.NOW)
        assert games.emit_game(*sync_args)
        games.receive_mixed(*sync_args)
        fresh = tmp_path / 'writing-day'
        fresh.mkdir()
        finish = start_in_web == 'completion'
        run_browser(client, fresh, {'writeDay': project, 'finishWriting': finish, 'spendSkill': not finish})
        outcomes = games.receive_mixed(*sync_args)
        state = games.game(*args, 'state')
        assert 'global_streaks' in state['global_streak'], (outcomes, state['global_streak'])
        assert len(state['global_streak']['global_streaks']) == 1
        if finish:
            assert state['gamer']['daily_challenge']['option_id'] == 'sessions:normal'
            assert 'Жетон новой цели' not in state['gamer']['items']['Предметы']
            assert state['gamer']['session_streak_shields'] == 1
            draw, = state['gamer']['lottery_history']
            assert draw['matches'] == len(set(draw['player_numbers']) & set(draw['winning_numbers']))
            assert draw['prize'] == [0, 0, 20, 100, 2500, 100000][draw['matches']]
            buff, = state['gamer']['buffs']
            assert buff['fields']['name'] == 'Часовое зелье познания'
            assert (datetime.fromisoformat(buff['fields']['end_time']) -
                    datetime.fromisoformat(buff['fields']['start_time'])) == timedelta(hours=1)
            assert state['gamer']['items']['Предметы']['Нить ритуала'] == 1
            assert state['gamer']['inspiration'] == 15
            assert 'pending_creative_event' not in state['gamer']
            assert len(state['gamer']['creative_event_history']) == 1
            assert state['gamer']['creative_event_history'][0]['choice'] == 'safe'
            assert state['gamer']['challenge_reward_bonus'] == 0.25
            assert state['gamer']['specialization'] == 'ritualist'
            assert state['gamer']['specialization_ability_effects']['ritualist'] is True
            # 60 inspiration adds 6% to 200 + 10 writing coins.
            assert state['gamer']['coins'] == 1397.6 + draw['prize']
            assert state['gamer']['complete_bonus_projects'] == ['project:' + project]
            games.receive_mixed(*sync_args)
            replay = games.game(*args, 'state')['gamer']
            assert replay['coins'] == 1397.6 + draw['prize']
            assert replay['lottery_history'] == [draw] and replay['buffs'] == [buff]
            return
        assert state['gamer']['coins'] == 307
        assert state['gamer']['inspiration'] == 10
        games.game(*args, 'inventory', category='Зелья', item_id='Искра вдохновения', count=1, operation='use')
        assert len(games.emit_game(*sync_args)) == 1
        games.receive_mixed(*sync_args)
        assert state['gamer']['skills']['productivity'] == 1
        assert state['gamer']['available_skill_points'] == 1
        games.game(*args, 'skill', skill_id='endurance', points=1)
        assert len(games.emit_game(*sync_args)) == 1
        games.receive_mixed(*sync_args)
        before_surge = games.game(*args, 'state')['gamer']
        assert before_surge['coins'] == 307
        assert before_surge['inspiration'] == 20
        missed = tmp_path / 'missed-day'
        missed.mkdir()
        run_browser(client, missed, {'missedDay': True, 'activateSurge': True})
        games.receive_mixed(*sync_args)
        state = games.game(*args, 'state')
        assert state['global_streak']['global_streaks'] == []
        assert state['global_streak']['last_global_streak_lose_len'] == 1
        assert state['gamer']['available_skill_points'] == 0
        assert state['gamer']['skills']['endurance'] == 1
        assert state['gamer']['health'] == 95
        assert state['gamer']['coins'] == 205.5
        assert state['gamer']['inspiration'] == 0
        assert state['gamer']['weekly_challenge']['key'] == 'symbols'
        assert state['gamer']['weekly_challenge']['progress'] == 0
        assert state['gamer']['writing_reward_bonus'] == 0.25
        consumed = tmp_path / 'consume-surge'
        consumed.mkdir()
        run_browser(client, consumed, {'consumeSurge': project})
        games.receive_mixed(*sync_args)
        games.receive_mixed(*sync_args)
        state = games.game(*args, 'state')
        assert state['gamer']['writing_reward_bonus'] == 0
        # Past the deadline, 2200 exceeds the 2000 goal and restarts the streak.
        assert len(state['global_streak']['global_streaks']) == 1
        assert state['gamer']['weekly_challenge']['progress'] == 200
        assert state['gamer']['coins'] == 205.5 + 12.5 + 50 + 10
        assert state['gamer']['cabinet_relics'] == gamer['cabinet_relics']
        assert state['gamer']['manuscript_journeys'] == gamer['manuscript_journeys']
        awards = tmp_path / 'awards'
        awards.mkdir()
        run_browser(client, awards, {'awards': 'edit'})
        games.receive_mixed(*sync_args)
        state = games.game(*args, 'state')['gamer']
        assert state['coins'] == 278 - 30 + 7.5 - 150
        assert state['bank_account']['fields']['deposit']['fields']['deposit_sum'] == 150
        games.game(*args, 'bank_top_up', amount=25)
        assert len(games.emit_game(*sync_args)) == 1
        games.receive_mixed(*sync_args)
        assert state['custom_awards_inventory'] == {'Прогулка': 1, 'Книга': 1}
        assert len(state['custom_awards']) == 1
        assert state['custom_awards'][0]['fields']['_price'] == 10
        assert state['quests'][0]['fields']['status'] == 'Active'
        assert state['quests'][0]['fields']['start_date']
        games.game(*args, 'quest', quest_id='reach_level_2', start=False)
        assert len(games.emit_game(*sync_args)) == 1
        games.receive_mixed(*sync_args)
        games.game(*args, 'quest', quest_id='save_100_coins', start=True)
        assert len(games.emit_game(*sync_args)) == 1
        games.receive_mixed(*sync_args)
        games.game(*args, 'award', operation='sell', count=1, award_id='custom-2')
        assert len(games.emit_game(*sync_args)) == 1
        games.receive_mixed(*sync_args)
        assert games.game(*args, 'state')['gamer']['coins'] == 88
        returned = tmp_path / 'awards-return'
        returned.mkdir()
        run_browser(client, returned, {'awards': 'read'})
        games.receive_mixed(*sync_args)
        after = games.game(*args, 'state')['gamer']
        assert after['quests'] == gamer['quests']
        assert after['bank_account'] == gamer['bank_account']
        assert after['coins'] == 263
        assert after['writing_session']['progress'] == 200
        games.game(*args, 'finish_session')
        assert len(games.emit_game(*sync_args)) == 1
        games.receive_mixed(*sync_args)
        finished = tmp_path / 'session-result'
        finished.mkdir()
        run_browser(client, finished, {'sessionResult': True})
        games.receive_mixed(*sync_args)
        games.receive_mixed(*sync_args)
        settled = games.game(*args, 'state')['gamer']
        assert settled['coins'] == 288
        assert not settled.get('writing_session')
        assert settled['writing_session_streak'] == 1
        assert len(settled['writing_session_history']) == 1
        assert settled['writing_session_history'][0]['grade'] == 'bronze'
        return
    if map_roundtrip:
        import test_cloud_c18_map_acceptance as maps
        monkeypatch.setattr(maps, 'PROJECT_ID', project)
        with sqlite3.connect(db) as connection:
            snapshot = json.loads(connection.execute(
                'SELECT snapshot_json FROM cloud_map_projection WHERE project_id=?', (project,)).fetchone()[0])
            linked = json.loads(connection.execute(
                'SELECT payload_json FROM notes WHERE project_id=?', (project,)).fetchone()[0])
        node = snapshot['data']['freeNodes'][0]
        assert node['position'] and node['topic'] == linked['content'] == 'Изменено в списке'
        assert snapshot['annotations'][node['id']]['note_id'] == linked['id']
        assert linked['title'] == 'Герой на карте'
        node['topic'] = 'Desktop revision'
        for item in snapshot['data'].get('nfprogressFloatingItems', []):
            if item['id'] == node['id']:
                item['text'] = node['topic']
        assert maps.change(tmp_path, db, identity, user, None, snapshot['data']) is True
        sync_args = (client, tmp_path, token, db, identity, user, amk)
        assert len(maps.emit(*sync_args)) == 1
        assert maps.receive(*sync_args) == ['applied']
        fresh = tmp_path / 'map-return'
        fresh.mkdir()
        run_browser(client, fresh, {'mapReply': project})
        return
    with sqlite3.connect(db) as connection:
        assert connection.execute('SELECT name FROM stages WHERE project_id=?', (project,)).fetchall() == [('Web chapter',)]
        assert 'From Chromium' in connection.execute('SELECT content_json FROM documents WHERE project_id=?', (project,)).fetchone()[0]
        assert 'Web maps' in connection.execute('SELECT snapshot_json FROM cloud_map_projection WHERE project_id=?', (project,)).fetchone()[0]
        assert 'Revised chapter note' in connection.execute('SELECT payload_json FROM notes WHERE project_id=?', (project,)).fetchone()[0]

    # The native test helpers normally use a fixed project fixture. Bind them to
    # the actual random Web project for the reverse trip in this test only.
    import test_cloud_c18_document_acceptance as docs
    import test_cloud_c18_map_acceptance as maps
    import test_cloud_c18_content_note_acceptance as notes
    for module in (docs, maps, notes):
        monkeypatch.setattr(module, 'PROJECT_ID', project)
    stage = page[2]['event']['entity_id']
    document_id = page[4]['event']['entity_id']
    args = (tmp_path, db, identity, user)
    sync_args = (client, tmp_path, token, db, identity, user, amk)
    saved = document(*args, 'save', stage_id=stage, content=docs.content('From Desktop'),
                     expected=document_heads(*args, document_id))
    assert 'error' not in saved, saved
    assert len(emit_documents(*sync_args)) == 1
    assert receive_documents(*sync_args) == ['applied']
    assert maps.change(*args, stage, {'nodeData': {'id': 'root', 'topic': 'Desktop map', 'children': []}}) is True
    assert len(maps.emit(*sync_args)) == 1
    assert maps.receive(*sync_args) == ['applied']
    content(*args, 'edit', note_id=page[6]['event']['entity_id'], stage_id=stage, patch={'content': 'Desktop note'})
    assert len(emit(*sync_args)) == 1
    receive(*sync_args)
    fresh = tmp_path / 'return-to-web'
    fresh.mkdir()
    import test_cloud_c18_game_acceptance as games
    monkeypatch.setattr(games, 'PROJECT_ID', project)
    games.support(client, headers, device)
    assert client.put(api + 'game-reader-capabilities', headers=headers, json=games.declaration(device)).status_code == 204
    import test_cloud_c18_progress_acceptance as progress
    monkeypatch.setattr(progress, 'PROJECT_ID', project)
    progress.progress(*args, 'begin')
    assert progress.emit(*sync_args)
    assert all(result == 'applied' for result in progress.receive(*sync_args))
    gamer = json.loads((ROOT / 'frontend/src/cloud/__fixtures__/gameLegacyDefaultsV1.json').read_text())
    gamer.update(coins=80, exp=1000)
    assert games.game(*args, 'init', source=dict(gamer=gamer, project_game_state={}, global_streak={})) is True
    games.command(*args, 'begin', now=games.NOW)
    assert games.emit_game(*sync_args)
    games.receive_mixed(*sync_args)
    run_browser(client, fresh, {'desktopReply': project})
    games.receive_mixed(*sync_args)
    assert games.game(*args, 'state')['gamer']['coins'] == 51
    games.game(*args, 'inventory', category='Зелья', item_id='Микро зелье здоровья', count=1, operation='sell')
    assert games.emit_game(*sync_args)
    games.receive_mixed(*sync_args)
    coins = games.game(*args, 'state')['gamer']['coins']
    assert coins == 72.8
    reopened = tmp_path / 'game-after-sale'
    reopened.mkdir()
    run_browser(client, reopened, {'gameAfterSale': project})
    recorded = progress.progress(*args, 'document_progress', stage_id=stage)
    assert recorded.get('changed') is True, recorded
    assert games.game(*args, 'process')['processed'] == 1
    assert progress.emit(*sync_args)
    assert games.emit_game(*sync_args)
    games.receive_mixed(*sync_args)
    assert games.game(*args, 'process')['processed'] == 0
    balance = games.game(*args, 'state')['gamer']['coins']
    assert balance > coins
    reward = tmp_path / 'writing-reward'
    reward.mkdir()
    run_browser(client, reward, {'writingReward': project, 'balance': balance})


@pytest.mark.parametrize("browser", ["chromium", "webkit"])
def test_web_completion_reward(cloud_client, tmp_path, monkeypatch, browser):
    client, engine = cloud_client
    create_user(engine)
    monkeypatch.setenv("WORTA_TEST_BROWSER", browser)
    run_browser(client, tmp_path, {"webCreate": True, "completion": True, "expectedProjectName": "Финал"})
