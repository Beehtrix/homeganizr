package main

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The ceiling on rate_limits applies to each flow that writes to it on its
// own: counters.max-rows rows for each, and only a flow's own rows count
// against it. flowCeiling is a small one for the tests.
const flowCeiling = 7

// namespaceRows counts the rows of one flow in rate_limits.
func (s appStack) namespaceRows(t *testing.T, namespace string) int {
	t.Helper()
	var n int
	require.NoError(t, s.superuser.QueryRow(t.Context(), "SELECT count(*) FROM rate_limits WHERE namespace = $1", namespace).Scan(&n))
	return n
}

// fillUntilRefused calls try with a new network address each time until it
// answers 429, and returns how many addresses were accepted before.
func fillUntilRefused(t *testing.T, try func(addr string) int) int {
	t.Helper()
	for i := range 200 {
		if try(fmt.Sprintf("203.0.113.%d", i+10)) == http.StatusTooManyRequests {
			return i
		}
	}
	require.Fail(t, "the flow was never refused")
	return 0
}

// requireOtherFlowsWork checks that, from addresses nothing has counted yet,
// every flow except skip still counts and answers as usual, and that mail is
// still sent: a household creation request, joining and choosing a password
// with a link that does not exist, a household confirmation with one, a
// password reset request for a member, and a failed agent token.
func requireOtherFlowsWork(t *testing.T, s appStack, skip string) {
	t.Helper()
	unknown := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	from := func(i int) []string { return []string{"X-Forwarded-For", fmt.Sprintf("192.0.2.%d", 100+i)} }
	if skip != "request_household_confirmation" {
		rec := s.call(t, http.MethodPost, requestConfirmationPath,
			householdBody(t, "Bea", "bea@example.com", testPassword, "Europe/Paris"), from(1)...)
		acceptedSignup(t, rec)
		confirmationToken(t, s.mailbox.receive(t))
	}
	if skip != "confirm_household" {
		requireRefusal(t, s.call(t, http.MethodPost, confirmHouseholdPath, confirmBody(t, unknown, testPassword), from(2)...),
			http.StatusGone, "confirmation_link_unusable")
	}
	if skip != "accept_invite" {
		requireRefusal(t, s.call(t, http.MethodPost, acceptInvitePath, confirmBody(t, unknown, testPassword), from(3)...),
			http.StatusGone, "invite_link_unusable")
	}
	if skip != "password_reset_request" {
		s.askedReset(t, "ada@example.com", from(4)...)
		resetToken(t, s.mailbox.receive(t))
	}
	if skip != "password_reset" {
		requireRefusal(t, s.resetPassword(t, unknown, newPassword, from(5)...), http.StatusGone, "password_reset_link_unusable")
	}
	if skip != "agent_tokens" {
		wrong := "Bearer hgz_" + base64.RawURLEncoding.EncodeToString(make([]byte, 32))
		assert.Equal(t, http.StatusUnauthorized, s.rawMCP(t, append(from(6), "Authorization", wrong)...).Code)
	}
}

// Failed agent tokens from many addresses fill their own ceiling of the
// counter table and no more: household creation, joining by invite,
// choosing a password and asking for a reset go on, counted, and the reset
// mail is still sent. Only the failed agent token from a network nothing has
// counted is refused, with the wait answer; a network whose counter exists
// goes on being counted.
func TestFailedAgentTokensCannotHoldUpOtherEndpoints(t *testing.T) {
	cfg := proxiedConfig()
	cfg.Counters.MaxRows = flowCeiling
	cfg.AgentTokens.FailureLimit = 2
	s := newAppStack(t, cfg)
	s.createHousehold(t, "ada@example.com", "en")
	wrong := "Bearer hgz_" + base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	use := func(addr string) int {
		return s.rawMCP(t, "X-Forwarded-For", addr, "Authorization", wrong).Code
	}

	accepted := fillUntilRefused(t, use)
	assert.Equal(t, flowCeiling, accepted, "one counter row per address, up to the flow's ceiling")
	assert.Equal(t, flowCeiling, s.namespaceRows(t, "agent_tokens"))

	requireOtherFlowsWork(t, s, "agent_tokens")

	// At its ceiling the flow refuses a network without a counter with the
	// time left until the next sweep; a network with one is still counted,
	// and past its own limit waits for the end of its own hour.
	s.clock.Advance(30 * time.Minute)
	rec := s.rawMCP(t, "X-Forwarded-For", "203.0.113.200", "Authorization", wrong)
	require.Equal(t, http.StatusTooManyRequests, rec.Code)
	assert.Equal(t, "3600", rec.Header().Get("Retry-After"))
	assert.Equal(t, http.StatusUnauthorized, use("203.0.113.10"), "its counter exists: counted, still under the limit")
	rec = s.rawMCP(t, "X-Forwarded-For", "203.0.113.10", "Authorization", wrong)
	require.Equal(t, http.StatusTooManyRequests, rec.Code)
	assert.Equal(t, "1800", rec.Header().Get("Retry-After"), "the counter went on counting: its own hour, not the sweep's")
	assert.Equal(t, flowCeiling, s.namespaceRows(t, "agent_tokens"), "no row was added past the ceiling")
}

// And the other way: password reset requests fill their own ceiling, and the
// failed agent tokens and household creation go on.
func TestResetRequestsCannotHoldUpOtherEndpoints(t *testing.T) {
	cfg := proxiedConfig()
	cfg.Counters.MaxRows = flowCeiling
	s := newAppStack(t, cfg)
	s.createHousehold(t, "ada@example.com", "en")

	fillUntilRefused(t, func(addr string) int {
		return s.askReset(t, "nobody@example.com", "X-Forwarded-For", addr).Code
	})
	assert.Equal(t, flowCeiling, s.namespaceRows(t, "password_reset_request"))

	requireOtherFlowsWork(t, s, "password_reset_request")
	rec := s.askReset(t, "ada@example.com", "X-Forwarded-For", "203.0.113.201")
	requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_requests")
}
