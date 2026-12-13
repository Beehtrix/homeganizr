package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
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

	"github.com/homeganizr/homeganizr/backend/internal/service"
)

// Signing out everywhere else, and the 90 days a session lasts at most
// (docs/tenancy.md, "Signing out everywhere else" and "How long a session
// lasts, and how many").

const signOutOthersPath = "/api/v1/devices/sign-out-others"

// signOutOthers asks for it as the browser, and keeps what the answer sets.
func (s appStack) signOutOthers(t *testing.T, b *browser, headers ...string) *httptest.ResponseRecorder {
	t.Helper()
	rec := s.call(t, http.MethodPost, signOutOthersPath, "", append([]string{"Cookie", b.header()}, headers...)...)
	b.learn(rec)
	return rec
}

// sessionKey is the hash the database keeps of a session cookie's value.
func sessionKey(t *testing.T, c *http.Cookie) []byte {
	t.Helper()
	raw, err := base64.RawURLEncoding.DecodeString(c.Value)
	require.NoError(t, err)
	sum := sha256.Sum256(raw)
	return sum[:]
}

// sessionRow is a row of sessions as the database holds it.
type sessionRow struct {
	hash                       []byte
	created, lastUsed, expires time.Time
	device                     *uuid.UUID
}

// sessionsOf is the sessions of the member with the email.
func (s appStack) sessionsOf(t *testing.T, email string) []sessionRow {
	t.Helper()
	rows, err := s.superuser.Query(t.Context(), `SELECT s.token_hash, s.created_at, s.last_used_at, s.expires_at, s.device_id
		FROM sessions s JOIN credentials c ON c.member_id = s.member_id AND c.household_id = s.household_id WHERE c.email = $1 ORDER BY s.created_at, s.token_hash`, email)
	require.NoError(t, err)
	defer rows.Close()
	var out []sessionRow
	for rows.Next() {
		var r sessionRow
		require.NoError(t, rows.Scan(&r.hash, &r.created, &r.lastUsed, &r.expires, &r.device))
		r.created, r.lastUsed, r.expires = r.created.UTC(), r.lastUsed.UTC(), r.expires.UTC()
		out = append(out, r)
	}
	require.NoError(t, rows.Err())
	return out
}

// sessionOfCookie is the row of the session a cookie holds.
func (s appStack) sessionOfCookie(t *testing.T, email string, c *http.Cookie) (sessionRow, bool) {
	t.Helper()
	want := sessionKey(t, c)
	for _, r := range s.sessionsOf(t, email) {
		if string(r.hash) == string(want) {
			return r, true
		}
	}
	return sessionRow{}, false
}

// seedSessionWithoutDevice inserts a session of the member that has no device,
// as an instance of the previous version makes one during a rolling deploy, and
// returns its cookie.
func (s appStack) seedSessionWithoutDevice(t *testing.T, email string, created, expires time.Time) *http.Cookie {
	t.Helper()
	raw := make([]byte, 32)
	_, err := rand.Read(raw)
	require.NoError(t, err)
	sum := sha256.Sum256(raw)
	_, err = s.superuser.Exec(t.Context(), `INSERT INTO sessions (token_hash, member_id, household_id, created_at, last_used_at, expires_at)
		SELECT $1, member_id, household_id, $2, $2, $3 FROM credentials WHERE email = $4`, sum[:], created, expires, email)
	require.NoError(t, err)
	return &http.Cookie{Name: s.cookieName, Value: base64.RawURLEncoding.EncodeToString(raw)}
}

// requireSessionsBounded states the rules that bound a member's sessions
// (docs/tenancy.md, "How many"): every session belongs to a device, no two
// share one, and no member has more than ten live ones.
func (s appStack) requireSessionsBounded(t *testing.T, context string) {
	t.Helper()
	var withoutDevice, shared int
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT count(*) FILTER (WHERE device_id IS NULL), count(device_id) - count(DISTINCT device_id) FROM sessions`).Scan(&withoutDevice, &shared))
	assert.Zero(t, withoutDevice, "%s: a session without a device", context)
	assert.Zero(t, shared, "%s: two sessions on one device", context)
	now := s.clock.Now()
	rows, err := s.superuser.Query(t.Context(), `SELECT member_id, count(*) FROM sessions WHERE expires_at > $1 AND created_at > $2 GROUP BY member_id`, now, now.Add(-service.SessionMaxLife))
	require.NoError(t, err)
	defer rows.Close()
	for rows.Next() {
		var member uuid.UUID
		var n int
		require.NoError(t, rows.Scan(&member, &n))
		assert.LessOrEqual(t, n, service.MaxDevices, "%s: member %s has %d live sessions", context, member, n)
	}
	require.NoError(t, rows.Err())
}

// Every way a session starts gives it a device, and so keeps a member to at
// most ten live sessions, without a counter of its own: password sign-in,
// sign-in from a remembered device, confirming a household, joining by
// invite, a new password from an emailed link, and signing out everywhere
// else. Agent tokens start none.
func TestEveryWayASessionStartsAttachesADeviceAndStaysWithinTen(t *testing.T) {
	s := newInviteAppStack(t, proxiedConfig())

	// Confirming a household.
	ada := s.newMember(t, "ada@example.com")
	s.requireSessionsBounded(t, "household confirmation")

	// Joining by invite.
	kim, _ := s.inviteMember(t, membersAPI{s, ada.session()}, "Kim", "kim@example.com")
	require.NotNil(t, kim)
	s.requireSessionsBounded(t, "joining by invite")

	// Password sign-in from many browsers: the eleventh and later give way.
	var browsers []*browser
	for i := range 13 {
		b := newBrowser()
		require.Equal(t, http.StatusOK, s.signInAs(t, b, fmt.Sprintf("198.51.100.%d", 20+i), "ada@example.com", testPassword).Code)
		browsers = append(browsers, b)
		s.requireSessionsBounded(t, fmt.Sprintf("password sign-in %d", i+1))
		s.clock.Advance(time.Minute)
	}
	assert.Equal(t, service.MaxDevices, len(s.sessionsOf(t, "ada@example.com")))

	// Sign-in from a remembered device replaces that device's session.
	last := browsers[len(browsers)-1]
	require.Equal(t, http.StatusNoContent, s.asBrowser(t, last, http.MethodDelete, "/api/v1/session", "").Code)
	last.learn(s.asBrowser(t, last, http.MethodDelete, "/api/v1/session", ""))
	require.Equal(t, http.StatusOK, s.signInAs(t, last, "198.51.100.90", "ada@example.com", testPassword).Code)
	s.requireSessionsBounded(t, "sign-in from a remembered device")
	require.Equal(t, http.StatusOK, s.signInAs(t, last, "198.51.100.91", "ada@example.com", testPassword).Code, "signing in again on a signed-in device")
	s.requireSessionsBounded(t, "sign-in again on the same device")

	// A new password from an emailed link: one session remains.
	s.askedReset(t, "ada@example.com")
	resetting := last.devicesOnly() // a browser that holds a marker, and is signed out
	rec := s.resetPassword(t, resetToken(t, s.mailbox.receive(t)), "another long password", "Cookie", resetting.header())
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	resetting.learn(rec)
	require.NotNil(t, resetting.session())
	s.requireSessionsBounded(t, "password reset")
	assert.Len(t, s.sessionsOf(t, "ada@example.com"), 1)

	// Signing out everywhere else.
	other := newBrowser()
	require.Equal(t, http.StatusOK, s.signInAs(t, other, "198.51.100.92", "ada@example.com", "another long password").Code)
	s.requireSessionsBounded(t, "sign-in after the reset")
	require.Equal(t, http.StatusNoContent, s.signOutOthers(t, resetting).Code)
	s.requireSessionsBounded(t, "signing out everywhere else")
	assert.Len(t, s.sessionsOf(t, "ada@example.com"), 1)
}

// Many sign-ins of one member at once, from different browsers, never leave
// more than ten live sessions, nor two on one device.
func TestManySignInsAtOnceLeaveAtMostTenSessions(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	s.newMember(t, "ada@example.com")
	const n = 16
	var (
		wg    sync.WaitGroup
		start = make(chan struct{})
		mu    sync.Mutex
		codes = map[int]int{}
	)
	for i := range n {
		wg.Go(func() {
			<-start
			rec := s.signInAs(t, newBrowser(), fmt.Sprintf("198.51.100.%d", 100+i), "ada@example.com", testPassword)
			mu.Lock()
			codes[rec.Code]++
			mu.Unlock()
		})
	}
	close(start)
	wg.Wait()
	assert.Equal(t, map[int]int{http.StatusOK: n}, codes, "a sign-in is never refused for the limit")
	s.requireSessionsBounded(t, "concurrent sign-ins")
	assert.Equal(t, service.MaxDevices, len(s.sessionsOf(t, "ada@example.com")), "ten remain: the ones used longest ago gave way")
}

// An agent token is not a session: using one creates no session row.
func TestAgentTokensStartNoSession(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	secret := agentsAPI{s, ada.session()}.create(t, `{"name":"Bot","access":"read"}`).Secret
	before := s.rows(t, "sessions")
	session := agent(t, s.served(t), secret)
	assert.NotEmpty(t, listTools(t, session))
	assert.Equal(t, before, s.rows(t, "sessions"), "the agent started no session")
	assert.Equal(t, before, s.rows(t, "devices"), "and no device")
}

// Signing out everywhere else, as the member's other devices, the other
// members of the household and the other households see it.
func TestSigningOutEverywhereElseEndsEveryOtherDeviceAndNothingElse(t *testing.T) {
	s := newLiveStack(t, liveConfig())
	s.alignInviteClock(t)
	laptop := s.newMember(t, "ada@example.com")
	phone, tablet := newBrowser(), newBrowser()
	require.Equal(t, http.StatusOK, s.signInAs(t, phone, "198.51.100.20", "ada@example.com", testPassword).Code)
	require.Equal(t, http.StatusOK, s.signInAs(t, tablet, "198.51.100.21", "ada@example.com", testPassword).Code)
	patCookie, _ := s.inviteMember(t, membersAPI{s.appStack, laptop.session()}, "Pat", "pat@example.com")
	beaCookie := s.createHousehold(t, "bea@example.com", "en")

	laptopLive := s.open(t, laptop.session())
	phoneLive := s.open(t, phone.session())
	tabletLive := s.open(t, tablet.session())
	patLive := s.open(t, patCookie)
	beaLive := s.open(t, beaCookie)
	patSessions, beaSessions := s.sessionsOf(t, "pat@example.com"), s.sessionsOf(t, "bea@example.com")
	devicesBefore := func(email string) int {
		var n int
		require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT count(*) FROM devices d JOIN credentials c ON c.member_id = d.member_id WHERE c.email = $1 AND d.removed_at IS NULL`, email).Scan(&n))
		return n
	}
	patDevices, beaDevices := devicesBefore("pat@example.com"), devicesBefore("bea@example.com")
	oldLaptop := laptop.copyOf()
	askingDevice := s.deviceIDOf(t, laptop)

	rec := s.signOutOthers(t, laptop)
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	assert.Empty(t, rec.Body.String())
	newSession := sessionCookie(rec)
	require.NotNil(t, newSession, "the session cookie is set")
	assert.NotEqual(t, oldLaptop.session().Value, newSession.Value)
	assert.True(t, newSession.HttpOnly)
	assert.NotNil(t, deviceCookie(rec), "and the devices cookie")

	// Every window on an ended session is told, the asking browser's old one
	// included, and the connection closed.
	for name, l := range map[string]*liveClient{"laptop": laptopLive, "phone": phoneLive, "tablet": tabletLive} {
		assert.Equal(t, "session.ended", l.next(t).typ, name)
		assert.Equal(t, websocket.StatusNormalClosure, l.closedWith(t), name)
	}
	// Nobody else is told anything.
	for name, l := range map[string]*liveClient{"another member": patLive, "another household": beaLive} {
		select {
		case e := <-l.events:
			t.Fatalf("%s heard something: %s %v", name, e.msg.raw, e.err)
		case <-time.After(300 * time.Millisecond):
		}
	}

	// The other devices are signed out at once.
	assert.Equal(t, http.StatusUnauthorized, s.asBrowser(t, phone, http.MethodGet, "/api/v1/me", "").Code)
	assert.Equal(t, http.StatusUnauthorized, s.asBrowser(t, tablet, http.MethodGet, "/api/v1/me", "").Code)
	// So is the asking browser's old session; its new one works.
	assert.Equal(t, http.StatusUnauthorized, s.asBrowser(t, oldLaptop.devicesOnlyWith(oldLaptop.session()), http.MethodGet, "/api/v1/me", "").Code)
	assert.Equal(t, http.StatusOK, s.asBrowser(t, laptop, http.MethodGet, "/api/v1/me", "").Code)

	// Ada has this device only, signed in; it is the device that asked.
	list := s.listDevices(t, laptop)
	require.Len(t, list, 1)
	assert.True(t, list[0].Current)
	assert.True(t, list[0].SignedIn)
	assert.Equal(t, askingDevice, list[0].Id, "the device is the same one")
	assert.Len(t, s.sessionsOf(t, "ada@example.com"), 1)
	s.requireSessionsBounded(t, "signing out everywhere else")
	var marked int
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT count(*) FROM devices d JOIN credentials c ON c.member_id = d.member_id
		WHERE c.email = 'ada@example.com' AND d.removed_at IS NOT NULL AND d.removed_by = d.member_id AND d.marker_hash IS NULL`).Scan(&marked))
	assert.Equal(t, 2, marked, "the phone and the tablet are marked removed, by the member, their markers erased")

	// Another member of the household and another household are untouched.
	assert.Equal(t, patSessions, s.sessionsOf(t, "pat@example.com"))
	assert.Equal(t, beaSessions, s.sessionsOf(t, "bea@example.com"))
	assert.Equal(t, patDevices, devicesBefore("pat@example.com"))
	assert.Equal(t, beaDevices, devicesBefore("bea@example.com"))
	assert.Equal(t, http.StatusOK, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(patCookie)).Code)
	assert.Equal(t, http.StatusOK, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(beaCookie)).Code)

	// The member's screens are told to read their devices again, once every
	// ended session was told (every window of the member was on one of them,
	// so none is left to hear it: a window opened since reads them anyway).
	require.Eventually(t, func() bool {
		for _, l := range s.logs.Find("live event published") {
			if l.Str("message_type") == "devices.changed" {
				return true
			}
		}
		return false
	}, 5*time.Second, 5*time.Millisecond, "devices.changed was published to the member")
	require.Eventually(t, func() bool { return len(s.logs.Find("member signed out everywhere else")) == 1 }, 5*time.Second, 5*time.Millisecond)
	line := s.logs.One("member signed out everywhere else")
	assert.Equal(t, "INFO", line.Level)
	assert.NotEmpty(t, line.Str("member_id"))
	assert.Equal(t, askingDevice.String(), line.Str("device_id"))
	assert.NotContains(t, fmt.Sprint(line.Attrs), newSession.Value, "never a token")
}

// devicesOnlyWith is a browser holding the devices cookie and one session
// cookie.
func (b *browser) devicesOnlyWith(session *http.Cookie) *browser {
	out := b.devicesOnly()
	cp := *session
	out.cookies[cp.Name] = &cp
	return out
}

// What the asking browser held before stops working, for being signed in and
// for being remembered; what the other devices held no longer remembers them;
// a session that has no device ends too.
func TestSigningOutEverywhereElseReplacesWhatTheBrowserHolds(t *testing.T) {
	cfg := proxiedConfig()
	cfg.SignIn.EmailLimit = 8
	s := newAppStack(t, cfg)
	laptop := s.newMember(t, "ada@example.com")
	phone := newBrowser()
	require.Equal(t, http.StatusOK, s.signInAs(t, phone, "198.51.100.20", "ada@example.com", testPassword).Code)
	deviceless := s.seedSessionWithoutDevice(t, "ada@example.com", s.clock.Now(), s.clock.Now().Add(service.SessionLifetime))
	oldLaptop, oldPhone := laptop.copyOf(), phone.copyOf()
	oldMarker := laptop.markers(t)

	require.Equal(t, http.StatusNoContent, s.signOutOthers(t, laptop).Code)
	assert.NotEqual(t, oldMarker, laptop.markers(t), "a new marker for this device")
	require.Len(t, laptop.markers(t), 1)

	assert.Equal(t, http.StatusUnauthorized, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(deviceless)).Code, "a session with no device ended too")
	assert.Equal(t, http.StatusUnauthorized, s.asBrowser(t, oldPhone, http.MethodGet, "/api/v1/me", "").Code)
	assert.Equal(t, http.StatusUnauthorized, s.asBrowser(t, oldLaptop, http.MethodGet, "/api/v1/me", "").Code, "the old session cookie of the asking browser")
	s.requireSessionsBounded(t, "after")

	// Remembered or not shows while the email is paused: the ordinary path is
	// refused, the remembered one is not.
	s.exhaustEmail(t, "ada@example.com", 8)
	requireRefusal(t, s.signInAs(t, newBrowser(), home, "ada@example.com", testPassword), http.StatusTooManyRequests, "too_many_attempts")
	requireRefusal(t, s.signInAs(t, oldLaptop.devicesOnly(), home, "ada@example.com", testPassword), http.StatusTooManyRequests, "too_many_attempts")
	requireRefusal(t, s.signInAs(t, oldPhone.devicesOnly(), home, "ada@example.com", testPassword), http.StatusTooManyRequests, "too_many_attempts")
	assert.Equal(t, http.StatusOK, s.signInAs(t, laptop.devicesOnly(), home, "ada@example.com", testPassword).Code, "the new marker is the remembered path")
}

// A session without a device that asks is given one, as a session start does,
// and still carries its own start.
func TestSigningOutEverywhereElseFromASessionWithoutADevice(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	s.newMember(t, "ada@example.com")
	s.clock.Advance(20 * 24 * time.Hour)
	created := s.clock.Now().Add(-5 * 24 * time.Hour)
	old := s.seedSessionWithoutDevice(t, "ada@example.com", created, s.clock.Now().Add(25*24*time.Hour))
	asker := newBrowser()
	asker.cookies[old.Name] = old

	rec := s.signOutOthers(t, asker)
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	row, ok := s.sessionOfCookie(t, "ada@example.com", asker.session())
	require.True(t, ok)
	require.NotNil(t, row.device, "it has a device now")
	assert.True(t, row.created.Equal(created.UTC()), "the start of the session it replaces: %v", row.created)
	assert.Len(t, s.sessionsOf(t, "ada@example.com"), 1)
	assert.Len(t, asker.markers(t), 1)
	assert.Equal(t, http.StatusUnauthorized, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(old)).Code)
	assert.Equal(t, http.StatusOK, s.asBrowser(t, asker, http.MethodGet, "/api/v1/me", "").Code)
}

// Asking does not buy time: the new session starts when the old one did, and
// ends no later than 90 days after.
func TestSigningOutEverywhereElseDoesNotMoveTheAbsoluteEnd(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	laptop := s.newMember(t, "ada@example.com")
	start := s.clock.Now()
	use := func() { require.Equal(t, http.StatusOK, s.asBrowser(t, laptop, http.MethodGet, "/api/v1/me", "").Code) }

	for range 2 {
		s.clock.Advance(10 * 24 * time.Hour)
		use()
	}
	before, ok := s.sessionOfCookie(t, "ada@example.com", laptop.session())
	require.True(t, ok)
	require.True(t, before.created.Equal(start))
	rec := s.signOutOthers(t, laptop)
	require.Equal(t, http.StatusNoContent, rec.Code)
	after, ok := s.sessionOfCookie(t, "ada@example.com", laptop.session())
	require.True(t, ok)
	assert.True(t, after.created.Equal(before.created), "the start of the session it replaces")
	assert.True(t, after.lastUsed.Equal(s.clock.Now()), "used now")
	assert.True(t, after.expires.Equal(s.clock.Now().Add(service.SessionLifetime)), "30 days from now, as a renewal")
	assert.Equal(t, int(service.SessionLifetime.Seconds()), sessionCookie(rec).MaxAge)

	// Near the end, a stolen session asking over and over never gets past it.
	for range 6 {
		s.clock.Advance(10 * 24 * time.Hour)
		require.Equal(t, http.StatusNoContent, s.signOutOthers(t, laptop).Code)
	}
	last, ok := s.sessionOfCookie(t, "ada@example.com", laptop.session())
	require.True(t, ok)
	end := start.Add(service.SessionMaxLife)
	assert.True(t, last.created.Equal(start))
	assert.True(t, last.expires.Equal(end), "ends where the first sign-in's 90 days end: %v", last.expires)
	assert.Equal(t, int(end.Sub(s.clock.Now()).Seconds()), laptop.session().MaxAge, "the cookie is not kept past the end")
	s.clock.Advance(end.Sub(s.clock.Now()))
	assert.Equal(t, http.StatusUnauthorized, s.asBrowser(t, laptop, http.MethodGet, "/api/v1/me", "").Code, "90 days after the sign-in")
	assert.Equal(t, http.StatusUnauthorized, s.signOutOthers(t, laptop).Code, "and asking then changes nothing")
}

// Refused, it changes nothing.
func TestSigningOutEverywhereElseRefusals(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	laptop := s.newMember(t, "ada@example.com")
	phone := newBrowser()
	require.Equal(t, http.StatusOK, s.signInAs(t, phone, "198.51.100.20", "ada@example.com", testPassword).Code)
	snapshot := func() string {
		var out string
		require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT
			coalesce((SELECT string_agg(encode(token_hash, 'hex') || coalesce(device_id::text, '') || expires_at::text, ',' ORDER BY token_hash) FROM sessions), '') || '|' ||
			coalesce((SELECT string_agg(id::text || coalesce(encode(marker_hash, 'hex'), '') || coalesce(removed_at::text, ''), ',' ORDER BY id) FROM devices), '')`).Scan(&out))
		return out
	}
	before := snapshot()

	// From another site, the cookie-setting operation is refused outright.
	rec := s.call(t, http.MethodPost, signOutOthersPath, "", "Cookie", laptop.header(), "Sec-Fetch-Site", "cross-site")
	requireRefusal(t, rec, http.StatusForbidden, "cross_origin")
	assert.Empty(t, rec.Header().Values("Set-Cookie"))
	rec = s.call(t, http.MethodPost, signOutOthersPath, "", "Cookie", laptop.header(), "Origin", "https://evil.example")
	requireRefusal(t, rec, http.StatusForbidden, "cross_origin")
	assert.Equal(t, before, snapshot())

	// Without a session.
	requireRefusal(t, s.call(t, http.MethodPost, signOutOthersPath, ""), http.StatusUnauthorized, "not_signed_in")
	requireRefusal(t, s.call(t, http.MethodPost, signOutOthersPath, "", "Cookie", s.cookieName+"=nonsense"), http.StatusUnauthorized, "not_signed_in")

	// A GET reaches nothing.
	rec = s.asBrowser(t, laptop, http.MethodGet, signOutOthersPath, "")
	assert.Contains(t, []int{http.StatusMethodNotAllowed, http.StatusNotFound}, rec.Code)
	assert.Equal(t, before, snapshot())
	assert.Equal(t, http.StatusOK, s.asBrowser(t, phone, http.MethodGet, "/api/v1/me", "").Code)

	// The limit is the member's, shared with removing a device.
	var last *httptest.ResponseRecorder
	for range service.DeviceWriteBurst + 1 {
		last = s.signOutOthers(t, laptop)
	}
	e := requireRefusal(t, last, http.StatusTooManyRequests, "too_many_requests")
	assert.NotEmpty(t, e.Message)
	assert.NotEmpty(t, last.Header().Get("Retry-After"))
	requireRefusal(t, s.asBrowser(t, laptop, http.MethodDelete, "/api/v1/devices/"+uuid.NewString(), ""), http.StatusTooManyRequests, "too_many_requests")
	assert.Equal(t, http.StatusOK, s.asBrowser(t, laptop, http.MethodGet, "/api/v1/me", "").Code, "a refused ask leaves the session as it was")
}

// A session used every hour still ends 90 days after it started, and nothing
// pushes its end, or its cookie's, past it; the device stays remembered.
func TestASessionUsedEveryHourEndsAtNinetyDays(t *testing.T) {
	cfg := proxiedConfig()
	cfg.SignIn.EmailLimit = 8
	s := newAppStack(t, cfg)
	laptop := s.newMember(t, "ada@example.com")
	start := s.clock.Now()
	end := start.Add(service.SessionMaxLife)

	for hour := 1; s.clock.Now().Add(time.Hour).Before(end); hour++ {
		s.clock.Advance(time.Hour)
		rec := s.asBrowser(t, laptop, http.MethodGet, "/api/v1/me", "")
		require.Equal(t, http.StatusOK, rec.Code, "hour %d", hour)
		if c := sessionCookie(rec); c != nil {
			laptop.learn(rec)
			assert.LessOrEqual(t, time.Duration(c.MaxAge)*time.Second, end.Sub(s.clock.Now()), "hour %d: the cookie outlives the session", hour)
			assert.LessOrEqual(t, c.MaxAge, int(service.SessionLifetime.Seconds()))
		}
		if hour%24 == 0 {
			row, ok := s.sessionOfCookie(t, "ada@example.com", laptop.session())
			require.True(t, ok, "hour %d", hour)
			assert.False(t, row.expires.After(end), "hour %d: the end %v is past the absolute end %v", hour, row.expires, end)
			assert.True(t, row.created.Equal(start), "a renewal never gives a new start")
		}
	}
	row, ok := s.sessionOfCookie(t, "ada@example.com", laptop.session())
	require.True(t, ok)
	assert.True(t, row.expires.Equal(end), "renewed to the absolute end and no further: %v", row.expires)

	s.clock.Advance(end.Sub(s.clock.Now()))
	requireRefusal(t, s.asBrowser(t, laptop, http.MethodGet, "/api/v1/me", ""), http.StatusUnauthorized, "not_signed_in")
	assert.Empty(t, s.sessionsOf(t, "ada@example.com"), "the session was deleted when it was refused")

	// The device is still remembered: signing in there is the remembered path,
	// held up by nobody else's tries.
	s.exhaustEmail(t, "ada@example.com", 8)
	requireRefusal(t, s.signInAs(t, newBrowser(), home, "ada@example.com", testPassword), http.StatusTooManyRequests, "too_many_attempts")
	rec := s.signInAs(t, laptop.devicesOnly(), home, "ada@example.com", testPassword)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
}

// A session that exists from before the rule, whose end is far past its 90
// days, is refused and deleted at its next use; until then the device list does
// not call it signed in, and the sweep takes it.
func TestASessionOlderThanItsAbsoluteEndIsRefusedWhateverItsEndSays(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	laptop := s.newMember(t, "ada@example.com")
	phone := newBrowser()
	require.Equal(t, http.StatusOK, s.signInAs(t, phone, "198.51.100.20", "ada@example.com", testPassword).Code)
	laptopDevice := s.deviceIDOf(t, laptop)
	phoneSession, ok := s.sessionOfCookie(t, "ada@example.com", phone.session())
	require.True(t, ok)

	now := s.clock.Now()
	_, err := s.superuser.Exec(t.Context(), `UPDATE sessions SET created_at = $1, expires_at = $2 WHERE token_hash = $3`,
		now.Add(-100*24*time.Hour), now.Add(200*24*time.Hour), sessionKey(t, laptop.session()))
	require.NoError(t, err)

	var seen *bool
	for _, d := range s.listDevices(t, phone) {
		if d.Id == laptopDevice {
			seen = &d.SignedIn
		}
	}
	require.NotNil(t, seen)
	assert.False(t, *seen, "not signed in, though its end says so")

	requireRefusal(t, s.asBrowser(t, laptop, http.MethodGet, "/api/v1/me", ""), http.StatusUnauthorized, "not_signed_in")
	_, there := s.sessionOfCookie(t, "ada@example.com", laptop.session())
	assert.False(t, there, "refused and deleted")
	assert.Len(t, s.sessionsOf(t, "ada@example.com"), 1)
	assert.Equal(t, http.StatusOK, s.asBrowser(t, phone, http.MethodGet, "/api/v1/me", "").Code)
	_ = phoneSession

	// The sweep takes one nobody used, by its end; one past its absolute end
	// whose own end is far off is left to the lookup, which refuses and deletes
	// it at its next use (the sweep does not scan for the absolute end).
	other, unused := newBrowser(), newBrowser()
	require.Equal(t, http.StatusOK, s.signInAs(t, other, "198.51.100.21", "ada@example.com", testPassword).Code)
	require.Equal(t, http.StatusOK, s.signInAs(t, unused, "198.51.100.22", "ada@example.com", testPassword).Code)
	_, err = s.superuser.Exec(t.Context(), `UPDATE sessions SET created_at = now() - interval '100 days', expires_at = now() + interval '200 days' WHERE token_hash = $1`, sessionKey(t, other.session()))
	require.NoError(t, err)
	_, err = s.superuser.Exec(t.Context(), `UPDATE sessions SET created_at = now() - interval '100 days', expires_at = now() - interval '1 hour' WHERE token_hash = $1`, sessionKey(t, unused.session()))
	require.NoError(t, err)
	_, err = s.sweeper.Accounts.Sweep(t.Context())
	require.NoError(t, err)
	_, there = s.sessionOfCookie(t, "ada@example.com", unused.session())
	assert.False(t, there, "swept")
	_, there = s.sessionOfCookie(t, "ada@example.com", other.session())
	assert.True(t, there, "past its absolute end, far from its own: the sweep leaves it")
	_, err = s.superuser.Exec(t.Context(), `UPDATE sessions SET created_at = $2, expires_at = $3 WHERE token_hash = $1`,
		sessionKey(t, other.session()), s.clock.Now().Add(-service.SessionMaxLife-time.Hour), s.clock.Now().Add(100*24*time.Hour))
	require.NoError(t, err)
	requireRefusal(t, s.asBrowser(t, other, http.MethodGet, "/api/v1/me", ""), http.StatusUnauthorized, "not_signed_in")
	_, there = s.sessionOfCookie(t, "ada@example.com", other.session())
	assert.False(t, there, "refused and deleted at its next use")
}

// An open connection learns that its session passed the absolute end at its
// next timed check, with session.ended, though nothing renewed or refused it.
func TestAnOpenConnectionEndsWhenItsSessionPassesTheAbsoluteEnd(t *testing.T) {
	s := newLiveStack(t, liveConfig())
	laptop := s.newMember(t, "ada@example.com")
	start := s.clock.Now()
	live := s.open(t, laptop.session())
	s.liveChecks.Wait(t, 1)

	// Used every ten days, so that its 30 days never run out first.
	for range 8 {
		s.clock.Advance(10 * 24 * time.Hour)
		require.Equal(t, http.StatusOK, s.asBrowser(t, laptop, http.MethodGet, "/api/v1/me", "").Code)
		s.liveChecks.Tick(t)
	}
	row, ok := s.sessionOfCookie(t, "ada@example.com", laptop.session())
	require.True(t, ok)
	assert.True(t, row.expires.Equal(start.Add(service.SessionMaxLife)))
	s.clock.Advance(start.Add(service.SessionMaxLife).Sub(s.clock.Now()))
	s.liveChecks.Tick(t)
	assert.Equal(t, "session.ended", live.next(t).typ)
	assert.Equal(t, websocket.StatusNormalClosure, live.closedWith(t))

	// And one whose end was written past it by an earlier version.
	s2 := newLiveStack(t, liveConfig())
	other := s2.newMember(t, "bea@example.com")
	live2 := s2.open(t, other.session())
	s2.liveChecks.Wait(t, 1)
	_, err := s2.superuser.Exec(t.Context(), `UPDATE sessions SET created_at = $1, expires_at = $2`, s2.clock.Now().Add(-100*24*time.Hour), s2.clock.Now().Add(200*24*time.Hour))
	require.NoError(t, err)
	s2.liveChecks.Tick(t)
	assert.Equal(t, "session.ended", live2.next(t).typ)
	assert.Equal(t, websocket.StatusNormalClosure, live2.closedWith(t))
	assert.Zero(t, s2.rows(t, "sessions"), "deleted, as a request would")
}

// A sign-in of the same member on another browser, and the removal of one of
// the member's devices, during the sign out: no deadlock, no failure, and
// never a session that predates the commit surviving it.
func TestSigningOutEverywhereElseWhileAnotherSignInOrRemovalIsUnderWay(t *testing.T) {
	setup := func(t *testing.T) (appStack, *hookedDevices, *browser, *browser) {
		s, hooks := hooked(t, func() appStack { return newAppStack(t, proxiedConfig()) })
		laptop := s.newMember(t, "ada@example.com")
		phone := newBrowser()
		require.Equal(t, http.StatusOK, s.signInAs(t, phone, "198.51.100.20", "ada@example.com", testPassword).Code)
		s.clock.Advance(time.Minute)
		return s, hooks, laptop, phone
	}

	t.Run("a sign-in that waits for the member's row starts after it, and stays", func(t *testing.T) {
		s, hooks, laptop, _ := setup(t)
		tablet := newBrowser()
		var (
			wg      sync.WaitGroup
			signIn  *httptest.ResponseRecorder
			started = make(chan struct{})
		)
		hooks.afterCurrent = func() {
			// The sign out holds the member's row: the sign-in meets it.
			wg.Go(func() {
				close(started)
				signIn = s.signInAs(t, tablet, "198.51.100.30", "ada@example.com", testPassword)
			})
			<-started
			s.waitForALockWait(t, 1)
		}
		rec := s.signOutOthers(t, laptop)
		wg.Wait()
		require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
		require.NotNil(t, signIn)
		require.Equal(t, http.StatusOK, signIn.Code, signIn.Body.String())
		assert.Equal(t, http.StatusOK, s.asBrowser(t, tablet, http.MethodGet, "/api/v1/me", "").Code, "it began after the commit: it stays")
		assert.Equal(t, http.StatusOK, s.asBrowser(t, laptop, http.MethodGet, "/api/v1/me", "").Code)
		assert.Len(t, s.sessionsOf(t, "ada@example.com"), 2)
		s.requireSessionsBounded(t, "after")
	})

	t.Run("a sign-in that committed before is ended with the others", func(t *testing.T) {
		s, hooks, laptop, _ := setup(t)
		tablet := newBrowser()
		var (
			wg    sync.WaitGroup
			ended *httptest.ResponseRecorder
		)
		started := make(chan struct{})
		hooks.afterCurrent = func() {
			// The sign-in holds the member's row: the sign out meets it.
			wg.Go(func() {
				close(started)
				ended = s.signOutOthers(t, laptop)
			})
			<-started
			s.waitForALockWait(t, 1)
		}
		signIn := s.signInAs(t, tablet, "198.51.100.30", "ada@example.com", testPassword)
		wg.Wait()
		require.Equal(t, http.StatusOK, signIn.Code, signIn.Body.String())
		require.NotNil(t, ended)
		require.Equal(t, http.StatusNoContent, ended.Code, ended.Body.String())
		assert.Equal(t, http.StatusUnauthorized, s.asBrowser(t, tablet, http.MethodGet, "/api/v1/me", "").Code, "it began before the commit: it is gone")
		assert.Equal(t, http.StatusOK, s.asBrowser(t, laptop, http.MethodGet, "/api/v1/me", "").Code)
		assert.Len(t, s.sessionsOf(t, "ada@example.com"), 1)
	})

	t.Run("a removal of another device during it neither fails nor deadlocks", func(t *testing.T) {
		s, hooks, laptop, phone := setup(t)
		phoneDevice := s.deviceIDOf(t, phone)
		var (
			wg      sync.WaitGroup
			removal *httptest.ResponseRecorder
		)
		started := make(chan struct{})
		old := laptop.copyOf()
		hooks.afterCurrent = func() {
			wg.Go(func() {
				close(started)
				removal = s.asBrowser(t, old, http.MethodDelete, "/api/v1/devices/"+phoneDevice.String(), "")
			})
			<-started
			s.waitForALockWait(t, 1)
		}
		rec := s.signOutOthers(t, laptop)
		wg.Wait()
		require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
		require.NotNil(t, removal)
		assert.Contains(t, []int{http.StatusNoContent, http.StatusNotFound, http.StatusUnauthorized}, removal.Code, removal.Body.String())
		assert.Len(t, s.sessionsOf(t, "ada@example.com"), 1)
		assert.Len(t, s.listDevices(t, laptop), 1)
	})

	t.Run("together, again and again", func(t *testing.T) {
		s, _, laptop, _ := setup(t)
		for round := range 6 {
			s.clock.Advance(time.Minute)
			fresh, other := newBrowser(), newBrowser()
			require.Equal(t, http.StatusOK, s.signInAs(t, other, fmt.Sprintf("198.51.100.%d", 40+round), "ada@example.com", testPassword).Code)
			target := s.deviceIDOf(t, other)
			var (
				wg    sync.WaitGroup
				start = make(chan struct{})
				codes [3]int
			)
			asking := laptop.copyOf()
			wg.Go(func() { <-start; codes[0] = s.signOutOthers(t, laptop).Code })
			wg.Go(func() {
				<-start
				codes[1] = s.signInAs(t, fresh, fmt.Sprintf("198.51.100.%d", 60+round), "ada@example.com", testPassword).Code
			})
			wg.Go(func() {
				<-start
				codes[2] = s.asBrowser(t, asking, http.MethodDelete, "/api/v1/devices/"+target.String(), "").Code
			})
			close(start)
			wg.Wait()
			assert.Equal(t, http.StatusNoContent, codes[0], "round %d", round)
			assert.Equal(t, http.StatusOK, codes[1], "round %d", round)
			assert.Contains(t, []int{http.StatusNoContent, http.StatusNotFound, http.StatusUnauthorized}, codes[2], "round %d", round)
			s.requireSessionsBounded(t, fmt.Sprintf("round %d", round))
			require.Equal(t, http.StatusOK, s.asBrowser(t, laptop, http.MethodGet, "/api/v1/me", "").Code, "round %d: the asking browser stays signed in", round)
		}
	})
}
