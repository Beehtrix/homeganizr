package store

import (
	"context"
	"time"

	"github.com/google/uuid"
)

// PasswordReset is a link to choose a new password, handed to the mail
// server for one member. Only the hash of its token is kept.
type PasswordReset struct {
	MemberID    uuid.UUID
	HouseholdID uuid.UUID
	// ExpiresAt is when the link stops working, set by the database's clock.
	ExpiresAt time.Time
}

// PasswordResetRepository stores password reset links. The token hash passed
// to its methods is the SHA-256 of the link's token; the token itself never
// reaches storage. Each method says which transaction it works in.
type PasswordResetRepository interface {
	// Issue stores a link for memberID, lasting lifetime from now by the
	// database's clock (household transaction). It holds the member's row,
	// as every write naming a member does, so a removal under way is waited
	// for. ErrNotFound, and nothing stored, when the member is not current
	// or has no live credential.
	Issue(ctx context.Context, memberID uuid.UUID, tokenHash []byte, lifetime time.Duration) (PasswordReset, error)
	// Find returns the link of the hash if it has not run out by the
	// database's clock (identity transaction presenting the hash), without
	// locking it; ErrNotFound otherwise.
	Find(ctx context.Context, tokenHash []byte) (PasswordReset, error)
	// Discard deletes the link of the hash (identity transaction presenting
	// it): its email could not be sent. A link already gone is no error.
	Discard(ctx context.Context, tokenHash []byte) error
	// Supersede deletes the links created before the hash's link of the
	// member it names (household transaction), once its email was
	// accepted, and says how many it deleted; a newer link stays. Nothing
	// when the link is gone. It holds the member's row as Redeem does, so
	// the two take turns.
	Supersede(ctx context.Context, tokenHash []byte) (int64, error)
	// Redeem uses the link of the hash for memberID (a password reset
	// transaction, PasswordResetTransactor): it holds the member's row,
	// deletes every link of the member, writes passwordHash as their
	// password verifier and ends every session of theirs. ErrNotFound when
	// the link is unknown, of another member, expired by the database's
	// clock, or the member was removed; the caller must then roll back.
	Redeem(ctx context.Context, memberID uuid.UUID, tokenHash []byte, passwordHash string) error
	// DeleteExpired deletes one batch (at most 1000) of links that have run
	// out by the database's clock (identity transaction), and says how many.
	DeleteExpired(ctx context.Context) (int64, error)
}
