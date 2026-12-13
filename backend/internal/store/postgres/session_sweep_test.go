package postgres

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The session sweep runs as the tables' owner, which is not a superuser and
// is bound by forced row-level security, and is called by the application
// role, as serve calls it. It deletes the expired sessions it can lock and
// passes over any another transaction holds, without waiting for them.

// sweepSessions runs one session sweep as the app does: the application
// role, an identity transaction, the repository. A sweep that waits for a
// lock fails within lock_timeout, so a regression shows as an error rather
// than a hang.
func (d tenancyDB) sweepSessions(t *testing.T) (int64, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var n int64
	err := NewIdentityTransactor(d.app).Do(ctx, func(ctx context.Context) error {
		tx, err := identityTx(ctx)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `SET LOCAL lock_timeout = '1s'`); err != nil {
			return err
		}
		n, err = NewSessionRepository().DeleteExpired(ctx)
		return err
	})
	return n, err
}

// sweepFixture is two households with sessions of every kind: household a
// has its owner, Sam, and Kim; household b has its owner. Each of the three
// has one expired session and one live one.
type sweepFixture struct {
	d                tenancyDB
	a, b             uuid.UUID
	sam, kim         uuid.UUID
	kimExpired       []byte
	expired, live    [][]byte
	expiredElsewhere [][]byte
}

func newSweepFixture(t *testing.T) sweepFixture {
	t.Helper()
	d := newTenancyDB(t)
	a, sam := d.household(t, "a@example.com")
	b, bOwner := d.household(t, "b@example.com")
	kim := d.addMember(t, a, "Kim", "yellow")
	f := sweepFixture{d: d, a: a, b: b, sam: sam, kim: kim, kimExpired: sessionHash("kim expired")}
	insert := func(hash []byte, hh, member uuid.UUID, expires string) {
		t.Helper()
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO sessions (token_hash, member_id, household_id, expires_at)
			VALUES ($1, $2, $3, now() + $4::interval)`, hash, member, hh, expires)
		require.NoError(t, err)
	}
	insert(f.kimExpired, a, kim, "-1 hour")
	samExpired, bExpired := sessionHash("sam expired"), sessionHash("b expired")
	insert(samExpired, a, sam, "-2 hours")
	insert(bExpired, b, bOwner, "-1 second")
	f.expired = [][]byte{f.kimExpired, samExpired, bExpired}
	f.expiredElsewhere = [][]byte{samExpired, bExpired}
	for _, s := range []struct {
		label      string
		hh, member uuid.UUID
		expires    string
	}{{"kim live", a, kim, "1 day"}, {"sam live", a, sam, "1 minute"}, {"b live", b, bOwner, "30 days"}} {
		h := sessionHash(s.label)
		insert(h, s.hh, s.member, s.expires)
		f.live = append(f.live, h)
	}
	return f
}

// present reports whether a session with the hash is stored, seen by the
// superuser.
func (f sweepFixture) present(t *testing.T, hash []byte) bool {
	t.Helper()
	return count(t, t.Context(), f.d.superuser, `SELECT count(*) FROM sessions WHERE token_hash = $1`, hash) == 1
}

func (f sweepFixture) requireLiveKept(t *testing.T) {
	t.Helper()
	for _, h := range f.live {
		assert.True(t, f.present(t, h), "a live session is never swept")
	}
}

// With nothing held, one sweep deletes every expired session of every
// household and no live one. This is what the owner's lock policy on
// sessions (sessions_sweep_lock) makes possible: without it the owner can
// see the expired sessions but lock none, and the sweep deletes nothing.
func TestTheSessionSweepDeletesEveryExpiredSession(t *testing.T) {
	t.Run("called as the app calls it", func(t *testing.T) {
		f := newSweepFixture(t)
		n, err := f.d.sweepSessions(t)
		require.NoError(t, err)
		assert.Equal(t, int64(len(f.expired)), n, "every expired session, of both households")
		for _, h := range f.expired {
			assert.False(t, f.present(t, h))
		}
		f.requireLiveKept(t)

		n, err = f.d.sweepSessions(t)
		require.NoError(t, err)
		assert.Zero(t, n, "nothing is left to sweep")
		f.requireLiveKept(t)
	})

	// The caller's transaction settings do not change what the sweep
	// deletes: scoped to household b, it still deletes a's expired sessions.
	t.Run("called in a household transaction", func(t *testing.T) {
		f := newSweepFixture(t)
		n, err := call[int64](t, f.d, f.b, `SELECT public.sweep_expired_sessions()`)
		require.NoError(t, err)
		assert.Equal(t, int64(len(f.expired)), n, "not only household b's")
		f.requireLiveKept(t)
	})
}

// errRolledBack ends a held transaction with a rollback.
var errRolledBack = errors.New("rolled back on purpose")

// A removal of Kim, done through the app's own path and left uncommitted,
// holds Kim's sessions, expired or not, until it ends. The sweep meanwhile
// returns at once: it deletes the other expired sessions and passes over
// Kim's, rather than waiting for a row the removal holds while holding
// others, which is how the two could deadlock. When the removal rolls back,
// Kim's expired session is still there, and the next sweep deletes it.
func TestTheSessionSweepPassesOverASessionARemovalHolds(t *testing.T) {
	f := newSweepFixture(t)
	removing := func(ctx context.Context) error {
		if err := NewTaskRepository().Lock(ctx); err != nil {
			return err
		}
		return NewMemberRepository().Delete(ctx, f.kim, f.sam, at)
	}
	rollingBack := func(ctx context.Context, fn func(ctx context.Context) error) error {
		err := f.d.householdTx(f.a)(ctx, func(ctx context.Context) error {
			if err := fn(ctx); err != nil {
				return err
			}
			return errRolledBack
		})
		if errors.Is(err, errRolledBack) {
			return nil
		}
		return err
	}
	end := heldTx(t, rollingBack, removing)

	n, err := f.d.sweepSessions(t)
	require.NoError(t, err, "the sweep does not wait for the sessions the removal holds")
	assert.Equal(t, int64(len(f.expiredElsewhere)), n, "the expired sessions no one holds")
	for _, h := range f.expiredElsewhere {
		assert.False(t, f.present(t, h))
	}
	assert.True(t, f.present(t, f.kimExpired), "Kim's expired session is the removal's, which has not ended")
	f.requireLiveKept(t)

	require.NoError(t, end())
	assert.Zero(t, count(t, t.Context(), f.d.superuser, `SELECT count(*) FROM members WHERE id = $1 AND deleted_at IS NOT NULL`, f.kim),
		"the removal rolled back")
	assert.True(t, f.present(t, f.kimExpired), "and left Kim's sessions")

	n, err = f.d.sweepSessions(t)
	require.NoError(t, err)
	assert.Equal(t, int64(1), n, "the next sweep deletes the session it passed over")
	assert.False(t, f.present(t, f.kimExpired))
	f.requireLiveKept(t)
}
