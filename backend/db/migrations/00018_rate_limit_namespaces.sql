-- +goose Up
-- Each counter in rate_limits says which flow it belongs to (its namespace:
-- household creation request, joining by invite, failed agent token, ...),
-- so that the ceiling (counters.max-rows) applies to each flow on its own and
-- one flow's rows never hold up another's. The key is a hash and does not
-- tell.
--
-- Rows that exist when this runs get the empty namespace, which no flow
-- counts against its ceiling: they stay harmless until the sweep removes them
-- (a counter lives at most about an hour) and count for nothing meanwhile.
-- Adding a column with a constant default rewrites nothing.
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
