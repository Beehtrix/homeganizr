-- +goose Up
-- Each counter in rate_limits says which flow it belongs to (its namespace:
-- household creation request, joining by invite, failed agent token, ...),
-- so that the ceiling (counters.max-rows) applies to each flow on its own and
-- one flow's rows never hold up another's. The key is a hash and does not
-- tell.
--
-- Rows that exist when this runs get the empty namespace, which no flow
-- counts against its ceiling: they count against no flow. One still in use
-- keeps the empty namespace until its key has been quiet for a window (the
-- upsert restarts a busy row in place, without changing its namespace); the
-- rest are swept within about two sweep intervals. Their number is bounded by
-- what the table held at the upgrade. Adding a column with a constant default
-- rewrites nothing.
--
-- The DEFAULT '' is kept so that an instance of the previous version, which
-- does not know the column, can still insert during a rolling deploy.
--
-- No grant changes: the application role holds SELECT and INSERT on the
-- whole table (00003), so it reads and writes the new column, and UPDATE
-- stays limited to window_start and hits, so a row never changes namespace.
-- The count groups by namespace in one pass over the table; no index is
-- added, because a count of every row cannot use one for its filter and an
-- index would cost every insert and delete of the hottest write path.
SET LOCAL search_path = pg_catalog, pg_temp;

ALTER TABLE public.rate_limits
    ADD COLUMN namespace text NOT NULL DEFAULT '' CHECK (char_length(namespace) <= 64);

SET LOCAL search_path TO DEFAULT;

-- +goose Down
SET LOCAL search_path = pg_catalog, pg_temp;

ALTER TABLE public.rate_limits DROP COLUMN namespace;

SET LOCAL search_path TO DEFAULT;
