-- Identity tables (00003_identity.sql). credentials and sessions have forced
-- row-level security: a query below sees a row only when the transaction is
-- scoped to its household (household transaction) or presents its email or
-- token hash (identity transaction). Each query also names what it is
-- after; the policies check it again.

-- name: CreateCredential :exec
-- Household transaction.
INSERT INTO credentials (member_id, household_id, email, password_hash, created_at, updated_at)
VALUES ($1, $2, $3, $4, $5, $5);

-- name: GetCredentialByEmail :one
-- Identity transaction presenting the email. The email is the normalised
-- form, compared as stored.
SELECT member_id, household_id, email, password_hash
FROM credentials
WHERE email = $1;

-- name: GetCredentialByMember :one
-- Household transaction.
SELECT member_id, household_id, email, password_hash
FROM credentials
WHERE household_id = $1 AND member_id = $2;

-- name: HoldCredentialVerifier :one
-- Household transaction: holds the member's live credential until the
-- transaction ends, and says whether its verifier is still the one given.
SELECT public.hold_credential_verifier(@household_id::uuid, @member_id::uuid, @password_hash::text)::boolean AS held;

-- name: CreateSession :exec
-- Household transaction.
INSERT INTO sessions (token_hash, member_id, household_id, device_id, created_at, last_used_at, expires_at)
VALUES ($1, $2, $3, $4, $5, $6, $7);

-- name: GetSession :one
-- Identity transaction presenting the token hash.
SELECT token_hash, member_id, household_id, created_at, last_used_at, expires_at
FROM sessions
WHERE token_hash = $1;

-- name: TouchSession :execrows
-- Identity transaction presenting the token hash. The new end is never past
-- the session's absolute end, max_life_seconds after its start, whatever the
-- caller passes.
UPDATE sessions
SET last_used_at = sqlc.arg(last_used_at)::timestamptz,
    expires_at = LEAST(sqlc.arg(expires_at)::timestamptz, created_at + make_interval(secs => sqlc.arg(max_life_seconds)::double precision))
WHERE token_hash = sqlc.arg(token_hash)::bytea;

-- name: FindSession :one
-- Household transaction: a session of this household, with the device it
-- belongs to (NULL for none).
SELECT token_hash, member_id, household_id, device_id, created_at, last_used_at, expires_at
FROM sessions
WHERE household_id = $1 AND token_hash = $2;

-- name: CheckSessionLive :one
-- Household transaction, the last statement of a request's work: says whether
-- the session the request was identified with is still on at now (not ended
-- by its use, nor by its age: born_after is now less the absolute length,
-- which the caller owns), and whether this transaction has written anything
-- (it then holds an id), which tells the caller whether a plain look is
-- enough or the row must be held until commit.
SELECT EXISTS (
           SELECT 1 FROM sessions
           WHERE household_id = @household_id AND token_hash = @token_hash
             AND expires_at > @now AND created_at > @born_after
       ) AS live,
       (txid_current_if_assigned() IS NOT NULL)::boolean AS wrote;

-- name: HoldSessionLive :one
-- Household transaction, the last statement of a request's work that wrote: the
-- session row, held FOR KEY SHARE until commit, which a deletion of the row
-- conflicts with and the renewal's update does not. No row when it is gone
-- or past either end: the work is then rolled back.
SELECT token_hash FROM sessions
WHERE household_id = @household_id AND token_hash = @token_hash
  AND expires_at > @now AND created_at > @born_after
FOR KEY SHARE;

-- name: DeleteSessionsOfMember :many
-- Household transaction: every session of the member ends, whether it has a
-- device or not, and says which.
DELETE FROM sessions
WHERE household_id = $1 AND member_id = $2
RETURNING token_hash, member_id;

-- name: DeleteSession :execrows
-- Identity transaction presenting the token hash.
DELETE FROM sessions WHERE token_hash = $1;

-- name: EndSession :execrows
-- Household transaction: a device of this household signs out.
DELETE FROM sessions WHERE household_id = $1 AND token_hash = $2;

-- name: DeleteExpiredSessions :one
-- Identity transaction: through the owner's function, which shows no row to
-- the caller and deletes only the sessions that have ended by the
-- database's clock.
SELECT sweep_expired_sessions()::bigint AS swept;

-- name: PeekThrottles :many
-- The rows among keys that exist, without locking them: a first look that
-- refuses a paused try before anything is locked or written.
SELECT key, blocked_until
FROM sign_in_throttles
WHERE key = ANY(sqlc.arg(keys)::bytea[]);

-- name: FindThrottle :one
-- Held until the transaction ends, so concurrent tries for one key count
-- one after the other.
SELECT key, failures, level, blocked_until, last_failure_at, counting_since, protected
FROM sign_in_throttles
WHERE key = $1
FOR UPDATE;

-- name: CreateThrottle :one
-- For a key FindThrottle did not find: creates its row, or, if a try running
-- alongside created it first, takes that row and its lock (the no-op update
-- locks it). Either way the row is locked until the transaction ends.
-- inserted says whether this statement created the row (xmax is 0 for a
-- row this transaction inserted, set for one it updated).
INSERT INTO sign_in_throttles (key, protected) VALUES ($1, $2)
ON CONFLICT (key) DO UPDATE SET failures = sign_in_throttles.failures
RETURNING key, failures, level, blocked_until, last_failure_at, counting_since, protected, (xmax = 0)::boolean AS inserted;

-- name: SaveThrottle :exec
UPDATE sign_in_throttles
SET failures = $2, level = $3, blocked_until = $4, last_failure_at = $5, counting_since = $6, updated_at = $7,
    protected = $8
WHERE key = $1;

-- name: CountThrottles :one
-- Every row counts against the ceiling, protected or not: a protected row is
-- only never evicted (here, only the sweep removes it).
SELECT count(*) FROM sign_in_throttles;

-- name: EvictUnpausedThrottles :execrows
-- The key = ANY(ARRAY(...)) form keeps the subquery an InitPlan that reads
-- the index head and then the primary key in every plan mode, where an IN
-- subquery may become a join that scans the table.
-- Makes room: deletes at most max_rows unprotected throttles that are not
-- paused in their current state, the least recently touched first (what
-- counts nothing any more comes before a live count), never one of keep (the
-- request's own keys). SKIP LOCKED: it waits for nobody, so it cannot
-- deadlock with a sign-in, and a row a sign-in holds is passed over.
DELETE FROM sign_in_throttles
WHERE key = ANY(ARRAY(
    SELECT s.key FROM sign_in_throttles s
    WHERE NOT s.protected AND s.blocked_until IS NULL AND s.key <> ALL(sqlc.arg(keep)::bytea[])
    ORDER BY s.updated_at
    LIMIT sqlc.arg(max_rows)
    FOR UPDATE SKIP LOCKED
));

-- name: EvictPausedThrottles :execrows
-- EvictUnpausedThrottles for the throttles that did pause: a pause that has
-- lapsed first (blocked_until stays set), then the live ones, the pause that
-- ends soonest first. Used only when the others were not enough.
DELETE FROM sign_in_throttles
WHERE key = ANY(ARRAY(
    SELECT s.key FROM sign_in_throttles s
    WHERE NOT s.protected AND s.blocked_until IS NOT NULL AND s.key <> ALL(sqlc.arg(keep)::bytea[])
    ORDER BY s.blocked_until
    LIMIT sqlc.arg(max_rows)
    FOR UPDATE SKIP LOCKED
));

-- name: DeleteStaleThrottles :execrows
-- A throttle untouched since before and not paused at now counts nothing any
-- more: the next wrong try would start from zero anyway. At most max_rows at
-- a time, and never a row a sign-in holds: SKIP LOCKED passes over it, so the
-- sweep never waits for a sign-in's lock and the two cannot deadlock (a
-- sign-in may wait for the sweep, which waits for nobody).
DELETE FROM sign_in_throttles
WHERE key IN (
    SELECT s.key FROM sign_in_throttles s
    WHERE s.updated_at < sqlc.arg(before) AND (s.blocked_until IS NULL OR s.blocked_until <= sqlc.arg(now))
    LIMIT sqlc.arg(max_rows)
    FOR UPDATE SKIP LOCKED
);

-- name: HitRateLimit :one
-- Counts one hit in the key's fixed window, starting a new window when the
-- current one is over, and returns the window and its count; inserted says
-- whether this statement created the row, which belongs to the namespace
-- given and is protected or not as given (an existing row keeps its own).
-- ends_at is when the window ends: set with the row and whenever the window
-- restarts; a hit within the window leaves it, so it is not an indexed
-- column that changes.
INSERT INTO rate_limits (key, namespace, protected, window_start, hits, ends_at)
VALUES (sqlc.arg(key), sqlc.arg(namespace), sqlc.arg(protected), sqlc.arg(now), 1, sqlc.arg(ends_at))
ON CONFLICT (key) DO UPDATE SET
    window_start = CASE WHEN rate_limits.window_start <= sqlc.arg(window_over) THEN sqlc.arg(now) ELSE rate_limits.window_start END,
    hits = CASE WHEN rate_limits.window_start <= sqlc.arg(window_over) THEN 1 ELSE LEAST(rate_limits.hits, 1000000) + 1 END,
    ends_at = CASE WHEN rate_limits.window_start <= sqlc.arg(window_over) THEN sqlc.arg(ends_at) ELSE rate_limits.ends_at END
RETURNING window_start, hits, (xmax = 0)::boolean AS inserted;

-- name: HitExistingRateLimit :one
-- HitRateLimit for a key that already has a row; no row, no hit.
UPDATE rate_limits SET
    window_start = CASE WHEN window_start <= sqlc.arg(window_over) THEN sqlc.arg(now) ELSE window_start END,
    hits = CASE WHEN window_start <= sqlc.arg(window_over) THEN 1 ELSE LEAST(hits, 1000000) + 1 END,
    ends_at = CASE WHEN window_start <= sqlc.arg(window_over) THEN sqlc.arg(ends_at) ELSE ends_at END
WHERE key = sqlc.arg(key)
RETURNING window_start, hits;

-- name: GiveBackRateLimit :exec
-- Takes back one hit counted in the window that started at window_start, for
-- a request refused after it was counted. A window that has been restarted
-- since is left alone.
UPDATE rate_limits SET hits = hits - 1
WHERE key = sqlc.arg(key) AND window_start = sqlc.arg(window_start) AND hits > 0;

-- name: CountRateLimitsByNamespace :many
-- How many counters each namespace holds, protected or not, in one pass over
-- the table.
SELECT namespace, count(*) AS rows FROM rate_limits GROUP BY namespace;

-- name: PeekRateLimits :many
-- The counters among keys that exist, without locking them: what a request
-- needs to know before it makes room.
SELECT key, window_start, hits FROM rate_limits WHERE key = ANY(sqlc.arg(keys)::bytea[]);

-- name: EvictOverRateLimits :execrows
-- Makes room in one flow, first step: deletes at most max_rows counters of
-- namespace whose window is already over at now, protected or not (they count
-- nothing any more: the next hit restarts the window at 1, so no limit is
-- lost and nothing is learned from the row), the one that ended first first,
-- never one of keep (the request's own keys). A counter without ends_at is
-- never taken. SKIP LOCKED: it waits for nobody.
DELETE FROM rate_limits
WHERE key = ANY(ARRAY(
    SELECT r.key FROM rate_limits r
    WHERE r.namespace = sqlc.arg(namespace) AND r.ends_at IS NOT NULL AND r.ends_at <= sqlc.arg(now)
        AND r.key <> ALL(sqlc.arg(keep)::bytea[])
    ORDER BY r.ends_at
    LIMIT sqlc.arg(max_rows)
    FOR UPDATE SKIP LOCKED
));

-- name: EvictLiveRateLimits :execrows
-- Second step, for what the first did not free: the unprotected counters of
-- namespace, the one whose window started first first. It runs after the
-- first step has taken every unlocked window that is over, so what it meets
-- is live, and it filters on no range of ends_at: with one, the planner
-- could choose the other index and sort the whole flow. Not the one that ends
-- first: a cooldown of a minute that started seconds ago must outlive an
-- hour's count that started long before it, or whoever fills the flow could
-- erase it.
DELETE FROM rate_limits
WHERE key = ANY(ARRAY(
    SELECT r.key FROM rate_limits r
    WHERE r.namespace = sqlc.arg(namespace) AND NOT r.protected AND r.ends_at IS NOT NULL
        AND r.key <> ALL(sqlc.arg(keep)::bytea[])
    ORDER BY r.window_start
    LIMIT sqlc.arg(max_rows)
    FOR UPDATE SKIP LOCKED
));

-- name: ListRateLimitEndNamespaces :many
-- The namespaces that have a counter with an end, read from the head of
-- rate_limits_evict_idx one namespace at a time (a loose index scan by
-- hand: PostgreSQL before 18 cannot skip on the first column of an index),
-- so it costs one probe per namespace and never reads the table.
WITH RECURSIVE ns AS (
    (SELECT r.namespace FROM rate_limits r WHERE r.ends_at IS NOT NULL ORDER BY r.namespace LIMIT 1)
    UNION ALL
    SELECT (
        SELECT r.namespace FROM rate_limits r
        WHERE r.ends_at IS NOT NULL AND r.namespace > ns.namespace
        ORDER BY r.namespace LIMIT 1
    ) FROM ns WHERE ns.namespace IS NOT NULL
)
SELECT namespace::text AS namespace FROM ns WHERE namespace IS NOT NULL;

-- name: DeleteStaleRateLimits :execrows
-- A counter counts nothing any more once its window is over: a counter that
-- knows its end (ends_at) is deleted when that end has passed, whatever its
-- window was, so a counter with a long window (the household's invite day)
-- lives its whole window and one with a short window goes at its own end.
-- For one namespace and ordered by the end, so that the planner reads the
-- head of rate_limits_evict_idx (namespace, ends_at) and stops after
-- max_rows: without the order it chooses a scan of the whole table whenever
-- many rows are over, and reads all of it when none is. At most max_rows at
-- a time, passing over any row a household creation holds (SKIP LOCKED), as
-- for the throttles.
DELETE FROM rate_limits
WHERE key IN (
    SELECT r.key FROM rate_limits r
    WHERE r.namespace = sqlc.arg(namespace) AND r.ends_at IS NOT NULL AND r.ends_at <= sqlc.arg(now)
    ORDER BY r.ends_at
    LIMIT sqlc.arg(max_rows)
    FOR UPDATE SKIP LOCKED
);

-- name: DeleteStaleRateLimitsWithoutEnd :execrows
-- A counter without ends_at (made by a version before the column) goes when
-- its window started before before. No index serves it: the planner reads
-- the whole table (rate_limits_evict_idx holds no row without an end, and
-- the plan of rate_limits_window_start_idx is never chosen), so the caller
-- runs it while the process starts and then once a day, not on every sweep:
-- no counter is made without an end any more.
DELETE FROM rate_limits
WHERE key IN (
    SELECT r.key FROM rate_limits r
    WHERE r.ends_at IS NULL AND r.window_start < sqlc.arg(before)
    LIMIT sqlc.arg(max_rows)
    FOR UPDATE SKIP LOCKED
);

-- name: SetEvictionTimeout :exec
-- Gives the rest of the transaction a short statement timeout (a local
-- setting), so that an eviction that has become slow fails closed at once.
SELECT set_config('statement_timeout', @timeout::text, true);
