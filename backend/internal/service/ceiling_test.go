package service

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
)

// The ceiling counts each table at most once per ceilingRecount, adds what
// this instance creates in between, warns once per interval while full, and
// counts again after a sweep.
func TestTheCounterCeiling(t *testing.T) {
	logger, rec := logtest.New(t)
	ctx := observability.WithLogger(t.Context(), logger)
	c := newCounterCeiling(3, time.Hour)
	stored, counts := int64(1), 0
	count := func(context.Context) (map[string]int64, error) {
		counts++
		return map[string]int64{noNamespace: stored}, nil
	}
	at := time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)

	full, err := c.reached(ctx, tableThrottles, noNamespace, at, count)
	require.NoError(t, err)
	assert.False(t, full)
	c.added(tableThrottles, noNamespace, 2)
	stored = 3
	full, err = c.reached(ctx, tableThrottles, noNamespace, at.Add(time.Second), count)
	require.NoError(t, err)
	assert.True(t, full, "what this instance added counts before the next count")
	assert.Equal(t, 1, counts, "counted once within ceilingRecount")
	full, err = c.reached(ctx, tableRateLimits, LimitAgentTokens, at, count)
	require.NoError(t, err)
	assert.False(t, full, "each table is counted on its own; rows without a flow are no flow's")
	stored = 1

	full, _ = c.reached(ctx, tableThrottles, noNamespace, at.Add(2*time.Second), count)
	assert.True(t, full)
	assert.Len(t, rec.Find("counter table full: making room by evicting old rows"), 1, "once within the interval")

	c.forget()
	full, err = c.reached(ctx, tableThrottles, noNamespace, at.Add(3*time.Second), count)
	require.NoError(t, err)
	assert.False(t, full, "after a sweep the table is counted again")

	stored = 5
	_, _ = c.reached(ctx, tableThrottles, noNamespace, at.Add(2*time.Hour), count)
	line := rec.Find("counter table full: making room by evicting old rows")
	require.Len(t, line, 2, "warned again once the interval has passed")
	assert.Equal(t, "WARN", line[1].Level)
	assert.Equal(t, "sign_in_throttles", line[1].Str("table"))

	none := newCounterCeiling(0, time.Hour)
	full, err = none.reached(ctx, tableThrottles, noNamespace, at, func(context.Context) (map[string]int64, error) {
		t.Fatal("not counted")
		return nil, nil
	})
	require.NoError(t, err)
	assert.False(t, full, "no ceiling configured")
}

// A flow is full when its own rows reach the ceiling; other flows' rows, and
// rows without a flow, count for nothing against it. One grouped count serves
// every flow of the table, each flow adds to its own count, and each warns on
// its own, naming itself.
func TestTheCounterCeilingIsPerNamespace(t *testing.T) {
	logger, rec := logtest.New(t)
	ctx := observability.WithLogger(t.Context(), logger)
	c := newCounterCeiling(2, time.Hour)
	stored := map[string]int64{LimitAgentTokens: 5, noNamespace: 100, LimitInvites: 1}
	counts := 0
	count := func(context.Context) (map[string]int64, error) { counts++; return stored, nil }
	at := time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)

	full, err := c.reached(ctx, tableRateLimits, LimitAgentTokens, at, count)
	require.NoError(t, err)
	assert.True(t, full, "over the ceiling")
	for _, ns := range []string{LimitPasswordResetRequest, limitRequestConfirmation, LimitAcceptInvite} {
		full, err = c.reached(ctx, tableRateLimits, ns, at, count)
		require.NoError(t, err)
		assert.False(t, full, ns+": another flow's rows, and old rows without one, do not count")
	}
	assert.Equal(t, 1, counts, "one count for every flow")

	full, _ = c.reached(ctx, tableRateLimits, LimitInvites, at, count)
	assert.False(t, full, "one row of two")
	c.added(tableRateLimits, LimitInvites, 1)
	full, _ = c.reached(ctx, tableRateLimits, LimitInvites, at.Add(time.Second), count)
	assert.True(t, full, "what this instance added to the flow counts at once")
	full, _ = c.reached(ctx, tableRateLimits, LimitPasswordReset, at.Add(time.Second), count)
	assert.False(t, full, "and only to that flow")
	assert.Equal(t, 1, counts, "no recount within ceilingRecount")

	lines := rec.Find("counter table full: making room by evicting old rows")
	require.Len(t, lines, 2, "one Warn for each full flow")
	assert.Equal(t, "rate_limits", lines[0].Str("table"))
	assert.Equal(t, LimitAgentTokens, lines[0].Str("namespace"))
	assert.Equal(t, LimitInvites, lines[1].Str("namespace"))
	_, _ = c.reached(ctx, tableRateLimits, LimitAgentTokens, at.Add(time.Minute), count)
	assert.Len(t, rec.Find("counter table full: making room by evicting old rows"), 2, "once per interval for each flow")
	_, _ = c.reached(ctx, tableRateLimits, LimitAgentTokens, at.Add(2*time.Hour), count)
	assert.Len(t, rec.Find("counter table full: making room by evicting old rows"), 3, "again after the interval")

	stored = map[string]int64{}
	full, err = c.reached(ctx, tableRateLimits, LimitAgentTokens, at.Add(2*time.Hour+ceilingRecount), count)
	require.NoError(t, err)
	assert.False(t, full, "a recount that finds room clears it")
	assert.Equal(t, 4, counts, "counted again each time ceilingRecount had passed")
}

// Rows this instance evicts come off the last count, never below nothing, and
// the rows over the ceiling are what eviction catches up with.
func TestTheCeilingFollowsWhatIsEvicted(t *testing.T) {
	ctx := t.Context()
	c := newCounterCeiling(3, time.Hour)
	at := time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)
	count := func(context.Context) (map[string]int64, error) { return map[string]int64{noNamespace: 5}, nil }
	full, err := c.reached(ctx, tableThrottles, noNamespace, at, count)
	require.NoError(t, err)
	assert.True(t, full)
	assert.EqualValues(t, 2, c.excess(tableThrottles, noNamespace), "five rows for a ceiling of three")
	c.removed(tableThrottles, noNamespace, 3)
	assert.EqualValues(t, 0, c.excess(tableThrottles, noNamespace))
	full, _ = c.reached(ctx, tableThrottles, noNamespace, at.Add(time.Second), count)
	assert.False(t, full, "two rows are left")
	c.removed(tableThrottles, noNamespace, 10)
	c.added(tableThrottles, noNamespace, 1)
	full, _ = c.reached(ctx, tableThrottles, noNamespace, at.Add(time.Second), count)
	assert.False(t, full, "the count never goes below nothing")
}

// A refusal at the ceiling announces the time left until the next sweep, at
// least a second and at most the sweep's interval.
func TestTheCeilingAnnouncesTheNextSweep(t *testing.T) {
	c := newCounterCeiling(3, time.Hour)
	at := time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)
	assert.Equal(t, time.Hour, c.retryAfter(at), "before the first sweep: one interval")
	c.swept(at)
	assert.Equal(t, time.Hour, c.retryAfter(at))
	assert.Equal(t, 45*time.Minute, c.retryAfter(at.Add(15*time.Minute)))
	assert.Equal(t, time.Second, c.retryAfter(at.Add(time.Hour)), "the sweep is due: never zero")
	assert.Equal(t, time.Second, c.retryAfter(at.Add(3*time.Hour)), "the sweep is late")
	assert.Equal(t, time.Hour, c.retryAfter(at.Add(-time.Minute)), "a clock that went back: never more than the interval")
}

// A Warn a flood repeats is written once per interval for each kind, and
// says how many occurrences it stands for.
func TestTheWarnLimiter(t *testing.T) {
	w := newWarnLimiter(time.Minute)
	at := time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)
	assert.Equal(t, 1, w.note("a", at), "the first is written")
	assert.Equal(t, 0, w.note("a", at.Add(time.Second)))
	assert.Equal(t, 0, w.note("a", at.Add(59*time.Second)))
	assert.Equal(t, 1, w.note("b", at.Add(time.Second)), "each kind on its own")
	assert.Equal(t, 3, w.note("a", at.Add(time.Minute)), "the two held back and this one")
	assert.Equal(t, 0, w.note("a", at.Add(time.Minute+time.Second)))
}

// A count that returns no map and no error leaves the table empty: adding a
// row afterwards must not panic.
func TestTheCeilingToleratesACountWithoutAMap(t *testing.T) {
	c := newCounterCeiling(3, time.Hour)
	at := time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)
	full, err := c.reached(t.Context(), tableRateLimits, LimitAgentTokens, at, func(context.Context) (map[string]int64, error) {
		return nil, nil
	})
	require.NoError(t, err)
	assert.False(t, full)
	require.NotPanics(t, func() { c.added(tableRateLimits, LimitAgentTokens, 3) })
	full, err = c.reached(t.Context(), tableRateLimits, LimitAgentTokens, at.Add(time.Second), nil)
	require.NoError(t, err)
	assert.True(t, full)
}

// The ceiling keeps its own copy of what a count returned.
func TestTheCeilingCopiesTheCount(t *testing.T) {
	c := newCounterCeiling(3, time.Hour)
	at := time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)
	counted := map[string]int64{LimitAgentTokens: 1}
	_, err := c.reached(t.Context(), tableRateLimits, LimitAgentTokens, at, func(context.Context) (map[string]int64, error) {
		return counted, nil
	})
	require.NoError(t, err)
	counted[LimitAgentTokens] = 99
	full, err := c.reached(t.Context(), tableRateLimits, LimitAgentTokens, at.Add(time.Second), nil)
	require.NoError(t, err)
	assert.False(t, full)
}
