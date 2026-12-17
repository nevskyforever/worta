-- Run as the database owner on worta_stage after revoking temporary migration
-- privileges. PostgreSQL runs ON DELETE CASCADE as each child table's owner.
-- Keep USAGE while this NOLOGIN role owns the two tables, including on restores.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_roles
        WHERE rolname = 'worta_stage_migrate'
          AND NOT rolcanlogin AND NOT rolsuper
          AND NOT has_database_privilege(oid, current_database(), 'CONNECT')
          AND NOT has_schema_privilege(oid, 'public', 'CREATE')
          AND oid = (SELECT relowner FROM pg_class WHERE oid = 'public.web_preferences'::regclass)
          AND oid = (SELECT relowner FROM pg_class WHERE oid = 'public.notification_reads'::regclass)
    ) THEN
        RAISE EXCEPTION 'Unexpected account table ownership or migration role privileges';
    END IF;

    GRANT USAGE ON SCHEMA public TO worta_stage_migrate;
END
$$;
