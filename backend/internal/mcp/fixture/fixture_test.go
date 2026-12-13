package fixture_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
	openapi_types "github.com/oapi-codegen/runtime/types"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/api"
	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/mcp"
	"github.com/homeganizr/homeganizr/backend/internal/mcp/fixture"
	"github.com/homeganizr/homeganizr/backend/internal/mcp/fixture/gen"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
)

// fake records the request objects the handler receives.
type fake struct {
	mu  sync.Mutex
	got []any
}

func (f *fake) record(req any) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.got = append(f.got, req)
}

func (f *fake) last(t *testing.T) any {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	require.NotEmpty(t, f.got, "the handler was not reached")
	return f.got[len(f.got)-1]
}

func (f *fake) calls() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.got)
}

var thingID = uuid.MustParse("01938a6e-0000-7000-8000-000000000001")

func (f *fake) SignIn(_ context.Context, r gen.SignInRequestObject) (gen.SignInResponseObject, error) {
	f.record(r)
	return gen.SignIn204Response{}, nil
}

func (f *fake) ListThings(_ context.Context, r gen.ListThingsRequestObject) (gen.ListThingsResponseObject, error) {
	f.record(r)
	return gen.ListThings200JSONResponse{{Name: "lamp", Id: &thingID}}, nil
}

func (f *fake) CreateThing(_ context.Context, r gen.CreateThingRequestObject) (gen.CreateThingResponseObject, error) {
	f.record(r)
	if r.Body.Name == "refuse" {
		return gen.CreateThing422JSONResponse{Code: "refused", Message: "no"}, nil
	}
	return gen.CreateThing201JSONResponse{Name: r.Body.Name, Id: &thingID}, nil
}

func (f *fake) DeleteThing(_ context.Context, r gen.DeleteThingRequestObject) (gen.DeleteThingResponseObject, error) {
	f.record(r)
	return gen.DeleteThing204Response{}, nil
}

func (f *fake) GetThingByID(_ context.Context, r gen.GetThingByIDRequestObject) (gen.GetThingByIDResponseObject, error) {
	f.record(r)
	return gen.GetThingByID200JSONResponse{Name: "lamp", Id: &r.ThingId}, nil
}

func (f *fake) GetHealth(_ context.Context, r gen.GetHealthRequestObject) (gen.GetHealthResponseObject, error) {
	f.record(r)
	return gen.GetHealth204Response{}, nil
}

func (f *fake) PreviewThing(_ context.Context, r gen.PreviewThingRequestObject) (gen.PreviewThingResponseObject, error) {
	f.record(r)
	return gen.PreviewThing200JSONResponse{Name: r.Body.Name}, nil
}

func (f *fake) UpdateThing(_ context.Context, r gen.UpdateThingRequestObject) (gen.UpdateThingResponseObject, error) {
	f.record(r)
	return gen.UpdateThing204Response{}, nil
}

// everyone is a carrier that finds a proof in every request, and anyone the
// authenticator that accepts it: the fixture contract secures its things,
// and these tests are about the tools, not about who calls them.
type everyone struct{}

func (everyone) Read(*http.Request) (auth.Proof, bool) {
	return auth.Proof{Kind: auth.KindSession, Value: "test"}, true
}
func (everyone) Renewed(http.ResponseWriter, auth.Proof, time.Duration) {}
func (everyone) Rejected(http.ResponseWriter, auth.Proof)               {}

type anyone struct{}

func (anyone) Authenticate(context.Context, auth.Proof, bool) (auth.Identity, bool, error) {
	return auth.Identity{MemberID: uuid.New(), HouseholdID: uuid.New()}, false, nil
}

type env struct {
	api     http.Handler
	session *sdk.ClientSession
	fake    *fake
	reg     *prometheus.Registry
	ops     *[]string // operations seen by the strict middleware
	url     string    // the MCP endpoint
	logger  *slog.Logger
	logs    *logtest.Recorder // every line logged, over HTTP and MCP
}

func start(t *testing.T) env {
	t.Helper()
	f := &fake{}
	var mu sync.Mutex
	ops := &[]string{}
	seen := func(next api.StrictHandler, op string) api.StrictHandler {
		return func(ctx context.Context, w http.ResponseWriter, r *http.Request, req any) (any, error) {
			mu.Lock()
			*ops = append(*ops, op)
			mu.Unlock()
			return next(ctx, w, r, req)
		}
	}
	h, err := fixture.NewHandler(f, api.PipelineConfig{
		MaxBodyBytes: 4096, Strict: []api.StrictMiddleware{seen},
		Authenticator: anyone{}, Carriers: []api.Carrier{everyone{}},
	})
	require.NoError(t, err)
	reg := prometheus.NewRegistry()
	logger, logs := logtest.New(t)
	srv, err := mcp.New(mcp.Config{
		API: h, Tools: fixture.Tools(), Logger: logger, Registerer: reg, Version: "t",
	})
	require.NoError(t, err)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	client := sdk.NewClient(&sdk.Implementation{Name: "t", Version: "0"}, nil)
	session, err := client.Connect(t.Context(), &sdk.StreamableClientTransport{Endpoint: ts.URL}, nil)
	require.NoError(t, err)
	t.Cleanup(func() { _ = session.Close() })
	return env{api: h, session: session, fake: f, reg: reg, ops: ops, url: ts.URL, logger: logger, logs: logs}
}

func (e env) call(t *testing.T, tool string, args string) *sdk.CallToolResult {
	t.Helper()
	res, err := e.session.CallTool(t.Context(), &sdk.CallToolParams{Name: tool, Arguments: json.RawMessage(args)})
	require.NoError(t, err)
	return res
}

func (e env) http(t *testing.T, method, target, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequestWithContext(observability.WithLogger(t.Context(), e.logger), method, target, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	e.api.ServeHTTP(rec, req)
	return rec
}

func (e env) httpWithType(t *testing.T, method, target, body, contentType string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequestWithContext(observability.WithLogger(t.Context(), e.logger), method, target, strings.NewReader(body))
	req.Header.Set("Content-Type", contentType)
	rec := httptest.NewRecorder()
	e.api.ServeHTTP(rec, req)
	return rec
}

func text(t *testing.T, res *sdk.CallToolResult) string {
	t.Helper()
	require.Len(t, res.Content, 1)
	tc, ok := res.Content[0].(*sdk.TextContent)
	require.True(t, ok)
	return tc.Text
}

func errorCode(t *testing.T, res *sdk.CallToolResult) string {
	t.Helper()
	require.True(t, res.IsError, text(t, res))
	var e gen.Error
	require.NoError(t, json.Unmarshal([]byte(text(t, res)), &e))
	return e.Code
}

func TestEveryOperationHasItsTool(t *testing.T) {
	e := start(t)
	res, err := e.session.ListTools(t.Context(), nil)
	require.NoError(t, err)
	var names []string
	for _, tool := range res.Tools {
		names = append(names, tool.Name)
	}
	assert.Equal(t, []string{"create_thing", "delete_thing", "get_health", "get_thing_by_id", "list_things", "preview_thing", "update_thing"}, names)
}

// The hints come from the contract: a GET reads, and so does a POST marked
// x-mcp-read-only; any other operation changes something, and a DELETE
// destroys it.
func TestToolHintsFollowTheContract(t *testing.T) {
	e := start(t)
	res, err := e.session.ListTools(t.Context(), nil)
	require.NoError(t, err)
	type hints struct{ readOnly, destructive bool }
	got := map[string]hints{}
	for _, tool := range res.Tools {
		require.NotNil(t, tool.Annotations, tool.Name)
		h := hints{readOnly: tool.Annotations.ReadOnlyHint}
		if tool.Annotations.DestructiveHint != nil {
			h.destructive = *tool.Annotations.DestructiveHint
		}
		got[tool.Name] = h
	}
	assert.Equal(t, map[string]hints{
		"get_health": {readOnly: true}, "get_thing_by_id": {readOnly: true}, "list_things": {readOnly: true}, "preview_thing": {readOnly: true},
		"create_thing": {}, "update_thing": {}, "delete_thing": {destructive: true},
	}, got)
}

func TestPathQueryAndBodyReachTheHandler(t *testing.T) {
	e := start(t)

	res := e.call(t, "list_things", `{"tag":["a","b"],"limit":3,"since":"2026-12-05"}`)
	require.False(t, res.IsError, text(t, res))
	list, ok := e.fake.last(t).(gen.ListThingsRequestObject)
	require.True(t, ok)
	assert.Equal(t, []string{"a", "b"}, list.Params.Tag)
	require.NotNil(t, list.Params.Limit)
	assert.Equal(t, 3, *list.Params.Limit)
	require.NotNil(t, list.Params.Since)
	assert.Equal(t, "2026-12-05", list.Params.Since.String())

	res = e.call(t, "get_thing_by_id", `{"thingId":"`+thingID.String()+`"}`)
	require.False(t, res.IsError, text(t, res))
	get, ok := e.fake.last(t).(gen.GetThingByIDRequestObject)
	require.True(t, ok)
	assert.Equal(t, openapi_types.UUID(thingID), get.ThingId)

	res = e.call(t, "update_thing", `{"thingId":"`+thingID.String()+`","dryRun":true,"body":{"name":"lamp","count":2}}`)
	require.False(t, res.IsError, text(t, res))
	upd, ok := e.fake.last(t).(gen.UpdateThingRequestObject)
	require.True(t, ok)
	require.NotNil(t, upd.Params.DryRun)
	assert.True(t, *upd.Params.DryRun)
	require.NotNil(t, upd.Body)
	assert.Equal(t, "lamp", upd.Body.Name)
	require.NotNil(t, upd.Body.Count)
	assert.Equal(t, 2, *upd.Body.Count)

	res = e.call(t, "delete_thing", `{"thingId":"`+thingID.String()+`"}`)
	require.False(t, res.IsError, text(t, res))
	assert.Equal(t, "No content.", text(t, res))
}

// MCP allows structured content only for JSON objects: a list answer is text.
func TestArrayResultsAreTextOnly(t *testing.T) {
	e := start(t)
	res := e.call(t, "list_things", `{"tag":["a"]}`)
	require.False(t, res.IsError)
	assert.Nil(t, res.StructuredContent)
	assert.JSONEq(t, `[{"id":"`+thingID.String()+`","name":"lamp","note":null}]`, text(t, res))

	res = e.call(t, "create_thing", `{"body":{"name":"lamp"}}`)
	require.False(t, res.IsError, text(t, res))
	assert.NotNil(t, res.StructuredContent, "an object is structured content")
}

// A readOnly property is neither required nor accepted, over MCP as over HTTP.
func TestReadOnlyPropertiesAreNotInput(t *testing.T) {
	e := start(t)

	res := e.call(t, "create_thing", `{"body":{"name":"lamp"}}`)
	require.False(t, res.IsError, text(t, res))
	created, ok := e.fake.last(t).(gen.CreateThingRequestObject)
	require.True(t, ok)
	assert.Nil(t, created.Body.Id)
	assert.Equal(t, http.StatusCreated, e.http(t, http.MethodPost, "/things", `{"name":"lamp"}`).Code)

	before := e.fake.calls()
	withID := `{"id":"` + thingID.String() + `","name":"lamp"}`
	res = e.call(t, "create_thing", `{"body":`+withID+`}`)
	assert.Equal(t, "invalid_arguments", errorCode(t, res))
	assert.Equal(t, http.StatusBadRequest, e.http(t, http.MethodPost, "/things", withID).Code)
	assert.Equal(t, before, e.fake.calls(), "a refused request must not reach the handler")
}

// Arguments the contract refuses are invalid arguments (HTTP 400), not
// internal errors, and the answer names the field and the rule, never the value.
func TestRefusedArgumentsAreInvalidNotInternal(t *testing.T) {
	cases := []struct {
		name, tool, args string
		http             func(t *testing.T, e env) *httptest.ResponseRecorder
	}{
		{"malformed uuid", "get_thing_by_id", `{"thingId":"not-a-uuid-SECRET"}`, func(t *testing.T, e env) *httptest.ResponseRecorder {
			return e.http(t, http.MethodGet, "/things/not-a-uuid-SECRET", "")
		}},
		{"malformed date", "list_things", `{"tag":["a"],"since":"2026-13-45"}`, func(t *testing.T, e env) *httptest.ResponseRecorder {
			return e.http(t, http.MethodGet, "/things?tag=a&since=2026-13-45", "")
		}},
		{"5.0 for an integer in the query", "list_things", `{"tag":["a"],"limit":5.0}`, func(t *testing.T, e env) *httptest.ResponseRecorder {
			return e.http(t, http.MethodGet, "/things?tag=a&limit=5.0", "")
		}},
		{"5.0 for an integer in the body", "create_thing", `{"body":{"name":"lamp","count":5.0}}`, func(t *testing.T, e env) *httptest.ResponseRecorder {
			return e.http(t, http.MethodPost, "/things", `{"name":"lamp","count":5.0}`)
		}},
		{"too long", "create_thing", `{"body":{"name":"SECRET-TOO-LONG"}}`, func(t *testing.T, e env) *httptest.ResponseRecorder {
			return e.http(t, http.MethodPost, "/things", `{"name":"SECRET-TOO-LONG"}`)
		}},
		{"missing required query parameter", "list_things", `{}`, func(t *testing.T, e env) *httptest.ResponseRecorder {
			return e.http(t, http.MethodGet, "/things", "")
		}},
		{"missing body", "create_thing", `{}`, func(t *testing.T, e env) *httptest.ResponseRecorder {
			return e.http(t, http.MethodPost, "/things", "")
		}},
		{"differently cased body property", "create_thing", `{"body":{"name":"ok","NAME":"SECRET-WAY-TOO-LONG"}}`, func(t *testing.T, e env) *httptest.ResponseRecorder {
			return e.http(t, http.MethodPost, "/things", `{"name":"ok","NAME":"SECRET-WAY-TOO-LONG"}`)
		}},
		{"differently cased nested property", "create_thing", `{"body":{"name":"ok","room":{"Name":"x"}}}`, func(t *testing.T, e env) *httptest.ResponseRecorder {
			return e.http(t, http.MethodPost, "/things", `{"name":"ok","room":{"Name":"x"}}`)
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := start(t)
			res := e.call(t, tc.tool, tc.args)
			assert.Equal(t, "invalid_arguments", errorCode(t, res))
			assert.NotContains(t, text(t, res), "SECRET")
			assert.NotContains(t, text(t, res), "2026-13-45")
			assert.Zero(t, e.fake.calls(), "a refused call must not reach the handler")

			rec := tc.http(t, e)
			assert.Equal(t, http.StatusBadRequest, rec.Code, rec.Body.String())
			assert.Equal(t, "application/json", rec.Header().Get("Content-Type"))
			assert.NotContains(t, rec.Body.String(), "SECRET")
			assert.Zero(t, e.fake.calls())
			assert.Equal(t, 1.0, count(t, e.reg, tc.tool, "invalid"))
			assert.Zero(t, count(t, e.reg, tc.tool, "error"))
		})
	}
}

func TestArgumentsThatAreNotARequest(t *testing.T) {
	e := start(t)
	for _, args := range []string{
		`{"thingId":"` + thingID.String() + `","unexpected":1}`,
		`{"ThingId":"` + thingID.String() + `"}`, // names are exact
		`{"thingId":{"a":1}}`,
		`[]`,
	} {
		res := e.call(t, "get_thing_by_id", args)
		assert.Equal(t, "invalid_arguments", errorCode(t, res), args)
	}
	assert.Zero(t, e.fake.calls())
}

// The strict middlewares registered on the pipeline run for MCP calls too:
// a per-operation check added for HTTP cannot be missing from MCP.
func TestStrictMiddlewaresRunForMCPCalls(t *testing.T) {
	e := start(t)
	e.call(t, "create_thing", `{"body":{"name":"lamp"}}`)
	e.call(t, "delete_thing", `{"thingId":"`+thingID.String()+`"}`)
	assert.Equal(t, []string{"CreateThing", "DeleteThing"}, *e.ops)
}

func TestNon2xxIsAToolErrorWithTheBody(t *testing.T) {
	e := start(t)
	res := e.call(t, "create_thing", `{"body":{"name":"refuse"}}`)
	assert.True(t, res.IsError)
	assert.Equal(t, map[string]any{"code": "refused", "message": "no"}, res.StructuredContent)
	assert.Equal(t, 1.0, count(t, e.reg, "create_thing", "error"))
}

func count(t *testing.T, reg *prometheus.Registry, tool, outcome string) float64 {
	t.Helper()
	families, err := reg.Gather()
	require.NoError(t, err)
	for _, fam := range families {
		if fam.GetName() != "homeganizr_mcp_tool_calls_total" {
			continue
		}
		for _, m := range fam.GetMetric() {
			labels := map[string]string{}
			for _, l := range m.GetLabel() {
				labels[l.GetName()] = l.GetValue()
			}
			if labels["tool"] == tool && labels["outcome"] == outcome {
				return m.GetCounter().GetValue()
			}
		}
	}
	return 0
}
