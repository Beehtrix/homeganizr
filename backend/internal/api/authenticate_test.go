package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/getkin/kin-openapi/openapi3"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

const securedSpec = `openapi: 3.0.3
info: {title: T, version: "1"}
servers: [{url: /}]
security: [{session: []}]
paths:
  /secret:
    get:
      operationId: getSecret
      responses: {"204": {description: ok}}
    post:
      operationId: postSecret
      requestBody:
        required: true
        content:
          application/json:
            schema: {type: object, required: [name], properties: {name: {type: string}}}
      responses: {"204": {description: ok}}
  /open:
    get:
      operationId: getOpen
      security: []
      responses: {"204": {description: ok}}
  /private:
    get:
      operationId: getPrivate
      x-mcp: false
      responses: {"204": {description: ok}}
  /private-open:
    get:
      operationId: getPrivateOpen
      x-mcp: false
      security: []
      responses: {"204": {description: ok}}
  /private-ignoring:
    get:
      operationId: getPrivateIgnoring
      x-mcp: false
      x-ignore-session: true
      security: []
      responses: {"204": {description: ok}}
components:
  securitySchemes:
    session: {type: apiKey, in: cookie, name: homeganizr_session}
`

// fakeAuth identifies the proof "good" (renewed when renew is set), refuses
// any other, and fails on "boom".
type fakeAuth struct {
	id    auth.Identity
	renew bool
}

func (f fakeAuth) Authenticate(_ context.Context, p auth.Proof, _ bool) (auth.Identity, bool, error) {
	switch p.Value {
	case "good":
		return f.id, f.renew, nil
	case "boom":
		return auth.Identity{}, false, errors.New("db down")
	}
	return auth.Identity{}, false, auth.ErrNotSignedIn
}

// seen records the context the handler ran with.
type seen struct {
	ctx context.Context //nolint:containedctx // the test inspects what the handler received
}

func authPipeline(t *testing.T, a Authenticator, carriers ...Carrier) (http.Handler, *seen) {
	t.Helper()
	doc, err := openapi3.NewLoader().LoadFromData([]byte(securedSpec))
	require.NoError(t, err)
	s := &seen{}
	h := func(w http.ResponseWriter, r *http.Request) {
		s.ctx = r.Context()
		w.WriteHeader(http.StatusNoContent)
	}
	p, err := NewPipeline(doc, PipelineConfig{MaxBodyBytes: 1024, Authenticator: a, Carriers: carriers}, func(m Mount) {
		r := m.Router.With(m.RouteMiddlewares...)
		r.Get("/secret", h)
		r.Post("/secret", h)
		r.Get("/open", h)
		r.Get("/private", h)
		r.Get("/private-open", h)
		r.Get("/private-ignoring", h)
	})
	require.NoError(t, err)
	return p, s
}

func send(t *testing.T, h http.Handler, req *http.Request) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func withSession(t *testing.T, method, target, value string) *http.Request {
	t.Helper()
	req := httptest.NewRequestWithContext(t.Context(), method, target, nil)
	req.AddCookie(&http.Cookie{Name: SessionCookieName, Value: value})
	return req
}

func TestSecuredOperationsNeedAMember(t *testing.T) {
	id := auth.Identity{MemberID: uuid.New(), HouseholdID: uuid.New(), Language: "fr"}
	h, s := authPipeline(t, fakeAuth{id: id}, NewSessionCookie(true, 0))

	// Without a proof, or with a refused one: 401 not_signed_in, before the
	// handler. A refused cookie is cleared.
	rec := send(t, h, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/secret", nil))
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	var e gen.Error
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &e))
	assert.Equal(t, "not_signed_in", e.Code)
	assert.Equal(t, i18n.Render(i18n.English, i18n.ErrorNotSignedIn, nil), e.Message)
	assert.Empty(t, rec.Header().Values("Set-Cookie"))
	assert.Nil(t, s.ctx)

	rec = send(t, h, withSession(t, http.MethodGet, "/secret", "stale"))
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.Contains(t, rec.Header().Get("Set-Cookie"), "Max-Age=0", "the stale cookie is cleared")
	assert.Nil(t, s.ctx)

	// A public operation runs without a proof.
	rec = send(t, h, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/open", nil))
	assert.Equal(t, http.StatusNoContent, rec.Code)
	_, ok := auth.From(s.ctx)
	assert.False(t, ok)

	// With a good proof, the handler acts as the member, in their household
	// and in their language.
	req := withSession(t, http.MethodGet, "/secret", "good")
	req.Header.Set("Accept-Language", "es")
	rec = send(t, h, req)
	require.Equal(t, http.StatusNoContent, rec.Code)
	got, ok := auth.From(s.ctx)
	require.True(t, ok)
	assert.Equal(t, id.MemberID, got.MemberID)
	hh, ok := tenant.From(s.ctx)
	require.True(t, ok)
	assert.Equal(t, id.HouseholdID, hh)
	assert.Equal(t, i18n.French, i18n.Language(s.ctx))
	assert.Empty(t, rec.Header().Values("Set-Cookie"), "not renewed")

	// A public operation with a good proof knows the member too.
	send(t, h, withSession(t, http.MethodGet, "/open", "good"))
	_, ok = auth.From(s.ctx)
	assert.True(t, ok)
}

func TestARenewedSessionSendsTheCookieAgain(t *testing.T) {
	h, _ := authPipeline(t, fakeAuth{id: auth.Identity{MemberID: uuid.New(), HouseholdID: uuid.New(), SessionRemaining: 24 * time.Hour}, renew: true}, NewSessionCookie(true, time.Hour))
	rec := send(t, h, withSession(t, http.MethodGet, "/secret", "good"))
	require.Equal(t, http.StatusNoContent, rec.Code)
	c := rec.Header().Get("Set-Cookie")
	assert.Contains(t, c, "homeganizr_session=good")
	assert.Contains(t, c, "Max-Age=3600", "the cookie's lifetime when the session lasts longer")
}

// A renewed cookie is never kept past the session's absolute end.
func TestARenewedSessionsCookieIsNeverKeptPastTheSessionsEnd(t *testing.T) {
	h, _ := authPipeline(t, fakeAuth{id: auth.Identity{MemberID: uuid.New(), HouseholdID: uuid.New(), SessionRemaining: 90 * time.Second}, renew: true}, NewSessionCookie(true, time.Hour))
	rec := send(t, h, withSession(t, http.MethodGet, "/secret", "good"))
	require.Equal(t, http.StatusNoContent, rec.Code)
	assert.Contains(t, rec.Header().Get("Set-Cookie"), "Max-Age=90;")

	c := NewSessionCookie(true, time.Hour)
	assert.Contains(t, c.IssueFor("t", 0), "Max-Age=1;", "never zero: a browser drops a zero age")
	assert.Contains(t, c.IssueFor("t", -time.Minute), "Max-Age=1;")
	assert.Contains(t, c.IssueFor("t", 1500*time.Millisecond), "Max-Age=1;")
	assert.Contains(t, c.IssueFor("t", 48*time.Hour), "Max-Age=3600;")
}

// When identifying fails, the request fails: it is not treated as anonymous.
func TestAFailureToIdentifyIsAServerError(t *testing.T) {
	logger, logs := logtest.New(t)
	h, s := authPipeline(t, fakeAuth{}, NewSessionCookie(true, 0))
	req := withSession(t, http.MethodGet, "/open", "boom")
	req = req.WithContext(observability.WithLogger(req.Context(), logger))
	rec := send(t, h, req)
	assert.Equal(t, http.StatusInternalServerError, rec.Code)
	assert.Nil(t, s.ctx)
	assert.Equal(t, "ERROR", logs.One("identifying the request failed").Level)
	assert.NotContains(t, logs.Text(), "boom", "the proof is never logged")
}

func TestTheSessionCookie(t *testing.T) {
	c := NewSessionCookie(true, 30*24*time.Hour)
	issued, err := http.ParseSetCookie(c.Issue("value"))
	require.NoError(t, err)
	assert.Equal(t, SessionCookieName, issued.Name)
	assert.Equal(t, "value", issued.Value)
	assert.Equal(t, "/", issued.Path)
	assert.True(t, issued.HttpOnly)
	assert.True(t, issued.Secure)
	assert.Equal(t, http.SameSiteLaxMode, issued.SameSite)
	assert.Equal(t, 30*24*3600, issued.MaxAge)

	cleared, err := http.ParseSetCookie(c.Clear())
	require.NoError(t, err)
	assert.Empty(t, cleared.Value)
	assert.Negative(t, cleared.MaxAge)

	plain, err := http.ParseSetCookie(NewSessionCookie(false, 0).Issue("v"))
	require.NoError(t, err)
	assert.False(t, plain.Secure, "Secure can be turned off for plain-HTTP development")
}

// The cookie is ignored on a write that does not come from the app's own
// origin; reads and same-origin writes carry it.
func TestTheCookieIsIgnoredOnCrossOriginWrites(t *testing.T) {
	c := NewSessionCookie(true, 0)
	for _, tt := range []struct {
		name    string
		method  string
		headers map[string]string
		read    bool
	}{
		{"same-origin write", http.MethodPost, map[string]string{"Sec-Fetch-Site": "same-origin"}, true},
		{"write from a tool, no browser headers", http.MethodPost, nil, true},
		{"cross-site write", http.MethodPost, map[string]string{"Sec-Fetch-Site": "cross-site"}, false},
		{"same-site write from a sibling", http.MethodDelete, map[string]string{"Sec-Fetch-Site": "same-site"}, false},
		{"write from another origin, older browser", http.MethodPatch, map[string]string{"Origin": "https://evil.example"}, false},
		{"write from the same origin, older browser", http.MethodPatch, map[string]string{"Origin": "http://example.com"}, true},
		{"cross-site read", http.MethodGet, map[string]string{"Sec-Fetch-Site": "cross-site"}, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			req := withSession(t, tt.method, "http://example.com/secret", "v")
			for k, v := range tt.headers {
				req.Header.Set(k, v)
			}
			proof, ok := c.Read(req)
			assert.Equal(t, tt.read, ok)
			if ok {
				assert.Equal(t, auth.Proof{Kind: auth.KindSession, Value: "v"}, proof)
			}
		})
	}
	_, ok := c.Read(httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil))
	assert.False(t, ok, "no cookie, no proof")
}

// A WebSocket handshake is a GET, but it is checked as a write: the browser
// sends the cookie with a cross-site handshake. The request itself is left
// as it was.
func TestTheUpgradeIsCheckedAsAWrite(t *testing.T) {
	c := NewSessionCookie(true, 0)
	for _, tt := range []struct {
		name    string
		headers map[string]string
		ok      bool
	}{
		{"the app's own page", map[string]string{"Sec-Fetch-Site": "same-origin", "Origin": "http://example.com"}, true},
		{"the same origin, older browser", map[string]string{"Origin": "http://example.com"}, true},
		{"not a browser: neither header", nil, true},
		{"another site", map[string]string{"Origin": "https://evil.example"}, false},
		{"a cross-site page", map[string]string{"Sec-Fetch-Site": "cross-site", "Origin": "http://example.com"}, false},
		{"a sibling subdomain", map[string]string{"Sec-Fetch-Site": "same-site"}, false},
		{"an opaque origin", map[string]string{"Origin": "null"}, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "http://example.com/live", nil)
			for k, v := range tt.headers {
				req.Header.Set(k, v)
			}
			err := c.CheckUpgrade(req)
			if tt.ok {
				assert.NoError(t, err)
			} else {
				assert.Error(t, err)
			}
			assert.Equal(t, http.MethodGet, req.Method, "the request is not changed")
		})
	}
}

const upgradeSpec = `openapi: 3.0.3
info: {title: T, version: "1"}
servers: [{url: /}]
paths:
  /live:
    get:
      operationId: openLive
      responses:
        "101": {description: switching}
  /plain:
    get:
      operationId: plain
      responses:
        "200": {description: ok}
`

// The operations that answer 101 are refused from another origin, before
// anything else, and hand their request to the handler; the others do
// neither.
func TestUpgradeOperationsGetTheirRequest(t *testing.T) {
	spec, err := openapi3.NewLoader().LoadFromData([]byte(upgradeSpec))
	require.NoError(t, err)
	logger, logs := logtest.New(t)
	var got *http.Request
	h, err := NewPipeline(spec, PipelineConfig{MaxBodyBytes: 1024, Carriers: []Carrier{NewSessionCookie(true, 0)}}, func(m Mount) {
		handle := func(w http.ResponseWriter, r *http.Request) {
			got, _ = UpgradeRequest(r.Context())
			w.WriteHeader(http.StatusNoContent)
		}
		m.Router.With(m.RouteMiddlewares...).Get("/live", handle)
		m.Router.With(m.RouteMiddlewares...).Get("/plain", handle)
	})
	require.NoError(t, err)
	serve := func(path string, headers ...string) *httptest.ResponseRecorder {
		req := httptest.NewRequestWithContext(observability.WithLogger(t.Context(), logger), http.MethodGet, "http://example.com"+path, nil)
		for i := 0; i+1 < len(headers); i += 2 {
			req.Header.Set(headers[i], headers[i+1])
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	rec := serve("/live", "Origin", "http://example.com")
	assert.Equal(t, http.StatusNoContent, rec.Code)
	require.NotNil(t, got, "the upgrade's handler has its request")
	assert.Equal(t, "/live", got.URL.Path)

	got = nil
	assert.Equal(t, http.StatusNoContent, serve("/plain", "Sec-Fetch-Site", "cross-site").Code, "a plain read is not checked")
	assert.Nil(t, got, "and does not get its request")

	rec = serve("/live", "Sec-Fetch-Site", "cross-site")
	assert.Equal(t, http.StatusForbidden, rec.Code)
	var e gen.Error
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &e))
	assert.Equal(t, "cross_origin", e.Code)
	assert.Equal(t, "cross_origin", logs.One("request refused").Str(observability.KeyRule))
}
