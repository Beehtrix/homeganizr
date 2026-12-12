package postgres

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/store/postgres/gen"
)

// PasswordResetRepository stores password reset links. Find, Discard and
// DeleteExpired take their queries from the identity transaction in the
// context (IdentityTransactor.Do), Issue and Supersede from a household
// transaction (Transactor.Do) and Redeem from a password reset transaction
// (Transactor.DoPasswordReset).
type PasswordResetRepository struct{}

func NewPasswordResetRepository() *PasswordResetRepository { return &PasswordResetRepository{} }

func (r *PasswordResetRepository) Issue(ctx context.Context, memberID uuid.UUID, tokenHash []byte, lifetime time.Duration) (store.PasswordReset, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return store.PasswordReset{}, err
	}
	expires, err := q.IssuePasswordReset(ctx, gen.IssuePasswordResetParams{
		HouseholdID: household, MemberID: memberID, TokenHash: tokenHash, LifetimeUs: lifetime.Microseconds(),
	})
	if err != nil {
		return store.PasswordReset{}, notFound(err)
	}
	return store.PasswordReset{MemberID: memberID, HouseholdID: household, ExpiresAt: expires}, nil
}

func (r *PasswordResetRepository) Find(ctx context.Context, tokenHash []byte) (store.PasswordReset, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return store.PasswordReset{}, err
	}
	row, err := q.FindPasswordReset(ctx, tokenHash)
	if err != nil {
		return store.PasswordReset{}, notFound(err)
	}
	return store.PasswordReset{MemberID: row.MemberID, HouseholdID: row.HouseholdID, ExpiresAt: row.ExpiresAt}, nil
}

func (r *PasswordResetRepository) Discard(ctx context.Context, tokenHash []byte) error {
	q, err := identityQueries(ctx)
	if err != nil {
		return err
	}
	_, err = q.DiscardPasswordReset(ctx, tokenHash)
	return err
}

func (r *PasswordResetRepository) Supersede(ctx context.Context, tokenHash []byte) (int64, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return 0, err
	}
	return q.SupersedePasswordResets(ctx, gen.SupersedePasswordResetsParams{HouseholdID: household, TokenHash: tokenHash})
}

func (r *PasswordResetRepository) Redeem(ctx context.Context, memberID uuid.UUID, tokenHash []byte, passwordHash string) error {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	scope, _ := ctx.Value(txKey{}).(*txScope)
	if !scope.passwordReset {
		return ErrNotPasswordReset
	}
	reset, err := q.ResetMemberPassword(ctx, gen.ResetMemberPasswordParams{
		HouseholdID: household, MemberID: memberID, TokenHash: tokenHash, PasswordHash: passwordHash,
	})
	if err != nil {
		return err
	}
	if !reset {
		return store.ErrNotFound
	}
	return nil
}

func (r *PasswordResetRepository) DeleteExpired(ctx context.Context) (int64, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return 0, err
	}
	return q.DeleteExpiredPasswordResets(ctx)
}
