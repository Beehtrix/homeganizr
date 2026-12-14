package postgres

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/lookup"
	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/store/postgres/gen"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

// The repositories against a real PostgreSQL, as the application role.

var at = time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)

// inHousehold runs fn in a household transaction of hh.
func (d tenancyDB) inHousehold(t *testing.T, hh uuid.UUID, fn func(ctx context.Context) error) error {
	t.Helper()
	return NewTransactor(d.app).Do(tenant.With(t.Context(), hh), fn)
}

// inIdentity runs fn in an identity transaction that presents nothing.
func (d tenancyDB) inIdentity(t *testing.T, fn func(ctx context.Context) error) error {
	t.Helper()
	return NewIdentityTransactor(d.app).Do(t.Context(), fn)
}

// inIdentityPresenting runs fn in an identity transaction presenting what
// ctx presents (lookup.WithEmail, lookup.WithSession).
func (d tenancyDB) inIdentityPresenting(t *testing.T, ctx context.Context, fn func(ctx context.Context) error) error {
	t.Helper()
	return NewIdentityTransactor(d.app).Do(ctx, fn)
}

func TestHouseholdAndMemberRepositories(t *testing.T) {
	d := newTenancyDB(t)
	households, members := NewHouseholdRepository(), NewMemberRepository()
	a, b := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	memberID := uuid.Must(uuid.NewV7())

	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
		h, err := households.Create(ctx, "Europe/Paris", at)
		require.NoError(t, err)
		assert.Equal(t, a, h.ID, "the household takes the tenant's id")
		assert.Equal(t, "Europe/Paris", h.TimeZone)
		m, err := members.Create(ctx, store.NewMember{ID: memberID, Name: "Ada", Colour: "magenta", Language: "fr", Owner: true, CreatedAt: at})
		require.NoError(t, err)
		assert.Equal(t, a, m.HouseholdID)
		assert.True(t, m.Owner)
		return nil
	}))
	require.NoError(t, d.inHousehold(t, b, func(ctx context.Context) error {
		_, err := households.Create(ctx, "UTC", at)
		return err
	}))

	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
		h, err := households.Get(ctx)
		require.NoError(t, err)
		assert.Equal(t, a, h.ID)
		m, err := members.UpdatePreferences(ctx, memberID, store.MemberPreferences{Language: "es"}, at.Add(time.Minute))
		require.NoError(t, err)
		assert.Equal(t, "es", m.Language)
		got, err := members.Get(ctx, memberID)
		require.NoError(t, err)
		assert.Equal(t, "es", got.Language)
		return nil
	}))

	// From household b, a's member does not exist.
	require.NoError(t, d.inHousehold(t, b, func(ctx context.Context) error {
		_, err := members.Get(ctx, memberID)
		assert.ErrorIs(t, err, store.ErrNotFound)
		_, err = members.UpdatePreferences(ctx, memberID, store.MemberPreferences{Language: "en"}, at)
		assert.ErrorIs(t, err, store.ErrNotFound)
		h, err := households.Get(ctx)
		require.NoError(t, err)
		assert.Equal(t, b, h.ID)
		return nil
	}))

	// Outside a household transaction the repositories refuse to run.
	_, err := households.Get(t.Context())
	assert.ErrorIs(t, err, ErrNoTransaction)
	err = d.inIdentity(t, func(ctx context.Context) error {
		_, err := members.Get(ctx, memberID)
		return err
	})
	assert.ErrorIs(t, err, ErrNotHouseholdTransaction)
}

func TestCredentialRepository(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "seed@example.com")
	credentials := NewCredentialRepository()

	require.NoError(t, d.inIdentityPresenting(t, lookup.WithEmail(t.Context(), "seed@example.com"), func(ctx context.Context) error {
		c, err := credentials.FindByEmail(ctx, "seed@example.com")
		require.NoError(t, err)
		assert.Equal(t, member, c.MemberID)
		assert.Equal(t, hh, c.HouseholdID)
		_, err = credentials.FindByEmail(ctx, "nobody@example.com")
		assert.ErrorIs(t, err, store.ErrNotFound, "only the email presented is visible")
		return nil
	}))
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		_, err := credentials.FindByEmail(ctx, "seed@example.com")
		assert.ErrorIs(t, err, store.ErrNotFound, "an email that is not presented is not found")
		return nil
	}))

	other := uuid.Must(uuid.NewV7())
	err := d.inHousehold(t, hh, func(ctx context.Context) error {
		if _, err := NewMemberRepository().Create(ctx, store.NewMember{ID: other, Name: "Bea", Colour: "lime", Language: "en", CreatedAt: at}); err != nil {
			return err
		}
		return credentials.Create(ctx, store.Credential{MemberID: other, Email: "seed@example.com", PasswordHash: "$argon2id$x"}, at)
	})
	assert.ErrorIs(t, err, store.ErrEmailInUse)

	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		c, err := credentials.GetByMember(ctx, member)
		require.NoError(t, err)
		assert.Equal(t, "seed@example.com", c.Email)
		return nil
	}))

	// Another household does not see this member's credential.
	b, _ := d.household(t, "b@example.com")
	require.NoError(t, d.inHousehold(t, b, func(ctx context.Context) error {
		_, err := credentials.GetByMember(ctx, member)
		assert.ErrorIs(t, err, store.ErrNotFound)
		return nil
	}))

	// Each method refuses the other kind of transaction.
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		_, err := credentials.GetByMember(ctx, member)
		require.ErrorIs(t, err, ErrNotHouseholdTransaction)
		err = credentials.Create(ctx, store.Credential{MemberID: member, Email: "x@example.com", PasswordHash: "$argon2id$x"}, at)
		require.ErrorIs(t, err, ErrNotHouseholdTransaction)
		return nil
	}))
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		_, err := credentials.FindByEmail(ctx, "seed@example.com")
		require.ErrorIs(t, err, ErrNotIdentityTransaction)
		return nil
	}))
}


func TestSessionRepository(t *testing.T) {
	// The sweep goes by the database's clock, so this test's times are real.
	at := time.Now().UTC().Truncate(time.Microsecond)
	d := newTenancyDB(t)
	hh, member := d.household(t, "seed@example.com")
	sessions := NewSessionRepository()
	hash := make([]byte, 32)
	hash[0] = 1
	stale := make([]byte, 32)
	stale[0] = 2
	ended := make([]byte, 32)
	ended[0] = 3

	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		for _, s := range []struct {
			hash []byte
			ttl  time.Duration
		}{{hash, time.Hour}, {stale, -time.Minute}, {ended, time.Hour}} {
			require.NoError(t, sessions.Create(ctx, store.Session{TokenHash: s.hash, MemberID: member, CreatedAt: at, LastUsedAt: at, ExpiresAt: at.Add(s.ttl)}))
		}
		return nil
	}))

	require.NoError(t, d.inIdentityPresenting(t, lookup.WithSession(t.Context(), hash), func(ctx context.Context) error {
		s, err := sessions.Get(ctx, hash)
		require.NoError(t, err)
		assert.Equal(t, member, s.MemberID)
		assert.Equal(t, hh, s.HouseholdID)
		assert.True(t, s.ExpiresAt.Equal(at.Add(time.Hour)))

		_, err = sessions.Get(ctx, stale)
		require.ErrorIs(t, err, store.ErrNotFound, "a session that is not presented is not visible")

		require.NoError(t, sessions.Touch(ctx, hash, at.Add(time.Minute), at.Add(2*time.Hour), auth.SessionMaxLife))
		s, err = sessions.Get(ctx, hash)
		require.NoError(t, err)
		assert.True(t, s.LastUsedAt.Equal(at.Add(time.Minute)))
		assert.True(t, s.ExpiresAt.Equal(at.Add(2*time.Hour)))
		require.ErrorIs(t, sessions.Touch(ctx, stale, at, at, auth.SessionMaxLife), store.ErrNotFound)
		return nil
	}))

	// The sweep deletes expired sessions it cannot see, and only those.
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		n, err := sessions.DeleteExpired(ctx)
		require.NoError(t, err)
		assert.Equal(t, int64(1), n)
		n, err = sessions.DeleteExpired(ctx)
		require.NoError(t, err)
		assert.Zero(t, n, "called again, it finds nothing more")
		return nil
	}))
	assert.Zero(t, count(t, t.Context(), d.superuser, `SELECT count(*) FROM sessions WHERE token_hash = $1`, stale))
	assert.Equal(t, 2, count(t, t.Context(), d.superuser, `SELECT count(*) FROM sessions`), "the live sessions are kept")

	// A device signs out through its household.
	b, _ := d.household(t, "b@example.com")
	require.NoError(t, d.inHousehold(t, b, func(ctx context.Context) error {
		gone, err := sessions.End(ctx, ended)
		require.NoError(t, err)
		assert.False(t, gone, "another household cannot end it")
		return nil
	}))
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		gone, err := sessions.End(ctx, ended)
		require.NoError(t, err)
		assert.True(t, gone)
		return nil
	}))

	require.NoError(t, d.inIdentityPresenting(t, lookup.WithSession(t.Context(), hash), func(ctx context.Context) error {
		deleted, err := sessions.Delete(ctx, hash)
		require.NoError(t, err)
		assert.True(t, deleted)
		deleted, err = sessions.Delete(ctx, hash)
		require.NoError(t, err)
		assert.False(t, deleted)
		return nil
	}))

	// Each method refuses the other kind of transaction.
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		require.ErrorIs(t, sessions.Create(ctx, store.Session{TokenHash: hash, MemberID: member, ExpiresAt: at}), ErrNotHouseholdTransaction)
		_, err := sessions.End(ctx, hash)
		require.ErrorIs(t, err, ErrNotHouseholdTransaction)
		return nil
	}))
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		_, err := sessions.Get(ctx, hash)
		require.ErrorIs(t, err, ErrNotIdentityTransaction)
		require.ErrorIs(t, sessions.Touch(ctx, hash, at, at, auth.SessionMaxLife), ErrNotIdentityTransaction)
		_, err = sessions.Delete(ctx, hash)
		require.ErrorIs(t, err, ErrNotIdentityTransaction)
		_, err = sessions.DeleteExpired(ctx)
		require.ErrorIs(t, err, ErrNotIdentityTransaction)
		return nil
	}))
}

func TestThrottleRepository(t *testing.T) {
	d := newTenancyDB(t)
	throttles := NewThrottleRepository()
	key := make([]byte, 32)
	key[0] = 7
	other := make([]byte, 32)
	other[0] = 8
	until := at.Add(time.Minute)

	// A key without a row is not found, and a fresh row disappears with a
	// transaction that rolls back.
	boom := errors.New("boom")
	require.ErrorIs(t, d.inIdentity(t, func(ctx context.Context) error {
		_, err := throttles.Lock(ctx, key)
		require.ErrorIs(t, err, store.ErrNotFound)
		th, created, err := throttles.Create(ctx, key, false)
		require.NoError(t, err)
		assert.True(t, created)
		assert.Zero(t, th.Failures, "a fresh throttle")
		return boom
	}), boom)
	assert.Zero(t, count(t, t.Context(), d.superuser, `SELECT count(*) FROM sign_in_throttles`))

	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		th, created, err := throttles.Create(ctx, key, false)
		require.NoError(t, err)
		assert.True(t, created)
		assert.Nil(t, th.BlockedUntil)
		th.Failures, th.Level, th.BlockedUntil, th.LastFailureAt, th.CountingSince = 3, 1, &until, &at, &at
		return throttles.Save(ctx, th, at)
	}))
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		_, created, err := throttles.Create(ctx, key, false)
		require.NoError(t, err)
		assert.False(t, created, "it existed: taken, not made")

		found, err := throttles.Peek(ctx, [][]byte{other, key})
		require.NoError(t, err)
		require.Len(t, found, 1, "only the key with a row")
		assert.Equal(t, key, found[0].Key)
		require.NotNil(t, found[0].BlockedUntil)
		assert.True(t, found[0].BlockedUntil.Equal(until))
		n, err := throttles.Count(ctx)
		require.NoError(t, err)
		assert.Equal(t, int64(1), n)

		th, err := throttles.Lock(ctx, key)
		require.NoError(t, err)
		assert.Equal(t, 3, th.Failures)
		assert.Equal(t, 1, th.Level)
		require.NotNil(t, th.BlockedUntil)
		assert.True(t, th.BlockedUntil.Equal(until))
		require.NotNil(t, th.CountingSince)
		assert.True(t, th.CountingSince.Equal(at))
		return nil
	}))
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		n, err := throttles.DeleteStale(ctx, at.Add(time.Second), at.Add(30*time.Second), 10)
		require.NoError(t, err)
		assert.Zero(t, n, "still paused: kept")
		n, err = throttles.DeleteStale(ctx, at, at.Add(2*time.Minute), 10)
		require.NoError(t, err)
		assert.Zero(t, n, "touched since: kept")
		n, err = throttles.DeleteStale(ctx, at.Add(time.Second), at.Add(2*time.Minute), 10)
		require.NoError(t, err)
		assert.Equal(t, int64(1), n)
		return nil
	}))

	// At most limit rows at a time.
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		for i := range 5 {
			k := make([]byte, 32)
			k[0], k[1] = 9, byte(i)
			th, _, err := throttles.Create(ctx, k, false)
			require.NoError(t, err)
			require.NoError(t, throttles.Save(ctx, th, at))
		}
		n, err := throttles.DeleteStale(ctx, at.Add(time.Second), at.Add(time.Second), 2)
		require.NoError(t, err)
		assert.Equal(t, int64(2), n)
		return nil
	}))
	assert.Equal(t, 3, count(t, t.Context(), d.superuser, `SELECT count(*) FROM sign_in_throttles`))

	require.NoError(t, d.inHousehold(t, uuid.Must(uuid.NewV7()), func(ctx context.Context) error {
		_, err := throttles.Lock(ctx, key)
		require.ErrorIs(t, err, ErrNotIdentityTransaction)
		return nil
	}))
}

// The sweep never waits for a row a sign-in holds, so the two cannot
// deadlock. A sign-in locks its keys one after the other; a sweep that
// locked a stale key the sign-in is about to take, and then waited for one
// it holds, would deadlock it (as the sweep's plain DELETE did).
func TestTheSweepPassesOverWhatASignInHolds(t *testing.T) {
	d := newTenancyDB(t)
	throttles := NewThrottleRepository()
	held, next := make([]byte, 32), make([]byte, 32)
	held[0], next[0] = 1, 2
	// Two stale rows: untouched for two hours, not paused.
	for _, k := range [][]byte{held, next} {
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO sign_in_throttles (key, failures, updated_at) VALUES ($1, 1, $2)`, k, at.Add(-2*time.Hour))
		require.NoError(t, err)
	}

	locked := make(chan struct{})
	swept := make(chan struct{})
	signIn := make(chan error, 1)
	go func() {
		signIn <- NewIdentityTransactor(d.app).Do(t.Context(), func(ctx context.Context) error {
			if _, err := throttles.Lock(ctx, held); err != nil {
				return err
			}
			close(locked)
			select {
			case <-swept:
			case <-time.After(5 * time.Second):
				return errors.New("the sweep waited for the sign-in's lock")
			}
			// The key the sweep deleted meanwhile: gone, so the sign-in
			// creates it again, without waiting for anyone.
			_, err := throttles.Lock(ctx, next)
			if !errors.Is(err, store.ErrNotFound) {
				return fmt.Errorf("lock the next key: %w", err)
			}
			_, _, err = throttles.Create(ctx, next, false)
			return err
		})
	}()
	<-locked
	var n int64
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		var err error
		n, err = throttles.DeleteStale(ctx, at, at, 100)
		return err
	}), "the sweep finishes while the sign-in holds its row")
	close(swept)
	assert.Equal(t, int64(1), n, "the held row is passed over, the other deleted")
	require.NoError(t, <-signIn)
	assert.Equal(t, 2, count(t, t.Context(), d.superuser, `SELECT count(*) FROM sign_in_throttles`), "the held row, and the one the sign-in made again")
}

func TestRateLimitRepository(t *testing.T) {
	d := newTenancyDB(t)
	limits := NewRateLimitRepository()
	key := make([]byte, 32)
	key[0] = 9

	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		for i := 1; i <= 3; i++ {
			w, err := limits.Hit(ctx, key, "agent_tokens", false, at.Add(time.Duration(i)*time.Minute), time.Hour)
			require.NoError(t, err)
			assert.Equal(t, i, w.Hits)
			assert.True(t, w.Start.Equal(at.Add(time.Minute)), "the window starts at the first hit")
		}
		w, err := limits.Hit(ctx, key, "agent_tokens", false, at.Add(61*time.Minute), time.Hour)
		require.NoError(t, err)
		assert.Equal(t, 1, w.Hits, "a new window")
		assert.True(t, w.Start.Equal(at.Add(61*time.Minute)))

		n, err := limits.CountByNamespace(ctx)
		require.NoError(t, err)
		assert.Equal(t, map[string]int64{"agent_tokens": 1}, n)

		// HitExisting counts only for a key with a row.
		w, err = limits.HitExisting(ctx, key, at.Add(62*time.Minute), time.Hour)
		require.NoError(t, err)
		assert.Equal(t, 2, w.Hits)
		assert.False(t, w.Created)
		missing := make([]byte, 32)
		_, err = limits.HitExisting(ctx, missing, at, time.Hour)
		require.ErrorIs(t, err, store.ErrNotFound)
		w, err = limits.Hit(ctx, missing, "agent_tokens", false, at, time.Hour)
		require.NoError(t, err)
		assert.True(t, w.Created, "Hit made the row")

		// GiveBack takes one hit back from the window it was counted in, and
		// never from a later window, nor below zero.
		start := w.Start
		require.NoError(t, limits.GiveBack(ctx, missing, start))
		w, err = limits.Hit(ctx, missing, "agent_tokens", false, at.Add(time.Minute), time.Hour)
		require.NoError(t, err)
		assert.Equal(t, 1, w.Hits, "the hit given back no longer counts")
		require.NoError(t, limits.GiveBack(ctx, missing, start.Add(-time.Hour)))
		unknown := make([]byte, 32)
		unknown[0] = 7
		require.NoError(t, limits.GiveBack(ctx, unknown, start))
		w, err = limits.Hit(ctx, missing, "agent_tokens", false, at.Add(2*time.Minute), time.Hour)
		require.NoError(t, err)
		assert.Equal(t, 2, w.Hits, "another window's give-back takes nothing")
		for range 3 {
			require.NoError(t, limits.GiveBack(ctx, missing, start), "never below zero (the table refuses it)")
		}

		gone, err := sweepNamespaces(ctx, limits, at.Add(3*time.Hour), 100)
		require.NoError(t, err)
		assert.Equal(t, int64(2), gone)
		return nil
	}))

	// At most limit rows at a time.
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		for i := range 5 {
			k := make([]byte, 32)
			k[0], k[1] = 8, byte(i)
			_, err := limits.Hit(ctx, k, "agent_tokens", false, at, time.Hour)
			require.NoError(t, err)
		}
		n, err := limits.DeleteStale(ctx, "agent_tokens", at.Add(2*time.Hour), 2)
		require.NoError(t, err)
		assert.Equal(t, int64(2), n)
		return nil
	}))
	assert.Equal(t, 3, count(t, t.Context(), d.superuser, `SELECT count(*) FROM rate_limits`))
}

// A counter belongs to the namespace of the flow that made it, the count
// groups by namespace in one query, rows made before namespaces existed are
// under the empty one, and the application role cannot move a row.
func TestRateLimitNamespaces(t *testing.T) {
	d := newTenancyDB(t)
	limits := NewRateLimitRepository()
	key := func(a, b byte) []byte {
		k := make([]byte, 32)
		k[0], k[1] = a, b
		return k
	}
	_, err := d.superuser.Exec(t.Context(), `INSERT INTO rate_limits (key, window_start, hits) VALUES ($1, $2, 1)`, key(7, 0), at)
	require.NoError(t, err)
	var old string
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT namespace FROM rate_limits`).Scan(&old))
	assert.Empty(t, old, "a row made without one is in none")

	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		for i := range 3 {
			_, err := limits.Hit(ctx, key(1, byte(i)), "agent_tokens", false, at, time.Hour)
			require.NoError(t, err)
		}
		_, err := limits.Hit(ctx, key(2, 0), "invites", false, at, time.Hour)
		require.NoError(t, err)
		// A row keeps the namespace it was made under, whoever hits it next.
		_, err = limits.Hit(ctx, key(2, 0), "agent_tokens", false, at, time.Hour)
		require.NoError(t, err)
		_, err = limits.HitExisting(ctx, key(2, 0), at, time.Hour)
		require.NoError(t, err)

		n, err := limits.CountByNamespace(ctx)
		require.NoError(t, err)
		assert.Equal(t, map[string]int64{"": 1, "agent_tokens": 3, "invites": 1}, n)
		return nil
	}))

	_, err = d.app.Exec(t.Context(), `UPDATE rate_limits SET namespace = 'invites'`)
	require.Error(t, err, "the application role may update window_start and hits only")
}

// The sweep of the creation counters never waits for a row a household
// creation holds: it passes over it and deletes the others.
func TestTheRateLimitSweepPassesOverWhatACreationHolds(t *testing.T) {
	d := newTenancyDB(t)
	limits := NewRateLimitRepository()
	held, other := make([]byte, 32), make([]byte, 32)
	held[0], other[0] = 1, 2
	for _, k := range [][]byte{held, other} {
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO rate_limits (key, window_start, hits, ends_at) VALUES ($1, $2, 1, $3)`, k, at.Add(-2*time.Hour), at.Add(-time.Hour))
		require.NoError(t, err)
	}

	locked, swept := make(chan struct{}), make(chan struct{})
	creation := make(chan error, 1)
	go func() {
		creation <- NewIdentityTransactor(d.app).Do(t.Context(), func(ctx context.Context) error {
			if _, err := limits.HitExisting(ctx, held, at.Add(-2*time.Hour), time.Hour); err != nil {
				return err
			}
			close(locked)
			select {
			case <-swept:
				return nil
			case <-time.After(5 * time.Second):
				return errors.New("the sweep waited for the creation's lock")
			}
		})
	}()
	<-locked
	var n int64
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		var err error
		n, err = sweepNamespaces(ctx, limits, at, 100)
		return err
	}), "the sweep finishes while the creation holds its row")
	close(swept)
	assert.Equal(t, int64(1), n, "the held row is passed over, the other deleted")
	require.NoError(t, <-creation)
	assert.Equal(t, 1, count(t, t.Context(), d.superuser, `SELECT count(*) FROM rate_limits`))
}

// The sweep deletes a counter at the end of its own window, so a counter
// with a window of a day lives the day while one of an hour goes after its
// hour, in whichever namespace it is. A counter without an end is a separate
// sweep.
func TestTheRateLimitSweepUsesEachCountersOwnEnd(t *testing.T) {
	d := newTenancyDB(t)
	limits := NewRateLimitRepository()
	key := func(n byte) []byte { k := make([]byte, 32); k[0] = n; return k }
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		_, err := limits.Hit(ctx, key(1), "invites", true, at, 24*time.Hour)
		require.NoError(t, err)
		_, err = limits.Hit(ctx, key(2), "invites", true, at, time.Hour)
		require.NoError(t, err)
		_, err = limits.Hit(ctx, key(3), "agent_tokens", false, at, time.Hour)
		require.NoError(t, err)
		_, err = limits.Hit(ctx, key(4), "agent_tokens", false, at, 3*time.Hour)
		return err
	}))
	_, err := d.superuser.Exec(t.Context(), `INSERT INTO rate_limits (key, window_start, hits) VALUES ($1, $2, 1)`, key(5), at)
	require.NoError(t, err)

	sweep := func(now time.Time) int64 {
		var n int64
		require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
			var err error
			n, err = sweepNamespaces(ctx, limits, now, 100)
			return err
		}))
		return n
	}
	assert.Equal(t, int64(0), sweep(at.Add(30*time.Minute)), "nothing is over yet")
	assert.Equal(t, int64(2), sweep(at.Add(2*time.Hour)), "the hour's counters of both namespaces go")
	assert.Equal(t, int64(0), sweep(at.Add(2*time.Hour+time.Minute)), "a counter with a longer window stays")
	assert.Equal(t, int64(1), sweep(at.Add(4*time.Hour)), "the three-hour counter goes at its own end")
	assert.Equal(t, int64(0), sweep(at.Add(23*time.Hour)), "the day's counter lives its whole window")
	assert.Equal(t, int64(1), sweep(at.Add(25*time.Hour)), "and goes when it is over")
	assert.Equal(t, 1, count(t, t.Context(), d.superuser, `SELECT count(*) FROM rate_limits`), "the counter without an end is left to its own sweep")

	var n int64
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		var err error
		n, err = limits.DeleteStaleWithoutEnd(ctx, at.Add(-time.Hour), 100)
		require.NoError(t, err)
		assert.Equal(t, int64(0), n, "its window did not start before before")
		n, err = limits.DeleteStaleWithoutEnd(ctx, at.Add(time.Hour), 100)
		return err
	}))
	assert.Equal(t, int64(1), n)
	assert.Equal(t, 0, count(t, t.Context(), d.superuser, `SELECT count(*) FROM rate_limits`))
}

// sweepNamespaces deletes what is over in every namespace, as the service's
// sweep does, up to limit rows in each.
func sweepNamespaces(ctx context.Context, limits *RateLimitRepository, now time.Time, limit int) (int64, error) {
	namespaces, err := limits.EndNamespaces(ctx)
	if err != nil {
		return 0, err
	}
	var total int64
	for _, namespace := range namespaces {
		n, err := limits.DeleteStale(ctx, namespace, now, limit)
		if err != nil {
			return total, err
		}
		total += n
	}
	return total, nil
}

// sqlRecorder is a gen.DBTX that keeps the statement a generated query sends
// and runs nothing.
type sqlRecorder struct {
	sql  string
	args []any
}

func (r *sqlRecorder) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	r.sql, r.args = sql, args
	return pgconn.CommandTag{}, nil
}

func (r *sqlRecorder) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	r.sql, r.args = sql, args
	return nil, errors.New("not run")
}

func (r *sqlRecorder) QueryRow(context.Context, string, ...any) pgx.Row { return nil }

// The sweep of a flow reads the head of the index on the end and never the
// whole table, with the planner's own settings: on a table of many rows in
// several flows, after one flow's finished rows are gone (its statistics are
// those of before), the plan of the generated statement names the index and
// no sequential scan. Without the order on the end the planner chooses a
// sequential scan, which reads the whole table when nothing is over.
func TestTheRateLimitSweepReadsTheIndexOnTheEnd(t *testing.T) {
	d := newTenancyDB(t)
	ctx := t.Context()
	_, err := d.superuser.Exec(ctx, `INSERT INTO rate_limits (key, namespace, window_start, hits, ends_at)
		SELECT decode(lpad(to_hex(i), 64, '0'), 'hex'), 'ns' || (i % 5), now() - interval '1 hour', 1,
			now() + ((i::bigint * 7919) % 20000 - 10000) * interval '1 minute'
		FROM generate_series(1, 300000) i`)
	require.NoError(t, err)
	_, err = d.superuser.Exec(ctx, `ANALYZE rate_limits`)
	require.NoError(t, err)
	// One flow's finished rows are swept; the statistics stay as they were.
	_, err = d.superuser.Exec(ctx, `DELETE FROM rate_limits WHERE namespace = 'ns0' AND ends_at <= now()`)
	require.NoError(t, err)

	explain := func(rec *sqlRecorder) string {
		rows, err := d.superuser.Query(ctx, "EXPLAIN "+rec.sql, rec.args...)
		require.NoError(t, err)
		defer rows.Close()
		var out strings.Builder
		for rows.Next() {
			var line string
			require.NoError(t, rows.Scan(&line))
			out.WriteString(line + "\n")
		}
		require.NoError(t, rows.Err())
		return out.String()
	}
	now := time.Now()
	rec := &sqlRecorder{}
	_, err = gen.New(rec).DeleteStaleRateLimits(ctx, gen.DeleteStaleRateLimitsParams{Namespace: "ns0", Now: &now, MaxRows: 1000})
	require.NoError(t, err)
	p := explain(rec)
	t.Log(p)
	assert.Contains(t, p, "rate_limits_evict_idx")
	assert.NotContains(t, p, "Seq Scan", "a flow with nothing over must not read the table")
	assert.NotContains(t, p, "rate_limits_window_start_idx")

	rec = &sqlRecorder{}
	_, err = gen.New(rec).ListRateLimitEndNamespaces(ctx)
	require.Error(t, err, "the recorder runs no query")
	p = explain(rec)
	t.Log(p)
	assert.Contains(t, p, "rate_limits_evict_idx")
	assert.NotContains(t, p, "Seq Scan")
}
