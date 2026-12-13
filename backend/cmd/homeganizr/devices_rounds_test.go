package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/api"
	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/device"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// deviceFault, when set, wraps the devices' storage of the app stacks built
// after it: a pause or a fault between two statements of the service.
var deviceFault func(store.DeviceRepository) store.DeviceRepository

// withDeviceFault sets deviceFault for the rest of the test.
func withDeviceFault(t *testing.T, wrap func(store.DeviceRepository) store.DeviceRepository) {
	t.Helper()
	deviceFault = wrap
	t.Cleanup(func() { deviceFault = nil })
}

// hookedDevices is the devices' storage with hooks that tests set once the
// stack exists.
type hookedDevices struct {
	store.DeviceRepository
	mu             sync.Mutex
	afterEnd       func()
	afterSaveTries func()
	afterLock      func()
	afterCurrent   func()
	afterLockOwn   func()
	rotateErr      error
}

func (h *hookedDevices) take(f *func()) func() {
	h.mu.Lock()
	defer h.mu.Unlock()
	fn := *f
	*f = nil
	return fn
}

func (h *hookedDevices) EndSessions(ctx context.Context, ids []uuid.UUID) ([]store.EndedSession, error) {
	out, err := h.DeviceRepository.EndSessions(ctx, ids)
	if fn := h.take(&h.afterEnd); err == nil && fn != nil {
		fn()
	}
	return out, err
}

func (h *hookedDevices) Current(ctx context.Context, memberID uuid.UUID, after time.Time) ([]store.DeviceRef, error) {
	out, err := h.DeviceRepository.Current(ctx, memberID, after)
	if fn := h.take(&h.afterCurrent); err == nil && fn != nil {
		fn()
	}
	return out, err
}

func (h *hookedDevices) SaveTries(ctx context.Context, id uuid.UUID, t store.Throttle) error {
	err := h.DeviceRepository.SaveTries(ctx, id, t)
	if fn := h.take(&h.afterSaveTries); err == nil && fn != nil {
		fn()
	}
	return err
}

func (h *hookedDevices) LockPresented(ctx context.Context, id uuid.UUID) (store.Device, error) {
	d, err := h.DeviceRepository.LockPresented(ctx, id)
	if fn := h.take(&h.afterLock); err == nil && fn != nil {
		fn()
	}
	return d, err
}

func (h *hookedDevices) LockOwn(ctx context.Context, memberID, id uuid.UUID) (store.Device, error) {
	d, err := h.DeviceRepository.LockOwn(ctx, memberID, id)
	if fn := h.take(&h.afterLockOwn); err == nil && fn != nil {
		fn()
	}
	return d, err
}

func (h *hookedDevices) Rotate(ctx context.Context, id uuid.UUID, markerHash []byte, browser, system string, at time.Time, clearTries bool) error {
	h.mu.Lock()
	err := h.rotateErr
	h.rotateErr = nil
	h.mu.Unlock()
	if err != nil {
		return err
	}
	return h.DeviceRepository.Rotate(ctx, id, markerHash, browser, system, at, clearTries)
}

// hooked builds an app stack whose devices' storage the returned hooks control.
func hooked(t *testing.T, build func() appStack) (appStack, *hookedDevices) {
	t.Helper()
	h := &hookedDevices{}
	withDeviceFault(t, func(r store.DeviceRepository) store.DeviceRepository {
		h.DeviceRepository = r
		return h
	})
	return build(), h
}

// deviceIDOf is the id of the device the browser's session belongs to.
func (s appStack) deviceIDOf(t *testing.T, b *browser) uuid.UUID {
	t.Helper()
	for _, d := range s.listDevices(t, b) {
		if d.Current {
			return d.Id
		}
	}
	t.Fatal("the browser has no current device")
	return uuid.Nil
}

// failuresOfTheOnlyDevice is the count of wrong tries on the one device that
// has a marker.
func (s appStack) failuresOfTheMarkedDevice(t *testing.T) int {
	t.Helper()
	var n int
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT failures FROM devices WHERE marker_hash IS NOT NULL`).Scan(&n))
	return n
}

// A member who stays signed in, and uses the app now and then, keeps the
// marker on their device: the server remembers a device for 90 days from its
// last use, so the browser's copy must run out no sooner. The cookie is sent
// again, unchanged, each time the session is renewed.
func TestAMemberWhoStaysSignedInNeverLosesTheirDevicesMarker(t *testing.T) {
	cfg := proxiedConfig()
	cfg.SignIn.EmailLimit = 8
	s := newAppStack(t, cfg)
	ada := s.newMember(t, "ada@example.com")
	first := ada.markers(t)
	require.Len(t, first, 1)

	// A browser keeps a cookie for its Max-Age from the moment it is set.
	setAt := s.clock.Now()
	expire := func() {
		if c, ok := ada.cookies[api.DevicesCookieName]; ok && c.MaxAge > 0 && !s.clock.Now().Before(setAt.Add(time.Duration(c.MaxAge)*time.Second)) {
			delete(ada.cookies, api.DevicesCookieName)
		}
	}
	current := first
	reSignedIn := false
	for day := range 100 {
		s.clock.Advance(24 * time.Hour)
		expire()
		rec := s.asBrowser(t, ada, http.MethodGet, "/api/v1/me", "")
		if rec.Code == http.StatusUnauthorized {
			// Being signed in ends 90 days after the sign-in, however often the
			// device is used; the device is still remembered, so the member
			// signs in again there, which gives it a new marker.
			require.GreaterOrEqual(t, day+1, 90, "the session ended before its 90 days")
			require.Equal(t, http.StatusOK, s.signInAs(t, ada, home, "ada@example.com", testPassword).Code)
			setAt = s.clock.Now()
			current = ada.markers(t)
			require.Len(t, current, 1)
			require.NotEqual(t, first, current)
			reSignedIn = true
			continue
		}
		require.Equal(t, http.StatusOK, rec.Code, "day %d", day+1)
		ada.learn(rec)
		if c := deviceCookie(rec); c != nil {
			setAt = s.clock.Now()
			assert.Equal(t, device.Format(current), c.Value, "sent again unchanged")
			assert.Equal(t, int((90 * 24 * time.Hour).Seconds()), c.MaxAge)
			assert.True(t, c.HttpOnly)
			assert.Equal(t, http.SameSiteStrictMode, c.SameSite)
		}
	}
	require.True(t, reSignedIn, "the session's 90 days ended inside the loop, which is what it tests")
	require.Equal(t, current, ada.markers(t), "the browser still holds the marker on day 100")
	var lastUsed time.Time
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT last_used_at FROM devices`).Scan(&lastUsed))
	assert.WithinDuration(t, s.clock.Now(), lastUsed.UTC(), 24*time.Hour, "each renewal pushes the device's last use back")

	// Somebody pauses the email from elsewhere; the member signs out and in
	// again on the same device and is not held up.
	s.exhaustEmail(t, "ada@example.com", 8)
	out := s.asBrowser(t, ada, http.MethodDelete, "/api/v1/session", "")
	require.Equal(t, http.StatusNoContent, out.Code)
	ada.learn(out)
	rec := s.signInAs(t, ada, home, "ada@example.com", testPassword)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	requireRefusal(t, s.signInAs(t, newBrowser(), home, "ada@example.com", testPassword), http.StatusTooManyRequests, "too_many_attempts")
}

// A request that does not renew the session does not send the cookie again,
// and neither does one that carries none.
func TestTheDevicesCookieIsSentAgainOnlyWithARenewedSession(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	rec := s.asBrowser(t, ada, http.MethodGet, "/api/v1/me", "")
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Nil(t, deviceCookie(rec), "the session was renewed a moment ago")
	s.clock.Advance(2 * time.Hour)
	rec = s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(ada.session()))
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Nil(t, deviceCookie(rec), "no devices cookie came with the request: nothing to send again")
	rec = s.asBrowser(t, ada, http.MethodGet, "/api/v1/me", "")
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Nil(t, deviceCookie(rec), "renewed an instant ago by the request before")
	s.clock.Advance(2 * time.Hour)
	rec = s.asBrowser(t, ada, http.MethodGet, "/api/v1/me", "")
	require.Equal(t, http.StatusOK, rec.Code)
	require.NotNil(t, deviceCookie(rec), "renewed again")
}

// Starting an eleventh device ends the oldest device's session and deletes it;
// removing that device from another one marks it and ends the same session.
// They take the member's devices before their sessions both, so that they
// wait for each other instead of deadlocking (one request would answer 500).
func TestEvictingADeviceAndRemovingItAtTheSameTimeNeverFail(t *testing.T) {
	s, hooks := hooked(t, func() appStack { return newAppStack(t, proxiedConfig()) })
	ada := s.newMember(t, "ada@example.com")
	browsers := []*browser{ada}
	for i := range 9 {
		s.clock.Advance(time.Minute)
		b := newBrowser()
		require.Equal(t, http.StatusOK, s.signInAs(t, b, fmt.Sprintf("198.51.100.%d", 30+i), "ada@example.com", testPassword).Code)
		browsers = append(browsers, b)
	}
	oldest := s.deviceIDOf(t, ada)
	newest := browsers[len(browsers)-1]
	s.clock.Advance(time.Minute)

	var (
		wg      sync.WaitGroup
		removal *httptest.ResponseRecorder
	)
	// The eleventh sign-in has just ended the oldest device's session: while it
	// goes on, the newest device removes the oldest one.
	hooks.afterEnd = func() {
		wg.Go(func() {
			removal = s.asBrowser(t, newest, http.MethodDelete, "/api/v1/devices/"+oldest.String(), "")
		})
		s.waitForALockWait(t, 1)
	}
	eleventh := newBrowser()
	rec := s.signInAs(t, eleventh, "198.51.100.60", "ada@example.com", testPassword)
	wg.Wait()
	require.Equal(t, http.StatusOK, rec.Code, "the sign-in is never the one refused: %s", rec.Body.String())
	require.NotNil(t, removal, "the removal ran")
	assert.Contains(t, []int{http.StatusNoContent, http.StatusNotFound}, removal.Code, "the removal finds the device gone or removes it, never fails: %s", removal.Body.String())
	assert.Len(t, s.listDevices(t, eleventh), 10)
	assert.Equal(t, http.StatusUnauthorized, s.asBrowser(t, ada, http.MethodGet, "/api/v1/me", "").Code, "the oldest device's session ended")
}

// A removal asked while the eleventh sign-in is counting the member's devices
// waits for it (both take the member's row exclusively), then removes its
// device: the sign-in displaced the oldest device as the limit asks, and no
// other device is signed out for it.
func TestARemovalDuringTheEleventhSignInWaitsAndDisplacesNoOtherDevice(t *testing.T) {
	s, hooks := hooked(t, func() appStack { return newAppStack(t, proxiedConfig()) })
	ada := s.newMember(t, "ada@example.com")
	browsers := []*browser{ada}
	for i := range 9 {
		s.clock.Advance(time.Minute)
		b := newBrowser()
		require.Equal(t, http.StatusOK, s.signInAs(t, b, fmt.Sprintf("198.51.100.%d", 30+i), "ada@example.com", testPassword).Code)
		browsers = append(browsers, b)
	}
	// Not the oldest, and not the browser that removes it.
	removed := s.deviceIDOf(t, browsers[4])
	newest := browsers[len(browsers)-1]
	s.clock.Advance(time.Minute)

	var (
		wg      sync.WaitGroup
		removal *httptest.ResponseRecorder
	)
	hooks.afterCurrent = func() {
		wg.Go(func() {
			removal = s.asBrowser(t, newest, http.MethodDelete, "/api/v1/devices/"+removed.String(), "")
		})
		s.waitForALockWait(t, 1) // the removal waits for the sign-in's hold of the member
	}
	eleventh := newBrowser()
	rec := s.signInAs(t, eleventh, "198.51.100.60", "ada@example.com", testPassword)
	wg.Wait()
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	require.NotNil(t, removal, "the removal ran")
	require.Equal(t, http.StatusNoContent, removal.Code, removal.Body.String())
	assert.Len(t, s.listDevices(t, eleventh), 9, "ten, the oldest displaced by the limit, one removed")
	assert.Equal(t, http.StatusUnauthorized, s.asBrowser(t, ada, http.MethodGet, "/api/v1/me", "").Code, "the oldest device's session ended")
	for i, b := range browsers[1:] {
		if i+1 != 4 {
			assert.Equal(t, http.StatusOK, s.asBrowser(t, b, http.MethodGet, "/api/v1/me", "").Code, "browser %d is still signed in", i+1)
		}
	}
}

// A session an older version made after the upgrade has no device; the next
// time it is renewed it is given one, so that it is listed, removable and
// counted.
func TestASessionWithoutADeviceIsGivenOneWhenItIsRenewed(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")

	raw := make([]byte, 32)
	_, err := rand.Read(raw)
	require.NoError(t, err)
	token := base64.RawURLEncoding.EncodeToString(raw)
	sum := sha256.Sum256(raw)
	now := s.clock.Now()
	_, err = s.superuser.Exec(t.Context(), `INSERT INTO sessions (token_hash, member_id, household_id, created_at, last_used_at, expires_at)
		SELECT $1, member_id, household_id, $2, $2, $3 FROM credentials WHERE email = 'ada@example.com'`, sum[:], now, now.Add(service30Days))
	require.NoError(t, err)
	old := &http.Cookie{Name: s.cookieName, Value: token}
	require.Len(t, s.listDevices(t, ada), 1, "an old session is not listed: it has no device")

	s.clock.Advance(2 * time.Hour)
	require.Equal(t, http.StatusOK, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(old)).Code)
	list := s.listDevices(t, ada)
	require.Len(t, list, 2, "listed now")
	var adopted gen.Device
	for _, d := range list {
		if !d.Current {
			adopted = d
		}
	}
	assert.True(t, adopted.SignedIn)
	assert.Equal(t, gen.BrowserFamilyOther, adopted.Browser)
	assert.Equal(t, gen.SystemFamilyOther, adopted.System)
	var remembered bool
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT marker_hash IS NOT NULL FROM devices WHERE id = $1`, adopted.Id).Scan(&remembered))
	assert.False(t, remembered, "it has no marker: a sign-in on it is an ordinary one")

	// It does not get a second device at the next renewal.
	s.clock.Advance(2 * time.Hour)
	require.Equal(t, http.StatusOK, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(old)).Code)
	assert.Len(t, s.listDevices(t, ada), 2)
	assert.Equal(t, 2, s.rows(t, "devices"))

	// Removable: its session ends.
	require.Equal(t, http.StatusNoContent, s.asBrowser(t, ada, http.MethodDelete, "/api/v1/devices/"+adopted.Id.String(), "").Code)
	assert.Equal(t, http.StatusUnauthorized, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(old)).Code)
}

// service30Days is the session lifetime, as the tests seed a session by hand.
const service30Days = 30 * 24 * time.Hour

// A device taken in by a session an older version made counts toward the
// limit: the eleventh evicts the least recently used.
func TestAnAdoptedDeviceCountsTowardTheLimit(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	for i := range 8 {
		s.clock.Advance(time.Minute)
		require.Equal(t, http.StatusOK, s.signInAs(t, newBrowser(), fmt.Sprintf("198.51.100.%d", 30+i), "ada@example.com", testPassword).Code)
	}
	raw := make([]byte, 32)
	_, err := rand.Read(raw)
	require.NoError(t, err)
	sum := sha256.Sum256(raw)
	now := s.clock.Now()
	_, err = s.superuser.Exec(t.Context(), `INSERT INTO sessions (token_hash, member_id, household_id, created_at, last_used_at, expires_at)
		SELECT $1, member_id, household_id, $2, $2, $3 FROM credentials WHERE email = 'ada@example.com'`, sum[:], now, now.Add(service30Days))
	require.NoError(t, err)
	s.clock.Advance(2 * time.Hour)
	require.Equal(t, http.StatusOK, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", s.cookieName+"="+base64.RawURLEncoding.EncodeToString(raw)).Code)
	require.Len(t, s.listDevices(t, ada), 10, "nine of the member's own and the adopted one")
	last := newBrowser()
	require.Equal(t, http.StatusOK, s.signInAs(t, last, "198.51.100.90", "ada@example.com", testPassword).Code)
	assert.Len(t, s.listDevices(t, last), 10, "the eleventh took the place of the one used longest ago")
}

// seedDevices gives the member of the email n more current devices, without
// sessions, the first used d ago and each of the others a minute later.
func (s appStack) seedDevices(t *testing.T, email string, n int, ago time.Duration) {
	t.Helper()
	at := s.clock.Now().Add(-ago)
	_, err := s.superuser.Exec(t.Context(), `INSERT INTO devices (id, household_id, member_id, browser, system, created_at, last_used_at)
		SELECT gen_random_uuid(), c.household_id, c.member_id, 'other', 'other', $2::timestamptz + g * interval '1 minute', $2::timestamptz + g * interval '1 minute'
		FROM credentials c, generate_series(1, $3) AS g WHERE c.email = $1`, email, at, n)
	require.NoError(t, err)
}

func (s appStack) currentDevices(t *testing.T) int {
	t.Helper()
	return s.rows(t, "devices WHERE removed_at IS NULL")
}

// A member who has more than ten devices (after an upgrade that gave every
// session one) sees every one of them, and the next sign-in ends the surplus,
// the least recently used first, never the device signing in.
func TestAMemberOverTheLimitSeesEveryDeviceAndEndsAtTenAtTheNextSignIn(t *testing.T) {
	t.Run("a new device", func(t *testing.T) {
		s := newAppStack(t, proxiedConfig())
		ada := s.newMember(t, "ada@example.com")
		s.clock.Advance(time.Hour)
		s.seedDevices(t, "ada@example.com", 12, 10*time.Minute)
		list := s.listDevices(t, ada)
		assert.Len(t, list, 13, "nothing is hidden")
		assert.True(t, list[0].Current)

		fresh := newBrowser()
		require.Equal(t, http.StatusOK, s.signInAs(t, fresh, home, "ada@example.com", testPassword).Code)
		assert.Equal(t, 10, s.currentDevices(t))
		assert.Len(t, s.listDevices(t, fresh), 10)
		// Ada's own device was used when she listed them, so the four used
		// longest ago were the first four seeded.
		assert.Equal(t, http.StatusOK, s.asBrowser(t, ada, http.MethodGet, "/api/v1/me", "").Code)
		var oldestLeft time.Time
		require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT min(last_used_at) FROM devices`).Scan(&oldestLeft))
		assert.Equal(t, s.clock.Now().Add(-10*time.Minute+5*time.Minute).Unix(), oldestLeft.Unix(), "the fifth seeded is the oldest left")
	})
	t.Run("a device that is itself the least recently used", func(t *testing.T) {
		s := newAppStack(t, proxiedConfig())
		ada := s.newMember(t, "ada@example.com")
		mine := s.deviceIDOf(t, ada)
		s.clock.Advance(time.Hour)
		s.seedDevices(t, "ada@example.com", 12, 10*time.Minute)
		// Signing in with her own marker renews it: she is never the one that goes.
		require.Equal(t, http.StatusOK, s.signInAs(t, ada, home, "ada@example.com", testPassword).Code)
		assert.Equal(t, 10, s.currentDevices(t))
		var present bool
		require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT EXISTS (SELECT 1 FROM devices WHERE id = $1 AND removed_at IS NULL)`, mine).Scan(&present))
		assert.True(t, present, "the device signing in is never evicted")
		assert.Equal(t, http.StatusOK, s.asBrowser(t, ada, http.MethodGet, "/api/v1/me", "").Code)
	})
}

// A marker that belongs to nothing does not push out one that is alive: with
// the cookie full, the sign-in drops a marker that matches no device of the
// household before the oldest.
func TestADeadMarkerDoesNotPushOutALiveOne(t *testing.T) {
	s := newInviteAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	owner := membersAPI{s, ada.session()}
	owner.invite(t, "Sam", "sam@example.com")
	sam := newBrowser()
	rec := s.call(t, http.MethodPost, acceptInvitePath, confirmBody(t, inviteToken(t, s.mailbox.receive(t)), testPassword))
	require.Equal(t, http.StatusCreated, rec.Code)
	sam.learn(rec)
	samMarker := sam.markers(t)[0]

	dead := make([]string, 4)
	for i := range dead {
		m, _, err := device.NewMarker()
		require.NoError(t, err)
		dead[i] = m
	}
	shared := newBrowser()
	shared.cookies[api.DevicesCookieName] = &http.Cookie{Name: api.DevicesCookieName, Value: device.Format(append([]string{samMarker}, dead...))}

	// The sign-in is an ordinary one for ada: her marker is not in the cookie.
	rec = s.signInAs(t, shared, home, "ada@example.com", testPassword)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	held := shared.markers(t)
	require.Len(t, held, device.MaxMarkers)
	assert.Contains(t, held, samMarker, "sam's live marker is kept")
	assert.NotContains(t, held, dead[0], "the first dead one gave way")
	assert.Equal(t, dead[1:], held[1:4])

	// With room in the cookie nothing is looked at and nothing is dropped.
	few := newBrowser()
	few.cookies[api.DevicesCookieName] = &http.Cookie{Name: api.DevicesCookieName, Value: device.Format(dead[:2])}
	require.Equal(t, http.StatusOK, s.signInAs(t, few, "198.51.100.44", "ada@example.com", testPassword).Code)
	assert.Equal(t, append(dead[:2:2], few.markers(t)[2]), few.markers(t))
}

// The limit of that rule: a live marker of another household is not seen from
// here, and counts as belonging to nothing.
func TestAMarkerOfAnotherHouseholdCountsAsDeadWhenTheCookieIsFull(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	s.newMember(t, "ada@example.com")
	bea := s.newMember(t, "bea@example.com")
	beaMarker := bea.markers(t)[0]
	dead := make([]string, 4)
	for i := range dead {
		m, _, err := device.NewMarker()
		require.NoError(t, err)
		dead[i] = m
	}
	shared := newBrowser()
	shared.cookies[api.DevicesCookieName] = &http.Cookie{Name: api.DevicesCookieName, Value: device.Format(append([]string{beaMarker}, dead...))}
	require.Equal(t, http.StatusOK, s.signInAs(t, shared, home, "ada@example.com", testPassword).Code)
	assert.NotContains(t, shared.markers(t), beaMarker, "it is the first that cannot be told from a dead one")
}

// A try at a device's password is turned away, and given back, while another
// try of the same device is being checked on this instance.
func TestATryTurnedAwayWhileAnotherIsBeingCheckedIsGivenBack(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	id := s.deviceIDOf(t, ada)
	release, err := s.passwords.AdmitRemembered(id.String())
	require.NoError(t, err)

	for _, password := range []string{"guess", testPassword} {
		rec := s.signInAs(t, ada.copyOf(), home, "ada@example.com", password)
		requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_attempts")
		assert.Equal(t, "1", rec.Header().Get("Retry-After"))
		assert.Nil(t, deviceCookie(rec))
	}
	assert.Zero(t, s.failuresOfTheMarkedDevice(t), "the turned-away tries were given back, not counted")
	assert.Zero(t, s.rows(t, "sign_in_throttles"))

	release()
	release() // once more: harmless
	again, err := s.passwords.AdmitRemembered(id.String())
	require.NoError(t, err, "the place was given back")
	_, err = s.passwords.AdmitRemembered(id.String())
	require.Error(t, err, "and is held by one try only: the second release did not free another")
	again()
	assert.Equal(t, http.StatusOK, s.signInAs(t, ada, home, "ada@example.com", testPassword).Code)
}

// A try turned away by the device's guard is given back even when the client
// goes away while it is: the request's own context does not decide it.
func TestAGivenBackTryIsGivenBackWhenTheClientGoesAway(t *testing.T) {
	s, hooks := hooked(t, func() appStack { return newAppStack(t, proxiedConfig()) })
	ada := s.newMember(t, "ada@example.com")
	release, err := s.passwords.AdmitRemembered(s.deviceIDOf(t, ada).String())
	require.NoError(t, err)
	defer release()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	hooks.afterLock = cancel
	s.callContext(t, ctx, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", "guess"),
		"X-Forwarded-For", home, "Cookie", ada.header())
	assert.Zero(t, s.failuresOfTheMarkedDevice(t), "the try was never checked: it is not counted")
}

// The password was right but the sign-in failed for another reason: the
// device's count starts again. The member was removed, or the password
// changed, between the check and the session: it is refused as a wrong
// password and the try stays counted.
func TestARightPasswordThatDoesNotSignInIsSettled(t *testing.T) {
	t.Run("another failure starts the count again", func(t *testing.T) {
		s, hooks := hooked(t, func() appStack { return newAppStack(t, proxiedConfig()) })
		ada := s.newMember(t, "ada@example.com")
		for range 3 {
			require.Equal(t, http.StatusUnauthorized, s.signInAs(t, ada.copyOf(), home, "ada@example.com", "guess").Code)
		}
		require.Equal(t, 3, s.failuresOfTheMarkedDevice(t))
		hooks.rotateErr = errors.New("the database went away")
		rec := s.signInAs(t, ada.copyOf(), home, "ada@example.com", testPassword)
		assert.Equal(t, http.StatusInternalServerError, rec.Code)
		assert.Nil(t, sessionCookie(rec))
		assert.Zero(t, s.failuresOfTheMarkedDevice(t), "the password was right: the count starts again")
		assert.Equal(t, http.StatusOK, s.signInAs(t, ada, home, "ada@example.com", testPassword).Code)
	})
	t.Run("a password changed since it was checked", func(t *testing.T) {
		s, hooks := hooked(t, func() appStack { return newAppStack(t, proxiedConfig()) })
		ada := s.newMember(t, "ada@example.com")
		hooks.afterSaveTries = func() {
			_, err := s.superuser.Exec(context.WithoutCancel(t.Context()), `UPDATE credentials SET password_hash = password_hash || 'x' WHERE email = 'ada@example.com'`)
			assert.NoError(t, err)
		}
		rec := s.signInAs(t, ada.copyOf(), home, "ada@example.com", testPassword)
		requireRefusal(t, rec, http.StatusUnauthorized, "invalid_credentials")
		assert.Nil(t, sessionCookie(rec))
		assert.Nil(t, deviceCookie(rec))
		assert.Equal(t, 1, s.failuresOfTheMarkedDevice(t), "refused as for a wrong password: the try stays counted")
	})
	t.Run("a member removed since it was checked", func(t *testing.T) {
		s, hooks := hooked(t, func() appStack { return newInviteAppStack(t, proxiedConfig()) })
		ada := s.newMember(t, "ada@example.com")
		membersAPI{s, ada.session()}.invite(t, "Sam", "sam@example.com")
		sam := newBrowser()
		rec := s.call(t, http.MethodPost, acceptInvitePath, confirmBody(t, inviteToken(t, s.mailbox.receive(t)), testPassword))
		require.Equal(t, http.StatusCreated, rec.Code)
		sam.learn(rec)
		hooks.afterSaveTries = func() {
			_, err := s.superuser.Exec(context.WithoutCancel(t.Context()),
				`UPDATE members SET deleted_at = now(), deleted_by = (SELECT id FROM members WHERE owner) WHERE NOT owner`)
			assert.NoError(t, err)
		}
		rec = s.signInAs(t, sam.copyOf(), home, "sam@example.com", testPassword)
		requireRefusal(t, rec, http.StatusUnauthorized, "invalid_credentials")
		assert.Nil(t, sessionCookie(rec))
		var failures int
		require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT d.failures FROM devices d JOIN credentials c ON c.member_id = d.member_id WHERE c.email = 'sam@example.com'`).Scan(&failures))
		assert.Equal(t, 1, failures, "refused as for a wrong password: the try stays counted")
	})
}

// A right password starts the device's count again at once, not after an hour.
func TestARightPasswordClearsTheDevicesCountAtOnce(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	for range 4 {
		require.Equal(t, http.StatusUnauthorized, s.signInAs(t, ada.copyOf(), home, "ada@example.com", "guess").Code)
	}
	require.Equal(t, http.StatusOK, s.signInAs(t, ada, home, "ada@example.com", testPassword).Code)
	assert.Zero(t, s.failuresOfTheMarkedDevice(t))
	for i := range 4 {
		require.Equal(t, http.StatusUnauthorized, s.signInAs(t, ada.copyOf(), home, "ada@example.com", "guess").Code, "try %d after the right one", i+1)
	}
}

// A cookie of six markers is ignored whole: the request is an ordinary one.
func TestACookieOfSixMarkersIsIgnored(t *testing.T) {
	cfg := proxiedConfig()
	cfg.SignIn.EmailLimit = 8
	s := newAppStack(t, cfg)
	ada := s.newMember(t, "ada@example.com")
	markers := ada.markers(t)
	for range 5 {
		m, _, err := device.NewMarker()
		require.NoError(t, err)
		markers = append(markers, m)
	}
	six := newBrowser()
	six.cookies[api.DevicesCookieName] = &http.Cookie{Name: api.DevicesCookieName, Value: device.Format(markers)}
	s.exhaustEmail(t, "ada@example.com", 8)
	rec := s.signInAs(t, six, home, "ada@example.com", testPassword)
	requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_attempts")
	assert.Empty(t, rec.Header().Values("Set-Cookie"))
	five := newBrowser()
	five.cookies[api.DevicesCookieName] = &http.Cookie{Name: api.DevicesCookieName, Value: device.Format(markers[:5])}
	assert.Equal(t, http.StatusOK, s.signInAs(t, five, home, "ada@example.com", testPassword).Code, "five are read")
}

// Without the Secure attribute (plain-HTTP development) the cookies have the
// other names, and only the name that matches is read.
func TestTheDevicesCookieFollowsTheSecureSetting(t *testing.T) {
	cfg := proxiedConfig()
	cfg.Session.CookieSecure = false
	cfg.SignIn.EmailLimit = 8
	s := newAppStack(t, cfg)
	rec := s.completeSignup(t, "Ada", "ada@example.com", testPassword, "Europe/Paris", "en")
	var found *http.Cookie
	for _, c := range rec.Result().Cookies() { //nolint:bodyclose // a recorder's body needs no closing
		assert.NotEqual(t, api.DevicesCookieName, c.Name)
		if c.Name == api.InsecureDevicesCookieName {
			found = c
		}
	}
	require.NotNil(t, found)
	assert.False(t, found.Secure)
	assert.True(t, found.HttpOnly)
	assert.Equal(t, http.SameSiteStrictMode, found.SameSite)

	// The marker under the secure name is not read.
	wrong := newBrowser()
	wrong.cookies[api.DevicesCookieName] = &http.Cookie{Name: api.DevicesCookieName, Value: found.Value}
	s.exhaustEmail(t, "ada@example.com", 8)
	requireRefusal(t, s.signInAs(t, wrong, home, "ada@example.com", testPassword), http.StatusTooManyRequests, "too_many_attempts")
	right := newBrowser()
	right.cookies[api.InsecureDevicesCookieName] = &http.Cookie{Name: api.InsecureDevicesCookieName, Value: found.Value}
	assert.Equal(t, http.StatusOK, s.signInAs(t, right, home, "ada@example.com", testPassword).Code)
}

// The list is the others most recently used first, after this device.
func TestTheListPutsThisDeviceFirstThenTheOthersMostRecentlyUsedFirst(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	a := s.newMember(t, "ada@example.com")
	s.clock.Advance(time.Minute)
	b := newBrowser()
	require.Equal(t, http.StatusOK, s.signInAs(t, b, "198.51.100.31", "ada@example.com", testPassword).Code)
	s.clock.Advance(time.Minute)
	c := newBrowser()
	require.Equal(t, http.StatusOK, s.signInAs(t, c, "198.51.100.32", "ada@example.com", testPassword).Code)
	idA, idB, idC := s.deviceIDOf(t, a), s.deviceIDOf(t, b), s.deviceIDOf(t, c)
	// An hour on, c is used first, then b a little later: the renewal of each
	// pushes its last use back.
	s.clock.Advance(2 * time.Hour)
	require.Equal(t, http.StatusOK, s.asBrowser(t, c, http.MethodGet, "/api/v1/me", "").Code)
	s.clock.Advance(5 * time.Minute)
	require.Equal(t, http.StatusOK, s.asBrowser(t, b, http.MethodGet, "/api/v1/me", "").Code)

	got := s.listDevices(t, c)
	ids := make([]uuid.UUID, len(got))
	for i, d := range got {
		ids[i] = d.Id
	}
	assert.Equal(t, []uuid.UUID{idC, idB, idA}, ids, "this one, then the others, the most recently used first")
}

// Removing a device sends its windows to sign-in and tells the member's other
// windows to read their devices again; the eleventh device does the same to
// the one it displaces.
func TestRemovingAndDisplacingDevicesReachTheirWindows(t *testing.T) {
	t.Run("removing", func(t *testing.T) {
		s := newLiveStack(t, liveConfig())
		ada := s.createHousehold(t, "ada@example.com", "en")
		phone := s.signIn(t, "ada@example.com")
		tablet := s.signIn(t, "ada@example.com")
		var phoneID uuid.UUID
		rec := s.call(t, http.MethodGet, "/api/v1/devices", "", "Cookie", cookieHeader(phone))
		require.Equal(t, http.StatusOK, rec.Code)
		var list gen.Devices
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &list))
		for _, d := range list {
			if d.Current {
				phoneID = d.Id
			}
		}
		onPhone := s.open(t, phone)
		onTablet := s.open(t, tablet)
		// The sign-ins before published devices.changed to nobody connected.
		require.Equal(t, http.StatusNoContent, s.call(t, http.MethodDelete, "/api/v1/devices/"+phoneID.String(), "", "Cookie", cookieHeader(ada)).Code)
		assert.Equal(t, "session.ended", onPhone.next(t).typ, "the removed device's window goes to sign-in")
		assert.Equal(t, websocket.StatusNormalClosure, onPhone.closedWith(t))
		assert.Equal(t, "devices.changed", onTablet.next(t).typ, "the member's other windows read their devices again")
	})
	t.Run("displacing", func(t *testing.T) {
		s := newLiveStack(t, liveConfig())
		oldest := s.createHousehold(t, "ada@example.com", "en")
		for range 9 {
			s.clock.Advance(time.Minute)
			s.signIn(t, "ada@example.com")
		}
		s.clock.Advance(time.Minute)
		displaced := s.open(t, oldest)
		s.signIn(t, "ada@example.com")
		assert.Equal(t, "session.ended", displaced.next(t).typ)
		assert.Equal(t, websocket.StatusNormalClosure, displaced.closedWith(t))
	})
}

// What is logged about devices is ids: never a marker, its hash, or what the
// browser said about itself.
func TestTheLogsCarryDeviceIdsOnly(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	marker := ada.markers(t)[0]
	hash, ok := device.Hash(marker)
	require.True(t, ok)
	id := s.deviceIDOf(t, ada)

	s.signInAs(t, ada.copyOf(), home, "ada@example.com", "guess")
	require.Equal(t, http.StatusOK, s.signInAs(t, ada, home, "ada@example.com", testPassword).Code)
	phone := newBrowser()
	require.Equal(t, http.StatusOK, s.signInAs(t, phone, "198.51.100.31", "ada@example.com", testPassword).Code)
	require.Equal(t, http.StatusNoContent, s.asBrowser(t, phone, http.MethodDelete, "/api/v1/devices/"+id.String(), "").Code)
	for range 5 {
		s.signInAs(t, ada.copyOf(), home, "ada@example.com", "guess")
	}
	for _, m := range append(append(ada.markers(t), phone.markers(t)...), marker) {
		assert.NotContains(t, s.logs.Text(), m, "no marker")
	}
	assert.NotContains(t, s.logs.Text(), hex.EncodeToString(hash))
	assert.NotContains(t, s.logs.Text(), base64.RawURLEncoding.EncodeToString(hash))
	assert.NotContains(t, s.logs.Text(), base64.StdEncoding.EncodeToString(hash))
	assert.NotContains(t, s.logs.Text(), "Firefox/130.0", "no User-Agent")
	assert.NotContains(t, s.logs.Text(), "X11; Linux")
	assert.Contains(t, s.logs.Text(), id.String(), "the device is named by its id")
}
