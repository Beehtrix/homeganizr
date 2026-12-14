package service

import (
	"context"
	"encoding/base64"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// A give-back takes back one try; it must never take back a try that another
// request counted in a count that started again meanwhile.

// signInCountedThen starts a sign-in whose only hashing slot is taken, waits
// until its try is counted on its three keys (the address, the pair and the
// email; no network), and returns what ends it: cancel
// ends its wait, and done reports its answer. Nothing sleeps: the saves signal.
func (u *uncheckedStack) signInCountedThen(t *testing.T, addr string) (cancel func(), done func() error) {
	t.Helper()
	counted := make(chan struct{}, 8)
	u.th.mu.Lock()
	u.th.onSave = func() { counted <- struct{}{} }
	u.th.mu.Unlock()
	ctx, stop := context.WithCancel(t.Context())
	t.Cleanup(stop)
	result := make(chan error, 1)
	go func() {
		_, err := u.s.SignIn(ctx, uncheckedEmail, "wrong guess", Client{Address: addr})
		result <- err
	}()
	for range 3 {
		select {
		case <-counted:
		case err := <-result:
			if err != nil {
				t.Fatalf("the sign-in ended before it was counted: %v", err)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("the try was not counted")
		}
	}
	return stop, func() error {
		select {
		case err := <-result:
			return err
		case <-time.After(10 * time.Second):
			t.Fatal("the sign-in did not end")
			return nil
		}
	}
}

// seedEmailRow gives the member's email a count of failures, in a window that
// ends in a few seconds.
func (u *uncheckedStack) seedEmailRow(failures int) {
	key := throttleKey(throttleEmail, uncheckedEmail)
	since, last := u.clock().Add(-time.Hour+5*time.Second), u.clock().Add(-time.Second)
	u.th.rows[string(key)] = store.Throttle{Key: key, Failures: failures, CountingSince: &since, LastFailureAt: &last, Protected: true}
}

// A try held waiting for a hashing slot across the end of the email's window
// is given back after another try counted in the new window: the new count
// keeps that try, which was compared.
func TestAGivenBackTryDoesNotLowerTheCountOfANewWindow(t *testing.T) {
	u := newUncheckedStack(t, nil)
	u.seedEmailRow(5)
	u.hold(t)

	cancelFirst, firstDone := u.signInCountedThen(t, "192.0.2.10")
	require.Equal(t, 6, u.failures(throttleEmail, uncheckedEmail), "the waiting try is counted")
	u.advance(10 * time.Second) // the window has ended
	u.signInCountedThen(t, "198.51.100.10")
	require.Equal(t, 1, u.failures(throttleEmail, uncheckedEmail), "the new window holds one try")

	cancelFirst() // the first try is given back, in the new window
	require.ErrorIs(t, firstDone(), context.Canceled)

	assert.Equal(t, 1, u.failures(throttleEmail, uncheckedEmail), "the second try is still counted")
}

// The same when the row was swept and made again by another try.
func TestAGivenBackTryDoesNotLowerTheCountOfARowMadeAgain(t *testing.T) {
	u := newUncheckedStack(t, nil)
	u.seedEmailRow(5)
	u.hold(t)

	cancelFirst, firstDone := u.signInCountedThen(t, "192.0.2.10")
	u.th.mu.Lock()
	delete(u.th.rows, string(throttleKey(throttleEmail, uncheckedEmail))) // swept
	u.th.mu.Unlock()
	u.advance(time.Second)
	u.signInCountedThen(t, "198.51.100.10")
	require.Equal(t, 1, u.failures(throttleEmail, uncheckedEmail), "the new row holds one try")

	cancelFirst()
	require.ErrorIs(t, firstDone(), context.Canceled)

	assert.Equal(t, 1, u.failures(throttleEmail, uncheckedEmail), "the second try is still counted")
}

// A device's count can start again between the count and the give-back (a
// right password on a parallel request clears it, and another try counts): the
// give-back leaves the new count alone.
func TestAGivenBackTryDoesNotLowerTheNewCountOfARememberedDevice(t *testing.T) {
	u := newUncheckedStack(t, nil)
	u.hold(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	counted := make(chan struct{}, 2)
	u.devices.onSave = func() { counted <- struct{}{} }
	result := make(chan error, 1)
	go func() { result <- u.signIn(u.remembered(t, ctx)) }()
	<-counted
	require.Equal(t, 1, u.devices.tries().Failures)
	// Another request: a right password clears the count, then a try counts.
	u.advance(time.Second)
	u.devices.restart(countTry(forgetTries(u.devices.tries()), u.clock(), deviceRule))

	cancel()
	require.ErrorIs(t, <-result, context.Canceled)

	assert.Equal(t, 1, u.devices.tries().Failures, "the other try is still counted")
}

func TestAGivenBackPasswordAskedAgainDoesNotLowerTheNewCountOfTheDevice(t *testing.T) {
	u := newUncheckedStack(t, nil)
	u.hold(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	counted := make(chan struct{}, 2)
	u.devices.onSave = func() { counted <- struct{}{} }
	result := make(chan error, 1)
	go func() { result <- u.s.ConfirmPassword(signedInAs(ctx), "correct horse") }()
	<-counted
	require.Equal(t, 1, u.devices.tries().Failures)
	u.advance(time.Second)
	u.devices.restart(countTry(forgetTries(u.devices.tries()), u.clock(), deviceRule))

	cancel()
	require.ErrorIs(t, <-result, context.Canceled)

	assert.Equal(t, 1, u.devices.tries().Failures, "the other try is still counted")
}

func signedInAs(ctx context.Context) context.Context {
	return auth.With(ctx, auth.Identity{MemberID: signInMemberID, HouseholdID: signInHousehold, SessionKey: []byte("session")})
}

// A give-back that fails on a remembered device or on a password asked again
// is logged once at Warn, with ids and no email; the answer is still the
// check's own error.
func TestAFailedGiveBackOnADeviceIsLoggedAtWarn(t *testing.T) {
	cases := map[string]struct {
		message string
		run     func(u *uncheckedStack, ctx context.Context) error
	}{
		"a remembered device": {"sign-in try not given back", func(u *uncheckedStack, ctx context.Context) error {
			return u.signIn(u.remembered(t, ctx))
		}},
		"a password asked again": {"password try not given back", func(u *uncheckedStack, ctx context.Context) error {
			return u.s.ConfirmPassword(signedInAs(ctx), "correct horse")
		}},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			u := newUncheckedStack(t, nil)
			u.hold(t)
			logger, logs := logtest.New(t)
			ctx, cancel := context.WithCancel(observability.WithLogger(t.Context(), logger))
			defer cancel()
			u.devices.onSave = func() {
				u.devices.failSaves(errors.New("connection lost")) // the give-back will fail
				cancel()
			}

			err := c.run(u, ctx)

			require.ErrorIs(t, err, context.Canceled, "the answer is the check's own error")
			warn := logs.One(c.message)
			assert.Equal(t, "WARN", warn.Level)
			assert.NotContains(t, logs.Text(), uncheckedEmail)
			assert.Equal(t, 1, u.devices.tries().Failures, "the try stays counted")
		})
	}
}

// A try the hashing queue refuses is given back although the client has gone
// away meanwhile, and the answer is the refusal.
func TestARefusedSignInIsGivenBackAfterTheClientLeft(t *testing.T) {
	u := newUncheckedStack(t, nil)
	u.passwords.cfg.MaxPerClient = 1
	release, err := u.passwords.Admit(uncheckedAddress)
	require.NoError(t, err)
	defer release()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var saved atomic.Int32
	u.th.onSave = endAfter(4, &saved, cancel)

	err = u.signIn(ctx)

	var tooMany *TooManyError
	require.ErrorAs(t, err, &tooMany)
	require.Error(t, ctx.Err())
	assert.Zero(t, u.failures(throttlePair, uncheckedEmail, uncheckedAddress), "the pair")
	assert.Zero(t, u.failures(throttleEmail, uncheckedEmail), "the email")
	assert.Equal(t, 1, u.failures(throttleAddress, uncheckedAddress), "the address stays counted")
}

// memRateLimits counts hits in a fixed window, as the table does.
type memRateLimits struct {
	store.RateLimitRepository
	mu   sync.Mutex
	rows map[string]store.RateWindow
	err  error
	// onHit runs after each hit, under the lock.
	onHit func(key []byte)
}

func (m *memRateLimits) Hit(_ context.Context, key []byte, _ string, _ bool, now time.Time, window time.Duration) (store.RateWindow, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	w, ok := m.rows[string(key)]
	switch {
	case !ok:
		w = store.RateWindow{Start: now, Created: true}
	case !now.Before(w.Start.Add(window)):
		w = store.RateWindow{Start: now}
	}
	w.Hits++
	m.rows[string(key)] = w
	if m.onHit != nil {
		m.onHit(key) // must not call the fake
	}
	return store.RateWindow{Start: w.Start, Hits: w.Hits, Created: !ok}, nil
}

func (m *memRateLimits) GiveBack(ctx context.Context, key []byte, start time.Time) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.err != nil {
		return m.err
	}
	if w, ok := m.rows[string(key)]; ok && w.Start.Equal(start) && w.Hits > 0 {
		w.Hits--
		m.rows[string(key)] = w
	}
	return nil
}

func (m *memRateLimits) hits(key []byte) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.rows[string(key)].Hits
}

type onePending struct {
	store.PendingConfirmationRepository
	pending store.PendingConfirmation
}

func (o onePending) Get(context.Context, []byte) (store.PendingConfirmation, error) {
	return o.pending, nil
}

// The count that limits the password tries for one confirmation link is given
// back when the password was never compared, so that tries that time out do
// not lock the link. The address's count stays.
func TestAConfirmationTryWhoseHashWaitEndsIsGivenBackOnTheLink(t *testing.T) {
	cfg := cheap
	cfg.MaxConcurrent = 1
	passwords, err := NewPasswords(t.Context(), cfg)
	require.NoError(t, err)
	hash, err := passwords.Hash(t.Context(), "correct horse")
	require.NoError(t, err)
	limits := &memRateLimits{rows: map[string]store.RateWindow{}}
	tx := &serialTx{}
	now := time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC)
	accounts := NewAccountService(AccountDeps{
		RateLimits: limits, PendingConfirmations: onePending{pending: store.PendingConfirmation{PendingConfirmationDetails: store.PendingConfirmationDetails{Email: uncheckedEmail, PasswordHash: hash}}},
		IdentityTx: tx, Passwords: passwords, Now: func() time.Time { return now },
	}, AccountConfig{CreationOpen: true})
	confirmations := NewConfirmations(t.Context(), accounts, nil, "https://example.test")
	token := base64.RawURLEncoding.EncodeToString(make([]byte, sessionTokenBytes))
	tokenHash, ok := sessionTokenHash(token)
	require.True(t, ok)
	tokenKey := rateLimitKey(limitConfirmationToken, string(tokenHash))
	addressKey := rateLimitKey(limitConfirmHousehold, uncheckedAddress)
	passwords.slots <- struct{}{} // the queue is busy: the check waits
	defer func() { <-passwords.slots }()
	logger, logs := logtest.New(t)
	ctx, cancel := context.WithCancel(observability.WithLogger(t.Context(), logger))
	defer cancel()
	limits.onHit = func(key []byte) {
		if string(key) == string(tokenKey) {
			cancel()
		}
	}

	_, err = confirmations.Confirm(ctx, token, "correct horse", Client{Address: uncheckedAddress})

	require.ErrorIs(t, err, context.Canceled)
	require.Error(t, ctx.Err(), "the give-back ran with the request's context done")
	assert.Zero(t, limits.hits(tokenKey), "the link's count is back")
	assert.Equal(t, 1, limits.hits(addressKey), "the address stays counted")
	assert.Empty(t, logs.AtLevel("WARN"))

	// A give-back that fails is logged at Warn, without the token.
	limits.err = errors.New("connection lost")
	ctx2, cancel2 := context.WithCancel(observability.WithLogger(t.Context(), logger))
	defer cancel2()
	limits.onHit = func(key []byte) {
		if string(key) == string(tokenKey) {
			cancel2()
		}
	}
	_, err = confirmations.Confirm(ctx2, token, "correct horse", Client{Address: uncheckedAddress})
	require.ErrorIs(t, err, context.Canceled)
	assert.Equal(t, "WARN", logs.One("confirmation try not given back").Level)
	assert.Equal(t, 1, limits.hits(tokenKey), "still counted")
}
