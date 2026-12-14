-- +goose Up
-- The version of what a member's Me shows (the contract's Me.version), counted
-- by the database so that every instance gives the same answer and the order
-- of two changes is the order of their commits.
--
-- The counter is members.version, one number per member. Me is the member plus
-- the household's time zone, so a change of the time zone adds one to every
-- member of the household, in the same transaction. Each UPDATE of a member's
-- row adds one, and the row lock of that UPDATE puts the additions in commit
-- order: a second change waits for the first, reads its result, and adds one
-- to that. If state A committed before state B of one member, version(A) is
-- lower than version(B). A reader that reads the member and the household in
-- one statement sees one committed state, so two different states never have
-- the same version.
--
-- The addition is done by triggers, so that no query can forget it and no
-- query can set the number: the member trigger ignores what the statement
-- wrote and adds one to the old value. The household trigger runs as the
-- migration role (SECURITY DEFINER) because the application role may not
-- write members.version; the row-level security of members still applies to
-- it (the household of the transaction), so it reaches only that household.
SET LOCAL search_path = pg_catalog, pg_temp;

ALTER TABLE public.members
    ADD COLUMN version bigint NOT NULL DEFAULT 1
        CONSTRAINT members_version_positive CHECK (version >= 1);

-- +goose StatementBegin
CREATE FUNCTION public.members_add_version() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    NEW.version := OLD.version + 1;
    RETURN NEW;
END
$$;
-- +goose StatementEnd

CREATE TRIGGER members_add_version BEFORE UPDATE ON public.members
    FOR EACH ROW EXECUTE FUNCTION public.members_add_version();

-- +goose StatementBegin
CREATE FUNCTION public.household_zone_moves_members() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    -- The new value is replaced by the member trigger: it adds one.
    UPDATE public.members SET version = version WHERE household_id = NEW.id;
    RETURN NULL;
END
$$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.household_zone_moves_members() FROM PUBLIC;

CREATE TRIGGER household_zone_moves_members AFTER UPDATE OF time_zone ON public.households
    FOR EACH ROW WHEN (OLD.time_zone IS DISTINCT FROM NEW.time_zone)
    EXECUTE FUNCTION public.household_zone_moves_members();

SET LOCAL search_path TO DEFAULT;

-- +goose Down
SET LOCAL search_path = pg_catalog, pg_temp;

DROP TRIGGER household_zone_moves_members ON public.households;
DROP FUNCTION public.household_zone_moves_members();
DROP TRIGGER members_add_version ON public.members;
DROP FUNCTION public.members_add_version();
ALTER TABLE public.members DROP COLUMN version;

SET LOCAL search_path TO DEFAULT;
