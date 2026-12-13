package postgres

import (
	"context"
	"crypto/sha256"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

// These tests run two transactions against each other on one member, in a
// chosen order: the first holds its locks, uncommitted, until the second
// waits for one of them, and then commits.

// heldTx runs fn in a transaction that do opens, in a goroutine, and keeps
// that transaction open after fn returns until the returned commit is
// called. commit returns the transaction's error.
func heldTx(t *testing.T, do func(ctx context.Context, fn func(ctx context.Context) error) error, fn func(ctx context.Context) error) (commit func() error) {
	t.Helper()
	ran, release, done := make(chan error, 1), make(chan struct{}), make(chan error, 1)
	go func() {
		done <- do(context.WithoutCancel(t.Context()), func(ctx context.Context) error {
			err := fn(ctx)
			ran <- err
			if err != nil {
				return err
			}
			<-release
			return nil
		})
	}()
	require.NoError(t, <-ran)
	var once sync.Once
	commit = func() error {
		once.Do(func() { close(release) })
		return <-done
	}
	// A test that fails before committing still ends the transaction, so
	// the pool can close.
	t.Cleanup(func() { once.Do(func() { close(release) }) })
	return commit
}

// inBackground runs fn in a goroutine and returns its error once done.
func inBackground(fn func() error) <-chan error {
	done := make(chan error, 1)
	go func() { done <- fn() }()
	return done
}

// waitsForALock waits until n connections wait for a lock.
func waitsForALock(t *testing.T, d tenancyDB, n int, what string) {
	t.Helper()
	require.Eventually(t, func() bool { return lockWaiters(t, d) >= n }, 5*time.Second, 5*time.Millisecond, what)
}

// finished returns the error done delivers, failing the test if it takes
// too long.
func finished(t *testing.T, done <-chan error) error {
	t.Helper()
	select {
	case err := <-done:
		return err
	case <-time.After(10 * time.Second):
		t.Fatal("the transaction did not finish")
		return nil
	}
}

func (d tenancyDB) householdTx(hh uuid.UUID) func(ctx context.Context, fn func(ctx context.Context) error) error {
	return func(ctx context.Context, fn func(ctx context.Context) error) error {
		return NewTransactor(d.app).Do(tenant.With(ctx, hh), fn)
	}
}

func (d tenancyDB) passwordResetTx(hh uuid.UUID) func(ctx context.Context, fn func(ctx context.Context) error) error {
	return func(ctx context.Context, fn func(ctx context.Context) error) error {
		return NewTransactor(d.app).DoPasswordReset(tenant.With(ctx, hh), fn)
	}
}

// signingIn is what a sign-in does in its household transaction once the
// password was checked against verifier: hold the member, hold the
// credential if its verifier is still the one checked, and create the
// session.
func signingIn(member uuid.UUID, verifier string, session []byte) func(ctx context.Context) error {
	return func(ctx context.Context) error {
		if err := NewMemberRepository().Hold(ctx, member); err != nil {
			return err
		}
		if err := NewCredentialRepository().HoldVerifier(ctx, member, verifier); err != nil {
			return err
		}
		return NewSessionRepository().Create(ctx, store.Session{
			TokenHash: session, MemberID: member, CreatedAt: at, LastUsedAt: at, ExpiresAt: at.Add(24 * time.Hour),
		})
	}
}

func sessionHash(label string) []byte {
	sum := sha256.Sum256([]byte("session " + label))
	return sum[:]
}

func (d tenancyDB) sessionsOf(t *testing.T, member uuid.UUID) int {
	t.Helper()
	return count(t, t.Context(), d.superuser, `SELECT count(*) FROM sessions WHERE member_id = $1`, member)
}

// A sign-in that checked the old password and holds the credential makes a
// reset wait: once the sign-in commits, the reset writes the new password
// and ends that session with the others. No session made from the old
// password outlives the reset.
func TestAResetWaitsForASignInUnderWayAndEndsItsSession(t *testing.T) {
	d := newTenancyDB(t)
	a, member := d.household(t, "a@example.com")
	link := resetHash("a")
	_, err := d.issueResetFor(t, a, member, link)
	require.NoError(t, err)

	commit := heldTx(t, d.householdTx(a), signingIn(member, "$argon2id$x", sessionHash("old password")))
	reset := inBackground(func() error { return d.redeem(t, a, member, link, "$argon2id$new") })
	waitsForALock(t, d, 1, "the reset waits for the sign-in")
	require.NoError(t, commit())
	require.NoError(t, finished(t, reset))
	assert.Zero(t, d.sessionsOf(t, member), "the sign-in's session ended with the reset")
}

// A sign-in that checked the old password while a reset is under way waits
// for the reset, then sees the new verifier and makes no session.
func TestASignInWaitsForAResetUnderWayAndIsRefused(t *testing.T) {
	d := newTenancyDB(t)
	a, member := d.household(t, "a@example.com")
	link := resetHash("a")
	_, err := d.issueResetFor(t, a, member, link)
	require.NoError(t, err)

	commit := heldTx(t, d.passwordResetTx(a), func(ctx context.Context) error {
		return NewPasswordResetRepository().Redeem(ctx, member, link, "$argon2id$new")
	})
	signIn := inBackground(func() error {
		return d.inHousehold(t, a, signingIn(member, "$argon2id$x", sessionHash("old password")))
	})
	waitsForALock(t, d, 1, "the sign-in waits for the reset")
	require.NoError(t, commit())
	assert.ErrorIs(t, finished(t, signIn), store.ErrNotFound, "the verifier changed: refused")
	assert.Zero(t, d.sessionsOf(t, member))

	// The new verifier is held as any other.
	require.NoError(t, d.inHousehold(t, a, signingIn(member, "$argon2id$new", sessionHash("new password"))))
	assert.Equal(t, 1, d.sessionsOf(t, member))
}

// Retiring a member's earlier links and using one of their links take turns
// on the member, so they never deadlock on the links. The member has links
// C, A and B, created in that order; using A waits (here, for a sign-in
// holding the credential) after deleting A; retiring B's earlier links
// starts then. Each does its whole work, one after the other.
func TestRetiringLinksAndUsingOneTakeTurns(t *testing.T) {
	d := newTenancyDB(t)
	a, member := d.household(t, "a@example.com")
	c, linkA, b := resetHash("c"), resetHash("a"), resetHash("b")
	for _, h := range [][]byte{c, linkA, b} {
		_, err := d.issueResetFor(t, a, member, h)
		require.NoError(t, err)
	}

	blocker := heldTx(t, d.householdTx(a), signingIn(member, "$argon2id$x", sessionHash("phone")))
	reset := inBackground(func() error { return d.redeem(t, a, member, linkA, "$argon2id$new") })
	waitsForALock(t, d, 1, "the reset waits for the credential")
	var retired int64
	supersede := inBackground(func() error {
		return d.inHousehold(t, a, func(ctx context.Context) error {
			var err error
			retired, err = NewPasswordResetRepository().Supersede(ctx, b)
			return err
		})
	})
	waitsForALock(t, d, 2, "retiring waits too")
	require.NoError(t, blocker())
	require.NoError(t, finished(t, reset), "the reset is never a deadlock's victim")
	require.NoError(t, finished(t, supersede))
	assert.Zero(t, retired, "the reset went first and used every link up")
	assert.Zero(t, d.resetRows(t))
	assert.Zero(t, d.sessionsOf(t, member))
	var verifier string
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT password_hash FROM credentials WHERE member_id = $1`, member).Scan(&verifier))
	assert.Equal(t, "$argon2id$new", verifier)
}

// Retiring the links earlier than one never touches a newer one: of two
// links, the older one's email may be accepted after the newer one was
// stored, or after the newer one's email was accepted.
func TestRetiringKeepsNewerLinks(t *testing.T) {
	d := newTenancyDB(t)
	a, member := d.household(t, "a@example.com")
	supersede := func(hash []byte) int64 {
		t.Helper()
		var n int64
		require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
			var err error
			n, err = NewPasswordResetRepository().Supersede(ctx, hash)
			return err
		}))
		return n
	}
	live := func(hash []byte) bool {
		t.Helper()
		_, err := d.findReset(t, hash, hash)
		return err == nil
	}

	older, newer := resetHash("older"), resetHash("newer")
	for _, h := range [][]byte{older, newer} {
		_, err := d.issueResetFor(t, a, member, h)
		require.NoError(t, err)
	}
	assert.Zero(t, supersede(older), "the older email accepted first retires nothing")
	assert.True(t, live(newer), "the newer link stays")
	assert.True(t, live(older))
	assert.Equal(t, int64(1), supersede(newer))
	assert.False(t, live(older))
	assert.True(t, live(newer))

	// The newer email accepted first: the older link goes, and its own
	// acceptance afterwards finds it gone.
	third := resetHash("third")
	_, err := d.issueResetFor(t, a, member, third)
	require.NoError(t, err)
	assert.Equal(t, int64(1), supersede(third))
	assert.Zero(t, supersede(newer))
	assert.True(t, live(third))
	assert.Equal(t, 1, d.resetRows(t))
}

// A link being made while its member is being removed: if the removal holds
// the member first, the link waits for it and is then not made; if the link
// holds the member first, the removal waits for it and then deletes it.
func TestALinkRacingTheRemovalOfItsMember(t *testing.T) {
	remove := func(owner, kim uuid.UUID) func(ctx context.Context) error {
		return func(ctx context.Context) error {
			if err := NewTaskRepository().Lock(ctx); err != nil {
				return err
			}
			return NewMemberRepository().Delete(ctx, kim, owner, at)
		}
	}
	setUp := func(t *testing.T) (tenancyDB, uuid.UUID, uuid.UUID, uuid.UUID) {
		t.Helper()
		d := newTenancyDB(t)
		a, owner := d.household(t, "a@example.com")
		kim := d.addMember(t, a, "Kim", "yellow")
		d.addCredential(t, a, kim, "kim@example.com")
		return d, a, owner, kim
	}

	t.Run("the removal first", func(t *testing.T) {
		d, a, owner, kim := setUp(t)
		commit := heldTx(t, d.householdTx(a), remove(owner, kim))
		issued := inBackground(func() error {
			_, err := d.issueResetFor(t, a, kim, resetHash("kim"))
			return err
		})
		waitsForALock(t, d, 1, "the link waits for the removal")
		require.NoError(t, commit())
		assert.ErrorIs(t, finished(t, issued), store.ErrNotFound)
		assert.Zero(t, d.resetRows(t), "no link for a removed member")
	})

	t.Run("the link first", func(t *testing.T) {
		d, a, owner, kim := setUp(t)
		commit := heldTx(t, d.householdTx(a), func(ctx context.Context) error {
			_, err := NewPasswordResetRepository().Issue(ctx, kim, resetHash("kim"), time.Hour)
			return err
		})
		removed := inBackground(func() error { return d.inHousehold(t, a, remove(owner, kim)) })
		waitsForALock(t, d, 1, "the removal waits for the link")
		require.NoError(t, commit())
		require.NoError(t, finished(t, removed))
		assert.Zero(t, d.resetRows(t), "the removal deleted the link")
	})
}

// A reset ends a member's sessions all at once or not at all, and waits for
// a session held elsewhere holding none; the session sweep passes over any
// session that another transaction holds and never waits. The member has two
// expired sessions. Whichever of the two gets in first, neither waits for
// the other while holding a session the other needs, so neither is
// cancelled as a deadlock's victim, and every session of the member ends.
func TestAResetAndTheSessionSweepDoNotDeadlock(t *testing.T) {
	setUp := func(t *testing.T) (d tenancyDB, a, member uuid.UUID, link, first, second []byte) {
		t.Helper()
		d = newTenancyDB(t)
		a, member = d.household(t, "a@example.com")
		link = resetHash("a")
		_, err := d.issueResetFor(t, a, member, link)
		require.NoError(t, err)
		first, second = sessionHash("stored first"), sessionHash("stored second")
		for _, s := range []struct {
			hash     []byte
			endedMin int
		}{{first, 1}, {second, 2}} {
			_, err := d.superuser.Exec(t.Context(), `INSERT INTO sessions (token_hash, member_id, household_id, expires_at)
				VALUES ($1, $2, $3, now() - make_interval(mins => $4))`, s.hash, member, a, s.endedMin)
			require.NoError(t, err)
		}
		return d, a, member, link, first, second
	}
	// sweep runs the session sweep as the application role. A sweep that
	// waits for a lock fails within lock_timeout.
	sweep := func(t *testing.T, d tenancyDB) (int64, error) {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		var n int64
		err := pgx.BeginFunc(ctx, d.app, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `SET LOCAL lock_timeout = '1s'`); err != nil {
				return err
			}
			return tx.QueryRow(ctx, `SELECT sweep_expired_sessions()`).Scan(&n)
		})
		return n, err
	}

	// A request holds the first session. The reset visits the member's
	// sessions in the order they are stored, so it waits for the first,
	// holding none. The sweep meanwhile deletes the second and returns,
	// passing over the first, and the reset ends the first once the request
	// lets go. A sweep that waited, as the old one did, fails here.
	t.Run("the reset first", func(t *testing.T) {
		d, a, member, link, first, second := setUp(t)
		commit := heldTx(t, func(ctx context.Context, fn func(ctx context.Context) error) error {
			return pgx.BeginFunc(ctx, d.superuser, func(tx pgx.Tx) error {
				if _, err := tx.Exec(ctx, `SELECT 1 FROM sessions WHERE token_hash = $1 FOR UPDATE`, first); err != nil {
					return err
				}
				return fn(ctx)
			})
		}, func(context.Context) error { return nil })
		reset := inBackground(func() error { return d.redeem(t, a, member, link, "$argon2id$new") })
		waitsForALock(t, d, 1, "the reset waits for the session held")

		swept, err := sweep(t, d)
		require.NoError(t, err, "the sweep does not wait for the session held, and is not cancelled")
		assert.Equal(t, int64(1), swept, "the sweep deleted the session no one held")
		assert.Zero(t, count(t, t.Context(), d.superuser, `SELECT count(*) FROM sessions WHERE token_hash = $1`, second))

		require.NoError(t, commit())
		require.NoError(t, finished(t, reset), "the reset is not cancelled")
		assert.Zero(t, d.sessionsOf(t, member), "the reset ended the session the sweep passed over")
		assert.Zero(t, d.resetRows(t), "the link was used")
	})

	// The sweep holds both sessions, deleting them; the reset waits for it
	// and, once the sweep commits, finds no session left to end. This covers
	// the other order; it passes with the old, waiting sweep too.
	t.Run("the sweep first", func(t *testing.T) {
		d, a, member, link, _, _ := setUp(t)
		var swept int64
		commit := heldTx(t, func(ctx context.Context, fn func(ctx context.Context) error) error {
			return NewIdentityTransactor(d.app).Do(ctx, fn)
		}, func(ctx context.Context) error {
			var err error
			swept, err = NewSessionRepository().DeleteExpired(ctx)
			return err
		})
		assert.Equal(t, int64(2), swept)
		reset := inBackground(func() error { return d.redeem(t, a, member, link, "$argon2id$new") })
		waitsForALock(t, d, 1, "the reset waits for the sessions the sweep is deleting")
		require.NoError(t, commit(), "the sweep is not cancelled")
		require.NoError(t, finished(t, reset), "the reset is not cancelled")
		assert.Zero(t, d.sessionsOf(t, member))
		assert.Zero(t, d.resetRows(t), "the link was used")
	})
}

// A session that has ended by the database's clock, but that a request
// which still found it live (its own clock behind, or a moment earlier) is
// renewing, ends with the reset too: the reset waits for the renewal and
// then deletes it, rather than passing over an expired session that is about
// to last another 30 days.
func TestAResetEndsAnExpiredSessionBeingRenewed(t *testing.T) {
	d := newTenancyDB(t)
	ctx := t.Context()
	a, member := d.household(t, "a@example.com")
	link := resetHash("a")
	_, err := d.issueResetFor(t, a, member, link)
	require.NoError(t, err)
	renewed := sessionHash("renewed")
	_, err = d.superuser.Exec(ctx, `INSERT INTO sessions (token_hash, member_id, household_id, expires_at)
		VALUES ($1, $2, $3, now() - interval '1 second')`, renewed, member, a)
	require.NoError(t, err)

	commit := heldTx(t, func(ctx context.Context, fn func(ctx context.Context) error) error {
		return pgx.BeginFunc(ctx, d.superuser, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `UPDATE sessions SET last_used_at = now(), expires_at = now() + interval '30 days'
				WHERE token_hash = $1`, renewed); err != nil {
				return err
			}
			return fn(ctx)
		})
	}, func(context.Context) error { return nil })
	reset := inBackground(func() error { return d.redeem(t, a, member, link, "$argon2id$new") })
	waitsForALock(t, d, 1, "the reset waits for the renewal")
	require.NoError(t, commit())
	require.NoError(t, finished(t, reset))
	assert.Zero(t, d.sessionsOf(t, member), "the renewed session ended with the reset")
}
