package handler

import (
	"context"
	"errors"
	"net/http"

	"github.com/google/uuid"

	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/service"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// Membership is what the handler needs from the membership service: the
// owner's administration of members and invites, and joining with a link.
type Membership interface {
	ListInvites(ctx context.Context) ([]store.Invite, error)
	Invite(ctx context.Context, name, email, password string) (store.Invite, error)
	Resend(ctx context.Context, inviteID uuid.UUID) (store.Invite, error)
	Withdraw(ctx context.Context, inviteID uuid.UUID) error
	Accept(ctx context.Context, token, password, language string, client service.Client) (service.SignedIn, error)
	RemoveMember(ctx context.Context, memberID uuid.UUID) error
}

// WithMembership gives the handler the membership service. It returns h.
func (h *Handler) WithMembership(membership Membership) *Handler {
	h.membership = membership
	return h
}

// Error codes of the members and invites operations (see the contract).
// member_not_found, invalid_name, invalid_email, password_too_short,
// too_many_requests and unavailable are shared with other operations.
const (
	codeNotHouseholdOwner     = "not_household_owner"
	codeOwnerCannotBeRemoved  = "owner_cannot_be_removed"
	codeInviteNotFound        = "invite_not_found"
	codeAlreadyInvited        = "already_invited"
	codeHouseholdFull         = "household_full"
	codeInviteDailyLimit      = "invite_daily_limit"
	codeInviteMailPaused      = "invite_mail_paused"
	codeInviteLinkUnusable    = "invite_link_unusable"
	codeInviteAlreadySignedIn = "invite_already_signed_in"
)

func notOwner(ctx context.Context) gen.NotHouseholdOwnerJSONResponse {
	return gen.NotHouseholdOwnerJSONResponse(refuse(ctx, refusal{status: http.StatusForbidden, code: codeNotHouseholdOwner, id: i18n.ErrorNotHouseholdOwner}))
}

func inviteNotFound(ctx context.Context) gen.InviteNotFoundJSONResponse {
	return gen.InviteNotFoundJSONResponse(refuse(ctx, refusal{status: http.StatusNotFound, code: codeInviteNotFound, id: i18n.ErrorInviteNotFound}))
}

// inviteUnavailable is the 503 of an invite email: the delivery queue is
// full, or the household's lock could not be had.
func inviteUnavailable(ctx context.Context, err error) gen.InviteUnavailableJSONResponse {
	id := i18n.ErrorInviteDelivery
	if errors.Is(err, service.ErrMembersBusy) {
		id = i18n.ErrorMembersBusy
	}
	return gen.InviteUnavailableJSONResponse(refuse(ctx, refusal{status: http.StatusServiceUnavailable, code: codeUnavailable, id: id}))
}

func membersBusy(ctx context.Context) gen.Error {
	return refuse(ctx, refusal{status: http.StatusServiceUnavailable, code: codeUnavailable, id: i18n.ErrorMembersBusy})
}

func (h *Handler) ListInvites(ctx context.Context, _ gen.ListInvitesRequestObject) (gen.ListInvitesResponseObject, error) {
	invites, err := h.membership.ListInvites(ctx)
	switch {
	case err == nil:
		out := make(gen.Invites, len(invites))
		for i, inv := range invites {
			out[i] = inviteToAPI(inv)
		}
		return gen.ListInvites200JSONResponse(out), nil
	case errors.Is(err, service.ErrNotOwner):
		return gen.ListInvites403JSONResponse{NotHouseholdOwnerJSONResponse: notOwner(ctx)}, nil
	}
	return nil, err
}

func (h *Handler) CreateInvite(ctx context.Context, req gen.CreateInviteRequestObject) (gen.CreateInviteResponseObject, error) {
	var body gen.CreateInviteRequest
	if req.Body != nil {
		body = *req.Body
	}
	invite, err := h.membership.Invite(ctx, body.Name, body.Email, body.Password)
	var tooMany *service.TooManyError
	switch {
	case err == nil:
		return gen.CreateInvite201JSONResponse(inviteToAPI(invite)), nil
	case errors.Is(err, service.ErrNotOwner):
		return gen.CreateInvite403JSONResponse{NotHouseholdOwnerJSONResponse: notOwner(ctx)}, nil
	case errors.Is(err, service.ErrWrongPassword):
		return gen.CreateInvite422JSONResponse(refuse(ctx, wrongPassword())), nil
	case errors.Is(err, service.ErrInvalidName):
		return gen.CreateInvite422JSONResponse(refuse(ctx, refusal{
			status: http.StatusUnprocessableEntity, code: codeInvalidName, field: "/name", id: i18n.ErrorInvalidNameBlank,
		})), nil
	case errors.Is(err, service.ErrNameTooLong):
		return gen.CreateInvite422JSONResponse(refuse(ctx, refusal{
			status: http.StatusUnprocessableEntity, code: codeInvalidName, field: "/name", id: i18n.ErrorInvalidNameTooLong,
		})), nil
	case errors.Is(err, service.ErrNameUnusable):
		return gen.CreateInvite422JSONResponse(refuse(ctx, refusal{
			status: http.StatusUnprocessableEntity, code: codeInvalidName, field: "/name", id: i18n.ErrorInvalidNameCharacters,
		})), nil
	case errors.Is(err, service.ErrInvalidEmail):
		return gen.CreateInvite422JSONResponse(refuse(ctx, refusal{
			status: http.StatusUnprocessableEntity, code: codeInvalidEmail, field: "/email", id: i18n.ErrorInvalidEmailShape,
		})), nil
	case errors.Is(err, service.ErrAlreadyInvited):
		return gen.CreateInvite409JSONResponse(refuse(ctx, refusal{status: http.StatusConflict, code: codeAlreadyInvited, id: i18n.ErrorAlreadyInvited})), nil
	case errors.Is(err, service.ErrHouseholdFull):
		return gen.CreateInvite409JSONResponse(refuse(ctx, refusal{status: http.StatusConflict, code: codeHouseholdFull, id: i18n.ErrorHouseholdFull})), nil
	case errors.As(err, &tooMany):
		return gen.CreateInvite429JSONResponse{InviteMailLimitedOrAttemptsJSONResponse: inviteMailTooManyOrAttempts(ctx, tooMany)}, nil
	case errors.Is(err, service.ErrInviteUnavailable), errors.Is(err, service.ErrMembersBusy):
		return gen.CreateInvite503JSONResponse{InviteUnavailableJSONResponse: inviteUnavailable(ctx, err)}, nil
	}
	return nil, err
}

func (h *Handler) ResendInvite(ctx context.Context, req gen.ResendInviteRequestObject) (gen.ResendInviteResponseObject, error) {
	invite, err := h.membership.Resend(ctx, req.InviteId)
	var tooMany *service.TooManyError
	switch {
	case err == nil:
		return gen.ResendInvite200JSONResponse(inviteToAPI(invite)), nil
	case errors.Is(err, service.ErrNotOwner):
		return gen.ResendInvite403JSONResponse{NotHouseholdOwnerJSONResponse: notOwner(ctx)}, nil
	case errors.Is(err, service.ErrInviteNotFound):
		return gen.ResendInvite404JSONResponse{InviteNotFoundJSONResponse: inviteNotFound(ctx)}, nil
	case errors.As(err, &tooMany):
		return gen.ResendInvite429JSONResponse{InviteMailLimitedJSONResponse: inviteMailTooMany(ctx, tooMany)}, nil
	case errors.Is(err, service.ErrInviteUnavailable):
		return gen.ResendInvite503JSONResponse{InviteUnavailableJSONResponse: inviteUnavailable(ctx, err)}, nil
	}
	return nil, err
}

func (h *Handler) WithdrawInvite(ctx context.Context, req gen.WithdrawInviteRequestObject) (gen.WithdrawInviteResponseObject, error) {
	err := h.membership.Withdraw(ctx, req.InviteId)
	switch {
	case err == nil:
		return gen.WithdrawInvite204Response{}, nil
	case errors.Is(err, service.ErrNotOwner):
		return gen.WithdrawInvite403JSONResponse{NotHouseholdOwnerJSONResponse: notOwner(ctx)}, nil
	case errors.Is(err, service.ErrInviteNotFound):
		return gen.WithdrawInvite404JSONResponse{InviteNotFoundJSONResponse: inviteNotFound(ctx)}, nil
	}
	return nil, err
}

func (h *Handler) AcceptInvite(ctx context.Context, req gen.AcceptInviteRequestObject) (gen.AcceptInviteResponseObject, error) {
	var body gen.AcceptInviteRequest
	if req.Body != nil {
		body = *req.Body
	}
	signedIn, err := h.membership.Accept(ctx, body.Token, body.Password, i18n.Language(ctx).String(), signupClient(ctx))
	var tooMany *service.TooManyError
	switch {
	case err == nil:
		observability.WithHouseholdID(ctx, signedIn.Me.Household.ID.String())
		cookie := h.cookies.Issue(signedIn.Token)
		return gen.AcceptInvite201JSONResponse{Body: meToAPI(signedIn.Me), Headers: gen.AcceptInvite201ResponseHeaders{SetCookie: &cookie}}, nil
	case errors.Is(err, service.ErrInviteSignedIn):
		return gen.AcceptInvite409JSONResponse(refuse(ctx, refusal{status: http.StatusConflict, code: codeInviteAlreadySignedIn, id: i18n.ErrorInviteSignedIn})), nil
	case errors.Is(err, service.ErrInviteLink):
		return gen.AcceptInvite410JSONResponse(refuse(ctx, refusal{status: http.StatusGone, code: codeInviteLinkUnusable, id: i18n.ErrorInviteLink})), nil
	case errors.Is(err, service.ErrPasswordTooShort):
		return gen.AcceptInvite422JSONResponse(refuse(ctx, refusal{
			status: http.StatusUnprocessableEntity, code: codePasswordTooShort, field: "/password", id: i18n.ErrorPasswordTooShort,
		})), nil
	case errors.Is(err, service.ErrPasswordTooLong):
		r, _ := signupRefusal(err)
		return gen.AcceptInvite400JSONResponse(refuse(ctx, r)), nil
	case errors.As(err, &tooMany):
		return gen.AcceptInvite429JSONResponse{TooManyRequestsJSONResponse: confirmationTooMany(ctx, tooMany)}, nil
	case errors.Is(err, service.ErrMembersBusy):
		return gen.AcceptInvite503JSONResponse{MembersBusyJSONResponse: gen.MembersBusyJSONResponse(membersBusy(ctx))}, nil
	}
	return nil, err
}

func (h *Handler) RemoveMember(ctx context.Context, req gen.RemoveMemberRequestObject) (gen.RemoveMemberResponseObject, error) {
	err := h.membership.RemoveMember(ctx, req.MemberId)
	switch {
	case err == nil:
		return gen.RemoveMember204Response{}, nil
	case errors.Is(err, service.ErrNotOwner):
		return gen.RemoveMember403JSONResponse{NotHouseholdOwnerJSONResponse: notOwner(ctx)}, nil
	case errors.Is(err, service.ErrMemberNotFound):
		return gen.RemoveMember404JSONResponse(refuse(ctx, refusal{status: http.StatusNotFound, code: codeMemberNotFound, id: i18n.ErrorMemberNotFound})), nil
	case errors.Is(err, service.ErrOwnerCannotBeRemoved):
		return gen.RemoveMember409JSONResponse(refuse(ctx, refusal{
			status: http.StatusConflict, code: codeOwnerCannotBeRemoved, id: i18n.ErrorOwnerCannotBeRemoved,
		})), nil
	case errors.Is(err, service.ErrTasksBusy):
		return gen.RemoveMember503JSONResponse{TasksBusyJSONResponse: gen.TasksBusyJSONResponse(refuse(ctx, refusal{
			status: http.StatusServiceUnavailable, code: codeUnavailable, id: i18n.ErrorTasksBusy,
		}))}, nil
	}
	return nil, err
}

// inviteToAPI is a waiting invite as its owner sees it: nothing about
// whether the address has an account.
func inviteToAPI(inv store.Invite) gen.Invite {
	return gen.Invite{Id: inv.ID, Name: inv.Name, Email: inv.Email, ExpiresAt: inv.ExpiresAt}
}
