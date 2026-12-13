package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/api"
	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/clientaddr"
	"github.com/homeganizr/homeganizr/backend/internal/device"
)

// browser is one browser's cookies: what a response sets replaces what it
// had, what it clears goes.
type browser struct {
	cookies map[string]*http.Cookie
}

func newBrowser() *browser { return &browser{cookies: map[string]*http.Cookie{}} }

// learn takes the cookies a response sets.
func (b *browser) learn(rec *httptest.ResponseRecorder) {
	for _, c := range rec.Result().Cookies() { //nolint:bodyclose // a recorder's body needs no closing
		if c.MaxAge < 0 || c.Value == "" {
			delete(b.cookies, c.Name)
			continue
		}
		b.cookies[c.Name] = c
	}
}

func (b *browser) header() string {
	parts := make([]string, 0, len(b.cookies))
	for _, c := range b.cookies {
		parts = append(parts, cookieHeader(c))
	}
	sort.Strings(parts)
	return strings.Join(parts, "; ")
}

// markers are the device markers the browser holds.
func (b *browser) markers(t *testing.T) []string {
	t.Helper()
	for name, c := range b.cookies {
		if name == api.DevicesCookieName || name == api.InsecureDevicesCookieName {
			ms, ok := device.Parse(c.Value)
			require.True(t, ok)
			return ms
		}
	}
	return nil
}

// devicesOnly is a copy that holds only the devices cookie, as it was.
func (b *browser) devicesOnly() *browser {
	out := newBrowser()
	for name, c := range b.cookies {
		if name == api.DevicesCookieName || name == api.InsecureDevicesCookieName {
			cp := *c
			out.cookies[name] = &cp
		}
	}
	return out
}

// copyOf is a copy of the browser's cookies, as they are now.
func (b *browser) copyOf() *browser {
	out := newBrowser()
	for name, c := range b.cookies {
		cp := *c
		out.cookies[name] = &cp
	}
	return out
}

func (b *browser) session() *http.Cookie {
	for name, c := range b.cookies {
		if name == api.SessionCookieName || name == api.InsecureSessionCookieName {
			return c
		}
	}
	return nil
}

// signInAs signs in from addr with the browser's cookies.
func (s appStack) signInAs(t *testing.T, b *browser, addr, email, password string) *httptest.ResponseRecorder {
	t.Helper()
	headers := []string{"X-Forwarded-For", addr, "User-Agent", "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0"}
	if h := b.header(); h != "" {
		headers = append(headers, "Cookie", h)
	}
	rec := s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, email, password), headers...)
	b.learn(rec)
	return rec
}

// asBrowser sends a request with the browser's cookies.
func (s appStack) asBrowser(t *testing.T, b *browser, method, target, body string) *httptest.ResponseRecorder {
	t.Helper()
	rec := s.call(t, method, target, body, "Cookie", b.header())
	return rec
}

// newMember creates a household whose first member signs up in a new browser.
func (s appStack) newMember(t *testing.T, email string) *browser {
	t.Helper()
	b := newBrowser()
	rec := s.completeSignup(t, "Ada", email, testPassword, "Europe/Paris", "en")
	b.learn(rec)
	require.NotNil(t, b.session())
	return b
}

func (s appStack) listDevices(t *testing.T, b *browser) gen.Devices {
	t.Helper()
	rec := s.asBrowser(t, b, http.MethodGet, "/api/v1/devices", "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var out gen.Devices
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out), rec.Body.String())
	return out
}

// exhaustEmail pauses the email everywhere, from addresses that are not
// home: two tries from each, below the other limits.
func (s appStack) exhaustEmail(t *testing.T, email string, limit int) {
	t.Helper()
	for i := range limit {
		addr := fmt.Sprintf("203.0.113.%d", 10+i/2)
		require.Equal(t, http.StatusUnauthorized, s.signInFrom(t, addr, email, "guess"), "try %d", i+1)
	}
}

// A browser that holds the marker of a device of the member signs in with the
// right password while the email is paused for everyone else; one without it
// is told to wait. Each use renews the marker.
func TestARememberedDeviceSignsInWhileTheEmailIsPaused(t *testing.T) {
	cfg := proxiedConfig()
	cfg.SignIn.EmailLimit = 8
	s := newAppStack(t, cfg)
	ada := s.newMember(t, "ada@example.com")
	require.Len(t, ada.markers(t), 1, "the first sign-in remembered the device")
	require.Equal(t, http.StatusNoContent, s.asBrowser(t, ada, http.MethodDelete, "/api/v1/session", "").Code)
	oldMarkers := ada.markers(t)
	require.Len(t, oldMarkers, 1, "signing out keeps the marker")

	s.exhaustEmail(t, "ada@example.com", 8)
	rec := s.signInAs(t, newBrowser(), home, "ada@example.com", testPassword)
	requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_attempts")
	assert.Nil(t, deviceCookie(rec), "a refusal sets no device cookie")

	before := s.rows(t, "sign_in_throttles")
	rec = s.signInAs(t, ada, home, "ada@example.com", testPassword)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, "ada@example.com", decodeMe(t, rec).Member.Email)
	require.NotNil(t, sessionCookie(rec))
	renewed := deviceCookie(rec)
	require.NotNil(t, renewed, "the marker is renewed")
	assert.NotEqual(t, oldMarkers, ada.markers(t))
	assert.Equal(t, before, s.rows(t, "sign_in_throttles"), "the remembered path writes no counter")

	// The marker that was just used is spent.
	stale := newBrowser()
	stale.cookies[api.DevicesCookieName] = &http.Cookie{Name: api.DevicesCookieName, Value: device.Format(oldMarkers)}
	requireRefusal(t, s.signInAs(t, stale, home, "ada@example.com", testPassword), http.StatusTooManyRequests, "too_many_attempts")

	// The attributes of the cookie.
	assert.Equal(t, api.DevicesCookieName, renewed.Name)
	assert.True(t, renewed.HttpOnly)
	assert.True(t, renewed.Secure)
	assert.Equal(t, http.SameSiteStrictMode, renewed.SameSite)
	assert.Equal(t, "/", renewed.Path)
	assert.Equal(t, int((90 * 24 * time.Hour).Seconds()), renewed.MaxAge)
}

// The address's own pauses do not stop a remembered device either: the pair,
// the address and the network of the address the member signs in from.
func TestARememberedDeviceSignsInWhileItsAddressIsPaused(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	// Five wrong tries from home without the marker pause the pair, the address
	// and the network for the member's own connection.
	for i := range 5 {
		require.Equal(t, http.StatusUnauthorized, s.signInFrom(t, home, "ada@example.com", "guess"), "try %d", i+1)
	}
	require.Equal(t, http.StatusTooManyRequests, s.signInFrom(t, home, "ada@example.com", testPassword))
	require.Equal(t, http.StatusOK, s.signInAs(t, ada, home, "ada@example.com", testPassword).Code)
}

// The password hashing admission caps of an address and of the queue do not
// refuse a remembered device; it still waits for a hashing slot.
func TestARememberedDeviceIsNotRefusedByTheHashingCaps(t *testing.T) {
	t.Run("the per address cap", func(t *testing.T) {
		cfg := proxiedConfig()
		cfg.Passwords.MaxPerAddress = 1
		s := newAppStack(t, cfg)
		ada := s.newMember(t, "ada@example.com")
		release, err := s.passwords.Admit(clientaddr.Key(netip.MustParseAddr(home)))
		require.NoError(t, err)
		defer release()
		requireRefusal(t, s.signInAs(t, newBrowser(), home, "ada@example.com", testPassword), http.StatusTooManyRequests, "too_many_attempts")
		assert.Equal(t, http.StatusOK, s.signInAs(t, ada, home, "ada@example.com", testPassword).Code)
	})
	t.Run("the waiting cap, and the wait for a slot", func(t *testing.T) {
		cfg := proxiedConfig()
		cfg.Passwords.MaxConcurrent, cfg.Passwords.MaxWaiting = 1, 1
		cfg.HTTP.RequestTimeout = 10 * time.Second
		s := newAppStack(t, cfg)
		ada := s.newMember(t, "ada@example.com")
		r1, err := s.passwords.Admit("elsewhere")
		require.NoError(t, err)
		r2, err := s.passwords.Admit("elsewhere")
		require.NoError(t, err)
		// The queue is full: an ordinary try is refused at once.
		requireRefusal(t, s.signInAs(t, newBrowser(), home, "ada@example.com", testPassword), http.StatusTooManyRequests, "too_many_attempts")
		// The remembered one waits for the slot, which frees up.
		go func() {
			time.Sleep(200 * time.Millisecond)
			r1()
			r2()
		}()
		assert.Equal(t, http.StatusOK, s.signInAs(t, ada, home, "ada@example.com", testPassword).Code)
	})
}

// A marker alone signs nobody in; a wrong password is an ordinary wrong
// answer without a device cookie.
func TestAMarkerNeverSignsInWithoutThePassword(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	rec := s.signInAs(t, ada, home, "ada@example.com", "guess")
	requireRefusal(t, rec, http.StatusUnauthorized, "invalid_credentials")
	assert.Nil(t, deviceCookie(rec))
	assert.Nil(t, sessionCookie(rec))
	assert.Empty(t, rec.Header().Values("Set-Cookie"))
	// The wrong try is the device's: the sign-in counters have none.
	assert.Zero(t, s.rows(t, "sign_in_throttles"))
	// The marker still works afterwards.
	assert.Equal(t, http.StatusOK, s.signInAs(t, ada, home, "ada@example.com", testPassword).Code)
}

// The device counts its own wrong tries with the ladder of the pairs: five,
// then a minute, two, four, eight, fifteen; the right password does not
// get past a pause; the pause is the ordinary answer.
func TestADevicePausesAfterFiveWrongTriesAndGrows(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	wrong := func() *httptest.ResponseRecorder {
		b := ada.copyOf()
		rec := s.signInAs(t, b, home, "ada@example.com", "guess")
		assert.Nil(t, deviceCookie(rec), "no refusal sets a device cookie")
		return rec
	}
	for i := range 5 {
		require.Equal(t, http.StatusUnauthorized, wrong().Code, "try %d", i+1)
	}
	var waits []string
	for range 6 {
		rec := wrong()
		require.Equal(t, http.StatusTooManyRequests, rec.Code)
		assert.Equal(t, "too_many_attempts", decodeError(t, rec).Code)
		waits = append(waits, rec.Header().Get("Retry-After"))
		right := s.signInAs(t, ada.copyOf(), home, "ada@example.com", testPassword)
		require.Equal(t, http.StatusTooManyRequests, right.Code, "the right password does not get past the pause")
		assert.Equal(t, rec.Header().Get("Retry-After"), right.Header().Get("Retry-After"))
		wait, err := time.ParseDuration(rec.Header().Get("Retry-After") + "s")
		require.NoError(t, err)
		s.clock.Advance(wait)
		require.Equal(t, http.StatusUnauthorized, wrong().Code, "one wrong try after the pause starts the next")
	}
	assert.Equal(t, []string{"60", "120", "240", "480", "900", "900"}, waits)
	assert.Zero(t, s.rows(t, "sign_in_throttles"), "the device's tries never touch the counters of the sign-in")
	s.clock.Advance(time.Hour)
	assert.Equal(t, http.StatusOK, s.signInAs(t, ada, home, "ada@example.com", testPassword).Code, "after an hour of quiet the count started again")
}

// Many wrong tries at once with one marker are counted exactly: five of
// them are checked, the rest wait.
func TestTheDeviceCountIsExactUnderConcurrency(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	var (
		mu    sync.Mutex
		codes = map[int]int{}
		wg    sync.WaitGroup
		start = make(chan struct{})
	)
	for i := range 24 {
		wg.Go(func() {
			<-start
			rec := s.signInAs(t, ada.copyOf(), fmt.Sprintf("203.0.113.%d", i+1), "ada@example.com", "guess")
			mu.Lock()
			codes[rec.Code]++
			mu.Unlock()
		})
	}
	close(start)
	wg.Wait()
	// A try turned away because another of the device was being checked is
	// given back; go on one at a time until the pause shows.
	for codes[http.StatusTooManyRequests]+codes[http.StatusUnauthorized] < 100 {
		rec := s.signInAs(t, ada.copyOf(), home, "ada@example.com", "guess")
		codes[rec.Code]++
		if rec.Code == http.StatusTooManyRequests && codes[http.StatusUnauthorized] >= 5 {
			break
		}
		if rec.Code != http.StatusUnauthorized && rec.Code != http.StatusTooManyRequests {
			t.Fatalf("unexpected %d", rec.Code)
		}
	}
	assert.Equal(t, 5, codes[http.StatusUnauthorized], "exactly five tries were checked")
	var failures int
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT failures FROM devices WHERE marker_hash IS NOT NULL`).Scan(&failures))
	assert.Equal(t, 5, failures)
	assert.Zero(t, s.rows(t, "sign_in_throttles"))
}

// tally is what the counters hold: how many rows, and the sum of what they
// count, with no key.
type tally struct{ throttles, failures, limits, hits int }

func (s appStack) tally(t *testing.T) tally {
	t.Helper()
	var c tally
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT count(*), coalesce(sum(failures), 0) FROM sign_in_throttles`).Scan(&c.throttles, &c.failures))
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT count(*), coalesce(sum(hits), 0) FROM rate_limits`).Scan(&c.limits, &c.hits))
	return c
}

func (c tally) minus(o tally) tally {
	return tally{c.throttles - o.throttles, c.failures - o.failures, c.limits - o.limits, c.hits - o.hits}
}

// A marker that is not a live marker of the member whose email is typed is
// as if it were not there: the answer, and what is written, are those of a
// request without it, for an email with an account and for one without.
func TestAMarkerThatDoesNotMatchTheEmailChangesNothing(t *testing.T) {
	type scenario struct {
		name string
		// prepare returns the browser whose cookies the request carries.
		prepare func(t *testing.T, s appStack, ada, bea *browser) *browser
	}
	foreign := func(markers ...string) *browser {
		b := newBrowser()
		b.cookies[api.DevicesCookieName] = &http.Cookie{Name: api.DevicesCookieName, Value: device.Format(markers)}
		return b
	}
	scenarios := []scenario{
		{"another member's marker", func(t *testing.T, s appStack, ada, bea *browser) *browser { return bea.devicesOnly() }},
		{"an unknown marker", func(t *testing.T, s appStack, ada, bea *browser) *browser {
			m, _, err := device.NewMarker()
			require.NoError(t, err)
			return foreign(m)
		}},
		{"a malformed cookie", func(t *testing.T, s appStack, ada, bea *browser) *browser {
			b := newBrowser()
			b.cookies[api.DevicesCookieName] = &http.Cookie{Name: api.DevicesCookieName, Value: "not a marker"}
			return b
		}},
		{"a marker that was rotated", func(t *testing.T, s appStack, ada, bea *browser) *browser {
			old := ada.devicesOnly()
			require.Equal(t, http.StatusOK, s.signInAs(t, ada, "198.51.100.77", "ada@example.com", testPassword).Code)
			return old
		}},
		{"a marker of a device that was removed", func(t *testing.T, s appStack, ada, bea *browser) *browser {
			old := ada.devicesOnly()
			other := newBrowser()
			require.Equal(t, http.StatusOK, s.signInAs(t, other, "198.51.100.78", "ada@example.com", testPassword).Code)
			for _, d := range s.listDevices(t, other) {
				if !d.Current {
					require.Equal(t, http.StatusNoContent, s.asBrowser(t, other, http.MethodDelete, "/api/v1/devices/"+d.Id.String(), "").Code)
				}
			}
			return old
		}},
		{"a marker of a device unused for ninety days", func(t *testing.T, s appStack, ada, bea *browser) *browser {
			old := ada.devicesOnly()
			s.clock.Advance(91 * 24 * time.Hour)
			return old
		}},
		{"a marker from before a password reset", func(t *testing.T, s appStack, ada, bea *browser) *browser {
			old := ada.devicesOnly()
			s.askedReset(t, "ada@example.com", "X-Forwarded-For", "198.51.100.79")
			rec := s.resetPassword(t, resetToken(t, s.mailbox.receive(t)), testPassword, "X-Forwarded-For", "198.51.100.79")
			require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
			return old
		}},
	}
	for _, sc := range scenarios {
		for _, kind := range []string{"a member", "no account"} {
			t.Run(sc.name+" for "+kind, func(t *testing.T) {
				s := newAppStack(t, proxiedConfig())
				ada := s.newMember(t, "ada@example.com")
				bea := s.newMember(t, "bea@example.com")
				email := "ada@example.com"
				if kind == "no account" {
					email = "nobody@example.com"
				}
				carried := sc.prepare(t, s, ada, bea)
				base := s.tally(t)

				// The same address, so that the second request meets the rows the
				// first made: what it adds is what a request adds to rows that exist.
				plain := s.signInAs(t, newBrowser(), home, email, "guess")
				afterPlain := s.tally(t)
				plainAgain := s.signInAs(t, newBrowser(), home, email, "guess")
				afterPlainAgain := s.tally(t)
				marked := s.signInAs(t, carried.copyOf(), home, email, "guess")
				afterMarked := s.tally(t)

				assert.Equal(t, plain.Code, marked.Code)
				assert.Equal(t, plain.Body.String(), marked.Body.String())
				assert.Equal(t, plainAgain.Header().Get("Retry-After"), marked.Header().Get("Retry-After"))
				assert.Empty(t, marked.Header().Values("Set-Cookie"))
				assert.Positive(t, afterPlain.minus(base).failures)
				assert.Equal(t, afterPlainAgain.minus(afterPlain), afterMarked.minus(afterPlainAgain), "it counted as a request without the marker does")
			})
		}
	}
}

// With the marker of a device that stopped being the member's, an email that
// is paused stays paused: the same wait as without it.
func TestAMarkerOfAGoneDeviceDoesNotGetPastAPause(t *testing.T) {
	cases := map[string]func(t *testing.T, s appStack, ada, sam *browser, samID uuid.UUID, owner *browser) *browser{
		"a member who was removed": func(t *testing.T, s appStack, ada, sam *browser, samID uuid.UUID, owner *browser) *browser {
			require.Equal(t, http.StatusNoContent, s.asBrowser(t, owner, http.MethodDelete, "/api/v1/members/"+samID.String(), "").Code)
			return sam.devicesOnly()
		},
		"a password that was reset": func(t *testing.T, s appStack, ada, sam *browser, samID uuid.UUID, owner *browser) *browser {
			old := sam.devicesOnly()
			s.askedReset(t, "sam@example.com", "X-Forwarded-For", "198.51.100.79")
			rec := s.resetPassword(t, resetToken(t, s.mailbox.receive(t)), testPassword, "X-Forwarded-For", "198.51.100.79")
			require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
			return old
		},
	}
	for name, act := range cases {
		t.Run(name, func(t *testing.T) {
			cfg := proxiedConfig()
			cfg.SignIn.EmailLimit = 8
			s := newInviteAppStack(t, cfg)
			ada := s.newMember(t, "ada@example.com")
			owner := membersAPI{s, ada.session()}
			owner.invite(t, "Sam", "sam@example.com")
			joined := newBrowser()
			rec := s.call(t, http.MethodPost, acceptInvitePath, confirmBody(t, inviteToken(t, s.mailbox.receive(t)), testPassword))
			require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
			joined.learn(rec)
			require.NotNil(t, deviceCookie(rec), "joining remembers the device")
			samID := decodeMe(t, rec).Member.Id

			old := act(t, s, ada, joined, samID, ada)
			var marked bool
			require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT bool_or(removed_at IS NOT NULL AND marker_hash IS NULL) FROM devices WHERE member_id = $1`, samID).Scan(&marked))
			assert.True(t, marked, "the member's devices were marked and their hashes erased")
			s.exhaustEmail(t, "sam@example.com", 8)
			requireRefusal(t, s.signInAs(t, old, home, "sam@example.com", testPassword), http.StatusTooManyRequests, "too_many_attempts")
		})
	}
}

// Every way of getting a session makes or renews a device and sets the
// cookie next to the session's; a signed-out device stays listed.
func TestEverySessionBelongsToOneDeviceThatSignOutKeeps(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	first := ada.session()
	require.Len(t, s.listDevices(t, ada), 1)

	// Signing in again from the same browser takes over the device: the session
	// before it ends.
	again := ada.copyOf()
	rec := s.signInAs(t, again, home, "ada@example.com", testPassword)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, http.StatusUnauthorized, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(first)).Code, "one session per device")
	assert.Equal(t, 1, s.rows(t, "sessions"))
	assert.Len(t, s.listDevices(t, again), 1)

	// A second browser is a second device.
	phone := newBrowser()
	require.Equal(t, http.StatusOK, s.signInAs(t, phone, "198.51.100.20", "ada@example.com", testPassword).Code)
	list := s.listDevices(t, phone)
	require.Len(t, list, 2)
	assert.True(t, list[0].Current, "this device first")
	assert.Equal(t, gen.BrowserFamilyFirefox, list[0].Browser)
	assert.Equal(t, gen.SystemFamilyLinux, list[0].System)

	// Signing out ends the session, not the device.
	require.Equal(t, http.StatusNoContent, s.asBrowser(t, phone, http.MethodDelete, "/api/v1/session", "").Code)
	list = s.listDevices(t, again)
	require.Len(t, list, 2)
	signedIn := 0
	for _, d := range list {
		if d.SignedIn {
			signedIn++
		}
	}
	assert.Equal(t, 1, signedIn)
	assert.Equal(t, 2, s.rows(t, "devices"))
}

// A browser holds at most five markers, the most recent last; the oldest go.
func TestACookieHoldsAtMostFiveMarkers(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	b := newBrowser()
	for i := range 7 {
		email := fmt.Sprintf("m%d@example.com", i)
		s.newMember(t, email)
		// One browser signs in as each of them in turn: each remembers it.
		require.Equal(t, http.StatusOK, s.signInAs(t, b, home, email, testPassword).Code)
		assert.LessOrEqual(t, len(b.markers(t)), device.MaxMarkers)
	}
	assert.Len(t, b.markers(t), device.MaxMarkers)
}

// The eleventh device of a member replaces the one used longest ago, with its
// session.
func TestAMemberHasAtMostTenDevices(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	first := ada.session()
	browsers := []*browser{ada}
	for i := range 10 {
		s.clock.Advance(time.Minute)
		b := newBrowser()
		require.Equal(t, http.StatusOK, s.signInAs(t, b, fmt.Sprintf("198.51.100.%d", 30+i), "ada@example.com", testPassword).Code, "device %d", i+2)
		browsers = append(browsers, b)
	}
	list := s.listDevices(t, browsers[len(browsers)-1])
	assert.Len(t, list, 10)
	assert.Equal(t, 10, s.rows(t, "devices"))
	assert.Equal(t, http.StatusUnauthorized, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(first)).Code, "the oldest device's session went with it")
	assert.Equal(t, http.StatusOK, s.asBrowser(t, browsers[1], http.MethodGet, "/api/v1/me", "").Code)
}

// A member sees their own devices and removes only those: another member's,
// another household's and an unknown id are all not found. The device in use
// is refused; a removed device's session ends at once and its marker is gone.
func TestRemovingDevices(t *testing.T) {
	cfg := proxiedConfig()
	s := newInviteAppStack(t, cfg)
	ada := s.newMember(t, "ada@example.com")
	bea := s.newMember(t, "bea@example.com")
	owner := membersAPI{s, ada.session()}
	owner.invite(t, "Sam", "sam@example.com")
	sam := newBrowser()
	rec := s.call(t, http.MethodPost, acceptInvitePath, confirmBody(t, inviteToken(t, s.mailbox.receive(t)), testPassword))
	require.Equal(t, http.StatusCreated, rec.Code)
	sam.learn(rec)

	mine := s.listDevices(t, ada)
	require.Len(t, mine, 1)
	assert.True(t, mine[0].Current)
	samDevice := s.listDevices(t, sam)[0].Id
	beaDevice := s.listDevices(t, bea)[0].Id

	for name, id := range map[string]uuid.UUID{"another member's": samDevice, "another household's": beaDevice, "unknown": uuid.New()} {
		r := s.asBrowser(t, ada, http.MethodDelete, "/api/v1/devices/"+id.String(), "")
		requireRefusal(t, r, http.StatusNotFound, "device_not_found")
		_ = name
	}
	requireRefusal(t, s.asBrowser(t, ada, http.MethodDelete, "/api/v1/devices/"+mine[0].Id.String(), ""), http.StatusConflict, "current_device")
	assert.Equal(t, http.StatusOK, s.asBrowser(t, sam, http.MethodGet, "/api/v1/me", "").Code, "nobody else's device was touched")

	// Another device of ada's, removed from the first.
	phone := newBrowser()
	require.Equal(t, http.StatusOK, s.signInAs(t, phone, "198.51.100.20", "ada@example.com", testPassword).Code)
	var phoneID uuid.UUID
	for _, d := range s.listDevices(t, phone) {
		if d.Current {
			phoneID = d.Id
		}
	}
	require.Equal(t, http.StatusNoContent, s.asBrowser(t, ada, http.MethodDelete, "/api/v1/devices/"+phoneID.String(), "").Code)
	assert.Equal(t, http.StatusUnauthorized, s.asBrowser(t, phone, http.MethodGet, "/api/v1/me", "").Code, "the removed device's session ended")
	assert.Len(t, s.listDevices(t, ada), 1, "and it is not listed any more")
	var erased bool
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT removed_at IS NOT NULL AND marker_hash IS NULL AND removed_by IS NOT NULL FROM devices WHERE id = $1`, phoneID).Scan(&erased))
	assert.True(t, erased, "the row is kept, marked, its marker's hash erased")
	requireRefusal(t, s.asBrowser(t, ada, http.MethodDelete, "/api/v1/devices/"+phoneID.String(), ""), http.StatusNotFound, "device_not_found")

	// Signed out, the devices are not for anyone.
	assert.Equal(t, http.StatusUnauthorized, s.call(t, http.MethodGet, "/api/v1/devices", "").Code)
	assert.Equal(t, http.StatusUnauthorized, s.call(t, http.MethodDelete, "/api/v1/devices/"+uuid.NewString(), "").Code)
}

// The sweep takes the devices unused for ninety days, with their sessions,
// and only those; a device that was removed is kept.
func TestTheSweepDeletesDevicesUnusedForNinetyDays(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	s.newMember(t, "ada@example.com")
	phone := newBrowser()
	require.Equal(t, http.StatusOK, s.signInAs(t, phone, "198.51.100.20", "ada@example.com", testPassword).Code)
	old := newBrowser()
	require.Equal(t, http.StatusOK, s.signInAs(t, old, "198.51.100.21", "ada@example.com", testPassword).Code)
	var oldID uuid.UUID
	for _, d := range s.listDevices(t, old) {
		if d.Current {
			oldID = d.Id
		}
	}
	// The phone removes ada's first device: a removed one, to be kept.
	var adaID uuid.UUID
	for _, d := range s.listDevices(t, phone) {
		if !d.Current && d.Id != oldID {
			adaID = d.Id
		}
	}
	require.Equal(t, http.StatusNoContent, s.asBrowser(t, phone, http.MethodDelete, "/api/v1/devices/"+adaID.String(), "").Code)

	// The database's clock decides: age one device (and the removed one) by hand,
	// inside its household as the trigger insists.
	_, err := s.superuser.Exec(t.Context(), `WITH h AS (SELECT set_config('app.household_id', household_id::text, false) FROM devices LIMIT 1)
		UPDATE devices SET last_used_at = now() - interval '91 days' FROM h WHERE id = $1 OR removed_at IS NOT NULL`, oldID)
	require.NoError(t, err)
	_, err = s.superuser.Exec(t.Context(), `RESET app.household_id`)
	require.NoError(t, err)

	swept, err := s.sweeper.Accounts.Sweep(t.Context())
	require.NoError(t, err)
	assert.Equal(t, int64(1), swept.Devices)
	assert.Equal(t, 2, s.rows(t, "devices"), "the phone, and the removed one that is kept")
	assert.Equal(t, http.StatusUnauthorized, s.asBrowser(t, old, http.MethodGet, "/api/v1/me", "").Code, "its session went with it")
	assert.Equal(t, http.StatusOK, s.asBrowser(t, phone, http.MethodGet, "/api/v1/me", "").Code)
}

// A password reset sets the device cookie next to the session's and
// forgets the member's earlier devices.
func TestAResetRemembersTheBrowserThatUsedTheLink(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	s.askedReset(t, "ada@example.com", "X-Forwarded-For", home)
	rec := s.resetPassword(t, resetToken(t, s.mailbox.receive(t)), testPassword, "X-Forwarded-For", home)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	require.NotNil(t, sessionCookie(rec))
	require.NotNil(t, deviceCookie(rec))
	fresh := newBrowser()
	fresh.learn(rec)
	list := s.listDevices(t, fresh)
	require.Len(t, list, 1, "the earlier device was forgotten, this one is the member's only")
	assert.True(t, list[0].Current)
	assert.Equal(t, http.StatusUnauthorized, s.asBrowser(t, ada, http.MethodGet, "/api/v1/me", "").Code)
}
