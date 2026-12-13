-- +goose Up
-- Evict stale counter rows instead of refusing sign-in when the counters are
-- full. At the ceiling (counters.max-rows) the app makes room by deleting
-- counter rows rather than refusing the request that needs a new one. It
-- never deletes a row that protects a real member, and these columns are how
-- it tells (service/ceiling.go states the rule).
--
-- sign_in_throttles.protected: the row of a member's email (an email that has
-- an account). The app writes it on every counted try, so a row made before
-- the account existed, or by an instance of the previous version, is
-- promoted on the next counted try. The constant default lets an instance of
-- the previous version, which does not know the column, still insert during
-- a rolling deploy; its rows are unprotected until the new version saves
-- them. Adding a column with a constant default rewrites nothing.
--
-- rate_limits.protected: a counter whose key names something that exists (a
-- household, a live link, a member's email). It is written when the row is
-- created and never changed, so it needs no UPDATE grant.
--
-- rate_limits.ends_at: when the counter's current window ends. It is set when
-- the row is created and whenever its window restarts, and orders the rows to
-- evict: windows already over first, then the soonest to end. A row without
-- one (made by the previous version) is never evicted; the sweep takes it as
-- before. Nullable without a default, so nothing is rewritten.
--
-- The indexes that serve the eviction are built in the next migration,
-- without blocking writes.
SET LOCAL search_path = pg_catalog, pg_temp;

ALTER TABLE public.sign_in_throttles ADD COLUMN protected boolean NOT NULL DEFAULT false;
ALTER TABLE public.rate_limits ADD COLUMN protected boolean NOT NULL DEFAULT false;
ALTER TABLE public.rate_limits ADD COLUMN ends_at timestamptz;

-- The application role writes sign_in_throttles.protected on every save and
-- rate_limits.ends_at when a window restarts. SELECT and INSERT already cover
-- the whole of both tables (00003).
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
    EXECUTE pg_catalog.format('GRANT UPDATE (protected) ON public.sign_in_throttles TO %I', app);
    EXECUTE pg_catalog.format('GRANT UPDATE (ends_at) ON public.rate_limits TO %I', app);
END
$$;
-- +goose StatementEnd

SET LOCAL search_path TO DEFAULT;

-- +goose Down
SET LOCAL search_path = pg_catalog, pg_temp;

-- Dropping a column drops the privileges on it.
ALTER TABLE public.rate_limits DROP COLUMN ends_at;
ALTER TABLE public.rate_limits DROP COLUMN protected;
ALTER TABLE public.sign_in_throttles DROP COLUMN protected;

SET LOCAL search_path TO DEFAULT;
