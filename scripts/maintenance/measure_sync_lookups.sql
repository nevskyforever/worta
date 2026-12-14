-- PostgreSQL 16. Measure the actual lookup shapes without returning user data.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog, public, pg_temp;
SET LOCAL lock_timeout = '500ms';
SET LOCAL statement_timeout = '15s';
DO $$
DECLARE
    sample public.sync_events%ROWTYPE;
    kind text;
    started timestamptz;
    timings double precision[];
    result record;
BEGIN
    SELECT * INTO sample FROM public.sync_events
    WHERE entity_type = 'progress' AND project_id IS NOT NULL
    ORDER BY server_sequence, user_id LIMIT 1;
    IF NOT FOUND THEN
        RAISE NOTICE 'No progress history to measure';
        RETURN;
    END IF;
    FOREACH kind IN ARRAY ARRAY['parent', 'new_entity', 'project_stats', 'max_revision', 'latest_metadata'] LOOP
        timings := '{}';
        FOR i IN 1..220 LOOP
            started := clock_timestamp();
            IF kind IN ('parent', 'new_entity') THEN
                SELECT e.* INTO result FROM public.sync_events e
                WHERE e.user_id = sample.user_id AND e.project_id = sample.project_id
                  AND e.entity_type = sample.entity_type
                  AND e.entity_id = CASE WHEN kind = 'parent' THEN sample.entity_id ELSE 'benchmark-missing' END
                ORDER BY e.server_sequence DESC LIMIT 1;
            ELSIF kind = 'project_stats' THEN
                SELECT count(e.event_id), coalesce(max(e.server_sequence),0) INTO result
                FROM public.sync_events e
                WHERE e.user_id = sample.user_id AND e.project_id = sample.project_id;
            ELSIF kind = 'max_revision' THEN
                SELECT max(e.revision) INTO result FROM public.sync_events e
                WHERE e.user_id = sample.user_id AND e.project_id = sample.project_id
                  AND e.entity_type = sample.entity_type AND e.entity_id = sample.entity_id;
            ELSE
                SELECT e.* INTO result FROM public.sync_events e
                WHERE e.user_id = sample.user_id AND e.project_id = sample.project_id
                  AND e.entity_type = 'project_metadata'
                ORDER BY e.server_sequence DESC LIMIT 1;
            END IF;
            IF i > 20 THEN
                timings := array_append(timings, 1000000 * extract(epoch FROM clock_timestamp() - started));
            END IF;
        END LOOP;
        RAISE NOTICE '% p50/p95 us=%', kind,
            (SELECT percentile_disc(ARRAY[0.5, 0.95]) WITHIN GROUP (ORDER BY x) FROM unnest(timings) x);
    END LOOP;
END $$;
ROLLBACK;
