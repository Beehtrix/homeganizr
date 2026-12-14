package service

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

type sweepSessions struct{ store.SessionRepository }

func (sweepSessions) DeleteExpired(context.Context) (int64, error) { return 0, nil }

type sweepThrottles struct{ store.ThrottleRepository }

func (sweepThrottles) DeleteStale(context.Context, time.Time, time.Time, int) (int64, error) {
	return 0, nil
}

type sweepResets struct {
	store.PasswordResetRepository
	runs int
}

func (r *sweepResets) DeleteExpired(context.Context) (int64, error) { r.runs++; return 0, nil }

// sweepLimits is a counter store that records the sweep's calls: what each
// namespace still has over (batches), and how often the statement for
// counters without an end ran.
type sweepLimits struct {
	store.RateLimitRepository
	namespaces []string
	over       map[string]int
	calls      map[string]int
	withoutEnd int
	failEnd    error
}

func (r *sweepLimits) EndNamespaces(context.Context) ([]string, error) { return r.namespaces, nil }

func (r *sweepLimits) DeleteStale(_ context.Context, namespace string, _ time.Time, limit int) (int64, error) {
	r.calls[namespace]++
	n := min(r.over[namespace], limit)
	r.over[namespace] -= n
	return int64(n), nil
}

func (r *sweepLimits) DeleteStaleWithoutEnd(context.Context, time.Time, int) (int64, error) {
	r.withoutEnd++
	return 0, r.failEnd
}

func newSweepService(limits *sweepLimits, resets *sweepResets, clock *time.Time) *AccountService {
	return NewAccountService(AccountDeps{
		Sessions: sweepSessions{}, Throttles: sweepThrottles{}, RateLimits: limits, PasswordResets: resets,
		IdentityTx: direct{}, Now: func() time.Time { return *clock },
	}, AccountConfig{SweepInterval: time.Hour, MaxCounterRows: 1000})
}

// The counters without an end are swept at every sweep while the process is
// younger than three hours or has run fewer than three sweeps (the first three
// at least, however far apart), and after that at most once in 24 hours.
func TestTheSweepOfCountersWithoutAnEndFollowsItsSchedule(t *testing.T) {
	start := time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC)
	run := func(offsets ...time.Duration) []int {
		limits := &sweepLimits{calls: map[string]int{}}
		clock := start
		s := newSweepService(limits, &sweepResets{}, &clock)
		var runs []int
		for _, o := range offsets {
			clock = start.Add(o)
			before := limits.withoutEnd
			_, err := s.Sweep(t.Context())
			require.NoError(t, err)
			runs = append(runs, limits.withoutEnd-before)
		}
		return runs
	}

	t.Run("each of the first three sweeps, however far apart", func(t *testing.T) {
		got := run(0, 4*time.Hour, 8*time.Hour, 12*time.Hour, 20*time.Hour)
		assert.Equal(t, []int{1, 1, 1, 0, 0}, got)
	})
	t.Run("then once a day", func(t *testing.T) {
		got := run(0, 4*time.Hour, 8*time.Hour, 12*time.Hour, 31*time.Hour, 32*time.Hour, 55*time.Hour, 56*time.Hour)
		assert.Equal(t, []int{1, 1, 1, 0, 0, 1, 0, 1}, got, "a day after the last run, not before")
	})
	t.Run("each sweep of the first three hours", func(t *testing.T) {
		var offsets []time.Duration
		for m := 0; m < 180; m += 10 {
			offsets = append(offsets, time.Duration(m)*time.Minute)
		}
		got := run(offsets...)
		for i, n := range got {
			assert.Equal(t, 1, n, "sweep %d is within the first three hours", i)
		}
		got = run(append(offsets, 3*time.Hour, 3*time.Hour+10*time.Minute, 26*time.Hour+49*time.Minute, 26*time.Hour+50*time.Minute)...)
		assert.Equal(t, []int{0, 0, 0, 1}, got[len(offsets):], "past three hours, and a day after the run at two hours fifty")
	})
}

// A failure of the statement for counters without an end is logged and
// leaves the other sweeps of the round done, and the sweep succeeds.
func TestAFailedSweepOfCountersWithoutAnEndSkipsNoOtherSweep(t *testing.T) {
	logger, rec := logtest.New(t)
	ctx := observability.WithLogger(t.Context(), logger)
	now := time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC)
	limits := &sweepLimits{namespaces: []string{"invites"}, over: map[string]int{"invites": 5}, calls: map[string]int{}, failEnd: errors.New("statement timeout")}
	resets := &sweepResets{}
	s := newSweepService(limits, resets, &now)

	r, err := s.Sweep(ctx)
	require.NoError(t, err)
	assert.Equal(t, int64(5), r.RateLimits)
	assert.Equal(t, 1, limits.withoutEnd)
	assert.Equal(t, 1, resets.runs, "the sweeps after the counters ran")
	line := rec.One("sweep of counters without an end failed")
	assert.Equal(t, "WARN", line.Level)
}

// Each flow is swept in batches of its own: a flow is read again only while
// its batch was full, so a flow with nothing over is read once, however many
// batches another needs.
func TestTheCounterSweepReadsEachFlowUntilItsBatchIsShort(t *testing.T) {
	now := time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC)
	limits := &sweepLimits{
		namespaces: []string{"accept_invite", "invites", "password_reset"},
		over:       map[string]int{"accept_invite": 0, "invites": 2*sweepBatch + 7, "password_reset": 3},
		calls:      map[string]int{},
	}
	s := newSweepService(limits, &sweepResets{}, &now)

	r, err := s.Sweep(t.Context())
	require.NoError(t, err)
	assert.Equal(t, int64(2*sweepBatch+10), r.RateLimits)
	assert.Equal(t, map[string]int{"accept_invite": 1, "invites": 3, "password_reset": 1}, limits.calls)
}
