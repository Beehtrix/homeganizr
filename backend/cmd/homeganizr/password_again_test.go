package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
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
