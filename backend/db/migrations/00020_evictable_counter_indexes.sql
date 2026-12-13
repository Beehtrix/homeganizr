-- +goose NO TRANSACTION
-- +goose Up
-- The indexes that make evicting a counter row an index-head read (see
-- 00019). The tables may hold a million rows: built concurrently, so writes
-- to the counters are not blocked, and each is dropped first if it exists,
-- because a concurrent build that failed leaves an invalid index behind and
-- this lets the migration run again. Only rows that may be evicted are
-- indexed, so the hottest write path pays for them only when it writes an
-- unprotected row. In rate_limits a hit that leaves the window alone (an
-- update of hits only) changes no indexed column and stays a heap-only
-- update. In sign_in_throttles every counted try writes updated_at, which
-- is indexed already, so it never was one.
--
-- sign_in_throttles, unprotected rows: those that never paused in their
-- current state, oldest first (what counts nothing any more comes first);
-- and those that did pause, by the end of the pause (blocked_until stays set
-- once the pause has lapsed, so lapsed pauses come first, then the live
-- ones, soonest to end first).
DROP INDEX CONCURRENTLY IF EXISTS public.sign_in_throttles_evict_unpaused_idx;
CREATE INDEX CONCURRENTLY sign_in_throttles_evict_unpaused_idx
    ON public.sign_in_throttles (updated_at)
    WHERE NOT protected AND blocked_until IS NULL;

DROP INDEX CONCURRENTLY IF EXISTS public.sign_in_throttles_evict_paused_idx;
CREATE INDEX CONCURRENTLY sign_in_throttles_evict_paused_idx
    ON public.sign_in_throttles (blocked_until)
    WHERE NOT protected AND blocked_until IS NOT NULL;

-- rate_limits, unprotected rows that know when their window ends, by flow:
-- by the end of the window (those already over go first), and by its start
-- (the live ones, the oldest first). Neither column changes on a hit within
-- the window, so such a hit stays a heap-only update.
DROP INDEX CONCURRENTLY IF EXISTS public.rate_limits_evict_idx;
CREATE INDEX CONCURRENTLY rate_limits_evict_idx
    ON public.rate_limits (namespace, ends_at)
    WHERE NOT protected AND ends_at IS NOT NULL;

DROP INDEX CONCURRENTLY IF EXISTS public.rate_limits_evict_live_idx;
CREATE INDEX CONCURRENTLY rate_limits_evict_live_idx
    ON public.rate_limits (namespace, window_start)
    WHERE NOT protected AND ends_at IS NOT NULL;

-- +goose Down
DROP INDEX CONCURRENTLY IF EXISTS public.rate_limits_evict_live_idx;
DROP INDEX CONCURRENTLY IF EXISTS public.rate_limits_evict_idx;
DROP INDEX CONCURRENTLY IF EXISTS public.sign_in_throttles_evict_paused_idx;
DROP INDEX CONCURRENTLY IF EXISTS public.sign_in_throttles_evict_unpaused_idx;
