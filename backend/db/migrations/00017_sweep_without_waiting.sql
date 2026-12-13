-- +goose Up
-- The hourly sweep used to delete the expired sessions in one statement that
-- waited for every row it met. A removal that deletes a member's sessions at
-- the same moment holds some of those rows, and the two statements can then
-- wait on each other: PostgreSQL cancels one, and when it is the removal the
-- owner's removal fails and has to be retried (nothing is lost). The password
-- reset was fixed the same way, by never waiting while holding a lock.
--
-- The sweep now takes the rows it can have, in one order, and leaves the rest
-- for its next run: FOR UPDATE SKIP LOCKED, ordered by the primary key, then a
-- delete of exactly those rows. It never waits, so it can never be part of a
-- deadlock, and the sessions it skips are the ones a removal is deleting now.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION sweep_expired_sessions() RETURNS bigint
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
    WITH due AS (
        SELECT s.token_hash FROM public.sessions AS s
        WHERE s.expires_at <= pg_catalog.now()
        ORDER BY s.token_hash
        FOR UPDATE SKIP LOCKED
    ), gone AS (
        DELETE FROM public.sessions AS d USING due WHERE d.token_hash = due.token_hash
        RETURNING 1
    )
    SELECT pg_catalog.count(*) FROM gone
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION sweep_expired_sessions() RETURNS bigint
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
    WITH gone AS (DELETE FROM public.sessions WHERE expires_at <= pg_catalog.now() RETURNING 1)
    SELECT pg_catalog.count(*) FROM gone
$$;
-- +goose StatementEnd
