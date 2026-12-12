-- +goose Up
-- Password reset links (docs/product.md, "Forgotten password"). A row is one
-- link that was handed to the mail server for a member: only the SHA-256 of
-- the link's random token is stored, with the member it opens and when it
-- stops working. It is deleted when it is used, when a newer link for the
-- same member has been accepted by the mail server, when its email could not
-- be sent, when the member is removed, and by the sweep once it has expired.
--
-- Row-level security, enabled and forced. No household transaction sees a
-- row: nothing lists links, not even a household's own. The application role
-- reaches a row only in an identity transaction (no household set) that
-- presents the link's token hash in app.password_reset_token_hash:
--   - to read it, before the redemption;
--   - to delete it, when its email could not be sent.
-- Everything else goes through functions that run as the table's owner and
-- check the household the transaction is scoped to: creating a link (which
-- holds the member's row, so a removal either sees and deletes the link or
-- finds it is never made), the redemption (which also writes the new
-- password verifier and ends the member's sessions), retiring a member's
-- earlier links, the sweep, and a member's removal. Sign-in holds the
-- member's credential through hold_credential_verifier, below, so that a
-- password checked against the old verifier never yields a session that
-- outlives a reset.
--
-- Lock order, the member's row first: a removal takes it FOR UPDATE; the
-- redemption and retiring earlier links FOR NO KEY UPDATE, so they take
-- turns for one member and never deadlock on the member's links; creating a
-- link and a sign-in FOR KEY SHARE, which neither of those waits for. Then
-- the member's links, then the credential.
--
-- Whether a link has run out is decided by the database's clock, which also
-- set expires_at.

SET LOCAL search_path = pg_catalog, pg_temp;

CREATE TABLE public.password_resets (
    token_hash   bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    member_id    uuid NOT NULL,
    household_id uuid NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT statement_timestamp(),
    expires_at   timestamptz NOT NULL,
    CONSTRAINT password_resets_expiry_after_creation CHECK (expires_at > created_at),
    -- The longest lifetime the configuration allows.
    CONSTRAINT password_resets_lifetime_bounded CHECK (expires_at <= created_at + interval '24 hours'),
    CONSTRAINT password_resets_member_fkey FOREIGN KEY (household_id, member_id)
        REFERENCES public.members (household_id, id) ON DELETE CASCADE
);

CREATE INDEX password_resets_member_idx ON public.password_resets (household_id, member_id);
CREATE INDEX password_resets_expiry_idx ON public.password_resets (expires_at);

ALTER TABLE public.password_resets ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- The one link whose hash is presented, in an identity transaction only.
-- DELETE also uses this policy when its query names columns.
CREATE POLICY password_resets_presented_read ON public.password_resets FOR SELECT
    USING (
        NULLIF(current_setting('app.household_id', true), '') IS NULL
        AND token_hash = decode(NULLIF(current_setting('app.password_reset_token_hash', true), ''), 'hex')
    );

-- A link whose email could not be sent is deleted by the worker.
CREATE POLICY password_resets_presented_discard ON public.password_resets FOR DELETE
    USING (
        NULLIF(current_setting('app.household_id', true), '') IS NULL
        AND token_hash = decode(NULLIF(current_setting('app.password_reset_token_hash', true), ''), 'hex')
    );

-- The functions below run as the owner (this role), which forced row-level
-- security also binds: it reads and deletes the links of the household the
-- transaction is scoped to, and nothing else; the sweep, expired links only.
CREATE POLICY password_resets_owner_read ON public.password_resets FOR SELECT TO CURRENT_USER
    USING (household_id = NULLIF(current_setting('app.household_id', true), '')::uuid);
CREATE POLICY password_resets_owner_insert ON public.password_resets FOR INSERT TO CURRENT_USER
    WITH CHECK (household_id = NULLIF(current_setting('app.household_id', true), '')::uuid);
CREATE POLICY password_resets_owner_delete ON public.password_resets FOR DELETE TO CURRENT_USER
    USING (household_id = NULLIF(current_setting('app.household_id', true), '')::uuid);
CREATE POLICY password_resets_sweep_read ON public.password_resets FOR SELECT
    TO CURRENT_USER USING (expires_at <= statement_timestamp());
CREATE POLICY password_resets_sweep_lock ON public.password_resets FOR UPDATE
    TO CURRENT_USER USING (expires_at <= statement_timestamp()) WITH CHECK (false);
CREATE POLICY password_resets_sweep_delete ON public.password_resets FOR DELETE
    TO CURRENT_USER USING (expires_at <= statement_timestamp());

-- +goose StatementBegin
-- Stores link p_token_hash for member p_member of the household the
-- transaction is scoped to, lasting p_lifetime_us microseconds from now by
-- the database's clock, and says when it stops working. NULL, with nothing
-- stored, when the member is not current or has no live credential. The
-- member's row is held first (FOR KEY SHARE, as every write naming a member
-- does), so a removal under way is waited for and then refuses the link,
-- and a removal that starts after waits and then deletes the link with the
-- member's others.
CREATE FUNCTION public.issue_password_reset(p_household uuid, p_member uuid, p_token_hash bytea, p_lifetime_us bigint) RETURNS timestamptz
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    expiry timestamptz;
BEGIN
    IF p_household IS DISTINCT FROM NULLIF(current_setting('app.household_id', true), '')::uuid
        OR octet_length(p_token_hash) IS DISTINCT FROM 32 OR p_lifetime_us IS NULL THEN
        RETURN NULL;
    END IF;
    PERFORM 1 FROM public.members
    WHERE household_id = p_household AND id = p_member AND deleted_at IS NULL FOR KEY SHARE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    PERFORM 1 FROM public.credentials
    WHERE household_id = p_household AND member_id = p_member AND retired_at IS NULL AND password_hash IS NOT NULL;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    INSERT INTO public.password_resets (token_hash, member_id, household_id, expires_at)
    VALUES (p_token_hash, p_member, p_household, statement_timestamp() + p_lifetime_us * interval '1 microsecond')
    RETURNING expires_at INTO expiry;
    RETURN expiry;
END
$$;

-- Uses the link p_token_hash of member p_member: in the household the
-- transaction is scoped to, it deletes every link of the member (the one
-- used included), writes the new password verifier and ends every session of
-- the member. False, with nothing changed that the caller keeps (it rolls
-- back on false), when the link is unknown, of another member, expired by the
-- database's clock, or when the member or their credential is no longer
-- live. The member's row is held first (FOR NO KEY UPDATE), before the
-- link's: a removal (FOR UPDATE) racing a reset waits or is waited for, and
-- retiring earlier links (also FOR NO KEY UPDATE) takes turns with it, so
-- neither deadlocks with it on the links. Sign-ins and links being created
-- (FOR KEY SHARE) are not waited for there. Writing the verifier then waits
-- for a sign-in holding the credential (hold_credential_verifier), so the
-- session that sign-in made is committed, and deleted here, before the
-- reset commits. Access tokens are left alone. The caller presents the
-- hash, never the token.
CREATE FUNCTION public.reset_member_password(p_household uuid, p_member uuid, p_token_hash bytea, p_password_hash text) RETURNS boolean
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

-- Once the mail server has accepted the email of link p_token_hash, the
-- member's earlier links stop working: deletes the links of the member the
-- link names that were created before it, in the household the transaction
-- is scoped to, and says how many. A newer link stays, even when its own
-- email is accepted first. Nothing when the link is gone (used meanwhile)
-- or the member was removed. The member's row is held first (FOR NO KEY
-- UPDATE), as the redemption does, so the two take turns.
CREATE FUNCTION public.supersede_password_resets(p_household uuid, p_token_hash bytea) RETURNS bigint
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_member uuid;
    gone bigint;
BEGIN
    IF p_household IS DISTINCT FROM NULLIF(current_setting('app.household_id', true), '')::uuid THEN
        RETURN 0;
    END IF;
    SELECT member_id INTO v_member FROM public.password_resets
    WHERE household_id = p_household AND token_hash = p_token_hash;
    IF NOT FOUND THEN
        RETURN 0;
    END IF;
    PERFORM 1 FROM public.members
    WHERE household_id = p_household AND id = v_member AND deleted_at IS NULL FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RETURN 0;
    END IF;
    -- The link is read again, now that the member is held: a redemption
    -- that went first has deleted it, and then nothing is deleted here.
    -- Ties on created_at are broken by the hash, so of two links exactly one
    -- is the earlier.
    DELETE FROM public.password_resets r
    WHERE r.household_id = p_household AND r.member_id = v_member
      AND (r.created_at, r.token_hash) < (SELECT k.created_at, k.token_hash FROM public.password_resets k
                                          WHERE k.household_id = p_household AND k.token_hash = p_token_hash);
    GET DIAGNOSTICS gone = ROW_COUNT;
    RETURN gone;
END
$$;

-- Holds the live credential of member p_member, of the household the
-- transaction is scoped to, until the transaction ends (FOR SHARE, which a
-- reset's write of the verifier waits for, and which waits for a reset
-- under way), and says whether its verifier is still p_password_hash. A
-- sign-in calls it after holding the member and before creating the
-- session, with the verifier it checked the password against: false means
-- the password was changed since, and the sign-in is refused. So no session
-- made from the old password survives a reset: either the reset waits and
-- then deletes it, or the sign-in waits and then sees the new verifier.
CREATE FUNCTION public.hold_credential_verifier(p_household uuid, p_member uuid, p_password_hash text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_household IS DISTINCT FROM NULLIF(current_setting('app.household_id', true), '')::uuid THEN
        RETURN false;
    END IF;
    PERFORM 1 FROM public.credentials
    WHERE household_id = p_household AND member_id = p_member AND retired_at IS NULL
      AND password_hash = p_password_hash
    FOR SHARE;
    RETURN FOUND;
END
$$;

-- Deletes at most 1000 links that have expired by the database's clock,
-- passing over any a transaction holds, and says how many.
CREATE FUNCTION public.sweep_expired_password_resets() RETURNS bigint
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
    WITH gone AS (
        DELETE FROM public.password_resets
        WHERE token_hash IN (
            SELECT token_hash FROM public.password_resets
            WHERE expires_at <= pg_catalog.statement_timestamp()
            ORDER BY expires_at
            LIMIT 1000
            FOR UPDATE SKIP LOCKED
        )
        RETURNING 1
    )
    SELECT pg_catalog.count(*) FROM gone
$$;

-- 00013's removal, which now also deletes the member's password reset
-- links, after their sessions: a removed member's link is gone, not only
-- refused.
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
-- +goose StatementEnd

REVOKE ALL ON FUNCTION public.issue_password_reset(uuid, uuid, bytea, bigint),
    public.reset_member_password(uuid, uuid, bytea, text), public.supersede_password_resets(uuid, bytea),
    public.hold_credential_verifier(uuid, uuid, text), public.sweep_expired_password_resets() FROM PUBLIC;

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
    -- A link is read before its redemption and deleted when its email
    -- failed; everything else, creating it included, goes through the
    -- functions.
    EXECUTE pg_catalog.format('GRANT SELECT (token_hash, member_id, household_id, expires_at), DELETE ON public.password_resets TO %I', app);
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.issue_password_reset(uuid, uuid, bytea, bigint), '
        'public.reset_member_password(uuid, uuid, bytea, text), public.supersede_password_resets(uuid, bytea), '
        'public.hold_credential_verifier(uuid, uuid, text), public.sweep_expired_password_resets() TO %I', app);
END
$$;
-- +goose StatementEnd

SET LOCAL search_path TO DEFAULT;

-- +goose Down
SET LOCAL search_path = pg_catalog, pg_temp;

-- +goose StatementBegin
DO $$
DECLARE
    app text := pg_catalog.current_setting('homeganizr.app_role', true);
BEGIN
    IF app IS NOT NULL AND app <> '' AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = app) THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON public.password_resets FROM %I', app);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.issue_password_reset(uuid, uuid, bytea, bigint), '
            'public.reset_member_password(uuid, uuid, bytea, text), public.supersede_password_resets(uuid, bytea), '
            'public.hold_credential_verifier(uuid, uuid, text), public.sweep_expired_password_resets() FROM %I', app);
    END IF;
END
$$;
-- +goose StatementEnd

-- 00013's removal, as it was.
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
-- +goose StatementEnd

DROP FUNCTION public.issue_password_reset(uuid, uuid, bytea, bigint),
    public.reset_member_password(uuid, uuid, bytea, text), public.supersede_password_resets(uuid, bytea),
    public.hold_credential_verifier(uuid, uuid, text), public.sweep_expired_password_resets();
DROP TABLE public.password_resets;

SET LOCAL search_path TO DEFAULT;
