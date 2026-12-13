-- +goose Up
-- Signing out everywhere else, and a session's absolute end (docs/tenancy.md,
-- "Signing out everywhere else" and "How long a session lasts, and how many").
--
-- 1. A session ends at most 90 days after it started (sessions.created_at,
--    which nothing updates), whatever its use. The application enforces it
--    where it writes (the session's creation and renewal never set expires_at
--    past it) and where it reads (a session older than that is refused and
--    deleted); this migration gives it what it needs to do so in SQL:
--    - the right to read created_at, which 00003 did not grant;
--    - the sweep, which also takes a session past its absolute end, as it
--      takes an expired one, so that a row 00021 or earlier left with a far
--      expires_at goes at the next sweep instead of waiting for its next use.
--    No statement rewrites sessions: a row that exists is held to the rule
--    from its next use, or its next sweep. The length is written here as 2160
--    hours, not 90 days: a day is not always 24 hours for timestamptz
--    arithmetic, and the application counts 90 * 24 hours.
--
-- 2. sign_out_other_devices() forgets every device of a member but one, in one
--    statement, as remove_device() forgets one: the rows stay, marked (when,
--    by whom), and the hash of each marker is erased in the same statement.
--    The application role cannot write those columns itself (the restrictive
--    policy of 00021 hides a marked row from it), so it goes through this
--    function, which checks that the household is the transaction's and that
--    the member is a live member of it.
--
--    Lock order (00021's header): the member's row, held by the caller; then
--    the member's devices, by id, all of them, the one that stays included,
--    taken in this statement before any is changed (the CTE is materialized so
--    that the locks are taken in id order, as a sign-in that evicts a device
--    takes them); then the sessions, which the caller deletes afterwards.
--    The one that stays is locked here too, so that a sign-in of that device
--    which holds it and waits for another cannot meet this statement holding
--    that other and waiting for it.
SET LOCAL search_path = pg_catalog, pg_temp;

-- +goose StatementBegin
CREATE FUNCTION public.sign_out_other_devices(p_household uuid, p_member uuid, p_keep uuid, p_at timestamptz) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_household IS DISTINCT FROM NULLIF(current_setting('app.household_id', true), '')::uuid THEN
        RETURN false;
    END IF;
    PERFORM 1 FROM public.members
    WHERE household_id = p_household AND id = p_member AND deleted_at IS NULL FOR KEY SHARE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    WITH held AS MATERIALIZED (
        SELECT id FROM public.devices
        WHERE household_id = p_household AND member_id = p_member AND removed_at IS NULL
        ORDER BY id
        FOR UPDATE
    )
    UPDATE public.devices AS d SET removed_at = p_at, removed_by = p_member, marker_hash = NULL
    FROM held
    WHERE d.id = held.id AND d.id IS DISTINCT FROM p_keep;
    RETURN true;
END
$$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.sign_out_other_devices(uuid, uuid, uuid, timestamptz) FROM PUBLIC;

-- The sweep takes a session past its absolute end as it takes an expired one.
DROP POLICY sessions_sweep_lock ON public.sessions;
CREATE POLICY sessions_sweep_lock ON public.sessions FOR UPDATE
    TO CURRENT_USER
    USING (expires_at <= pg_catalog.statement_timestamp() OR created_at <= pg_catalog.statement_timestamp() - interval '2160 hours')
    WITH CHECK (false);

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.sweep_expired_sessions() RETURNS bigint
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
    WITH due AS (
        SELECT s.token_hash FROM public.sessions AS s
        WHERE s.expires_at <= pg_catalog.now() OR s.created_at <= pg_catalog.now() - interval '2160 hours'
        ORDER BY s.token_hash
        FOR UPDATE SKIP LOCKED
    ), gone AS (
        DELETE FROM public.sessions AS d USING due WHERE d.token_hash = due.token_hash
        RETURNING 1
    )
    SELECT pg_catalog.count(*) FROM gone
$$;
-- +goose StatementEnd

-- +goose StatementBegin
DO $$
DECLARE
    app text := pg_catalog.current_setting('homeganizr.app_role', true);
BEGIN
    IF app IS NULL OR app = '' OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = app) THEN
        RAISE EXCEPTION 'the application role does not exist: create it before migrating'
            USING ERRCODE = 'undefined_object';
    END IF;
    IF app = CURRENT_USER THEN
        RAISE EXCEPTION 'the application role must not be the role that runs the migrations'
            USING ERRCODE = 'invalid_grant_operation';
    END IF;
    -- A session's start is read to hold it to its absolute end, and by the
    -- renewal, which keeps its new end within it.
    EXECUTE pg_catalog.format('GRANT SELECT (created_at) ON public.sessions TO %I', app);
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.sign_out_other_devices(uuid, uuid, uuid, timestamptz) TO %I', app);
END
$$;
-- +goose StatementEnd

SET LOCAL search_path TO DEFAULT;

-- +goose Down
-- Takes back the rights, drops the function and puts 00017's sweep back.
SET LOCAL search_path = pg_catalog, pg_temp;

-- +goose StatementBegin
DO $$
DECLARE
    app text := pg_catalog.current_setting('homeganizr.app_role', true);
BEGIN
    IF app IS NOT NULL AND app <> '' AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = app) THEN
        EXECUTE pg_catalog.format('REVOKE SELECT (created_at) ON public.sessions FROM %I', app);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.sign_out_other_devices(uuid, uuid, uuid, timestamptz) FROM %I', app);
    END IF;
END
$$;
-- +goose StatementEnd

DROP FUNCTION public.sign_out_other_devices(uuid, uuid, uuid, timestamptz);

DROP POLICY sessions_sweep_lock ON public.sessions;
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

SET LOCAL search_path TO DEFAULT;
