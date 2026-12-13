-- Remembered devices (00021_devices.sql). devices has forced row-level
-- security: an identity transaction sees a row only when it presents the
-- row's marker hash (app.device_marker_hashes), a household transaction only
-- its own household's rows. Each query names what it is after as well; the
-- policies check it again.

-- name: FindDeviceForSignIn :one
-- Identity transaction presenting the email and the marker hashes: the
-- current device among those presented that belongs to the member with this
-- email, locked until the transaction ends so that tries at its password are
-- counted one after the other. The join on the email is what makes a marker
-- of another member, or of an email with no account, find nothing.
SELECT d.id, d.household_id, d.member_id, d.marker_hash, d.browser, d.system, d.last_used_at,
       d.failures, d.level, d.blocked_until, d.last_failure_at, d.counting_since
FROM devices d
JOIN credentials c ON c.household_id = d.household_id AND c.member_id = d.member_id
WHERE c.email = @email AND d.removed_at IS NULL AND d.last_used_at > @after
ORDER BY d.last_used_at DESC, d.id
LIMIT 1
FOR UPDATE OF d;

-- name: LockPresentedDevice :one
-- Identity transaction presenting the marker hashes: one of the presented
-- devices, by id, locked until the transaction ends.
SELECT id, household_id, member_id, marker_hash, browser, system, last_used_at,
       failures, level, blocked_until, last_failure_at, counting_since
FROM devices
WHERE id = $1 AND removed_at IS NULL
FOR UPDATE;

-- name: SaveDeviceTries :execrows
-- Identity transaction presenting the marker hashes: the device's count of
-- wrong tries, which is all that transaction may change.
UPDATE devices
SET failures = $2, level = $3, blocked_until = $4, last_failure_at = $5, counting_since = $6
WHERE id = $1;

-- name: CreateDevice :exec
-- Household transaction.
INSERT INTO devices (id, household_id, member_id, marker_hash, browser, system, created_at, last_used_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $7);

-- name: RotateDevice :execrows
-- Household transaction: a new marker for the device, the label as of now and
-- the time. The count of wrong tries (and its pause) is cleared only when
-- clear_tries says so, which a sign-in does after the right password; a
-- replacement of the session that asked for no password keeps it as it is.
UPDATE devices
SET marker_hash = @marker_hash, browser = @browser, system = @system, last_used_at = @last_used_at,
    failures = CASE WHEN @clear_tries::boolean THEN 0 ELSE failures END,
    level = CASE WHEN @clear_tries::boolean THEN 0 ELSE level END,
    blocked_until = CASE WHEN @clear_tries::boolean THEN NULL ELSE blocked_until END,
    last_failure_at = CASE WHEN @clear_tries::boolean THEN NULL ELSE last_failure_at END,
    counting_since = CASE WHEN @clear_tries::boolean THEN NULL ELSE counting_since END
WHERE household_id = @household_id AND id = @id AND removed_at IS NULL;

-- name: ListCurrentDevices :many
-- Household transaction: the member's devices that count, the one used
-- longest ago first.
SELECT id, last_used_at
FROM devices
WHERE household_id = $1 AND member_id = $2 AND removed_at IS NULL AND last_used_at > $3
ORDER BY last_used_at, id;

-- name: LockDevices :many
-- Household transaction: takes these current devices of the household, by id,
-- before the sessions that belong to them are taken (the lock order of
-- 00021's header), and says which it took.
SELECT id FROM devices
WHERE household_id = $1 AND id = ANY(sqlc.arg(ids)::uuid[]) AND removed_at IS NULL
ORDER BY id
FOR UPDATE;

-- name: LiveMarkerHashes :many
-- Household transaction: of these marker hashes, the ones that belong to a
-- current device of the household.
SELECT marker_hash FROM devices
WHERE household_id = @household_id AND marker_hash = ANY(sqlc.arg(hashes)::bytea[])
  AND removed_at IS NULL AND last_used_at > @after;

-- name: LockOwnDevice :one
-- Household transaction: a current device of the member, locked until the
-- transaction ends, so that tries at the member's password from it are
-- counted one after the other, as FindDeviceForSignIn does for a sign-in.
SELECT id, household_id, member_id, marker_hash, browser, system, last_used_at,
       failures, level, blocked_until, last_failure_at, counting_since
FROM devices
WHERE household_id = @household_id AND member_id = @member_id AND id = @id AND removed_at IS NULL
FOR UPDATE;

-- name: SaveOwnDeviceTries :execrows
-- Household transaction: the count of wrong tries of a device of the member.
UPDATE devices
SET failures = @failures, level = @level, blocked_until = @blocked_until, last_failure_at = @last_failure_at, counting_since = @counting_since
WHERE household_id = @household_id AND member_id = @member_id AND id = @id AND removed_at IS NULL;

-- name: AdoptSessionDevice :one
-- Household transaction: gives a session that has no device one, through the
-- owner's function. False when it has one already or is gone.
SELECT public.adopt_session_device(@household_id::uuid, @token_hash::bytea, @device_id::uuid, @at::timestamptz)::boolean AS adopted;

-- name: DeleteDevices :exec
-- Household transaction.
DELETE FROM devices WHERE household_id = $1 AND id = ANY(sqlc.arg(ids)::uuid[]);

-- name: DeleteSessionsOfDevices :many
-- Household transaction: the sessions of these devices end, and say which.
DELETE FROM sessions
WHERE household_id = $1 AND device_id = ANY(sqlc.arg(ids)::uuid[])
RETURNING token_hash, member_id;

-- name: ListMemberDevices :many
-- Household transaction: the member's devices that are remembered, with
-- whether each has a session that is still on.
SELECT d.id, d.browser, d.system, d.last_used_at,
       EXISTS (SELECT 1 FROM sessions s WHERE s.household_id = d.household_id AND s.device_id = d.id AND s.expires_at > @now AND s.created_at > @born_after) AS signed_in
FROM devices d
WHERE d.household_id = @household_id AND d.member_id = @member_id AND d.removed_at IS NULL AND d.last_used_at > @after
ORDER BY d.last_used_at DESC, d.id;

-- name: GetSessionDevice :one
-- Household transaction: the device a session belongs to.
SELECT device_id FROM sessions WHERE household_id = $1 AND token_hash = $2;

-- name: RemoveDevice :one
-- Household transaction: the member removes one of their devices, through the
-- owner's function. The row stays, marked, and what made it remembered is
-- erased.
SELECT public.remove_device($1, $2, $3, $4, $5, $6)::boolean AS removed;

-- name: TouchSessionDevice :execrows
-- Household transaction: the session's device was used. Says how many devices
-- that was: none for a session that has no device yet (AdoptSessionDevice).
UPDATE devices SET last_used_at = $3
WHERE devices.household_id = $1 AND devices.removed_at IS NULL
  AND devices.id = (SELECT s.device_id FROM sessions s WHERE s.household_id = $1 AND s.token_hash = $2);

-- name: GetDevice :one
-- Household transaction: a current device of the household, as a sign-in
-- reads it.
SELECT id, household_id, member_id, marker_hash, browser, system, last_used_at,
       failures, level, blocked_until, last_failure_at, counting_since
FROM devices
WHERE household_id = $1 AND id = $2 AND removed_at IS NULL;

-- name: SignOutOtherDevices :one
-- Household transaction: every device of the member but one is marked
-- removed, and its marker hash erased, through the owner's function, in one
-- statement. keep may be NULL: none stays.
SELECT public.sign_out_other_devices(@household_id::uuid, @member_id::uuid, sqlc.narg(keep)::uuid, @at::timestamptz)::boolean AS done;

-- name: DeleteStaleDevices :one
-- Identity transaction: through the owner's function, which shows no row to
-- the caller and deletes only the devices unused for 90 days by the
-- database's clock.
SELECT public.sweep_stale_devices()::bigint AS swept;
