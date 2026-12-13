package postgres

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Eviction at the store level, as the application role, over rows the
// bootstrap superuser writes with exactly the columns a case needs.

func evictKey(kind, n byte) []byte {
	k := make([]byte, 32)
	k[0], k[1] = kind, n
	return k
}

// throttleSeed describes a sign_in_throttles row to seed.
type throttleSeed struct {
	key       []byte
	protected bool
	updated   time.Time
	blocked   *time.Time
}

func seedThrottles(t *testing.T, d tenancyDB, seeds ...throttleSeed) {
	t.Helper()
	for _, s := range seeds {
		_, err := d.superuser.Exec(t.Context(),
			`INSERT INTO sign_in_throttles (key, protected, updated_at, blocked_until) VALUES ($1, $2, $3, $4)`,
			s.key, s.protected, s.updated, s.blocked)
		require.NoError(t, err)
	}
}

func remainingKeys(t *testing.T, d tenancyDB, table string) map[string]bool {
	t.Helper()
	rows, err := d.superuser.Query(t.Context(), "SELECT key FROM "+table)
	require.NoError(t, err)
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var k []byte
		require.NoError(t, rows.Scan(&k))
		out[string(k)] = true
	}
	require.NoError(t, rows.Err())
	return out
}

func ptr(t time.Time) *time.Time { return &t }

// The throttles that count nothing any more go first, then the oldest live
// counts, then a pause that has lapsed, then the live pauses, the one that
// ends soonest first; a protected row is never taken, nor a row of keep, and
// no more than the limit.
func TestThrottleEvictionOrder(t *testing.T) {
	d := newTenancyDB(t)
	throttles := NewThrottleRepository()
	oldest, older, newer := evictKey(1, 1), evictKey(1, 2), evictKey(1, 3)
	lapsed, soon, late := evictKey(2, 1), evictKey(2, 2), evictKey(2, 3)
	member, memberPaused := evictKey(3, 1), evictKey(3, 2)
	seedThrottles(t, d,
		throttleSeed{key: member, protected: true, updated: at.Add(-10 * time.Hour)},
		throttleSeed{key: memberPaused, protected: true, updated: at.Add(-10 * time.Hour), blocked: ptr(at.Add(-time.Hour))},
		throttleSeed{key: newer, updated: at.Add(-time.Hour)},
		throttleSeed{key: oldest, updated: at.Add(-3 * time.Hour)},
		throttleSeed{key: older, updated: at.Add(-2 * time.Hour)},
		throttleSeed{key: late, updated: at, blocked: ptr(at.Add(10 * time.Minute))},
		throttleSeed{key: lapsed, updated: at.Add(-5 * time.Hour), blocked: ptr(at.Add(-4 * time.Hour))},
		throttleSeed{key: soon, updated: at, blocked: ptr(at.Add(2 * time.Minute))},
	)
	evict := func(keep [][]byte, limit int) int64 {
		var n int64
		require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
			var err error
			n, err = throttles.Evict(ctx, keep, limit)
			return err
		}))
		return n
	}
	gone := func(keys ...[]byte) {
		t.Helper()
		left := remainingKeys(t, d, "sign_in_throttles")
		for _, k := range keys {
			assert.False(t, left[string(k)], "evicted: %x", k[:2])
		}
	}
	kept := func(keys ...[]byte) {
		t.Helper()
		left := remainingKeys(t, d, "sign_in_throttles")
		for _, k := range keys {
			assert.True(t, left[string(k)], "kept: %x", k[:2])
		}
	}

	assert.EqualValues(t, 0, evict(nil, 0), "none asked for")
	assert.EqualValues(t, 2, evict([][]byte{oldest}, 2), "at most the limit, never a key of keep")
	gone(older, newer)
	kept(oldest, lapsed, soon, late, member, memberPaused)
	assert.EqualValues(t, 1, evict(nil, 1), "what counts nothing, before any pause")
	gone(oldest)
	kept(lapsed, soon, late)
	assert.EqualValues(t, 2, evict([][]byte{soon}, 2), "a lapsed pause, then the live pause ending soonest that is not kept")
	gone(lapsed, late)
	kept(soon, member, memberPaused)
	assert.EqualValues(t, 1, evict(nil, 10), "fewer than asked for: only what could be taken")
	gone(soon)
	assert.EqualValues(t, 0, evict(nil, 10), "a protected row is never taken, paused or not")
	kept(member, memberPaused)
}

// A throttle another transaction holds is passed over, without waiting.
func TestThrottleEvictionPassesOverALockedRowWithoutWaiting(t *testing.T) {
	d := newTenancyDB(t)
	throttles := NewThrottleRepository()
	held, free := evictKey(1, 1), evictKey(1, 2)
	seedThrottles(t, d,
		throttleSeed{key: held, updated: at.Add(-3 * time.Hour)},
		throttleSeed{key: free, updated: at.Add(-time.Hour)},
		throttleSeed{key: evictKey(2, 1), updated: at, blocked: ptr(at.Add(time.Minute))},
	)
	tx, err := d.superuser.Begin(t.Context())
	require.NoError(t, err)
	defer func() { _ = tx.Rollback(t.Context()) }()
	_, err = tx.Exec(t.Context(), `SELECT 1 FROM sign_in_throttles WHERE key = $1 FOR UPDATE`, held)
	require.NoError(t, err)

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	started := time.Now()
	var n int64
	require.NoError(t, NewIdentityTransactor(d.app).Do(ctx, func(ctx context.Context) error {
		var err error
		n, err = throttles.Evict(ctx, nil, 2)
		return err
	}))
	assert.EqualValues(t, 2, n, "the held row is passed over: the next two go")
	assert.Less(t, time.Since(started), 2*time.Second, "nothing was waited for")
	left := remainingKeys(t, d, "sign_in_throttles")
	assert.True(t, left[string(held)])
	assert.False(t, left[string(free)])
}

// The ceiling counts every throttle, protected or not; Create and Save write
// whether a row is protected.
func TestThrottleProtectionIsStored(t *testing.T) {
	d := newTenancyDB(t)
	throttles := NewThrottleRepository()
	member, other := evictKey(1, 1), evictKey(1, 2)
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		m, created, err := throttles.Create(ctx, member, true)
		require.NoError(t, err)
		assert.True(t, created)
		assert.True(t, m.Protected)
		o, _, err := throttles.Create(ctx, other, false)
		require.NoError(t, err)
		assert.False(t, o.Protected)
		n, err := throttles.Count(ctx)
		require.NoError(t, err)
		assert.EqualValues(t, 2, n, "the member's row counts like any other")

		// A row made unprotected is promoted by a save, and demoted by
		// another.
		o.Protected = true
		require.NoError(t, throttles.Save(ctx, o, at))
		locked, err := throttles.Lock(ctx, other)
		require.NoError(t, err)
		assert.True(t, locked.Protected)
		n, err = throttles.Count(ctx)
		require.NoError(t, err)
		assert.EqualValues(t, 2, n)
		locked.Protected = false
		require.NoError(t, throttles.Save(ctx, locked, at))
		n, err = throttles.Count(ctx)
		require.NoError(t, err)
		assert.EqualValues(t, 2, n)

		// A key that has a row keeps its own.
		again, created, err := throttles.Create(ctx, member, false)
		require.NoError(t, err)
		assert.False(t, created)
		assert.True(t, again.Protected)
		return nil
	}))
}

// rateSeed describes a rate_limits row to seed.
type rateSeed struct {
	key       []byte
	namespace string
	protected bool
	// started is when the window started (at when zero), ends when it ends.
	started time.Time
	ends    *time.Time
}

func seedRates(t *testing.T, d tenancyDB, seeds ...rateSeed) {
	t.Helper()
	for _, s := range seeds {
		if s.started.IsZero() {
			s.started = at
		}
		_, err := d.superuser.Exec(t.Context(),
			`INSERT INTO rate_limits (key, namespace, protected, window_start, hits, ends_at) VALUES ($1, $2, $3, $4, 1, $5)`,
			s.key, s.namespace, s.protected, s.started, s.ends)
		require.NoError(t, err)
	}
}

// A flow's counters whose window is over go first, the one that ended first
// first; then the live ones by when their window started, the oldest first,
// so that a cooldown of a minute that just started is the last to go, though
// it ends before any count of an hour. A protected counter goes only in the
// first step, when its window is over; a live one never. A counter
// without an end (written by the previous version), another flow's counter,
// a counter of keep and a counter another transaction holds are never taken,
// and no more than the limit.
func TestRateLimitEvictionOrder(t *testing.T) {
	d := newTenancyDB(t)
	limits := NewRateLimitRepository()
	over1, over2 := evictKey(1, 1), evictKey(1, 2)
	hourOld, hourNew, cooldown := evictKey(1, 3), evictKey(1, 4), evictKey(1, 5)
	protected, noEnd, elsewhere, own := evictKey(2, 1), evictKey(2, 2), evictKey(2, 3), evictKey(2, 4)
	protectedOver := evictKey(2, 5)
	seedRates(t, d,
		rateSeed{key: cooldown, namespace: "agent_tokens", started: at.Add(-5 * time.Second), ends: ptr(at.Add(55 * time.Second))},
		rateSeed{key: hourNew, namespace: "agent_tokens", started: at.Add(-10 * time.Minute), ends: ptr(at.Add(50 * time.Minute))},
		rateSeed{key: over2, namespace: "agent_tokens", started: at.Add(-2 * time.Hour), ends: ptr(at.Add(-time.Hour))},
		rateSeed{key: hourOld, namespace: "agent_tokens", started: at.Add(-50 * time.Minute), ends: ptr(at.Add(10 * time.Minute))},
		rateSeed{key: over1, namespace: "agent_tokens", started: at.Add(-4 * time.Hour), ends: ptr(at.Add(-3 * time.Hour))},
		rateSeed{key: protected, namespace: "agent_tokens", protected: true, started: at.Add(-24 * time.Hour), ends: ptr(at.Add(23 * time.Hour))},
		rateSeed{key: protectedOver, namespace: "agent_tokens", protected: true, started: at.Add(-5 * time.Hour), ends: ptr(at.Add(-4 * time.Hour))},
		rateSeed{key: noEnd, namespace: "agent_tokens", started: at.Add(-24 * time.Hour)},
		rateSeed{key: elsewhere, namespace: "invites", started: at.Add(-24 * time.Hour), ends: ptr(at.Add(-23 * time.Hour))},
		rateSeed{key: own, namespace: "agent_tokens", started: at.Add(-48 * time.Hour), ends: ptr(at.Add(-47 * time.Hour))},
	)
	evict := func(namespace string, keep [][]byte, limit int) int64 {
		var n int64
		require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
			var err error
			n, err = limits.Evict(ctx, namespace, keep, at, limit)
			return err
		}))
		return n
	}
	left := func() map[string]bool { return remainingKeys(t, d, "rate_limits") }

	assert.EqualValues(t, 0, evict("agent_tokens", nil, 0))
	assert.EqualValues(t, 1, evict("agent_tokens", [][]byte{own}, 1), "a window that is over, the one that ended first, not the keep key's: a protected one too, it counts nothing")
	assert.False(t, left()[string(protectedOver)])
	assert.True(t, left()[string(over1)])
	assert.True(t, left()[string(own)])
	assert.EqualValues(t, 1, evict("agent_tokens", [][]byte{own}, 1))
	assert.False(t, left()[string(over1)])
	assert.EqualValues(t, 1, evict("agent_tokens", [][]byte{own}, 1))
	assert.False(t, left()[string(over2)])
	assert.EqualValues(t, 1, evict("agent_tokens", [][]byte{own}, 1), "then the live count that started first")
	assert.False(t, left()[string(hourOld)])
	assert.EqualValues(t, 1, evict("agent_tokens", [][]byte{own}, 1))
	assert.False(t, left()[string(hourNew)])
	assert.True(t, left()[string(cooldown)], "the cooldown that started seconds ago is the last live counter to go, though it ends first")
	assert.EqualValues(t, 1, evict("agent_tokens", [][]byte{own}, 5), "fewer than asked for")
	assert.False(t, left()[string(cooldown)])
	assert.EqualValues(t, 1, evict("agent_tokens", nil, 5), "the keep key, once it is not kept")
	assert.EqualValues(t, 0, evict("agent_tokens", nil, 5), "no live protected counter, none without an end")
	for _, k := range [][]byte{protected, noEnd, elsewhere} {
		assert.True(t, left()[string(k)], "kept: %x", k[:2])
	}
	assert.EqualValues(t, 1, evict("invites", nil, 5), "another flow's counters go for that flow only")
}

func TestRateLimitEvictionPassesOverALockedRowWithoutWaiting(t *testing.T) {
	d := newTenancyDB(t)
	limits := NewRateLimitRepository()
	held, free := evictKey(1, 1), evictKey(1, 2)
	seedRates(t, d,
		rateSeed{key: held, namespace: "invites", ends: ptr(at.Add(-time.Hour))},
		rateSeed{key: free, namespace: "invites", ends: ptr(at)},
	)
	tx, err := d.superuser.Begin(t.Context())
	require.NoError(t, err)
	defer func() { _ = tx.Rollback(t.Context()) }()
	_, err = tx.Exec(t.Context(), `SELECT 1 FROM rate_limits WHERE key = $1 FOR UPDATE`, held)
	require.NoError(t, err)

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	started := time.Now()
	var n int64
	require.NoError(t, NewIdentityTransactor(d.app).Do(ctx, func(ctx context.Context) error {
		var err error
		n, err = limits.Evict(ctx, "invites", nil, at, 2)
		return err
	}))
	assert.EqualValues(t, 1, n)
	assert.Less(t, time.Since(started), 2*time.Second, "nothing was waited for")
	assert.True(t, remainingKeys(t, d, "rate_limits")[string(held)])
}

// A hit writes the counter's protection and the end of its window when it
// makes the row and when the window restarts, and leaves both alone for a hit
// within the window; the count at the ceiling includes protected rows.
func TestRateLimitHitWritesProtectionAndTheEndOfTheWindow(t *testing.T) {
	d := newTenancyDB(t)
	limits := NewRateLimitRepository()
	member, other := evictKey(1, 1), evictKey(1, 2)
	ends := func(key []byte) *time.Time {
		var e *time.Time
		require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT ends_at FROM rate_limits WHERE key = $1`, key).Scan(&e))
		return e
	}
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		_, err := limits.Hit(ctx, member, "password_reset_request", true, at, time.Hour)
		require.NoError(t, err)
		_, err = limits.Hit(ctx, other, "password_reset_request", false, at, time.Minute)
		require.NoError(t, err)
		return nil
	}))
	require.NotNil(t, ends(member))
	assert.True(t, ends(member).Equal(at.Add(time.Hour)))
	assert.True(t, ends(other).Equal(at.Add(time.Minute)))

	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		w, err := limits.Hit(ctx, other, "password_reset_request", true, at.Add(30*time.Second), time.Minute)
		require.NoError(t, err)
		assert.Equal(t, 2, w.Hits)
		return nil
	}))
	assert.True(t, ends(other).Equal(at.Add(time.Minute)), "a hit within the window leaves its end")
	var protected bool
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT protected FROM rate_limits WHERE key = $1`, other).Scan(&protected))
	assert.False(t, protected, "a row keeps the protection it was made with")

	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		_, err := limits.Hit(ctx, other, "password_reset_request", false, at.Add(2*time.Minute), time.Minute)
		require.NoError(t, err)
		_, err = limits.HitExisting(ctx, member, at.Add(2*time.Hour), time.Hour)
		require.NoError(t, err)
		return nil
	}))
	assert.True(t, ends(other).Equal(at.Add(3*time.Minute)), "a restarted window ends a window later")
	assert.True(t, ends(member).Equal(at.Add(3*time.Hour)), "HitExisting too")

	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		counts, err := limits.CountByNamespace(ctx)
		require.NoError(t, err)
		assert.EqualValues(t, 2, counts["password_reset_request"], "a protected counter counts like any other")
		found, err := limits.Peek(ctx, [][]byte{member, evictKey(9, 9)})
		require.NoError(t, err)
		require.Len(t, found, 1)
		assert.Equal(t, member, found[0].Key)
		assert.Equal(t, 1, found[0].Hits)
		return nil
	}))
}

// An eviction runs under a short statement timeout of its own, which ends
// with its transaction: a slow one fails closed instead of hanging.
func TestEvictionRunsUnderAShortStatementTimeout(t *testing.T) {
	d := newTenancyDB(t)
	timeout := func(ctx context.Context) string {
		var v string
		tx, err := identityTx(ctx)
		require.NoError(t, err)
		require.NoError(t, tx.QueryRow(ctx, `SHOW statement_timeout`).Scan(&v))
		return v
	}
	for name, evict := range map[string]func(ctx context.Context) error{
		"throttles": func(ctx context.Context) error {
			_, err := NewThrottleRepository().Evict(ctx, nil, 1)
			return err
		},
		"rate limits": func(ctx context.Context) error {
			_, err := NewRateLimitRepository().Evict(ctx, "invites", nil, at, 1)
			return err
		},
	} {
		require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
			before := timeout(ctx)
			require.NotEqual(t, "250ms", before)
			require.NoError(t, evict(ctx))
			assert.Equal(t, "250ms", timeout(ctx), name)
			return nil
		}))
	}
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		assert.NotEqual(t, "250ms", timeout(ctx), "another transaction is not held to it")
		return nil
	}))
}

// An eviction that really runs out of its time is cancelled by the database
// (SQLSTATE 57014) and surfaces as an error, which the service answers as "no
// room": a real timeout, not only the setting.
func TestAnEvictionThatRunsOutOfTimeSurfacesAsAnError(t *testing.T) {
	d := newTenancyDB(t)
	_, err := d.superuser.Exec(t.Context(), `INSERT INTO sign_in_throttles (key, updated_at)
		SELECT sha256(convert_to('slow ' || i, 'UTF8')), $1 FROM generate_series(1, 100000) i`, at.Add(-time.Hour))
	require.NoError(t, err)
	_, err = d.superuser.Exec(t.Context(), `INSERT INTO rate_limits (key, namespace, window_start, hits, ends_at)
		SELECT sha256(convert_to('slow ' || i, 'UTF8')), 'invites', $1, 1, $2 FROM generate_series(1, 100000) i`, at.Add(-time.Hour), at.Add(-30*time.Minute))
	require.NoError(t, err)

	previous := evictStatementTimeout
	evictStatementTimeout = "1ms"
	t.Cleanup(func() { evictStatementTimeout = previous })

	for name, evict := range map[string]func(ctx context.Context) error{
		"throttles": func(ctx context.Context) error {
			_, err := NewThrottleRepository().Evict(ctx, nil, 1<<30)
			return err
		},
		"rate limits": func(ctx context.Context) error {
			_, err := NewRateLimitRepository().Evict(ctx, "invites", nil, at, 1<<30)
			return err
		},
	} {
		var got error
		_ = d.inIdentity(t, func(ctx context.Context) error {
			got = evict(ctx)
			return got
		})
		var pgErr *pgconn.PgError
		require.ErrorAs(t, got, &pgErr, name)
		assert.Equal(t, "57014", pgErr.Code, name)
	}
}

// A protected counter whose window is over counts nothing, so the first step
// takes it; a live protected one is never taken, however much is asked for.
func TestRateLimitEvictionTakesAProtectedCounterOnlyOnceItsWindowIsOver(t *testing.T) {
	d := newTenancyDB(t)
	limits := NewRateLimitRepository()
	over, live := evictKey(3, 1), evictKey(3, 2)
	seedRates(t, d,
		rateSeed{key: over, namespace: "invites", protected: true, started: at.Add(-2 * time.Hour), ends: ptr(at.Add(-time.Hour))},
		rateSeed{key: live, namespace: "invites", protected: true, started: at.Add(-time.Hour), ends: ptr(at.Add(time.Hour))},
	)
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		n, err := limits.Evict(ctx, "invites", nil, at, 10)
		assert.EqualValues(t, 1, n)
		return err
	}))
	left := remainingKeys(t, d, "rate_limits")
	assert.False(t, left[string(over)])
	assert.True(t, left[string(live)])
}
