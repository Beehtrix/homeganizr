#!/bin/sh
# Runs once, when the development database is first created (the postgres
# image runs /docker-entrypoint-initdb.d on an empty data directory). It
# creates the application role and the owner (migration) role, then hands the
# database, which the image created owned by the bootstrap superuser, to the
# owner. `mise run db:up` runs the same SQL on an existing database, so a
# checkout whose volume predates it gets the roles and the handover too.
set -eu
psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_user="$POSTGRES_APP_USER" -v app_password="$POSTGRES_APP_PASSWORD" \
  -v owner_user="$POSTGRES_OWNER_USER" -v owner_password="$POSTGRES_OWNER_PASSWORD" \
  -f /homeganizr/roles.sql
psql -v ON_ERROR_STOP=1 -q \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v owner_user="$POSTGRES_OWNER_USER" \
  -f /homeganizr/handover.sql
