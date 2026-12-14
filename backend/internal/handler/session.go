package handler

import (
	"context"
	"errors"
	"math"
	"net/http"
	"time"

	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/clientaddr"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/service"
)

// Accounts is what the handler needs from the account service.
type Accounts interface {
	CreationOpen() bool
	SignIn(ctx context.Context, email, password string, client service.Client) (service.SignedIn, error)
	SignOut(ctx context.Context) error
	Me(ctx context.Context) (service.Me, error)
	// UpdatePreferences changes the member's language and time format; ""
	// keeps one as it is.
	UpdatePreferences(ctx context.Context, language, timeFormat string) (service.Me, error)
}

// SessionCookies writes the session cookie (api.SessionCookie): the operations
// that start and end a session set it, as the contract says.
type SessionCookies interface {
	Issue(token string) string
	// IssueFor is Issue for a session that lasts remaining from now.
	IssueFor(token string, remaining time.Duration) string
	Clear() string
}

// Error codes of the account operations (see the contract).
const (
	codeHouseholdCreationClosed = "household_creation_closed"
	codePasswordTooShort        = "password_too_short"
	codeInvalidName             = "invalid_name"
	codeInvalidEmail            = "invalid_email"
	codeInvalidTimeZone         = "invalid_time_zone"
	codeInvalidCredentials      = "invalid_credentials"
	codeTooManyAttempts         = "too_many_attempts"
	codeWrongPassword           = "wrong_password"
	codeTooManyRequests         = "too_many_requests"
)

// refusal is an answer to a request a rule refuses: its status, code,
// message and the field it is about. It is logged once, as a Warn, with the
// English text as the reason, never a value from the request.
type refusal struct {
	status int
	code   string
	field  string
	id     i18n.MessageID
	data   i18n.Data
}

// refuse logs r and returns its Error body, in the request's language.
func refuse(ctx context.Context, r refusal) gen.Error {
	observability.Refused(ctx, r.status, r.code, r.field, i18n.Render(i18n.English, r.id, r.data))
	return gen.Error{Code: r.code, Message: i18n.RenderContext(ctx, r.id, r.data)}
}

// retryAfter is a wait in whole seconds, rounded up, at least one.
func retryAfter(d time.Duration) *int {
	s := max(1, int(math.Ceil(d.Seconds())))
	return &s
}

// GetHouseholdCreation tells the sign-in screen whether to offer creating a
// household.
func (h *Handler) GetHouseholdCreation(_ context.Context, _ gen.GetHouseholdCreationRequestObject) (gen.GetHouseholdCreationResponseObject, error) {
	return gen.GetHouseholdCreation200JSONResponse{Open: h.accounts.CreationOpen()}, nil
}

// SignIn signs a member in with their email and password.
func (h *Handler) SignIn(ctx context.Context, req gen.SignInRequestObject) (gen.SignInResponseObject, error) {
	var body gen.SignInRequest
	if req.Body != nil {
		body = *req.Body
	}
	addr := clientaddr.From(ctx)
	signedIn, err := h.accounts.SignIn(ctx, body.Email, body.Password, service.Client{Address: clientaddr.Key(addr), Network: clientaddr.NetworkKey(addr)})
	var tooMany *service.TooManyError
	switch {
	case err == nil:
		observability.WithHouseholdID(ctx, signedIn.Me.Household.ID.String())
		cookie := h.cookies.Issue(signedIn.Token)
		return gen.SignIn200JSONResponse{Body: meToAPI(signedIn.Me), Headers: gen.SignIn200ResponseHeaders{SetCookie: &cookie}}, nil
	case errors.Is(err, service.ErrInvalidCredentials):
		return gen.SignIn401JSONResponse(refuse(ctx, refusal{status: http.StatusUnauthorized, code: codeInvalidCredentials, id: i18n.ErrorInvalidCredentials})), nil
	case errors.Is(err, service.ErrInvalidEmail):
		return gen.SignIn422JSONResponse(refuse(ctx, refusal{status: http.StatusUnprocessableEntity, code: codeInvalidEmail, field: "/email", id: i18n.ErrorInvalidEmailShape})), nil
	case errors.As(err, &tooMany):
		return gen.SignIn429JSONResponse{
			Body:    refuse(ctx, refusal{status: http.StatusTooManyRequests, code: codeTooManyAttempts, id: i18n.ErrorTooManyAttempts}),
			Headers: gen.SignIn429ResponseHeaders{RetryAfter: retryAfter(tooMany.RetryAfter)},
		}, nil
	}
	return nil, err
}

// SignOut ends this device's session, if any, and clears the cookie.
func (h *Handler) SignOut(ctx context.Context, _ gen.SignOutRequestObject) (gen.SignOutResponseObject, error) {
	if err := h.accounts.SignOut(ctx); err != nil {
		return nil, err
	}
	cookie := h.cookies.Clear()
	return gen.SignOut204Response{Headers: gen.SignOut204ResponseHeaders{SetCookie: &cookie}}, nil
}

// GetMe returns the signed-in member and their household.
func (h *Handler) GetMe(ctx context.Context, _ gen.GetMeRequestObject) (gen.GetMeResponseObject, error) {
	me, err := h.accounts.Me(ctx)
	if err != nil {
		return nil, err
	}
	return gen.GetMe200JSONResponse(meToAPI(me)), nil
}

// UpdateMe saves the signed-in member's own settings: their language, their
// time format, or both.
func (h *Handler) UpdateMe(ctx context.Context, req gen.UpdateMeRequestObject) (gen.UpdateMeResponseObject, error) {
	var body gen.UpdateMeRequest
	if req.Body != nil {
		body = *req.Body
	}
	var lang, timeFormat string
	if body.Language != nil {
		lang = string(*body.Language)
	}
	if body.TimeFormat != nil {
		timeFormat = string(*body.TimeFormat)
	}
	me, err := h.accounts.UpdatePreferences(ctx, lang, timeFormat)
	if errors.Is(err, service.ErrNoPreference) || errors.Is(err, service.ErrInvalidTimeFormat) {
		// The contract's validation refuses both (minProperties, the enum):
		// still a request that breaks the contract.
		return gen.UpdateMe400JSONResponse(undecodableBody(ctx)), nil
	}
	if err != nil {
		return nil, err
	}
	return gen.UpdateMe200JSONResponse(meToAPI(me)), nil
}

func meToAPI(me service.Me) gen.Me {
	out := gen.Me{
		Version: int(me.Member.Version),
		Member: gen.Member{
			Id:         me.Member.ID,
			Name:       me.Member.Name,
			Email:      me.Email,
			Colour:     gen.MemberColour(me.Member.Colour),
			Language:   gen.Language(me.Member.Language),
			TimeFormat: gen.TimeFormat(service.EffectiveTimeFormat(me.Member)),
			Owner:      me.Member.Owner,
		},
		Household: gen.Household{Id: me.Household.ID, TimeZone: me.Household.TimeZone},
	}
	if me.Member.TimeFormat != "" {
		chosen := gen.TimeFormat(me.Member.TimeFormat)
		out.Member.ChosenTimeFormat = &chosen
	}
	return out
}

// wrongPassword is the answer to a password asked again that is not the
// member's: a refused field, never "not signed in" (the client takes that for
// the session having ended).
func wrongPassword() refusal {
	return refusal{status: http.StatusUnprocessableEntity, code: codeWrongPassword, field: "/password", id: i18n.ErrorWrongPassword}
}

// tooManyAttempts is the answer to a request that asked for the password
// again, when it is refused for a while: the device waits after too many wrong
// passwords (code too_many_attempts, as at sign-in) or the member writes too
// fast (code too_many_requests). Both carry Retry-After.
func tooManyAttempts(ctx context.Context, e *service.TooManyError) gen.TooManyRequestsOrAttemptsJSONResponse {
	r := refusal{status: http.StatusTooManyRequests, code: codeTooManyRequests, id: i18n.ErrorTooManyRequests}
	if e.Limit == service.LimitSignIn {
		r = refusal{status: http.StatusTooManyRequests, code: codeTooManyAttempts, id: i18n.ErrorTooManyAttempts}
	}
	return gen.TooManyRequestsOrAttemptsJSONResponse{
		Body:    refuse(ctx, r),
		Headers: gen.TooManyRequestsOrAttemptsResponseHeaders{RetryAfter: retryAfter(e.RetryAfter)},
	}
}

// inviteMailTooManyOrAttempts is tooManyAttempts for the invite form: the
// device's wrong passwords, or one of the invite message limits.
func inviteMailTooManyOrAttempts(ctx context.Context, e *service.TooManyError) gen.InviteMailLimitedOrAttemptsJSONResponse {
	r := inviteMailRefusal(e)
	if e.Limit == service.LimitSignIn {
		r = refusal{status: http.StatusTooManyRequests, code: codeTooManyAttempts, id: i18n.ErrorTooManyAttempts}
	}
	return gen.InviteMailLimitedOrAttemptsJSONResponse{
		Body:    refuse(ctx, r),
		Headers: gen.InviteMailLimitedOrAttemptsResponseHeaders{RetryAfter: retryAfter(e.RetryAfter)},
	}
}
