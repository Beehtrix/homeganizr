package handler

import (
	"context"
	"errors"
	"net/http"

	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/clientaddr"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/service"
)

const (
	codeConfirmationLink     = "confirmation_link_unusable"
	codeConfirmationPassword = "confirmation_password_mismatch"
	codeConfirmationSignedIn = "confirmation_already_signed_in"
)

func (h *Handler) WithConfirmations(confirmations *service.Confirmations) *Handler {
	h.confirmations = confirmations
	return h
}

func (h *Handler) RequestHouseholdConfirmation(ctx context.Context, req gen.RequestHouseholdConfirmationRequestObject) (gen.RequestHouseholdConfirmationResponseObject, error) {
	if h.confirmations == nil {
		return gen.RequestHouseholdConfirmation503JSONResponse{ConfirmationUnavailableJSONResponse: confirmationUnavailable(ctx)}, nil
	}
	var body gen.HouseholdSignup
	if req.Body != nil {
		body = *req.Body
	}
	err := h.confirmations.Request(ctx, signupInput(ctx, body))
	var tooMany *service.TooManyError
	switch {
	case err == nil:
		return gen.RequestHouseholdConfirmation202Response{}, nil
	case errors.Is(err, service.ErrConfirmationUnavailable):
		return gen.RequestHouseholdConfirmation503JSONResponse{ConfirmationUnavailableJSONResponse: confirmationUnavailable(ctx)}, nil
	case errors.As(err, &tooMany):
		return gen.RequestHouseholdConfirmation429JSONResponse{TooManyRequestsJSONResponse: confirmationTooMany(ctx, tooMany)}, nil
	}
	if r, ok := signupRefusal(err); ok {
		body := refuse(ctx, r)
		switch r.status {
		case http.StatusForbidden:
			return gen.RequestHouseholdConfirmation403JSONResponse(body), nil
		case http.StatusBadRequest:
			return gen.RequestHouseholdConfirmation400JSONResponse(body), nil
		default:
			return gen.RequestHouseholdConfirmation422JSONResponse(body), nil
		}
	}
	return nil, err
}

func (h *Handler) ConfirmHousehold(ctx context.Context, req gen.ConfirmHouseholdRequestObject) (gen.ConfirmHouseholdResponseObject, error) {
	if h.confirmations == nil {
		return gen.ConfirmHousehold503JSONResponse{ConfirmationUnavailableJSONResponse: confirmationUnavailable(ctx)}, nil
	}
	var body gen.ConfirmHouseholdRequest
	if req.Body != nil {
		body = *req.Body
	}
	signedIn, err := h.confirmations.Confirm(ctx, body.Token, body.Password, signupClient(ctx))
	var tooMany *service.TooManyError
	switch {
	case err == nil:
		observability.WithHouseholdID(ctx, signedIn.Me.Household.ID.String())
		cookie := h.cookies.Issue(signedIn.Token)
		return gen.ConfirmHousehold201JSONResponse{Body: meToAPI(signedIn.Me), Headers: gen.ConfirmHousehold201ResponseHeaders{SetCookie: &cookie}}, nil
	case errors.Is(err, service.ErrCreationClosed):
		r, _ := signupRefusal(err)
		return gen.ConfirmHousehold403JSONResponse(refuse(ctx, r)), nil
	case errors.Is(err, service.ErrConfirmationSignedIn):
		return gen.ConfirmHousehold409JSONResponse(refuse(ctx, refusal{status: http.StatusConflict, code: codeConfirmationSignedIn, id: i18n.ErrorConfirmationSignedIn})), nil
	case errors.Is(err, service.ErrConfirmationLink):
		return gen.ConfirmHousehold410JSONResponse(refuse(ctx, refusal{status: http.StatusGone, code: codeConfirmationLink, id: i18n.ErrorConfirmationLink})), nil
	case errors.Is(err, service.ErrConfirmationPassword):
		return gen.ConfirmHousehold422JSONResponse(refuse(ctx, refusal{
			status: http.StatusUnprocessableEntity, code: codeConfirmationPassword, field: "/password", id: i18n.ErrorConfirmationPassword,
		})), nil
	case errors.As(err, &tooMany):
		return gen.ConfirmHousehold429JSONResponse{TooManyRequestsJSONResponse: confirmationTooMany(ctx, tooMany)}, nil
	}
	return nil, err
}

func signupInput(ctx context.Context, body gen.HouseholdSignup) service.NewHousehold {
	return service.NewHousehold{
		Name: body.Name, Email: body.Email, Password: body.Password, TimeZone: body.TimeZone,
		Language: i18n.Language(ctx).String(), Client: signupClient(ctx),
	}
}

func signupClient(ctx context.Context) service.Client {
	addr := clientaddr.From(ctx)
	return service.Client{Address: clientaddr.Key(addr), Network: clientaddr.NetworkKey(addr)}
}

func signupRefusal(err error) (refusal, bool) {
	switch {
	case errors.Is(err, service.ErrCreationClosed):
		return refusal{status: http.StatusForbidden, code: codeHouseholdCreationClosed, id: i18n.ErrorHouseholdCreationClosed}, true
	case errors.Is(err, service.ErrInvalidName):
		return refusal{status: http.StatusUnprocessableEntity, code: codeInvalidName, field: "/name", id: i18n.ErrorInvalidNameBlank}, true
	case errors.Is(err, service.ErrNameTooLong):
		return refusal{status: http.StatusUnprocessableEntity, code: codeInvalidName, field: "/name", id: i18n.ErrorInvalidNameTooLong}, true
	case errors.Is(err, service.ErrNameUnusable):
		return refusal{status: http.StatusUnprocessableEntity, code: codeInvalidName, field: "/name", id: i18n.ErrorInvalidNameCharacters}, true
	case errors.Is(err, service.ErrInvalidEmail):
		return refusal{status: http.StatusUnprocessableEntity, code: codeInvalidEmail, field: "/email", id: i18n.ErrorInvalidEmailShape}, true
	case errors.Is(err, service.ErrPasswordTooLong):
		return refusal{
			status: http.StatusBadRequest, code: codeInvalidRequest, field: "/password",
			id: i18n.ErrorContractBodyFieldUnsatisfied, data: i18n.Data{"Field": "/password", "Keyword": "maxLength"},
		}, true
	case errors.Is(err, service.ErrPasswordTooShort):
		return refusal{status: http.StatusUnprocessableEntity, code: codePasswordTooShort, field: "/password", id: i18n.ErrorPasswordTooShort}, true
	case errors.Is(err, service.ErrInvalidTimeZone):
		return refusal{status: http.StatusUnprocessableEntity, code: codeInvalidTimeZone, field: "/time_zone", id: i18n.ErrorInvalidTimeZone}, true
	default:
		return refusal{}, false
	}
}

// inviteMailTooMany is the answer to an invite message a limit refuses: the
// short wait (too_many_requests), the household's day (invite_daily_limit)
// or the whole deployment's hour (invite_mail_paused). It is the same
// whether or not the address has an account.
func inviteMailTooMany(ctx context.Context, e *service.TooManyError) gen.InviteMailLimitedJSONResponse {
	return gen.InviteMailLimitedJSONResponse{
		Body:    refuse(ctx, inviteMailRefusal(e)),
		Headers: gen.InviteMailLimitedResponseHeaders{RetryAfter: retryAfter(e.RetryAfter)},
	}
}

func inviteMailRefusal(e *service.TooManyError) refusal {
	switch e.Limit {
	case service.LimitInviteDaily:
		return refusal{status: http.StatusTooManyRequests, code: codeInviteDailyLimit, id: i18n.ErrorInviteDailyLimit}
	case service.LimitInviteMailPaused:
		return refusal{status: http.StatusTooManyRequests, code: codeInviteMailPaused, id: i18n.ErrorInviteMailPaused}
	}
	return refusal{status: http.StatusTooManyRequests, code: codeTooManyRequests, id: i18n.ErrorTooManyRequests}
}

func confirmationTooMany(ctx context.Context, err *service.TooManyError) gen.TooManyRequestsJSONResponse {
	return gen.TooManyRequestsJSONResponse{
		Body:    refuse(ctx, refusal{status: http.StatusTooManyRequests, code: codeTooManyRequests, id: i18n.ErrorTooManyRequests}),
		Headers: gen.TooManyRequestsResponseHeaders{RetryAfter: retryAfter(err.RetryAfter)},
	}
}

func confirmationUnavailable(ctx context.Context) gen.ConfirmationUnavailableJSONResponse {
	return gen.ConfirmationUnavailableJSONResponse(refuse(ctx, refusal{
		status: http.StatusServiceUnavailable, code: codeUnavailable, id: i18n.ErrorConfirmationDelivery,
	}))
}
