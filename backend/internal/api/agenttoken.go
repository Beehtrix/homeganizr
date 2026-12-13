package api

import (
	"context"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"golang.org/x/text/language"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/clientaddr"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
)

// Access tokens (docs/product.md, "Agent access") reach the server one way
// only: an Authorization: Bearer header on a request to the agent endpoint
// (/mcp). AgentTokenGate reads it there, before any MCP message, and
// AgentTokenCarrier hands the accepted token to the pipeline for each tool
// call. The HTTP API never reads the header: its requests never pass the
// gate, so the carrier never finds a token in them. The session cookie does
// not reach the pipeline from the agent endpoint either: a tool call's
// request carries no header (mcp.Tool).

// TokenAuthenticator identifies the member behind a token presented to the
// agent endpoint from a client address (clientaddr.Key) and its wider network
// (clientaddr.NetworkKey). It returns auth.ErrNotSignedIn for a token that
// identifies nobody, whatever the reason, and an error with a Wait method
// (service.TooManyError) when the address must wait.
type TokenAuthenticator interface {
	AuthenticateToken(ctx context.Context, token, address, network string) (auth.Identity, error)
}

// codeInvalidToken answers a request to the agent endpoint whose token
// identifies nobody.
const codeInvalidToken = "invalid_token"

// codeTooManyRequests answers a request that must wait.
const codeTooManyRequests = "too_many_requests"

// AgentTokenGate authenticates a request to the agent endpoint that carries
// an Authorization header. Without one the request goes on as nobody's: the
// public tools work and the others are refused. With one, the token must
// identify a member, or the request is answered 401 with
// WWW-Authenticate: Bearer and one fixed answer, whether the token is
// malformed, unknown, expired or revoked, or its member gone; an address
// that failed too often is answered 429 with Retry-After. An accepted
// request goes on as the member (auth.With), the token kept for the
// pipeline's carrier.
//
// The token itself is never logged nor answered.
func AgentTokenGate(a TokenAuthenticator) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			values := r.Header.Values("Authorization")
			if len(values) == 0 {
				next.ServeHTTP(w, r)
				return
			}
			ctx := r.Context()
			token := ""
			if len(values) == 1 {
				token = bearer(values[0])
			}
			addr := clientaddr.From(ctx)
			id, err := a.AuthenticateToken(ctx, token, clientaddr.Key(addr), clientaddr.NetworkKey(addr))
			var waiting interface{ Wait() time.Duration }
			switch {
			case errors.Is(err, auth.ErrNotSignedIn):
				// Logged, throttled, where the failure is counted.
				w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
				writeJSONError(w, http.StatusUnauthorized, codeInvalidToken, i18n.RenderContext(ctx, i18n.ErrorInvalidToken, nil))
				return
			case errors.As(err, &waiting):
				w.Header().Set("Retry-After", strconv.Itoa(retrySeconds(waiting.Wait())))
				writeJSONError(w, http.StatusTooManyRequests, codeTooManyRequests, i18n.RenderContext(ctx, i18n.ErrorTooManyRequests, nil))
				return
			case err != nil:
				if deadlinePassed(ctx) {
					writeTimeout(ctx, w, err)
					return
				}
				if clientGone(ctx) {
					writeClientGone(ctx, w, err)
					return
				}
				observability.FromContext(ctx).LogAttrs(ctx, slog.LevelError, "identifying the agent failed", observability.Err(err))
				writeJSONError(w, http.StatusInternalServerError, "internal", i18n.RenderContext(ctx, i18n.ErrorInternalUnexpected, nil))
				return
			}
			ctx = auth.With(ctx, id)
			ctx = observability.WithHouseholdID(ctx, id.HouseholdID.String())
			if tag, err := language.Parse(id.Language); err == nil {
				ctx = i18n.WithLanguage(ctx, tag)
			}
			ctx = context.WithValue(ctx, agentTokenKey{}, token)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// bearer returns the token of an Authorization header in the Bearer scheme
// (the scheme's name in any case), or "" when it is not one.
func bearer(header string) string {
	scheme, token, ok := strings.Cut(header, " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return ""
	}
	return strings.TrimSpace(token)
}

// retrySeconds is a wait in whole seconds, rounded up, at least one.
func retrySeconds(d time.Duration) int {
	return max(1, int(math.Ceil(d.Seconds())))
}

type agentTokenKey struct{}

// AgentTokenCarrier is the pipeline's carrier of access tokens: it finds the
// token AgentTokenGate accepted in the request's context, which only a tool
// call made through the agent endpoint has. It reads no header.
type AgentTokenCarrier struct{}

// Read returns the accepted token as a proof.
func (AgentTokenCarrier) Read(r *http.Request) (auth.Proof, bool) {
	token, ok := r.Context().Value(agentTokenKey{}).(string)
	if !ok || token == "" {
		return auth.Proof{}, false
	}
	return auth.Proof{Kind: auth.KindAgentToken, Value: token}, true
}

// Renewed does nothing: a token is never renewed on the client.
func (AgentTokenCarrier) Renewed(http.ResponseWriter, auth.Proof, time.Duration) {}

// Rejected does nothing: the tool call answers not_signed_in.
func (AgentTokenCarrier) Rejected(http.ResponseWriter, auth.Proof) {}
