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

// roomStack is a sign-in service over in-memory throttles with a ceiling of
// three rows, holding the given number of other people's unprotected rows.
func roomStack(t *testing.T, others int) (*AccountService, *memThrottles, time.Time) {
	t.Helper()
	passwords, err := NewPasswords(t.Context(), cheap)
	require.NoError(t, err)
	hash, err := passwords.Hash(t.Context(), "correct horse")
	require.NoError(t, err)
	f := &signInMember{hash: hash, members: map[string]bool{"ada@example.com": true}}
	th := &memThrottles{rows: map[string]store.Throttle{}}
	for i := range others {
		k := make([]byte, 32)
		k[0], k[1] = 0xee, byte(i)
		th.rows[string(k)] = store.Throttle{Key: k, Failures: 1}
	}
	pass := confirmationLookupFunc(func(ctx context.Context, fn func(context.Context) error) error { return fn(ctx) })
	now := time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC)
	s := NewAccountService(AccountDeps{
		Households: signInHouseholds{}, Members: signInMembers{f: f}, Credentials: signInCredentials{f: f}, Sessions: signInSessions{f: f}, Throttles: th,
		IdentityTx: pass, HouseholdTx: pass, Passwords: passwords, Now: func() time.Time { return now },
	}, AccountConfig{EmailLimit: 10, EmailWindow: time.Hour, MaxCounterRows: 3, SweepInterval: time.Hour})
	return s, th, now
}

// At the ceiling a sign-in makes room before it counts: three rows (the
// address, the pair and the email) for three taken, the member's email row
// protected whatever the others hold.
func TestASignInMakesRoomAtTheCeiling(t *testing.T) {
	s, th, _ := roomStack(t, 5)
	_, err := s.SignIn(t.Context(), "ada@example.com", "correct horse", Client{Address: "192.0.2.1"})
	require.NoError(t, err)
	assert.Equal(t, 1, th.evictions, "its own statement, once")
	protected := 0
	for _, r := range th.rows {
		if r.Protected {
			protected++
		}
	}
	assert.Equal(t, 1, protected, "the email of a member, and no other key")
	assert.Len(t, th.rows, 3, "the three it needed and the two the table was over by were evicted; three created")
}

// When room cannot be made, because nothing could be taken or the eviction
// failed, the sign-in is refused with the wait answer as before, for an
// email with an account and one without alike, and nothing is written.
func TestASignInFailsClosedWhenNoRoomCanBeMade(t *testing.T) {
	for name, set := range map[string]func(th *memThrottles){
		"everything is held": func(th *memThrottles) { th.noRoom = true },
		"the eviction fails": func(th *memThrottles) { th.evictErr = errors.New("connection lost") },
	} {
		t.Run(name, func(t *testing.T) {
			s, th, now := roomStack(t, 5)
			set(th)
			for _, email := range []string{"ada@example.com", "nobody@example.com"} {
				_, err := s.SignIn(t.Context(), email, "correct horse", Client{Address: "192.0.2.1"})
				var tooMany *TooManyError
				require.ErrorAs(t, err, &tooMany)
				assert.Equal(t, LimitSignIn, tooMany.Limit)
				assert.Equal(t, s.ceiling.retryAfter(now), tooMany.RetryAfter)
			}
			assert.Len(t, th.rows, 5, "nothing was written")
		})
	}
}

// A sign-in that needs no room makes none: below the ceiling, with every row
// of its own there, or paused.
func TestASignInThatNeedsNoRoomEvictsNothing(t *testing.T) {
	s, th, _ := roomStack(t, 1)
	_, err := s.SignIn(t.Context(), "ada@example.com", "correct horse", Client{Address: "192.0.2.1"})
	require.NoError(t, err)
	assert.Zero(t, th.evictions, "below the ceiling")

	s, th, now := roomStack(t, 5)
	_, err = s.SignIn(t.Context(), "ada@example.com", "correct horse", Client{Address: "192.0.2.1"})
	require.NoError(t, err)
	th.evictions = 0
	s.ceiling.forget()
	_, err = s.SignIn(t.Context(), "ada@example.com", "correct horse", Client{Address: "192.0.2.1"})
	require.NoError(t, err)
	assert.Zero(t, th.evictions, "its own rows exist")

	until := now.Add(time.Minute)
	th.mu.Lock()
	for k, r := range th.rows {
		r.BlockedUntil = &until
		th.rows[k] = r
	}
	th.mu.Unlock()
	s.ceiling.forget()
	_, err = s.SignIn(t.Context(), "ada@example.com", "correct horse", Client{Address: "192.0.2.2"})
	var tooMany *TooManyError
	require.ErrorAs(t, err, &tooMany)
	assert.Zero(t, th.evictions, "a pause refuses before any room is made")
}

// When no room can be made, a sign-in whose address and pair already have
// rows and only the email's is missing is refused for a member's email and
// an unknown one alike: no row is created for either.
func TestNoRoomRefusesAMembersEmailAsItRefusesAnUnknownOne(t *testing.T) {
	for _, email := range []string{"ada@example.com", "nobody@example.com"} {
		t.Run(email, func(t *testing.T) {
			s, th, now := roomStack(t, 5)
			th.noRoom = true
			const addr = "192.0.2.1"
			for _, k := range [][]byte{throttleKey(throttleAddress, addr), throttleKey(throttlePair, email, addr)} {
				th.rows[string(k)] = store.Throttle{Key: k}
			}
			before := len(th.rows)
			_, err := s.SignIn(t.Context(), email, "correct horse", Client{Address: addr})
			var tooMany *TooManyError
			require.ErrorAs(t, err, &tooMany)
			assert.Equal(t, s.ceiling.retryAfter(now), tooMany.RetryAfter)
			assert.Len(t, th.rows, before, "no row was created")
			_, found := th.rows[string(throttleKey(throttleEmail, email))]
			assert.False(t, found)
		})
	}
}

// A failed eviction is logged at Warn with its error, and answered with the
// wait answer; when the request's own context has ended, that is the error
// instead.
func TestAFailedEvictionIsLoggedAndTheCancelledRequestKeepsItsError(t *testing.T) {
	logger, logs := logtest.New(t)
	ctx := observability.WithLogger(t.Context(), logger)
	s, th, _ := roomStack(t, 5)
	th.evictErr = errors.New("connection lost")

	_, err := s.SignIn(ctx, "ada@example.com", "correct horse", Client{Address: "192.0.2.1"})
	var tooMany *TooManyError
	require.ErrorAs(t, err, &tooMany)
	warn := logs.One("counter table full: making room failed, requests that need a new row are refused")
	assert.Equal(t, "WARN", warn.Level)
	assert.NotEmpty(t, warn.Str("error"), "the line carries the error")

	s.ceiling.forget()
	cancelled, cancel := context.WithCancel(ctx)
	th.evictErr = nil
	th.beforeEvict = cancel
	th.evictErr = context.Canceled
	_, err = s.SignIn(cancelled, "ada@example.com", "correct horse", Client{Address: "192.0.2.2"})
	require.ErrorIs(t, err, context.Canceled)
	assert.NotErrorAs(t, err, &tooMany)
}
