package service

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// A token is the prefix and 32 random bytes in unpadded base64url; only the
// SHA-256 of the bytes is stored, and the text maps back to it.
func TestAgentTokenFormat(t *testing.T) {
	seen := map[string]bool{}
	for range 50 {
		secret, hash, err := newAgentToken()
		require.NoError(t, err)
		require.True(t, strings.HasPrefix(secret, "hgz_"), secret)
		assert.Len(t, secret, len("hgz_")+43)
		raw, err := base64.RawURLEncoding.Strict().DecodeString(strings.TrimPrefix(secret, "hgz_"))
		require.NoError(t, err)
		assert.Len(t, raw, 32)
		sum := sha256.Sum256(raw)
		assert.Equal(t, sum[:], hash)
		got, ok := agentTokenHash(secret)
		require.True(t, ok)
		assert.Equal(t, hash, got)
		assert.False(t, seen[secret], "never the same token twice")
		seen[secret] = true
	}
}

// Text that cannot be a token is refused before anything is looked up.
func TestAgentTokenHashRefusesWhatCannotBeAToken(t *testing.T) {
	secret, _, err := newAgentToken()
	require.NoError(t, err)
	body := strings.TrimPrefix(secret, "hgz_")
	// The last character of 43 carries 2 unused bits: a different one that
	// decodes to the same bytes is not canonical.
	last := body[len(body)-1]
	alias := body[:len(body)-1] + string(last^1)
	for name, token := range map[string]string{
		"empty":          "",
		"prefix only":    "hgz_",
		"no prefix":      body,
		"other prefix":   "ghp_" + body,
		"upper prefix":   "HGZ_" + body,
		"padded":         secret + "=",
		"one short":      secret[:len(secret)-1],
		"one long":       secret + "A",
		"standard alpha": "hgz_" + strings.Repeat("+", 43),
		"space inside":   "hgz_" + body[:10] + " " + body[11:],
		"not canonical":  "hgz_" + alias,
	} {
		if name == "not canonical" {
			if raw, err := base64.RawURLEncoding.DecodeString(alias); err != nil || string(raw) != mustDecode(t, body) {
				continue // the flipped bit was a used one: a different token, not an alias
			}
		}
		_, ok := agentTokenHash(token)
		assert.False(t, ok, name)
	}
}

func mustDecode(t *testing.T, s string) string {
	t.Helper()
	raw, err := base64.RawURLEncoding.DecodeString(s)
	require.NoError(t, err)
	return string(raw)
}

func TestCleanTokenName(t *testing.T) {
	name, err := cleanTokenName("  Kitchen   assistant ")
	require.NoError(t, err)
	assert.Equal(t, "Kitchen assistant", name)
	_, err = cleanTokenName("   ")
	require.ErrorIs(t, err, ErrTokenNameBlank)
	_, err = cleanTokenName(strings.Repeat("a", 61))
	require.ErrorIs(t, err, ErrTokenNameTooLong)
	name, err = cleanTokenName(strings.Repeat("é", 60))
	require.NoError(t, err, "60 characters, whatever their bytes")
	assert.Equal(t, strings.Repeat("é", 60), name)
	_, err = cleanTokenName("Kitchen\nassistant")
	require.ErrorIs(t, err, ErrTokenNameUnusable)
}

// The tools a token is given: those asked for, checked against the
// catalogue and the access, then against the household's limits; with none
// asked for, every tool the access permits that the household allows.
func TestTokenTools(t *testing.T) {
	require.ErrorIs(t, checkTokenTools([]string{"get_now", "no_such_tool"}, true), ErrUnknownTool)
	require.ErrorIs(t, checkTokenTools([]string{"get_health"}, true), ErrUnknownTool, "a public tool is not given")
	require.ErrorIs(t, checkTokenTools([]string{"get_now", "create_task"}, false), ErrToolNeedsReadWrite)
	require.ErrorIs(t, checkTokenTools([]string{"create_task", "no_such_tool"}, false), ErrUnknownTool, "an unknown name is reported first")
	require.NoError(t, checkTokenTools([]string{"get_now", "preview_schedule"}, false), "previewing is a read")
	require.NoError(t, checkTokenTools([]string{"delete_task"}, true))

	got, err := grantedTools([]string{"update_me", "get_now"}, true, nil)
	require.NoError(t, err)
	assert.Equal(t, []string{"get_now", "update_me"}, got, "in the catalogue's order")
	_, err = grantedTools([]string{"get_now", "create_task"}, true, []string{"create_task"})
	require.ErrorIs(t, err, ErrToolSwitchedOff)

	all, err := grantedTools(nil, true, []string{"delete_task"})
	require.NoError(t, err)
	assert.Contains(t, all, "create_task")
	assert.NotContains(t, all, "delete_task", "a tool switched off is not given by default")
	reads, err := grantedTools(nil, false, nil)
	require.NoError(t, err)
	assert.Contains(t, reads, "preview_schedule")
	assert.NotContains(t, reads, "create_task", "a read-only token is given reads only")
	everyRead := []string{"get_me", "get_now", "get_task", "get_upcoming", "list_members", "list_rooms", "list_tasks", "preview_schedule"}
	_, err = grantedTools(nil, false, everyRead)
	require.ErrorIs(t, err, ErrToolSwitchedOff, "nothing left to give")
}

// settingsHouseholds answers the household's limits, or fails.
type settingsHouseholds struct {
	store.HouseholdRepository
	st    store.AgentSettings
	err   error
	reads int
}

func (h *settingsHouseholds) GetAgentSettings(context.Context) (store.AgentSettings, error) {
	h.reads++
	return h.st, h.err
}

type direct struct{}

func (direct) Do(ctx context.Context, fn func(context.Context) error) error { return fn(ctx) }

func policyWith(h *settingsHouseholds) AgentPolicy {
	accounts := NewAccountService(AccountDeps{Households: h, HouseholdTx: direct{}}, AccountConfig{})
	return AgentPolicy{Agents: NewAgentService(accounts, nil, nil, AgentConfig{})}
}

func agentContext(readOnly bool, tools ...string) context.Context {
	return auth.With(context.Background(), auth.Identity{
		MemberID: uuid.New(), HouseholdID: uuid.New(),
		Agent: &auth.AgentGrant{TokenID: uuid.New(), ReadOnly: readOnly, Tools: tools},
	})
}

// A tool is available when the household has agent access on, has not
// switched it off, the token was given it, and the token may change things
// or the tool only reads. Each refusal has its own code.
func TestAgentPolicyMatrix(t *testing.T) {
	on := &settingsHouseholds{st: store.AgentSettings{Enabled: true, DisabledTools: []string{"delete_task"}}}
	off := &settingsHouseholds{st: store.AgentSettings{Enabled: false}}
	full := agentContext(false, "get_now", "create_task", "delete_task")
	tests := []struct {
		name   string
		h      *settingsHouseholds
		ctx    context.Context //nolint:containedctx // each case's caller
		tool   string
		code   string
		messge i18n.MessageID
	}{
		{"allowed read", on, full, "get_now", "", ""},
		{"allowed change", on, full, "create_task", "", ""},
		{"public tool, nobody", off, context.Background(), "get_health", "", ""},
		{"nobody", on, context.Background(), "get_now", RefusalNotSignedIn, i18n.ErrorNotSignedIn},
		{"a session, not a token", on, auth.With(context.Background(), auth.Identity{MemberID: uuid.New(), HouseholdID: uuid.New()}), "get_now", RefusalNotSignedIn, i18n.ErrorNotSignedIn},
		{"household off", off, full, "get_now", RefusalAgentAccessOff, i18n.ErrorAgentAccessOff},
		{"tool switched off", on, full, "delete_task", RefusalToolDisabled, i18n.ErrorToolDisabled},
		{"token lacks the tool", on, full, "get_me", RefusalToolNotOnToken, i18n.ErrorToolNotOnToken},
		{"read token holding a change tool", on, agentContext(true, "get_now", "create_task"), "create_task", RefusalToolNotOnToken, i18n.ErrorToolNotOnToken},
		{"read token, read tool", on, agentContext(true, "get_now"), "get_now", "", ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := policyWith(tt.h)
			code, message, err := p.ToolRefusal(tt.ctx, tt.tool)
			require.NoError(t, err)
			assert.Equal(t, tt.code, code)
			assert.Equal(t, tt.messge, message)
			enabled, err := p.ToolEnabled(tt.ctx, tt.tool)
			require.NoError(t, err)
			assert.Equal(t, tt.code == "", enabled)
		})
	}
}

// The policy fails closed: limits that cannot be read, or a tool the
// catalogue does not know, refuse the tool with an error for the caller to
// log.
func TestAgentPolicyFailsClosed(t *testing.T) {
	boom := errors.New("database down")
	p := policyWith(&settingsHouseholds{err: boom})
	enabled, err := p.ToolEnabled(agentContext(false, "get_now"), "get_now")
	require.ErrorIs(t, err, boom)
	assert.False(t, enabled)

	p = policyWith(&settingsHouseholds{st: store.AgentSettings{Enabled: true}})
	enabled, err = p.ToolEnabled(agentContext(false, "no_such_tool"), "no_such_tool")
	require.Error(t, err)
	assert.False(t, enabled)
}

// Within one Scope the limits are read once; outside one, every question
// reads them again, so a change applies from the next request.
func TestAgentPolicyReadsTheLimitsOncePerScope(t *testing.T) {
	h := &settingsHouseholds{st: store.AgentSettings{Enabled: true}}
	p := policyWith(h)
	ctx := p.Scope(agentContext(false, "get_now", "get_me"))
	for range 3 {
		ok, err := p.ToolEnabled(ctx, "get_now")
		require.NoError(t, err)
		assert.True(t, ok)
	}
	assert.Equal(t, 1, h.reads)
	assert.Equal(t, ctx, p.Scope(ctx), "a scope is not opened twice")

	h.st.Enabled = false
	ok, err := p.ToolEnabled(ctx, "get_me")
	require.NoError(t, err)
	assert.True(t, ok, "the same request keeps what it read")
	ok, err = p.ToolEnabled(p.Scope(agentContext(false, "get_me")), "get_me")
	require.NoError(t, err)
	assert.False(t, ok, "the next request reads the change")
}

func TestAgentTokenView(t *testing.T) {
	now := time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC)
	tok := store.AgentToken{ExpiresAt: now.Add(1), Tools: []string{"update_me", "unknown", "get_now"}}
	v := view(tok, now)
	assert.Equal(t, AgentTokenActive, v.State)
	assert.Equal(t, []string{"get_now", "update_me"}, v.Tools)
	tok.ExpiresAt = now
	assert.Equal(t, AgentTokenExpired, view(tok, now).State, "expired at its expiry instant")
	tok.RevokedAt = &now
	assert.Equal(t, AgentTokenRevoked, view(tok, now).State)
}

// A change to the limits naming an unknown tool, or one tool both to switch
// off and on, is refused before anything is read or written; so is a token
// asked for with an empty list of tools.
func TestAgentRequestsAreCheckedFirst(t *testing.T) {
	// The households repository is nil inside: any read or write panics.
	s := policyWith(&settingsHouseholds{}).Agents
	ctx := auth.With(context.Background(), auth.Identity{MemberID: uuid.New(), HouseholdID: uuid.New()})
	_, err := s.UpdateSettings(ctx, store.AgentSettingsChange{SwitchOff: []string{"get_now"}, SwitchOn: []string{"no_such_tool"}})
	require.ErrorIs(t, err, ErrUnknownTool)
	_, err = s.UpdateSettings(ctx, store.AgentSettingsChange{SwitchOff: []string{"get_now", "get_me"}, SwitchOn: []string{"get_me"}})
	require.ErrorIs(t, err, ErrConflictingSwitch)
	_, err = s.CreateToken(ctx, NewAgentToken{Name: "Kitchen", Access: store.AgentAccessRead, Tools: []string{}})
	require.ErrorIs(t, err, ErrNoTools, "an empty list never means every tool")
}

// failingRateLimits creates a counter row for the first hit and fails the
// second, as a transaction that rolls back after creating one.
type failingRateLimits struct {
	store.RateLimitRepository
	hits int
}

func (r *failingRateLimits) Hit(_ context.Context, _ []byte, _ string, _ bool, now time.Time, _ time.Duration) (store.RateWindow, error) {
	r.hits++
	if r.hits%2 == 0 {
		return store.RateWindow{}, errors.New("connection lost")
	}
	return store.RateWindow{Start: now, Hits: 1, Created: true}, nil
}

func (r *failingRateLimits) CountByNamespace(context.Context) (map[string]int64, error) {
	return map[string]int64{}, nil
}

// A failed use whose counting transaction fails adds nothing to the counter
// table's ceiling: the row it created was rolled back.
func TestAFailedCountAddsNoRowToTheCeiling(t *testing.T) {
	now := time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC)
	accounts := NewAccountService(AccountDeps{RateLimits: &failingRateLimits{}, IdentityTx: direct{}, Now: func() time.Time { return now }},
		AccountConfig{MaxCounterRows: 1, SweepInterval: time.Hour})
	s := NewAgentService(accounts, nil, nil, AgentConfig{FailureLimit: 20, FailureNetworkLimit: 200})
	limits := networkLimits(limitAgentTokenFailures, Client{Address: "a", Network: "n"}, 20, 200, agentTokenFailureWindow)
	for range 3 {
		_, err := s.countFailure(context.Background(), limits, now)
		require.Error(t, err)
	}
	full, err := accounts.ceiling.reached(context.Background(), tableRateLimits, LimitAgentTokens, now, accounts.countRows(tableRateLimits))
	require.NoError(t, err)
	assert.False(t, full, "rolled-back rows are not counted")
}
