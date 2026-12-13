package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/service"
)

const (
	agentTokensPath   = "/api/v1/agent-tokens"
	agentSettingsPath = "/api/v1/agent-settings"
)

// agentsAPI is a signed-in member's calls to the agent access operations.
type agentsAPI struct {
	s      appStack
	cookie *http.Cookie
}

func (a agentsAPI) do(t *testing.T, method, target, body string) *httptest.ResponseRecorder {
	t.Helper()
	if method == http.MethodPost && target == agentTokensPath {
		body = withTestPassword(body)
	}
	return a.s.call(t, method, target, body, "Cookie", cookieHeader(a.cookie))
}

// withTestPassword adds the member's password, which creating a token asks
// for again, to a JSON object that does not carry one: the members of these
// tests all have testPassword.
func withTestPassword(body string) string {
	if !strings.HasPrefix(body, "{") || strings.Contains(body, `"password"`) {
		return body
	}
	rest := strings.TrimPrefix(body, "{")
	sep := ","
	if strings.HasPrefix(strings.TrimSpace(rest), "}") {
		sep = ""
	}
	return `{"password":"` + testPassword + `"` + sep + rest
}

// create creates a token with body, which must succeed.
func (a agentsAPI) create(t *testing.T, body string) gen.CreatedAgentToken {
	t.Helper()
	rec := a.do(t, http.MethodPost, agentTokensPath, body)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	var created gen.CreatedAgentToken
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &created))
	return created
}

func (a agentsAPI) list(t *testing.T) gen.AgentTokens {
	t.Helper()
	rec := a.do(t, http.MethodGet, agentTokensPath, "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var list gen.AgentTokens
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &list))
	return list
}

func (a agentsAPI) settings(t *testing.T) gen.AgentSettings {
	t.Helper()
	rec := a.do(t, http.MethodGet, agentSettingsPath, "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var st gen.AgentSettings
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &st))
	return st
}

func (a agentsAPI) changeSettings(t *testing.T, body string) gen.AgentSettings {
	t.Helper()
	rec := a.do(t, http.MethodPatch, agentSettingsPath, body)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var st gen.AgentSettings
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &st))
	return st
}

func (a agentsAPI) revoke(t *testing.T, id uuid.UUID) *httptest.ResponseRecorder {
	t.Helper()
	return a.do(t, http.MethodDelete, agentTokensPath+"/"+id.String(), "")
}

// bearer adds an Authorization header to every request, as an agent does.
type bearer struct{ token string }

func (b bearer) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("Authorization", "Bearer "+b.token)
	return http.DefaultTransport.RoundTrip(r)
}

// served serves the stack's public handler over real HTTP (from 127.0.0.1).
func (s appStack) served(t *testing.T) string {
	t.Helper()
	ts := httptest.NewServer(s.public)
	t.Cleanup(ts.Close)
	return ts.URL
}

// agent connects to /mcp at base with the token (none when "").
func agent(t *testing.T, base, token string) *sdk.ClientSession {
	t.Helper()
	tr := &sdk.StreamableClientTransport{Endpoint: base + "/mcp"}
	if token != "" {
		tr.HTTPClient = &http.Client{Transport: bearer{token: token}}
	}
	session, err := sdk.NewClient(&sdk.Implementation{Name: "agent", Version: "0"}, nil).Connect(t.Context(), tr, nil)
	require.NoError(t, err)
	t.Cleanup(func() { _ = session.Close() })
	return session
}

func listTools(t *testing.T, session *sdk.ClientSession) []string {
	t.Helper()
	res, err := session.ListTools(t.Context(), nil)
	require.NoError(t, err)
	names := make([]string, 0, len(res.Tools))
	for _, tool := range res.Tools {
		names = append(names, tool.Name)
	}
	return names
}

// useTool calls a tool and returns whether it failed and its text.
func useTool(t *testing.T, session *sdk.ClientSession, name string, args map[string]any) (bool, string) {
	t.Helper()
	if args == nil {
		args = map[string]any{}
	}
	res, err := session.CallTool(t.Context(), &sdk.CallToolParams{Name: name, Arguments: args})
	require.NoError(t, err)
	require.NotEmpty(t, res.Content)
	text, ok := res.Content[0].(*sdk.TextContent)
	require.True(t, ok)
	return res.IsError, text.Text
}

// toolCode is the error code of a refused call.
func toolCode(t *testing.T, session *sdk.ClientSession, name string, args map[string]any) string {
	t.Helper()
	isError, text := useTool(t, session, name, args)
	require.True(t, isError, "%s answered %s", name, text)
	var e gen.Error
	require.NoError(t, json.Unmarshal([]byte(text), &e), text)
	return e.Code
}

// wait lets d pass on the clock, the member behind a using the app every
// ten days or less, so that their session stays on.
func (a agentsAPI) wait(t *testing.T, d time.Duration) {
	t.Helper()
	const step = 10 * 24 * time.Hour
	for d > 0 {
		a.s.clock.Advance(min(d, step))
		d -= min(d, step)
		require.Equal(t, http.StatusOK, a.do(t, http.MethodGet, "/api/v1/me", "").Code)
	}
}

// rawMCP posts a tools/list to /mcp through the public handler with the
// headers given as name, value pairs.
func (s appStack) rawMCP(t *testing.T, headers ...string) *httptest.ResponseRecorder {
	t.Helper()
	return s.call(t, http.MethodPost, "/mcp", `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`,
		append([]string{"Accept", "application/json, text/event-stream", "MCP-Protocol-Version", "2025-06-18"}, headers...)...)
}

// From creating a token to an agent using it, to revoking it.
func TestAnAgentActsAsTheMemberWithAToken(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	ada := agentsAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	before := s.clock.Now()

	created := ada.create(t, `{"name":"  Kitchen   assistant ","access":"read_write"}`)
	secret := created.Secret
	require.True(t, strings.HasPrefix(secret, "hgz_"), secret)
	tok := created.Token
	assert.Equal(t, "Kitchen assistant", tok.Name, "cleaned like a room name")
	assert.Equal(t, gen.AgentAccess("read_write"), tok.Access)
	assert.Equal(t, gen.AgentTokenState("active"), tok.State)
	assert.Equal(t, before.Add(90*24*time.Hour), tok.ExpiresAt.UTC(), "90 days by default, from the server's clock")
	assert.Nil(t, tok.LastUsedAt)
	assert.Contains(t, tok.Tools, "delete_task", "every tool its access permits")
	assert.NotContains(t, tok.Tools, "get_health", "a public tool is not given")

	// Only the hash is stored.
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(secret, "hgz_"))
	require.NoError(t, err)
	sum := sha256.Sum256(raw)
	var stored []byte
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT token_hash FROM agent_tokens WHERE id = $1`, tok.Id).Scan(&stored))
	assert.Equal(t, sum[:], stored)

	// The list never shows the secret.
	listed := ada.list(t)
	require.Len(t, listed, 1)
	assert.Equal(t, tok.Id, listed[0].Id)
	body := ada.do(t, http.MethodGet, agentTokensPath, "").Body.String()
	assert.NotContains(t, body, secret)
	assert.NotContains(t, body, strings.TrimPrefix(secret, "hgz_"))
	assert.NotContains(t, body, "hash")

	// The agent acts as ada.
	base := s.served(t)
	session := agent(t, base, secret)
	tools := listTools(t, session)
	assert.Contains(t, tools, "get_health")
	assert.Contains(t, tools, "create_task")
	assert.Contains(t, tools, "delete_task")
	isError, text := useTool(t, session, "get_me", nil)
	require.False(t, isError, text)
	assert.Contains(t, text, `"email":"ada@example.com"`)

	// Through the same services: the task is created, and the app sees it.
	isError, text = useTool(t, session, "create_task", map[string]any{"body": map[string]any{
		"title": "Water the plants", "schedule": map[string]any{"kind": "oneOff", "when": map[string]any{"mode": "noDate"}}}})
	require.False(t, isError, text)
	var task struct {
		ID string `json:"id"`
	}
	require.NoError(t, json.Unmarshal([]byte(text), &task))
	tasks := tasksAPI{s, ada.cookie}
	require.Equal(t, http.StatusOK, tasks.do(t, http.MethodGet, "/api/v1/tasks/"+task.ID, "").Code)

	// Deleting a task: it leaves every list, and is kept, marked, in the
	// database.
	isError, text = useTool(t, session, "delete_task", map[string]any{"taskId": task.ID})
	require.False(t, isError, text)
	assert.Equal(t, http.StatusNotFound, tasks.do(t, http.MethodGet, "/api/v1/tasks/"+task.ID, "").Code)
	var deletedBy string
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT deleted_by::text FROM tasks WHERE id = $1 AND deleted_at IS NOT NULL`, task.ID).Scan(&deletedBy))
	me := decodeMe(t, ada.do(t, http.MethodGet, "/api/v1/me", ""))
	assert.Equal(t, me.Member.Id.String(), deletedBy, "deleted by the token's member")

	// The use is recorded, at most once an hour.
	listed = ada.list(t)
	require.NotNil(t, listed[0].LastUsedAt)
	firstUse := listed[0].LastUsedAt.UTC()
	s.clock.Advance(30 * time.Minute)
	useTool(t, session, "get_now", nil)
	assert.Equal(t, firstUse, ada.list(t)[0].LastUsedAt.UTC(), "not written again within the hour")
	s.clock.Advance(31 * time.Minute)
	useTool(t, session, "get_now", nil)
	assert.Equal(t, firstUse.Add(61*time.Minute), ada.list(t)[0].LastUsedAt.UTC())

	// Revoked: it stops at once, and stays listed as revoked.
	require.Equal(t, http.StatusNoContent, ada.revoke(t, tok.Id).Code)
	rec := s.rawMCP(t, "Authorization", "Bearer "+secret)
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	listed = ada.list(t)
	require.Len(t, listed, 1)
	assert.Equal(t, gen.AgentTokenState("revoked"), listed[0].State)
	require.NotNil(t, listed[0].RevokedAt)
	require.Equal(t, http.StatusNoContent, ada.revoke(t, tok.Id).Code, "revoking again changes nothing")
	requireRefusal(t, ada.revoke(t, uuid.New()), http.StatusNotFound, "agent_token_not_found")

	// Logged with ids only; the secret never reaches the log.
	line := s.logs.One("agent token created")
	assert.Equal(t, "INFO", line.Level)
	assert.Equal(t, tok.Id.String(), line.Str(observability.KeyTokenID))
	assert.Equal(t, me.Member.Id.String(), line.Str(observability.KeyMemberID))
	assert.NotEmpty(t, line.Str(observability.KeyHouseholdID))
	revoked := s.logs.One("agent token revoked")
	assert.Equal(t, tok.Id.String(), revoked.Str(observability.KeyTokenID))
	assert.NotContains(t, s.logs.Text(), secret)
	assert.NotContains(t, s.logs.Text(), strings.TrimPrefix(secret, "hgz_"))
	assert.NotContains(t, s.logs.Text(), "Kitchen assistant", "nor the name the member chose")
	assert.NotContains(t, s.scrape(t), strings.TrimPrefix(secret, "hgz_"))
}

// The HTTP API never honours a token; the agent endpoint never honours the
// session cookie.
func TestEachCarrierBelongsToItsEndpoint(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	ada := agentsAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	secret := ada.create(t, `{"name":"bot","access":"read_write"}`).Secret

	for _, target := range []string{"/api/v1/me", "/api/v1/now", agentTokensPath} {
		requireRefusal(t, s.call(t, http.MethodGet, target, "", "Authorization", "Bearer "+secret), http.StatusUnauthorized, "not_signed_in")
	}
	requireRefusal(t, s.call(t, http.MethodPost, agentTokensPath, `{"name":"x","access":"read"}`, "Authorization", "Bearer "+secret),
		http.StatusUnauthorized, "not_signed_in")

	// /mcp with only the cookie: nobody.
	ts := httptest.NewServer(s.public)
	t.Cleanup(ts.Close)
	session, err := sdk.NewClient(&sdk.Implementation{Name: "t", Version: "0"}, nil).Connect(t.Context(), &sdk.StreamableClientTransport{
		Endpoint: ts.URL + "/mcp", HTTPClient: &http.Client{Transport: cookieTransport{cookie: cookieHeader(ada.cookie)}},
	}, nil)
	require.NoError(t, err)
	t.Cleanup(func() { _ = session.Close() })
	assert.Equal(t, []string{"get_health"}, listTools(t, session), "only the public tools")
	assert.Equal(t, "not_signed_in", toolCode(t, session, "get_me", nil))
	isError, _ := useTool(t, session, "get_health", nil)
	assert.False(t, isError, "the public tool works")
}

type cookieTransport struct{ cookie string }

func (c cookieTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("Cookie", c.cookie)
	return http.DefaultTransport.RoundTrip(r)
}

// Whatever is wrong with a token, the answer is the same 401.
func TestEveryBadTokenGetsOneAnswer(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	owner := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	ada := agentsAPI{s, owner.cookie}
	revoked := ada.create(t, `{"name":"revoked","access":"read"}`)
	require.Equal(t, http.StatusNoContent, ada.revoke(t, revoked.Token.Id).Code)
	expiring := ada.create(t, `{"name":"short","access":"read","lifetime_days":30}`)
	kimCookie, kimMe := s.inviteMember(t, owner, "Kim", "kim@example.com")
	kims := agentsAPI{s, kimCookie}.create(t, `{"name":"kim's","access":"read"}`)
	require.Equal(t, http.StatusNoContent, owner.do(t, http.MethodDelete, "/api/v1/members/"+kimMe.Member.Id.String(), "").Code)
	valid := ada.create(t, `{"name":"valid","access":"read"}`).Secret

	s.clock.Advance(30*24*time.Hour - time.Microsecond)
	assert.Equal(t, http.StatusOK, s.rawMCP(t, "Authorization", "Bearer "+expiring.Secret).Code, "works until its expiry")
	s.clock.Advance(time.Microsecond)

	unknown := "hgz_" + base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	var first string
	for name, headers := range map[string][]string{
		"unknown":        {"Authorization", "Bearer " + unknown},
		"malformed":      {"Authorization", "Bearer not-a-token"},
		"expired":        {"Authorization", "Bearer " + expiring.Secret},
		"revoked":        {"Authorization", "Bearer " + revoked.Secret},
		"member removed": {"Authorization", "Bearer " + kims.Secret},
		"other scheme":   {"Authorization", "Basic " + valid},
		"empty":          {"Authorization", "Bearer"},
		"two headers":    {"Authorization", "Bearer " + valid, "Authorization", "Bearer " + valid},
	} {
		rec := s.rawMCP(t, headers...)
		require.Equal(t, http.StatusUnauthorized, rec.Code, "%s: %s", name, rec.Body.String())
		assert.Equal(t, `Bearer error="invalid_token"`, rec.Header().Get("WWW-Authenticate"), name)
		if first == "" {
			first = rec.Body.String()
		}
		assert.Equal(t, first, rec.Body.String(), "%s: the same answer", name)
	}
	assert.Contains(t, first, `"code":"invalid_token"`)
	assert.Equal(t, http.StatusOK, s.rawMCP(t, "Authorization", "Bearer "+valid).Code)

	// No secret is ever logged, not even a wrong one.
	for _, secret := range []string{unknown, expiring.Secret, revoked.Secret, kims.Secret, valid} {
		assert.NotContains(t, s.logs.Text(), strings.TrimPrefix(secret, "hgz_"))
	}
	refused := s.logs.Find("agent token refused")
	require.NotEmpty(t, refused)
	assert.Equal(t, "WARN", refused[0].Level)
	assert.Len(t, refused, 1, "failed uses are logged a few times a minute at most")
}

// Failed token uses are limited per network address, in the database: past
// the limit a failed use from there is answered with the wait instead of
// 401, until the hour is over. A valid token is always accepted, from there
// too; other addresses are not held back.
func TestFailedTokenUsesAreLimitedPerAddress(t *testing.T) {
	cfg := appConfig(testHTTPConfig())
	cfg.AgentTokens.FailureLimit = 3
	s := newAppStack(t, cfg)
	ada := agentsAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	valid := ada.create(t, `{"name":"valid","access":"read"}`).Secret
	wrong := "hgz_" + base64.RawURLEncoding.EncodeToString(make([]byte, 32))

	for range 2 {
		assert.Equal(t, http.StatusUnauthorized, s.rawMCP(t, "Authorization", "Bearer "+wrong).Code)
	}
	assert.Equal(t, http.StatusOK, s.rawMCP(t, "Authorization", "Bearer "+valid).Code, "a valid token is no failure")
	assert.Equal(t, http.StatusUnauthorized, s.rawMCP(t, "Authorization", "Bearer "+wrong).Code, "the third failure is still answered")
	rec := s.rawMCP(t, "Authorization", "Bearer "+wrong)
	require.Equal(t, http.StatusTooManyRequests, rec.Code, rec.Body.String())
	assert.Equal(t, "3600", rec.Header().Get("Retry-After"), "until the hour is over")
	assert.Contains(t, rec.Body.String(), `"too_many_requests"`)
	assert.Equal(t, http.StatusTooManyRequests, s.rawMCP(t, "Authorization", "Bearer not-a-token").Code, "every failure from there waits")
	assert.Equal(t, http.StatusOK, s.rawMCP(t, "Authorization", "Bearer "+valid).Code, "a valid token is accepted, whatever the address did")
	isError, text := useTool(t, agent(t, s.served(t), valid), "get_now", nil)
	assert.False(t, isError, text)

	// The hour over, a failure is answered again; the sweep removes the
	// counters.
	s.clock.Advance(time.Hour)
	assert.Equal(t, http.StatusUnauthorized, s.rawMCP(t, "Authorization", "Bearer "+wrong).Code)
	require.Positive(t, s.rows(t, "rate_limits"))
	s.clock.Advance(time.Hour + time.Second)
	_, err := s.sweeper.Accounts.Sweep(t.Context())
	require.NoError(t, err)
	assert.Zero(t, s.rows(t, "rate_limits"), "the failure counters are swept")
	paused := s.logs.Find("agent token uses paused")
	require.NotEmpty(t, paused)
	assert.Equal(t, "WARN", paused[0].Level)
	assert.NotContains(t, s.logs.Text(), strings.TrimPrefix(valid, "hgz_"))
}

// Failed uses from one IPv6 /48 count together, whatever the /64: past the
// network limit a failure from any /64 of it waits; another /48 does not,
// and a valid token works from anywhere.
func TestFailedTokenUsesAreLimitedPerIPv6Network(t *testing.T) {
	cfg := proxiedConfig()
	cfg.AgentTokens.FailureLimit = 3
	cfg.AgentTokens.FailureNetworkLimit = 4
	s := newAppStack(t, cfg)
	ada := agentsAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	valid := ada.create(t, `{"name":"valid","access":"read"}`).Secret
	wrong := "Bearer hgz_" + base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	from := func(addr, authorization string) int {
		t.Helper()
		return s.rawMCP(t, "X-Forwarded-For", addr, "Authorization", authorization).Code
	}
	// Two failures from each of two /64s: under the /64 limit of 3.
	for _, addr := range []string{"2001:db8:7:1::1", "2001:db8:7:2::1", "2001:db8:7:1::2", "2001:db8:7:2::2"} {
		require.Equal(t, http.StatusUnauthorized, from(addr, wrong), addr)
	}
	assert.Equal(t, http.StatusTooManyRequests, from("2001:db8:7:3::1", wrong), "a third /64 of the same /48")
	assert.Equal(t, http.StatusOK, from("2001:db8:7:3::1", "Bearer "+valid), "a valid token is accepted")
	assert.Equal(t, http.StatusUnauthorized, from("2001:db8:8::1", wrong), "another /48 is not held back")
}

// Once an IPv6 /48 is over its limit, failed uses from further /64s inside it
// are refused without a counter row of their own: a paused network cannot
// fill the counter table one /64 at a time.
func TestAPausedIPv6NetworkAddsNoCounterRows(t *testing.T) {
	cfg := proxiedConfig()
	cfg.AgentTokens.FailureLimit = 3
	cfg.AgentTokens.FailureNetworkLimit = 4
	s := newAppStack(t, cfg)
	wrong := "Bearer hgz_" + base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	from := func(addr string) int {
		t.Helper()
		return s.rawMCP(t, "X-Forwarded-For", addr, "Authorization", wrong).Code
	}
	// Four failures from two /64s: the /48 is at its limit of 4.
	for _, addr := range []string{"2001:db8:9:1::1", "2001:db8:9:2::1", "2001:db8:9:1::2", "2001:db8:9:2::2"} {
		require.Equal(t, http.StatusUnauthorized, from(addr), addr)
	}
	require.Equal(t, http.StatusTooManyRequests, from("2001:db8:9:3::1"), "the /48 is over its limit")
	before := s.rows(t, "rate_limits")
	for i := 4; i < 12; i++ {
		assert.Equal(t, http.StatusTooManyRequests, from(fmt.Sprintf("2001:db8:9:%d::1", i)))
	}
	assert.Equal(t, before, s.rows(t, "rate_limits"), "new /64s of a paused /48 get no counter row")
}

// The household's limits and the token's scope decide which tools an agent
// has, from its next call: tools/list shows those, and the others are refused
// each with its own code.
func TestLimitsAndScopeDecideTheTools(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	owner := agentsAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	base := s.served(t)

	reader := agent(t, base, owner.create(t, `{"name":"reader","access":"read"}`).Secret)
	tools := listTools(t, reader)
	assert.Contains(t, tools, "get_now")
	assert.Contains(t, tools, "preview_schedule")
	assert.NotContains(t, tools, "create_task", "a read-only token has no tool that changes something")
	assert.Equal(t, "tool_not_on_token", toolCode(t, reader, "create_task", map[string]any{"body": map[string]any{}}))

	narrow := agent(t, base, owner.create(t, `{"name":"narrow","access":"read_write","tools":["get_now","complete_occurrence"]}`).Secret)
	assert.Equal(t, []string{"complete_occurrence", "get_health", "get_now"}, listTools(t, narrow))
	assert.Equal(t, "tool_not_on_token", toolCode(t, narrow, "get_me", nil))

	// The owner switches a tool off: gone from the existing token's next call.
	owner.changeSettings(t, `{"switch_off":["get_now"]}`)
	assert.Equal(t, []string{"complete_occurrence", "get_health"}, listTools(t, narrow))
	assert.Equal(t, "tool_disabled", toolCode(t, narrow, "get_now", nil))
	// Agent access off: every tool but the public ones, for every token.
	owner.changeSettings(t, `{"enabled":false}`)
	assert.Equal(t, []string{"get_health"}, listTools(t, reader))
	assert.Equal(t, "agent_access_off", toolCode(t, reader, "list_tasks", nil))
	assert.Equal(t, "agent_access_off", toolCode(t, narrow, "get_now", nil), "off says off, whatever else")
	isError, _ := useTool(t, reader, "get_health", nil)
	assert.False(t, isError)
	// Tokens can still be listed and created while it is off.
	assert.Len(t, owner.list(t), 2)
	// Back on, with nothing switched off.
	owner.changeSettings(t, `{"enabled":true,"switch_on":["get_now"]}`)
	isError, text := useTool(t, narrow, "get_now", nil)
	assert.False(t, isError, text)
	assert.Contains(t, listTools(t, reader), "list_tasks")

	// A token without a header: nobody, the public tools only.
	nobody := agent(t, base, "")
	assert.Equal(t, []string{"get_health"}, listTools(t, nobody))
	assert.Equal(t, "not_signed_in", toolCode(t, nobody, "get_now", nil))
}

// Creating a token: what is refused, the cap, and the lifetimes.
func TestCreatingATokenIsChecked(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	owner := agentsAPI{s, s.createHousehold(t, "ada@example.com", "fr")}
	owner.changeSettings(t, `{"switch_off":["delete_task"]}`)

	for body, code := range map[string]string{
		`{"name":"x","access":"read","tools":["create_task"]}`:           "tool_needs_read_write",
		`{"name":"x","access":"read_write","tools":["no_such_tool"]}`:    "unknown_tool",
		`{"name":"x","access":"read_write","tools":["get_health"]}`:      "unknown_tool",
		`{"name":"x","access":"read_write","tools":["delete_task"]}`:     "tool_switched_off",
		`{"name":"   ","access":"read"}`:                                 "invalid_name",
		`{"name":"` + strings.Repeat("a", 61) + `","access":"read"}`:     "invalid_name",
		`{"name":"a\u200bb\u200b\u200bc","access":"read"}`:               "invalid_name",
		`{"name":"x","access":"read","tools":["create_task","nothing"]}`: "unknown_tool",
	} {
		e := requireRefusal(t, owner.do(t, http.MethodPost, agentTokensPath, body), http.StatusUnprocessableEntity, code)
		assert.NotContains(t, e.Message, "error.", "a translated message: %s", body)
	}
	for _, body := range []string{
		`{"name":"x","access":"admin"}`,
		`{"name":"x","access":"read","lifetime_days":45}`,
		`{"name":"x","access":"read","tools":[]}`,
		`{"name":"x"}`,
	} {
		assert.Equal(t, http.StatusBadRequest, owner.do(t, http.MethodPost, agentTokensPath, body).Code, body)
	}
	assert.Empty(t, owner.list(t), "nothing was created")

	// A default list leaves out what the household switched off.
	all := owner.create(t, `{"name":"all","access":"read_write","lifetime_days":365}`)
	assert.NotContains(t, all.Token.Tools, "delete_task")
	assert.Equal(t, s.clock.Now().Add(365*24*time.Hour), all.Token.ExpiresAt.UTC())
	month := owner.create(t, `{"name":"month","access":"read","tools":["list_tasks","get_now"],"lifetime_days":30}`)
	assert.Equal(t, []string{"get_now", "list_tasks"}, month.Token.Tools, "in the catalogue's order")

	// At most 10 that work; revoking one makes room. An expired one does not
	// count.
	for range 8 {
		owner.create(t, `{"name":"more","access":"read"}`)
	}
	e := requireRefusal(t, owner.do(t, http.MethodPost, agentTokensPath, `{"name":"eleventh","access":"read"}`), http.StatusConflict, "too_many_tokens")
	assert.Equal(t, i18n.Render(i18n.French, i18n.ErrorTooManyTokens, nil), e.Message)
	require.Equal(t, http.StatusNoContent, owner.revoke(t, all.Token.Id).Code)
	owner.create(t, `{"name":"tenth again","access":"read"}`)
	requireRefusal(t, owner.do(t, http.MethodPost, agentTokensPath, `{"name":"eleventh","access":"read"}`), http.StatusConflict, "too_many_tokens")
	owner.wait(t, 30*24*time.Hour)
	owner.create(t, `{"name":"after the month","access":"read"}`)
}

// A member creates at most agent-tokens.creation-limit tokens in any 30
// days, revoked ones included, so their history stays bounded; the oldest
// leaving the 30 days makes room again.
func TestTokenCreationsAreLimitedPer30Days(t *testing.T) {
	cfg := appConfig(testHTTPConfig())
	cfg.AgentTokens.CreationLimit = 3
	s := newAppStack(t, cfg)
	owner := agentsAPI{s, s.createHousehold(t, "ada@example.com", "fr")}
	first := owner.create(t, `{"name":"one","access":"read"}`)
	require.Equal(t, http.StatusNoContent, owner.revoke(t, first.Token.Id).Code)
	owner.wait(t, 10*24*time.Hour)
	for range 2 {
		created := owner.create(t, `{"name":"more","access":"read"}`)
		require.Equal(t, http.StatusNoContent, owner.revoke(t, created.Token.Id).Code)
	}
	e := requireRefusal(t, owner.do(t, http.MethodPost, agentTokensPath, `{"name":"fourth","access":"read"}`), http.StatusConflict, "too_many_new_tokens")
	assert.Equal(t, i18n.Render(i18n.French, i18n.ErrorTooManyNewTokens, nil), e.Message)
	assert.Equal(t, 3, s.rows(t, "agent_tokens"))
	owner.wait(t, 20*24*time.Hour)
	requireRefusal(t, owner.do(t, http.MethodPost, agentTokensPath, `{"name":"fourth","access":"read"}`), http.StatusConflict, "too_many_new_tokens")
	s.clock.Advance(time.Second)
	owner.create(t, `{"name":"a month after the first","access":"read"}`)
	requireRefusal(t, owner.do(t, http.MethodPost, agentTokensPath, `{"name":"again","access":"read"}`), http.StatusConflict, "too_many_new_tokens")
}

// Changes to agent access count against the member's own limit (tokens and
// the household's limits together), answered with the wait.
func TestChangesToAgentAccessAreLimitedPerMember(t *testing.T) {
	cfg := appConfig(testHTTPConfig())
	cfg.AgentTokens.WriteRatePerMinute, cfg.AgentTokens.WriteBurst = 1, 1
	s := newAppStack(t, cfg)
	owner := agentsAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	owner.create(t, `{"name":"one","access":"read"}`)
	for _, call := range [][2]string{
		{http.MethodPost, `{"name":"two","access":"read"}`},
		{http.MethodPatch, `{"enabled":false}`},
	} {
		target := agentTokensPath
		if call[0] == http.MethodPatch {
			target = agentSettingsPath
		}
		rec := owner.do(t, call[0], target, call[1])
		requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_requests")
		assert.NotEmpty(t, rec.Header().Get("Retry-After"), call[0])
	}
	assert.Len(t, owner.list(t), 1)
	s.clock.Advance(time.Minute)
	owner.changeSettings(t, `{"enabled":false}`)
}

// Revoking a token while the owner removes its member never deadlocks: the
// revocation takes the member's row first, as every write naming the acting
// member, so it waits for the removal and then answers that the member is
// gone.
func TestRevokingRacesTheRemovalOfItsMember(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	owner := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	kimCookie, kimMe := s.inviteMember(t, owner, "Kim", "kim@example.com")
	kim := agentsAPI{s, kimCookie}
	tok := kim.create(t, `{"name":"kim's","access":"read"}`)

	// The removal holds Kim's row, as a removal does before deleting it.
	ctx := t.Context()
	tx, err := s.superuser.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = tx.Rollback(ctx) }()
	_, err = tx.Exec(ctx, `SELECT id FROM members WHERE id = $1 FOR UPDATE`, kimMe.Member.Id)
	require.NoError(t, err)

	answer := make(chan *httptest.ResponseRecorder, 1)
	go func() { answer <- kim.revoke(t, tok.Token.Id) }()
	require.Eventually(t, func() bool {
		var waiting int
		err := s.superuser.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`).Scan(&waiting)
		return err == nil && waiting > 0
	}, 5*time.Second, 5*time.Millisecond, "the revocation waits for the member's row")
	household := kimMe.Household.Id
	_, err = tx.Exec(ctx, `SELECT set_config('app.household_id', $1, true)`, household.String())
	require.NoError(t, err)
	var removed bool
	require.NoError(t, tx.QueryRow(ctx, `SELECT remove_member($1, $2,
		(SELECT id FROM members WHERE household_id = $1 AND owner), now())`, household, kimMe.Member.Id).Scan(&removed), "no deadlock")
	require.True(t, removed)
	require.NoError(t, tx.Commit(ctx))
	select {
	case rec := <-answer:
		requireRefusal(t, rec, http.StatusUnauthorized, "not_signed_in")
	case <-time.After(10 * time.Second):
		t.Fatal("the revocation did not finish after the removal")
	}
	assert.Empty(t, s.logs.AtLevel("ERROR"), "never a server failure")
}

// moreDevices signs the member in on n more browsers, each its own device, and
// returns their session cookies. Asking for the password again is counted and
// hashed one try at a time per device, so a test that wants many requests at
// once sends each from a device of its own.
func (s appStack) moreDevices(t *testing.T, email string, n int) []*http.Cookie {
	t.Helper()
	out := make([]*http.Cookie, 0, n)
	for i := range n {
		b := newBrowser()
		require.Equal(t, http.StatusOK, s.signInAs(t, b, fmt.Sprintf("198.51.100.%d", 100+i), email, testPassword).Code)
		out = append(out, b.session())
	}
	return out
}

// Many creations at once never pass the cap.
func TestTheTokenCapHoldsUnderConcurrentCreations(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	first := s.createHousehold(t, "ada@example.com", "en")
	owner := agentsAPI{s, first}
	for range 4 {
		owner.create(t, `{"name":"before","access":"read"}`)
	}
	cookies := append([]*http.Cookie{first}, s.moreDevices(t, "ada@example.com", service.MaxDevices-1)...)
	codes := make(chan int, len(cookies))
	var wg sync.WaitGroup
	for _, c := range cookies {
		wg.Go(func() {
			codes <- agentsAPI{s, c}.do(t, http.MethodPost, agentTokensPath, `{"name":"racer","access":"read"}`).Code
		})
	}
	wg.Wait()
	close(codes)
	created := 0
	for c := range codes {
		switch c {
		case http.StatusCreated:
			created++
		case http.StatusConflict:
		default:
			t.Errorf("unexpected status %d", c)
		}
	}
	assert.Equal(t, service.MaxActiveAgentTokens-4, created, "ten racers, six places")
	assert.Equal(t, service.MaxActiveAgentTokens, s.rows(t, "agent_tokens"))
}

// Ended tokens stay in the list for 30 days, then leave it (the rows stay).
func TestEndedTokensAreListedFor30Days(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	owner := agentsAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	short := owner.create(t, `{"name":"short","access":"read","lifetime_days":30}`)
	revoked := owner.create(t, `{"name":"revoked","access":"read"}`)
	kept := owner.create(t, `{"name":"kept","access":"read","lifetime_days":365}`)
	require.Equal(t, http.StatusNoContent, owner.revoke(t, revoked.Token.Id).Code)

	states := func() map[uuid.UUID]gen.AgentTokenState {
		out := map[uuid.UUID]gen.AgentTokenState{}
		for _, tok := range owner.list(t) {
			out[tok.Id] = tok.State
		}
		return out
	}
	owner.wait(t, 30*24*time.Hour)
	assert.Equal(t, map[uuid.UUID]gen.AgentTokenState{short.Token.Id: "expired", revoked.Token.Id: "revoked", kept.Token.Id: "active"}, states())
	s.clock.Advance(time.Second)
	assert.Equal(t, map[uuid.UUID]gen.AgentTokenState{short.Token.Id: "expired", kept.Token.Id: "active"}, states(), "revoked over 30 days ago")
	owner.wait(t, 30*24*time.Hour)
	assert.Equal(t, map[uuid.UUID]gen.AgentTokenState{kept.Token.Id: "active"}, states())
	assert.Equal(t, 3, s.rows(t, "agent_tokens"), "nothing is deleted")
}

// The limits: any member reads them, only the owner changes them.
func TestOnlyTheOwnerChangesTheLimits(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	owner := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	kimCookie, _ := s.inviteMember(t, owner, "Kim", "kim@example.com")
	ada, kim := agentsAPI{s, owner.cookie}, agentsAPI{s, kimCookie}

	st := kim.settings(t)
	assert.True(t, st.Enabled)
	assert.Empty(t, st.DisabledTools)
	require.NotEmpty(t, st.Tools)
	assert.Equal(t, gen.AgentTool{Name: "get_me", Group: "reading", Changes: false}, st.Tools[0], "by group, then by name")
	var groups []gen.AgentToolGroup
	for _, tool := range st.Tools {
		if len(groups) == 0 || groups[len(groups)-1] != tool.Group {
			groups = append(groups, tool.Group)
		}
		if tool.Name == "delete_task" {
			assert.True(t, tool.Changes)
		}
		assert.NotEqual(t, "get_health", tool.Name)
	}
	assert.Equal(t, []gen.AgentToolGroup{"reading", "tasks", "rooms", "you"}, groups)

	requireRefusal(t, kim.do(t, http.MethodPatch, agentSettingsPath, `{"enabled":false}`), http.StatusForbidden, "not_household_owner")
	requireRefusal(t, ada.do(t, http.MethodPatch, agentSettingsPath, `{"switch_off":["get_now","nope"]}`), http.StatusUnprocessableEntity, "unknown_tool")
	requireRefusal(t, ada.do(t, http.MethodPatch, agentSettingsPath, `{"switch_off":["get_now"],"switch_on":["get_health"]}`), http.StatusUnprocessableEntity, "unknown_tool")
	e := requireRefusal(t, ada.do(t, http.MethodPatch, agentSettingsPath, `{"switch_off":["get_now","get_me"],"switch_on":["get_me"]}`), http.StatusUnprocessableEntity, "conflicting_switches")
	assert.Equal(t, i18n.Render(i18n.English, i18n.ErrorConflictingSwitches, nil), e.Message)
	for _, body := range []string{`{}`, `{"disabled_tools":["get_now"]}`, `{"switch_off":["get_now","get_now"]}`} {
		assert.Equal(t, http.StatusBadRequest, ada.do(t, http.MethodPatch, agentSettingsPath, body).Code, body)
	}
	assert.Equal(t, st, kim.settings(t), "nothing changed")
	assert.Zero(t, st.Version)

	// Two windows of the owner's, opened on the same limits, each switch a
	// different tool off: both stick, as each names only its own.
	st = ada.changeSettings(t, `{"switch_off":["update_me"]}`)
	assert.Equal(t, int64(1), st.Version)
	st = ada.changeSettings(t, `{"switch_off":["get_now"]}`)
	assert.Equal(t, []string{"get_now", "update_me"}, st.DisabledTools, "in the catalogue's order")
	assert.True(t, st.Enabled, "a change keeps what it leaves out")
	assert.Equal(t, int64(2), st.Version, "the version only grows")
	assert.Equal(t, st, kim.settings(t))
	st = ada.changeSettings(t, `{"switch_on":["update_me"],"enabled":true}`)
	assert.Equal(t, []string{"get_now"}, st.DisabledTools)
	assert.Equal(t, int64(3), st.Version)

	// A change that changes nothing: the same answer, no new version, no log.
	again := ada.changeSettings(t, `{"switch_off":["get_now"],"switch_on":["update_me"],"enabled":true}`)
	assert.Equal(t, st, again)
	lines := s.logs.Find("agent access limits changed")
	require.Len(t, lines, 3)
	assert.Equal(t, "INFO", lines[0].Level)
	assert.NotEmpty(t, lines[0].Str(observability.KeyHouseholdID))
}

// Tokens and their tools stay in their household and with their member.
func TestTokensStayWithTheirMember(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	owner := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	kimCookie, _ := s.inviteMember(t, owner, "Kim", "kim@example.com")
	ada, kim := agentsAPI{s, owner.cookie}, agentsAPI{s, kimCookie}
	bob := agentsAPI{s, s.createHousehold(t, "bob@example.com", "en")}

	adas := ada.create(t, `{"name":"ada's","access":"read_write"}`)
	assert.Empty(t, kim.list(t), "a member sees their own tokens only")
	assert.Empty(t, bob.list(t))
	requireRefusal(t, kim.revoke(t, adas.Token.Id), http.StatusNotFound, "agent_token_not_found")
	requireRefusal(t, bob.revoke(t, adas.Token.Id), http.StatusNotFound, "agent_token_not_found")

	// Bob's task is out of reach of ada's agent.
	rec := tasksAPI{s, bob.cookie}.do(t, http.MethodPost, "/api/v1/tasks", `{"title":"Bob's","schedule":{"kind":"oneOff","when":{"mode":"noDate"}}}`)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	var task struct {
		ID string `json:"id"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &task))
	session := agent(t, s.served(t), adas.Secret)
	assert.Equal(t, "task_not_found", toolCode(t, session, "get_task", map[string]any{"taskId": task.ID}))
	assert.Equal(t, "task_not_found", toolCode(t, session, "delete_task", map[string]any{"taskId": task.ID}))
	isError, text := useTool(t, session, "list_tasks", nil)
	require.False(t, isError, text)
	assert.NotContains(t, text, task.ID)
	// Bob's limits do not reach ada's household.
	bob.changeSettings(t, `{"enabled":false}`)
	isError, text = useTool(t, session, "get_now", nil)
	assert.False(t, isError, text)
}

// Changes to the limits reach every screen of the household; changes to a
// member's tokens reach that member's screens only.
func TestAgentAccessChangesAreLive(t *testing.T) {
	s := newLiveStack(t, liveConfig())
	s.alignInviteClock(t)
	owner := membersAPI{s.appStack, s.createHousehold(t, "ada@example.com", "en")}
	kimCookie, _ := s.inviteMember(t, owner, "Kim", "kim@example.com")
	ada, kim := agentsAPI{s.appStack, owner.cookie}, agentsAPI{s.appStack, kimCookie}
	adaLive, kimLive := s.open(t, owner.cookie), s.open(t, kimCookie)

	created := ada.create(t, `{"name":"bot","access":"read"}`)
	m := adaLive.next(t)
	assert.Equal(t, "agent_tokens.changed", m.typ)
	assert.JSONEq(t, `{"type":"agent_tokens.changed"}`, string(m.raw), "a signal, nothing else")
	require.Equal(t, http.StatusNoContent, ada.revoke(t, created.Token.Id).Code)
	assert.Equal(t, "agent_tokens.changed", adaLive.next(t).typ)
	require.Equal(t, http.StatusNoContent, ada.revoke(t, created.Token.Id).Code, "nothing changes: no event")

	ada.changeSettings(t, `{"enabled":false}`)
	for _, l := range []*liveClient{adaLive, kimLive} {
		m := l.next(t)
		assert.Equal(t, "agent_settings.changed", m.typ, "kim's first message: nothing of ada's tokens came before")
		assert.JSONEq(t, `{"type":"agent_settings.changed"}`, string(m.raw))
	}
	kim.create(t, `{"name":"kim's","access":"read"}`)
	assert.Equal(t, "agent_tokens.changed", kimLive.next(t).typ)
	ada.changeSettings(t, `{"enabled":false}`) // already off: nothing changes, no event
	ada.changeSettings(t, `{"enabled":true}`)
	assert.Equal(t, "agent_settings.changed", adaLive.next(t).typ, "ada's next: nothing of kim's tokens came before, nor of the change that changed nothing")
	assert.Equal(t, "agent_settings.changed", kimLive.next(t).typ)
	assert.Len(t, s.logs.Find("agent access limits changed"), 2)
}

func TestSurvivingAgentListsReplacementRoomsAndMembers(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	owner := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	ada := decodeMe(t, owner.do(t, http.MethodGet, "/api/v1/me", ""))
	access := agentsAPI{s, owner.cookie}.create(t, `{"name":"survivor","access":"read"}`)
	session := agent(t, s.served(t), access.Secret)

	rooms := roomsAPI{s, owner.cookie}
	oldRoom := rooms.create(t, "Kitchen")
	_, oldMember := s.inviteMember(t, owner, "Kim", "kim@example.com")
	checkLists := func(room, member uuid.UUID) {
		t.Helper()
		failed, raw := useTool(t, session, "list_rooms", nil)
		require.False(t, failed, raw)
		var listedRooms gen.Rooms
		require.NoError(t, json.Unmarshal([]byte(raw), &listedRooms))
		assert.Equal(t, []uuid.UUID{room}, roomIDs(listedRooms...))

		failed, raw = useTool(t, session, "list_members", nil)
		require.False(t, failed, raw)
		var members gen.Members
		require.NoError(t, json.Unmarshal([]byte(raw), &members))
		ids := make([]uuid.UUID, 0, len(members))
		for _, m := range members {
			ids = append(ids, m.Id)
		}
		assert.ElementsMatch(t, []uuid.UUID{ada.Member.Id, member}, ids)
	}
	checkLists(oldRoom.Id, oldMember.Member.Id)

	require.Equal(t, http.StatusNoContent, rooms.do(t, http.MethodDelete, "/api/v1/rooms/"+oldRoom.Id.String(), "").Code)
	require.Equal(t, http.StatusNoContent, owner.do(t, http.MethodDelete, "/api/v1/members/"+oldMember.Member.Id.String(), "").Code)
	newRoom := rooms.create(t, oldRoom.Name)
	s.clock.Advance(time.Minute)
	_, newMember := s.inviteMember(t, owner, "Kim", "kim@example.com")
	require.NotEqual(t, oldRoom.Id, newRoom.Id)
	require.NotEqual(t, oldMember.Member.Id, newMember.Member.Id)
	checkLists(newRoom.Id, newMember.Member.Id)
}
