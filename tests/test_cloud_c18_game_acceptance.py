"""Mandatory Game acceptance: real PostgreSQL, production TS crypto, native files.

No substitute projection or test-only Game action generator is used. The bridge
calls the ordinary native Progress/completion/inventory writers and Game command.
"""
import json
import os
import sqlite3
import time
from datetime import date, datetime, timedelta, timezone
from uuid import uuid4

import pytest
from sqlalchemy import text
from nfprogress.core.sqlite.connection import register_remote_apply_authorization_guard
from test_cloud_auth import cloud_client, migrated_database, create_user, login
from test_cloud_c18_authority_cross_runtime import provision, bootstrap, native, publish, sync
from test_cloud_c18_progress_acceptance import progress, support, emit as emit_progress, receive as receive_progress
from test_cloud_c18_game_gate import PATH as GAME_READERS, declaration
from test_cloud_c15_headless_cross_runtime import PROJECT_ID, ROOT, _crypto_bridge, _native_bridge, _headers

NOW = '2026-10-04T00:00:00.000000Z'


def game(tmp, path, identity, user, step='command', **values):
    return _native_bridge(tmp, dict(action='game', database_path=str(path),
        local_account_id=identity['local_account_id'], device_id=identity['device_id'],
        canonical_user_id=user, project_id=PROJECT_ID, step=step, **values))


def command(tmp, path, identity, user, action, **values):
    value = game(tmp, path, identity, user, request=dict(action=action, **values))
    assert not isinstance(value, dict) or 'error' not in value, value
    return value


def projections(path):
    with sqlite3.connect(path) as db:
        return [(key, json.loads(raw)) for key, raw in db.execute(
            'SELECT owner_key,snapshot_json FROM cloud_game_projection ORDER BY owner_key')]


def _game_requests(tmp, path, identity, user, amk):
    for item in command(tmp, path, identity, user, 'pending', sealed=False):
        sealed = _crypto_bridge(tmp, dict(action='game_seal', scope=item['event']['header']['scope'],
            frame=item['frame'], amk=amk))
        command(tmp, path, identity, user, 'seal', event_id=item['event']['header']['event_id'],
            frame=item['frame'], nonce=sealed['nonce'], ciphertext=sealed['ciphertext'])
    for item in command(tmp, path, identity, user, 'pending', sealed=True):
        h = item['event']['header']
        from base64 import urlsafe_b64encode
        wire = {k: h[k] for k in ('event_id', 'entity_id', 'revision', 'updated_at')}
        wire['deleted_at'] = None
        account = h['scope'] == 'account'
        if account:
            wire.update(canonical_user_id=user, scope='account', entity_type='account_game', operation='upsert')
        else:
            wire.update(project_id=h['project_id'], entity_type='project_game', operation='event')
        obj = dict(crypto_version=2 if account else 1, aad_version=2 if account else 1,
            nonce=urlsafe_b64encode(bytes(item['nonce'])).decode().rstrip('='),
            ciphertext=urlsafe_b64encode(bytes(item['ciphertext'])).decode().rstrip('='))
        body = dict(protocol_version=3, encrypted_sync_version=3, device_id=identity['device_id'],
            items=[dict(event=wire, object=obj)])
        endpoint = '/api/v3/sync/encrypted/account/push' if account else '/api/v3/sync/encrypted/push'
        if item['event']['action']['kind'] == 'skill':
            endpoint += '?native_game_version=3'
        elif item['event']['version'] == 4:
            endpoint += '?native_game_version=4'
        elif item['event']['version'] == 24 or (account and item['event']['version'] in range(5, 26)):
            endpoint += f"?native_game_version={item['event']['version']}"
        yield item, endpoint, body


def emit_game(client, tmp, token, path, identity, user, amk, lose=False, expected_status=200):
    sent = []
    for item, endpoint, body in _game_requests(tmp, path, identity, user, amk):
        h = item['event']['header']
        response = client.post(endpoint, headers=_headers(token), json=body)
        assert response.status_code == expected_status, response.text
        if expected_status != 200:
            sent.append((endpoint, body))
            continue
        repeated = client.post(endpoint, headers=_headers(token), json=body)
        assert repeated.status_code == 200, repeated.text
        receipt = repeated.json()['results'][0]
        assert receipt['duplicate'] and receipt['server_sequence'] == response.json()['results'][0]['server_sequence']
        if not lose:
            command(tmp, path, identity, user, 'receipt', event_id=h['event_id'],
                server_sequence=receipt['server_sequence'], duplicate=True, now=NOW)
        else:
            frozen = next(v for v in command(tmp, path, identity, user, 'pending', sealed=True)
                if v['event']['header']['event_id'] == h['event_id'])
            assert frozen == item
        sent.append((endpoint, body))
    return sent


def receive_mixed(client, tmp, token, path, identity, user, amk, game_first=False):
    with sqlite3.connect(path) as db:
        cursor = db.execute('SELECT pull_cursor FROM cloud_sync_state').fetchone()[0]
    response = client.get('/api/v3/sync/encrypted/pull', headers=_headers(token), params=dict(
        device_id=identity['device_id'], since=cursor, limit=100, protocol_version=3, encrypted_sync_version=3))
    assert response.status_code == 200, response.text
    page = response.json()
    rows = []
    for item in page['items']:
        row = dict(item['event']);row['source_device_id'] = row.pop('device_id');row['envelope'] = item['object']
        row['updated_at'] = datetime.fromisoformat(row['updated_at'].replace('Z', '+00:00')).astimezone(timezone.utc).isoformat(timespec='microseconds').replace('+00:00', 'Z')
        if row.get('deleted_at') is not None:
            row['deleted_at']=datetime.fromisoformat(row['deleted_at'].replace('Z','+00:00')).astimezone(timezone.utc).isoformat(timespec='microseconds').replace('+00:00','Z')
        rows.append(row)
    assert game(tmp, path, identity, user, 'receive', command=dict(account_id=identity['local_account_id'],
        device_id=identity['device_id'], canonical_user_id=user, expected_cursor=cursor,
        next_cursor=page['next_cursor'], has_more=page['has_more'], items=rows)) is True
    outcomes = []
    def read_games():
        for row in command(tmp, path, identity, user, 'received', limit=32):
            from base64 import urlsafe_b64encode
            account = row['scope'] == 'account'
            descriptor = dict(event_id=row['event_id'], device_id=row['source_device_id'],
                entity_id=row['entity_id'], revision=row['revision'], updated_at=row['updated_at'],
                deleted_at=None, server_sequence=row['server_sequence'])
            if account:
                descriptor.update(scope='account', canonical_user_id=user, entity_type='account_game', operation='upsert')
            else:
                descriptor.update(project_id=row['project_id'], entity_type='project_game', operation='event')
            item = dict(event=descriptor, object=dict(crypto_version=2 if account else 1,
                aad_version=2 if account else 1,
                nonce=urlsafe_b64encode(bytes(row['nonce'])).decode().rstrip('='),
                ciphertext=urlsafe_b64encode(bytes(row['ciphertext'])).decode().rstrip('=')))
            opened = _crypto_bridge(tmp, dict(action='game_open', scope=row['scope'], canonical_user_id=user, amk=amk, item=item))
            outcome = command(tmp, path, identity, user, 'apply', project=row['scope']=='project',
                frame=opened['frame'], nonce=opened['nonce'], ciphertext=opened['ciphertext'])
            outcomes.append(outcome)
    if game_first:
        read_games()
    for item in page['items']:
        if item['event']['entity_type']=='note':
            opened=_crypto_bridge(tmp,dict(action='open',canonical_user_id=user,amk=amk,item=item))
            assert game(tmp,path,identity,user,'note_apply',event=item['event'],opened=opened)=='applied'
            if game_first:
                unresolved=[row['server_sequence'] for row in command(tmp,path,identity,user,'received',limit=32)]
                assert unresolved
                assert progress(tmp,path,identity,user,'ack')['candidate_cursor'] < min(unresolved)
    for item in page['items']:
        kind = item['event']['entity_type']
        if kind == 'progress':
            opened = _crypto_bridge(tmp, dict(action='progress_open', canonical_user_id=user, amk=amk, item=item))
            assert progress(tmp, path, identity, user, 'apply', **{k: opened[k] for k in ('frame','nonce','ciphertext')}) == 'applied'
        elif kind == 'project_metadata':
            opened = _crypto_bridge(tmp, dict(action='metadata_open', canonical_user_id=user, amk=amk, item=item))
            native(tmp, path, identity, user, 'apply', opened=opened)
        elif kind in ('stage', 'stage_order'):
            from test_cloud_c18_structural_cross_runtime import structural
            opened = _crypto_bridge(tmp, dict(action='structural_open', canonical_user_id=user, amk=amk, item=item))
            structural(tmp,path,identity,user,'apply',event_id=item['event']['event_id'],opened=opened)
    # Reverse transport order is common: account R precedes G. Rotate and retry
    # with exact retained bytes; successful proofs disappear from the reader list.
    for _ in range(3):
        read_games()
    return outcomes


def _game_pair(cloud_client, tmp_path):
    client, engine = cloud_client
    user = str(create_user(engine));token = login(client).json()['access_token'];headers = _headers(token)
    a, ia = provision(tmp_path, 'game-A', user, True);b, ib = provision(tmp_path, 'game-B', user, False)
    for identity in (ia, ib):
        assert client.put(f"/api/v1/sync/devices/{identity['device_id']}", headers=headers).status_code == 200
    with sqlite3.connect(a) as db:
        register_remote_apply_authorization_guard(db)
        db.execute("UPDATE projects SET goal=1000,infinite=0,payload_json=json_set(payload_json,'$.total',100,'$.progress_entries',json('[]'))")
    boot = bootstrap(tmp_path, a, ia, 'bootstrap_prepare')['bootstrap_id']
    assert client.post(f'/api/v1/cloud/projects/{PROJECT_ID}/bootstrap', headers=headers,
        json=dict(bootstrap_id=boot, device_id=ia['device_id'])).status_code == 200
    bootstrap(tmp_path, a, ia, 'bootstrap_prepare_capture', bootstrap_id=boot, remote_high_water=0)
    assert client.post(f'/api/v1/cloud/projects/{PROJECT_ID}/bootstrap/complete', headers=headers,
        json=dict(bootstrap_id=boot, device_id=ia['device_id'], initial_event_count=0, initial_max_server_sequence=0)).status_code == 200
    bootstrap(tmp_path, a, ia, 'bootstrap_confirm_active', bootstrap_id=boot, remote_high_water=0)
    assert client.post('/api/v2/sync/encrypted/cutover', headers=headers, json=dict(expected_cutover_epoch=0)).status_code == 200
    for identity in (ia, ib):
        assert client.post('/api/v3/sync/encrypted/reader-ready', headers=headers,
            json=dict(device_id=identity['device_id'], reader_transport_version=3)).status_code == 204
    assert client.post('/api/v3/sync/encrypted/cutover', headers=headers, json=dict(expected_cutover_epoch=1)).status_code == 200
    amk = list(os.urandom(32));native(tmp_path, a, ia, user, 'begin')
    meta, _ = publish(client, tmp_path, token, a, ia, user, amk)
    assert sync(client, tmp_path, token, a, ia, user, amk)['view']['state'] == 'active'
    bootstrap(tmp_path, b, ib, 'bootstrap_import', bootstrap_id=boot, remote_high_water=1,
        display_name=meta['metadata']['name'], authenticated_metadata=meta['metadata'])
    assert sync(client, tmp_path, token, b, ib, user, amk)['view']['state'] == 'active'
    for path, identity in ((a, ia), (b, ib)):
        support(client, headers, identity['device_id'])
        assert game(tmp_path, path, identity, user, 'init') is True
        assert client.put('/api/v3/sync/encrypted/game-reader-capabilities', headers=headers,
            json=declaration(identity['device_id'])).status_code == 204
    with sqlite3.connect(b) as db:
        register_remote_apply_authorization_guard(db)
        db.execute("UPDATE projects SET payload_json=json_set(payload_json,'$.total',0,'$.progress_entries',json('[]'))")
    progress(tmp_path, a, ia, user, 'begin');emit_progress(client, tmp_path, token, a, ia, user, amk)
    for path, identity in ((a, ia), (b, ib)):
        assert receive_progress(client, tmp_path, token, path, identity, user, amk) == ['applied']
    return client, engine, user, token, headers, a, ia, b, ib, amk, boot


def _declare_merge_reader(client, headers, identity, *, reconcile=True):
    caps = declaration(identity['device_id'])
    caps['account']['merge_events'] = True
    if reconcile:
        caps['account']['reconcile_events'] = True
    assert client.put(GAME_READERS, headers=headers, json=caps).status_code == 204


@pytest.mark.parametrize('simultaneous', [False, True])
def test_both_game_actions_survive_late_upload_and_lost_merge_receipt(cloud_client, tmp_path, simultaneous):
    client, _, user, token, headers, a, ia, b, ib, amk, _ = _game_pair(cloud_client, tmp_path)
    gamer = json.loads((ROOT / 'frontend/src/cloud/__fixtures__/gameLegacyDefaultsV1.json').read_text())
    # Each purchase is affordable in its own history. Together they cost 1950 + 2600.
    initial_coins = 3000 if simultaneous else 10000
    gamer.update(level=3, coins=initial_coins)
    assert game(tmp_path, a, ia, user, 'init', source={'gamer': gamer}) is True
    command(tmp_path, a, ia, user, 'begin', now=NOW)
    emit_game(client, tmp_path, token, a, ia, user, amk)
    devices = [(a, ia), (b, ib)]
    for path, identity in devices:
        receive_mixed(client, tmp_path, token, path, identity, user, amk)
    expected = dict(projections(a))
    expected['account']['coins'] = f'{initial_coins - 1950 - 2600:.6f}'
    expected['account']['inventory'] = [
        dict(category='Парфюм', item_id=item, count=1) for item in ('Lavender Margins', 'Paper Dove')
    ]
    # A buys offline. B buys later and reaches the server first.
    for path, identity, item in [(a, ia, 'Lavender Margins'), (b, ib, 'Paper Dove')]:
        assert game(tmp_path, path, identity, user, 'inventory', category='Парфюм',
                    item_id=item, count=1, operation='buy')['ok']
        if path == a:
            # Native game time has one-second precision.
            time.sleep(1.05)
    early = emit_game(client, tmp_path, token, b, ib, user, amk)[0][1]['items'][0]['event']
    late = emit_game(client, tmp_path, token, a, ia, user, amk)[0][1]['items'][0]['event']
    assert early['updated_at'] > late['updated_at']
    for path, identity in devices:
        assert 'conflict_preserved' in receive_mixed(client, tmp_path, token, path, identity, user, amk)
    assert command(tmp_path, a, ia, user, 'reconcile', now=NOW) == {'queued': 1, 'pending': True}
    decision, = command(tmp_path, a, ia, user, 'pending', sealed=False)
    assert decision['event']['version'] == 21
    assert decision['event']['action'] == {'kind': 'merge', 'selected_event_id': early['event_id']}
    assert set(decision['event']['header']['parents']) == {early['event_id'], late['event_id']}
    if simultaneous:
        # Neither device knows the other one is also reconciling this fork.
        assert command(tmp_path, b, ib, user, 'reconcile', now=NOW) == {'queued': 1, 'pending': True}
    _declare_merge_reader(client, headers, ia)
    _declare_merge_reader(client, headers, ib, reconcile=False)
    blocked = emit_game(client, tmp_path, token, a, ia, user, amk, expected_status=409)
    assert len(blocked) == 1 and blocked[0][0].endswith('?native_game_version=21')
    _declare_merge_reader(client, headers, ib)
    frozen = emit_game(client, tmp_path, token, a, ia, user, amk, lose=True)
    assert frozen == blocked
    assert command(tmp_path, a, ia, user, 'reconcile', now=NOW) == {'queued': 0, 'pending': True}
    assert emit_game(client, tmp_path, token, a, ia, user, amk) == frozen
    if simultaneous:
        emit_game(client, tmp_path, token, b, ib, user, amk)
        for path, identity in devices:
            assert 'conflict_preserved' in receive_mixed(client, tmp_path, token, path, identity, user, amk)
        assert command(tmp_path, b, ib, user, 'reconcile', now=NOW) == {'queued': 1, 'pending': True}
        assert len(emit_game(client, tmp_path, token, b, ib, user, amk)) == 1
    for path, identity in devices:
        assert receive_mixed(client, tmp_path, token, path, identity, user, amk) == ['applied']
        assert command(tmp_path, path, identity, user, 'reconcile', now=NOW) == {'queued': 0, 'pending': False}
        assert receive_mixed(client, tmp_path, token, path, identity, user, amk) == []
        assert dict(projections(path)) == expected
        command(tmp_path, path, identity, user, 'rebuild', owner_key='account')
        assert dict(projections(path)) == expected
        state = game(tmp_path, path, identity, user, 'state')['gamer']
        assert state['coins'] == initial_coins - 1950 - 2600
        assert state['items']['Парфюм'] == {'Lavender Margins': 1, 'Paper Dove': 1}
        with sqlite3.connect(path) as db:
            assert db.execute('SELECT count(*) FROM cloud_game_snapshots WHERE event_id IN (?, ?)',
                              (early['event_id'], late['event_id'])).fetchone()[0] == 2
    if simultaneous:
        # A merge may create debt. It never gives ordinary purchases an overdraft.
        denied = game(tmp_path, b, ib, user, 'inventory', category='Зелья',
                      item_id='Микро зелье здоровья', count=1, operation='buy')
        assert denied['error'] == 'Недостаточно монет!'
        assert command(tmp_path, b, ib, user, 'pending', sealed=False) == []
        assert dict(projections(b)) == expected
        # A sale is still possible while the resulting balance remains negative.
        assert game(tmp_path, b, ib, user, 'inventory', category='Парфюм',
                    item_id='Paper Dove', count=1, operation='sell')['ok']
        assert len(emit_game(client, tmp_path, token, b, ib, user, amk)) == 1
        expected['account']['coins'] = '-50.000000'
        expected['account']['inventory'].pop()
        for path, identity in devices:
            assert receive_mixed(client, tmp_path, token, path, identity, user, amk) == ['applied']
            assert dict(projections(path)) == expected


def test_game_merge_double_sale_keeps_independent_purchase_and_one_credit(cloud_client, tmp_path):
    client, _, user, token, headers, a, ia, b, ib, amk, _ = _game_pair(cloud_client, tmp_path)
    devices = [(a, ia), (b, ib)]
    gamer = json.loads((ROOT / 'frontend/src/cloud/__fixtures__/gameLegacyDefaultsV1.json').read_text())
    gamer.update(level=3, coins=100, items={'Парфюм': {'Paper Dove': 1}})
    assert game(tmp_path, a, ia, user, 'init', source={'gamer': gamer}) is True
    command(tmp_path, a, ia, user, 'begin', now=NOW)
    emit_game(client, tmp_path, token, a, ia, user, amk)
    for path, identity in devices:
        _declare_merge_reader(client, headers, identity)
        receive_mixed(client, tmp_path, token, path, identity, user, amk)
    expected = dict(projections(a))
    expected['account']['coins'] = '1571.000000'  # 100 + one sale (1500) - one purchase (29)
    expected['account']['inventory'] = [dict(category='Зелья', item_id='Микро зелье здоровья', count=1)]

    # B sells the same last bottle without pulling A's changes. A's purchase
    # descends from the superseded sale and must still be counted exactly once.
    actions = []
    for path, identity in devices:
        assert game(tmp_path, path, identity, user, 'inventory', category='Парфюм',
                    item_id='Paper Dove', count=1, operation='sell')['ok']
        actions.extend(emit_game(client, tmp_path, token, path, identity, user, amk))
        if path == a:
            assert game(tmp_path, a, ia, user, 'inventory', category='Зелья',
                        item_id='Микро зелье здоровья', count=1, operation='buy')['ok']
            actions.extend(emit_game(client, tmp_path, token, a, ia, user, amk))
    first_sale, purchase, second_sale = [body['items'][0]['event']['event_id'] for _, body in actions]
    for path, identity in devices:
        assert 'conflict_preserved' in receive_mixed(client, tmp_path, token, path, identity, user, amk)
    assert command(tmp_path, a, ia, user, 'reconcile', now=NOW) == {'queued': 1, 'pending': True, 'archived': 1}
    (decision, url, body), = _game_requests(tmp_path, a, ia, user, amk)
    assert decision['event']['version'] == 21 and url.endswith('?native_game_version=21')
    assert decision['event']['action'] == dict(kind='merge', selected_event_id=second_sale)
    assert set(decision['event']['header']['parents']) == {purchase, second_sale}
    assert emit_game(client, tmp_path, token, a, ia, user, amk) == [(url, body)]
    for path, identity in devices:
        assert receive_mixed(client, tmp_path, token, path, identity, user, amk) == ['applied']
        assert command(tmp_path, path, identity, user, 'reconcile', now=NOW) == {'queued': 0, 'pending': False}
        assert dict(projections(path)) == expected
        command(tmp_path, path, identity, user, 'rebuild', owner_key='account')
        assert dict(projections(path)) == expected
        state = game(tmp_path, path, identity, user, 'state')['gamer']
        assert state['coins'] == 1571 and not state['items'].get('Парфюм')
        assert state['items']['Зелья'] == {'Микро зелье здоровья': 1}
        with sqlite3.connect(path) as db:
            assert db.execute('SELECT count(*) FROM cloud_game_snapshots WHERE event_id IN (?, ?, ?)',
                              (first_sale, purchase, second_sale)).fetchone()[0] == 3
            proof = db.execute('SELECT canonical_frame,nonce,ciphertext FROM cloud_game_apply_ledger WHERE event_id=?',
                               (decision['event']['header']['event_id'],)).fetchall()
            assert proof == [(bytes(decision['frame']), bytes(decision['nonce']), bytes(decision['ciphertext']))]


def test_game_merge_independent_genesis_counts_starting_balance_once(cloud_client, tmp_path):
    client, _, user, token, headers, a, ia, b, ib, amk, _ = _game_pair(cloud_client, tmp_path)
    devices = [(a, ia), (b, ib)]
    gamer = json.loads((ROOT / 'frontend/src/cloud/__fixtures__/gameLegacyDefaultsV1.json').read_text())
    gamer.update(coins=1_000_000)
    # Each device imported the same legacy save before learning about its peer.
    roots = set()
    for path, identity in devices:
        _declare_merge_reader(client, headers, identity)
        assert game(tmp_path, path, identity, user, 'init', source={'gamer': gamer}) is True
        command(tmp_path, path, identity, user, 'begin', now=NOW)
        for _, body in emit_game(client, tmp_path, token, path, identity, user, amk):
            event = body['items'][0]['event']
            if event['entity_type'] == 'account_game':
                roots.add(event['event_id'])
    assert len(roots) == 2
    for path, identity in devices:
        assert 'conflict_preserved' in receive_mixed(client, tmp_path, token, path, identity, user, amk)
    # The project has its own independent genesis pair. Its decision stays v1.
    decisions = set()
    for _ in range(2):
        assert command(tmp_path, a, ia, user, 'reconcile', now=NOW) == {'queued': 1, 'pending': True}
        pending, = command(tmp_path, a, ia, user, 'pending', sealed=False)
        event = pending['event']
        decisions.add((event['header']['scope'], event['version'], event['action']['kind']))
        if event['header']['scope'] == 'account':
            assert set(event['header']['parents']) == roots
        assert len(emit_game(client, tmp_path, token, a, ia, user, amk)) == 1
        for path, identity in devices:
            assert receive_mixed(client, tmp_path, token, path, identity, user, amk) == ['applied']
    assert decisions == {('project', 1, 'resolution'), ('account', 21, 'merge')}
    for path, identity in devices:
        assert command(tmp_path, path, identity, user, 'reconcile', now=NOW) == {'queued': 0, 'pending': False}
        command(tmp_path, path, identity, user, 'rebuild', owner_key='account')
        assert dict(projections(path))['account']['coins'] == '1000000.000000'
        assert game(tmp_path, path, identity, user, 'state')['gamer']['coins'] == 1_000_000
    assert projections(a) == projections(b)


def test_game_merge_retains_global_loss_and_concurrent_purchase(cloud_client, tmp_path):
    client, _, user, token, headers, a, ia, b, ib, amk, _ = _game_pair(cloud_client, tmp_path)
    devices = [(a, ia), (b, ib)]
    gamer = json.loads((ROOT / 'frontend/src/cloud/__fixtures__/gameLegacyDefaultsV1.json').read_text())
    gamer.update(health=10, coins=100)
    # Real purchases process the local calendar. Keep B on the last active day
    # and explicitly advance just A past the missed day while both are offline.
    today = date.today()
    days = [(today - timedelta(days=offset)).isoformat() for offset in (2, 1, 0)]
    lost_day = (today + timedelta(days=2)).isoformat()
    next_day = (today + timedelta(days=3)).isoformat()
    streak = dict(global_streaks=days, max_global_streak=3, global_streak_status='Go')
    assert game(tmp_path, a, ia, user, 'init', source=dict(gamer=gamer, global_streak=streak)) is True
    command(tmp_path, a, ia, user, 'begin', now=NOW)
    emit_game(client, tmp_path, token, a, ia, user, amk)
    for path, identity in devices:
        _declare_merge_reader(client, headers, identity)
        receive_mixed(client, tmp_path, token, path, identity, user, amk)

    assert game(tmp_path, b, ib, user, 'inventory', category='Зелья',
                item_id='Микро зелье здоровья', count=1, operation='buy')['ok']
    assert game(tmp_path, a, ia, user, 'loss', writing_day=lost_day, now=f'{lost_day}T00:00:00.000000Z') is True
    expected = dict(projections(a))
    expected['account']['coins'] = '71.000000'
    expected['account']['inventory'] = [dict(category='Зелья', item_id='Микро зелье здоровья', count=1)]
    assert expected['account']['health'] == '0.000000'
    for (path, identity), kind in zip(devices, ('global_streak', 'inventory'), strict=True):
        pending, = command(tmp_path, path, identity, user, 'pending', sealed=False)
        assert pending['event']['action']['kind'] == kind
        assert len(emit_game(client, tmp_path, token, path, identity, user, amk)) == 1
    for path, identity in devices:
        assert 'conflict_preserved' in receive_mixed(client, tmp_path, token, path, identity, user, amk)
    assert command(tmp_path, b, ib, user, 'reconcile', now=f'{lost_day}T00:00:01.000000Z') == {'queued': 1, 'pending': True}
    assert len(emit_game(client, tmp_path, token, b, ib, user, amk)) == 1
    for path, identity in devices:
        assert receive_mixed(client, tmp_path, token, path, identity, user, amk) == ['applied']
        assert dict(projections(path)) == expected
        state = game(tmp_path, path, identity, user, 'state')
        assert state['gamer']['health'] == 0
        assert sum(item['fields']['notification_id'].startswith('streak-loss:')
                   for item in state['notifications']['new']) == 1
        assert game(tmp_path, path, identity, user, 'loss', writing_day=next_day, now=f'{next_day}T00:00:00.000000Z') is False
        assert command(tmp_path, path, identity, user, 'pending', sealed=False) == []


def test_same_streak_loss_on_two_devices_preserves_sealed_purchase_after_409(cloud_client, tmp_path):
    client, _, user, token, headers, a, ia, b, ib, amk, _ = _game_pair(cloud_client, tmp_path)
    devices = [(a, ia), (b, ib)]
    gamer = json.loads((ROOT / 'frontend/src/cloud/__fixtures__/gameLegacyDefaultsV1.json').read_text())
    gamer.update(health=10, coins=100)
    streak = dict(global_streaks=['2026-10-01', '2026-10-02', '2026-10-03'],
                  max_global_streak=3, global_streak_status='Go')
    assert game(tmp_path, a, ia, user, 'init', source=dict(gamer=gamer, global_streak=streak)) is True
    command(tmp_path, a, ia, user, 'begin', now=NOW)
    emit_game(client, tmp_path, token, a, ia, user, amk)
    for (path, identity), day in zip(devices, ('2026-10-05', '2026-10-06'), strict=True):
        receive_mixed(client, tmp_path, token, path, identity, user, amk)
        assert game(tmp_path, path, identity, user, 'loss', writing_day=day, now=f'{day}T00:00:00.000000Z') is True
    assert projections(a) == projections(b)
    assert game(tmp_path, b, ib, user, 'inventory', category='Зелья',
                item_id='Микро зелье здоровья', count=1, operation='buy')['ok']
    expected = projections(b)

    # Both devices have sealed the same loss independently. B has also spent
    # coins in a child event before learning that A reached the server first.
    (first, endpoint, body), = _game_requests(tmp_path, a, ia, user, amk)
    pending = {item['event']['action']['kind']: (item, url, data)
               for item, url, data in _game_requests(tmp_path, b, ib, user, amk)}
    second, url, data = pending['global_streak']
    purchase, purchase_url, purchase_data = pending['inventory']
    loss_id = first['event']['header']['event_id']
    assert first['event']['version'] == second['event']['version'] == 2
    assert first['event']['action']['writing_day'] != second['event']['action']['writing_day']
    assert second['event']['header']['event_id'] == loss_id
    assert purchase['event']['header']['parents'] == [loss_id]
    assert first['ciphertext'] != second['ciphertext']
    assert emit_game(client, tmp_path, token, a, ia, user, amk) == [(endpoint, body)]
    denied = client.post(url, headers=headers, json=data)
    assert denied.status_code == 409 and denied.json()['detail']['code'] == 'sync_event_id_conflict'
    assert len(command(tmp_path, b, ib, user, 'pending', sealed=True)) == 2

    for path, identity in devices:
        assert receive_mixed(client, tmp_path, token, path, identity, user, amk) == ['applied']
        with sqlite3.connect(path) as db:
            proof = db.execute('SELECT canonical_frame,nonce,ciphertext FROM cloud_game_apply_ledger WHERE event_id=?',
                               (loss_id,)).fetchall()
            assert proof == [(bytes(first['frame']), bytes(first['nonce']), bytes(first['ciphertext']))]
    assert projections(b) == expected
    assert command(tmp_path, b, ib, user, 'pending', sealed=True) == [purchase]
    assert emit_game(client, tmp_path, token, b, ib, user, amk) == [(purchase_url, purchase_data)]
    for path, identity in devices:
        assert receive_mixed(client, tmp_path, token, path, identity, user, amk) == ['applied']
        assert command(tmp_path, path, identity, user, 'reconcile', now=NOW) == {'queued': 0, 'pending': False}
        command(tmp_path, path, identity, user, 'rebuild', owner_key='account')
        assert projections(path) == expected
        state = game(tmp_path, path, identity, user, 'state')
        assert state['gamer']['health'] == 0 and state['gamer']['coins'] == 71
        assert state['gamer']['items']['Зелья']['Микро зелье здоровья'] == 1
        assert sum(n['fields']['notification_id'].startswith('streak-loss:') for n in state['notifications']['new']) == 1


def test_writing_perfume_follows_purchase_and_sale_across_devices(cloud_client, tmp_path):
    client, _, user, token, _, a, ia, b, ib, amk, _ = _game_pair(cloud_client, tmp_path)
    gamer = json.loads((ROOT / 'frontend/src/cloud/__fixtures__/gameLegacyDefaultsV1.json').read_text())
    gamer.update(level=3, coins=10000)
    assert game(tmp_path, a, ia, user, 'init', source={'gamer': gamer}) is True
    command(tmp_path, a, ia, user, 'begin', now=NOW)

    def exchange(path, identity):
        emit_game(client, tmp_path, token, path, identity, user, amk)
        for target, device in ((a, ia), (b, ib)):
            receive_mixed(client, tmp_path, token, target, device, user, amk)
        assert projections(a) == projections(b)

    exchange(a, ia)
    for operation, total, xp, coins in [('buy', 120, 110, 2.2), ('sell', 140, 100, 2)]:
        for item in ('Lavender Margins', 'Paper Dove'):
            result = game(tmp_path, a, ia, user, 'inventory', category='Парфюм',
                          item_id=item, count=1, operation=operation)
            assert result['ok']
            exchange(a, ia)
        previous = game(tmp_path, b, ib, user, 'state')['gamer']
        heads = progress(tmp_path, b, ib, user, 'view')['owners'][0]['tips']
        change = progress(tmp_path, b, ib, user, 'manual', expected=heads, total=total)
        assert 'entry' in change
        assert game(tmp_path, b, ib, user, 'process')['processed'] == 1
        emit_progress(client, tmp_path, token, b, ib, user, amk)
        exchange(b, ib)
        confirmed = game(tmp_path, a, ia, user, 'state')['gamer']
        assert confirmed['exp'] - previous['exp'] == xp
        assert confirmed['coins'] == round(previous['coins'] + coins, 1)
        assert confirmed['cf']['exp']['value'] == 1
        assert confirmed['cf']['coins']['value'] == 1


def test_legacy_bonus_snapshot_retries_and_restores_without_rewards(cloud_client, tmp_path):
    client, _, user, token, headers, a, ia, b, ib, amk, boot = _game_pair(cloud_client, tmp_path)
    for identity in (ia, ib):
        caps = declaration(identity['device_id'])
        caps['account']['legacy_buff_events'] = True
        assert client.put('/api/v3/sync/encrypted/game-reader-capabilities',
                          headers=headers, json=caps).status_code == 204
    source = dict(gamer=json.loads((ROOT/'frontend/src/cloud/__fixtures__/gameLegacyDefaultsV1.json').read_text()))
    bonus = dict(name='⭐️ Квестовая специализация: опыт', description='test bonus',
                 source='Квест', stackable=True, target_cf='exp', value=0.465,
                 buff_type='positive', duration_minutes=None, end_time=None,
                 start_time={'__type__':'datetime','value':'2026-07-14T23:47:49.846175'})
    source['gamer'].update(buffs=[{'__type__':'game_data.Buff','fields':bonus}], exp=1000, coins=80)
    assert game(tmp_path, a, ia, user, 'init', source=source) is True
    command(tmp_path, a, ia, user, 'begin', now=NOW)
    command(tmp_path, a, ia, user, 'begin', now=NOW)
    sent = emit_game(client, tmp_path, token, a, ia, user, amk, lose=True)
    assert len(sent) == 2
    assert any('native_game_version=18' in path for path, _ in sent)
    for path, identity in ((a, ia), (b, ib)):
        receive_mixed(client, tmp_path, token, path, identity, user, amk)
        assert all(o['state']=='active' for o in command(tmp_path,path,identity,user,'view')['owners'])
        gamer = game(tmp_path, path, identity, user, 'state')['gamer']
        assert gamer['exp'] == 1000 and gamer['coins'] == 80
        assert len(gamer['buffs']) == 1
        assert gamer['buffs'][0]['fields'] == dict(bonus, start_time=bonus['start_time']['value'])
    assert projections(a) == projections(b)


def test_legacy_deposit_return_once_across_devices(cloud_client, tmp_path):
    client, _, user, token, headers, a, ia, b, ib, amk, _ = _game_pair(cloud_client, tmp_path)
    for identity in (ia, ib):
        caps = declaration(identity['device_id'])
        caps['account'].update(legacy_buff_events=True, savings_events=True)
        assert client.put('/api/v3/sync/encrypted/game-reader-capabilities',
                          headers=headers, json=caps).status_code == 204
    gamer = json.loads((ROOT/'frontend/src/cloud/__fixtures__/gameLegacyDefaultsV1.json').read_text())
    opened = dict(__type__='date', value='2020-09-04')
    paid = dict(__type__='date', value='2020-09-07')
    gamer['coins'] = 80
    gamer['bank_account']['fields']['deposit'] = dict(__type__='game_data.Deposit', fields=dict(
        give_date=opened, deposit_sum=500000, days_until_return=30, interest_rate_on_deposit=0.548,
        interest=79499.2, withdrawn_interest=8265.1, last_interest_notice_date=paid,
        last_interest_withdraw_date=paid, interest_withdrawals=[dict(date=paid, amount=8265.1)],
        topups=[], allow_interest_withdrawal=True))
    assert game(tmp_path, a, ia, user, 'init', source=dict(gamer=gamer)) is True
    command(tmp_path, a, ia, user, 'begin', now=NOW)
    emit_game(client, tmp_path, token, a, ia, user, amk)
    for path, identity in ((a, ia), (b, ib)):
        receive_mixed(client, tmp_path, token, path, identity, user, amk)
    game(tmp_path, a, ia, user, 'bank_process')
    game(tmp_path, a, ia, user, 'bank_process')
    sent = emit_game(client, tmp_path, token, a, ia, user, amk, lose=True)
    assert len(sent) == 1 and 'native_game_version=19' in sent[0][0]
    for path, identity in ((a, ia), (b, ib)):
        receive_mixed(client, tmp_path, token, path, identity, user, amk)
        restored = game(tmp_path, path, identity, user, 'state')['gamer']
        assert restored['coins'] == 579579.2
        fields = restored['bank_account']['fields']
        assert fields['deposit'] is None and len(fields['deposit_history']) == 1
        assert fields['deposit_history'][0]['original_deposit'] == gamer['bank_account']['fields']['deposit']
    assert projections(a) == projections(b)


def test_local_activity_day_reaches_second_device_without_the_local_project(cloud_client, tmp_path):
    client, engine, user, token, headers, a, ia, b, ib, amk, _ = _game_pair(cloud_client, tmp_path)
    command(tmp_path, a, ia, user, 'begin', now=NOW)
    emit_game(client, tmp_path, token, a, ia, user, amk)
    for path, identity in ((a, ia), (b, ib)):
        receive_mixed(client, tmp_path, token, path, identity, user, amk)
        caps = declaration(identity['device_id'])
        caps['account'].update(streak_reward_events=True, activity_events=True, local_streak_events=True)
        assert client.put(GAME_READERS, headers=headers, json=caps).status_code == 204
    with engine.connect() as db:
        cursor = db.scalar(text('SELECT current_sequence FROM sync_user_state'))
    # The built-in project's stages have no streak of their own.
    project = dict(id='private-project', name='Общий проект', infinite=True, unit='symbols',
                   status='активен', stages_enabled=True, streak_enabled=True)
    stage = dict(id='private-stage', name='Local manuscript', infinite=True, unit='symbols',
                 status='активен', work_method='manual', streak_enabled=False)
    with sqlite3.connect(a) as db:
        register_remote_apply_authorization_guard(db)
        db.executemany('INSERT OR REPLACE INTO settings(key,value_json) VALUES(?,?)',
                       [('global_streak', 'true'), ('game_mode', 'true'),
                        ('streak_mode', '"activity"'), ('streak_min_symbols', '100')])
        db.execute('INSERT INTO projects(id,name,infinite,unit,status,payload_json) VALUES(?,?,1,?,?,?)',
                   (project['id'], project['name'], project['unit'], project['status'], json.dumps(project)))
        db.execute('INSERT INTO project_order VALUES(?,1)', (project['id'],))
        db.execute('INSERT INTO stages(id,project_id,name,infinite,unit,status,payload_json) VALUES(?,?,?,1,?,?,?)',
                   (stage['id'], project['id'], stage['name'], stage['unit'], stage['status'], json.dumps(stage)))
        db.execute('INSERT INTO stage_order VALUES(?,?,0)', (stage['id'], project['id']))
    result = _native_bridge(tmp_path, dict(action='progress', database_path=str(a), step='manual',
        local_account_id=ia['local_account_id'], device_id=ia['device_id'], canonical_user_id=user,
        project_id=project['id'], stage_id=stage['id'], total=100, expected=[]))
    day = result['entry']['writing_day']
    (pending, endpoint, body), = _game_requests(tmp_path, a, ia, user, amk)
    event = pending['event']
    assert endpoint.endswith('/account/push?native_game_version=25')
    assert event['action']['kind'] == 'local_activity_day' and event['action']['writing_day'] == day
    assert event['action']['rewards_enabled'] is True
    for value in (project['id'], project['name'], stage['id'], stage['name']):
        assert value not in json.dumps(event, ensure_ascii=False)
    client.headers.update({'X-Worta-Game-Reader': '24', 'X-Worta-Local-Streak-Reader': '1'})
    assert emit_game(client, tmp_path, token, a, ia, user, amk, lose=True) == [(endpoint, body)]
    for path, identity in ((a, ia), (b, ib)):
        assert receive_mixed(client, tmp_path, token, path, identity, user, amk) == ['applied']
    assert projections(a) == projections(b)
    assert dict(projections(b))['account']['global_streak']['last_reward_day'] == day
    with engine.connect() as db:
        assert db.execute(text('SELECT entity_type,project_id FROM sync_events WHERE server_sequence>:cursor'),
                          dict(cursor=cursor)).all() == [('account_game', None)]
    with sqlite3.connect(a) as db:
        local = db.execute('SELECT payload_json FROM projects WHERE id=?', (project['id'],)).fetchone()
        assert json.loads(local[0])['streaks'] == [dict(__type__='date', value=day)]
    with sqlite3.connect(b) as db:
        assert db.execute('SELECT 1 FROM projects WHERE id=?', (project['id'],)).fetchone() is None


def test_game_real_postgresql_two_devices_reward_once_and_bidirectional(cloud_client, tmp_path):
    client, engine, user, token, headers, a, ia, b, ib, amk, boot = _game_pair(cloud_client, tmp_path)
    for identity in (ia, ib):
        caps = declaration(identity['device_id'])
        caps['account'].update(streak_reward_events=True, activity_events=True)
        assert client.put(GAME_READERS, headers=headers, json=caps).status_code == 204
    source = dict(gamer=json.loads((ROOT/'frontend/src/cloud/__fixtures__/gameLegacyDefaultsV1.json').read_text()))
    source['gamer'].update(coins=80, exp=1000, complete_bonus_projects=['project:old-local'])
    source['gamer']['items'].setdefault('Зелья', {})['Микро зелье здоровья'] = 2
    source['project_game_state'] = {f'project:{PROJECT_ID}':dict(streaks=['2026-10-01','2026-10-02'], max_streak=2, streak_status=True)}
    source['global_streak'] = dict(global_streaks=['2026-10-02'], max_global_streak=1, global_streak_status=True)
    assert game(tmp_path, a, ia, user, 'init', source=source) is True
    assert command(tmp_path, a, ia, user, 'pending', sealed=False) == []
    before = game(tmp_path, a, ia, user, 'state')['gamer']['coins']
    command(tmp_path, a, ia, user, 'begin', now=NOW)
    requests = emit_game(client, tmp_path, token, a, ia, user, amk, lose=True)
    assert len(requests) == 2
    for path, identity in ((a, ia), (b, ib)):
        receive_mixed(client, tmp_path, token, path, identity, user, amk)
        assert all(o['state']=='active' for o in command(tmp_path,path,identity,user,'view')['owners'])
    assert projections(a) == projections(b)
    assert game(tmp_path, a, ia, user, 'state')['gamer']['coins'] == before
    for index, (path, identity, total) in enumerate(((a, ia, 120), (b, ib, 130), (a, ia, 1900)), 1):
        heads = progress(tmp_path, path, identity, user, 'view')['owners'][0]['tips']
        result = progress(tmp_path, path, identity, user, 'manual', expected=heads, total=total)
        assert 'entry' in result, result
        if index == 3:
            # The Python HTTP compatibility consumer uses the same durable pair,
            # but retains its historical raw-XP rule rather than native leveling.
            from nfprogress.core.game_state import GameEventConsumer
            assert GameEventConsumer(path.parent).process_pending() == dict(processed=1, failed=0)
            assert GameEventConsumer(path.parent).process_pending() == dict(processed=0, failed=0)
            state = game(tmp_path,path,identity,user,'state')['gamer']
            assert state['exp'] == 10000 and state['level'] == 1
        else:
            assert game(tmp_path, path, identity, user, 'process')['processed'] == 1
        with sqlite3.connect(path) as db:
            assert db.execute('SELECT count(*) FROM cloud_game_rewards').fetchone()[0] == index
        emit_progress(client, tmp_path, token, path, identity, user, amk)
        requests += emit_game(client, tmp_path, token, path, identity, user, amk, lose=True)
        if index==1:
            # An independently processed legacy Note is beyond the Progress/G/R
            # dependency hole in the same account-wide sequence.
            from test_cloud_c18_content_note_acceptance import note
            payload=note('game-ack-note',fmt='html');payload.pop('revision')
            payload['updated_at']=NOW
            sealed=_crypto_bridge(tmp_path,dict(action='seal',canonical_user_id=user,
                device_id=identity['device_id'],amk=amk,note=payload,
                event=dict(event_id=str(uuid4()),project_id=PROJECT_ID,entity_id=payload['id'],
                    entity_type='note',operation='upsert',revision=1,updated_at=NOW,deleted_at=None)))
            body=sealed['push'];body.update(protocol_version=3,encrypted_sync_version=3)
            response=client.post('/api/v3/sync/encrypted/push',headers=headers,json=body)
            assert response.status_code==200,response.text
        for target, device in ((a, ia), (b, ib)):
            receive_mixed(client, tmp_path, token, target, device, user, amk, game_first=True)
            assert game(tmp_path, target, device, user, 'process')['processed'] == 0
        assert projections(a) == projections(b)
    for endpoint, body in requests:
        replay = client.post(endpoint, headers=headers, json=body)
        assert replay.status_code == 200 and replay.json()['results'][0]['duplicate']
    for path, identity in ((a, ia), (b, ib)):
        receive_mixed(client, tmp_path, token, path, identity, user, amk)
        with sqlite3.connect(path) as db:
            assert db.execute('SELECT count(*) FROM cloud_game_rewards').fetchone()[0] == 3
            assert db.execute('SELECT count(*) FROM cloud_game_local_mutations').fetchone()[0] == 0
        assert progress(tmp_path, path, identity, user, 'ack')['candidate_cursor'] > 0
    # Registering a Progress-only third reader pauses BOTH frozen Game halves.
    c = str(uuid4())
    assert client.put(f'/api/v1/sync/devices/{c}', headers=headers).status_code == 200
    support(client, headers, c)
    assert client.post('/api/v3/sync/encrypted/reader-ready', headers=headers,
        json=dict(device_id=c, reader_transport_version=3)).status_code == 204
    completed = game(tmp_path, a, ia, user, 'complete')
    assert 'error' not in completed, completed
    assert game(tmp_path, a, ia, user, 'process')['processed'] == 1
    publish(client, tmp_path, token, a, ia, user, amk)
    frozen = emit_game(client,tmp_path,token,a,ia,user,amk,expected_status=409)
    assert len(frozen) == 2
    with engine.connect() as db:
        # The overdue one-day global series now emits its own loss event.
        assert db.execute(text("SELECT count(*) FROM sync_events WHERE entity_type IN ('project_game','account_game')")).scalar() == 9
    assert client.get('/api/v3/sync/encrypted/progress-reader-capabilities', headers=headers).json()['ready']
    caps = declaration(c)
    caps['account'].update(streak_reward_events=True, activity_events=True)
    assert client.put(GAME_READERS, headers=headers, json=caps).status_code == 204
    # Ordinary completion resumes the exact pending pair after C upgrades.
    assert emit_game(client, tmp_path, token, a, ia, user, amk, lose=True) == frozen
    for path, identity in ((a, ia), (b, ib)):
        receive_mixed(client, tmp_path, token, path, identity, user, amk, game_first=True)
    assert projections(a) == projections(b)
    with sqlite3.connect(a) as db:
        assert db.execute('SELECT count(*) FROM cloud_game_rewards').fetchone()[0] == 4

    # Two ordinary purchases from the same causal balance preserve both branches.
    for path, identity in ((a, ia), (b, ib)):
        game(tmp_path, path, identity, user, 'inventory', category='Зелья',
            item_id='Микро зелье здоровья', count=1, operation='buy')
        emit_game(client, tmp_path, token, path, identity, user, amk)
    for path, identity in ((a, ia), (b, ib)):
        receive_mixed(client, tmp_path, token, path, identity, user, amk)
        owner = next(o for o in command(tmp_path,path,identity,user,'view')['owners'] if o['owner_key']=='account')
        assert owner['state'] == 'conflict' and len(owner['tips']) == 2
    owner = next(o for o in command(tmp_path,a,ia,user,'view')['owners'] if o['owner_key']=='account')
    stale = game(tmp_path,a,ia,user,request=dict(action='decide',owner_key='account',
        expected_tips=owner['tips'][:1],expected_local=owner['local'],
        selected_event_id=owner['tips'][0],now=NOW))
    assert stale['error'] == 'game_noncommutative_conflict'
    command(tmp_path,a,ia,user,'decide',owner_key='account',expected_tips=owner['tips'],
        expected_local=owner['local'],selected_event_id=owner['tips'][0],now=NOW)
    emit_game(client,tmp_path,token,a,ia,user,amk)
    for path, identity in ((a, ia), (b, ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
    assert projections(a) == projections(b)
    owner = next(o for o in command(tmp_path,a,ia,user,'view')['owners'] if o['owner_key']=='account')
    assert owner['state'] == 'active'
    with sqlite3.connect(a) as db:
        target = db.execute('SELECT event_id FROM cloud_game_rewards ORDER BY rowid LIMIT 1').fetchone()[0]
    kwargs = dict(target_action_id=target,expected_tips=owner['tips'],expected_local=owner['local'],now=NOW)
    reversal = command(tmp_path,a,ia,user,'compensate',**kwargs)
    assert command(tmp_path,a,ia,user,'compensate',**kwargs) == reversal
    emit_game(client,tmp_path,token,a,ia,user,amk,lose=True)
    for path, identity in ((a, ia), (b, ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
        with sqlite3.connect(path) as db:
            assert db.execute('SELECT count(*) FROM cloud_game_compensations').fetchone()[0] == 1
            assert db.execute('SELECT count(*) FROM cloud_game_rewards').fetchone()[0] == 4
    assert projections(a) == projections(b)
    # Add a Stage after account/root Game are already active. Explicit migration
    # publishes only its missing genesis and never regenerates either old base.
    from test_cloud_c18_structural_cross_runtime import event, structural, structural_publish
    from test_cloud_c18_structural_integration import publish_pending
    with sqlite3.connect(a) as db:
        proposed = json.loads(db.execute('SELECT payload_json FROM projects').fetchone()[0])
    proposed['stages_enabled'] = True
    native(tmp_path,a,ia,user,'normal_edit',proposed=proposed)
    metadata,_ = publish(client,tmp_path,token,a,ia,user,amk)
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
    stage_event = event(ia,user,boot,metadata['header']['event_id'],entity='S1')
    # The native manual writer uses the actual writing day. Keep the fixture's
    # deadline in the future so the plan remains payable after New Year's Day.
    stage = stage_event['stage']
    stage.update(goal=1000, infinite=False, unit='symbols', work_method='manual',
                 personal_goal=100, deadline=(date.today() + timedelta(days=30)).isoformat())
    with sqlite3.connect(a) as db:
        register_remote_apply_authorization_guard(db)
        db.execute('INSERT INTO stages(id,project_id,name,goal,infinite,unit,status,created_at,payload_json) VALUES(?,?,?,?,?,?,?,?,?)',
            ('S1',PROJECT_ID,stage['name'],1000,0,'symbols',stage['status'],stage['created_at'],json.dumps({**stage,'total':50,'progress_entries':[]})))
        db.execute('INSERT INTO stage_order VALUES(?,?,0)',('S1',PROJECT_ID))
    structural(tmp_path,a,ia,user,'capture',stage_id='S1')
    structural_publish(client,tmp_path,token,a,ia,user,amk,stage_event)
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
    order = event(ia,user,boot,metadata['header']['event_id'],order=['S1'],
        heads={'S1':[stage_event['header']['event_id']]})
    structural_publish(client,tmp_path,token,a,ia,user,amk,order)
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
    with sqlite3.connect(b) as db:
        register_remote_apply_authorization_guard(db)
        db.execute("UPDATE stages SET payload_json=json_set(payload_json,'$.total',0,'$.progress_entries',json('[]')) WHERE id='S1'")
    progress(tmp_path,a,ia,user,'begin')
    emit_progress(client,tmp_path,token,a,ia,user,amk)
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
    command(tmp_path,a,ia,user,'begin',now=NOW)
    assert len(command(tmp_path,a,ia,user,'pending',sealed=False)) == 1
    emit_game(client,tmp_path,token,a,ia,user,amk)
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
    for o in command(tmp_path,a,ia,user,'view')['owners']:
        assert o['state']=='active', o
    # Streak rewards are opt-in on the writing device. B still has to verify
    # these credits against their authenticated sources with its switch off.
    with sqlite3.connect(a) as db:
        db.execute("INSERT OR REPLACE INTO settings(key,value_json) VALUES('global_streak','true')")
    owner = next(o for o in progress(tmp_path,a,ia,user,'view')['owners'] if o['stage_id']=='S1')
    assert 'entry' in progress(tmp_path,a,ia,user,'manual',stage_id='S1',expected=owner['tips'],total=1000)
    assert game(tmp_path,a,ia,user,'process')['processed']==1
    # A writing reward and global streak share one guarded game_state update.
    with sqlite3.connect(a) as db:
        assert db.execute("SELECT COUNT(*) FROM cloud_game_migrations WHERE lifecycle='blocked'").fetchone()[0] == 0
    emit_progress(client,tmp_path,token,a,ia,user,amk)
    # An older reader stalls the new credits. Upgrading must resume the same
    # encrypted events, without rerolling the streak or recomputing its effects.
    previous_reader = declaration(c)
    previous_reader['account']['streak_reward_events'] = True
    assert client.put(GAME_READERS, headers=headers, json=previous_reader).status_code == 204
    # This client also issues the ordinary metadata, structure and progress
    # requests below. Once activity is published they all need the reader.
    client.headers['X-Worta-Game-Reader'] = '24'
    pending = list(_game_requests(tmp_path, a, ia, user, amk))
    assert len(pending) == 3
    events = {item['event']['action']['kind']: item['event'] for item, _, _ in pending}
    assert set(events) == {'writing', 'reward', 'global_streak'}
    assert events['writing']['header']['scope'] == 'project'
    assert events['writing']['header']['stage_id'] == 'S1'
    assert events['writing']['action']['activity_threshold'] is None
    assert events['writing']['action']['rewards_enabled'] is True
    writing_id = events['writing']['header']['event_id']
    assert events['reward']['header']['scope'] == 'account'
    assert events['reward']['action']['project_action_id'] == writing_id
    assert events['reward']['action']['streak_days'] == 1
    assert events['reward']['action']['goal_symbols'] == '100.000000'
    assert events['global_streak']['header']['scope'] == 'account'
    assert events['global_streak']['action']['project_action_ids'] == [writing_id]
    for item, url, body in pending:
        assert item['event']['version'] == 24
        assert url.endswith('?native_game_version=24')
        denied = client.post(url, headers=headers, json=body)
        assert denied.status_code == 409 and denied.json()['detail']['code'] == 'game_readers_not_ready'
    assert client.put(GAME_READERS, headers=headers, json=caps).status_code == 204
    sent = emit_game(client,tmp_path,token,a,ia,user,amk)
    assert sent == [(url, body) for _, url, body in pending]
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk,game_first=True)
    completed = game(tmp_path,a,ia,user,'complete',stage_id='S1')
    assert 'error' not in completed,completed
    assert game(tmp_path,a,ia,user,'process')['processed']==1
    (completion_credit,) = [row['event'] for row in command(tmp_path, a, ia, user, 'pending', sealed=False)
                            if row['event']['header']['scope'] == 'account']
    assert completion_credit['version'] == 23
    assert completion_credit['action']['streak_days'] == 1
    assert float(completion_credit['action']['reward']['experience']) > 0
    publish_pending(client,tmp_path,token,a,ia,user,amk)
    assert len(emit_game(client,tmp_path,token,a,ia,user,amk,lose=True)) == 2
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk,game_first=True)
        assert game(tmp_path,path,identity,user,'process')['processed']==0
        with sqlite3.connect(path) as db:
            assert db.execute('SELECT count(*) FROM cloud_game_rewards').fetchone()[0]==6
    assert projections(a)==projections(b)
    # Renaming owners cannot reopen their stable completion claim.
    with sqlite3.connect(a) as db:
        proposed=json.loads(db.execute('SELECT payload_json FROM projects').fetchone()[0])
    proposed['name']='Renamed project'
    native(tmp_path,a,ia,user,'normal_edit',proposed=proposed)
    publish(client,tmp_path,token,a,ia,user,amk)
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
    with sqlite3.connect(a) as db:
        proposed=json.loads(db.execute("SELECT payload_json FROM stages WHERE id='S1'").fetchone()[0])
    proposed['name']='Renamed stage'
    structural(tmp_path,a,ia,user,'edit',stage_id='S1',proposed=proposed)
    publish_pending(client,tmp_path,token,a,ia,user,amk)
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
        assert command(tmp_path,path,identity,user,'pending',sealed=False)==[]
    before_delete=projections(a)
    owner=next(o for o in progress(tmp_path,a,ia,user,'view')['owners'] if o['stage_id']=='S1')
    selected=owner['tips'][0]
    target=next(v for v in owner['versions'] if v['event_id']==selected)['chain']['entries'][-1]['entry_id']
    deleted=progress(tmp_path,a,ia,user,'decide',decision=dict(project_id=PROJECT_ID,stage_id='S1',
        expected_tips=owner['tips'],expected_local=owner['local'],selected_event_id=selected,
        operation='tombstone',target_entry_id=target,rebased_from=[],corrected_delta=None))
    assert isinstance(deleted,str),deleted
    emit_progress(client,tmp_path,token,a,ia,user,amk)
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
        assert game(tmp_path,path,identity,user,'process')['processed']==0
        assert projections(path)==before_delete
    # Corrupt only a derived compatibility field. Repair uses authenticated
    # history; explicit reconciliation resumes without discarding recovery.
    expected=game(tmp_path,b,ib,user,'state')['gamer']['coins']
    with sqlite3.connect(b) as db:
        register_remote_apply_authorization_guard(db)
        db.execute("UPDATE game_state SET payload_json=json_set(payload_json,'$.gamer.coins',99999)")
    command(tmp_path,b,ib,user,'rebuild',owner_key='account')
    assert game(tmp_path,b,ib,user,'state')['gamer']['coins']==expected
    command(tmp_path,b,ib,user,'begin',now=NOW)
    assert len(command(tmp_path,b,ib,user,'pending',sealed=False))==3
    emit_game(client,tmp_path,token,b,ib,user,amk)
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
        with sqlite3.connect(path) as db:
            assert db.execute('SELECT count(*) FROM cloud_game_rewards').fetchone()[0]==6
        assert all(o['state']=='active' for o in command(tmp_path,path,identity,user,'view')['owners'])
    assert projections(a)==projections(b)
    with sqlite3.connect(b) as db:
        assert db.execute('SELECT count(*) FROM cloud_game_local_mutations').fetchone()[0]==1
    # An authenticated Stage tombstone with unresolved retained children must
    # retain history and reject further unsafe Progress/Game production.
    # Reopen through the ordinary structural writer so the earlier completion
    # read-only guard cannot mask the tombstone dependency guard under test.
    with sqlite3.connect(a) as db:
        proposed=json.loads(db.execute("SELECT payload_json FROM stages WHERE id='S1'").fetchone()[0])
    proposed.update(status='активен',completed_at=None)
    structural(tmp_path,a,ia,user,'edit',stage_id='S1',proposed=proposed)
    publish_pending(client,tmp_path,token,a,ia,user,amk)
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
        assert command(tmp_path,path,identity,user,'pending',sealed=False)==[]
    with sqlite3.connect(a) as db:
        old_stage=json.loads(bytes(db.execute("SELECT e.canonical_frame FROM cloud_sync_structural_tips t JOIN cloud_sync_structural_events e USING(account_id,event_id) WHERE t.entity_type='stage' AND t.entity_id='S1'").fetchone()[0])[20:])
    tombstone=json.loads(json.dumps(old_stage));h=tombstone['header']
    h.update(event_id=str(uuid4()),parent_event_ids=[old_stage['header']['event_id']],
        revision=h['revision']+1,generation=h['generation']+1,operation='delete',updated_at=NOW)
    tombstone.update(stage=None,deleted_at=NOW)
    structural(tmp_path,a,ia,user,'prepare',event=tombstone,expected_tips=h['parent_event_ids'])
    publish_pending(client,tmp_path,token,a,ia,user,amk)
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
        with sqlite3.connect(path) as db:
            assert db.execute('SELECT state FROM cloud_sync_structural_events WHERE event_id=?',(h['event_id'],)).fetchone()[0]=='tombstone_blocked'
            assert db.execute('SELECT count(*) FROM cloud_game_rewards').fetchone()[0]==6
        owner=next(o for o in progress(tmp_path,path,identity,user,'view')['owners'] if o['stage_id']=='S1')
        rejected=progress(tmp_path,path,identity,user,'manual',stage_id='S1',expected=owner['tips'],total=60)
        assert rejected['error']=='stage_tombstone_child_manifest_incomplete',rejected
        assert command(tmp_path,path,identity,user,'pending',sealed=False)==[]
        with sqlite3.connect(path) as db:
            # Reaching the stage target also publishes exactly one growth
            # action (v24), separate from the earlier overdue loss (v2).
            growth = db.execute("""
                SELECT count(*) FROM cloud_game_events
                WHERE json_extract(CAST(substr(canonical_frame,21) AS TEXT),'$.action.kind')='global_streak'
                  AND json_extract(CAST(substr(canonical_frame,21) AS TEXT),'$.version')=24
            """).fetchone()[0]
            assert growth == 1
    with engine.connect() as db:
        assert db.execute(text("SELECT count(*) FROM sync_events WHERE entity_type IN ('project_game','account_game')")).scalar() == 23 + growth
        columns = {r[0] for r in db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='sync_events'"))}
        assert not columns.intersection({'coins','experience','inventory','reward_id','game_action','total_symbols'})


def test_global_loss_without_progress_converges_on_two_devices(cloud_client,tmp_path):
    client, engine = cloud_client
    user = str(create_user(engine));token = login(client).json()['access_token'];headers = _headers(token)
    a, ia = provision(tmp_path, 'game-A', user, True);b, ib = provision(tmp_path, 'game-B', user, False)
    for identity in (ia, ib):
        assert client.put(f"/api/v1/sync/devices/{identity['device_id']}", headers=headers).status_code == 200
    with sqlite3.connect(a) as db:
        register_remote_apply_authorization_guard(db)
        db.execute("UPDATE projects SET goal=1000,infinite=0,payload_json=json_set(payload_json,'$.total',100,'$.progress_entries',json('[]'))")
    boot = bootstrap(tmp_path, a, ia, 'bootstrap_prepare')['bootstrap_id']
    assert client.post(f'/api/v1/cloud/projects/{PROJECT_ID}/bootstrap', headers=headers,
        json=dict(bootstrap_id=boot, device_id=ia['device_id'])).status_code == 200
    bootstrap(tmp_path, a, ia, 'bootstrap_prepare_capture', bootstrap_id=boot, remote_high_water=0)
    assert client.post(f'/api/v1/cloud/projects/{PROJECT_ID}/bootstrap/complete', headers=headers,
        json=dict(bootstrap_id=boot, device_id=ia['device_id'], initial_event_count=0, initial_max_server_sequence=0)).status_code == 200
    bootstrap(tmp_path, a, ia, 'bootstrap_confirm_active', bootstrap_id=boot, remote_high_water=0)
    assert client.post('/api/v2/sync/encrypted/cutover', headers=headers, json=dict(expected_cutover_epoch=0)).status_code == 200
    for identity in (ia, ib):
        assert client.post('/api/v3/sync/encrypted/reader-ready', headers=headers,
            json=dict(device_id=identity['device_id'], reader_transport_version=3)).status_code == 204
    assert client.post('/api/v3/sync/encrypted/cutover', headers=headers, json=dict(expected_cutover_epoch=1)).status_code == 200
    amk = list(os.urandom(32));native(tmp_path, a, ia, user, 'begin')
    meta, _ = publish(client, tmp_path, token, a, ia, user, amk)
    assert sync(client, tmp_path, token, a, ia, user, amk)['view']['state'] == 'active'
    bootstrap(tmp_path, b, ib, 'bootstrap_import', bootstrap_id=boot, remote_high_water=1,
        display_name=meta['metadata']['name'], authenticated_metadata=meta['metadata'])
    assert sync(client, tmp_path, token, b, ib, user, amk)['view']['state'] == 'active'
    for path, identity in ((a, ia), (b, ib)):
        support(client, headers, identity['device_id'])
        assert game(tmp_path, path, identity, user, 'init') is True
        assert client.put('/api/v3/sync/encrypted/game-reader-capabilities', headers=headers,
            json=declaration(identity['device_id'])).status_code == 204
    with sqlite3.connect(b) as db:
        register_remote_apply_authorization_guard(db)
        db.execute("UPDATE projects SET payload_json=json_set(payload_json,'$.total',0,'$.progress_entries',json('[]'))")
    progress(tmp_path, a, ia, user, 'begin');emit_progress(client, tmp_path, token, a, ia, user, amk)
    for path, identity in ((a, ia), (b, ib)):
        assert receive_progress(client, tmp_path, token, path, identity, user, amk) == ['applied']
    source = dict(gamer=json.loads((ROOT/'frontend/src/cloud/__fixtures__/gameLegacyDefaultsV1.json').read_text()))
    source['global_streak'] = dict(global_streaks=['2026-10-01','2026-10-02','2026-10-03'],
                                   max_global_streak=3,global_streak_status='Go')
    assert game(tmp_path,a,ia,user,'init',source=source) is True
    command(tmp_path,a,ia,user,'begin',now=NOW)
    assert len(emit_game(client,tmp_path,token,a,ia,user,amk)) == 2
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
    assert projections(a) == projections(b)
    before = game(tmp_path,a,ia,user,'state')
    assert before['gamer']['health'] == 100
    assert game(tmp_path,a,ia,user,'loss',writing_day='2026-10-04',now='2026-10-04T00:00:00.000000Z') is False
    assert game(tmp_path,a,ia,user,'loss',writing_day='2026-10-05',now='2026-10-05T00:00:00.000000Z') is True
    pending=command(tmp_path,a,ia,user,'pending',sealed=False)
    assert len(pending)==1 and pending[0]['event']['action']['project_action_ids']==[]
    requests=emit_game(client,tmp_path,token,a,ia,user,amk)
    assert len(requests)==1
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
        assert game(tmp_path,path,identity,user,'state')['gamer']['health']==85
        assert game(tmp_path,path,identity,user,'state')['notifications']['new'][0]['fields']['notification_id'].startswith('streak-loss:')
        assert game(tmp_path,path,identity,user,'loss',writing_day='2026-10-06',now='2026-10-06T00:00:00.000000Z') is False
    assert projections(a)==projections(b)
    assert command(tmp_path,b,ib,user,'pending',sealed=False)==[]
    for endpoint,body in requests:
        response=client.post(endpoint,headers=headers,json=body)
        assert response.status_code==200 and response.json()['results'][0]['duplicate']
    for path,identity in ((a,ia),(b,ib)):
        receive_mixed(client,tmp_path,token,path,identity,user,amk)
        assert game(tmp_path,path,identity,user,'state')['gamer']['health']==85
    heads=progress(tmp_path,a,ia,user,'view')['owners'][0]['tips']
    assert 'entry' in progress(tmp_path,a,ia,user,'manual',expected=heads,total=120)
    assert game(tmp_path,a,ia,user,'process')['processed']==1
    assert game(tmp_path,a,ia,user,'state')['gamer']['health']==85
    with sqlite3.connect(a) as db:
        assert db.execute("SELECT COUNT(*) FROM cloud_game_events WHERE json_extract(CAST(substr(canonical_frame,21) AS TEXT),'$.action.kind')='global_streak'").fetchone()[0]==1
