package api

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/getkin/kin-openapi/openapi3"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/afterwrite"
	"github.com/homeganizr/homeganizr/backend/internal/auth"
)

const issuingSpec = `openapi: 3.0.3
info: {title: T, version: "1"}
servers: [{url: /}]
security: [{session: []}]
paths:
  /issue:
    post:
      operationId: postIssue
      x-mcp: false
      responses:
        "204":
          description: ok
          headers: {Set-Cookie: {schema: {type: string}}}
  /plain:
    post:
      operationId: postPlain
      x-mcp: false
      responses: {"204": {description: ok}}
components:
  securitySchemes:
    session: {type: apiKey, in: cookie, name: homeganizr_session}
`

// orderWriter records what happens to the answer, in order.
type orderWriter struct {
	http.ResponseWriter
	steps *[]string
}

func (w orderWriter) WriteHeader(code int) {
	*w.steps = append(*w.steps, "header written")
	w.ResponseWriter.WriteHeader(code)
}

func (w orderWriter) Flush() {
	*w.steps = append(*w.steps, "flushed")
	w.ResponseWriter.(http.Flusher).Flush()
}

// What an operation that sets cookies publishes about its change waits until
// its answer has been written and sent, so that a window told that its
// session ended already finds the new cookie in its browser.
func TestWhatAnIssuingOperationQueuesRunsAfterItsAnswerIsSent(t *testing.T) {
	doc, err := openapi3.NewLoader().LoadFromData([]byte(issuingSpec))
	require.NoError(t, err)
	var steps []string
	handler := func(queue bool) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if queue {
				afterwrite.Do(r.Context(), func() { steps = append(steps, "after the answer") })
			}
			steps = append(steps, "handler")
			w.WriteHeader(http.StatusNoContent)
		}
	}
	id := auth.Identity{MemberID: uuid.New(), HouseholdID: uuid.New()}
	p, err := NewPipeline(doc, PipelineConfig{MaxBodyBytes: 1024, Authenticator: fakeAuth{id: id}, Carriers: []Carrier{NewSessionCookie(true, 0)}}, func(m Mount) {
		r := m.Router.With(m.RouteMiddlewares...)
		r.Post("/issue", handler(true))
		r.Post("/plain", handler(true))
	})
	require.NoError(t, err)
	serve := func(target string) *httptest.ResponseRecorder {
		steps = nil
		rec := httptest.NewRecorder()
		req := withSession(t, http.MethodPost, target, "good")
		p.ServeHTTP(orderWriter{ResponseWriter: rec, steps: &steps}, req)
		return rec
	}

	rec := serve("/issue")
	require.Equal(t, http.StatusNoContent, rec.Code)
	assert.Equal(t, []string{"handler", "header written", "flushed", "after the answer"}, steps)

	// An operation that sets no cookie has no queue: the work runs at once.
	rec = serve("/plain")
	require.Equal(t, http.StatusNoContent, rec.Code)
	assert.Equal(t, []string{"after the answer", "handler", "header written"}, steps)

	// A request refused before the handler runs queues nothing.
	steps = nil
	rec = httptest.NewRecorder()
	p.ServeHTTP(orderWriter{ResponseWriter: rec, steps: &steps}, httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/issue", nil))
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.NotContains(t, steps, "after the answer")
}

func TestWithoutAQueueTheWorkRunsAtOnce(t *testing.T) {
	ran := false
	afterwrite.Do(t.Context(), func() { ran = true })
	assert.True(t, ran)

	ctx, q := afterwrite.With(t.Context())
	var order []int
	afterwrite.Do(ctx, func() { order = append(order, 1) })
	afterwrite.Do(ctx, func() { order = append(order, 2) })
	assert.True(t, q.Pending())
	assert.Empty(t, order)
	q.Run()
	assert.Equal(t, []int{1, 2}, order)
	assert.False(t, q.Pending())
	afterwrite.Do(ctx, func() { order = append(order, 3) })
	assert.Equal(t, []int{1, 2, 3}, order, "once run, later work is not left behind")
}

// A handler that panics after its change committed still tells the windows
// what it queued, and does not flush an answer that was never written: the
// recovery above the pipeline writes its own.
func TestWhatWasQueuedStillRunsWhenTheHandlerPanics(t *testing.T) {
	doc, err := openapi3.NewLoader().LoadFromData([]byte(issuingSpec))
	require.NoError(t, err)
	var steps []string
	id := auth.Identity{MemberID: uuid.New(), HouseholdID: uuid.New()}
	p, err := NewPipeline(doc, PipelineConfig{MaxBodyBytes: 1024, Authenticator: fakeAuth{id: id}, Carriers: []Carrier{NewSessionCookie(true, 0)}}, func(m Mount) {
		r := m.Router.With(m.RouteMiddlewares...)
		r.Post("/issue", func(w http.ResponseWriter, r *http.Request) {
			afterwrite.Do(r.Context(), func() { steps = append(steps, "after the answer") })
			steps = append(steps, "handler")
			panic("after the commit")
		})
	})
	require.NoError(t, err)
	rec := httptest.NewRecorder()
	assert.PanicsWithValue(t, "after the commit", func() {
		p.ServeHTTP(orderWriter{ResponseWriter: rec, steps: &steps}, withSession(t, http.MethodPost, "/issue", "good"))
	})
	assert.Equal(t, []string{"handler", "after the answer"}, steps, "told, with no answer written or flushed")
}
