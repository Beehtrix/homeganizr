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

// fillToCeiling calls try with a new network address each time until the
// flow holds its ceiling of unprotected rows, and returns how many addresses
// that took.
func fillToCeiling(t *testing.T, s appStack, namespace string, try func(addr string) int) int {
	t.Helper()
	for i := range 200 {
		try(fmt.Sprintf("203.0.113.%d", i+10))
		if s.namespaceRows(t, namespace) >= flowCeiling {
			return i + 1
		}
	}
	require.Fail(t, "the flow never reached its ceiling")
	return 0
}

// keysOutside returns the keys of every row of rate_limits that is not of
// the flow.
func (s appStack) keysOutside(t *testing.T, namespace string) map[string]bool {
	t.Helper()
	rows, err := s.superuser.Query(t.Context(), "SELECT key FROM rate_limits WHERE namespace <> $1", namespace)
	require.NoError(t, err)
	defer rows.Close()
	keys := map[string]bool{}
	for rows.Next() {
		var k []byte
		require.NoError(t, rows.Scan(&k))
		keys[string(k)] = true
	}
	require.NoError(t, rows.Err())
	return keys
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
// counter table and no more: at it, a failed use from a new address is still
// counted (room is made by evicting the flow's oldest counters, and only
// them), and household creation, joining by invite, choosing a password and
// asking for a reset go on, counted, with their rows untouched and the reset
// mail still sent.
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

	assert.Equal(t, flowCeiling, fillToCeiling(t, s, "agent_tokens", use), "one counter row per address, up to the flow's ceiling")
	requireOtherFlowsWork(t, s, "agent_tokens")
	others := s.keysOutside(t, "agent_tokens")
	require.NotEmpty(t, others)

	// At its ceiling the flow serves a network without a counter, which
	// takes the place of the oldest, and goes on counting.
	for i := range 30 {
		assert.Equal(t, http.StatusUnauthorized, use(fmt.Sprintf("198.51.100.%d", 100+i)), "a new address is counted, not refused")
	}
	assert.LessOrEqual(t, s.namespaceRows(t, "agent_tokens"), flowCeiling, "the flow turned over within its ceiling")
	assert.Equal(t, others, s.keysOutside(t, "agent_tokens"), "no other flow lost a row")
	assert.Equal(t, http.StatusUnauthorized, use("198.51.100.200"))
	assert.Equal(t, http.StatusUnauthorized, use("198.51.100.200"))
	rec := s.rawMCP(t, "X-Forwarded-For", "198.51.100.200", "Authorization", wrong)
	require.Equal(t, http.StatusTooManyRequests, rec.Code, "an address past its own limit waits for its own hour")
	assert.Equal(t, "3600", rec.Header().Get("Retry-After"))
}

// And the other way: password reset requests fill their own ceiling, and
// the failed agent tokens and household creation go on, as does the reset
// request of a new address.
func TestResetRequestsCannotHoldUpOtherEndpoints(t *testing.T) {
	cfg := proxiedConfig()
	cfg.Counters.MaxRows = flowCeiling
	s := newAppStack(t, cfg)
	s.createHousehold(t, "ada@example.com", "en")

	n := 0
	fillToCeiling(t, s, "password_reset_request", func(addr string) int {
		n++
		return s.askReset(t, fmt.Sprintf("nobody%d@example.com", n), "X-Forwarded-For", addr).Code
	})

	requireOtherFlowsWork(t, s, "password_reset_request")
	others := s.keysOutside(t, "password_reset_request")
	for i := range 20 {
		rec := s.askReset(t, "ada@example.com", "X-Forwarded-For", fmt.Sprintf("198.51.100.%d", 100+i))
		assert.Equal(t, http.StatusAccepted, rec.Code, "a new address is served at the flow's ceiling")
		s.clock.Advance(time.Minute)
	}
	assert.Equal(t, others, s.keysOutside(t, "password_reset_request"), "no other flow lost a row")
}

// namespaceUnprotectedRows counts the rows of one flow in rate_limits that
// count against its ceiling.
func (s appStack) namespaceUnprotectedRows(t *testing.T, namespace string) int {
	t.Helper()
	var n int
	require.NoError(t, s.superuser.QueryRow(t.Context(), "SELECT count(*) FROM rate_limits WHERE namespace = $1 AND NOT protected", namespace).Scan(&n))
	return n
}
