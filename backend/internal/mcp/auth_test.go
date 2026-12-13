package mcp

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/api"
	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/handler"
	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/service"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// everyRequest is a carrier that finds a proof in every request, even a
// tool call's, which carries no header: it stands for the access tokens
// that do not exist yet.
type everyRequest struct{}

func (everyRequest) Read(*http.Request) (auth.Proof, bool) {
	return auth.Proof{Kind: auth.KindSession, Value: "test"}, true
}
func (everyRequest) Renewed(http.ResponseWriter, auth.Proof, time.Duration) {}
func (everyRequest) Rejected(http.ResponseWriter, auth.Proof)               {}

// oneMember identifies every proof as the same member.
type oneMember struct{ id auth.Identity }

func (o oneMember) Authenticate(context.Context, auth.Proof, bool) (auth.Identity, bool, error) {
	return o.id, false, nil
}

// meAccounts answers getMe with the member in the context; nothing else.
type meAccounts struct{ handler.Accounts }

func (meAccounts) Me(ctx context.Context) (service.Me, error) {
	id, _ := auth.From(ctx)
	return service.Me{
		Member:    store.Member{ID: id.MemberID, Name: "Ada", Colour: "magenta", Language: "en", Owner: true},
		Email:     "ada@example.com",
		Household: store.Household{ID: id.HouseholdID, TimeZone: "Europe/Paris"},
	}, nil
}

// authSession serves the contract's tools over the pipeline with cfg's
// authenticator and carriers.
func authSession(t *testing.T, cfg api.PipelineConfig, accounts handler.Accounts) *sdk.ClientSession {
	t.Helper()
	cfg.MaxBodyBytes = 1 << 20
	h, err := api.NewHandler(handler.New(stubHealth{}, nil, accounts, nil), cfg)
	require.NoError(t, err)
	srv, err := New(Config{API: h, Logger: logtest.Discard()})
	require.NoError(t, err)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	client := sdk.NewClient(&sdk.Implementation{Name: "test-client", Version: "0"}, nil)
	session, err := client.Connect(t.Context(), &sdk.StreamableClientTransport{Endpoint: ts.URL}, nil)
	require.NoError(t, err)
	t.Cleanup(func() { _ = session.Close() })
	return session
}

// A tool call carries no cookie, so until access tokens exist every tool
// the contract secures answers not_signed_in, before its handler runs (the
// handler here has no services and would fail).
func TestSecuredToolsAnswerNotSignedIn(t *testing.T) {
	session := authSession(t, api.PipelineConfig{
		Authenticator: oneMember{},
		Carriers:      []api.Carrier{api.NewSessionCookie(true, 0)},
	}, nil)
	oneOffTask := map[string]any{"title": "Water the plants", "schedule": map[string]any{"kind": "oneOff", "when": map[string]any{"mode": "noDate"}}}
	for name, args := range map[string]map[string]any{
		"get_me":              {},
		"update_me":           {"body": map[string]any{"language": "fr"}},
		"preview_schedule":    {"body": map[string]any{"kind": "oneOff", "when": map[string]any{"mode": "noDate"}}},
		"list_rooms":          {},
		"create_room":         {"body": map[string]any{"name": "Kitchen"}},
		"rename_room":         {"roomId": uuid.NewString(), "body": map[string]any{"name": "Kitchen"}},
		"delete_room":         {"roomId": uuid.NewString()},
		"reorder_rooms":       {"body": map[string]any{"roomIds": []string{}}},
		"list_members":        {},
		"get_now":             {},
		"get_upcoming":        {},
		"create_task":         {"body": oneOffTask},
		"get_task":            {"taskId": uuid.NewString()},
		"update_task":         {"taskId": uuid.NewString(), "body": oneOffTask},
		"complete_occurrence": {"occurrenceId": uuid.NewString()},
		"discard_occurrence":  {"occurrenceId": uuid.NewString()},
		"undo_occurrence":     {"occurrenceId": uuid.NewString()},
	} {
		t.Run(name, func(t *testing.T) {
			call, err := session.CallTool(t.Context(), &sdk.CallToolParams{Name: name, Arguments: args})
			require.NoError(t, err)
			assert.True(t, call.IsError)
			assert.Equal(t, map[string]any{"code": "not_signed_in", "message": "You're not signed in. Sign in and try again."}, call.StructuredContent)
		})
	}

	// The health check is public.
	call, err := session.CallTool(t.Context(), &sdk.CallToolParams{Name: "get_health"})
	require.NoError(t, err)
	assert.False(t, call.IsError)
}

// Tool calls go through the same authentication step as HTTP requests: when
// a carrier finds a proof, the tool acts as the member it identifies.
func TestToolsActAsTheAuthenticatedMember(t *testing.T) {
	id := auth.Identity{MemberID: uuid.New(), HouseholdID: uuid.New(), Language: "en"}
	session := authSession(t, api.PipelineConfig{Authenticator: oneMember{id: id}, Carriers: []api.Carrier{everyRequest{}}}, meAccounts{})
	call, err := session.CallTool(t.Context(), &sdk.CallToolParams{Name: "get_me", Arguments: map[string]any{}})
	require.NoError(t, err)
	require.False(t, call.IsError, "%+v", call.Content)
	raw, err := json.Marshal(call.StructuredContent)
	require.NoError(t, err)
	var me struct {
		Member    struct{ ID string }
		Household struct{ ID string }
	}
	require.NoError(t, json.Unmarshal(raw, &me))
	assert.Equal(t, id.MemberID.String(), me.Member.ID)
	assert.Equal(t, id.HouseholdID.String(), me.Household.ID)
}
