package postgres

import (
	"context"
	"crypto/sha256"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/lookup"
	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

func resetHash(label string) []byte {
	sum := sha256.Sum256([]byte("reset " + label))
	return sum[:]
}

// issueReset stores a link for the member whose credential has email, as
// the mail worker does: the credential found by its email, then a household
// transaction of the member's household. ErrNotFound when no credential has
// the email.
func (d tenancyDB) issueReset(t *testing.T, email string, hash []byte) (store.PasswordReset, error) {
	t.Helper()
	var hh, member uuid.UUID
	err := d.superuser.QueryRow(t.Context(), `SELECT household_id, member_id FROM credentials WHERE email = $1`, email).Scan(&hh, &member)
	if errors.Is(err, pgx.ErrNoRows) {
		return store.PasswordReset{}, store.ErrNotFound
	}
	require.NoError(t, err)
	return d.issueResetFor(t, hh, member, hash)
}

// issueResetFor stores a link for member of hh in a household transaction.
func (d tenancyDB) issueResetFor(t *testing.T, hh, member uuid.UUID, hash []byte) (store.PasswordReset, error) {
	t.Helper()
	var reset store.PasswordReset
	err := d.inHousehold(t, hh, func(ctx context.Context) error {
		var err error
		reset, err = NewPasswordResetRepository().Issue(ctx, member, hash, time.Hour)
		return err
	})
	return reset, err
}

// findReset reads the link of asked in an identity transaction presenting
// presented.
func (d tenancyDB) findReset(t *testing.T, presented, asked []byte) (store.PasswordReset, error) {
	t.Helper()
	var reset store.PasswordReset
	err := d.inIdentityPresenting(t, lookup.WithPasswordReset(t.Context(), presented), func(ctx context.Context) error {
		var err error
		reset, err = NewPasswordResetRepository().Find(ctx, asked)
		return err
	})
	return reset, err
}

// redeem uses the link in a password reset transaction of hh, and rolls the
// transaction back when the link is refused, as the service does.
func (d tenancyDB) redeem(t *testing.T, hh, member uuid.UUID, hash []byte, passwordHash string) error {
	t.Helper()
	return NewTransactor(d.app).DoPasswordReset(tenant.With(t.Context(), hh), func(ctx context.Context) error {
		return NewPasswordResetRepository().Redeem(ctx, member, hash, passwordHash)
	})
}

// addCredential gives member of hh a sign-in email, as joining does.
func (d tenancyDB) addCredential(t *testing.T, hh, member uuid.UUID, email string) {
	t.Helper()
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		return NewCredentialRepository().Create(ctx, store.Credential{MemberID: member, Email: email, PasswordHash: "$argon2id$member"}, at)
	}))
}

func (d tenancyDB) resetRows(t *testing.T) int {
	t.Helper()
	return count(t, t.Context(), d.superuser, `SELECT count(*) FROM password_resets`)
}

// A link is stored only for a member's live credential, and only the
// presented hash shows it: no household transaction, not even the member's
// own, and no other hash can read, list or delete one.
func TestPasswordResetsShowOnlyWhatIsPresented(t *testing.T) {
	d := newTenancyDB(t)
	a, memberA := d.household(t, "a@example.com")
	b, _ := d.household(t, "b@example.com")
	hashA, other := resetHash("a"), resetHash("other")
	repo := NewPasswordResetRepository()

	reset, err := d.issueReset(t, "a@example.com", hashA)
	require.NoError(t, err)
	assert.Equal(t, memberA, reset.MemberID)
	assert.Equal(t, a, reset.HouseholdID)
	var lifetime time.Duration
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT expires_at - created_at FROM password_resets`).Scan(&lifetime))
	assert.Equal(t, time.Hour, lifetime, "the database's clock sets the end")

	t.Run("an address without a member stores nothing", func(t *testing.T) {
		_, err := d.issueReset(t, "nobody@example.com", other)
		assert.ErrorIs(t, err, store.ErrNotFound)
		assert.Equal(t, 1, d.resetRows(t))
	})

	t.Run("nothing presented, or a household transaction, sees no link", func(t *testing.T) {
		assert.Zero(t, count(t, t.Context(), d.app, `SELECT count(*) FROM password_resets`))
		for _, hh := range []uuid.UUID{a, b} {
			require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
				tx, err := householdTx(ctx)
				require.NoError(t, err)
				assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM password_resets`))
				tag, err := tx.Exec(ctx, `DELETE FROM password_resets`)
				require.NoError(t, err)
				assert.Zero(t, tag.RowsAffected())
				_, err = repo.Find(ctx, hashA)
				assert.ErrorIs(t, err, ErrNotIdentityTransaction)
				return nil
			}))
		}
		require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
			tx, err := identityTx(ctx)
			require.NoError(t, err)
			assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM password_resets`))
			return nil
		}))
	})

	t.Run("another hash, a session hash or an email shows nothing", func(t *testing.T) {
		_, err := d.findReset(t, other, hashA)
		assert.ErrorIs(t, err, store.ErrNotFound)
		for name, ctx := range map[string]context.Context{
			"session hash": lookup.WithSession(t.Context(), hashA),
			"invite hash":  lookup.WithInvite(t.Context(), hashA),
			"email":        lookup.WithEmail(t.Context(), "a@example.com"),
		} {
			require.NoError(t, d.inIdentityPresenting(t, ctx, func(ctx context.Context) error {
				tx, err := identityTx(ctx)
				require.NoError(t, err)
				assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM password_resets`), name)
				return nil
			}))
		}
		require.NoError(t, d.inIdentityPresenting(t, lookup.WithPasswordReset(t.Context(), other), func(ctx context.Context) error {
			tx, err := identityTx(ctx)
			require.NoError(t, err)
			tag, err := tx.Exec(ctx, `DELETE FROM password_resets`)
			require.NoError(t, err)
			assert.Zero(t, tag.RowsAffected(), "another hash deletes nothing")
			return nil
		}))
		assert.Equal(t, 1, d.resetRows(t))
	})

	t.Run("the presented hash shows its link only", func(t *testing.T) {
		got, err := d.findReset(t, hashA, hashA)
		require.NoError(t, err)
		assert.Equal(t, reset, got)
		require.NoError(t, d.inIdentityPresenting(t, lookup.WithPasswordReset(t.Context(), hashA), func(ctx context.Context) error {
			tx, err := identityTx(ctx)
			require.NoError(t, err)
			assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(*) FROM password_resets`))
			return nil
		}))
	})

	t.Run("the application role makes a link only through the function", func(t *testing.T) {
		for name, ctx := range map[string]context.Context{
			"the member's email and the hash": lookup.WithPasswordReset(lookup.WithEmail(t.Context(), "a@example.com"), other),
			"another member's email":          lookup.WithPasswordReset(lookup.WithEmail(t.Context(), "b@example.com"), other),
			"no email":                        lookup.WithPasswordReset(t.Context(), other),
		} {
			err := d.inIdentityPresenting(t, ctx, func(ctx context.Context) error {
				tx, err := identityTx(ctx)
				require.NoError(t, err)
				_, err = tx.Exec(ctx, `INSERT INTO password_resets (token_hash, member_id, household_id, expires_at)
					VALUES ($1, $2, $3, now() + interval '1 hour')`, other, memberA, a)
				return err
			})
			assert.Equal(t, insufficientPrivilege, pgCode(err), name)
		}
		err := d.inHousehold(t, a, func(ctx context.Context) error {
			tx, err := householdTx(ctx)
			require.NoError(t, err)
			_, err = tx.Exec(ctx, `INSERT INTO password_resets (token_hash, member_id, household_id, expires_at)
				VALUES ($1, $2, $3, now() + interval '1 hour')`, other, memberA, a)
			return err
		})
		assert.Equal(t, insufficientPrivilege, pgCode(err), "a household transaction cannot make one")
		assert.Equal(t, 1, d.resetRows(t))
	})

	t.Run("the privileged steps refuse the wrong transaction", func(t *testing.T) {
		require.NoError(t, d.inIdentityPresenting(t, lookup.WithPasswordReset(t.Context(), hashA), func(ctx context.Context) error {
			_, err := repo.Issue(ctx, memberA, other, time.Hour)
			assert.ErrorIs(t, err, ErrNotHouseholdTransaction)
			_, err = repo.Supersede(ctx, hashA)
			assert.ErrorIs(t, err, ErrNotHouseholdTransaction)
			assert.ErrorIs(t, repo.Redeem(ctx, memberA, hashA, "$argon2id$new"), ErrNotHouseholdTransaction)
			return nil
		}))
		require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
			assert.ErrorIs(t, repo.Redeem(ctx, memberA, hashA, "$argon2id$new"), ErrNotPasswordReset)
			return nil
		}))
		// Called directly, the functions act only in the household the
		// transaction is scoped to.
		require.NoError(t, d.inHousehold(t, b, func(ctx context.Context) error {
			tx, err := householdTx(ctx)
			require.NoError(t, err)
			var ok bool
			require.NoError(t, tx.QueryRow(ctx, `SELECT public.reset_member_password($1, $2, $3, '$argon2id$new')`, a, memberA, hashA).Scan(&ok))
			assert.False(t, ok, "another household's link")
			var n int64
			require.NoError(t, tx.QueryRow(ctx, `SELECT public.supersede_password_resets($1, $2)`, a, other).Scan(&n))
			assert.Zero(t, n)
			var issued *time.Time
			require.NoError(t, tx.QueryRow(ctx, `SELECT public.issue_password_reset($1, $2, $3, 3600000000)`, a, memberA, other).Scan(&issued))
			assert.Nil(t, issued, "no link for another household's member")
			var held bool
			require.NoError(t, tx.QueryRow(ctx, `SELECT public.hold_credential_verifier($1, $2, '$argon2id$x')`, a, memberA).Scan(&held))
			assert.False(t, held, "another household's credential")
			return nil
		}))
		_, err := d.issueResetFor(t, b, memberA, other)
		assert.ErrorIs(t, err, store.ErrNotFound, "a member of another household")
		assert.Equal(t, 1, d.resetRows(t))
	})

	t.Run("a retired credential gets no link", func(t *testing.T) {
		kim := d.addMember(t, a, "Kim", "yellow")
		d.addCredential(t, a, kim, "kim@example.com")
		require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
			return NewMemberRepository().Delete(ctx, kim, memberA, at)
		}))
		_, err := d.issueReset(t, "kim@example.com", resetHash("kim"))
		assert.ErrorIs(t, err, store.ErrNotFound)
		assert.Equal(t, 1, d.resetRows(t))
	})
}

// A link lasts at most 24 hours: the table refuses a longer one, whoever
// writes it.
func TestAResetLinkLastsAtMostADay(t *testing.T) {
	d := newTenancyDB(t)
	a, memberA := d.household(t, "a@example.com")
	err := d.inHousehold(t, a, func(ctx context.Context) error {
		_, err := NewPasswordResetRepository().Issue(ctx, memberA, resetHash("long"), 24*time.Hour+time.Microsecond)
		return err
	})
	assert.Equal(t, checkViolation, pgCode(err))
	_, err = d.superuser.Exec(t.Context(), `INSERT INTO password_resets (token_hash, member_id, household_id, expires_at)
		VALUES ($1, $2, $3, 'infinity')`, resetHash("forever"), memberA, a)
	assert.Equal(t, checkViolation, pgCode(err))
	err = d.inHousehold(t, a, func(ctx context.Context) error {
		_, err := NewPasswordResetRepository().Issue(ctx, memberA, resetHash("day"), 24*time.Hour)
		return err
	})
	require.NoError(t, err)
	assert.Equal(t, 1, d.resetRows(t))
}

// A link works once, before it runs out by the database's clock, for its own
// member only: it writes the new verifier, ends every session of the member
// and no one else's, and uses up the member's other links with it.
func TestRedeemingAPasswordReset(t *testing.T) {
	d := newTenancyDB(t)
	a, memberA := d.household(t, "a@example.com")
	kim := d.addMember(t, a, "Kim", "yellow")
	d.addCredential(t, a, kim, "kim@example.com")
	d.session(t, a, memberA, "a phone")
	d.session(t, a, memberA, "a laptop")
	d.session(t, a, kim, "kim's phone")
	first, second, kims := resetHash("first"), resetHash("second"), resetHash("kim")
	for email, hash := range map[string][]byte{"a@example.com": first, "kim@example.com": kims} {
		_, err := d.issueReset(t, email, hash)
		require.NoError(t, err)
	}
	_, err := d.issueReset(t, "a@example.com", second)
	require.NoError(t, err)

	assert.ErrorIs(t, d.redeem(t, a, kim, first, "$argon2id$new"), store.ErrNotFound, "another member's link")
	assert.ErrorIs(t, d.redeem(t, a, memberA, resetHash("unknown"), "$argon2id$new"), store.ErrNotFound)
	assert.ErrorIs(t, d.redeem(t, a, memberA, first, "plain text"), store.ErrNotFound, "only a verifier")
	assert.Equal(t, 3, d.resetRows(t))

	// Expired by the database's clock: refused, and the refusal changes
	// nothing.
	_, err = d.superuser.Exec(t.Context(), `UPDATE password_resets SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second' WHERE token_hash = $1`, second)
	require.NoError(t, err)
	_, err = d.findReset(t, second, second)
	assert.ErrorIs(t, err, store.ErrNotFound, "an expired link is not found")
	assert.ErrorIs(t, d.redeem(t, a, memberA, second, "$argon2id$new"), store.ErrNotFound)
	assert.Equal(t, 3, d.resetRows(t))
	assert.Equal(t, 3, count(t, t.Context(), d.superuser, `SELECT count(*) FROM sessions`))

	require.NoError(t, d.redeem(t, a, memberA, first, "$argon2id$new"))
	var verifier string
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT password_hash FROM credentials WHERE member_id = $1`, memberA).Scan(&verifier))
	assert.Equal(t, "$argon2id$new", verifier)
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT password_hash FROM credentials WHERE member_id = $1`, kim).Scan(&verifier))
	assert.Equal(t, "$argon2id$member", verifier, "another member's password stays")
	assert.Zero(t, count(t, t.Context(), d.superuser, `SELECT count(*) FROM sessions WHERE member_id = $1`, memberA))
	assert.Equal(t, 1, count(t, t.Context(), d.superuser, `SELECT count(*) FROM sessions WHERE member_id = $1`, kim))
	assert.Zero(t, count(t, t.Context(), d.superuser, `SELECT count(*) FROM password_resets WHERE member_id = $1`, memberA),
		"the member's other links went with it")
	assert.Equal(t, 1, d.resetRows(t), "Kim's link stays")

	assert.ErrorIs(t, d.redeem(t, a, memberA, first, "$argon2id$again"), store.ErrNotFound, "once only")
}

// A refused redemption rolls its claim back: a failure after the link was
// used up leaves it usable.
func TestARedemptionThatFailsKeepsTheLink(t *testing.T) {
	d := newTenancyDB(t)
	a, memberA := d.household(t, "a@example.com")
	hash := resetHash("a")
	_, err := d.issueReset(t, "a@example.com", hash)
	require.NoError(t, err)
	boom := errors.New("later step failed")
	err = NewTransactor(d.app).DoPasswordReset(tenant.With(t.Context(), a), func(ctx context.Context) error {
		require.NoError(t, NewPasswordResetRepository().Redeem(ctx, memberA, hash, "$argon2id$new"))
		return boom
	})
	require.ErrorIs(t, err, boom)
	assert.Equal(t, 1, d.resetRows(t))
	require.NoError(t, d.redeem(t, a, memberA, hash, "$argon2id$new"))
}

// Once a newer link's email was accepted, the member's earlier links go;
// other members' links stay. A removal deletes the member's links.
func TestSupersedingAndRemovalDeleteAMembersLinks(t *testing.T) {
	d := newTenancyDB(t)
	a, owner := d.household(t, "a@example.com")
	kim := d.addMember(t, a, "Kim", "yellow")
	d.addCredential(t, a, kim, "kim@example.com")
	old, newer, ownerLink := resetHash("old"), resetHash("newer"), resetHash("owner")
	for _, issue := range []struct {
		email string
		hash  []byte
	}{{"kim@example.com", old}, {"kim@example.com", newer}, {"a@example.com", ownerLink}} {
		_, err := d.issueReset(t, issue.email, issue.hash)
		require.NoError(t, err)
	}
	var retired int64
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
		var err error
		retired, err = NewPasswordResetRepository().Supersede(ctx, newer)
		return err
	}))
	assert.Equal(t, int64(1), retired)
	_, err := d.findReset(t, old, old)
	assert.ErrorIs(t, err, store.ErrNotFound)
	_, err = d.findReset(t, newer, newer)
	require.NoError(t, err)
	_, err = d.findReset(t, ownerLink, ownerLink)
	require.NoError(t, err)

	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
		return NewMemberRepository().Delete(ctx, kim, owner, at)
	}))
	assert.Zero(t, count(t, t.Context(), d.superuser, `SELECT count(*) FROM password_resets WHERE member_id = $1`, kim))
	assert.Equal(t, 1, d.resetRows(t), "the owner's link stays")
}

// The sweep deletes the links that have run out by the database's clock,
// and nothing else, whatever the caller presents.
func TestTheSweepDeletesOnlyExpiredResets(t *testing.T) {
	d := newTenancyDB(t)
	d.household(t, "a@example.com")
	live, ended := resetHash("live"), resetHash("ended")
	for _, h := range [][]byte{live, ended} {
		_, err := d.issueReset(t, "a@example.com", h)
		require.NoError(t, err)
	}
	_, err := d.superuser.Exec(t.Context(), `UPDATE password_resets SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second' WHERE token_hash = $1`, ended)
	require.NoError(t, err)
	var swept int64
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		var err error
		swept, err = NewPasswordResetRepository().DeleteExpired(ctx)
		return err
	}))
	assert.Equal(t, int64(1), swept)
	_, err = d.findReset(t, live, live)
	require.NoError(t, err)
}
