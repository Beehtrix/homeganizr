-- +goose Up
-- Remembered devices (docs/product.md, "Devices"; docs/tenancy.md,
-- "Remembered devices"). A device is a browser that has signed in for a
-- member. It holds a marker, a random value the browser keeps in a cookie and
-- of which only the SHA-256 is stored, so that the tries at a member's
-- password from that browser are counted on the device itself and not on
-- things a stranger can spend (an email, a network address).
--
-- devices is household data under the rules of 00002: row-level security,
-- enabled and forced, lets a household transaction see and write only its
-- own household's devices. Like a session (00003) and an agent token (00012),
-- one question is asked before any household is known: which device is this
-- marker, for this email. An identity transaction that presents marker hashes
-- (app.device_marker_hashes, hex, comma-separated) reads, and updates, only
-- the rows whose hash is among them; a trigger lets that transaction change
-- nothing but the try-count columns. No setting, no row: no code path lists
-- devices or markers across households.
--
-- A removed device is kept, marked (removed_at, removed_by), and what made it
-- remembered is erased in the same statement (marker_hash becomes NULL), so a
-- kept row can never match a marker again. A restrictive policy hides the
-- marked rows from the application role, from both kinds of lookup. The rows
-- go outright only as housekeeping: a device unused for 90 days (the sweep
-- below), or the oldest of a member's eleventh.
--
-- sessions.device_id says which device a session belongs to. A device has at
-- most one session; deleting a device deletes it. The column is nullable so
-- that an instance of the previous version, which does not know it, can still
-- insert a session during a rolling deploy. Every session that exists now is
-- given a device with no marker (browser and system "other"): it is listed,
-- and remembered from its next sign-in. One that an old instance creates
-- after this migration is given its device the next time the new version
-- renews it (adopt_session_device, below).
--
-- Lock order, one for everything that ends or makes devices and sessions
-- together (docs/tenancy.md): the member's row, then the member's devices (by
-- id when there are several), then their sessions. A sign-in that makes or
-- renews a device holds the member FOR NO KEY UPDATE, so that the count of a
-- member's devices is exact, then locks the devices that give way before it
-- ends their sessions and deletes them; removing a device holds the member FOR
-- KEY SHARE, marks the device, then ends its session; a reset and a member's
-- removal (below) mark every device of the member before they delete the
-- sessions; the sweep takes devices, and their sessions go with them by the
-- foreign key, never the other way round. The two locks on the member do not
-- conflict, so the order of the devices and sessions below it is what keeps
-- them from waiting for each other.
--
-- This migration's own cost. ALTER TABLE sessions ADD COLUMN takes ACCESS
-- EXCLUSIVE on sessions, and CREATE TABLE devices REFERENCES members takes
-- SHARE ROW EXCLUSIVE on members; both are held until this transaction
-- commits, so every request that authenticates (it reads sessions) waits for
-- the whole backfill below, which is two statements over every session: about
-- 5 seconds for 300,000 sessions (a loop of one statement per session took
-- 15 seconds for the same). A household of a few hundred sessions waits
-- under a second.

SET LOCAL search_path = pg_catalog, pg_temp;

CREATE TABLE public.devices (
    id             uuid PRIMARY KEY,
    household_id   uuid NOT NULL,
    member_id      uuid NOT NULL,
    -- The SHA-256 of the marker's random value. NULL once the device was
    -- removed, and for a device made from a session that existed before this
    -- table: such a device matches no marker.
    marker_hash    bytea CHECK (octet_length(marker_hash) = 32),
    -- Closed lists, worked out by the server from the browser's own
    -- description at each sign-in. The description itself is not stored.
    browser        text NOT NULL CHECK (browser IN ('firefox', 'chrome', 'safari', 'edge', 'other')),
    system         text NOT NULL CHECK (system IN ('windows', 'mac', 'linux', 'android', 'ios', 'other')),
    created_at     timestamptz NOT NULL CHECK (isfinite(created_at)),
    -- Written at each sign-in and, with the session's, at most about once an hour.
    last_used_at   timestamptz NOT NULL CHECK (isfinite(last_used_at)),
    -- The device's own count of wrong tries, with the same ladder as the
    -- sign-in counters of 00003: failures, the level of the pause, when it
    -- ends, the last wrong try and the start of the current count. Nothing of
    -- it is ever shown.
    failures       integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
    level          integer NOT NULL DEFAULT 0 CHECK (level >= 0),
    blocked_until  timestamptz,
    last_failure_at timestamptz,
    counting_since timestamptz,
    removed_at     timestamptz CHECK (isfinite(removed_at)),
    removed_by     uuid,
    CONSTRAINT devices_marker_hash_key UNIQUE (marker_hash),
    CONSTRAINT devices_household_id_key UNIQUE (household_id, id),
    CONSTRAINT devices_removal_shape CHECK ((removed_at IS NULL) = (removed_by IS NULL)),
    CONSTRAINT devices_removal_forgets CHECK (removed_at IS NULL OR marker_hash IS NULL),
    CONSTRAINT devices_member_fkey FOREIGN KEY (household_id, member_id)
        REFERENCES public.members (household_id, id) ON DELETE CASCADE,
    CONSTRAINT devices_removed_by_fkey FOREIGN KEY (household_id, removed_by)
        REFERENCES public.members (household_id, id)
);

-- A member's current devices, for the list and the cap of ten.
CREATE INDEX devices_member_idx ON public.devices (household_id, member_id, last_used_at DESC) WHERE removed_at IS NULL;
-- The sweep of devices unused for 90 days.
CREATE INDEX devices_last_used_idx ON public.devices (last_used_at) WHERE removed_at IS NULL;
-- For the removed_by reference.
CREATE INDEX devices_removed_by_idx ON public.devices (household_id, removed_by) WHERE removed_by IS NOT NULL;

-- Every session that exists gets a device with no marker. The backfill runs
-- as the migration role, which forced row-level security binds: sessions is
-- forced, so its forcing is lifted for these statements and put back before
-- anything else can look (devices has no row-level security yet). Each is one
-- statement over all the rows, not one per session.
ALTER TABLE public.sessions ADD COLUMN device_id uuid;
ALTER TABLE public.sessions NO FORCE ROW LEVEL SECURITY;
UPDATE public.sessions SET device_id = pg_catalog.gen_random_uuid();
INSERT INTO public.devices (id, household_id, member_id, browser, system, created_at, last_used_at)
SELECT device_id, household_id, member_id, 'other', 'other', created_at, last_used_at FROM public.sessions;
ALTER TABLE public.sessions FORCE ROW LEVEL SECURITY;

ALTER TABLE public.sessions
    ADD CONSTRAINT sessions_device_fkey FOREIGN KEY (household_id, device_id)
        REFERENCES public.devices (household_id, id) ON DELETE CASCADE;
-- A device has at most one session.
CREATE UNIQUE INDEX sessions_device_key ON public.sessions (device_id) WHERE device_id IS NOT NULL;

ALTER TABLE public.devices ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

CREATE POLICY devices_household ON public.devices
    USING (household_id = NULLIF(current_setting('app.household_id', true), '')::uuid)
    WITH CHECK (household_id = NULLIF(current_setting('app.household_id', true), '')::uuid);

-- The sign-in's lookup, in an identity transaction only (no household set):
-- the rows whose marker hash is among those presented, to read and to update
-- the try count of (the trigger below limits what an update may change).
CREATE POLICY devices_presented_read ON public.devices FOR SELECT
    USING (
        NULLIF(current_setting('app.household_id', true), '') IS NULL
        AND marker_hash = ANY (ARRAY(
            SELECT decode(m, 'hex') FROM unnest(string_to_array(NULLIF(current_setting('app.device_marker_hashes', true), ''), ',')) AS m))
    );
CREATE POLICY devices_presented_update ON public.devices FOR UPDATE
    USING (
        NULLIF(current_setting('app.household_id', true), '') IS NULL
        AND marker_hash = ANY (ARRAY(
            SELECT decode(m, 'hex') FROM unnest(string_to_array(NULLIF(current_setting('app.device_marker_hashes', true), ''), ',')) AS m))
    )
    WITH CHECK (
        NULLIF(current_setting('app.household_id', true), '') IS NULL
        AND marker_hash = ANY (ARRAY(
            SELECT decode(m, 'hex') FROM unnest(string_to_array(NULLIF(current_setting('app.device_marker_hashes', true), ''), ',')) AS m))
    );

-- Outside a household, the try-count columns are all an update may change.
-- +goose StatementBegin
CREATE FUNCTION public.devices_identity_update_limits() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NULLIF(current_setting('app.household_id', true), '') IS NULL AND (
        NEW.id IS DISTINCT FROM OLD.id OR NEW.household_id IS DISTINCT FROM OLD.household_id
        OR NEW.member_id IS DISTINCT FROM OLD.member_id OR NEW.marker_hash IS DISTINCT FROM OLD.marker_hash
        OR NEW.browser IS DISTINCT FROM OLD.browser OR NEW.system IS DISTINCT FROM OLD.system
        OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.last_used_at IS DISTINCT FROM OLD.last_used_at
        OR NEW.removed_at IS DISTINCT FROM OLD.removed_at OR NEW.removed_by IS DISTINCT FROM OLD.removed_by) THEN
        RAISE EXCEPTION 'outside a household only the try count of a device changes'
            USING ERRCODE = 'insufficient_privilege', TABLE = 'devices';
    END IF;
    RETURN NEW;
END
$$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.devices_identity_update_limits() FROM PUBLIC;
CREATE TRIGGER devices_identity_update_limits BEFORE UPDATE ON public.devices
    FOR EACH ROW EXECUTE FUNCTION public.devices_identity_update_limits();

CREATE TRIGGER devices_live_member AFTER INSERT OR UPDATE OF member_id, household_id ON public.devices
    FOR EACH ROW EXECUTE FUNCTION public.require_live_reference('member_id', 'devices_member_fkey');

-- The functions below run as the owner (this role), which forced row-level
-- security also binds. A reset and a member's removal mark the devices of the
-- household the transaction is scoped to, through devices_household, which
-- binds the owner too: they need no policy of their own. The sweep takes
-- devices unused for 90 days, of any household, and nothing else.
CREATE POLICY devices_sweep_read ON public.devices FOR SELECT TO CURRENT_USER
    USING (removed_at IS NULL AND last_used_at <= statement_timestamp() - interval '90 days');
CREATE POLICY devices_sweep_lock ON public.devices FOR UPDATE TO CURRENT_USER
    USING (removed_at IS NULL AND last_used_at <= statement_timestamp() - interval '90 days') WITH CHECK (false);
CREATE POLICY devices_sweep_delete ON public.devices FOR DELETE TO CURRENT_USER
    USING (removed_at IS NULL AND last_used_at <= statement_timestamp() - interval '90 days');

-- Deletes at most 1000 devices that have not been used for 90 days by the
-- database's clock (a removed device is kept, not deleted), passing over any
-- a transaction holds, and says how many. Their sessions, long expired, go
-- with them by the foreign key: devices before sessions, the lock order of
-- the header. A session another transaction holds is waited for, which cannot
-- deadlock: whoever holds a session either holds nothing else, or holds its
-- device too, which this passes over.
-- +goose StatementBegin
CREATE FUNCTION public.sweep_stale_devices() RETURNS bigint
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
    WITH due AS (
        SELECT d.id FROM public.devices AS d
        WHERE d.removed_at IS NULL AND d.last_used_at <= pg_catalog.statement_timestamp() - interval '90 days'
        ORDER BY d.id
        LIMIT 1000
        FOR UPDATE SKIP LOCKED
    ), gone AS (
        DELETE FROM public.devices AS x USING due WHERE x.id = due.id
        RETURNING 1
    )
    SELECT pg_catalog.count(*) FROM gone
$$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.sweep_stale_devices() FROM PUBLIC;

-- A member removes one of their devices through the owner's function: the row
-- stays, marked (when, by whom), and the hash of its marker is erased in the
-- same statement. Marking is not left to the application role (see the
-- restrictive policy below, which hides a marked row from it, new row
-- included), and it holds no right to write those columns.
-- +goose StatementBegin
CREATE FUNCTION public.remove_device(p_household uuid, p_member uuid, p_id uuid, p_actor uuid, p_at timestamptz, p_after timestamptz) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_household IS DISTINCT FROM NULLIF(current_setting('app.household_id', true), '')::uuid THEN
        RETURN false;
    END IF;
    UPDATE public.devices SET removed_at = p_at, removed_by = p_actor, marker_hash = NULL
    WHERE household_id = p_household AND member_id = p_member AND id = p_id
      AND removed_at IS NULL AND last_used_at > p_after;
    RETURN FOUND;
END
$$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.remove_device(uuid, uuid, uuid, uuid, timestamptz, timestamptz) FROM PUBLIC;

-- A session without a device (one an instance of the previous version created
-- after this migration, during a rolling deploy) is given one the next time
-- the new version renews it: a device with no marker, which is listed,
-- removable and counted. The member first, then the session, as the lock order
-- of the header says (the device is a new row nobody else can hold). False when
-- the session has a device already, or is gone, or its member is.
-- +goose StatementBegin
CREATE FUNCTION public.adopt_session_device(p_household uuid, p_token_hash bytea, p_device uuid, p_at timestamptz) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_member uuid;
    v_created timestamptz;
BEGIN
    IF p_household IS DISTINCT FROM NULLIF(current_setting('app.household_id', true), '')::uuid THEN
        RETURN false;
    END IF;
    SELECT s.member_id INTO v_member FROM public.sessions AS s
    WHERE s.household_id = p_household AND s.token_hash = p_token_hash AND s.device_id IS NULL;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    PERFORM 1 FROM public.members
    WHERE household_id = p_household AND id = v_member AND deleted_at IS NULL FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    SELECT s.created_at INTO v_created FROM public.sessions AS s
    WHERE s.household_id = p_household AND s.token_hash = p_token_hash AND s.device_id IS NULL FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    INSERT INTO public.devices (id, household_id, member_id, browser, system, created_at, last_used_at)
    VALUES (p_device, p_household, v_member, 'other', 'other', v_created, p_at);
    UPDATE public.sessions SET device_id = p_device
    WHERE household_id = p_household AND token_hash = p_token_hash;
    RETURN true;
END
$$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.adopt_session_device(uuid, bytea, uuid, timestamptz) FROM PUBLIC;

-- 00016's removal of a member and its choosing of a new password, which now
-- also forget the member's devices in the same transaction.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.remove_member(p_household uuid, p_id uuid, p_actor uuid, p_at timestamptz) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_household IS DISTINCT FROM NULLIF(current_setting('app.household_id', true), '')::uuid THEN
        RETURN false;
    END IF;
    PERFORM 1 FROM public.members
    WHERE household_id = p_household AND id = p_actor AND owner AND deleted_at IS NULL FOR KEY SHARE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;

    -- Completion and discard take the task row before their actor. Hold
    -- affected tasks, including deleted tasks, before locking the member.
    PERFORM id FROM public.tasks
    WHERE household_id = p_household AND (assignee_id = p_id OR deleted_by = p_id)
    ORDER BY id FOR UPDATE;
    PERFORM 1 FROM public.members
    WHERE household_id = p_household AND id = p_id AND NOT owner AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;

    UPDATE public.tasks SET assignee_id = NULL WHERE household_id = p_household AND assignee_id = p_id;
    UPDATE public.tasks SET deleted_by = NULL WHERE household_id = p_household AND deleted_by = p_id;
    UPDATE public.occurrences SET acted_by = NULL WHERE household_id = p_household AND acted_by = p_id;
    UPDATE public.credentials SET retired_at = p_at, password_hash = NULL
    WHERE household_id = p_household AND member_id = p_id;
    -- Every remembered device of the member is forgotten, in this transaction:
    -- the row stays, marked, and what made it remembered is erased. Devices
    -- before sessions, the lock order of 00021's header: a sign-in or a
    -- removal of a device holds a device and waits for its session.
    UPDATE public.devices SET removed_at = p_at, removed_by = p_actor, marker_hash = NULL
    WHERE household_id = p_household AND member_id = p_id AND removed_at IS NULL;
    DELETE FROM public.sessions WHERE household_id = p_household AND member_id = p_id;
    DELETE FROM public.password_resets WHERE household_id = p_household AND member_id = p_id;
    -- Preserve anonymization on any token the member had revoked. Retain
    -- their own tokens, ending all unrevoked ones and hiding their history.
    UPDATE public.agent_tokens SET revoked_by = NULL WHERE household_id = p_household AND revoked_by = p_id;
    UPDATE public.agent_tokens SET owner_removed = true, revoked_at = coalesce(revoked_at, p_at),
        revoked_by = CASE WHEN revoked_at IS NULL THEN p_actor ELSE revoked_by END
    WHERE household_id = p_household AND member_id = p_id;

    UPDATE public.members SET deleted_at = p_at, deleted_by = p_actor
    WHERE household_id = p_household AND id = p_id;
    RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION public.reset_member_password(p_household uuid, p_member uuid, p_token_hash bytea, p_password_hash text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    expiry timestamptz;
    held bytea;
BEGIN
    IF p_household IS DISTINCT FROM NULLIF(current_setting('app.household_id', true), '')::uuid
        OR octet_length(p_token_hash) IS DISTINCT FROM 32
        OR p_password_hash IS NULL OR p_password_hash NOT LIKE '$argon2id$%' THEN
        RETURN false;
    END IF;
    PERFORM 1 FROM public.members
    WHERE household_id = p_household AND id = p_member AND deleted_at IS NULL FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    DELETE FROM public.password_resets
    WHERE household_id = p_household AND member_id = p_member AND token_hash = p_token_hash
    RETURNING expires_at INTO expiry;
    IF NOT FOUND OR expiry <= clock_timestamp() THEN
        RETURN false;
    END IF;
    UPDATE public.credentials SET password_hash = p_password_hash, updated_at = statement_timestamp()
    WHERE household_id = p_household AND member_id = p_member AND retired_at IS NULL;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    DELETE FROM public.password_resets WHERE household_id = p_household AND member_id = p_member;
    -- Every remembered device of the member is forgotten, whoever knew the old
    -- password keeps nothing: the rows stay, marked, and the markers' hashes
    -- are erased, so none can match again. The caller then makes a new device
    -- for the browser that used the link.
    UPDATE public.devices SET removed_at = statement_timestamp(), removed_by = p_member, marker_hash = NULL
    WHERE household_id = p_household AND member_id = p_member AND removed_at IS NULL;
    -- Every session of the member ends, expired or not. The session sweep
    -- deletes expired sessions in an order of its own, waiting for each one
    -- held: waiting here for one session while holding another could
    -- deadlock with it. So the sessions are taken all at once or not at all;
    -- when one is held elsewhere, the reset waits for each in turn, holding
    -- none (rolling back to before it took it), and tries again.
    LOOP
        BEGIN
            PERFORM 1 FROM public.sessions
            WHERE household_id = p_household AND member_id = p_member FOR UPDATE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            NULL;
        END;
        FOR held IN SELECT token_hash FROM public.sessions WHERE household_id = p_household AND member_id = p_member LOOP
            BEGIN
                PERFORM 1 FROM public.sessions
                WHERE household_id = p_household AND token_hash = held FOR UPDATE;
                RAISE SQLSTATE 'HGW01';
            EXCEPTION WHEN SQLSTATE 'HGW01' THEN
                NULL;
            END;
        END LOOP;
    END LOOP;
    DELETE FROM public.sessions WHERE household_id = p_household AND member_id = p_member;
    RETURN true;
END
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
    -- A removed device is hidden from the application role, in every command.
    EXECUTE pg_catalog.format('CREATE POLICY devices_live ON public.devices AS RESTRICTIVE TO %I USING (removed_at IS NULL)', app);
    -- A device is created, read, listed, renewed and removed (marked); the
    -- application role deletes only the oldest of an eleventh, a current one.
    EXECUTE pg_catalog.format('GRANT SELECT (id, household_id, member_id, marker_hash, browser, system, created_at, last_used_at, failures, level, blocked_until, last_failure_at, counting_since, removed_at, removed_by) ON public.devices TO %I', app);
    EXECUTE pg_catalog.format('GRANT INSERT (id, household_id, member_id, marker_hash, browser, system, created_at, last_used_at) ON public.devices TO %I', app);
    EXECUTE pg_catalog.format('GRANT UPDATE (marker_hash, browser, system, last_used_at, failures, level, blocked_until, last_failure_at, counting_since), DELETE ON public.devices TO %I', app);
    EXECUTE pg_catalog.format('GRANT SELECT (device_id), INSERT (device_id) ON public.sessions TO %I', app);
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.sweep_stale_devices() TO %I', app);
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.remove_device(uuid, uuid, uuid, uuid, timestamptz, timestamptz) TO %I', app);
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.adopt_session_device(uuid, bytea, uuid, timestamptz) TO %I', app);
END
$$;
-- +goose StatementEnd

SET LOCAL search_path TO DEFAULT;

-- +goose Down
-- Takes back the rights, then drops the table (with its policies, indexes and
-- triggers), the session's reference, the functions, and puts 00016's
-- functions back. The devices are lost: everyone is remembered afresh.
SET LOCAL search_path = pg_catalog, pg_temp;

-- +goose StatementBegin
DO $$
DECLARE
    app text := pg_catalog.current_setting('homeganizr.app_role', true);
BEGIN
    IF app IS NOT NULL AND app <> '' AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = app) THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON public.devices FROM %I', app);
        EXECUTE pg_catalog.format('REVOKE SELECT (device_id), INSERT (device_id) ON public.sessions FROM %I', app);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.sweep_stale_devices() FROM %I', app);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.remove_device(uuid, uuid, uuid, uuid, timestamptz, timestamptz) FROM %I', app);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.adopt_session_device(uuid, bytea, uuid, timestamptz) FROM %I', app);
    END IF;
END
$$;
-- +goose StatementEnd

SET LOCAL search_path TO DEFAULT;

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.remove_member(p_household uuid, p_id uuid, p_actor uuid, p_at timestamptz) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_household IS DISTINCT FROM NULLIF(current_setting('app.household_id', true), '')::uuid THEN
        RETURN false;
    END IF;
    PERFORM 1 FROM public.members
    WHERE household_id = p_household AND id = p_actor AND owner AND deleted_at IS NULL FOR KEY SHARE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;

    -- Completion and discard take the task row before their actor. Hold
    -- affected tasks, including deleted tasks, before locking the member.
    PERFORM id FROM public.tasks
    WHERE household_id = p_household AND (assignee_id = p_id OR deleted_by = p_id)
    ORDER BY id FOR UPDATE;
    PERFORM 1 FROM public.members
    WHERE household_id = p_household AND id = p_id AND NOT owner AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;

    UPDATE public.tasks SET assignee_id = NULL WHERE household_id = p_household AND assignee_id = p_id;
    UPDATE public.tasks SET deleted_by = NULL WHERE household_id = p_household AND deleted_by = p_id;
    UPDATE public.occurrences SET acted_by = NULL WHERE household_id = p_household AND acted_by = p_id;
    UPDATE public.credentials SET retired_at = p_at, password_hash = NULL
    WHERE household_id = p_household AND member_id = p_id;
    DELETE FROM public.sessions WHERE household_id = p_household AND member_id = p_id;
    DELETE FROM public.password_resets WHERE household_id = p_household AND member_id = p_id;
    -- Preserve anonymization on any token the member had revoked. Retain
    -- their own tokens, ending all unrevoked ones and hiding their history.
    UPDATE public.agent_tokens SET revoked_by = NULL WHERE household_id = p_household AND revoked_by = p_id;
    UPDATE public.agent_tokens SET owner_removed = true, revoked_at = coalesce(revoked_at, p_at),
        revoked_by = CASE WHEN revoked_at IS NULL THEN p_actor ELSE revoked_by END
    WHERE household_id = p_household AND member_id = p_id;

    UPDATE public.members SET deleted_at = p_at, deleted_by = p_actor
    WHERE household_id = p_household AND id = p_id;
    RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION public.reset_member_password(p_household uuid, p_member uuid, p_token_hash bytea, p_password_hash text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    expiry timestamptz;
    held bytea;
BEGIN
    IF p_household IS DISTINCT FROM NULLIF(current_setting('app.household_id', true), '')::uuid
        OR octet_length(p_token_hash) IS DISTINCT FROM 32
        OR p_password_hash IS NULL OR p_password_hash NOT LIKE '$argon2id$%' THEN
        RETURN false;
    END IF;
    PERFORM 1 FROM public.members
    WHERE household_id = p_household AND id = p_member AND deleted_at IS NULL FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    DELETE FROM public.password_resets
    WHERE household_id = p_household AND member_id = p_member AND token_hash = p_token_hash
    RETURNING expires_at INTO expiry;
    IF NOT FOUND OR expiry <= clock_timestamp() THEN
        RETURN false;
    END IF;
    UPDATE public.credentials SET password_hash = p_password_hash, updated_at = statement_timestamp()
    WHERE household_id = p_household AND member_id = p_member AND retired_at IS NULL;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    DELETE FROM public.password_resets WHERE household_id = p_household AND member_id = p_member;
    -- Every session of the member ends, expired or not. The session sweep
    -- deletes expired sessions in an order of its own, waiting for each one
    -- held: waiting here for one session while holding another could
    -- deadlock with it. So the sessions are taken all at once or not at all;
    -- when one is held elsewhere, the reset waits for each in turn, holding
    -- none (rolling back to before it took it), and tries again.
    LOOP
        BEGIN
            PERFORM 1 FROM public.sessions
            WHERE household_id = p_household AND member_id = p_member FOR UPDATE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            NULL;
        END;
        FOR held IN SELECT token_hash FROM public.sessions WHERE household_id = p_household AND member_id = p_member LOOP
            BEGIN
                PERFORM 1 FROM public.sessions
                WHERE household_id = p_household AND token_hash = held FOR UPDATE;
                RAISE SQLSTATE 'HGW01';
            EXCEPTION WHEN SQLSTATE 'HGW01' THEN
                NULL;
            END;
        END LOOP;
    END LOOP;
    DELETE FROM public.sessions WHERE household_id = p_household AND member_id = p_member;
    RETURN true;
END
$$;

-- +goose StatementEnd

DROP FUNCTION public.sweep_stale_devices();
DROP FUNCTION public.remove_device(uuid, uuid, uuid, uuid, timestamptz, timestamptz);
DROP FUNCTION public.adopt_session_device(uuid, bytea, uuid, timestamptz);
ALTER TABLE public.sessions DROP COLUMN device_id;
DROP TABLE public.devices;
DROP FUNCTION public.devices_identity_update_limits();
