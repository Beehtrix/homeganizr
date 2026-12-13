package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/getkin/kin-openapi/openapi3"
	"golang.org/x/text/language"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
)

// Identifying a request is separate from how the proof arrives. A Carrier
// reads the proof a request carries (the session cookie today; a header for
// apps and access tokens later: adding one is adding a Carrier), and applies
// the protections that exist because of it, such as the cookie's
// cross-origin check. The Authenticator turns the proof into "this member of
// this household". What it finds is put in the context (auth.With, with the
// tenant), and nothing below this step knows which carrier brought it.
//
// The step runs after routing, for every operation, in the pipeline that HTTP
// and MCP share. An MCP tool call's request carries no header, so no carrier
// finds a proof in it: until access tokens exist, an operation the contract
// secures answers not_signed_in over MCP.

// Authenticator identifies the member a proof belongs to. It returns
// auth.ErrNotSignedIn for a proof that identifies nobody, and reports
// whether the session behind it was renewed. Renewal is allowed only when
// renew is true.
type Authenticator interface {
	Authenticate(ctx context.Context, proof auth.Proof, renew bool) (auth.Identity, bool, error)
}

// Carrier reads the proof a request carries and keeps it up to date on the
// client.
//
// What makes a carrier safe: a proof the browser attaches by itself, such
// as a cookie (or a query parameter in a link), reaches the server with any
// request any site makes it send. A carrier that reads such a proof must
// ignore it, in Read, on a request that changes something and that the
// browser does not say comes from the app's own origin; and it must be an
// Issuer, so that the operations that set or clear that proof are refused on
// the same condition. A proof the client adds itself, such as a header,
// needs neither: another site cannot make a browser send it without a CORS
// preflight the server never grants.
type Carrier interface {
	// Read returns the proof the request carries, and false when it carries
	// none this carrier may use.
	Read(r *http.Request) (auth.Proof, bool)
	// Renewed is called when the session behind the proof was renewed, with
	// how long it now lasts: a carrier that keeps the proof on the client
	// keeps it no longer.
	Renewed(w http.ResponseWriter, proof auth.Proof, remaining time.Duration)
	// Rejected is called when the proof identifies nobody.
	Rejected(w http.ResponseWriter, proof auth.Proof)
}

// Issuer is a carrier whose proof the server hands to the client itself (the
// session cookie). The pipeline calls CheckIssue before every operation
// whose answers set that proof (the contract declares a Set-Cookie header on
// them: signIn, confirmHousehold, signOut), and refuses the request with 403
// cross_origin when it fails.
type Issuer interface {
	CheckIssue(r *http.Request) error
}

// codeCrossOrigin answers a request refused by an Issuer.
const codeCrossOrigin = "cross_origin"

func refuseCrossOrigin(ctx context.Context, w http.ResponseWriter) {
	observability.Refused(ctx, http.StatusForbidden, codeCrossOrigin, "", i18n.Render(i18n.English, i18n.ErrorCrossOrigin, nil))
	writeJSONError(w, http.StatusForbidden, codeCrossOrigin, i18n.RenderContext(ctx, i18n.ErrorCrossOrigin, nil))
}

// checkIssue applies every issuing carrier's check to a request for an
// operation that sets a proof, and answers 403 when one refuses it.
func (c *contract) checkIssue(ctx context.Context, w http.ResponseWriter, r *http.Request) bool {
	for _, carrier := range c.readers {
		issuer, ok := carrier.(Issuer)
		if !ok || issuer.CheckIssue(r) == nil {
			continue
		}
		refuseCrossOrigin(ctx, w)
		return false
	}
	return true
}

// UpgradeGuard is a carrier whose proof the browser attaches by itself to a
// WebSocket handshake (the session cookie). The pipeline calls CheckUpgrade
// before every operation that upgrades the connection (the contract declares
// a 101 answer: openLive), before identifying the member, and refuses the
// request with 403 cross_origin when it fails: another site must not open a
// connection that acts for the member, nor make the server look up or renew
// their session.
type UpgradeGuard interface {
	CheckUpgrade(r *http.Request) error
}

// checkUpgrade applies every guarding carrier's check to a request for an
// operation that upgrades the connection, and answers 403 when one refuses
// it.
func (c *contract) checkUpgrade(ctx context.Context, w http.ResponseWriter, r *http.Request) bool {
	for _, carrier := range c.readers {
		guard, ok := carrier.(UpgradeGuard)
		if !ok || guard.CheckUpgrade(r) == nil {
			continue
		}
		refuseCrossOrigin(ctx, w)
		return false
	}
	return true
}

// upgrades reports whether op switches protocols: the contract declares a
// 101 answer for it.
func upgrades(op *openapi3.Operation) bool {
	return op.Responses != nil && op.Responses.Value("101") != nil
}

type upgradeRequestKey struct{}

// UpgradeRequest returns the HTTP request of an operation that upgrades the
// connection (a 101 answer in the contract), for the handler's answer to
// take it over: the strict-server interface hands a handler its decoded
// request only, and a WebSocket handshake needs the request's headers. The
// request's context is the operation's, the member identified. Any other
// operation finds none.
func UpgradeRequest(ctx context.Context) (*http.Request, bool) {
	r, ok := ctx.Value(upgradeRequestKey{}).(*http.Request)
	return r, ok
}

// setsProof reports whether one of op's answers sets a cookie (a Set-Cookie
// header in the contract).
func setsProof(op *openapi3.Operation) bool {
	if op.Responses == nil {
		return false
	}
	for _, resp := range op.Responses.Map() {
		if resp.Value == nil {
			continue
		}
		for name := range resp.Value.Headers {
			if http.CanonicalHeaderKey(name) == "Set-Cookie" {
				return true
			}
		}
	}
	return false
}

// codeNotSignedIn is the error code of a secured operation called without a
// valid proof.
const codeNotSignedIn = "not_signed_in"

// secured reports whether the contract requires a signed-in member for op:
// its own security requirements, or the document's when it has none.
func secured(spec *openapi3.T, op *openapi3.Operation) bool {
	reqs := spec.Security
	if op.Security != nil {
		reqs = *op.Security
	}
	return len(reqs) > 0
}

// authStep is what the authentication step knows about the operation.
type authStep struct {
	// secured: the contract requires a signed-in member.
	secured bool
	// checkOnly: the session is checked, never renewed nor cleared.
	checkOnly bool
	// agents: the operation is offered to agents (it is not marked x-mcp:
	// false). An identity that came from an access token is never used for
	// any other: only the agent endpoint reads a token, and it serves only
	// the operations offered to agents, but this holds even if a token
	// identity reached another one some other way.
	agents bool
}

// authenticate identifies the request's member, when a carrier finds a
// proof, and returns ctx with the identity, its tenant, its household id for
// the log and the member's language. It answers 401 not_signed_in for a
// secured operation without a valid proof, or with an access token's proof
// on an operation not offered to agents, and 500 when identifying fails; it
// then returns false.
func (c *contract) authenticate(ctx context.Context, w http.ResponseWriter, r *http.Request, step authStep) (context.Context, bool) {
	secured, checkOnly := step.secured, step.checkOnly
	identified := false
	// The first carrier with a proof decides.
	if carrier, proof, found := c.findProof(r); found {
		id, renewed, err := c.auth.Authenticate(ctx, proof, !checkOnly)
		switch {
		case errors.Is(err, auth.ErrNotSignedIn):
			if !checkOnly {
				carrier.Rejected(w, proof)
			}
		case err != nil:
			if deadlinePassed(ctx) {
				writeTimeout(ctx, w, err)
				return ctx, false
			}
			if clientGone(ctx) {
				writeClientGone(ctx, w, err)
				return ctx, false
			}
			observability.FromContext(ctx).LogAttrs(ctx, slog.LevelError, "identifying the request failed", observability.Err(err))
			writeJSONError(w, http.StatusInternalServerError, "internal", i18n.RenderContext(ctx, i18n.ErrorInternalUnexpected, nil))
			return ctx, false
		case id.Agent != nil && !step.agents:
			// Not this operation: the token stays valid, so nothing is
			// rejected on the client; the request goes on unidentified,
			// whatever identity it held before.
			ctx = auth.Without(ctx)
			observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "access token used on an operation not offered to agents")
		default:
			ctx = auth.With(ctx, id)
			ctx = observability.WithHouseholdID(ctx, id.HouseholdID.String())
			// The member's saved language wins over Accept-Language.
			if tag, err := language.Parse(id.Language); err == nil {
				ctx = i18n.WithLanguage(ctx, tag)
			}
			if renewed && !checkOnly {
				carrier.Renewed(w, proof, id.SessionRemaining)
				// The device last used is kept 90 days from now by the server;
				// the browser's copy of its marker must not run out before.
				c.renewDevices(w, r)
			}
			identified = true
		}
	}
	if secured && !identified {
		observability.Refused(ctx, http.StatusUnauthorized, codeNotSignedIn, "", i18n.Render(i18n.English, i18n.ErrorNotSignedIn, nil))
		writeJSONError(w, http.StatusUnauthorized, codeNotSignedIn, i18n.RenderContext(ctx, i18n.ErrorNotSignedIn, nil))
		return ctx, false
	}
	return ctx, true
}

// renewDevices sends the devices cookie the request carried again, unchanged,
// with its lifetime counted from now. It runs where the session cookie is
// renewed, which is where the session's device is used (about once an
// hour): the server keeps a device for 90 days from its last use, so a member
// who stays signed in never loses the marker the sign-in on a new device
// needs. A request without the cookie, or with one that is ignored, sends
// nothing.
func (c *contract) renewDevices(w http.ResponseWriter, r *http.Request) {
	if c.devices == nil {
		return
	}
	if markers := c.devices.Request(r).Markers; len(markers) > 0 {
		w.Header().Add("Set-Cookie", c.devices.Issue(markers))
	}
}

// dropAgentIdentity hides a token's identity, which the agent endpoint's
// gate put on the request, from an operation not offered to agents, secured
// or not, whether or not the authentication step runs for it.
func dropAgentIdentity(ctx context.Context, agents bool) context.Context {
	if id, ok := auth.From(ctx); ok && id.Agent != nil && !agents {
		return auth.Without(ctx)
	}
	return ctx
}

// findProof returns the first carrier that finds a proof in r, and the
// proof. Without an authenticator nobody can be identified, so it finds none.
func (c *contract) findProof(r *http.Request) (Carrier, auth.Proof, bool) {
	if c.auth == nil {
		return nil, auth.Proof{}, false
	}
	for _, carrier := range c.readers {
		if proof, ok := carrier.Read(r); ok {
			return carrier, proof, true
		}
	}
	return nil, auth.Proof{}, false
}
