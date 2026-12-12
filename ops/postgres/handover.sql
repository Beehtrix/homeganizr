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
--   * every relation in schema public (tables, sequences, views, materialized
--     views, foreign tables), the goose version table and its sequence
--     included; indexes, TOAST tables and owned sequences follow their table;
--   * every function and procedure, every type (enum, domain, composite, range)
--     and the schema public, when the running superuser owns them;
--   * every row-level security policy whose role list names the running
--     superuser (the "TO CURRENT_USER" owner policies are stored as that role's
--     id), re-pointed at the owner role.
-- Privileges granted to other roles (the application role's column grants)
-- are kept by ALTER ... OWNER; the old owner's own entry in an ACL becomes the
-- new owner's.
--
-- Never touched: other databases, system catalogs, objects of any other role,
-- and no REASSIGN OWNED (the superuser also owns the system databases and the
-- default privileges of the server). Safe to run again: with nothing left that
-- the superuser owns in this database it does nothing.

\set ON_ERROR_STOP on

-- Refuse to run as anything but a superuser, and without a valid, unprivileged owner role.
SELECT NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS not_super \gset
\if :not_super
  \echo 'handover.sql: run this as the bootstrap superuser'
  \quit 1
\endif
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'owner_user' AND NOT rolsuper AND NOT rolbypassrls) AS bad_owner \gset
\if :bad_owner
  \echo 'handover.sql: the owner role must exist and be neither a superuser nor BYPASSRLS (run roles.sql first)'
  \quit 1
\endif
SELECT current_user = :'owner_user' AS same_role \gset
\if :same_role
  \echo 'handover.sql: owner_user must differ from the running superuser'
  \quit 1
\endif

BEGIN;

-- Policies first: their role lists name the old owner by id, which an owner
-- change does not touch. The list is rebuilt with the owner in its place.
SELECT format('ALTER POLICY %I ON %s TO %s',
  pol.polname, pol.polrelid::regclass,
  (SELECT string_agg(DISTINCT CASE WHEN r = 0 THEN 'PUBLIC' ELSE quote_ident(
      CASE WHEN r = (SELECT oid FROM pg_roles WHERE rolname = current_user) THEN :'owner_user' ELSE pg_get_userbyid(r) END) END, ', ')
   FROM unnest(pol.polroles) AS r))
FROM pg_policy pol
JOIN pg_class c ON c.oid = pol.polrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND (SELECT oid FROM pg_roles WHERE rolname = current_user) = ANY (pol.polroles)
\gexec

SELECT format('ALTER %s %s OWNER TO %I',
  CASE c.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW'
                 WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END,
  c.oid::regclass, :'owner_user')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
  AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
  -- a sequence owned by a column follows its table
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a', 'i'))
ORDER BY c.oid
\gexec

SELECT format('ALTER %s %s OWNER TO %I',
  CASE p.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END, p.oid::regprocedure, :'owner_user')
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
  AND p.prokind IN ('f', 'p')
  -- not a function an extension owns
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
ORDER BY p.oid
\gexec

SELECT format('ALTER TYPE %s OWNER TO %I', t.oid::regtype, :'owner_user')
FROM pg_type t
JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE n.nspname = 'public'
  AND t.typowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
  AND t.typtype IN ('e', 'd', 'r', 'm')
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e')
ORDER BY t.oid
\gexec

SELECT format('ALTER SCHEMA public OWNER TO %I', :'owner_user')
FROM pg_namespace n
WHERE n.nspname = 'public' AND n.nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
\gexec

SELECT format('ALTER DATABASE %I OWNER TO %I', d.datname, :'owner_user')
FROM pg_database d
WHERE d.datname = current_database() AND d.datdba = (SELECT oid FROM pg_roles WHERE rolname = current_user)
\gexec

COMMIT;
