// Package auth is what identifying a request produces, and nothing about how
// the proof arrived. One step, the authenticator, turns the proof a carrier
// read (the session cookie for the web app, a personal access token for an
// agent at the MCP endpoint) into an Identity, "this member of this household", and places it in the
// context with the tenant. Nothing below that step knows or asks which
// carrier brought the proof.
package auth

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

// SessionMaxLife is how long a session lasts at most, counted from the
// sign-in it came from (sessions.created_at), whatever its use. It is the one
// place the length is written: SQL never holds it as a literal, it is passed in
// wherever a statement needs it.
const SessionMaxLife = 90 * 24 * time.Hour

// Kind is the kind of proof a carrier read.
type Kind int

const (
	// KindSession is the opaque value of a session: a signed-in device.
	KindSession Kind = iota + 1
	// KindAgentToken is a member's personal access token, presented by an
	// agent to the MCP endpoint (and to no other).
	KindAgentToken
)

// Proof is what a carrier read from a request. Its value is a secret: it is
// never logged.
type Proof struct {
	Kind  Kind
	Value string
}

// ErrNotSignedIn means the proof identifies nobody: unknown, malformed,
// ended or expired.
var ErrNotSignedIn = errors.New("not signed in")

// Identity is the member a request acts as.
type Identity struct {
	MemberID    uuid.UUID
	HouseholdID uuid.UUID
	// Language is the member's saved language, which wins over the request's
	// Accept-Language.
	Language string
	// TimeFormat is the time format the member chose ("h12" or "h24"), or
	// "" while they have chosen none.
	TimeFormat string
	// SessionKey identifies the session the request was proven with (the
	// hash of its value, never the value), so that signing out ends that
	// session alone. It is nil for a proof that is not a session.
	SessionKey []byte
	// SessionRemaining is how long the session the request was proven with
	// lasts from this request, by the server's clock, after any renewal this
	// request made: the age a cookie that carries it again may have. Zero
	// for a proof that is not a session.
	SessionRemaining time.Duration
	// Agent is what the access token the request was proven with gives,
	// when it was one; nil otherwise.
	Agent *AgentGrant
}

// AgentGrant is what a personal access token gives an agent: which token,
// whether it may change anything, and the tools it was given. The
// household's limits apply on top of it.
type AgentGrant struct {
	TokenID uuid.UUID
	// ReadOnly is true for a read-only token: no tool that changes
	// something is ever available to it.
	ReadOnly bool
	// Tools are the tools the token was given, by name.
	Tools []string
}

// Has reports whether the token was given the tool.
func (g *AgentGrant) Has(tool string) bool {
	return g != nil && slices.Contains(g.Tools, tool)
}

type identityKey struct{}

// With returns ctx acting as id: the identity, and the tenant context of its
// household.
func With(ctx context.Context, id Identity) context.Context {
	return context.WithValue(tenant.With(ctx, id.HouseholdID), identityKey{}, id)
}

// Without returns ctx acting as nobody and for no household: an identity
// and a tenant set further out (by the agent endpoint's gate, say) are
// hidden from everything below.
func Without(ctx context.Context) context.Context {
	return context.WithValue(tenant.With(ctx, uuid.Nil), identityKey{}, nil)
}

// From returns the identity ctx carries, and false when the request is not
// signed in.
func From(ctx context.Context) (Identity, bool) {
	id, ok := ctx.Value(identityKey{}).(Identity)
	return id, ok
}

type noGuardKey struct{}

// WithoutSessionGuard returns ctx for work that is itself about the session
// the request was identified with: identifying it, ending it, replacing it.
// A household transaction run for a session checks, as its last statement,
// that the session is still on (postgres.Transactor); work that ends or
// replaces that session cannot pass that check, and so asks not to be given
// it. Every other household transaction of a session-identified request is
// checked.
func WithoutSessionGuard(ctx context.Context) context.Context {
	return context.WithValue(ctx, noGuardKey{}, true)
}

// SessionGuarded reports whether work done for the identity in ctx must end
// with the check that its session is still on: the identity was proven with
// a session (an access token has its own credential, checked by the agent
// endpoint) and the work did not opt out (WithoutSessionGuard).
func SessionGuarded(ctx context.Context) ([]byte, bool) {
	id, ok := From(ctx)
	if !ok || id.SessionKey == nil || id.Agent != nil {
		return nil, false
	}
	if off, _ := ctx.Value(noGuardKey{}).(bool); off {
		return nil, false
	}
	return id.SessionKey, true
}
