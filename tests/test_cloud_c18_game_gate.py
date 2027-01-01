"""Real PostgreSQL declaration gate; production Game reader activation is separate."""
from copy import deepcopy
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import inspect, text

from backend.app.cloud.schemas import GameReaderCapabilities
from test_cloud_auth import (accept_current_legal_documents, cloud_client,
                             migrated_database, create_user, login)
from test_cloud_c15_headless_cross_runtime import ROOT, _headers
from test_cloud_c18_progress_acceptance import support

PATH = '/api/v3/sync/encrypted/game-reader-capabilities'


def declaration(device):
    def reader(codec):
        return dict(frame_version=1, codec_id=codec, codec_version=2 if codec == 13 else 1,
                    reader_version=2 if codec == 13 else 1, compression_zero=True)
    return dict(device_id=device, project=reader(12), account=reader(13))


def test_game_capability_strict_schema():
    body = declaration(str(uuid4()))
    for field in ('merge_events', 'reconcile_events', 'auto_freeze_events', 'streak_reward_events', 'activity_events'):
        assert getattr(GameReaderCapabilities.model_validate(body).account, field) is False
        for domain, value in (('project', True), ('account', 1), ('account', 'true'), ('account', None)):
            invalid = deepcopy(body)
            invalid[domain][field] = value
            with pytest.raises(ValueError):
                GameReaderCapabilities.model_validate(invalid)
    for domain in ('project', 'account'):
        for change in ({'codec_id': 8}, {'frame_version': True},
                       {'codec_version': 1.0}, {'reader_version': 3},
                       {'compression_zero': 1}, {'balance': 10}):
            invalid = deepcopy(body)
            invalid[domain].update(change)
            with pytest.raises(ValueError):
                GameReaderCapabilities.model_validate(invalid)
    for change in ({'account': None}, {'snapshot': {}}, {'project': {}}):
        with pytest.raises(ValueError):
            GameReaderCapabilities.model_validate({**body, **change})


def test_game_registered_all_device_gate_and_progress_dependency(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    headers = _headers(login(client).json()['access_token'])
    devices = [str(uuid4()) for _ in range(3)]
    for device in devices:
        assert client.put(f'/api/v1/sync/devices/{device}', headers=headers).status_code == 200
        support(client, headers, device)
    assert client.post('/api/v2/sync/encrypted/cutover', headers=headers,
                       json=dict(expected_cutover_epoch=0)).status_code == 200
    for device in devices:
        assert client.post('/api/v3/sync/encrypted/reader-ready', headers=headers,
                           json=dict(device_id=device, reader_transport_version=3)).status_code == 204
    assert client.post('/api/v3/sync/encrypted/cutover', headers=headers,
                       json=dict(expected_cutover_epoch=1)).status_code == 200
    for device in devices[:2]:
        assert client.put(PATH, headers=headers, json=declaration(device)).status_code == 204
    assert client.get(PATH, headers=headers).json() == dict(ready=False, missing_devices=1)
    assert client.get('/api/v3/sync/encrypted/progress-reader-capabilities', headers=headers).json() == dict(ready=True, missing_devices=0)
    third = declaration(devices[2])
    third['account']['reader_version'] = 0
    assert client.put(PATH, headers=headers, json=third).status_code == 204
    assert client.get(PATH, headers=headers).json() == dict(ready=False, missing_devices=1)
    assert client.put(PATH, headers=headers, json=declaration(devices[2])).status_code == 204
    assert client.get(PATH, headers=headers).json() == dict(ready=True, missing_devices=0)
    consumables = PATH + '?web_game_version=4'
    skills = PATH + '?web_game_version=3'
    assert client.get(skills, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request = declaration(device)
        request['account']['skill_events'] = True
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(skills, headers=headers).json() == dict(ready=True, missing_devices=0)
    assert client.get(consumables, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request = declaration(device)
        request['account'].update(skill_events=True, consumable_events=True)
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(consumables, headers=headers).json() == dict(ready=True, missing_devices=0)
    cabinet = PATH + '?web_game_version=5'
    assert client.get(cabinet, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request = declaration(device)
        request['account'].update(skill_events=True, consumable_events=True, cabinet_events=True)
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(cabinet, headers=headers).json() == dict(ready=True, missing_devices=0)
    surge = PATH + '?web_game_version=6'
    assert client.get(surge, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request = declaration(device)
        request['account'].update(skill_events=True, consumable_events=True, cabinet_events=True, creative_surge_events=True)
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(surge, headers=headers).json() == dict(ready=True, missing_devices=0)
    awards = PATH + '?web_game_version=7'
    assert client.get(awards, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request = declaration(device)
        request['account'].update(skill_events=True, consumable_events=True, cabinet_events=True, creative_surge_events=True, awards_events=True)
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(awards, headers=headers).json() == dict(ready=True, missing_devices=0)
    quests = PATH + '?web_game_version=8'
    assert client.get(quests, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request = declaration(device)
        request['account'].update(skill_events=True, consumable_events=True, cabinet_events=True, creative_surge_events=True, awards_events=True, quests_events=True)
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(quests, headers=headers).json() == dict(ready=True, missing_devices=0)
    bank = PATH + '?web_game_version=9'
    assert client.get(bank, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request = declaration(device)
        request['account'].update(skill_events=True, consumable_events=True, cabinet_events=True, creative_surge_events=True, awards_events=True, quests_events=True, bank_events=True)
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(bank, headers=headers).json() == dict(ready=True, missing_devices=0)
    weekly = PATH + '?web_game_version=10'
    assert client.get(weekly, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request = declaration(device)
        request['account'].update(skill_events=True, consumable_events=True, cabinet_events=True, creative_surge_events=True, awards_events=True, quests_events=True, bank_events=True, weekly_events=True)
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(weekly, headers=headers).json() == dict(ready=True, missing_devices=0)
    sessions = PATH + '?web_game_version=11'
    assert client.get(sessions, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request = declaration(device)
        request['account'].update(skill_events=True, consumable_events=True, cabinet_events=True, creative_surge_events=True, awards_events=True, quests_events=True, bank_events=True, weekly_events=True, sessions_events=True)
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(sessions, headers=headers).json() == dict(ready=True, missing_devices=0)
    specialization = PATH + '?web_game_version=12'
    assert client.get(specialization, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request = declaration(device)
        request['account'].update(skill_events=True, consumable_events=True, cabinet_events=True, creative_surge_events=True, awards_events=True, quests_events=True, bank_events=True, weekly_events=True, sessions_events=True, specialization_events=True)
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(specialization, headers=headers).json() == dict(ready=True, missing_devices=0)
    daily = PATH + '?web_game_version=13'
    assert client.get(daily, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request = declaration(device)
        request['account'].update(skill_events=True, consumable_events=True, cabinet_events=True, creative_surge_events=True, awards_events=True, quests_events=True, bank_events=True, weekly_events=True, sessions_events=True, specialization_events=True, daily_events=True)
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(daily, headers=headers).json() == dict(ready=True, missing_devices=0)
    creative = PATH + '?web_game_version=14'
    assert client.get(creative, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request = declaration(device)
        request['account'].update(skill_events=True, consumable_events=True, cabinet_events=True, creative_surge_events=True, awards_events=True, quests_events=True, bank_events=True, weekly_events=True, sessions_events=True, specialization_events=True, daily_events=True, creative_events=True)
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(creative, headers=headers).json() == dict(ready=True, missing_devices=0)
    equipment = PATH + '?web_game_version=15'
    assert client.get(equipment, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request = declaration(device)
        request['account'].update(skill_events=True, consumable_events=True, cabinet_events=True, creative_surge_events=True, awards_events=True, quests_events=True, bank_events=True, weekly_events=True, sessions_events=True, specialization_events=True, daily_events=True, creative_events=True, equipment_events=True)
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(equipment, headers=headers).json() == dict(ready=True, missing_devices=0)
    item_effect = PATH + '?web_game_version=16'
    assert client.get(item_effect, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request = declaration(device)
        request['account'].update(skill_events=True, consumable_events=True, cabinet_events=True, creative_surge_events=True, awards_events=True, quests_events=True, bank_events=True, weekly_events=True, sessions_events=True, specialization_events=True, daily_events=True, creative_events=True, equipment_events=True, item_effect_events=True)
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(item_effect, headers=headers).json() == dict(ready=True, missing_devices=0)
    route_token = PATH + '?web_game_version=17'
    assert client.get(route_token, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request = declaration(device)
        request['account'].update(skill_events=True, consumable_events=True, cabinet_events=True, creative_surge_events=True, awards_events=True, quests_events=True, bank_events=True, weekly_events=True, sessions_events=True, specialization_events=True, daily_events=True, creative_events=True, equipment_events=True, item_effect_events=True, route_token_events=True)
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(route_token, headers=headers).json() == dict(ready=True, missing_devices=0)
    bonuses = PATH + '?web_game_version=18'
    assert client.get(bonuses, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request['device_id'] = device
        request['account']['legacy_buff_events'] = True
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(bonuses, headers=headers).json() == dict(ready=True, missing_devices=0)
    savings = PATH + '?web_game_version=19'
    assert client.get(savings, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request['device_id'] = device
        request['account']['savings_events'] = True
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(savings, headers=headers).json() == dict(ready=True, missing_devices=0)
    merges = PATH + '?web_game_version=20'
    assert client.get(merges, headers=headers).json() == dict(ready=False, missing_devices=3)
    for device in devices:
        request['device_id'] = device
        request['account']['merge_events'] = True
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(merges, headers=headers).json() == dict(ready=True, missing_devices=0)
    reconciliations = PATH + '?web_game_version=21'
    assert client.get(PATH + '?web_game_version=25', headers=headers).status_code == 422
    for missing, device in zip((3, 2, 1), devices):
        assert client.get(reconciliations, headers=headers).json() == dict(ready=False, missing_devices=missing)
        request['device_id'] = device
        request['account']['reconcile_events'] = True
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(reconciliations, headers=headers).json() == dict(ready=True, missing_devices=0)
    freezes = PATH + '?web_game_version=22'
    for missing, device in zip((3, 2, 1), devices):
        assert client.get(freezes, headers=headers).json() == dict(ready=False, missing_devices=missing)
        request['device_id'] = device
        request['account']['auto_freeze_events'] = True
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(freezes, headers=headers).json() == dict(ready=True, missing_devices=0)
    rewards = PATH + '?web_game_version=23'
    for missing, device in zip((3, 2, 1), devices):
        assert client.get(rewards, headers=headers).json() == dict(ready=False, missing_devices=missing)
        request['device_id'] = device
        request['account']['streak_reward_events'] = True
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(rewards, headers=headers).json() == dict(ready=True, missing_devices=0)
    activity = PATH + '?web_game_version=24'
    for missing, device in zip((3, 2, 1), devices):
        assert client.get(activity, headers=headers).json() == dict(ready=False, missing_devices=missing)
        request['device_id'] = device
        request['account']['activity_events'] = True
        assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(activity, headers=headers).json() == dict(ready=True, missing_devices=0)
    del request['account']['activity_events']
    assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(activity, headers=headers).json() == dict(ready=False, missing_devices=1)
    assert client.get(rewards, headers=headers).json() == dict(ready=True, missing_devices=0)
    del request['account']['streak_reward_events']
    assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(rewards, headers=headers).json() == dict(ready=False, missing_devices=1)
    assert client.get(freezes, headers=headers).json() == dict(ready=True, missing_devices=0)
    # A previous build no longer advertises v22, even on an already registered device.
    del request['account']['auto_freeze_events']
    assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(freezes, headers=headers).json() == dict(ready=False, missing_devices=1)
    assert client.get(reconciliations, headers=headers).json() == dict(ready=True, missing_devices=0)
    request['account']['merge_events'] = False
    assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(reconciliations, headers=headers).json() == dict(ready=False, missing_devices=1)
    request['account']['merge_events'] = True
    del request['account']['reconcile_events']
    assert client.put(PATH, headers=headers, json=request).status_code == 204
    assert client.get(reconciliations, headers=headers).json() == dict(ready=False, missing_devices=1)
    assert client.get(merges, headers=headers).json() == dict(ready=True, missing_devices=0)
    assert client.put(PATH, headers=headers, json=declaration(devices[2])).status_code == 204
    assert client.get(merges, headers=headers).json() == dict(ready=False, missing_devices=1)
    assert client.get(skills, headers=headers).json() == dict(ready=False, missing_devices=1)
    assert client.get(PATH, headers=headers).json() == dict(ready=True, missing_devices=0)
    # A v1 reader still declares honestly but cannot authorize v2 publication.
    legacy = declaration(devices[2])
    legacy['account'].update(codec_version=1, reader_version=1)
    assert client.put(PATH, headers=headers, json=legacy).status_code == 204
    assert client.get(PATH, headers=headers).json() == dict(ready=False, missing_devices=1)
    assert client.put(PATH, headers=headers, json=declaration(devices[2])).status_code == 204
    # Revoking an existing dependency blocks Game again, independent of Game declarations.
    assert client.put('/api/v3/sync/encrypted/progress-reader-capabilities', headers=headers,
                      json=dict(device_id=devices[2], frame_version=1, codec_id=11,
                                codec_version=1, reader_version=0, compression_zero=True)).status_code == 204
    assert client.get(PATH, headers=headers).json() == dict(ready=False, missing_devices=1)
    assert client.put(PATH, headers=headers, json=declaration(str(uuid4()))).status_code == 409
    for domain in ('project', 'account'):
        invalid = declaration(devices[0]); invalid[domain]['codec_id'] = 11
        assert client.put(PATH, headers=headers, json=invalid).status_code == 422
    assert client.get(PATH).status_code == 401
    # Opaque transport is not admitted before the native writer/reader contract.
    with engine.connect() as db:
        assert db.execute(text('SELECT COUNT(*) FROM sync_events')).scalar_one() == 0


def test_game_forward_upgrade_preserves_registered_devices(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    headers = _headers(login(client).json()['access_token'])
    device = str(uuid4())
    assert client.put(f'/api/v1/sync/devices/{device}', headers=headers).status_code == 200
    config = Config(str(ROOT / 'alembic.ini'))
    assert ScriptDirectory.from_config(config).get_heads() == ['activity_streaks']
    command.downgrade(config, 'c18_progress_readers')
    with engine.connect() as db:
        before = db.execute(text('SELECT user_id,device_id,last_ack_sequence,progress_reader_version FROM sync_devices')).all()
        assert 'project_game_reader_version' not in {c['name'] for c in inspect(db).get_columns('sync_devices')}
    command.upgrade(config, 'head'); command.upgrade(config, 'head')
    with engine.connect() as db:
        assert db.execute(text('SELECT user_id,device_id,last_ack_sequence,progress_reader_version FROM sync_devices')).all() == before
        assert db.execute(text('SELECT project_game_frame_version,project_game_codec_version,project_game_reader_version,project_game_compression_zero,account_game_frame_version,account_game_codec_version,account_game_reader_version,account_game_compression_zero FROM sync_devices')).one() == (0, 0, 0, False, 0, 0, 0, False)
        assert db.execute(text('SELECT version_num FROM alembic_version')).scalar_one() == 'activity_streaks'
        assert db.scalar(text('SELECT account_game_merge_events FROM sync_devices')) is False
        assert db.scalar(text('SELECT account_game_reconcile_events FROM sync_devices')) is False
        assert db.scalar(text('SELECT account_game_auto_freeze_events FROM sync_devices')) is False
        assert db.scalar(text('SELECT account_game_streak_reward_events FROM sync_devices')) is False
        assert db.scalar(text('SELECT account_game_activity_events FROM sync_devices')) is False
    accept_current_legal_documents(client,headers)
    assert client.get(PATH, headers=headers).json() == dict(ready=False, missing_devices=1)
    reader = declaration(device)
    reader['account'].update(merge_events=True, reconcile_events=True, auto_freeze_events=True, streak_reward_events=True)
    assert client.put(PATH, headers=headers, json=reader).status_code == 204
    command.downgrade(config, 'document_delta')
    with engine.connect() as db:
        assert 'account_game_streak_reward_events' not in {c['name'] for c in inspect(db).get_columns('sync_devices')}
        assert db.scalar(text('SELECT account_game_auto_freeze_events FROM sync_devices')) is True
    command.upgrade(config, 'head')
    command.upgrade(config, 'head')
    with engine.connect() as db:
        assert db.execute(text('SELECT account_game_auto_freeze_events, account_game_streak_reward_events FROM sync_devices')).one() == (True, False)
    command.downgrade(config, 'game_reconcile_events')
    with engine.connect() as db:
        assert 'account_game_auto_freeze_events' not in {c['name'] for c in inspect(db).get_columns('sync_devices')}
        assert db.scalar(text('SELECT account_game_reconcile_events FROM sync_devices')) is True
    command.upgrade(config, 'head')
    command.upgrade(config, 'head')
    with engine.connect() as db:
        assert db.execute(text('SELECT account_game_reconcile_events, account_game_auto_freeze_events FROM sync_devices')).one() == (True, False)
    command.downgrade(config, 'game_merge_events')
    with engine.connect() as db:
        assert 'account_game_reconcile_events' not in {c['name'] for c in inspect(db).get_columns('sync_devices')}
        assert db.scalar(text('SELECT account_game_merge_events FROM sync_devices')) is True
    command.upgrade(config, 'head')
    command.upgrade(config, 'head')
    with engine.connect() as db:
        assert db.execute(text('SELECT account_game_merge_events, account_game_reconcile_events FROM sync_devices')).one() == (True, False)


def test_game_opaque_publication_gate_blocks_both_domains_and_non_game_continuation(cloud_client):
    from test_cloud_c18_metadata import _event, _object, _request
    client, engine = cloud_client
    user = create_user(engine)
    headers = _headers(login(client).json()['access_token'])
    devices = [str(uuid4()) for _ in range(3)]
    for device in devices:
        assert client.put(f'/api/v1/sync/devices/{device}', headers=headers).status_code == 200
        support(client, headers, device)
    assert client.post('/api/v1/cloud/projects/project-1', headers=headers).status_code == 200
    assert client.post('/api/v2/sync/encrypted/cutover', headers=headers, json=dict(expected_cutover_epoch=0)).status_code == 200
    for device in devices:
        assert client.post('/api/v3/sync/encrypted/reader-ready', headers=headers,
                           json=dict(device_id=device, reader_transport_version=3)).status_code == 204
    assert client.post('/api/v3/sync/encrypted/cutover', headers=headers, json=dict(expected_cutover_epoch=1)).status_code == 200
    for device in devices[:2]:
        assert client.put(PATH, headers=headers, json=declaration(device)).status_code == 204
    project = _event(entity_type='project_game', operation='event')
    project['entity_id'] = f"game:project:{project['event_id']}"
    reward_id = str(uuid4())
    reward = dict(event_id=reward_id, canonical_user_id=str(user), scope='account',
                  entity_type='account_game', entity_id=f'game:{reward_id}',
                  operation='upsert', revision=1, updated_at=project['updated_at'], deleted_at=None)
    obj = _object()
    account_obj = {**obj, 'crypto_version': 2, 'aad_version': 2}
    request = _request(devices[0], project, obj)
    account_request = {**request, 'items': [dict(event=reward, object=account_obj)]}
    account_push = '/api/v3/sync/encrypted/account/push'
    push = '/api/v3/sync/encrypted/push'
    denied = client.post(push, headers=headers, json=request)
    assert denied.status_code == 409 and denied.json()['detail']['code'] == 'game_readers_not_ready', denied.text
    denied_start = client.post(account_push, headers=headers, json=account_request,
                               params=dict(web_game_version=2, expected_cursor=0, expected_epoch=2))
    assert denied_start.status_code == 409 and denied_start.json()['detail']['code'] == 'game_readers_not_ready'
    denied_account = client.post(account_push, headers=headers, json=account_request)
    assert denied_account.status_code == 409 and denied_account.json()['detail']['code'] == 'game_readers_not_ready', denied_account.text
    with engine.connect() as db:
        assert db.execute(text('SELECT count(*) FROM sync_events')).scalar_one() == 0
    # Progress11 remains usable while C cannot read Game. Both opaque domains
    # of the pending pair remain identical when publication later becomes legal.
    progress = _event(entity_type='progress', entity_id='project', operation='event')
    assert client.post(push, headers=headers, json=_request(devices[0], progress)).status_code == 200
    assert client.put(PATH, headers=headers, json=declaration(devices[2])).status_code == 204
    for version in range(3, 24):
        blocked = client.post(account_push, headers=headers, json=account_request,
                              params=dict(native_game_version=version))
        assert blocked.status_code == 409 and blocked.json()['detail']['code'] == 'game_readers_not_ready'
    for endpoint, body in ((push, request), (account_push, account_request)):
        first = client.post(endpoint, headers=headers, json=body)
        assert first.status_code == 200, first.text
        repeat = client.post(endpoint, headers=headers, json=body)
        assert repeat.status_code == 200 and all(r['duplicate'] for r in repeat.json()['results'])
        assert [r['server_sequence'] for r in first.json()['results']] == [r['server_sequence'] for r in repeat.json()['results']]
    pulled = client.get('/api/v3/sync/encrypted/pull', headers=headers, params=dict(
        device_id=devices[1], since=0, limit=100, protocol_version=3, encrypted_sync_version=3))
    assert pulled.status_code == 200, pulled.text
    items = {v['event']['event_id']: v for v in pulled.json()['items']}
    assert items[project['event_id']]['object'] == obj
    assert items[reward_id]['object'] == account_obj
    import base64
    altered = deepcopy(account_request)
    altered['items'][0]['object']['nonce'] = base64.urlsafe_b64encode(b'x' * 24).decode().rstrip('=')
    assert client.post(account_push, headers=headers, json=altered).status_code == 409
    with engine.connect() as db:
        rows = db.execute(text('SELECT project_id,entity_type FROM sync_events ORDER BY server_sequence')).all()
        assert rows == [('project-1', 'progress'), ('project-1', 'project_game'), (None, 'account_game')]
        from sqlalchemy import inspect
        columns = {c['name'] for c in inspect(db).get_columns('sync_events')}
        assert not columns.intersection({'coins','experience','reward','inventory','quest','bank','frame','action','payload'})
    browser_id, action_id = str(uuid4()), str(uuid4())
    edit = deepcopy(account_request)
    edit['device_id'] = browser_id
    edit['items'][0]['event'].update(event_id=action_id, entity_id=f'game:{action_id}', revision=2)
    restart = deepcopy(edit)
    restart['items'][0]['event']['revision'] = 1
    start = dict(web_game_version=2, expected_cursor=3, expected_epoch=2)
    duplicate = client.post(account_push, headers=headers, params=start, json=restart)
    assert duplicate.status_code == 409 and duplicate.json()['detail']['code'] == 'web_game_parent_changed'
    assert client.post(account_push, headers=headers, params={**start, 'game_parent': reward_id}, json=edit).status_code == 422
    snapshot = dict(expected_cursor=3, expected_epoch=2, game_parent=reward_id)
    assert client.post(account_push, headers=headers, params={**snapshot, 'web_game_version': 20}, json=edit).status_code == 422
    assert client.post(account_push, headers=headers, params={**snapshot, 'web_game_version': 21}, json=edit).status_code == 422
    assert client.post(account_push, headers=headers, params={**snapshot, 'web_game_version': 23}, json=edit).status_code == 422
    assert client.post(account_push, headers=headers, params={'native_game_version': 25}, json=edit).status_code == 422
    denied_freeze = client.post(account_push, headers=headers, params={**snapshot, 'web_game_version': 22}, json=edit)
    assert denied_freeze.status_code == 409 and denied_freeze.json()['detail']['code'] == 'game_readers_not_ready'
    native = deepcopy(edit)
    native['device_id'] = devices[0]
    denied_native = client.post(account_push, headers=headers, params={'native_game_version': 3}, json=native)
    assert denied_native.status_code == 409 and denied_native.json()['detail']['code'] == 'game_readers_not_ready'
    for parameters in ({**snapshot, 'web_game_version': 4}, {'native_game_version': 4}):
        denied = client.post(account_push, headers=headers, params=parameters, json=native if 'native_game_version' in parameters else edit)
        assert denied.status_code == 409 and denied.json()['detail']['code'] == 'game_readers_not_ready'
    denied_skill = client.post(account_push, headers=headers, params={**snapshot, 'web_game_version': 3}, json=edit)
    assert denied_skill.status_code == 409 and denied_skill.json()['detail']['code'] == 'game_readers_not_ready'
    for invalid in [dict(expected_cursor=2), dict(expected_epoch=1), dict(game_parent=str(uuid4()))]:
        assert client.post(account_push, headers=headers, params={**snapshot, **invalid}, json=edit).status_code == 409
    for duplicate in [False, True]:
        result = client.post(account_push, headers=headers, params=snapshot, json=edit)
        assert result.status_code == 200, result.text
        assert result.json()['results'] == [dict(event_id=action_id, server_sequence=4, duplicate=duplicate)]
    assert client.post(account_push, headers=headers, json=edit).status_code != 200
    for version, revision, sequence in ((20, 3, 5), (21, 4, 6), (22, 5, 7), (23, 6, 8)):
        native_id = str(uuid4())
        native['items'][0]['event'].update(event_id=native_id, entity_id=f'game:{native_id}', revision=revision)
        params = dict(native_game_version=version)
        for device in devices:
            denied = client.post(account_push, headers=headers, params=params, json=native)
            assert denied.status_code == 409 and denied.json()['detail']['code'] == 'game_readers_not_ready'
            reader = declaration(device)
            reader['account']['merge_events'] = True
            if version >= 21:
                reader['account']['reconcile_events'] = True
            if version >= 22:
                reader['account']['auto_freeze_events'] = True
            if version == 23:
                reader['account']['streak_reward_events'] = True
            assert client.put(PATH, headers=headers, json=reader).status_code == 204
        assert client.post(account_push, headers=headers, params={**params, **snapshot}, json=native).status_code == 422
        batch = {**native, 'items': native['items'] + account_request['items']}
        assert client.post(account_push, headers=headers, params=params, json=batch).status_code == 422
        for duplicate in [False, True]:
            result = client.post(account_push, headers=headers, params=params, json=native)
            assert result.status_code == 200, result.text
            assert result.json()['results'] == [dict(event_id=native_id, server_sequence=sequence, duplicate=duplicate)]
    # The Web writer pins the account parent and cursor and cannot debit twice.
    web_id = str(uuid4())
    edit['items'][0]['event'].update(event_id=web_id, entity_id=f'game:{web_id}', revision=7)
    freeze = dict(web_game_version=22, expected_cursor=8, expected_epoch=2, game_parent=native_id)
    for invalid in [dict(expected_cursor=7), dict(expected_epoch=1), dict(game_parent=reward_id)]:
        assert client.post(account_push, headers=headers, params={**freeze, **invalid}, json=edit).status_code == 409
    for duplicate in [False, True]:
        result = client.post(account_push, headers=headers, params=freeze, json=edit)
        assert result.status_code == 200, result.text
        assert result.json()['results'] == [dict(event_id=web_id, server_sequence=9, duplicate=duplicate)]
    # Downgrade refuses to remove the ability to read retained Game history.
    config = Config(str(ROOT / 'alembic.ini'))
    with pytest.raises(RuntimeError, match='version 23 streak reward reader support'):
        command.downgrade(config, 'document_delta')
    with engine.connect() as db:
        assert db.scalar(text('SELECT version_num FROM alembic_version')) == 'activity_streaks'
        assert db.scalar(text('SELECT count(*) FROM sync_devices WHERE account_game_merge_events')) == 3
        assert db.scalar(text('SELECT count(*) FROM sync_devices WHERE account_game_reconcile_events')) == 3
        assert db.scalar(text('SELECT count(*) FROM sync_devices WHERE account_game_auto_freeze_events')) == 3
        assert db.scalar(text('SELECT count(*) FROM sync_devices WHERE account_game_streak_reward_events')) == 3
        assert db.scalar(text("SELECT count(*) FROM sync_events WHERE entity_type='account_game'")) == 7
    with pytest.raises(RuntimeError, match='Game history'):
        command.downgrade(config, 'c18_progress_readers')


def test_loss_reader_upgrade_and_safe_downgrade(cloud_client):
    client, engine = cloud_client
    create_user(engine)
    headers = _headers(login(client).json()['access_token'])
    device = str(uuid4())
    assert client.put(f'/api/v1/sync/devices/{device}', headers=headers).status_code == 200
    assert client.put(PATH, headers=headers, json=declaration(device)).status_code == 204
    config = Config(str(ROOT / 'alembic.ini'))
    command.downgrade(config, 'legal_acceptances')
    with engine.connect() as db:
        assert db.execute(text('SELECT account_game_codec_version,account_game_reader_version FROM sync_devices')).one() == (0, 0)
    command.upgrade(config, 'head'); command.upgrade(config, 'head')
    with engine.connect() as db:
        assert str(db.execute(text('SELECT device_id FROM sync_devices')).scalar_one()) == device
