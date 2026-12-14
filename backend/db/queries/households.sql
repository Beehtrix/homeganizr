-- Household data. These run only inside the transactor's household
-- transaction. Each one names the household itself (the repository passes
-- the transaction's household, never a value from a service), and
-- row-level security enforces the same rule a second time.

-- name: CreateHousehold :exec
-- A new household's tasks are due to be brought up to date as soon as it
-- exists, by the app's clock (00009).
INSERT INTO households (id, time_zone, created_at, roll_forward_at) VALUES ($1, $2, $3, $3);

-- name: GetHousehold :one
SELECT id, time_zone, created_at FROM households WHERE id = $1;

-- name: HoldHousehold :one
-- Holds the household's row FOR SHARE until the end of the transaction. A
-- change of the time zone writes that row, so it waits for the holder, and
-- the other way round. A member who joins holds it before the insert, so a
-- change of the time zone either sees the new member (its trigger adds one to
-- the member's version, 00024) or is already committed when the join reads
-- the household (the join's Me shows the new zone).
SELECT id FROM households WHERE id = $1 FOR SHARE;

-- name: DeferRollForwardAt :exec
-- When the household's tasks are next to be brought up to date (00009), for a
-- visit that failed: put off a little. It never moves back: two instances
-- finishing the same household with clocks a little apart leave the later
-- time. It is never more than four days ahead of the database's clock either
-- (a day starts at most about 26 hours ahead): a value written by a clock far
-- ahead, or a wrong one, is bounded to four days ahead, so it cannot hide the
-- household from the job for longer than that. It is not brought back
-- nearer: the later time is kept.
UPDATE households
SET roll_forward_at = LEAST(GREATEST(roll_forward_at, @at::timestamptz), statement_timestamp() + interval '4 days')
WHERE id = @id;

-- name: SetRollForwardAt :execrows
-- The household's next day start, as a visit worked it out in the time zone
-- it read (00009), with the same bounds as DeferRollForwardAt. It writes only
-- while the household still has that time zone: when the owner changed it
-- meanwhile, the time was worked out for a zone the household no longer has,
-- no row is written, and the household stays as the change left it, due, so
-- the next visit works it out again.
UPDATE households
SET roll_forward_at = LEAST(GREATEST(roll_forward_at, @at::timestamptz), statement_timestamp() + interval '4 days')
WHERE id = @id AND time_zone = @time_zone;

-- name: SetHouseholdTimeZone :exec
-- The owner's change of time zone (00014), with the household due to be
-- brought up to date at once, by the database's clock (the day it is in has
-- changed, or may have). Both are written together, so no reader sees one
-- without the other.
UPDATE households
SET time_zone = @time_zone, roll_forward_at = statement_timestamp()
WHERE id = @id;

-- name: MoveRollForwardAt :execrows
-- Sets when the household's tasks are next to be brought up to date, earlier
-- or later than before, as worked out in the time zone given. Only a change
-- of time zone needs it: the next day start of the new zone can come before
-- the one stored for the old zone, which SetRollForwardAt would keep. Written
-- only while the household still has that time zone (no row otherwise, as in
-- SetRollForwardAt). Never more than four days ahead of the database's
-- clock, as there.
UPDATE households
SET roll_forward_at = LEAST(@at::timestamptz, statement_timestamp() + interval '4 days')
WHERE id = @id AND time_zone = @time_zone;

-- name: TryLockRollForward :one
-- Takes, for the session, the lock that lets one caller at a time bring the
-- household's tasks up to date (the roll-forward job, or Now), if no other
-- session holds it; false otherwise. Session-level, not transaction-level:
-- the holder runs one transaction per task on the same connection, and is
-- never idle in a transaction while it holds it. UnlockRollForward gives it
-- back; a session that ends gives it back too. Not a household table: it
-- needs no household transaction.
SELECT pg_try_advisory_lock(hashtextextended('homeganizr.roll_forward:' || $1::text, 0));

-- name: UnlockRollForward :one
-- Gives back the session's roll-forward lock on the household; false when
-- the session did not hold it.
SELECT pg_advisory_unlock(hashtextextended('homeganizr.roll_forward:' || $1::text, 0));

-- name: HouseholdsToRollForward :many
-- Identity transaction, across households: through the owner's function,
-- which gives only the ids of households that are due by the database's
-- clock (00009), at most 1000.
SELECT id::uuid AS id FROM public.households_to_roll_forward() AS id;

-- name: CreateMember :exec
INSERT INTO members (id, household_id, name, colour, language, owner, created_at, updated_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $7);

-- name: GetMember :one
SELECT id, household_id, name, colour, language, owner, created_at, updated_at, time_format, version
FROM members
WHERE household_id = $1 AND id = $2 AND deleted_at IS NULL;

-- name: GetMemberWithHousehold :one
-- The member and the household's time zone, in one statement: one snapshot, so
-- that the member's version (which goes up when either changes, 00024) names
-- exactly what is read here.
SELECT m.id, m.household_id, m.name, m.colour, m.language, m.owner, m.created_at, m.updated_at, m.time_format, m.version,
    h.time_zone, h.created_at AS household_created_at
FROM members AS m
JOIN households AS h ON h.id = m.household_id
WHERE m.household_id = @household_id AND m.id = @id AND m.deleted_at IS NULL;

-- name: UpdateMemberPreferences :one
-- The member's own settings: each one given (not NULL) is written, the
-- others keep their value. A time format, once chosen, is never set back to
-- none here.
UPDATE members SET language = coalesce(sqlc.narg(language), language),
    time_format = coalesce(sqlc.narg(time_format), time_format), updated_at = @updated_at
WHERE household_id = @household_id AND id = @id AND deleted_at IS NULL
RETURNING id, household_id, name, colour, language, owner, created_at, updated_at, time_format, version;

-- name: ListMembers :many
-- The oldest first.
SELECT id, household_id, name, colour, language, owner, created_at, updated_at, time_format, version
FROM members
WHERE household_id = $1 AND deleted_at IS NULL
ORDER BY created_at, id;
