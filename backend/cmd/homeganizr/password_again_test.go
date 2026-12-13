package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/toolcatalog"
)

// Creating an agent token and inviting someone ask for the signed-in member's
// own password again (docs/product.md, "The password, asked again"). Wrong
// tries are counted on the session's device, on the same ladder as that
// device's wrong sign-in tries.

func tokenWith(password string) string {
	b, _ := json.Marshal(map[string]string{"name": "bot", "access": "read", "password": password})
	return string(b)
}

func inviteWith(email, password string) string {
	b, _ := json.Marshal(map[string]string{"name": "Kim", "email": email, "password": password})
	return string(b)
}

func (s appStack) createToken(t *testing.T, b *browser, password string) *httptest.ResponseRecorder {
	t.Helper()
	return s.asBrowser(t, b, http.MethodPost, agentTokensPath, tokenWith(password))
}

func TestTheRightPasswordCreatesATokenAndAnInvite(t *testing.T) {
	s := newInviteAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	rec := s.createToken(t, ada, testPassword)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), "hgz_")
	rec = s.asBrowser(t, ada, http.MethodPost, "/api/v1/invites", inviteWith("kim@example.com", testPassword))
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	assert.Zero(t, s.failuresOfTheMarkedDevice(t))
}

func TestAWrongPasswordCreatesNothingAndKeepsTheMemberSignedIn(t *testing.T) {
	s := newInviteAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	rec := s.createToken(t, ada, "not the password")
	requireRefusal(t, rec, http.StatusUnprocessableEntity, "wrong_password")
	assert.NotContains(t, rec.Body.String(), "hgz_")
	rec = s.asBrowser(t, ada, http.MethodPost, "/api/v1/invites", inviteWith("kim@example.com", "not the password"))
	requireRefusal(t, rec, http.StatusUnprocessableEntity, "wrong_password")
	assert.Zero(t, s.rows(t, "agent_tokens"))
	assert.Zero(t, s.rows(t, "invites"))
	noMail(t, s.mailbox)
	assert.Equal(t, 2, s.failuresOfTheMarkedDevice(t), "each wrong try is counted on the device")
	assert.Equal(t, http.StatusOK, s.asBrowser(t, ada, http.MethodGet, "/api/v1/me", "").Code, "still signed in")
	assert.Equal(t, http.StatusCreated, s.createToken(t, ada, testPassword).Code)
	assert.Zero(t, s.failuresOfTheMarkedDevice(t), "a right password starts the count again")
}

func TestAnotherMembersPasswordIsWrong(t *testing.T) {
	s := newInviteAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	owner := membersAPI{s, ada.session()}
	owner.invite(t, "Sam", "sam@example.com")
	rec := s.call(t, http.MethodPost, acceptInvitePath, confirmBody(t, inviteToken(t, s.mailbox.receive(t)), "sams own password 1"))
	require.Less(t, rec.Code, 300, rec.Body.String())
	requireRefusal(t, s.createToken(t, ada, "sams own password 1"), http.StatusUnprocessableEntity, "wrong_password")
	assert.Zero(t, s.rows(t, "agent_tokens"))
}

func TestAMissingEmptyOrTooLongPasswordIsAContractError(t *testing.T) {
	s := newInviteAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	for name, body := range map[string]string{
		"token missing":  `{"name":"bot","access":"read"}`,
		"token empty":    tokenWith(""),
		"token too long": tokenWith(strings.Repeat("a", 257)),
	} {
		t.Run(name, func(t *testing.T) {
			rec := s.asBrowser(t, ada, http.MethodPost, agentTokensPath, body)
			requireRefusal(t, rec, http.StatusBadRequest, "invalid_request")
		})
	}
	for name, body := range map[string]string{
		"invite missing":  `{"name":"Kim","email":"kim@example.com"}`,
		"invite empty":    inviteWith("kim@example.com", ""),
		"invite too long": inviteWith("kim@example.com", strings.Repeat("a", 257)),
	} {
		t.Run(name, func(t *testing.T) {
			rec := s.asBrowser(t, ada, http.MethodPost, "/api/v1/invites", body)
			requireRefusal(t, rec, http.StatusBadRequest, "invalid_request")
		})
	}
	assert.Zero(t, s.failuresOfTheMarkedDevice(t), "refused before any try is counted")
}

func TestResendingAnInviteNeedsNoPassword(t *testing.T) {
	s := newInviteAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	owner := membersAPI{s, ada.session()}
	inv := owner.invite(t, "Kim", "kim@example.com")
	s.mailbox.receive(t)
	s.clock.Advance(time.Hour)
	rec := owner.do(t, http.MethodPost, "/api/v1/invites/"+inv.Id.String()+"/resend", "")
	assert.Less(t, rec.Code, 300, rec.Body.String())
}

// Four wrong tries here and one wrong sign-in from the same device are five in
// a row on that device, and the sign-in and the form wait together.
func TestTheLadderIsSharedWithTheDevicesSignIn(t *testing.T) {
	t.Run("wrong tries here, then one at sign-in", func(t *testing.T) {
		s := newInviteAppStack(t, proxiedConfig())
		ada := s.newMember(t, "ada@example.com")
		for range 4 {
			requireRefusal(t, s.createToken(t, ada, "guess"), http.StatusUnprocessableEntity, "wrong_password")
		}
		requireRefusal(t, s.signInAs(t, ada.copyOf(), home, "ada@example.com", "guess"), http.StatusUnauthorized, "invalid_credentials")
		rec := s.signInAs(t, ada.copyOf(), home, "ada@example.com", testPassword)
		requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_attempts")
		assert.NotEmpty(t, rec.Header().Get("Retry-After"))
		assert.Nil(t, sessionCookie(rec))
		rec = s.createToken(t, ada, testPassword)
		requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_attempts")
		assert.NotEmpty(t, rec.Header().Get("Retry-After"))
		assert.Equal(t, 5, s.failuresOfTheMarkedDevice(t), "waiting is not counted again")
		assert.Zero(t, s.rows(t, "agent_tokens"))
		s.clock.Advance(2 * time.Minute)
		assert.Equal(t, http.StatusCreated, s.createToken(t, ada, testPassword).Code, "the wait is over")
	})
	t.Run("wrong sign-ins, then one here", func(t *testing.T) {
		s := newInviteAppStack(t, proxiedConfig())
		ada := s.newMember(t, "ada@example.com")
		for range 4 {
			requireRefusal(t, s.signInAs(t, ada.copyOf(), home, "ada@example.com", "guess"), http.StatusUnauthorized, "invalid_credentials")
		}
		requireRefusal(t, s.createToken(t, ada, "guess"), http.StatusUnprocessableEntity, "wrong_password")
		rec := s.createToken(t, ada, testPassword)
		requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_attempts")
		assert.NotEmpty(t, rec.Header().Get("Retry-After"))
	})
	t.Run("a right sign-in clears the tries counted here", func(t *testing.T) {
		s := newInviteAppStack(t, proxiedConfig())
		ada := s.newMember(t, "ada@example.com")
		for range 4 {
			requireRefusal(t, s.createToken(t, ada, "guess"), http.StatusUnprocessableEntity, "wrong_password")
		}
		require.Equal(t, http.StatusOK, s.signInAs(t, ada, home, "ada@example.com", testPassword).Code)
		assert.Zero(t, s.failuresOfTheMarkedDevice(t))
		requireRefusal(t, s.createToken(t, ada, "guess"), http.StatusUnprocessableEntity, "wrong_password")
		assert.Equal(t, 1, s.failuresOfTheMarkedDevice(t))
	})
}

// A session that has no device (one an older instance made) is given one, and
// its wrong tries are counted on it.
func TestASessionWithoutADeviceIsGivenOne(t *testing.T) {
	s := newInviteAppStack(t, proxiedConfig())
	s.newMember(t, "ada@example.com")
	now := s.clock.Now()
	c := s.seedSessionWithoutDevice(t, "ada@example.com", now, now.Add(time.Hour))
	b := newBrowser()
	b.cookies[c.Name] = c
	before := s.rows(t, "devices")
	requireRefusal(t, s.createToken(t, b, "guess"), http.StatusUnprocessableEntity, "wrong_password")
	assert.Equal(t, before+1, s.rows(t, "devices"), "the session was given a device")
	assert.Equal(t, http.StatusCreated, s.createToken(t, b, testPassword).Code)
}

// The MCP catalogue has no tool that creates a token or an invite: they stay
// out of it, so no agent can mint a credential without the password.
func TestNoMCPToolCreatesATokenOrAnInvite(t *testing.T) {
	for _, tool := range toolcatalog.All() {
		assert.NotContains(t, tool.Name, "agent_token", tool.Name)
		assert.NotContains(t, tool.Name, "invite", tool.Name)
	}
}

// triesOfTheMarkedDevice reads the device's count of wrong tries as stored: how
// many, the level of the pause, and whether a pause is set.
func (s appStack) triesOfTheMarkedDevice(t *testing.T) (failures, level int, paused bool) {
	t.Helper()
	require.NoError(t, s.superuser.QueryRow(t.Context(),
		`SELECT failures, level, blocked_until IS NOT NULL FROM devices WHERE marker_hash IS NOT NULL`).Scan(&failures, &level, &paused))
	return failures, level, paused
}

// onlyTheSessionCookie is a thief: a copy of the session cookie, and nothing
// else (no devices cookie, no password).
func onlyTheSessionCookie(b *browser) *browser {
	thief := newBrowser()
	c := *b.session()
	thief.cookies[c.Name] = &c
	return thief
}

// Signing out everywhere else asks for no password, so it must not start the
// ladder again: only a right password does. A copied session cannot guess the
// password without limit by replacing itself between guesses.
func TestReplacingTheSessionKeepsTheDevicesCountOfWrongTries(t *testing.T) {
	s := newInviteAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	thief := onlyTheSessionCookie(ada)

	for range 5 {
		requireRefusal(t, s.createToken(t, thief, "guess"), http.StatusUnprocessableEntity, "wrong_password")
	}
	failures, level, paused := s.triesOfTheMarkedDevice(t)
	require.Equal(t, 5, failures)
	require.Equal(t, 1, level)
	require.True(t, paused)

	// Again and again: replace the session, try, wait out the pause, try.
	wantFailures, wantLevel := failures, level
	for cycle := range 3 {
		require.Equal(t, http.StatusNoContent, s.signOutOthers(t, thief).Code, "cycle %d", cycle)
		f, l, p := s.triesOfTheMarkedDevice(t)
		assert.Equal(t, wantFailures, f, "cycle %d: the count survives the replacement", cycle)
		assert.Equal(t, wantLevel, l, "cycle %d: so does the level of the pause", cycle)
		assert.True(t, p, "cycle %d: and the pause", cycle)

		rec := s.createToken(t, thief, "guess")
		requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_attempts")
		assert.NotEmpty(t, rec.Header().Get("Retry-After"))
		rec = s.createToken(t, thief, testPassword)
		requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_attempts") // even the right one waits
		assert.Zero(t, s.rows(t, "agent_tokens"))

		// The pause of this level is still running for a time shorter than
		// itself, and the next wrong try starts a longer one.
		s.clock.Advance(deviceWait(wantLevel) - time.Second)
		requireRefusal(t, s.createToken(t, thief, "guess"), http.StatusTooManyRequests, "too_many_attempts")
		s.clock.Advance(2 * time.Second)
		requireRefusal(t, s.createToken(t, thief, "guess"), http.StatusUnprocessableEntity, "wrong_password")
		wantFailures++
		wantLevel++
	}
	f, l, _ := s.triesOfTheMarkedDevice(t)
	assert.Equal(t, wantFailures, f)
	assert.Equal(t, wantLevel, l)

	// A right password still starts the count again, after the wait.
	s.clock.Advance(deviceWait(wantLevel) + time.Second)
	require.Equal(t, http.StatusNoContent, s.signOutOthers(t, thief).Code)
	require.Equal(t, http.StatusCreated, s.createToken(t, thief, testPassword).Code)
	f, l, p := s.triesOfTheMarkedDevice(t)
	assert.Zero(t, f)
	assert.Zero(t, l)
	assert.False(t, p)
}

// deviceWait is the pause a device meets at the level after that many pauses.
func deviceWait(level int) time.Duration {
	return min(time.Minute<<(level-1), 15*time.Minute)
}

// A session that has no device (an older version made it) is given one before
// its tries are counted, and signing out everywhere else from it hands the new
// session that same device, count and all: it does not start over with a new
// row, and the member never has a second device without a password.
func TestASessionWithoutADeviceKeepsOneCountThroughReplacement(t *testing.T) {
	s := newInviteAppStack(t, proxiedConfig())
	s.newMember(t, "ada@example.com")
	now := s.clock.Now()
	c := s.seedSessionWithoutDevice(t, "ada@example.com", now, now.Add(time.Hour))
	thief := newBrowser()
	thief.cookies[c.Name] = c
	devices := s.rows(t, "devices")

	for range 3 {
		requireRefusal(t, s.createToken(t, thief, "guess"), http.StatusUnprocessableEntity, "wrong_password")
	}
	require.Equal(t, devices+1, s.rows(t, "devices"), "given a device once")
	require.Equal(t, http.StatusNoContent, s.signOutOthers(t, thief).Code)
	assert.Equal(t, devices+1, s.rows(t, "devices"), "replacing the session adds no device")
	for range 2 {
		requireRefusal(t, s.createToken(t, thief, "guess"), http.StatusUnprocessableEntity, "wrong_password")
	}
	// The fifth wrong try started the pause: the count went on from three.
	requireRefusal(t, s.createToken(t, thief, testPassword), http.StatusTooManyRequests, "too_many_attempts")
	s.requireSessionsBounded(t, "after a replacement from a session with no device")
}

// Tries sent together cannot exceed the ladder: each is counted before its
// password is checked, one at a time under the device's row.
func TestWrongTriesSentTogetherCannotExceedTheLadder(t *testing.T) {
	s := newInviteAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	const sent = 16
	var (
		wg    sync.WaitGroup
		codes = make([]int, sent)
	)
	for i := range sent {
		wg.Go(func() { codes[i] = s.createToken(t, ada.copyOf(), "guess").Code })
	}
	wg.Wait()
	wrong, waiting := 0, 0
	for _, c := range codes {
		switch c {
		case http.StatusUnprocessableEntity:
			wrong++
		case http.StatusTooManyRequests:
			waiting++
		default:
			t.Errorf("answered %d", c)
		}
	}
	assert.LessOrEqual(t, wrong, 5, "no more tries are checked than the ladder allows")
	assert.Equal(t, sent, wrong+waiting)
	failures, _, _ := s.triesOfTheMarkedDevice(t)
	assert.Equal(t, wrong, failures, "every checked try is counted once, and a turned-away one is not")
	assert.Zero(t, s.rows(t, "agent_tokens"))
}

// While one try of a device is being checked on this instance, another try of
// the same device is turned away at once and given back.
func TestATryWhileAnotherIsBeingCheckedIsTurnedAwayAndGivenBack(t *testing.T) {
	s := newInviteAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	release, err := s.passwords.AdmitRemembered(s.deviceIDOf(t, ada).String())
	require.NoError(t, err)
	for _, password := range []string{"guess", testPassword} {
		rec := s.createToken(t, ada, password)
		requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_attempts")
		assert.Equal(t, "1", rec.Header().Get("Retry-After"))
	}
	assert.Zero(t, s.failuresOfTheMarkedDevice(t), "a try that was never checked is not counted")
	assert.Zero(t, s.rows(t, "agent_tokens"))
	release()
	assert.Equal(t, http.StatusCreated, s.createToken(t, ada, testPassword).Code)
}

// A session that ends while the request waits for the device's row counts
// nothing and creates nothing, even with the right password.
func TestASessionEndedMeanwhileCreatesNothingWithTheRightPassword(t *testing.T) {
	s := newInviteAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	id := s.deviceIDOf(t, ada)
	release := s.hold(t, `SELECT 1 FROM devices WHERE id = $1 FOR UPDATE`, id)
	var (
		wg   sync.WaitGroup
		made *httptest.ResponseRecorder
	)
	wg.Go(func() { made = s.createToken(t, ada.copyOf(), testPassword) })
	s.waitForALockWait(t, 1)
	_, err := s.superuser.Exec(t.Context(), `DELETE FROM sessions WHERE device_id = $1`, id)
	require.NoError(t, err)
	release()
	wg.Wait()
	requireRefusal(t, made, http.StatusUnauthorized, "not_signed_in")
	assert.NotContains(t, made.Body.String(), "hgz_")
	assert.Zero(t, s.rows(t, "agent_tokens"))
	assert.Zero(t, s.failuresOfTheMarkedDevice(t))
}
