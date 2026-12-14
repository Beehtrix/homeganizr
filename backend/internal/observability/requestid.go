package observability

import (
	"context"
	"net/http"

	"github.com/google/uuid"
)

type (
	requestIDKey       struct{}
	parentRequestIDKey struct{}
)

// HeaderRequestID is the response header that carries the request id.
const HeaderRequestID = "X-Request-Id"

// RequestID gives every request a freshly generated id, in the context, in
// logs and in the response header. An incoming X-Request-Id is ignored: the
// caller does not get to choose what appears in the operator's logs.
func RequestID(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := uuid.NewString()
		w.Header().Set(HeaderRequestID, id)
		next.ServeHTTP(w, r.WithContext(WithRequestID(r.Context(), id)))
	})
}

// WithRequestID returns a context carrying id as its request id. Every line
// logged with that context carries it (see NewContextHandler).
func WithRequestID(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, requestIDKey{}, id)
}

// WithChildRequestID gives a unit of work inside a request (an MCP tool
// call) a request id of its own, keeping the enclosing request's id as the
// parent. It returns the new context and the new id.
func WithChildRequestID(ctx context.Context) (context.Context, string) {
	id := uuid.NewString()
	if parent := RequestIDFrom(ctx); parent != "" {
		ctx = context.WithValue(ctx, parentRequestIDKey{}, parent)
	}
	return WithRequestID(ctx, id), id
}

// RequestIDFrom returns the request id ctx carries, or "".
func RequestIDFrom(ctx context.Context) string {
	id, _ := ctx.Value(requestIDKey{}).(string)
	return id
}

func parentRequestIDFrom(ctx context.Context) string {
	id, _ := ctx.Value(parentRequestIDKey{}).(string)
	return id
}

// WithoutRequest returns ctx with the request id, the parent request id and
// the household id blanked, so that a line logged with it names none of
// them. It is for a line about the deployment as a whole, which must not
// point at the request or household that happened to trigger it.
func WithoutRequest(ctx context.Context) context.Context {
	ctx = context.WithValue(ctx, requestIDKey{}, "")
	ctx = context.WithValue(ctx, parentRequestIDKey{}, "")
	return context.WithValue(ctx, householdIDKey{}, "")
}
