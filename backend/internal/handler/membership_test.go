package handler_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/handler"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/service"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// stubMembership answers every call with what it holds, and keeps what
// Accept was given.
type stubMembership struct {
	invites  []store.Invite
	invite   store.Invite
	signedIn service.SignedIn
	err      error
	language *string
}

func (s stubMembership) ListInvites(context.Context) ([]store.Invite, error) { return s.invites, s.err }
func (s stubMembership) Invite(context.Context, string, string, string) (store.Invite, error) {
	return s.invite, s.err
}
func (s stubMembership) Resend(context.Context, uuid.UUID) (store.Invite, error) {
	return s.invite, s.err
}
func (s stubMembership) Withdraw(context.Context, uuid.UUID) error { return s.err }
func (s stubMembership) Accept(_ context.Context, _, _, language string, _ service.Client) (service.SignedIn, error) {
	if s.language != nil {
		*s.language = language
	}
	return s.signedIn, s.err
}
func (s stubMembership) RemoveMember(context.Context, uuid.UUID) error { return s.err }

type fixedCookies struct{}

func (fixedCookies) Issue(token string) string { return "s=" + token }
func (fixedCookies) Clear() string             { return "s=" }
func (fixedCookies) IssueFor(token string, _ time.Duration) string {
	return "s=" + token
}

func membershipHandler(s stubMembership) *handler.Handler {
	return handler.New(nil, nil, nil, fixedCookies{}).WithMembership(s)
}

// answer is a response as the server writes it: its status and body.
type answer struct {
	status int
	header http.Header
	body   []byte
}

func written(t *testing.T, visit func(http.ResponseWriter) error) answer {
	t.Helper()
	rec := httptest.NewRecorder()
	require.NoError(t, visit(rec))
	return answer{rec.Code, rec.Header(), rec.Body.Bytes()}
}

func (a answer) code(t *testing.T) string {
	t.Helper()
	var e gen.Error
	require.NoError(t, json.Unmarshal(a.body, &e), string(a.body))
	assert.NotEmpty(t, e.Message)
	return e.Code
}

func TestMembershipAnswers(t *testing.T) {
	ctx, _ := logtest.Context(t, t.Context())
	inv := store.Invite{ID: uuid.New(), Name: "Kim", Email: "kim@example.com", ExpiresAt: time.Date(2026, 12, 12, 9, 0, 0, 0, time.UTC)}
	apiInv := gen.Invite{Id: inv.ID, Name: "Kim", Email: "kim@example.com", ExpiresAt: inv.ExpiresAt}
	id := uuid.New()

	calls := map[string]func(t *testing.T, s stubMembership) answer{
		"list": func(t *testing.T, s stubMembership) answer {
			resp, err := membershipHandler(s).ListInvites(ctx, gen.ListInvitesRequestObject{})
			require.NoError(t, err)
			return written(t, resp.VisitListInvitesResponse)
		},
		"create": func(t *testing.T, s stubMembership) answer {
			resp, err := membershipHandler(s).CreateInvite(ctx, gen.CreateInviteRequestObject{Body: &gen.CreateInviteRequest{Name: "Kim", Email: "kim@example.com", Password: "p"}})
			require.NoError(t, err)
			return written(t, resp.VisitCreateInviteResponse)
		},
		"resend": func(t *testing.T, s stubMembership) answer {
			resp, err := membershipHandler(s).ResendInvite(ctx, gen.ResendInviteRequestObject{InviteId: id})
			require.NoError(t, err)
			return written(t, resp.VisitResendInviteResponse)
		},
		"withdraw": func(t *testing.T, s stubMembership) answer {
			resp, err := membershipHandler(s).WithdrawInvite(ctx, gen.WithdrawInviteRequestObject{InviteId: id})
			require.NoError(t, err)
			return written(t, resp.VisitWithdrawInviteResponse)
		},
		"accept": func(t *testing.T, s stubMembership) answer {
			resp, err := membershipHandler(s).AcceptInvite(ctx, gen.AcceptInviteRequestObject{Body: &gen.AcceptInviteRequest{Token: "t", Password: "p"}})
			require.NoError(t, err)
			return written(t, resp.VisitAcceptInviteResponse)
		},
		"remove": func(t *testing.T, s stubMembership) answer {
			resp, err := membershipHandler(s).RemoveMember(ctx, gen.RemoveMemberRequestObject{MemberId: id})
			require.NoError(t, err)
			return written(t, resp.VisitRemoveMemberResponse)
		},
	}

	t.Run("successes", func(t *testing.T) {
		a := calls["list"](t, stubMembership{invites: []store.Invite{inv}})
		assert.Equal(t, http.StatusOK, a.status)
		var list gen.Invites
		require.NoError(t, json.Unmarshal(a.body, &list))
		assert.Equal(t, gen.Invites{apiInv}, list)
		assert.JSONEq(t, `[]`, string(calls["list"](t, stubMembership{}).body), "an empty list is an empty array")

		a = calls["create"](t, stubMembership{invite: inv})
		assert.Equal(t, http.StatusCreated, a.status)
		var got gen.Invite
		require.NoError(t, json.Unmarshal(a.body, &got))
		assert.Equal(t, apiInv, got)
		assert.NotContains(t, string(a.body), "account", "nothing about whether the address has an account")

		assert.Equal(t, http.StatusOK, calls["resend"](t, stubMembership{invite: inv}).status)
		assert.Equal(t, http.StatusNoContent, calls["withdraw"](t, stubMembership{}).status)
		assert.Equal(t, http.StatusNoContent, calls["remove"](t, stubMembership{}).status)

		var lang string
		me := service.Me{Member: store.Member{ID: uuid.New(), Name: "Kim", Colour: "yellow", Language: "fr"}, Email: "kim@example.com",
			Household: store.Household{ID: uuid.New(), TimeZone: "Europe/Paris"}}
		a = calls["accept"](t, stubMembership{signedIn: service.SignedIn{Me: me, Token: "secret"}, language: &lang})
		assert.Equal(t, http.StatusCreated, a.status)
		assert.Equal(t, "s=secret", a.header.Get("Set-Cookie"))
		var gotMe gen.Me
		require.NoError(t, json.Unmarshal(a.body, &gotMe))
		assert.Equal(t, "Kim", gotMe.Member.Name)
		assert.Equal(t, "en", lang, "the request's language, English when it names none")
	})

	tooMany := &service.TooManyError{Limit: service.LimitInvites, RetryAfter: 30 * time.Second}
	for _, c := range []struct {
		call   string
		err    error
		status int
		code   string
	}{
		{"list", service.ErrNotOwner, 403, "not_household_owner"},
		{"create", service.ErrNotOwner, 403, "not_household_owner"},
		{"create", service.ErrInvalidName, 422, "invalid_name"},
		{"create", service.ErrNameUnusable, 422, "invalid_name"},
		{"create", service.ErrNameTooLong, 422, "invalid_name"},
		{"create", service.ErrInvalidEmail, 422, "invalid_email"},
		{"create", service.ErrAlreadyInvited, 409, "already_invited"},
		{"create", service.ErrHouseholdFull, 409, "household_full"},
		{"create", tooMany, 429, "too_many_requests"},
		{"create", service.ErrInviteUnavailable, 503, "unavailable"},
		{"create", service.ErrMembersBusy, 503, "unavailable"},
		{"resend", service.ErrNotOwner, 403, "not_household_owner"},
		{"resend", service.ErrInviteNotFound, 404, "invite_not_found"},
		{"resend", tooMany, 429, "too_many_requests"},
		{"resend", service.ErrInviteUnavailable, 503, "unavailable"},
		{"withdraw", service.ErrNotOwner, 403, "not_household_owner"},
		{"withdraw", service.ErrInviteNotFound, 404, "invite_not_found"},
		{"accept", service.ErrInviteSignedIn, 409, "invite_already_signed_in"},
		{"accept", service.ErrInviteLink, 410, "invite_link_unusable"},
		{"accept", service.ErrPasswordTooShort, 422, "password_too_short"},
		{"accept", service.ErrPasswordTooLong, 400, "invalid_request"},
		{"accept", &service.TooManyError{Limit: service.LimitAcceptInvite, RetryAfter: time.Minute}, 429, "too_many_requests"},
		{"accept", service.ErrMembersBusy, 503, "unavailable"},
		{"remove", service.ErrNotOwner, 403, "not_household_owner"},
		{"remove", service.ErrMemberNotFound, 404, "member_not_found"},
		{"remove", service.ErrOwnerCannotBeRemoved, 409, "owner_cannot_be_removed"},
		{"remove", service.ErrTasksBusy, 503, "unavailable"},
	} {
		t.Run(c.call+" "+c.err.Error(), func(t *testing.T) {
			a := calls[c.call](t, stubMembership{err: c.err})
			assert.Equal(t, c.status, a.status)
			assert.Equal(t, c.code, a.code(t))
			if c.status == http.StatusTooManyRequests {
				assert.NotEmpty(t, a.header.Get("Retry-After"))
			}
			assert.Empty(t, a.header.Values("Set-Cookie"))
		})
	}

	// Each 503 says what was busy: the delivery queue, the people of the
	// household, or its tasks (which a removal waits for).
	for _, c := range []struct {
		call string
		err  error
		msg  i18n.MessageID
	}{
		{"create", service.ErrInviteUnavailable, i18n.ErrorInviteDelivery},
		{"create", service.ErrMembersBusy, i18n.ErrorMembersBusy},
		{"resend", service.ErrInviteUnavailable, i18n.ErrorInviteDelivery},
		{"accept", service.ErrMembersBusy, i18n.ErrorMembersBusy},
		{"remove", service.ErrTasksBusy, i18n.ErrorTasksBusy},
	} {
		t.Run(c.call+" busy message "+c.err.Error(), func(t *testing.T) {
			a := calls[c.call](t, stubMembership{err: c.err})
			var e gen.Error
			require.NoError(t, json.Unmarshal(a.body, &e), string(a.body))
			assert.Equal(t, i18n.Render(i18n.English, c.msg, nil), e.Message)
		})
	}

	t.Run("an unexpected error goes to the pipeline", func(t *testing.T) {
		boom := errors.New("boom")
		h := membershipHandler(stubMembership{err: boom})
		_, err := h.ListInvites(ctx, gen.ListInvitesRequestObject{})
		require.ErrorIs(t, err, boom)
		_, err = h.CreateInvite(ctx, gen.CreateInviteRequestObject{Body: &gen.CreateInviteRequest{}})
		require.ErrorIs(t, err, boom)
		_, err = h.ResendInvite(ctx, gen.ResendInviteRequestObject{})
		require.ErrorIs(t, err, boom)
		_, err = h.WithdrawInvite(ctx, gen.WithdrawInviteRequestObject{})
		require.ErrorIs(t, err, boom)
		_, err = h.AcceptInvite(ctx, gen.AcceptInviteRequestObject{Body: &gen.AcceptInviteRequest{}})
		require.ErrorIs(t, err, boom)
		_, err = h.RemoveMember(ctx, gen.RemoveMemberRequestObject{})
		require.ErrorIs(t, err, boom)
	})
}
