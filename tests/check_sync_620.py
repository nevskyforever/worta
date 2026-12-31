"""Opt-in cross-release test using two independent native test binaries."""
import errno
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest
from sqlalchemy import text

import test_cloud_c15_headless_cross_runtime as c15
import test_cloud_c18_complete_project_acceptance as full
import test_cloud_c18_game_acceptance as game
from test_cloud_c18_structural_integration import publish_pending
from test_cloud_auth import cloud_client, migrated_database


class MixedProject(full.CompleteProject):
    def __init__(self, client, engine, tmp, legacy):
        self.legacy = 'device-' + legacy
        client.event_hooks['request'].append(self.negotiate)
        super().__init__(client, engine, tmp)

    def negotiate(self, request):
        path = request.url.path
        if request.method == 'PUT' and '/covers/' in path and self.a[0].parent.name != self.legacy:
            transfer = full.cover(self.tmp, *self.a, self.user, 'pending')
            source = self.native(self.a, 'compatibility', step='cover', intent=transfer['intent_id'])
            request.headers['X-Worta-Sync-Profile'] = '1'
            request.headers['X-Worta-Producers'] = source or '-'
            return
        if '/sync/encrypted/' not in path or not path.endswith(('/push', '/pull', '/ack')):
            return
        body = json.loads(request.content) if request.content else request.url.params
        device = next(d for d in self.devices if d[1]['device_id'] == body['device_id'])
        if device[0].parent.name == self.legacy:
            return
        request.headers['X-Worta-Sync-Profile'] = '1'
        if path.endswith('/pull'):
            request.headers['X-Worta-Selective'] = '1'
        if path.endswith('/push'):
            request.headers['Accept'] = 'application/json; worta-document-delta=1'
            sources = self.native(device, 'compatibility', step='sources',
                                  events=[i['event']['event_id'] for i in body['items']])
            request.headers['X-Worta-Producers'] = ','.join(v or '-' for v in sources)


RELEASE = 'edc7331a1382615f0de7c20b5d65de54a4e7e543'  # v6.2.0


def build_bridges(root):
    archive = root / 'release.tar'
    subprocess.run(['git', 'archive', '-o', str(archive), RELEASE, 'frontend/src-tauri', 'frontend/src',
                    'frontend/scripts', 'frontend/package.json', 'nfprogress/core/sqlite',
                    'tests/prepare_c15_native_bridge.py', 'Icon-256.png', 'appicon.icns', 'icon.ico'],
                   cwd=c15.ROOT, check=True)
    subprocess.run(['tar', 'xf', str(archive)], cwd=root, check=True)
    (root / 'frontend/node_modules').symlink_to(c15.FRONTEND / 'node_modules', target_is_directory=True)
    for label, src in [('old', root), ('new', c15.ROOT)]:
        env = dict(os.environ, GITHUB_ENV=str(root / f'{label}.env'), CARGO_INCREMENTAL='0')
        subprocess.run([sys.executable, 'tests/prepare_c15_native_bridge.py'], cwd=src, env=env, check=True)


@pytest.fixture(scope='module')
def releases():
    target = c15.CARGO_MANIFEST.parent / 'target'
    target.mkdir(exist_ok=True)
    root = Path(tempfile.mkdtemp(dir=target, prefix='.compare-620-'))
    try:
        build_bridges(root)
        old, new = [Path((root / f'{label}.env').read_text().strip().split('=', 1)[1]) for label in ('old', 'new')]
        assert not old.samefile(new)
        # Keep the selected revision even if a concurrent Cargo run relinks the executable.
        binary = root / new.name
        binary.hardlink_to(new)
        yield root, old, binary
    finally:
        try:
            shutil.rmtree(root)
        except OSError as error:
            # Finder can recreate .DS_Store after a directory was enumerated.
            if error.errno != errno.ENOTEMPTY or not (Path(error.filename) / '.DS_Store').exists():
                raise
            shutil.rmtree(root)


@pytest.mark.parametrize('simultaneous', [False, True])
def test_mixed_game_actions(cloud_client, tmp_path, monkeypatch, releases, simultaneous):
    _, old, new = releases
    monkeypatch.setattr(c15, '_native_binary', lambda db: old if db.parent.name == 'game-B' else new)
    game.test_both_game_actions_survive_late_upload_and_lost_merge_receipt(cloud_client, tmp_path, simultaneous)


def test_retained_note_edits_from_web(cloud_client, tmp_path, monkeypatch, releases):
    root, old, new = releases
    monkeypatch.setattr(c15, '_native_binary', lambda db: old if db.parent.name == 'device-B' else new)
    h = MixedProject(*cloud_client, tmp_path, 'B')
    before = h.high()
    h.client.event_hooks['request'].remove(h.negotiate)
    try:
        verify_snapshots(h, root, h.c, write=True, retained=True)
    finally:
        h.client.event_hooks['request'].append(h.negotiate)
    # Both Web edits and the subsequent ordinary copy edit reach both native
    # readers without a Desktop write to materialize either version.
    assert h.high() == before + 7
    for device in (h.a, h.b):
        h.pull(device)
        outcomes = h.apply(device)
        assert h.ack(device) == h.high(), outcomes
        path, identity = device
        assert full.notes(tmp_path, path, identity, h.user, 'conflicts') == []
        with sqlite3.connect(path) as db:
            rows = db.execute("SELECT id, payload_json FROM notes WHERE id IN ('original', 'copy')")
            assert {key: json.loads(value)['content'] for key, value in rows} == {
                'original': 'Web original', 'copy': 'Web copy again',
            }


@pytest.mark.parametrize('legacy', ['A', 'B'])
def test_release_and_current(cloud_client, tmp_path, monkeypatch, legacy, releases):
    root, old, new = releases
    monkeypatch.setattr(c15, '_native_binary', lambda db: old if db.parent.name == 'device-' + legacy else new)
    client, engine = cloud_client
    h = MixedProject(client, engine, tmp_path, legacy)
    h.seed()
    initial = h.equal()
    assert initial['cover'][0][-2:] == (full.JPEG, 1)
    assert initial['rewards'] and 1 in h.compression
    with engine.connect() as db:
        families = db.execute(text('SELECT DISTINCT entity_type, producer_app_version, format_profile FROM sync_events')).all()
        assert {k for k, _, _ in families} == {
            'project_metadata', 'stage', 'stage_order', 'note', 'map', 'document', 'progress',
            'project_game', 'account_game', 'folder', 'folder_order', 'folder_membership', 'project_order',
        }
        source = (None, None) if legacy == 'A' else ('6.2.0', 1)
        assert db.execute(text('SELECT producer_app_version, format_profile FROM encrypted_blobs')).one() == source
        assert all((v, p) == source for k, v, p in families if k != 'note')
        assert {(v, p) for k, v, p in families if k == 'note'} == {(None, None), ('6.2.0', 1)}

    client.event_hooks['request'].remove(h.negotiate)
    try:
        verify_snapshots(h, root, h.a, write=True)
        verify_snapshots(h, root, h.b, write=False)
    finally:
        client.event_hooks['request'].append(h.negotiate)
    before = h.high()
    for device, label, total in ((h.a, 'A', 100), (h.b, 'B', 110)):
        path, identity = device
        args = (h.tmp, path, identity, h.user)
        patch = {'title': 'Mixed title'} if label == 'A' else {'content': 'Mixed body'}
        full.notes(*args, 'edit', note_id='project-plain', patch=patch)
        assert len(full.emit_notes(client, h.tmp, h.token, path, identity, h.user, h.amk)) == 1
        data = full.map_source(path, 'S1')['mindmap']
        data['nodeData']['topic'] = label
        assert full.change(*args, 'S1', data) is True
        assert len(full.emit_maps(client, h.tmp, h.token, path, identity, h.user, h.amk)) == 1
        assert 'error' not in full.document(*args, 'save', stage_id='S1', content=full.content(label),
                                            expected=full.heads(*args, h.doc))
        h.emit_documents(device)
        full.catalog(*args, step='normal', entity_type='folder', entity_id='F1', payload=dict(name=label))
        full.emit_catalog(h.tmp, client, h.token, path, identity, h.user, h.amk)
        owner = next(o for o in full.progress(*args, 'view')['owners'] if o['stage_id'] == 'S1')
        assert 'entry' in full.progress(*args, 'manual', stage_id='S1', expected=owner['tips'], total=total)
        full.emit_progress(client, h.tmp, h.token, path, identity, h.user, h.amk)
    h.converge([h.a, h.b])
    recover_missing_groups(h, before)
    path, identity = h.c
    args = (h.tmp, path, identity, h.user)
    decision, = full.notes(*args, 'conflicts')
    assert len(decision['versions']) == 2
    assert full.notes(*args, 'choose', decision=decision, selected='auto_merge', now=full.NOW) == 'Applied'
    for family in ['catalog', 'map', 'document', 'progress']:
        result = h.native(h.c, 'compatibility', step=family, now=full.NOW)
        assert result['queued'] == 1, (family, result)
    h.emit_documents(h.c)
    full.emit_catalog(h.tmp, client, h.token, path, identity, h.user, h.amk)
    for emit in (full.emit_maps, full.emit_notes, full.emit_progress):
        assert len(emit(client, h.tmp, h.token, path, identity, h.user, h.amk)) == 1
    h.converge(h.devices)
    after = h.equal()
    note = dict(after['notes'])['project-plain']
    assert (note['title'], note['content']) == ('Mixed title', 'Mixed body')
    assert initial['rewards'] == after['rewards']
    assert h.high() == before + 15
    verify_structure(h)
    with engine.connect() as db:
        decisions = db.execute(text("""
            SELECT entity_type, producer_app_version, format_profile FROM sync_events
            WHERE device_id=:device AND server_sequence>:before
        """), dict(device=identity['device_id'], before=before)).all()
    assert sorted(decisions) == [(kind, '6.2.0', 1) for kind in (
        'document', 'folder', 'map', 'note', 'progress', 'project_metadata', 'stage', 'stage_order')]


def verify_structure(h):
    with sqlite3.connect(h.a[0]) as db:
        raw = db.execute("SELECT canonical_frame FROM cloud_sync_structural_events WHERE entity_id='S1'").fetchone()[0]
        stage = json.loads(raw[20:])['stage']
    for kind in ('stage', 'stage_order', 'metadata'):
        parents = []
        for (path, identity), name in ((h.a, 'First'), (h.b, 'Second')):
            args = (h.tmp, path, identity, h.user)
            if kind == 'metadata':
                proposed = full.native(*args, 'read')['payload']
                proposed['name'] = name
                full.native(*args, 'normal_edit', proposed=proposed)
                event = full.publish_cover(h.client, h.tmp, h.headers, path, identity, h.user, h.amk)
            else:
                if kind == 'stage':
                    assert full.structural(*args, 'edit', stage_id='S1', proposed=dict(stage, name=name))
                else:
                    order = ['S2', 'S1'] if name == 'First' else ['S1', 'S2']
                    assert full.structural(*args, 'order', stage_ids=order)
                event, = publish_pending(h.client, h.tmp, h.token, path, identity, h.user, h.amk)
            parents.append(event['header']['event_id'])
        h.converge(h.devices)
        path, identity = h.c
        decision = h.native(h.c, 'compatibility', step='metadata' if kind == 'metadata' else 'stage')
        assert decision['queued'] == 1, (kind, decision)
        if kind == 'metadata':
            resolution = full.publish_cover(h.client, h.tmp, h.headers, path, identity, h.user, h.amk)
        else:
            resolution, = publish_pending(h.client, h.tmp, h.token, path, identity, h.user, h.amk)
        assert sorted(resolution['header']['parent_event_ids']) == sorted(parents)
        h.converge(h.devices)
        h.equal()


def recover_missing_groups(h, before):
    # Simulate a future writer and then reader support for that format. The
    # bytes in this fixture remain real encrypted V1 objects throughout.
    with h.engine.begin() as db:
        profile = db.scalar(text('SELECT format_profile FROM sync_events WHERE server_sequence=:n'), dict(n=before+1))
        db.execute(text('UPDATE sync_events SET format_profile=2 WHERE server_sequence=:n'), dict(n=before+1))
    path, identity = h.c
    query = dict(protocol_version=3, encrypted_sync_version=3, since=before, device_id=identity['device_id'])
    url = '/api/v3/sync/encrypted/pull'
    old = next(d for p, d in h.devices if p.parent.name == h.legacy)
    denied = h.client.get(url, headers=h.headers, params={**query, 'device_id': old['device_id']})
    assert denied.status_code == 409 and 'items' not in denied.json()
    if h.a[0].parent.name != h.legacy:
        # The first author's map, document and progress also become unreadable.
        # Only the two independent catalog rows should reach this reader.
        with h.engine.begin() as db:
            db.execute(text("""
                UPDATE sync_events SET format_profile=2
                WHERE server_sequence BETWEEN :lo AND :hi AND entity_type IN ('map','document','progress')
            """), dict(lo=before+1, hi=before+5))
        groups = ['activity', 'document', 'map', 'note']
        receive_partial(h, query, groups, [1, 2, 3, 5, 6, 7, 8, 10], 2)
        with h.engine.begin() as db:
            db.execute(text("""
                UPDATE sync_events SET format_profile=1
                WHERE server_sequence BETWEEN :lo AND :hi AND entity_type IN ('map','document','progress')
            """), dict(lo=before+1, hi=before+5))
        assert h.native(h.c, 'compatibility', step='replay', blocked=['note']) is True
        receive_partial(h, query, ['note'], [1, 6], 6)
        assert h.native(h.c, 'compatibility', step='replay', blocked=['note'], completed=h.high()) is False
    else:
        receive_partial(h, query, ['note'], [1, 6], 8)
    assert len(full.doc_owner(h.tmp, path, identity, h.user, h.doc)['tips']) == 2
    with h.engine.begin() as db:
        db.execute(text('UPDATE sync_events SET format_profile=:p WHERE server_sequence=:n'), dict(p=profile, n=before+1))
    assert h.native(h.c, 'compatibility', step='replay') is True
    assert h.native(h.c, 'compatibility', step='resume') == before
    h.pull(h.c)
    h.apply(h.c)
    assert h.native(h.c, 'compatibility', step='replay', completed=h.high()) is False
    assert h.ack(h.c) == h.high()


def receive_partial(h, query, groups, offsets, new_events):
    before = query['since']
    _, identity = h.c
    assert h.native(h.c, 'compatibility', step='resume', blocked=groups) == before
    page = h.client.get('/api/v3/sync/encrypted/pull', headers=h.headers, params=query).json()
    selection = page['compatibility']
    assert selection['blocked'] == groups
    assert selection['deferred'] == [before + i for i in offsets]
    assert all(i['event']['entity_type'] != 'note' for i in page['items'])
    rows = []
    for item in page['items']:
        row = dict(item['event'], envelope=item['object'])
        row['source_device_id'] = row.pop('device_id')
        row['updated_at'] = full.timestamp(row['updated_at'])
        rows.append(row)
    command = dict(account_id=identity['local_account_id'], device_id=identity['device_id'], canonical_user_id=h.user,
                   expected_cursor=before, next_cursor=page['next_cursor'], has_more=page['has_more'], items=rows)
    for count in (new_events, 0):
        result = h.native(h.c, 'compatibility', step='receive', blocked=groups, command=command,
                          deferred=selection['deferred'])
        assert result['new_events'] == count
    h.apply(h.c)
    assert h.ack(h.c) == before
    assert h.native(h.c, 'compatibility', step='resume', blocked=groups) == h.high()


def verify_snapshots(h, root, device, write, *, retained=False):
    path, identity = device
    current = path.parent.name != h.legacy
    code = Path(__file__).with_suffix('.mjs').read_text()
    with subprocess.Popen(['node', '--input-type=module', '-e', code], text=True,
                          cwd=c15.FRONTEND if current else root / 'frontend',
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as node:
        try:
            print(json.dumps(dict(user=h.user, device=identity['device_id'], high=h.high(), write=write,
                                  current=current, retained=retained)),
                  file=node.stdin, flush=True)
            for message in node.stdout:
                request = json.loads(message)
                assert request['path'].startswith('/api/v3/sync/encrypted/') or (
                    retained and request['method'] == 'GET' and request['path'].partition('?')[0] in (
                        '/api/v2/sync/encrypted/capabilities', '/api/v1/cloud/projects/bootstrap',
                        '/api/v3/recovery/encrypted/history',
                    )
                )
                declaration = request['path'] in (
                    '/api/v3/sync/encrypted/compression-reader-capabilities',
                    '/api/v3/sync/encrypted/document-delta-reader-capabilities',
                )
                if request['method'] == 'PUT' and not declaration:
                    assert request['metadata'].get('x-worta-producers') == ('6.2.0' if current else None)
                response = h.client.request(request['method'], request['path'], content=request.get('body'),
                                            headers={**h.headers, **request['metadata'], 'Content-Type': 'application/json'})
                assert response.status_code == (204 if declaration else 200), (
                    request['path'].partition('?')[0], response.text[:160],
                )
                print(json.dumps(None if declaration else response.json()), file=node.stdin, flush=True)
            assert node.wait(timeout=30) == 0
        finally:
            if node.poll() is None:
                node.terminate()
