"""Dedicated, opt-in PostgreSQL 16 rehearsal. Never uses the configured DB."""
from __future__ import annotations

import os
from pathlib import Path
import re
import secrets
import subprocess
import time

from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import URL
from sqlalchemy.exc import ProgrammingError

from backend.app.config import RuntimeConfig
from backend.app.main import create_app
from test_cloud_auth import AUTH_SECRET, ROOT, create_user, login
from test_cloud_encrypted_sync import _object
from test_cloud_work_positions import PATH, SYNC, _envelope, _workspace


SQL = ROOT / 'scripts/maintenance/cloud_database_roles.sql'
pytestmark = pytest.mark.skipif(os.environ.get('WORTA_TEST_DATABASE_ROLES') != '1',
                                reason='requires a new disposable local Docker container')


@pytest.fixture()
def isolated_cluster():
    """Use only the container created here, including when a developer has a DSN set."""
    host = subprocess.check_output(['docker', 'context', 'inspect', '--format',
                                    '{{.Endpoints.docker.Host}}'], text=True).strip()
    assert host.startswith('unix://') and os.environ.get('DOCKER_HOST', host).startswith('unix://')
    password = secrets.token_urlsafe(24)
    container = subprocess.check_output([
        'docker', 'run', '--rm', '-d', '-e', 'POSTGRES_PASSWORD',
        '-p', '127.0.0.1::5432', 'postgres:16',
    ], env=dict(os.environ, POSTGRES_PASSWORD=password), text=True).strip()
    assert re.fullmatch('[a-f0-9]{64}', container)
    try:
        for _ in range(45):
            if not subprocess.run(['docker', 'exec', container, 'pg_isready', '-h', '127.0.0.1',
                                   '-U', 'postgres'], capture_output=True).returncode:
                break
            time.sleep(1)
        else:
            pytest.fail('Task-owned PostgreSQL did not become ready')
        mapped = subprocess.check_output(['docker', 'port', container, '5432/tcp'], text=True).strip()
        assert re.fullmatch(r'127\.0\.0\.1:[0-9]+', mapped)
        port = int(mapped.split(':')[1])

        def db_url(role):
            return URL.create('postgresql+psycopg', username=role, password=password,
                              host='127.0.0.1', port=port, database='worta_stage')

        def psql(query, *args, database='worta_stage', success=True):
            result = subprocess.run([
                'docker', 'exec', '-i', container, 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1',
                '-U', 'postgres', '-d', database, *args,
            ], input=query, capture_output=True, text=True, timeout=30)
            assert (result.returncode == 0) == success, result.stderr.replace(password, '***')
            return result.stdout + result.stderr

        psql(fr"""
            CREATE ROLE worta_stage LOGIN NOINHERIT CONNECTION LIMIT 2 PASSWORD '{password}';
            CREATE ROLE worta_stage_migrate NOLOGIN NOINHERIT PASSWORD '{password}';
            CREATE DATABASE worta_stage;
            REVOKE ALL ON DATABASE worta_stage FROM PUBLIC;
            GRANT CONNECT ON DATABASE worta_stage TO worta_stage;
            \connect worta_stage
            REVOKE ALL ON SCHEMA public FROM PUBLIC;
            GRANT USAGE ON SCHEMA public TO worta_stage, worta_stage_migrate;
        """, database='postgres')
        yield db_url, psql
    finally:
        subprocess.run(['docker', 'stop', container], check=True, capture_output=True, timeout=45)


def _acl(psql):
    return psql("""
        SELECT relname,relowner::regrole,grantor,grantee,privilege_type,is_grantable
        FROM pg_class c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,
          acldefault(CASE WHEN relkind='S' THEN 's'::"char" ELSE 'r'::"char" END,relowner)))
        WHERE relnamespace='public'::regnamespace AND relkind IN ('r','S') ORDER BY 1,2,3,4,5;
        SELECT attrelid,attname,attacl FROM pg_attribute WHERE attacl IS NOT NULL ORDER BY 1,2;
        SELECT proname,proowner,proacl FROM pg_proc WHERE pronamespace='public'::regnamespace ORDER BY 1;
    """)


def _check_denials(engine):
    for sql in [
        'SET ROLE worta_stage_migrate', 'CREATE TABLE denied(id int)',
        'ALTER TABLE public.users ADD COLUMN denied integer',
        'TRUNCATE public.user_document_acceptances', 'DELETE FROM public.user_document_acceptances',
        "UPDATE public.user_document_acceptances SET language='en'",
        'DELETE FROM public.encrypted_objects', 'UPDATE public.sync_events SET revision=999',
        'UPDATE public.sync_events SET accepted_at=now()', 'UPDATE public.encrypted_objects SET nonce=nonce',
        'UPDATE public.sync_events SET format_profile=1', 'UPDATE public.work_positions SET producer_app_version=NULL',
        'UPDATE public.encrypted_blobs SET format_profile=NULL',
        'DELETE FROM public.work_positions', 'DELETE FROM public.alembic_version',
        'ALTER TABLE public.user_document_acceptances DISABLE TRIGGER USER',
        "SELECT nextval('public.global_limits_id_seq')",
    ]:
        with pytest.raises(ProgrammingError) as error, engine.begin() as conn:
            conn.execute(text(sql))
        assert error.value.orig.sqlstate == '42501'


def _check_http(engine, tmp_path: Path):
    user = create_user(engine)
    with engine.connect() as conn:
        assert conn.scalar(text('SELECT current_user')) == 'worta_stage'
        assert conn.scalar(text('SELECT count(*) FROM user_document_acceptances WHERE user_id=:id'),
                           {'id': user}) > 0
    # Release both seeding connections before the application opens its own
    # pool. The runtime has a two-connection limit, including idle clients.
    engine.dispose()
    config = RuntimeConfig(environment='production', database_url=engine.url.render_as_string(hide_password=False),
                           auth_secret=AUTH_SECRET, data_dir=tmp_path, public_web_url='https://app.example.test')
    with TestClient(create_app(config)) as client:
        assert client.get('/ready').status_code == 200
        headers, device, push = _workspace(client, login(client).json()['access_token'])
        event = push('document')
        marked = {**headers, 'X-Worta-Sync-Profile': '1', 'X-Worta-Producers': '6.2.0'}
        assert client.post('/api/v1/cloud/projects/legacy', headers=headers).status_code == 200
        assert client.delete('/api/v1/cloud/projects/legacy', headers=headers).status_code == 204
        for revision in (1, 2):
            envelope = dict(_object(bytes([revision]) * 24, b'p' * 1040), crypto_version=2, aad_version=2)
            assert client.put(SYNC + '/preferences', headers=marked,
                              json=dict(revision=revision, object=envelope)).json() == revision
        assert client.put(PATH + event, headers=marked, json=_envelope()).status_code == 200
        assert client.get(PATH + event, headers=headers).json() == _envelope()
        params = dict(device_id=device, since=0, protocol_version=3, encrypted_sync_version=3)
        assert len(client.get(SYNC + '/pull', headers=headers, params=params).json()['items']) == 1
        assert client.get('/api/v1/account/storage', headers=headers).json()['used_bytes'] >= 2088
        for capability, flag in [('compression', 'compression_id1'), ('document-delta', 'document_delta_v1')]:
            response = client.put(f'{SYNC}/{capability}-reader-capabilities', headers=headers,
                                  json={'device_id': device, flag: True})
            assert response.status_code == 204
        ready = client.post(SYNC + '/material-writer', headers=headers,
                            json=dict(device_id=device, scoped_web=False, document_delta_v1=True))
        assert ready.json() == dict(compression_id1=True, document_delta_v1=True)
        assert client.get(SYNC + '/pull', headers=headers, params=params).status_code == 409
    with TestClient(create_app(config)) as restarted:
        assert restarted.get('/ready').status_code == 200
        assert restarted.get(PATH + event, headers=headers).json() == _envelope()
        capable = {**headers, 'Accept': 'application/json; worta-document-delta=1'}
        assert len(restarted.get(SYNC + '/pull', headers=capable, params=params).json()['items']) == 1


def test_runtime_grants_rollback_and_quota_upgrade(isolated_cluster, monkeypatch, tmp_path):
    db_url, psql = isolated_cluster
    config = Config(str(ROOT / 'alembic.ini'))
    monkeypatch.setenv('NFPROGRESS_DATABASE_URL', db_url('postgres').render_as_string(hide_password=False))
    command.upgrade(config, 'work_positions')
    psql(r"""
        SELECT format('ALTER TABLE public.%I OWNER TO %I', tablename,
             CASE WHEN tablename IN ('web_preferences','notification_reads')
                  THEN 'worta_stage_migrate' ELSE 'worta_stage' END)
        FROM pg_tables WHERE schemaname='public' \gexec
        ALTER FUNCTION enforce_sync_transport_cutover_epoch() OWNER TO worta_stage_migrate;
        ALTER FUNCTION reject_legal_acceptance_mutation() OWNER TO worta_stage_migrate;
        GRANT INSERT,SELECT,UPDATE ON web_preferences TO worta_stage;
        GRANT INSERT,SELECT ON notification_reads TO worta_stage;
        GRANT SELECT,USAGE ON ALL SEQUENCES IN SCHEMA public TO worta_stage;
        GRANT ALL ON public.users TO worta_stage;
    """)

    def run(mode='plan', target='', **kwargs):
        return psql(SQL.read_text(), '-v', f'mode={mode}', '-v', f'target={target}', **kwargs)

    def plan():
        return re.search(r'target=([a-f0-9]{64})', run()).group(1)

    def migrate_to(revision):
        psql('GRANT CONNECT ON DATABASE worta_stage TO worta_stage_migrate; '
             'GRANT CREATE ON SCHEMA public TO worta_stage_migrate; ALTER ROLE worta_stage_migrate LOGIN')
        try:
            monkeypatch.setenv('NFPROGRESS_DATABASE_URL',
                               db_url('worta_stage_migrate').render_as_string(hide_password=False))
            command.upgrade(config, revision)
            command.upgrade(config, revision)
        finally:
            psql('ALTER ROLE worta_stage_migrate NOLOGIN; '
                 'REVOKE CREATE ON SCHEMA public FROM worta_stage_migrate; '
                 'REVOKE CONNECT ON DATABASE worta_stage FROM worta_stage_migrate')

    before = _acl(psql)
    target = plan()
    assert 'Unexpected mode' in run(database='postgres', success=False)
    assert 'Target mismatch' in run('apply', 'wrong', success=False)
    assert 'Incorrect runtime' in run('verify', success=False)
    psql('GRANT SELECT ON users TO PUBLIC')
    assert 'Unexpected owner or grants' in run('apply', target, success=False)
    psql('REVOKE SELECT ON users FROM PUBLIC')
    psql('GRANT UPDATE (revision) ON public.web_preferences TO worta_stage')
    assert 'Unexpected column grants' in run('apply', target, success=False)
    psql('REVOKE UPDATE (revision) ON public.web_preferences FROM worta_stage')
    psql('GRANT worta_stage_migrate TO worta_stage')
    assert 'Unexpected role' in run('apply', target, success=False)
    psql('REVOKE worta_stage_migrate FROM worta_stage')
    assert _acl(psql) == before

    app = create_engine(db_url('worta_stage'))
    try:
        with app.begin() as conn:
            conn.execute(text('SELECT 1 FROM public.users'))
            assert 'Busy' in run('apply', target, success=False)
        # A returned connection remains in the pool across the ownership change.
        assert 'restricted=t old_lock_grant=t' in run('apply', target)
        with app.begin() as conn:
            conn.execute(text('SELECT 1 FROM sync_events JOIN cloud_projects '
                              'USING(user_id,project_id) FOR SHARE'))
        assert 'restricted=t' in run('verify')
        assert 'restricted=f' in run('rollback', target)
        assert _acl(psql) == before
        run('apply', target)
        migrate_to('storage_quota')
        assert 'Target mismatch' in run('apply', target, success=False)
        assert 'Incorrect runtime' in run('verify', success=False)
        target = plan()
        assert 'restricted=t old_lock_grant=f' in run('apply', target)
        run('apply', target)
        assert 'revision=storage_quota restricted=t old_lock_grant=f' in run('verify')
        migrate_to('document_delta')
        assert 'revision=document_delta restricted=t old_lock_grant=f' in run('verify')
        migrate_to('game_streak_reward_events')
        assert 'revision=game_streak_reward_events restricted=t old_lock_grant=f' in run('verify')
        migrate_to('activity_streaks')
        assert 'revision=activity_streaks restricted=t old_lock_grant=f' in run('verify')
        migrate_to('head')
        for action in ('plan', 'verify'):
            assert 'revision=local_streak_events restricted=t old_lock_grant=f' in run(action)
        assert 'Target mismatch' in run('apply', target, success=False)
        target = plan()
        _check_http(app, tmp_path)
        _check_denials(app)
        with app.connect() as conn:
            assert conn.scalar(text('SELECT count(*) FROM encrypted_objects')) == 1
            assert conn.execute(text('SELECT format_profile, producer_app_version FROM work_positions')).one() == (1, '6.2.0')
            assert conn.execute(text('SELECT format_profile, producer_app_version FROM web_preferences')).one() == (1, '6.2.0')
            assert conn.scalar(text('SELECT count(*) FROM user_document_acceptances')) > 0
        run('rollback', target)
        assert _acl(psql) == before
        run('apply', target)
        assert psql('SELECT count(*) FROM encrypted_objects').strip() == '1'
        # A permitted account deletion cascades using the child table owner,
        # even though runtime itself cannot delete acceptance or sync records.
        with app.begin() as conn:
            assert conn.execute(text("DELETE FROM users WHERE username='Arthur'")).rowcount == 1
            for table in ('user_document_acceptances', 'sync_events', 'encrypted_objects', 'work_positions'):
                assert conn.scalar(text(f'SELECT count(*) FROM {table}')) == 0
    finally:
        app.dispose()
