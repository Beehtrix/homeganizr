package handler

import (
	"context"
	"errors"
	"net/http"

	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/service"
)

// PasswordResets is what the handler needs from the password reset service.
type PasswordResets interface {
	Request(ctx context.Context, email string, client service.Client) error
	Reset(ctx context.Context, token, password string, client service.Client) (service.SignedIn, error)
}

const (
	codePasswordResetLink     = "password_reset_link_unusable"
	codePasswordResetSignedIn = "password_reset_already_signed_in"
)

// WithPasswordResets sets the password reset service.
func (h *Handler) WithPasswordResets(resets PasswordResets) *Handler {
	h.passwordResets = resets
	return h
}

func passwordResetUnavailable(ctx context.Context) gen.PasswordResetUnavailableJSONResponse {
	return gen.PasswordResetUnavailableJSONResponse(refuse(ctx, refusal{
		status: http.StatusServiceUnavailable, code: codeUnavailable, id: i18n.ErrorPasswordResetDelivery,
	}))
}

func passwordResetTooMany(ctx context.Context, err *service.TooManyError) gen.TooManyRequestsJSONResponse {
	return gen.TooManyRequestsJSONResponse{
		Body:    refuse(ctx, refusal{status: http.StatusTooManyRequests, code: codeTooManyRequests, id: i18n.ErrorPasswordResetTooMany}),
		Headers: gen.TooManyRequestsResponseHeaders{RetryAfter: retryAfter(err.RetryAfter)},
	}
}

// RequestPasswordReset answers 202 whether or not the email belongs to a
// member: only the shape of the address, the network's limits and a full
// delivery queue change the answer.
func (h *Handler) RequestPasswordReset(ctx context.Context, req gen.RequestPasswordResetRequestObject) (gen.RequestPasswordResetResponseObject, error) {
	if h.passwordResets == nil {
		return gen.RequestPasswordReset503JSONResponse{PasswordResetUnavailableJSONResponse: passwordResetUnavailable(ctx)}, nil
	}
	var body gen.PasswordResetRequest
	if req.Body != nil {
		body = *req.Body
	}
	err := h.passwordResets.Request(ctx, body.Email, signupClient(ctx))
	var tooMany *service.TooManyError
	switch {
	case err == nil:
		return gen.RequestPasswordReset202Response{}, nil
	case errors.Is(err, service.ErrInvalidEmail):
		return gen.RequestPasswordReset422JSONResponse(refuse(ctx, refusal{
			status: http.StatusUnprocessableEntity, code: codeInvalidEmail, field: "/email", id: i18n.ErrorInvalidEmailShape,
		})), nil
	case errors.As(err, &tooMany):
		return gen.RequestPasswordReset429JSONResponse{TooManyRequestsJSONResponse: passwordResetTooMany(ctx, tooMany)}, nil
	case errors.Is(err, service.ErrPasswordResetUnavailable):
		return gen.RequestPasswordReset503JSONResponse{PasswordResetUnavailableJSONResponse: passwordResetUnavailable(ctx)}, nil
	}
	return nil, err
}

// ResetPassword sets the new password with the link's token and signs this
// browser in.
func (h *Handler) ResetPassword(ctx context.Context, req gen.ResetPasswordRequestObject) (gen.ResetPasswordResponseObject, error) {
	if h.passwordResets == nil {
		return gen.ResetPassword503JSONResponse{PasswordResetUnavailableJSONResponse: passwordResetUnavailable(ctx)}, nil
	}
	var body gen.PasswordResetCompletion
	if req.Body != nil {
		body = *req.Body
	}
	signedIn, err := h.passwordResets.Reset(ctx, body.Token, body.Password, signupClient(ctx))
	var tooMany *service.TooManyError
	switch {
	case err == nil:
		observability.WithHouseholdID(ctx, signedIn.Me.Household.ID.String())
		cookie := h.cookies.Issue(signedIn.Token)
		return gen.ResetPassword201JSONResponse{Body: meToAPI(signedIn.Me), Headers: gen.ResetPassword201ResponseHeaders{SetCookie: &cookie}}, nil
	case errors.Is(err, service.ErrPasswordResetSignedIn):
		return gen.ResetPassword409JSONResponse(refuse(ctx, refusal{
			status: http.StatusConflict, code: codePasswordResetSignedIn, id: i18n.ErrorPasswordResetSignedIn,
		})), nil
	case errors.Is(err, service.ErrPasswordResetLink):
		return gen.ResetPassword410JSONResponse(refuse(ctx, refusal{
			status: http.StatusGone, code: codePasswordResetLink, id: i18n.ErrorPasswordResetLink,
		})), nil
	case errors.Is(err, service.ErrPasswordTooShort):
		return gen.ResetPassword422JSONResponse(refuse(ctx, refusal{
			status: http.StatusUnprocessableEntity, code: codePasswordTooShort, field: "/password", id: i18n.ErrorPasswordTooShort,
		})), nil
	case errors.Is(err, service.ErrPasswordTooLong):
		r, _ := signupRefusal(err)
		return gen.ResetPassword400JSONResponse(refuse(ctx, r)), nil
	case errors.As(err, &tooMany):
		return gen.ResetPassword429JSONResponse{TooManyRequestsJSONResponse: passwordResetTooMany(ctx, tooMany)}, nil
	}
	return nil, err
}
