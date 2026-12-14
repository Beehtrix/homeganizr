package service

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/device"
	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// A try whose password check ended in an error was never compared with the
// password: it is given back, as a try the hashing queue refused is.

const (
	uncheckedEmail   = "ada@example.com"
	uncheckedAddress = "192.0.2.1"
	uncheckedNetwork = "192.0.2.0/24"
)

// serialTx runs transactions one at a time, as the row locks make them, and
// refuses one begun in a context that is done.
type serialTx struct{ mu sync.Mutex }

func (t *serialTx) Do(ctx context.Context, fn func(context.Context) error) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	return fn(ctx)
}

// memDevices is one remembered device of the member, with its own count of
// tries. Every call that reads or writes it fails in a context that is done,
// as the database's would.
type memDevices struct {
	store.DeviceRepository
	mu      sync.Mutex
	dev     store.Device
	onSave  func()
	saveErr error
}

// restart replaces the device's count, as another request would.
func (m *memDevices) restart(t store.Throttle) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.dev.Tries = t
}

// failSaves makes every later save fail.
func (m *memDevices) failSaves(err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.saveErr = err
}

func (m *memDevices) tries() store.Throttle {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.dev.Tries
}

func (m *memDevices) FindForSignIn(context.Context, string, time.Time) (store.Device, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.dev, nil
}

func (m *memDevices) LockPresented(ctx context.Context, _ uuid.UUID) (store.Device, error) {
	return m.lock(ctx)
}

func (m *memDevices) LockOwn(ctx context.Context, _, _ uuid.UUID) (store.Device, error) {
	return m.lock(ctx)
}

func (m *memDevices) lock(ctx context.Context) (store.Device, error) {
	if err := ctx.Err(); err != nil {
		return store.Device{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.dev, nil
}

func (m *memDevices) SaveTries(ctx context.Context, _ uuid.UUID, t store.Throttle) error {
	return m.save(ctx, t)
}

func (m *memDevices) SaveOwnTries(ctx context.Context, _, _ uuid.UUID, t store.Throttle) error {
	return m.save(ctx, t)
}

func (m *memDevices) save(ctx context.Context, t store.Throttle) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	m.mu.Lock()
	if m.saveErr != nil {
		m.mu.Unlock()
		return m.saveErr
	}
	m.dev.Tries = t
	m.mu.Unlock()
	if m.onSave != nil {
		m.onSave()
	}
	return nil
}

func (m *memDevices) OfSession(context.Context, []byte) (uuid.UUID, error) { return m.dev.ID, nil }

// uncheckedStack is a sign-in service whose only hashing slot is taken: any
// password check waits, and ends in an error when its context ends.
type uncheckedStack struct {
	s         *AccountService
	th        *memThrottles
	devices   *memDevices
	passwords *Passwords
	clockMu   sync.Mutex
	now       time.Time
}

func (u *uncheckedStack) clock() time.Time {
	u.clockMu.Lock()
	defer u.clockMu.Unlock()
	return u.now
}

// advance moves the service's clock on.
func (u *uncheckedStack) advance(d time.Duration) {
	u.clockMu.Lock()
	defer u.clockMu.Unlock()
	u.now = u.now.Add(d)
}

func newUncheckedStack(t *testing.T, members map[string]bool) *uncheckedStack {
	t.Helper()
	cfg := cheap
	cfg.MaxConcurrent = 1
	passwords, err := NewPasswords(t.Context(), cfg)
	require.NoError(t, err)
	hash, err := passwords.Hash(t.Context(), "correct horse")
	require.NoError(t, err)
	f := &signInMember{hash: hash, members: members}
	th := &memThrottles{rows: map[string]store.Throttle{}}
	devices := &memDevices{dev: store.Device{ID: uuid.New(), HouseholdID: signInHousehold, MemberID: signInMemberID}}
	tx := &serialTx{}
	u := &uncheckedStack{th: th, devices: devices, passwords: passwords, now: time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC)}
	u.s = NewAccountService(AccountDeps{
		Households: signInHouseholds{}, Members: signInMembers{f: f}, Credentials: signInCredentials{f: f}, Sessions: signInSessions{f: f},
		Throttles: th, Devices: devices, IdentityTx: tx, HouseholdTx: tx, Passwords: passwords, Now: u.clock,
	}, AccountConfig{EmailLimit: 10, EmailWindow: time.Hour, NetworkLimit: 100})
	return u
}

// hold takes the only hashing slot until the test ends or free is called.
func (u *uncheckedStack) hold(t *testing.T) (free func()) {
	t.Helper()
	u.passwords.slots <- struct{}{}
	var once sync.Once
	free = func() { once.Do(func() { <-u.passwords.slots }) }
	t.Cleanup(free)
	return free
}

// endAfter makes the request's context end once n counts have been saved: the
// try is counted, then its wait for a hashing slot fails.
func endAfter(n int, saved *atomic.Int32, cancel context.CancelFunc) func() {
	return func() {
		if int(saved.Add(1)) == n {
			cancel()
		}
	}
}

func (u *uncheckedStack) failures(name string, parts ...string) int {
	u.th.mu.Lock()
	defer u.th.mu.Unlock()
	return u.th.rows[string(throttleKey(name, parts...))].Failures
}

func (u *uncheckedStack) signIn(ctx context.Context) error {
	_, err := u.s.SignIn(ctx, uncheckedEmail, "correct horse", Client{Address: uncheckedAddress, Network: uncheckedNetwork})
	return err
}

// The member's keys (the pair and the email) go back to their value from
// before the try; the address and the network stay counted, so that a flood of
// tries that time out still pauses its own networks. The statements are the
// same for an email with an account and for one without. The give-back runs
// although the request's context is done.
func TestASignInWhoseHashWaitEndsGivesTheTryBackToTheMemberOnly(t *testing.T) {
	for name, members := range map[string]map[string]bool{
		"an email with an account":    nil,
		"an email without an account": {"grace@example.com": true},
	} {
		t.Run(name, func(t *testing.T) {
			u := newUncheckedStack(t, members)
			u.hold(t)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var saved atomic.Int32
			u.th.onSave = endAfter(4, &saved, cancel) // network, address, pair, email

			err := u.signIn(ctx)

			require.ErrorIs(t, err, context.Canceled, "the answer is the check's own error")
			require.Error(t, ctx.Err(), "the give-back ran with the request's context done")
			assert.Equal(t, 0, u.failures(throttlePair, uncheckedEmail, uncheckedAddress), "the pair")
			assert.Equal(t, 0, u.failures(throttleEmail, uncheckedEmail), "the email")
			assert.Equal(t, 1, u.failures(throttleAddress, uncheckedAddress), "the address stays counted")
			assert.Equal(t, 1, u.failures(throttleNetwork, uncheckedNetwork), "the network stays counted")
			assert.Len(t, u.th.rows, 4, "the same rows, known or not")
		})
	}
}

// When the give-back fails, one Warn without the email, the answer is still the
// check's own error, and the try stays counted.
func TestAFailedGiveBackOfAnUncheckedSignInIsLoggedAndChangesNothingElse(t *testing.T) {
	u := newUncheckedStack(t, nil)
	u.hold(t)
	logger, logs := logtest.New(t)
	ctx, cancel := context.WithCancel(observability.WithLogger(t.Context(), logger))
	defer cancel()
	var saved atomic.Int32
	end := endAfter(4, &saved, cancel)
	u.th.onSave = func() {
		end()
		if saved.Load() == 4 {
			u.th.mu.Lock()
			u.th.broken = true
			u.th.mu.Unlock()
		}
	}

	err := u.signIn(ctx)

	require.ErrorIs(t, err, context.Canceled)
	warn := logs.One("sign-in try not given back")
	assert.Equal(t, "WARN", warn.Level)
	assert.NotContains(t, logs.Text(), uncheckedEmail)
	assert.Equal(t, 1, u.failures(throttlePair, uncheckedEmail, uncheckedAddress), "still counted")
}

// Enough tries that timed out waiting to hash no longer pause the member, who
// then signs in with the right password.
func TestTriesThatTimedOutWaitingToHashDoNotPauseTheMember(t *testing.T) {
	u := newUncheckedStack(t, nil)
	free := u.hold(t)
	for range PairThreshold + 3 {
		ctx, cancel := context.WithCancel(t.Context())
		var saved atomic.Int32
		u.th.onSave = endAfter(4, &saved, cancel)
		require.ErrorIs(t, u.signIn(ctx), context.Canceled)
		cancel()
	}
	u.th.onSave = nil
	u.s.Devices = nil // this sign-in starts a session, which the fakes do for a service without devices
	free()

	got, err := u.s.SignIn(t.Context(), uncheckedEmail, "correct horse", Client{Address: uncheckedAddress, Network: uncheckedNetwork})

	require.NoError(t, err)
	assert.NotEmpty(t, got.Token)
	assert.Equal(t, 0, u.failures(throttlePair, uncheckedEmail, uncheckedAddress))
}

// Two tries for the same email that time out together each take back their
// own try: the counter ends at its value from before them, not below it and
// not at zero.
func TestTwoTimedOutTriesForOneEmailTakeBackOnlyTheirOwn(t *testing.T) {
	u := newUncheckedStack(t, nil)
	u.hold(t)
	for _, k := range [][]byte{throttleKey(throttlePair, uncheckedEmail, uncheckedAddress), throttleKey(throttleEmail, uncheckedEmail)} {
		at := u.clock()
		u.th.rows[string(k)] = store.Throttle{Key: k, Failures: 1, LastFailureAt: &at, CountingSince: &at}
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var saved atomic.Int32
	u.th.onSave = endAfter(8, &saved, cancel) // four keys, two tries

	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i := range errs {
		wg.Go(func() { errs[i] = u.signIn(ctx) })
	}
	wg.Wait()

	for _, err := range errs {
		require.ErrorIs(t, err, context.Canceled)
	}
	assert.Equal(t, 1, u.failures(throttlePair, uncheckedEmail, uncheckedAddress), "the pair is back to its start")
	assert.Equal(t, 1, u.failures(throttleEmail, uncheckedEmail), "the email is back to its start")
	assert.Equal(t, 2, u.failures(throttleAddress, uncheckedAddress), "the address keeps both")
}

func (u *uncheckedStack) remembered(t *testing.T, ctx context.Context) context.Context {
	t.Helper()
	marker, _, err := device.NewMarker()
	require.NoError(t, err)
	return device.With(ctx, device.Request{Markers: []string{marker}})
}

// On the remembered-device path, the device's own count goes back to its value
// from before the try, and no sign-in counter is touched.
func TestARememberedDeviceSignInWhoseHashWaitEndsGivesTheTryBack(t *testing.T) {
	u := newUncheckedStack(t, nil)
	u.hold(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var saved atomic.Int32
	u.devices.onSave = endAfter(1, &saved, cancel)

	err := u.signIn(u.remembered(t, ctx))

	require.ErrorIs(t, err, context.Canceled)
	require.Error(t, ctx.Err())
	assert.Equal(t, 2, int(saved.Load()), "counted once, then given back")
	assert.Zero(t, u.devices.tries().Failures)
	assert.Empty(t, u.th.rows)
}

// The same on the path where a signed-in member is asked for their password
// again.
func TestAPasswordAskedAgainWhoseHashWaitEndsGivesTheTryBack(t *testing.T) {
	u := newUncheckedStack(t, nil)
	u.hold(t)
	logger, logs := logtest.New(t)
	ctx, cancel := context.WithCancel(observability.WithLogger(t.Context(), logger))
	defer cancel()
	var saved atomic.Int32
	u.devices.onSave = endAfter(1, &saved, cancel)

	err := u.s.ConfirmPassword(auth.With(ctx, auth.Identity{MemberID: signInMemberID, HouseholdID: signInHousehold, SessionKey: []byte("session")}), "correct horse")

	require.ErrorIs(t, err, context.Canceled)
	require.Error(t, ctx.Err())
	assert.Zero(t, u.devices.tries().Failures)
	assert.Empty(t, logs.AtLevel("WARN"))
	assert.False(t, errors.Is(err, ErrWrongPassword))
}
