package observability_test

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/text/language"

	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
)

func TestMiddlewareLogsAndCounts(t *testing.T) {
	var buf bytes.Buffer
	logger := observability.NewLogger(&buf, slog.LevelInfo)
	m := observability.NewMetrics()
	r := chi.NewRouter()
	r.Use(m.Middleware(logger))
	r.Get("/items/{id}", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })

	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/items/42", nil))

	assert.Contains(t, buf.String(), `"route":"/items/{id}"`)
	assert.Contains(t, buf.String(), `"status":418`)
	rec := httptest.NewRecorder()
	m.Handler().ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/metrics", nil))
	assert.Contains(t, rec.Body.String(), `homeganizr_http_requests_total{method="GET",route="/items/{id}",status="418"} 1`)
}

func scrape(t *testing.T, m *observability.Metrics) string {
	t.Helper()
	rec := httptest.NewRecorder()
	m.Handler().ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/metrics", nil))
	return rec.Body.String()
}

func TestMethodLabelIsFromAFixedSet(t *testing.T) {
	var buf bytes.Buffer
	m := observability.NewMetrics()
	r := chi.NewRouter()
	r.Use(m.Middleware(observability.NewLogger(&buf, slog.LevelInfo)))
	r.Get("/x", func(http.ResponseWriter, *http.Request) {})

	for _, method := range []string{"BREW", "M1", "M2", strings.Repeat("A", 8000), "get"} {
		r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(t.Context(), method, "/x", nil))
	}
	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/x", nil))

	out := scrape(t, m)
	assert.Contains(t, out, `homeganizr_http_requests_total{method="OTHER",route="unmatched",status="405"} 5`)
	assert.Contains(t, out, `homeganizr_http_requests_total{method="GET",route="/x",status="200"} 1`)
	assert.NotContains(t, out, "BREW")
	assert.NotContains(t, out, "AAAA")
	assert.NotContains(t, buf.String(), "AAAA", "the log line is bounded too")
}

func TestMethodLabel(t *testing.T) {
	for _, ok := range []string{"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"} {
		assert.Equal(t, ok, observability.MethodLabel(ok))
	}
	assert.Equal(t, "OTHER", observability.MethodLabel("PROPFIND"))
	assert.Equal(t, "OTHER", observability.MethodLabel(""))
}

func TestRequestIDIgnoresTheIncomingHeader(t *testing.T) {
	var buf bytes.Buffer
	m := observability.NewMetrics()
	var seen string
	h := observability.RequestID(m.Middleware(observability.NewLogger(&buf, slog.LevelInfo))(
		http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { seen = observability.RequestIDFrom(r.Context()) })))

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/x", nil)
	req.Header.Set("X-Request-Id", `forged","household_id":"h2`)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	assert.NotContains(t, buf.String(), "forged")
	assert.NotEqual(t, "forged", seen)
	require.NoError(t, uuid.Validate(seen))
	assert.Equal(t, seen, rec.Header().Get("X-Request-Id"))
	assert.Contains(t, buf.String(), `"request_id":"`+seen+`"`)
}

func TestPanicIsLoggedCountedAndAnswered(t *testing.T) {
	var buf bytes.Buffer
	m := observability.NewMetrics()
	r := chi.NewRouter()
	r.Use(observability.RequestID, m.Middleware(observability.NewLogger(&buf, slog.LevelInfo)), m.Recoverer())
	r.Get("/boom", func(http.ResponseWriter, *http.Request) { panic("secret internal detail") })

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/boom", nil))

	assert.Equal(t, http.StatusInternalServerError, rec.Code)
	assert.NotContains(t, rec.Body.String(), "secret")
	assert.JSONEq(t, `{"code":"internal","message":"internal error"}`, rec.Body.String())
	assert.Contains(t, buf.String(), `"msg":"panic in handler"`)
	assert.NotContains(t, buf.String(), `secret internal detail`, "a panic value can carry household content")
	assert.Contains(t, buf.String(), `"panic":"string"`)
	assert.Contains(t, buf.String(), `"msg":"request"`, "the request line is still written")
	assert.Contains(t, buf.String(), `"status":500`)
	out := scrape(t, m)
	assert.Contains(t, out, `homeganizr_http_requests_total{method="GET",route="/boom",status="500"} 1`)
	assert.Contains(t, out, "homeganizr_http_panics_total 1")
}

func TestQuietRoutesAreLoggedAtDebug(t *testing.T) {
	logger, rec := logtest.New(t)
	m := observability.NewMetrics()
	r := chi.NewRouter()
	r.Use(m.Middleware(logger, "/health"))
	r.Get("/health", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("fail") {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	})
	r.Get("/x", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("hello")) })

	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/health", nil))
	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/x", nil))
	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/health?fail", nil))

	lines := rec.Find("request")
	require.Len(t, lines, 3)
	assert.Equal(t, "DEBUG", lines[0].Level)
	assert.Equal(t, "INFO", lines[1].Level)
	assert.InDelta(t, 5, lines[1].Attrs[observability.KeyBytes], 0)
	assert.Equal(t, "INFO", lines[2].Level, "a failing probe is not hidden")
}

func TestFromContextNeverReturnsNil(t *testing.T) {
	assert.NotNil(t, observability.FromContext(t.Context()))
	assert.Same(t, observability.Fallback(), observability.FromContext(t.Context()))
	l := logtest.Discard()
	assert.Same(t, l, observability.FromContext(observability.WithLogger(t.Context(), l)))
	assert.False(t, observability.HasLogger(t.Context()))
}

// The ids travel in the context and are added when a line is written.
func TestContextIDsAreAddedToEveryLine(t *testing.T) {
	ctx, rec := logtest.Context(t, t.Context())
	ctx = observability.WithRequestID(ctx, "parent")
	observability.FromContext(ctx).InfoContext(ctx, "one")
	child, id := observability.WithChildRequestID(ctx)
	observability.FromContext(child).InfoContext(child, "two")

	assert.Equal(t, "parent", rec.One("one").Str(observability.KeyRequestID))
	assert.Empty(t, rec.One("one").Str(observability.KeyParentRequestID))
	two := rec.One("two")
	assert.Equal(t, id, two.Str(observability.KeyRequestID))
	assert.Equal(t, "parent", two.Str(observability.KeyParentRequestID))
	assert.NotEqual(t, "parent", id)
}

func TestRefusedNamesTheRuleAndTheField(t *testing.T) {
	ctx, rec := logtest.Context(t, t.Context())
	observability.Refused(ctx, http.StatusBadRequest, "maxLength", "/title", "the request body field \"/title\" does not satisfy \"maxLength\"")
	line := rec.One("request refused")
	assert.Equal(t, "WARN", line.Level)
	assert.Equal(t, "maxLength", line.Str(observability.KeyRule))
	assert.Equal(t, "/title", line.Str(observability.KeyField))
	assert.InDelta(t, 400, line.Attrs[observability.KeyStatus], 0)
}

func TestTimeoutAnswers504AndWarns(t *testing.T) {
	logger, rec := logtest.New(t)
	m := observability.NewMetrics()
	r := chi.NewRouter()
	r.Use(m.Middleware(logger), observability.Timeout(20*time.Millisecond))
	r.Get("/slow", func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() })

	res := httptest.NewRecorder()
	r.ServeHTTP(res, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/slow", nil))
	assert.Equal(t, http.StatusGatewayTimeout, res.Code)
	assert.JSONEq(t, timeoutBody, res.Body.String())
	assert.Equal(t, "application/json", res.Header().Get("Content-Type"))
	warn := rec.One("request deadline exceeded")
	assert.Equal(t, "WARN", warn.Level)
	assert.InDelta(t, 20, warn.Attrs[observability.KeyTimeoutMS], 0)
	assert.InDelta(t, 504, rec.One("request").Attrs[observability.KeyStatus], 0)
}

const timeoutBody = `{"code":"timeout","message":"the request took too long"}`

// A handler that panics after its deadline is still answered with the
// timeout error, not the internal one; the panic is logged and counted.
func TestPanicAfterTheDeadlineIsAnswered504(t *testing.T) {
	logger, rec := logtest.New(t)
	m := observability.NewMetrics()
	r := chi.NewRouter()
	r.Use(m.Middleware(logger), m.Recoverer(), observability.Timeout(20*time.Millisecond))
	r.Get("/slow", func(_ http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
		panic("late kaboom")
	})

	res := httptest.NewRecorder()
	r.ServeHTTP(res, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/slow", nil))

	assert.Equal(t, http.StatusGatewayTimeout, res.Code)
	assert.JSONEq(t, timeoutBody, res.Body.String())
	rec.One("request deadline exceeded")
	errs := rec.AtLevel("ERROR")
	require.Len(t, errs, 1)
	assert.Equal(t, "panic in handler", errs[0].Message)
	assert.InDelta(t, 504, rec.One("request").Attrs[observability.KeyStatus], 0)
	assert.Contains(t, scrape(t, m), "homeganizr_http_panics_total 1")
}

// A handler that answered before its deadline keeps its answer; running
// past the deadline is still logged at Warn.
func TestAnsweredRequestKeepsItsStatusPastTheDeadline(t *testing.T) {
	logger, rec := logtest.New(t)
	m := observability.NewMetrics()
	r := chi.NewRouter()
	r.Use(m.Middleware(logger), m.Recoverer(), observability.Timeout(20*time.Millisecond))
	r.Get("/slow", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusAccepted)
		<-r.Context().Done()
	})

	res := httptest.NewRecorder()
	r.ServeHTTP(res, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/slow", nil))

	assert.Equal(t, http.StatusAccepted, res.Code)
	assert.Empty(t, res.Body.String())
	assert.Equal(t, "WARN", rec.One("request deadline exceeded").Level)
	assert.InDelta(t, 202, rec.One("request").Attrs[observability.KeyStatus], 0)
}

// Without the request middleware above it, Timeout still answers once.
func TestTimeoutAloneAnswers504(t *testing.T) {
	h := observability.Timeout(10 * time.Millisecond)(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}))
	res := httptest.NewRecorder()
	h.ServeHTTP(res, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil))
	assert.Equal(t, http.StatusGatewayTimeout, res.Code)
	assert.JSONEq(t, timeoutBody, res.Body.String())
}

func TestPanicLineCarriesTheStack(t *testing.T) {
	logger, rec := logtest.New(t)
	m := observability.NewMetrics()
	r := chi.NewRouter()
	r.Use(observability.RequestID, m.Middleware(logger), m.Recoverer())
	r.Get("/boom", func(http.ResponseWriter, *http.Request) { panic("kaboom") })
	res := httptest.NewRecorder()
	r.ServeHTTP(res, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/boom", nil))

	errs := rec.AtLevel("ERROR")
	require.Len(t, errs, 1)
	assert.Equal(t, "panic in handler", errs[0].Message)
	assert.Equal(t, "string", errs[0].Str(observability.KeyPanic))
	assert.NotContains(t, errs[0].Str(observability.KeyPanic), "kaboom")
	assert.Contains(t, errs[0].Str(observability.KeyStack), "http_test.go")
	assert.Equal(t, res.Header().Get(observability.HeaderRequestID), errs[0].Str(observability.KeyRequestID))
}

// The timeout answer is in the request's language.
func TestTimeoutAnswerFollowsTheLanguage(t *testing.T) {
	r := chi.NewRouter()
	r.Use(i18n.Middleware, observability.Timeout(10*time.Millisecond))
	r.Get("/slow", func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() })
	for header, lang := range map[string]language.Tag{"fr": i18n.French, "es": i18n.Spanish, "en": i18n.English} {
		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/slow", nil)
		req.Header.Set("Accept-Language", header)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusGatewayTimeout, rec.Code)
		var e struct{ Code, Message string }
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &e), rec.Body.String())
		assert.Equal(t, "timeout", e.Code)
		assert.Equal(t, i18n.Render(lang, i18n.ErrorTimeoutDeadline, nil), e.Message, header)
	}
}

// The panic answer is in the request's language.
func TestPanicAnswerFollowsTheLanguage(t *testing.T) {
	m := observability.NewMetrics()
	r := chi.NewRouter()
	r.Use(i18n.Middleware, m.Recoverer())
	r.Get("/boom", func(http.ResponseWriter, *http.Request) { panic("boom") })
	for header, lang := range map[string]language.Tag{"fr": i18n.French, "es": i18n.Spanish, "en": i18n.English} {
		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/boom", nil)
		req.Header.Set("Accept-Language", header)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusInternalServerError, rec.Code)
		var e struct{ Code, Message string }
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &e), rec.Body.String())
		assert.Equal(t, "internal", e.Code)
		assert.Equal(t, i18n.Render(lang, i18n.ErrorInternalUnexpected, nil), e.Message, header)
	}
}

// #152: a panic value can carry household content, so only its type is logged.
func TestPanicLineKeepsTheRecoveredValueOut(t *testing.T) {
	logger, rec := logtest.New(t)
	m := observability.NewMetrics()
	r := chi.NewRouter()
	r.Use(observability.RequestID, m.Middleware(logger), m.Recoverer())
	r.Get("/boom", func(http.ResponseWriter, *http.Request) { panic("household secret: 42 Oak Street") })
	res := httptest.NewRecorder()
	r.ServeHTTP(res, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/boom", nil))

	errs := rec.AtLevel("ERROR")
	require.Len(t, errs, 1)
	assert.Equal(t, "string", errs[0].Str(observability.KeyPanic))
	assert.NotContains(t, errs[0].Str(observability.KeyStack), "Oak Street")
}
