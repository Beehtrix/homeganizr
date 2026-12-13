-- Password reset links (00016_password_resets.sql). Find and Discard run in
-- an identity transaction presenting the link's hash
-- (app.password_reset_token_hash); the policies show that one row and
-- nothing else. Issue, Supersede and Redeem run in a household transaction,
-- through the owner's functions, which name the household themselves.

-- name: IssuePasswordReset :one
-- The link of the member, if they are current and have a live credential:
-- otherwise no row, and nothing stored. The database's clock sets when it
-- stops working.
SELECT issued.expires_at::timestamptz AS expires_at
FROM public.issue_password_reset(@household_id::uuid, @member_id::uuid, @token_hash::bytea, @lifetime_us::bigint) AS issued(expires_at)
WHERE issued.expires_at IS NOT NULL;

-- name: FindPasswordReset :one
-- A link that has not run out by the database's clock.
SELECT member_id, household_id, expires_at
FROM password_resets
WHERE token_hash = $1 AND expires_at > statement_timestamp();

-- name: DiscardPasswordReset :execrows
DELETE FROM password_resets WHERE token_hash = $1;

-- name: SupersedePasswordResets :one
SELECT public.supersede_password_resets(@household_id::uuid, @token_hash::bytea)::bigint AS retired;

-- name: ResetMemberPassword :one
-- The database checks expiry with its own clock after holding the member's
-- row and deleting the link. The caller rolls back on a false result.
SELECT public.reset_member_password(@household_id::uuid, @member_id::uuid, @token_hash::bytea, @password_hash::text)::boolean AS reset;

-- name: DeleteExpiredPasswordResets :one
SELECT public.sweep_expired_password_resets()::bigint AS swept;
