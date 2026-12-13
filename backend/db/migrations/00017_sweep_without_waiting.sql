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
-- deadlock. A session it passes over is held by another transaction: a
-- removal, a sign-out or a password reset, which deletes it when it commits,
-- or a request renewing it. If that transaction rolls back instead, the next
-- sweep deletes the session. A count of 0 can therefore mean that every
-- expired session was held, not only that none had expired.
--
-- 00016_password_resets.sql says, in reset_member_password, that the session
-- sweep waits for each expired session held. That is no longer so; the
-- reset's way of taking a member's sessions all at once or not at all stays
-- right, and the two still cannot deadlock.

-- Locking a row, as FOR UPDATE does, also needs an UPDATE policy that lets
-- the row through, and forced row-level security binds the function's owner
-- (the migration role, which is not a superuser): without this policy the
-- sweep would see the expired sessions but lock, and so delete, none. Only
-- the owner gets it, for expired sessions alone, in the form of the other two
-- sweeps' lock policies (00005, 00016). It lets the owner lock an expired
-- session of any household. Its own WITH CHECK passes no row, but PostgreSQL
-- ORs permissive UPDATE policies, so with the checks of sessions_household
-- or sessions_presented_renew (00003, every role) the owner could in
-- principle also update one, for instance with its session-token setting
-- set. Nothing run as the owner updates sessions, and the policy opens
-- nothing to the application role.
CREATE POLICY sessions_sweep_lock ON public.sessions FOR UPDATE
    TO CURRENT_USER USING (expires_at <= pg_catalog.statement_timestamp()) WITH CHECK (false);

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.sweep_expired_sessions() RETURNS bigint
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
CREATE OR REPLACE FUNCTION public.sweep_expired_sessions() RETURNS bigint
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
    WITH gone AS (DELETE FROM public.sessions WHERE expires_at <= pg_catalog.now() RETURNING 1)
    SELECT pg_catalog.count(*) FROM gone
$$;
-- +goose StatementEnd

DROP POLICY sessions_sweep_lock ON public.sessions;
