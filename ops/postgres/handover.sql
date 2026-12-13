-- BOOTSTRAP STEP, NEEDS THE SERVER'S SUPERUSER. Development only (`mise run
-- db:handover`, run by `mise run db:up` and by the Postgres init script): in a
-- real deployment the operator creates the database and the roles by hand
-- (docs/deployment.md), and no database ever belongs to a superuser.
--
-- Hands the development database to the owner role (the migration role,
-- not a superuser), so that forced row-level security binds the migrations'
-- functions and the owner's sweeps as it does in production. The postgres image
-- creates POSTGRES_DB owned by its bootstrap superuser, and a volume created
-- before the owner role existed was migrated by that superuser: this moves both.
--
-- Run by the bootstrap superuser, connected to the database to hand over:
--   psql -v ON_ERROR_STOP=1 -v owner_user=homeganizr_owner -f handover.sql
--
-- What it changes, all in one transaction (everything or nothing), found in the
-- catalog and not from a list of names:
--   * the database itself;
--   * every relation in schema public: tables (partitioned tables and
--     partitions included), sequences, views, materialized views, foreign
--     tables, the goose version table and its sequence included. Indexes,
--     TOAST tables, row types, array types and the sequences owned by a column
--     (serial, identity) follow their table, so they are not altered on their
--     own;
--   * every function, procedure and aggregate in schema public;
--   * every enum, domain, range (with its multirange) and standalone
--     composite type in schema public;
--   * the schema public itself, when the running superuser owns them;
--   * every row-level security policy whose role list names the running
--     superuser (the "TO CURRENT_USER" owner policies are stored as that role's
--     id), re-pointed at the owner role.
-- Privileges granted to other roles (the application role's column grants)
-- are kept by ALTER ... OWNER; the old owner's own entry in an ACL becomes the
-- new owner's.
--
-- Never touched: other databases, system catalogs, objects of any other role,
-- objects an extension owns, other schemas, default privileges, and these
-- kinds of object, which no migration creates: base (shell) types, operators,
-- operator classes and families, casts, collations, conversions, text search
-- objects, extended statistics, foreign data wrappers and servers, event
-- triggers, publications, large objects. It does not use REASSIGN OWNED either
-- (the superuser also owns the system databases and the default privileges of
-- the server).
--
-- It fails (psql exits 3, nothing changed) when it is not run by a superuser,
-- when the owner role is missing or privileged (a superuser, so also the running
-- role, or BYPASSRLS), and when a
-- lock is not free within 5 seconds (stop the backend and run it again). It
-- resolves every name in pg_catalog only (search_path is pinned at the top).
-- Safe to run again: with nothing left that the superuser owns in this
-- database it does nothing.

-- The superuser runs this against a database whose owner (and, before the
-- handover, anyone with CREATE on public) can create objects. Resolve every
-- name in pg_catalog only, so a function or operator planted in public cannot
-- be picked in place of a built-in and run with the superuser's rights.
SET search_path = pg_catalog, pg_temp;

\set ON_ERROR_STOP on

-- Refuse to run as anything but a superuser, and without a valid, unprivileged
-- owner role. Each refusal is an error (psql exits 3), not a quiet exit.
SELECT NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS not_super \gset
\if :not_super
  DO $$ BEGIN RAISE EXCEPTION 'handover.sql: run this as the bootstrap superuser'; END $$;
\endif
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'owner_user' AND NOT rolsuper AND NOT rolbypassrls) AS bad_owner \gset
\if :bad_owner
  DO $$ BEGIN RAISE EXCEPTION 'handover.sql: the owner role must exist and be neither a superuser nor BYPASSRLS (run roles.sql first)'; END $$;
\endif

BEGIN;

-- Each ALTER takes an ACCESS EXCLUSIVE lock until COMMIT. Do not wait for ever
-- behind an open transaction (and do not leave already-altered tables blocking
-- everyone while waiting): give up after a few seconds.
SET LOCAL lock_timeout = '5s';
SELECT set_config('handover.owner_user', :'owner_user', true) AS owner_cfg \gset

DO $handover$
DECLARE
  me oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  new_owner text := current_setting('handover.owner_user');
  stmt text;
BEGIN
  FOR stmt IN
    -- Policies first: their role lists name the old owner by id, which an
    -- owner change does not touch. The list is rebuilt with the owner in its place.
    SELECT format('ALTER POLICY %I ON %s TO %s', pol.polname, pol.polrelid::regclass,
             (SELECT string_agg(DISTINCT CASE WHEN r = 0 THEN 'PUBLIC'
                ELSE quote_ident(CASE WHEN r = me THEN new_owner ELSE pg_get_userbyid(r) END) END, ', ')
              FROM unnest(pol.polroles) AS r))
    FROM pg_policy pol
    JOIN pg_class c ON c.oid = pol.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND me = ANY (pol.polroles)
    UNION ALL
    -- Relations. Only a sequence owned by a column (serial, identity) is left
    -- to follow its table; a partitioned table and its partitions also depend
    -- on each other but are moved like any table.
    SELECT format('ALTER %s %s OWNER TO %I',
             CASE c.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW'
                            WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END,
             c.oid::regclass, new_owner)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
      AND c.relowner = me
      AND NOT (c.relkind = 'S' AND EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
          AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')))
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
    UNION ALL
    -- Functions, procedures and aggregates (an aggregate needs ALTER AGGREGATE,
    -- and "(*)" when it takes no argument).
    SELECT CASE p.prokind
             WHEN 'a' THEN format('ALTER AGGREGATE %s.%I(%s) OWNER TO %I', p.pronamespace::regnamespace, p.proname,
                             CASE WHEN p.pronargs = 0 THEN '*' ELSE pg_get_function_identity_arguments(p.oid) END, new_owner)
             WHEN 'p' THEN format('ALTER PROCEDURE %s OWNER TO %I', p.oid::regprocedure, new_owner)
             ELSE format('ALTER FUNCTION %s OWNER TO %I', p.oid::regprocedure, new_owner)
           END
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proowner = me
      AND p.prokind IN ('f', 'p', 'a')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    UNION ALL
    -- Types: enum, domain, range (its multirange follows it) and standalone
    -- composite. The row type of a table follows the table.
    SELECT format('ALTER TYPE %s OWNER TO %I', t.oid::regtype, new_owner)
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public'
      AND t.typowner = me
      AND (t.typtype IN ('e', 'd', 'r')
           OR (t.typtype = 'c' AND EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c')))
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
    UNION ALL
    SELECT format('ALTER SCHEMA public OWNER TO %I', new_owner)
    FROM pg_namespace n WHERE n.nspname = 'public' AND n.nspowner = me
    UNION ALL
    SELECT format('ALTER DATABASE %I OWNER TO %I', d.datname, new_owner)
    FROM pg_database d WHERE d.datname = current_database() AND d.datdba = me
  LOOP
    EXECUTE stmt;
  END LOOP;
EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION 'handover.sql: gave up after 5 seconds waiting for a lock: another connection to this database holds an open transaction. Stop the backend and anything else connected to it, then run this again (nothing was changed)'
    USING ERRCODE = 'lock_not_available';
END
$handover$;

COMMIT;
