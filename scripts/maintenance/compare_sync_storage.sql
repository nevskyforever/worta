-- PostgreSQL 16, psql -X -v ON_ERROR_STOP=1. Use a small, quiet database.
-- Compare the original layout to candidates on session-local copies only.
BEGIN ISOLATION LEVEL REPEATABLE READ;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '500ms';
SET LOCAL statement_timeout = '30s';
SET LOCAL temp_buffers = '32MB';

DO $$
BEGIN
    IF (SELECT count(*) FROM (SELECT 1 FROM sync_events LIMIT 501) s) NOT BETWEEN 1 AND 500
       OR (SELECT coalesce(sum(octet_length(ciphertext)), 0) FROM encrypted_objects) > 524288 THEN
        RAISE EXCEPTION 'Requires a small sample (1..500 events, <=512 KiB ciphertext)';
    END IF;
END $$;

-- Distinct event keys for each repetition. Never publish the sample or its IDs.
CREATE TEMP TABLE feed AS
SELECT e.user_id, md5(e.event_id::text || ':' || n)::uuid AS event_id, e.device_id,
       e.project_id, e.entity_id, e.entity_type, e.operation, e.revision, e.updated_at,
       e.deleted_at, e.server_sequence + n * max(e.server_sequence) OVER () AS server_sequence,
       e.accepted_at, o.crypto_version, o.aad_version, o.nonce,
       o.ciphertext || ''::bytea AS ciphertext, o.stored_at
FROM generate_series(1,20) n CROSS JOIN sync_events e
JOIN encrypted_objects o USING (user_id,event_id)
ORDER BY n, e.server_sequence, e.user_id;

CREATE TEMP TABLE events_sample (LIKE sync_events INCLUDING CONSTRAINTS);
ALTER TABLE pg_temp.events_sample ADD PRIMARY KEY (user_id,event_id),
    ADD UNIQUE (user_id,server_sequence);
CREATE TEMP TABLE objects_sample (LIKE encrypted_objects INCLUDING CONSTRAINTS);
ALTER TABLE pg_temp.objects_sample ADD PRIMARY KEY (user_id,event_id);

DO $$
DECLARE
    trial integer;
    target integer;
    started timestamptz;
    write_ms numeric;
    read_ms numeric;
    bytes_read bigint;
BEGIN
    RAISE NOTICE 'rows %', (SELECT count(*) FROM pg_temp.feed);
    FOR trial IN 0..8 LOOP
        FOREACH target IN ARRAY (CASE WHEN trial%2 = 0 THEN ARRAY[0,2040,4080,8000]
                                  ELSE ARRAY[8000,4080,2040,0] END) LOOP
            TRUNCATE pg_temp.events_sample, pg_temp.objects_sample;
            IF target = 0 THEN
                CREATE INDEX extra_sequence ON pg_temp.events_sample (user_id,server_sequence);
                ALTER TABLE pg_temp.objects_sample ALTER COLUMN ciphertext SET STORAGE EXTENDED;
                ALTER TABLE pg_temp.objects_sample RESET (toast_tuple_target);
            ELSE
                ALTER TABLE pg_temp.objects_sample ALTER COLUMN ciphertext SET STORAGE EXTERNAL;
                EXECUTE format('ALTER TABLE pg_temp.objects_sample SET (toast_tuple_target=%s)',target);
            END IF;
            started := clock_timestamp();
            INSERT INTO pg_temp.events_sample
            SELECT user_id,event_id,device_id,project_id,entity_id,entity_type,operation,
                   revision,updated_at,deleted_at,server_sequence,accepted_at FROM pg_temp.feed;
            INSERT INTO pg_temp.objects_sample
            SELECT user_id,event_id,crypto_version,aad_version,nonce,ciphertext || ''::bytea,stored_at
            FROM pg_temp.feed;
            write_ms := 1000 * extract(epoch FROM clock_timestamp() - started);
            started := clock_timestamp();
            FOR i IN 1..5 LOOP
                SELECT sum(octet_length(record_send(o))) INTO bytes_read FROM pg_temp.objects_sample o;
            END LOOP;
            read_ms := 200 * extract(epoch FROM clock_timestamp() - started);
            IF trial > 0 THEN
                RAISE NOTICE 'trial=% target=% KiB=% write_ms=% read_ms=% bytes=%',
                    trial, target, (pg_total_relation_size('pg_temp.events_sample')
                                  + pg_total_relation_size('pg_temp.objects_sample')) / 1024,
                    round(write_ms,3), round(read_ms,3), bytes_read;
            END IF;
            IF target = 0 THEN
                DROP INDEX pg_temp.extra_sequence;
            END IF;
        END LOOP;
    END LOOP;
END $$;
ROLLBACK;
