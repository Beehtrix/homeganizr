package postgres

import (
	"context"
	"crypto/sha256"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/lookup"
	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

func confirmationHash(label string) []byte {
	hash := sha256.Sum256([]byte(label))
	return hash[:]
}

func signupDetails(name string) store.PendingConfirmationDetails {
	return store.PendingConfirmationDetails{
		Email: "owner@example.com", Name: name, PasswordHash: "$argon2id$fixture-" + name,
		Language: "fr", TimeZone: "Europe/Paris",
	}
}

func (d tenancyDB) createPending(t *testing.T, hash []byte, details store.PendingConfirmationDetails) {
	t.Helper()
	ctx := lookup.WithEmail(lookup.WithConfirmation(t.Context(), hash), details.Email)
	require.NoError(t, d.inIdentityPresenting(t, ctx, func(ctx context.Context) error {
		return NewPendingConfirmationRepository().Create(ctx, hash, details)
	}))
}

func TestPendingConfirmationIdentityScope(t *testing.T) {
	d := newTenancyDB(t)
	ctx := t.Context()
	repo := NewPendingConfirmationRepository()
	first, second := confirmationHash("first"), confirmationHash("second")
	details := signupDetails("First")
	d.createPending(t, first, details)
	d.createPending(t, second, signupDetails("Second"))

	for name, proof := range map[string]context.Context{
		"sign-in email only": lookup.WithEmail(ctx, details.Email),
		"session hash only":  lookup.WithSession(ctx, first),
		"other confirmation": lookup.WithConfirmation(ctx, second),
	} {
		t.Run(name, func(t *testing.T) {
			require.ErrorIs(t, d.inIdentityPresenting(t, proof, func(ctx context.Context) error {
				_, err := repo.Get(ctx, first)
				return err
			}), store.ErrNotFound)
		})
	}

	firstProof := lookup.WithConfirmation(ctx, first)
	require.NoError(t, d.inIdentityPresenting(t, firstProof, func(ctx context.Context) error {
		row, err := repo.Get(ctx, first)
		require.NoError(t, err)
		assert.Equal(t, details, row.PendingConfirmationDetails)
		assert.Equal(t, 24*time.Hour, row.ExpiresAt.Sub(row.CreatedAt))
		_, err = NewCredentialRepository().FindByEmail(ctx, row.Email)
		assert.ErrorIs(t, err, store.ErrNotFound)
		assert.ErrorIs(t, repo.Claim(ctx, first), ErrNotHouseholdTransaction)
		tx, err := identityTx(ctx)
		require.NoError(t, err)
		tag, err := tx.Exec(ctx, `DELETE FROM pending_household_confirmations`)
		require.NoError(t, err)
		assert.Zero(t, tag.RowsAffected(), "read proof cannot claim in an identity transaction")
		// A read has no row lock, even while the identity transaction is open.
		_, err = d.superuser.Exec(ctx, `SELECT token_hash FROM pending_household_confirmations WHERE token_hash = $1 FOR UPDATE NOWAIT`, first)
		return err
	}))
	require.ErrorIs(t, d.inIdentityPresenting(t, lookup.WithEmail(ctx, details.Email), func(ctx context.Context) error {
		_, err := NewCredentialRepository().FindByEmail(ctx, details.Email)
		return err
	}), store.ErrNotFound, "a pending signup cannot sign in")

	third := confirmationHash("third")
	for name, proof := range map[string]context.Context{
		"email only":  lookup.WithEmail(ctx, details.Email),
		"hash only":   lookup.WithConfirmation(ctx, third),
		"wrong email": lookup.WithEmail(lookup.WithConfirmation(ctx, third), "other@example.com"),
		"wrong hash":  lookup.WithEmail(firstProof, details.Email),
	} {
		t.Run(name, func(t *testing.T) {
			err := d.inIdentityPresenting(t, proof, func(ctx context.Context) error {
				return repo.Create(ctx, third, details)
			})
			assert.Equal(t, insufficientPrivilege, pgCode(err))
		})
	}

	err := d.inIdentityPresenting(t, lookup.WithEmail(firstProof, details.Email), func(ctx context.Context) error {
		return repo.Create(ctx, first, signupDetails("Duplicate token"))
	})
	assert.Equal(t, codeUniqueViolation, pgCode(err))
	require.NoError(t, d.inIdentityPresenting(t, firstProof, func(ctx context.Context) error {
		row, err := repo.Get(ctx, first)
		assert.Equal(t, details, row.PendingConfirmationDetails, "the original attempt survives a hash collision")
		return err
	}))
}

func TestConfirmationTransactionBindsOnlyItsOwnProof(t *testing.T) {
	d := newTenancyDB(t)
	first, second := confirmationHash("first"), confirmationHash("second")
	d.createPending(t, first, signupDetails("First"))
	d.createPending(t, second, signupDetails("Second"))
	d.household(t, "registered@example.com")

	cfg := testPoolCfg
	cfg.MaxConns = 1
	one, err := NewPool(t.Context(), d.appURL, cfg)
	require.NoError(t, err)
	t.Cleanup(one.Close)
	ctx := tenant.With(t.Context(), uuid.New())
	ctx = lookup.WithSession(lookup.WithEmail(lookup.WithConfirmation(ctx, second), "registered@example.com"), second)
	transactor := NewTransactor(one)
	repo := NewPendingConfirmationRepository()

	require.NoError(t, transactor.Do(ctx, func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		assert.Zero(t, count(t, ctx, tx, `SELECT count(token_hash) FROM pending_household_confirmations`))
		assert.ErrorIs(t, repo.Claim(ctx, second), ErrNotConfirmationTransaction)
		_, err = repo.Get(ctx, second)
		assert.ErrorIs(t, err, ErrNotIdentityTransaction)
		return nil
	}))

	rollback := errors.New("roll back scope test")
	require.ErrorIs(t, transactor.DoConfirmation(ctx, first, func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(token_hash) FROM pending_household_confirmations WHERE token_hash = $1`, first))
		assert.Zero(t, count(t, ctx, tx, `SELECT count(token_hash) FROM pending_household_confirmations WHERE token_hash = $1`, second))
		assert.Zero(t, count(t, ctx, tx, `SELECT count(email) FROM credentials`))
		assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(*) WHERE NULLIF(current_setting('app.session_token_hash', true), '') IS NULL`))
		assert.ErrorIs(t, repo.Claim(lookup.WithConfirmation(ctx, second), second), store.ErrNotFound)
		assert.ErrorIs(t, repo.Claim(tenant.With(ctx, uuid.New()), first), ErrTenantChanged)
		assert.ErrorIs(t, transactor.DoConfirmation(ctx, first, func(context.Context) error { return nil }), ErrNestedTransaction)
		require.NoError(t, repo.Claim(ctx, first))
		return rollback
	}), rollback)

	assert.Zero(t, count(t, t.Context(), one, `SELECT count(token_hash) FROM pending_household_confirmations`))
	assert.Equal(t, 1, count(t, t.Context(), one, `SELECT count(*) WHERE NULLIF(current_setting('app.confirmation_token_hash', true), '') IS NULL`))
	assert.ErrorIs(t, transactor.DoConfirmation(t.Context(), first, func(context.Context) error { return nil }), ErrNoTenant)
	assert.ErrorIs(t, transactor.DoConfirmation(ctx, nil, func(context.Context) error { return nil }), ErrInvalidConfirmationHash)
}

func completePending(ctx context.Context, d tenancyDB, hash []byte, details store.PendingConfirmationDetails, beforeCommit func() error) error {
	hh, member := uuid.New(), uuid.New()
	return NewTransactor(d.app).DoConfirmation(tenant.With(ctx, hh), hash, func(ctx context.Context) error {
		if err := NewPendingConfirmationRepository().Claim(ctx, hash); err != nil {
			return err
		}
		if _, err := NewHouseholdRepository().Create(ctx, details.TimeZone, at); err != nil {
			return err
		}
		if _, err := NewMemberRepository().Create(ctx, store.NewMember{
			ID: member, Name: details.Name, Colour: "magenta", Language: details.Language, Owner: true, CreatedAt: at,
		}); err != nil {
			return err
		}
		if err := NewCredentialRepository().Create(ctx, store.Credential{
			MemberID: member, Email: details.Email, PasswordHash: details.PasswordHash,
		}, at); err != nil {
			return err
		}
		if err := NewSessionRepository().Create(ctx, store.Session{
			TokenHash: confirmationHash(member.String()), MemberID: member, CreatedAt: at, ExpiresAt: at.Add(time.Hour),
		}); err != nil {
			return err
		}
		return beforeCommit()
	})
}

func TestPendingConfirmationCompletesAtomically(t *testing.T) {
	d := newTenancyDB(t)
	ctx := t.Context()
	first, second := confirmationHash("first"), confirmationHash("second")
	details := signupDetails("First")
	d.createPending(t, first, details)
	d.createPending(t, second, signupDetails("Second"))

	rollback := errors.New("roll back after writing session")
	require.ErrorIs(t, completePending(ctx, d, first, details, func() error { return rollback }), rollback)
	for _, table := range []string{"households", "members", "credentials", "sessions"} {
		assert.Zero(t, count(t, ctx, d.superuser, "SELECT count(*) FROM "+table), table)
	}
	assert.Equal(t, 2, count(t, ctx, d.superuser, `SELECT count(*) FROM pending_household_confirmations`))

	claimed := make(chan struct{})
	allowCommit := make(chan struct{})
	winner := make(chan error, 1)
	go func() {
		winner <- completePending(ctx, d, first, details, func() error {
			close(claimed)
			select {
			case <-allowCommit:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		})
	}()
	select {
	case <-claimed:
	case err := <-winner:
		t.Fatalf("the first transaction returned before claiming: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("the first transaction did not reach commit")
	}
	loser := make(chan error, 1)
	go func() {
		loser <- completePending(ctx, d, first, details, func() error { return nil })
	}()
	assert.EventuallyWithT(t, func(c *assert.CollectT) {
		var waiting bool
		err := d.superuser.QueryRow(ctx, `SELECT EXISTS (
			SELECT 1 FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'
				AND query LIKE '-- name: ClaimPendingConfirmation%'
		)`).Scan(&waiting)
		assert.NoError(c, err)
		assert.True(c, waiting, "the second claim waits for the first transaction")
	}, 2*time.Second, 10*time.Millisecond)
	close(allowCommit)
	require.NoError(t, <-winner)
	require.ErrorIs(t, <-loser, store.ErrNotFound)

	// A different link can still be claimed, but cannot create a duplicate
	// credential. Its claim rolls back with the second household.
	require.ErrorIs(t, completePending(ctx, d, second, signupDetails("Second"), func() error { return nil }), store.ErrEmailInUse)
	for _, table := range []string{"households", "members", "credentials", "sessions"} {
		assert.Equal(t, 1, count(t, ctx, d.superuser, "SELECT count(*) FROM "+table), table)
	}
	assert.Equal(t, 1, count(t, ctx, d.superuser, `SELECT count(*) FROM pending_household_confirmations WHERE token_hash = $1`, second))
}

func TestExpiredConfirmationsAreHiddenAndSweptInBoundedBatches(t *testing.T) {
	d := newTenancyDB(t)
	ctx := t.Context()
	repo := NewPendingConfirmationRepository()
	live, expired := confirmationHash("live"), confirmationHash("expired")
	d.createPending(t, live, signupDetails("Live"))
	d.createPending(t, expired, signupDetails("Expired"))

	proof := lookup.WithConfirmation(ctx, expired)
	require.NoError(t, d.inIdentityPresenting(t, proof, func(ctx context.Context) error {
		_, err := repo.Get(ctx, expired)
		return err
	}))
	_, err := d.superuser.Exec(ctx, `UPDATE pending_household_confirmations
		SET created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour' WHERE token_hash = $1`, expired)
	require.NoError(t, err)
	require.ErrorIs(t, d.inIdentityPresenting(t, proof, func(ctx context.Context) error {
		_, err := repo.Get(ctx, expired)
		return err
	}), store.ErrNotFound)
	require.ErrorIs(t, completePending(ctx, d, expired, signupDetails("Expired"), func() error { return nil }), store.ErrNotFound)

	_, err = d.superuser.Exec(ctx, `INSERT INTO pending_household_confirmations
		(token_hash, email, name, password_hash, language, time_zone, created_at, expires_at)
		SELECT sha256(convert_to(i::text, 'UTF8')), 'expired@example.com', 'Expired', '$argon2id$fixture', 'en', 'UTC',
			now() - interval '25 hours', now() - interval '1 hour'
		FROM generate_series(1, 1001) AS i`)
	require.NoError(t, err)

	lock, err := d.superuser.Begin(ctx)
	require.NoError(t, err)
	t.Cleanup(func() { _ = lock.Rollback(context.WithoutCancel(ctx)) })
	_, err = lock.Exec(ctx, `SELECT token_hash FROM pending_household_confirmations WHERE token_hash = $1 FOR UPDATE`, expired)
	require.NoError(t, err)
	sweep := func(expected int64) {
		t.Helper()
		require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
			got, err := repo.DeleteExpired(ctx)
			assert.Equal(t, expected, got)
			return err
		}))
	}
	sweep(1000)
	sweep(1)
	require.NoError(t, lock.Rollback(ctx))
	sweep(1)
	sweep(0)
	assert.Equal(t, 1, count(t, ctx, d.superuser, `SELECT count(*) FROM pending_household_confirmations WHERE token_hash = $1`, live))
}

func TestPendingConfirmationGrants(t *testing.T) {
	d := newTenancyDB(t)
	ctx := t.Context()
	assert.Equal(t, 1, count(t, ctx, d.superuser, `SELECT count(*) FROM pg_class
		WHERE oid = 'pending_household_confirmations'::regclass AND relrowsecurity AND relforcerowsecurity`))
	for _, sql := range []string{
		`ALTER TABLE pending_household_confirmations NO FORCE ROW LEVEL SECURITY`,
		`UPDATE pending_household_confirmations SET name = 'Other'`,
		`INSERT INTO pending_household_confirmations (expires_at) VALUES (now())`,
		`TRUNCATE pending_household_confirmations`,
		`DROP FUNCTION sweep_expired_household_confirmations()`,
	} {
		_, err := d.app.Exec(ctx, sql)
		assert.Equal(t, insufficientPrivilege, pgCode(err), sql)
	}
}
