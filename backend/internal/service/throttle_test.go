package service

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/store"
)

var t0 = time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)

var pairRule = throttleRule{threshold: PairThreshold}

// tries counts n wrong tries, one second apart, from at.
func tries(th store.Throttle, at time.Time, n int, rule throttleRule) (store.Throttle, time.Time) {
	for range n {
		th = countTry(th, at, rule)
		at = at.Add(time.Second)
	}
	return th, at
}

func TestThePauseStartsAtTheThreshold(t *testing.T) {
	th, at := tries(store.Throttle{}, t0, PairThreshold-1, pairRule)
	assert.Zero(t, pausedFor(th, at), "four wrong tries: no pause")
	th = countTry(th, at, pairRule)
	assert.Equal(t, FirstPause, pausedFor(th, at), "the fifth starts a one-minute pause")
	assert.Equal(t, 30*time.Second, pausedFor(th, at.Add(30*time.Second)))
	assert.Zero(t, pausedFor(th, at.Add(FirstPause)), "over after a minute")
}

// Once a pause has ended, each further wrong try starts the next pause,
// twice as long, up to fifteen minutes (docs/product.md: "doubling with each
// further wrong try up to 15").
func TestEachWrongTryAfterAPauseStartsTheNextOne(t *testing.T) {
	th, at := tries(store.Throttle{}, t0, PairThreshold, pairRule)
	pauses := []time.Duration{pausedFor(th, at.Add(-time.Second))}
	for range 6 {
		at = *th.BlockedUntil
		th = countTry(th, at, pairRule)
		pauses = append(pauses, pausedFor(th, at))
	}
	assert.Equal(t, []time.Duration{time.Minute, 2 * time.Minute, 4 * time.Minute, 8 * time.Minute, MaxPause, MaxPause, MaxPause}, pauses)
}

func TestWrongTriesAreForgottenAfterAnHour(t *testing.T) {
	th, at := tries(store.Throttle{}, t0, PairThreshold, pairRule)
	require.NotZero(t, th.Level)
	th, at = tries(th, at.Add(ForgetAfter), PairThreshold-1, pairRule)
	assert.Zero(t, pausedFor(th, at), "the count started again")
	th = countTry(th, at, pairRule)
	assert.Equal(t, FirstPause, pausedFor(th, at), "the pauses start again from a minute")
}

// The ceiling per email counts wrong tries within its window: older ones no
// longer count, even without an hour's quiet.
func TestTheEmailCeilingCountsWithinItsWindow(t *testing.T) {
	rule := throttleRule{threshold: 50, window: time.Hour}
	at := t0
	var th store.Throttle
	for range 49 {
		th = countTry(th, at, rule)
		at = at.Add(70 * time.Second) // 49 tries over 57 minutes
	}
	require.Zero(t, pausedFor(th, at))
	at = t0.Add(59 * time.Minute)
	th = countTry(th, at, rule)
	assert.Equal(t, FirstPause, pausedFor(th, at), "the fiftieth within the hour pauses the email")

	th = store.Throttle{}
	at = t0
	for range 49 {
		th = countTry(th, at, rule)
		at = at.Add(74 * time.Second) // 49 tries over 60 minutes, never an hour's quiet
	}
	th = countTry(th, at, rule)
	assert.Zero(t, pausedFor(th, at), "the first tries are out of the window: the count started again")
	assert.Equal(t, 1, th.Failures)
}

func TestARightPasswordClearsThePair(t *testing.T) {
	th, _ := tries(store.Throttle{}, t0, 3, pairRule)
	cleared := forgetTries(th)
	assert.Zero(t, cleared.Failures)
	assert.Zero(t, cleared.Level)
	assert.Nil(t, cleared.LastFailureAt)
	assert.Nil(t, cleared.BlockedUntil)
}

// A right try on an address or an email is given back whole when nothing
// else was counted meanwhile: its time too, so it does not keep the count
// alive, and any pause it started.
func TestARightTryIsGivenBack(t *testing.T) {
	rule := throttleRule{threshold: AddressThreshold}
	before, at := tries(store.Throttle{}, t0, AddressThreshold-1, rule)
	after := countTry(before, at, rule)
	require.NotZero(t, pausedFor(after, at), "the right try, counted before its check, started a pause")

	restored := giveBack(after, before, after)
	assert.Equal(t, before, restored)
	assert.Zero(t, pausedFor(restored, at))
	assert.Equal(t, t0.Add(time.Duration(AddressThreshold-2)*time.Second), *restored.LastFailureAt, "the last wrong try is the last one counted before")

	// The same state read back from the database, to the microsecond.
	roundTrip := after
	until := after.BlockedUntil.Add(400 * time.Nanosecond)
	roundTrip.BlockedUntil = &until
	assert.Equal(t, before, giveBack(roundTrip, before, after))

	// Someone else's wrong try was counted meanwhile: only the count goes
	// down.
	other := countTry(after, at.Add(time.Second), rule)
	given := giveBack(other, before, after)
	assert.Equal(t, other.Failures-1, given.Failures)
	assert.Equal(t, other.LastFailureAt, given.LastFailureAt)
	assert.Zero(t, giveBack(store.Throttle{}, before, after).Failures)
}

func TestKeysHoldNoEmail(t *testing.T) {
	k := throttleKey(throttleEmail, "ada@example.com")
	assert.Len(t, k, 32)
	assert.NotContains(t, string(k), "ada")
	assert.NotEqual(t, k, throttleKey(throttleAddress, "ada@example.com"), "kinds do not collide")
	assert.NotEqual(t, throttleKey(throttlePair, "a@b", "c"), throttleKey(throttlePair, "a", "b@c"), "values do not run into each other")
	assert.NotEqual(t, throttleKey(throttlePair, "ada@example.com", "192.0.2.1"), throttleKey(throttlePair, "ada@example.com", "192.0.2.2"))
}

// A give-back lowers a count only while the row still holds the try that is
// taken back. A count that started again since (its window ended, a right
// password cleared it, or its row was swept and made again) holds other
// tries only, and is left as it is.
func TestAGiveBackLeavesACountThatStartedAgain(t *testing.T) {
	rule := throttleRule{threshold: 10, window: time.Hour}
	before, at := tries(store.Throttle{}, t0, 5, rule)
	after := countTry(before, at, rule)

	// The window ended, and another try started the count again.
	later := at.Add(time.Hour)
	restarted := countTry(after, later, rule)
	require.Equal(t, 1, restarted.Failures)
	assert.Equal(t, restarted, giveBack(restarted, before, after), "a new window")

	// The row was swept, and made again by another try.
	recreated := countTry(store.Throttle{}, at.Add(time.Second), rule)
	assert.Equal(t, recreated, giveBack(recreated, before, after), "a new row")

	// A right password cleared the row, then another try counted.
	cleared := countTry(forgetTries(after), at.Add(time.Second), rule)
	assert.Equal(t, cleared, giveBack(cleared, before, after), "after a right password")
	assert.Equal(t, forgetTries(after), giveBack(forgetTries(after), before, after), "a cleared row")
}

// Giving back never brings a count below zero, and never lifts a pause that
// other tries earned.
func TestAGiveBackKeepsTheCountAboveZeroAndThePause(t *testing.T) {
	rule := throttleRule{threshold: 3, window: time.Hour}
	before, at := tries(store.Throttle{}, t0, 1, rule)
	after := countTry(before, at, rule)

	// The same window, and the count is already lower than it was.
	low := after
	low.Failures = 0
	assert.Zero(t, giveBack(low, before, after).Failures)

	// Others counted in between and earned a pause: the count goes down, the
	// pause stays.
	other, at := tries(after, at.Add(time.Second), 2, rule)
	require.NotZero(t, pausedFor(other, at), "the others' tries started a pause")
	given := giveBack(other, before, after)
	assert.Equal(t, other.Failures-1, given.Failures)
	assert.Equal(t, other.BlockedUntil, given.BlockedUntil)
	assert.Equal(t, other.Level, given.Level)
}
