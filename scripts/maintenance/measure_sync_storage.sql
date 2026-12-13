-- Run with psql -X -v ON_ERROR_STOP=1. Only aggregate values leave the server.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '500ms';
SET LOCAL statement_timeout = '10s';

SELECT pg_database_size(current_database()) AS database_bytes,
       sum(pg_total_relation_size(relid)) AS public_bytes
FROM pg_stat_user_tables WHERE schemaname = 'public';
SELECT relname, pg_table_size(relid) AS table_bytes, pg_indexes_size(relid) AS index_bytes,
       pg_total_relation_size(relid) AS total_bytes
FROM pg_stat_user_tables
WHERE schemaname = 'public' AND relname IN ('sync_events', 'encrypted_objects')
ORDER BY relname;
SELECT count(*) AS objects, sum(octet_length(ciphertext)) AS ciphertext_bytes,
       count(pg_column_compression(ciphertext)) AS compressed FROM encrypted_objects;

-- Time the descriptor and payload phases independently, including binary
-- serialization. This measures warm SQL execution, not HTTP or client latency.
DO $$
DECLARE
    owner_id uuid;
    last_seq bigint;
    ids uuid[];
    started timestamptz;
    samples double precision[];
    bytes_sent bigint;
    phase text;
BEGIN
    SELECT user_id, max(server_sequence) INTO owner_id, last_seq
    FROM sync_events GROUP BY user_id ORDER BY count(*) DESC, user_id LIMIT 1;
    IF owner_id IS NULL THEN
        RAISE NOTICE 'No events to measure';
        RETURN;
    END IF;
    SELECT array_agg(event_id) INTO ids FROM (
        SELECT event_id FROM sync_events WHERE user_id = owner_id
        ORDER BY server_sequence LIMIT 200
    ) page;
    RAISE NOTICE 'Page size %', cardinality(ids);
    FOREACH phase IN ARRAY ARRAY['descriptors', 'objects', 'tail10', 'caught_up'] LOOP
        samples := '{}';
        FOR i IN 1..550 LOOP
            started := clock_timestamp();
            IF phase = 'objects' THEN
                SELECT sum(octet_length(record_send(r))) INTO bytes_sent FROM (
                    SELECT e.*, o.*, o.xmin::text FROM sync_events e
                    LEFT JOIN encrypted_objects o USING (user_id, event_id)
                    WHERE e.user_id = owner_id AND e.event_id = ANY(ids)
                    ORDER BY e.server_sequence
                ) r;
            ELSE
                SELECT sum(octet_length(record_send(r))) INTO bytes_sent FROM (
                    SELECT e.*, o.event_id, o.crypto_version, o.aad_version, o.nonce,
                           octet_length(o.ciphertext), o.xmin::text
                    FROM sync_events e LEFT JOIN encrypted_objects o USING (user_id, event_id)
                    WHERE e.user_id = owner_id AND e.server_sequence >
                        CASE phase WHEN 'tail10' THEN last_seq - 10
                                   WHEN 'caught_up' THEN last_seq ELSE 0 END
                    ORDER BY e.server_sequence LIMIT 201
                ) r;
            END IF;
            IF i > 50 THEN
                samples := array_append(samples, 1000000 * extract(epoch FROM clock_timestamp() - started));
            END IF;
        END LOOP;
        RAISE NOTICE '% bytes=% p50/p95 us=%', phase, coalesce(bytes_sent, 0),
            (SELECT percentile_disc(ARRAY[0.5, 0.95]) WITHIN GROUP (ORDER BY x) FROM unnest(samples) x);
    END LOOP;
END $$;
ROLLBACK;
