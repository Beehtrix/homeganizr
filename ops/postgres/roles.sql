-- Development and CI only: anywhere else the operator creates the roles by
-- hand (docs/deployment.md). This is the one bootstrap step that needs the
-- server's superuser; everything after it runs without one.
--
-- Creates, when they do not exist yet, the two roles the app uses besides the
-- bootstrap superuser that runs this file:
--
--   app_user    the application role `homeganizr serve` connects as: not a
--               superuser, owns nothing, cannot bypass row-level security.
--   owner_user  the migration role, the owner of the test and CI databases
--               (and of their tables and SECURITY DEFINER functions). It is
--               deliberately NOT a superuser, cannot bypass row-level
--               security, cannot create roles, and cannot replicate, so that
--               forced row-level security binds it in tests the way it does
--               in production. It may create databases only when the
--               bootstrap superuser creates them for it (CREATE DATABASE ...
--               OWNER owner_user); it has no CREATEDB itself.
--
-- Safe to run again: an existing role keeps its password, and has its
-- attributes put back to what the app requires.
--
-- Run with psql as the server's superuser, with four variables:
--   psql -v ON_ERROR_STOP=1 -v app_user=homeganizr_app -v app_password=... \
--        -v owner_user=homeganizr_owner -v owner_password=... -f roles.sql
--
-- psql does not substitute variables inside a DO block, so each statement is
-- built with format() and run with \gexec.

-- The superuser runs this in a database whose owner can create objects in
-- public: resolve every name in pg_catalog only, so nothing planted there can
-- stand in for format() and the like.
SET search_path = pg_catalog, pg_temp;

SELECT format(
  'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L',
  :'app_user', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_user')
\gexec

SELECT format(
  'ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
  :'app_user')
\gexec

SELECT format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), :'app_user')
\gexec

SELECT format(
  'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L',
  :'owner_user', :'owner_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'owner_user')
\gexec

SELECT format(
  'ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
  :'owner_user')
\gexec
