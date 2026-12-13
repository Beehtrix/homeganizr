// Package api holds the hand-written transport pieces that sit next to the
// generated server code in api/gen: the pipeline every operation goes
// through, contract validation, and the client-safe error answers.
package api

import (
	"context"
	"errors"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"strings"

	"github.com/getkin/kin-openapi/openapi3"
	"github.com/getkin/kin-openapi/openapi3filter"
	"github.com/getkin/kin-openapi/routers"
	"github.com/go-chi/chi/v5"

	"github.com/homeganizr/homeganizr/backend/internal/afterwrite"
	"github.com/homeganizr/homeganizr/backend/internal/device"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
)

// operationKey marks a request built for one operation.
type operationKey struct{}

// WithOperation marks ctx as carrying a request built for the operation with
// this operationId (an MCP tool call). The pipeline refuses the request if
// it routes to any other operation: a path argument equal to a static
// segment of a sibling route ("all" in /tokens/{tokenId} next to /tokens/all)
// must not reach that sibling.
func WithOperation(ctx context.Context, operationID string) context.Context {
	return context.WithValue(ctx, operationKey{}, operationID)
}

func operationFrom(ctx context.Context) (string, bool) {
	id, ok := ctx.Value(operationKey{}).(string)
	return id, ok
}

// contract checks a request against the operation the pipeline's router
// chose for it, and against no other: the router decides once, and the
// validator, the binding and the handler all follow that decision.
type contract struct {
	routes  map[string]*routers.Route // by "METHOD /path/{template}"
	secured map[string]bool           // by "METHOD /path/{template}": needs a signed-in member
	issues  map[string]bool           // by "METHOD /path/{template}": an answer sets a cookie
	origin  *http.CrossOriginProtection
	upgrade map[string]bool // by "METHOD /path/{template}": switches protocols (a 101 answer)
	agents  map[string]bool // by "METHOD /path/{template}": offered to agents (not x-mcp: false)
	options *openapi3filter.Options
	auth    Authenticator
	readers []Carrier
	devices *DeviceCookie
}

func newContract(spec *openapi3.T, cfg PipelineConfig) *contract {
	registerStrictJSON()
	c := &contract{
		routes:  map[string]*routers.Route{},
		secured: map[string]bool{},
		issues:  map[string]bool{},
		origin:  http.NewCrossOriginProtection(),
		upgrade: map[string]bool{},
		agents:  map[string]bool{},
		auth:    cfg.Authenticator,
		readers: cfg.Carriers,
		devices: cfg.Devices,
		// The validated value is what the handler binds (see strictjson.go).
		// The contract's security scheme (the session cookie) is not checked
		// by the validator: who is signed in is decided by the authentication
		// step (authenticate.go), which runs before it and answers
		// not_signed_in.
		options: &openapi3filter.Options{
			KeepValidatedValue: true,
			AuthenticationFunc: openapi3filter.NoopAuthenticationFunc,
		},
	}
	for path, item := range spec.Paths.Map() {
		for method, op := range item.Operations() {
			c.routes[method+" "+path] = &routers.Route{Spec: spec, Path: path, PathItem: item, Method: method, Operation: op}
			c.secured[method+" "+path] = secured(spec, op)
			c.issues[method+" "+path] = setsProof(op)
			c.upgrade[method+" "+path] = upgrades(op)
			c.agents[method+" "+path] = op.Extensions["x-mcp"] != false
		}
	}
	return c
}

// middleware runs after routing, around each operation: path, query
// parameters and body against the contract. A request that does not match is
// answered with the standard Error schema.
func (c *contract) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		rctx := chi.RouteContext(ctx)
		var pattern string
		if rctx != nil && len(rctx.RoutePatterns) > 0 {
			pattern = rctx.RoutePatterns[len(rctx.RoutePatterns)-1]
		}
		key := r.Method + " " + pattern
		route := c.routes[key]
		if route == nil {
			// A route the router has and the contract does not: never let it
			// through unchecked.
			observability.FromContext(ctx).LogAttrs(ctx, slog.LevelError, "route not in the contract",
				slog.String(observability.KeyMethod, observability.MethodLabel(r.Method)), slog.String(observability.KeyRoute, pattern))
			writeJSONError(w, http.StatusInternalServerError, "internal", i18n.RenderContext(ctx, i18n.ErrorInternalUnexpected, nil))
			return
		}
		if want, ok := operationFrom(ctx); ok && !sameOperation(want, route.Operation.OperationID) {
			observability.Refused(ctx, http.StatusBadRequest, "other_operation", "", i18n.Render(i18n.English, i18n.ErrorInvalidRequestWrongOperation, nil))
			writeJSONError(w, http.StatusBadRequest, "invalid_request", i18n.RenderContext(ctx, i18n.ErrorInvalidRequestWrongOperation, nil))
			return
		}
		// The API takes JSON bodies only (see strictjson.go). A body without
		// a Content-Type is left to the validator, which refuses it too.
		if ct := r.Header.Get("Content-Type"); ct != "" && hasBody(r) && !isJSONContentType(ct) {
			observability.Refused(ctx, http.StatusUnsupportedMediaType, observability.RuleContentType, "", i18n.Render(i18n.English, i18n.ErrorUnsupportedMediaTypeNoJSON, nil))
			writeJSONError(w, http.StatusUnsupportedMediaType, "unsupported_media_type", i18n.RenderContext(ctx, i18n.ErrorUnsupportedMediaTypeNoJSON, nil))
			return
		}
		if route.Operation.Extensions["x-same-origin"] == true && c.origin.Check(r) != nil {
			refuseCrossOrigin(ctx, w)
			return
		}
		if c.issues[key] && !c.checkIssue(ctx, w, r) {
			return
		}
		var afterWrite *afterwrite.Queue
		if c.issues[key] {
			// What an operation that sets cookies publishes about its change
			// waits until its answer has been written.
			ctx, afterWrite = afterwrite.With(ctx)
		}
		if c.issues[key] && c.devices != nil {
			// What the browser says about itself, for the operations that
			// start a session, and the means to answer with the devices
			// cookie when one succeeds.
			pending := &device.Cookie{}
			ctx = device.With(device.WithCookie(ctx, pending), c.devices.Request(r))
			w = &deviceCookieWriter{ResponseWriter: w, cookie: c.devices, pending: pending}
		}
		if c.upgrade[key] && !c.checkUpgrade(ctx, w, r) {
			return
		}
		ctx = dropAgentIdentity(ctx, c.agents[key])
		// Signup ignores cookies. Confirmation checks for an active session
		// without changing the cookie.
		if c.secured[key] || route.Operation.Extensions["x-ignore-session"] != true {
			var ok bool
			checkOnly := route.Operation.Extensions["x-check-session-only"] == true
			ctx, ok = c.authenticate(ctx, w, r, authStep{secured: c.secured[key], checkOnly: checkOnly, agents: c.agents[key]})
			if !ok {
				return
			}
		}
		r = r.WithContext(ctx)
		if c.upgrade[key] {
			// The request as the handler's answer takes it over (see
			// UpgradeRequest): its context is this one, without the request
			// itself in it.
			r = r.WithContext(context.WithValue(ctx, upgradeRequestKey{}, r))
		}
		params := map[string]string{}
		if rctx != nil {
			for i, name := range rctx.URLParams.Keys {
				v := rctx.URLParams.Values[i]
				// The values are the generated binder's: chi routes on the
				// escaped path when there is one, and the binder unescapes it.
				if r.URL.RawPath != "" {
					u, err := url.PathUnescape(v)
					if err != nil {
						BindError(w, r, err)
						return
					}
					v = u
				}
				params[name] = v
			}
		}
		err := openapi3filter.ValidateRequest(ctx, &openapi3filter.RequestValidationInput{
			Request:     r,
			PathParams:  params,
			QueryParams: r.URL.Query(),
			Route:       route,
			Options:     c.options,
		})
		if err != nil {
			status := http.StatusInternalServerError
			var reqErr *openapi3filter.RequestError
			if errors.As(err, &reqErr) {
				status = http.StatusBadRequest
			}
			writeError(ctx, err, w, status)
			return
		}
		if afterWrite == nil {
			next.ServeHTTP(w, r)
			return
		}
		answered := false
		defer func() {
			// What was queued describes a change that committed: it is told
			// even when the handler panicked after the commit (the recovery
			// above this writes the failure). Then nothing is flushed first:
			// the answer is not written yet, and flushing would send its 200
			// ahead of the recovery's 500.
			if !answered {
				afterWrite.Run()
			}
		}()
		next.ServeHTTP(w, r)
		answered = true
		if afterWrite.Pending() {
			// The answer, with its cookies, is on its way to the browser
			// before the windows that depend on them are told. (A writer that
			// cannot flush leaves the answer to the end of the request.)
			_ = http.NewResponseController(w).Flush()
			afterWrite.Run()
		}
	})
}

func hasBody(r *http.Request) bool {
	return r.Body != nil && r.Body != http.NoBody
}

// isJSONContentType reports whether a Content-Type names a JSON media type:
// application/json or application/...+json, parameters and case aside. A value
// that does not parse is not JSON.
func isJSONContentType(ct string) bool {
	mt, _, err := mime.ParseMediaType(ct)
	if err != nil {
		return false
	}
	return mt == "application/json" || (strings.HasPrefix(mt, "application/") && strings.HasSuffix(mt, "+json"))
}

// sameOperation compares operationIds. oapi-codegen's embedded copy of the
// contract carries them as Go names ("GetHealth" for "getHealth"), so the
// first letter is compared without regard to case. mcpgen accepts only
// lowerCamelCase ids, and two ids that differ only there would give two
// tools the same name, which it refuses.
func sameOperation(a, b string) bool {
	if a == "" || b == "" {
		return a == b
	}
	return strings.EqualFold(a[:1], b[:1]) && a[1:] == b[1:]
}

func writeError(ctx context.Context, err error, w http.ResponseWriter, status int) {
	code := "invalid_request"
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		status = http.StatusRequestEntityTooLarge
	}
	if status >= http.StatusInternalServerError {
		// Not a refusal: the validator itself failed. Its error is about the
		// contract, not the request, so it is logged whole.
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelError, "request validation failed", observability.Err(err))
		writeJSONError(w, http.StatusInternalServerError, "internal", i18n.RenderContext(ctx, i18n.ErrorInternalUnexpected, nil))
		return
	}
	var ref refusal
	if status == http.StatusRequestEntityTooLarge {
		code, ref = "payload_too_large", refusal{rule: observability.RuleBodyTooLarge, id: i18n.ErrorPayloadTooLargeBody}
	} else {
		ref = describe(err)
		// A malformed time has its own 422 response on create, edit and
		// preview, including when the contract catches it before binding.
		if status == http.StatusBadRequest &&
			(ref.rule == "pattern" || ref.rule == "maxLength") &&
			(ref.field == "/time_of_day" || ref.field == "timeOfDay") {
			status, code, ref.id = http.StatusUnprocessableEntity, "invalid_time_of_day", i18n.ErrorInvalidTimeOfDay
		}
	}
	// kin-openapi's own message carries the schema and the rejected value: it
	// is never sent and never logged, at any level. The reason logged is the
	// English text of the message, whatever language the answer is in.
	observability.Refused(ctx, status, ref.rule, ref.field, i18n.Render(i18n.English, ref.id, ref.data))
	writeJSONError(w, status, code, i18n.RenderContext(ctx, ref.id, ref.data))
}

// refusal is what a refused request is answered and logged with: the rule it
// broke, the field it is about (a JSON pointer into the body, or a parameter
// name) and the client-safe message with its data, rendered in the request's
// language for the answer and in English for the log. None of it quotes the
// request.
type refusal struct {
	rule, field string
	id          i18n.MessageID
	data        i18n.Data
}

// describe says which part of the request broke which rule of the contract,
// and nothing else: no schema, no value, no name the client chose. Its
// message is rendered in the request's language when answered.
func describe(err error) refusal {
	var be *bodyError
	if errors.As(err, &be) {
		return refusal{rule: be.rule, field: be.field, id: be.id, data: be.data}
	}
	ids := requestMessages
	data := i18n.Data{}
	field := ""
	var schema *openapi3.Schema
	var re *openapi3filter.RequestError
	if errors.As(err, &re) {
		switch {
		case re.Parameter != nil:
			field = re.Parameter.Name
			if m, ok := parameterMessages[re.Parameter.In]; ok {
				ids = m
				data["Name"] = re.Parameter.Name
			}
			if re.Parameter.Schema != nil {
				schema = re.Parameter.Schema.Value
			}
		case re.RequestBody != nil:
			ids = bodyMessages
			if re.Input != nil && re.Input.Request != nil {
				if mt := re.RequestBody.Content.Get(re.Input.Request.Header.Get("Content-Type")); mt != nil && mt.Schema != nil {
					schema = mt.Schema.Value
				}
			}
		}
	}
	var se *openapi3.SchemaError
	if errors.As(err, &se) {
		// allOf, anyOf, oneOf and not wrap the error of the branch that
		// failed: describe the innermost one, which names the field.
		for {
			var inner *openapi3.SchemaError
			if se.Origin == nil || !errors.As(se.Origin, &inner) || inner == se {
				break
			}
			se = inner
		}
		unsatisfied, mismatch := ids.unsatisfied, ids.mismatch
		if p := se.JSONPointer(); len(p) > 0 {
			if schema == nil {
				schema = &openapi3.Schema{}
			}
			pointer := contractPointer(schema, p)
			data["Field"] = pointer
			if field == "" {
				field = pointer
			} else {
				field += pointer
			}
			unsatisfied, mismatch = ids.fieldUnsatisfied, ids.fieldMismatch
		}
		if se.SchemaField != "" {
			data["Keyword"] = se.SchemaField
			return refusal{rule: se.SchemaField, field: field, id: unsatisfied, data: data}
		}
		return refusal{rule: "contract", field: field, id: mismatch, data: data}
	}
	var pe *openapi3filter.ParseError
	switch {
	case errors.Is(err, openapi3filter.ErrInvalidRequired):
		return refusal{rule: "required", field: field, id: ids.required, data: data}
	case errors.Is(err, openapi3filter.ErrInvalidEmptyValue):
		return refusal{rule: "not_empty", field: field, id: ids.empty, data: data}
	case errors.As(err, &pe):
		return refusal{rule: "parse", field: field, id: ids.unparsable, data: data}
	case re != nil && re.RequestBody != nil:
		return refusal{rule: "body_decode", field: field, id: i18n.ErrorInvalidRequestBodyUndecodable, data: data}
	}
	return refusal{rule: "contract", field: field, id: ids.mismatch, data: data}
}

// contractMessages are the messages for one part of a request: the request
// as a whole, the body, or a parameter in one place.
type contractMessages struct {
	unsatisfied, mismatch, required, empty, unparsable i18n.MessageID
	fieldUnsatisfied, fieldMismatch                    i18n.MessageID
}

var (
	requestMessages = contractMessages{
		i18n.ErrorContractRequestUnsatisfied, i18n.ErrorContractRequestMismatch,
		i18n.ErrorContractRequestRequired, i18n.ErrorContractRequestEmpty, i18n.ErrorContractRequestUnparsable,
		i18n.ErrorContractRequestFieldUnsatisfied, i18n.ErrorContractRequestFieldMismatch,
	}
	bodyMessages = contractMessages{
		i18n.ErrorContractBodyUnsatisfied, i18n.ErrorContractBodyMismatch,
		i18n.ErrorContractBodyRequired, i18n.ErrorContractBodyEmpty, i18n.ErrorContractBodyUnparsable,
		i18n.ErrorContractBodyFieldUnsatisfied, i18n.ErrorContractBodyFieldMismatch,
	}
	// parameterMessages are by the parameter's "in". The contract allows
	// only these four (kin-openapi refuses any other when it loads it); a
	// parameter anywhere else would be described as part of the request.
	parameterMessages = map[string]contractMessages{
		openapi3.ParameterInPath: {
			i18n.ErrorContractPathParameterUnsatisfied, i18n.ErrorContractPathParameterMismatch,
			i18n.ErrorContractPathParameterRequired, i18n.ErrorContractPathParameterEmpty, i18n.ErrorContractPathParameterUnparsable,
			i18n.ErrorContractPathParameterFieldUnsatisfied, i18n.ErrorContractPathParameterFieldMismatch,
		},
		openapi3.ParameterInQuery: {
			i18n.ErrorContractQueryParameterUnsatisfied, i18n.ErrorContractQueryParameterMismatch,
			i18n.ErrorContractQueryParameterRequired, i18n.ErrorContractQueryParameterEmpty, i18n.ErrorContractQueryParameterUnparsable,
			i18n.ErrorContractQueryParameterFieldUnsatisfied, i18n.ErrorContractQueryParameterFieldMismatch,
		},
		openapi3.ParameterInHeader: {
			i18n.ErrorContractHeaderParameterUnsatisfied, i18n.ErrorContractHeaderParameterMismatch,
			i18n.ErrorContractHeaderParameterRequired, i18n.ErrorContractHeaderParameterEmpty, i18n.ErrorContractHeaderParameterUnparsable,
			i18n.ErrorContractHeaderParameterFieldUnsatisfied, i18n.ErrorContractHeaderParameterFieldMismatch,
		},
		openapi3.ParameterInCookie: {
			i18n.ErrorContractCookieParameterUnsatisfied, i18n.ErrorContractCookieParameterMismatch,
			i18n.ErrorContractCookieParameterRequired, i18n.ErrorContractCookieParameterEmpty, i18n.ErrorContractCookieParameterUnparsable,
			i18n.ErrorContractCookieParameterFieldUnsatisfied, i18n.ErrorContractCookieParameterFieldMismatch,
		},
	}
)
