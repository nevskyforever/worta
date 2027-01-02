-- Run with psql -X -f ... (defaults to a read-only plan).
-- Dedicated worta database only. See docs/infra/CLOUD_DATABASE_ROLES.md.
\set ON_ERROR_STOP on
\if :{?mode}
\else
  \set mode plan
\endif
\if :{?target}
\else
  \set target ''
\endif
SELECT :'mode' IN ('apply','rollback') AS writes \gset
BEGIN;
\if :writes
\else
  SET TRANSACTION READ ONLY;
\endif
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';
SET LOCAL idle_in_transaction_session_timeout = '30s';
SELECT set_config('worta_acl.mode', :'mode', true) AS acl_mode,
       set_config('worta_acl.target', :'target', true) AS acl_target \gset

DO $roles$
DECLARE
    mode CONSTANT text := current_setting('worta_acl.mode');
    app CONSTANT oid := 'worta_stage'::regrole;
    migrator CONSTANT oid := 'worta_stage_migrate'::regrole;
    -- In the original installation these two tables already have the target
    -- owner and grants. They are never altered, including on rollback.
    retained CONSTANT text[] := ARRAY['notification_reads', 'web_preferences'];
    grants CONSTANT jsonb := '{
        "admin_invitations": "INSERT,SELECT,UPDATE",
        "admin_totp": "INSERT,SELECT,UPDATE",
        "alembic_version": "",
        "auth_refresh_tokens": "INSERT,SELECT,UPDATE",
        "auth_sessions": "INSERT,SELECT,UPDATE",
        "cloud_projects": "DELETE,INSERT,SELECT,UPDATE",
        "email_verification_tokens": "INSERT,SELECT,UPDATE",
        "encrypted_blobs": "INSERT,SELECT",
        "encrypted_objects": "INSERT,SELECT",
        "global_limits": "SELECT,UPDATE",
        "notification_reads": "INSERT,SELECT",
        "password_reset_tokens": "INSERT,SELECT,UPDATE",
        "registration_settings": "SELECT,UPDATE",
        "reserved_usernames": "DELETE,INSERT,SELECT",
        "sync_devices": "INSERT,SELECT,UPDATE",
        "sync_events": "INSERT,SELECT",
        "sync_user_state": "INSERT,SELECT,UPDATE",
        "user_activity": "DELETE,SELECT",
        "user_crypto": "INSERT,SELECT",
        "user_document_acceptances": "INSERT,SELECT",
        "user_limit_overrides": "DELETE,INSERT,SELECT,UPDATE",
        "users": "DELETE,INSERT,SELECT,UPDATE",
        "web_preferences": "INSERT,SELECT,UPDATE",
        "work_positions": "INSERT,SELECT"
    }';
    tables CONSTANT text[] := ARRAY(SELECT jsonb_object_keys(grants) ORDER BY 1);
    revision text;
    target_id text;
    restricted boolean;
    old_lock_grant boolean;
    needs_lock_grant boolean;
    obj record;
    expected_owner oid;
    rights text;
    unexpected boolean;
BEGIN
    IF mode NOT IN ('plan','verify','apply','rollback')
       OR current_database() <> 'worta_stage'
       OR current_user <> 'postgres' OR session_user <> 'postgres'
       OR inet_client_addr() IS NOT NULL
       OR current_setting('server_version_num')::int / 10000 <> 16
       OR pg_is_in_recovery()
       OR NOT EXISTS (SELECT FROM pg_database WHERE datname=current_database()
                      AND datdba='postgres'::regrole) THEN
        RAISE EXCEPTION 'Unexpected mode, database, server or administrator';
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE oid IN (app,migrator) AND (
           rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls
           OR rolcanlogin <> (oid=app)
           OR has_database_privilege(oid,current_database(),'CREATE,TEMP')
           OR has_database_privilege(oid,current_database(),'CONNECT') <> (oid=app)
           OR has_schema_privilege(oid,'public','CREATE')
           OR NOT has_schema_privilege(oid,'public','USAGE')))
       OR EXISTS (SELECT FROM pg_auth_members WHERE member IN (app,migrator)
                  OR roleid IN (app,migrator)) THEN
        RAISE EXCEPTION 'Unexpected role, schema or database privileges';
    END IF;
    IF mode IN ('apply','rollback') THEN
        IF EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database()
                   AND pid<>pg_backend_pid() AND backend_type='client backend'
                   AND (usesysid<>app OR state IS DISTINCT FROM 'idle')) THEN
            RAISE EXCEPTION 'Busy application or maintenance client';
        END IF;
        EXECUTE 'LOCK TABLE ' || (SELECT string_agg(format('public.%I',t), ', ')
                                  FROM unnest(tables) t) || ' IN ACCESS EXCLUSIVE MODE NOWAIT';
    END IF;
    SELECT version_num INTO STRICT revision FROM public.alembic_version;
    IF revision NOT IN ('work_positions','storage_quota','document_delta','game_streak_reward_events','sync_profiles','activity_streaks','local_streak_events')
       OR ARRAY(SELECT relname::text FROM pg_class WHERE relnamespace='public'::regnamespace
                AND relkind NOT IN ('i','S') ORDER BY 1) <> tables
       OR ARRAY(SELECT relname::text FROM pg_class WHERE relnamespace='public'::regnamespace
                AND relkind='S' ORDER BY 1) <> ARRAY['global_limits_id_seq','registration_settings_id_seq']
       OR EXISTS (SELECT FROM pg_event_trigger WHERE evtenabled <> 'D') THEN
        RAISE EXCEPTION 'Unknown schema or event triggers';
    END IF;
    IF (SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
        WHERE NOT t.tgisinternal AND t.tgenabled='O' AND NOT p.prosecdef
        AND p.pronamespace='public'::regnamespace AND p.proowner=migrator
        AND (t.tgrelid,t.tgname,p.proname) IN (
            ('public.user_document_acceptances'::regclass,'user_document_acceptances_append_only',
             'reject_legal_acceptance_mutation'),
            ('public.sync_user_state'::regclass,'trg_sync_user_state_cutover_epoch',
             'enforce_sync_transport_cutover_epoch'))) <> 2
       OR EXISTS (SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace
                  AND (proowner=app OR prosecdef)) THEN
        RAISE EXCEPTION 'Unexpected trigger or function ownership';
    END IF;
    -- Bind write confirmation to this cluster, database, revision and objects.
    SELECT encode(sha256(convert_to(concat_ws('/', (pg_control_system()).system_identifier,
             (SELECT oid FROM pg_database WHERE datname=current_database()), app, migrator,
             revision, string_agg(oid::text, ',' ORDER BY oid)), 'UTF8')), 'hex')
    INTO target_id FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','S');
    IF mode IN ('apply','rollback') AND current_setting('worta_acl.target') <> target_id THEN
        RAISE EXCEPTION 'Target mismatch. Run a read-only plan first';
    END IF;
    SELECT relowner=migrator INTO restricted FROM pg_class WHERE oid='public.users'::regclass;
    needs_lock_grant := revision='work_positions';
    -- Compare effective ACLs, including default owner grants. Abort on any
    -- unrecognised grant instead of dropping or replacing another operator's ACL.
    FOR pass IN 1..2 LOOP
        -- The pre-quota backend locks both sides of the work-position SELECT
        -- FOR SHARE. PostgreSQL requires UPDATE on at least one column of each.
        -- After migration only cloud_projects is locked. Drop the exception.
        SELECT count(*)=1, COALESCE(bool_or(
                c.oid<>'public.sync_events'::regclass OR a.attname<>'accepted_at'
                OR acl.grantor<>migrator OR acl.grantee<>app OR acl.is_grantable
                OR acl.privilege_type<>'UPDATE'),false)
        INTO old_lock_grant, unexpected
        FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
        CROSS JOIN LATERAL aclexplode(a.attacl) acl
        WHERE c.relnamespace='public'::regnamespace;
        IF unexpected OR (old_lock_grant AND NOT restricted) THEN
            RAISE EXCEPTION 'Unexpected column grants';
        END IF;
        FOR obj IN SELECT * FROM pg_class WHERE relnamespace='public'::regnamespace
                   AND relkind<>'i' ORDER BY relname LOOP
            expected_owner := CASE WHEN restricted OR obj.relname=ANY(retained) THEN migrator ELSE app END;
            SELECT COALESCE(string_agg(privilege_type, ',' ORDER BY privilege_type COLLATE "C")
                        FILTER (WHERE grantee<>obj.relowner),''),
                   bool_or(grantor<>obj.relowner OR grantee NOT IN (app,obj.relowner) OR is_grantable)
                   OR count(*) FILTER (WHERE grantee=obj.relowner) <>
                        CASE WHEN obj.relkind='S' THEN 3 ELSE 7 END
            INTO rights, unexpected
            FROM aclexplode(COALESCE(obj.relacl,acldefault(
                CASE WHEN obj.relkind='S' THEN 's'::"char" ELSE 'r'::"char" END,obj.relowner)));
            IF obj.relkind NOT IN ('r','S') OR obj.relowner <> expected_owner
               OR unexpected IS NOT FALSE OR rights IS DISTINCT FROM
                    (CASE WHEN expected_owner=app OR obj.relkind='S' THEN ''
                         ELSE grants->>obj.relname::text END) THEN
                RAISE EXCEPTION 'Unexpected owner or grants on %',obj.relname;
            END IF;
        END LOOP;
        IF pass=2 OR mode IN ('plan','verify') THEN
            EXIT;
        END IF;
        IF old_lock_grant AND (mode='rollback' OR NOT needs_lock_grant) THEN
            REVOKE UPDATE (accepted_at) ON public.sync_events FROM worta_stage;
        END IF;
        FOR obj IN SELECT * FROM jsonb_each_text(grants)
                   WHERE key<>ALL(retained) AND (mode='apply')<>restricted LOOP
            IF mode='apply' THEN
                -- PostgreSQL also changes the owner of the two owned sequences.
                EXECUTE format('ALTER TABLE public.%I OWNER TO worta_stage_migrate',obj.key);
                IF obj.value<>'' THEN
                    EXECUTE format('GRANT %s ON TABLE public.%I TO worta_stage',obj.value,obj.key);
                END IF;
            ELSE
                EXECUTE format('REVOKE ALL ON TABLE public.%I FROM worta_stage',obj.key);
                EXECUTE format('ALTER TABLE public.%I OWNER TO worta_stage',obj.key);
            END IF;
        END LOOP;
        restricted := mode='apply';
        IF restricted AND needs_lock_grant AND NOT old_lock_grant THEN
            GRANT UPDATE (accepted_at) ON public.sync_events TO worta_stage;
        END IF;
    END LOOP;
    IF mode IN ('verify','apply') AND (NOT restricted OR old_lock_grant<>needs_lock_grant) THEN
        RAISE EXCEPTION 'Incorrect runtime profile for this revision';
    END IF;
    RAISE NOTICE 'revision=% restricted=% old_lock_grant=% target=%',
                 revision,restricted,old_lock_grant,target_id;
END
$roles$;
COMMIT;
