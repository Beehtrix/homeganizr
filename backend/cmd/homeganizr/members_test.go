package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/config"
	"github.com/homeganizr/homeganizr/backend/internal/events"
	"github.com/homeganizr/homeganizr/backend/internal/mail"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/service"
	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/store/postgres"
)

// Invite tests still advance a fake application clock, but start it at
// database time because the claim's expiry check uses the database clock.
func (s appStack) alignInviteClock(t *testing.T) {
	t.Helper()
	var now time.Time
	require.NoError(t, s.superuser.QueryRow(t.Context(), "SELECT clock_timestamp()").Scan(&now))
	s.clock.set(now.UTC().Truncate(time.Second))
}

func newInviteAppStack(t *testing.T, cfg config.Config) appStack {
	t.Helper()
	s := newAppStack(t, cfg)
	s.alignInviteClock(t)
	return s
}

// membersAPI calls the member and invite operations as one signed-in member.
type membersAPI struct {
	s      appStack
	cookie *http.Cookie
}

func (a membersAPI) do(t *testing.T, method, target, body string, headers ...string) *httptest.ResponseRecorder {
	t.Helper()
	return a.s.call(t, method, target, body, append([]string{"Cookie", cookieHeader(a.cookie)}, headers...)...)
}

func inviteBody(t *testing.T, name, email string) string {
	t.Helper()
	b, err := json.Marshal(map[string]string{"name": name, "email": email, "password": testPassword})
	require.NoError(t, err)
	return string(b)
}

// invite invites name at email and returns the invite the API answers.
func (a membersAPI) invite(t *testing.T, name, email string) gen.Invite {
	t.Helper()
	rec := a.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, name, email))
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	var inv gen.Invite
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &inv), rec.Body.String())
	return inv
}

func (a membersAPI) invites(t *testing.T) gen.Invites {
	t.Helper()
	rec := a.do(t, http.MethodGet, "/api/v1/invites", "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var out gen.Invites
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out), rec.Body.String())
	return out
}

func (a membersAPI) members(t *testing.T) gen.Members {
	t.Helper()
	rec := a.do(t, http.MethodGet, "/api/v1/members", "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var out gen.Members
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out), rec.Body.String())
	return out
}

// inviteToken is the token of an invite email's link, which keeps it in the
// fragment of the public web origin.
func inviteToken(t *testing.T, m mail.Message) string {
	t.Helper()
	token, ok := strings.CutPrefix(m.Link, "https://web.example.test/join#token=")
	require.True(t, ok, "the link is the join page of the public origin: %q", m.Link)
	require.Len(t, token, 43)
	return token
}

const acceptInvitePath = "/api/v1/invite-acceptances"

// join accepts the invite of token with the password, and returns the new
// member's cookie and Me.
func (s appStack) join(t *testing.T, token, password string, headers ...string) (*http.Cookie, gen.Me) {
	t.Helper()
	rec := s.call(t, http.MethodPost, acceptInvitePath, confirmBody(t, token, password), headers...)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	c := sessionCookie(rec)
	require.NotNil(t, c)
	return c, decodeMe(t, rec)
}

// inviteMember invites email into the household of owner and joins through
// the emailed link, returning the new member's cookie and Me.
func (s appStack) inviteMember(t *testing.T, owner membersAPI, name, email string) (*http.Cookie, gen.Me) {
	t.Helper()
	owner.invite(t, name, email)
	return s.join(t, inviteToken(t, s.mailbox.receive(t)), testPassword)
}

func noMail(t *testing.T, m capturedMail) {
	t.Helper()
	select {
	case got := <-m:
		t.Fatalf("unexpected email with subject %q", got.Subject)
	case <-time.After(200 * time.Millisecond):
	}
}

// From the invite to the first sign-in of the new member, through the app as
// serve wires it.
func TestInviteFromSendingToJoining(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	owner := membersAPI{s, s.createHousehold(t, "ada@example.com", "fr")}

	inv := owner.invite(t, "  Kim <b>  ", "  Kim@Example.com ")
	assert.Equal(t, "Kim <b>", inv.Name)
	assert.Equal(t, "kim@example.com", inv.Email)
	assert.Equal(t, s.clock.Now().Add(7*24*time.Hour), inv.ExpiresAt.UTC())
	assert.Equal(t, gen.Invites{inv}, owner.invites(t))

	m := s.mailbox.receive(t)
	assert.Equal(t, "kim@example.com", m.To)
	assert.NotEmpty(t, m.Subject)
	// No text the owner typed: the owner is named by their sign-in address,
	// Kim by no name at all.
	assert.NotContains(t, m.Text, "Kim")
	assert.NotContains(t, m.Text, "Ada")
	assert.NotContains(t, m.Subject, "Ada")
	assert.Contains(t, m.Text, "ada@example.com")
	assert.Contains(t, m.Text, "7")
	token := inviteToken(t, m)
	assert.NotContains(t, m.Text, "Hello", "in the inviter's language, French")

	// Stored: only the hash of the token.
	var stored []byte
	require.NoError(t, s.superuser.QueryRow(t.Context(), "SELECT token_hash FROM invites").Scan(&stored))
	assert.Len(t, stored, 32)
	assert.NotContains(t, string(stored), token)

	// A short password is refused and the link still works.
	requireRefusal(t, s.call(t, http.MethodPost, acceptInvitePath, confirmBody(t, token, "short")), http.StatusUnprocessableEntity, "password_too_short")

	cookie, me := s.join(t, token, testPassword, "Accept-Language", "es")
	assert.Equal(t, "Kim <b>", me.Member.Name)
	assert.Equal(t, "kim@example.com", me.Member.Email)
	assert.Equal(t, gen.MemberColour("yellow"), me.Member.Colour, "the first colour after the owner's")
	assert.Equal(t, gen.Language("es"), me.Member.Language, "the language of the browser that joined")
	assert.False(t, me.Member.Owner)
	assert.Equal(t, decodeMe(t, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(owner.cookie))).Household, me.Household)
	assert.Equal(t, me, decodeMe(t, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(cookie))))

	// The invite is used up: gone from the list, its link refused.
	assert.Empty(t, owner.invites(t))
	assert.Len(t, owner.members(t), 2)
	requireRefusal(t, s.call(t, http.MethodPost, acceptInvitePath, confirmBody(t, token, testPassword)), http.StatusGone, "invite_link_unusable")

	// They sign in with the invite's address and their password.
	rec := s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "KIM@example.com", testPassword))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())

	// The new member is not the owner.
	kim := membersAPI{s, cookie}
	requireRefusal(t, kim.do(t, http.MethodGet, "/api/v1/invites", ""), http.StatusForbidden, "not_household_owner")

	// Logged with ids only.
	for _, msg := range []string{"member invited", "member joined"} {
		lines := s.logs.Find(msg)
		require.Len(t, lines, 1, msg)
		assert.Equal(t, "INFO", lines[0].Level)
		assert.NotEmpty(t, lines[0].Str(observability.KeyHouseholdID))
	}
	assert.NotEmpty(t, s.logs.Find("member invited")[0].Str(observability.KeyInviteID))
	text := s.logs.Text()
	for _, secret := range []string{"Kim <b>", "kim@example.com", token, cookie.Value} {
		assert.NotContains(t, text, secret)
	}
}

// Inviting an address that already has an account answers exactly as for a
// free one; the email it gets has no link, and nothing can be joined with it.
func TestInvitingAnAddressWithAnAccountLooksTheSame(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	owner := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	s.createHousehold(t, "taken@example.com", "en")

	free := owner.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, "Free", "free@example.com"))
	taken := owner.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, "Taken", "taken@example.com"))
	require.Equal(t, http.StatusCreated, free.Code)
	require.Equal(t, free.Code, taken.Code)
	free.Header().Del("X-Request-Id")
	taken.Header().Del("X-Request-Id")
	assert.Equal(t, free.Header(), taken.Header())
	assert.Len(t, owner.invites(t), 2, "both are waiting, the same way")

	byTo := map[string]mail.Message{}
	for range 2 {
		m := s.mailbox.receive(t)
		byTo[m.To] = m
	}
	inviteToken(t, byTo["free@example.com"])
	used := byTo["taken@example.com"]
	assert.Empty(t, used.Link, "no link to an address that has an account")
	assert.Empty(t, used.LinkText)
	assert.NotEmpty(t, used.Text)

	// Sending again still sends no link.
	s.clock.Advance(time.Minute)
	var takenID string
	for _, inv := range owner.invites(t) {
		if inv.Email == "taken@example.com" {
			takenID = inv.Id.String()
		}
	}
	rec := owner.do(t, http.MethodPost, "/api/v1/invites/"+takenID+"/resend", "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Empty(t, s.mailbox.receive(t).Link)
}

// An address that got an account after it was invited can no longer join.
func TestAnInviteWhoseAddressGotAnAccountIsRefused(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	owner := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	owner.invite(t, "Kim", "kim@example.com")
	token := inviteToken(t, s.mailbox.receive(t))
	s.createHousehold(t, "kim@example.com", "en")

	requireRefusal(t, s.call(t, http.MethodPost, acceptInvitePath, confirmBody(t, token, testPassword)), http.StatusGone, "invite_link_unusable")
	assert.Len(t, owner.members(t), 1)
	assert.Len(t, owner.invites(t), 1, "the invite is still there")
}

// Every unusable link gets one answer.
func TestUnusableInviteLinksGetOneAnswer(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	owner := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}

	withdrawn := owner.invite(t, "W", "w@example.com")
	withdrawnToken := inviteToken(t, s.mailbox.receive(t))

	expiring := owner.invite(t, "E", "e@example.com")
	expiredToken := inviteToken(t, s.mailbox.receive(t))
	resent := owner.invite(t, "R", "r@example.com")
	oldToken := inviteToken(t, s.mailbox.receive(t))
	s.clock.Advance(7*24*time.Hour + time.Minute)
	require.Len(t, owner.invites(t), 3, "expired invites are still waiting")
	require.Equal(t, http.StatusNoContent, owner.do(t, http.MethodDelete, "/api/v1/invites/"+withdrawn.Id.String(), "").Code)
	require.True(t, s.clock.Now().After(resent.ExpiresAt))
	rec := owner.do(t, http.MethodPost, "/api/v1/invites/"+resent.Id.String()+"/resend", "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var renewed gen.Invite
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &renewed))
	assert.Equal(t, s.clock.Now().Add(7*24*time.Hour), renewed.ExpiresAt.UTC(), "seven more days")
	newToken := inviteToken(t, s.mailbox.receive(t))

	var first gen.Error
	for name, token := range map[string]string{
		"unknown": strings.Repeat("A", 43), "garbled": "!!", "withdrawn": withdrawnToken,
		"replaced": oldToken, "expired": expiredToken,
	} {
		e := requireRefusal(t, s.call(t, http.MethodPost, acceptInvitePath, confirmBody(t, token, testPassword)), http.StatusGone, "invite_link_unusable")
		if first.Code == "" {
			first = e
		}
		assert.Equal(t, first, e, name)
	}
	assert.Len(t, owner.invites(t), 2, "an expired invite stays until it is sent again or withdrawn")
	assert.Equal(t, expiring.Id, owner.invites(t)[0].Id)

	// Both a renewed link and a new invitation to the withdrawn address work.
	s.join(t, newToken, testPassword)
	replacement := owner.invite(t, "W again", "w@example.com")
	assert.NotEqual(t, withdrawn.Id, replacement.Id)
	s.join(t, inviteToken(t, s.mailbox.receive(t)), testPassword)
	var marked bool
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT deleted_at > expires_at AND deleted_by IS NOT NULL
		FROM invites WHERE id = $1`, withdrawn.Id).Scan(&marked))
	assert.True(t, marked, "an expired withdrawal stays marked")
}

// A browser that is signed in cannot join: its session and the link stay
// as they were.
func TestJoiningWhileSignedInIsRefused(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	owner := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	owner.invite(t, "Kim", "kim@example.com")
	token := inviteToken(t, s.mailbox.receive(t))

	rec := s.call(t, http.MethodPost, acceptInvitePath, confirmBody(t, token, testPassword), "Cookie", cookieHeader(owner.cookie))
	requireRefusal(t, rec, http.StatusConflict, "invite_already_signed_in")
	assert.Empty(t, rec.Header().Values("Set-Cookie"))
	assert.Equal(t, http.StatusOK, owner.do(t, http.MethodGet, "/api/v1/me", "").Code, "still signed in")

	// From another site: refused before anything.
	requireRefusal(t, s.call(t, http.MethodPost, acceptInvitePath, confirmBody(t, token, testPassword), "Origin", "https://elsewhere.example"),
		http.StatusForbidden, "cross_origin")

	s.join(t, token, testPassword)
}

// Only the owner manages members and invites; another household's ids are
// unknown ones.
func TestMembersAndInvitesBelongToTheOwner(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	adaMe := decodeMe(t, ada.do(t, http.MethodGet, "/api/v1/me", ""))
	kimCookie, kimMe := s.inviteMember(t, ada, "Kim", "kim@example.com")
	kim := membersAPI{s, kimCookie}
	inv := ada.invite(t, "Lou", "lou@example.com")
	s.mailbox.receive(t)

	bea := membersAPI{s, s.createHousehold(t, "bea@example.com", "en")}
	beaInv := bea.invite(t, "Zed", "zed@example.com")
	s.mailbox.receive(t)

	// A member who is not the owner: 403.
	for _, req := range [][3]string{
		{http.MethodGet, "/api/v1/invites", ""},
		{http.MethodPost, "/api/v1/invites", inviteBody(t, "X", "x@example.com")},
		{http.MethodDelete, "/api/v1/invites/" + inv.Id.String(), ""},
		{http.MethodPost, "/api/v1/invites/" + inv.Id.String() + "/resend", ""},
		{http.MethodDelete, "/api/v1/members/" + adaMe.Member.Id.String(), ""},
	} {
		requireRefusal(t, kim.do(t, req[0], req[1], req[2]), http.StatusForbidden, "not_household_owner")
	}

	// Another household's ids: the answer for an id that does not exist.
	for _, path := range []string{"/api/v1/invites/%s", "/api/v1/invites/%s/resend"} {
		method := http.MethodDelete
		if strings.HasSuffix(path, "resend") {
			method = http.MethodPost
		}
		theirs := requireRefusal(t, ada.do(t, method, fmt.Sprintf(path, beaInv.Id), ""), http.StatusNotFound, "invite_not_found")
		none := requireRefusal(t, ada.do(t, method, fmt.Sprintf(path, uuid.New()), ""), http.StatusNotFound, "invite_not_found")
		assert.Equal(t, none, theirs)
	}
	beaMe := decodeMe(t, bea.do(t, http.MethodGet, "/api/v1/me", ""))
	theirs := requireRefusal(t, ada.do(t, http.MethodDelete, "/api/v1/members/"+beaMe.Member.Id.String(), ""), http.StatusNotFound, "member_not_found")
	none := requireRefusal(t, ada.do(t, http.MethodDelete, "/api/v1/members/"+uuid.NewString(), ""), http.StatusNotFound, "member_not_found")
	assert.Equal(t, none, theirs)
	assert.Equal(t, gen.Invites{beaInv}, bea.invites(t), "bea's invite is untouched")
	assert.Equal(t, gen.Invites{inv}, ada.invites(t))

	// The owner cannot remove themselves.
	requireRefusal(t, ada.do(t, http.MethodDelete, "/api/v1/members/"+adaMe.Member.Id.String(), ""), http.StatusConflict, "owner_cannot_be_removed")
	assert.Len(t, ada.members(t), 2)
	assert.Equal(t, kimMe.Household.Id, adaMe.Household.Id)

	// Signed out: nothing.
	for _, req := range [][2]string{
		{http.MethodGet, "/api/v1/invites"}, {http.MethodPost, "/api/v1/invites"},
		{http.MethodDelete, "/api/v1/invites/" + inv.Id.String()}, {http.MethodPost, "/api/v1/invites/" + inv.Id.String() + "/resend"},
		{http.MethodDelete, "/api/v1/members/" + kimMe.Member.Id.String()},
	} {
		assert.Equal(t, http.StatusUnauthorized, s.call(t, req[0], req[1], inviteBody(t, "X", "x@example.com")).Code, req[1])
	}
}

// The ceiling and the duplicate address.
func TestInviteRefusals(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	ada.invite(t, "Kim", "kim@example.com")
	s.mailbox.receive(t)

	requireRefusal(t, ada.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, "Kim again", "KIM@example.com")), http.StatusConflict, "already_invited")
	// An address of the household itself is an address with an account:
	// invited like any other, sent no link.
	ada.invite(t, "Me", "ada@example.com")
	assert.Empty(t, s.mailbox.receive(t).Link)
	requireRefusal(t, ada.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, " ", "x@example.com")), http.StatusUnprocessableEntity, "invalid_name")
	requireRefusal(t, ada.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, "X", "not an address")), http.StatusUnprocessableEntity, "invalid_email")
	// Over-long values are the service's to judge, not the contract's: 422 at
	// the field, not a generic 400. A name of 80 characters with spaces
	// around it is fine; 81 is not; an absurd one is still refused cheaply.
	longEmail := strings.Repeat("a", 250) + "@example.com"
	requireRefusal(t, ada.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, strings.Repeat("n", 81), "x@example.com")), http.StatusUnprocessableEntity, "invalid_name")
	requireRefusal(t, ada.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, "X", longEmail)), http.StatusUnprocessableEntity, "invalid_email")
	requireRefusal(t, ada.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, strings.Repeat("n", 201), "x@example.com")), http.StatusBadRequest, "invalid_request")
	requireRefusal(t, ada.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, "X", strings.Repeat("a", 601)+"@example.com")), http.StatusBadRequest, "invalid_request")
	for i := range 2 {
		ada.invite(t, fmt.Sprintf("P%d", i), fmt.Sprintf("p%d@example.com", i))
		s.mailbox.receive(t)
	}
	requireRefusal(t, ada.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, "Six", "six@example.com")), http.StatusConflict, "household_full")
	noMail(t, s.mailbox)
	assert.Len(t, ada.invites(t), 4)
}

// Concurrent invites never take the household past five people.
func TestTheCeilingHoldsUnderConcurrentInvites(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	first := s.createHousehold(t, "ada@example.com", "en")
	ada := membersAPI{s, first}
	s.inviteMember(t, ada, "Kim", "kim@example.com")

	// Inviting asks for the password again, one try at a time per device: each
	// racer is its own device.
	cookies := append([]*http.Cookie{first}, s.moreDevices(t, "ada@example.com", 5)...)
	codes := make([]int, len(cookies))
	var wg sync.WaitGroup
	for i, c := range cookies {
		wg.Go(func() {
			rec := membersAPI{s, c}.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, fmt.Sprintf("P%d", i), fmt.Sprintf("p%d@example.com", i)))
			codes[i] = rec.Code
			if rec.Code == http.StatusConflict && decodeError(t, rec).Code != "household_full" {
				codes[i] = -1
			}
		})
	}
	wg.Wait()
	created := 0
	for _, c := range codes {
		switch c {
		case http.StatusCreated:
			created++
		case http.StatusConflict:
		default:
			t.Errorf("unexpected answer %d", c)
		}
	}
	assert.Equal(t, 3, created, "the owner, Kim and three invites")
	assert.Equal(t, 3, s.rows(t, "invites"))
	for range created {
		s.mailbox.receive(t)
	}
	noMail(t, s.mailbox)
}

// Concurrent joins and invites never pass the ceiling either: a join takes
// the place of its own invite.
func TestJoiningKeepsTheCeiling(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	tokens := make([]string, 4)
	for i := range tokens {
		ada.invite(t, fmt.Sprintf("P%d", i), fmt.Sprintf("p%d@example.com", i))
		tokens[i] = inviteToken(t, s.mailbox.receive(t))
	}
	var wg sync.WaitGroup
	joined := make([]*httptest.ResponseRecorder, len(tokens))
	for i, token := range tokens {
		wg.Go(func() {
			joined[i] = s.call(t, http.MethodPost, acceptInvitePath, confirmBody(t, token, testPassword))
		})
	}
	late := make([]*httptest.ResponseRecorder, 4)
	for i := range late {
		wg.Go(func() {
			late[i] = ada.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, "Late", "late@example.com"))
		})
	}
	wg.Wait()
	for _, rec := range joined {
		assert.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	}
	// Each join turns an invite into a member: the household was full all
	// along, so every late invite is refused as full, before any limit.
	for _, rec := range late {
		if assert.Equal(t, http.StatusConflict, rec.Code, rec.Body.String()) {
			assert.Equal(t, "household_full", decodeError(t, rec).Code)
		}
	}
	assert.Equal(t, 5, s.rows(t, "members"))
	assert.Zero(t, s.rows(t, "invites"))
	colours := map[gen.MemberColour]bool{}
	for _, m := range ada.members(t) {
		colours[m.Colour] = true
	}
	assert.Len(t, colours, 5, "five distinct colours")
}

func TestInviteExpiresWhileAcceptanceWaitsForMembersLock(t *testing.T) {
	httpCfg := testHTTPConfig()
	httpCfg.RequestTimeout = 5 * time.Second
	s := newInviteAppStack(t, appConfig(httpCfg))
	cookie := s.createHousehold(t, "ada@example.com", "en")
	owner := membersAPI{s, cookie}
	invite := owner.invite(t, "Kim", "kim@example.com")
	token := inviteToken(t, s.mailbox.receive(t))
	ctx := t.Context()

	lock, err := s.superuser.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = lock.Rollback(context.WithoutCancel(ctx)) }()
	_, err = lock.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('homeganizr.members:' || $1::text, 0))`, decodeMe(t, owner.do(t, http.MethodGet, "/api/v1/me", "")).Household.Id.String())
	require.NoError(t, err)
	body := confirmBody(t, token, testPassword)
	answer := make(chan *httptest.ResponseRecorder, 1)
	go func() { answer <- s.call(t, http.MethodPost, acceptInvitePath, body) }()
	require.Eventually(t, func() bool {
		var waiting bool
		require.NoError(t, lock.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
			AND database = (SELECT oid FROM pg_database WHERE datname = current_database()))`).Scan(&waiting))
		return waiting
	}, time.Second, 5*time.Millisecond, "the acceptance reached the members lock")

	// Bring expiry close only after the acceptance is waiting, then keep
	// the advisory lock until the database clock has crossed that expiry.
	var expiry time.Time
	require.NoError(t, s.superuser.QueryRow(ctx, `UPDATE invites SET expires_at = clock_timestamp() + interval '100 milliseconds'
		WHERE id = $1 RETURNING expires_at`, invite.Id).Scan(&expiry))
	require.True(t, s.clock.Now().Before(expiry), "the app clock still sees a live link")
	_, err = lock.Exec(ctx, `SELECT pg_sleep_until($1)`, expiry)
	require.NoError(t, err)
	require.NoError(t, lock.Commit(ctx))

	rec := <-answer
	requireRefusal(t, rec, http.StatusGone, "invite_link_unusable")
	assert.Nil(t, sessionCookie(rec))
	assert.Len(t, owner.members(t), 1)
	assert.Len(t, owner.invites(t), 1)
	assert.Equal(t, 1, s.rows(t, "credentials"))
	assert.Equal(t, 1, s.rows(t, "sessions"))
}

// The room an invite needs is counted in one snapshot: a join that commits
// while the household is being counted (an invite becoming a member) is
// seen whole or not at all, so a full household is never counted as having
// room. Here the count waits on the invites table while a join commits, and
// another request holds the members lock: an invite that wrongly passed the
// first count would spend the household's mail and wait for that lock.
func TestAJoinDuringTheCountLeavesTheHouseholdFull(t *testing.T) {
	httpCfg := testHTTPConfig()
	httpCfg.RequestTimeout = 5 * time.Second // longer than the members lock's wait
	s := newInviteAppStack(t, appConfig(httpCfg))
	cookie := s.createHousehold(t, "ada@example.com", "en")
	ada := membersAPI{s, cookie}
	household := decodeMe(t, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(cookie))).Household.Id
	for i := range 4 {
		ada.invite(t, fmt.Sprintf("P%d", i), fmt.Sprintf("p%d@example.com", i))
		s.mailbox.receive(t)
	}
	ctx := t.Context()
	rollback := func(tx pgx.Tx) { _ = tx.Rollback(context.WithoutCancel(ctx)) }

	busy, err := s.superuser.Begin(ctx)
	require.NoError(t, err)
	defer rollback(busy)
	_, err = busy.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('homeganizr.members:' || $1::text, 0))`, household.String())
	require.NoError(t, err)
	join, err := s.superuser.Begin(ctx)
	require.NoError(t, err)
	defer rollback(join)
	_, err = join.Exec(ctx, `LOCK TABLE invites IN ACCESS EXCLUSIVE MODE`)
	require.NoError(t, err)

	answer := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		answer <- ada.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, "Late", "late@example.com"))
	}()
	require.Eventually(t, func() bool {
		var waiting int
		// From the join's own transaction: the stack's superuser pool has no
		// third connection, and pg_locks shows the live locks anyway.
		require.NoError(t, join.QueryRow(ctx, `SELECT count(*) FROM pg_locks
			WHERE NOT granted AND relation = 'invites'::regclass`).Scan(&waiting))
		return waiting > 0
	}, 5*time.Second, 5*time.Millisecond, "the count waits for the invites table")

	// P0 joins: their invite becomes a member, in one commit.
	_, err = join.Exec(ctx, `DELETE FROM invites WHERE household_id = $1 AND email = 'p0@example.com'`, household)
	require.NoError(t, err)
	_, err = join.Exec(ctx, `INSERT INTO members (id, household_id, name, colour, language)
		VALUES (gen_random_uuid(), $1, 'P0', 'sky', 'en')`, household)
	require.NoError(t, err)
	require.NoError(t, join.Commit(ctx))

	requireRefusal(t, <-answer, http.StatusConflict, "household_full")
	rollback(busy)
	noMail(t, s.mailbox)
	assert.Equal(t, 2, s.rows(t, "members"))
	assert.Equal(t, 3, s.rows(t, "invites"))
}

// The mail limits: one per recipient a minute and twenty a household an hour.
func TestInviteMailIsLimited(t *testing.T) {
	cfg := appConfig(testHTTPConfig())
	cfg.Invites.HouseholdMailLimit = 3
	s := newInviteAppStack(t, cfg)
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	inv := ada.invite(t, "Kim", "kim@example.com")
	s.mailbox.receive(t)

	// Again within the minute: refused, with when to try again.
	rec := ada.do(t, http.MethodPost, "/api/v1/invites/"+inv.Id.String()+"/resend", "")
	require.Equal(t, http.StatusTooManyRequests, rec.Code, rec.Body.String())
	assert.NotEmpty(t, rec.Header().Get("Retry-After"))
	noMail(t, s.mailbox)

	s.clock.Advance(time.Minute)
	require.Equal(t, http.StatusOK, ada.do(t, http.MethodPost, "/api/v1/invites/"+inv.Id.String()+"/resend", "").Code)
	s.mailbox.receive(t)
	ada.invite(t, "Lou", "lou@example.com")
	s.mailbox.receive(t)

	// The household's third email this hour was the last.
	rec = ada.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, "Max", "max@example.com"))
	require.Equal(t, http.StatusTooManyRequests, rec.Code, rec.Body.String())
	assert.NotEmpty(t, rec.Header().Get("Retry-After"))
	assert.Len(t, ada.invites(t), 2, "nothing was created")

	// Another household is not affected, and its invite to the same address
	// within the minute answers the same, without sending a second email.
	bea := membersAPI{s, s.createHousehold(t, "bea@example.com", "en")}
	s.clock.Advance(time.Minute)
	bea.invite(t, "Lou", "lou2@example.com")
	s.mailbox.receive(t)
	cara := membersAPI{s, s.createHousehold(t, "cara@example.com", "en")}
	cara.invite(t, "Lou", "lou2@example.com")
	noMail(t, s.mailbox)
	assert.Len(t, cara.invites(t), 1)
}

// resend sends the invite again and returns the answer's invite.
func (a membersAPI) resend(t *testing.T, id uuid.UUID) gen.Invite {
	t.Helper()
	rec := a.do(t, http.MethodPost, "/api/v1/invites/"+id.String()+"/resend", "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var inv gen.Invite
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &inv), rec.Body.String())
	return inv
}

// A "send again" that the deployment-wide cooldown drops never replaces the
// link already in the person's inbox: another household mailing the same
// address cannot cut an invite off.
func TestADroppedResendKeepsTheLinkSent(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	bea := membersAPI{s, s.createHousehold(t, "bea@example.com", "en")}
	inv := ada.invite(t, "Kim", "kim@example.com")
	first := inviteToken(t, s.mailbox.receive(t))

	// Another household mails Kim, which starts a fresh deployment-wide
	// minute; Ada's own minute is over when she sends again inside it.
	s.clock.Advance(65 * time.Second)
	bea.invite(t, "Kim", "kim@example.com")
	s.mailbox.receive(t)
	s.clock.Advance(5 * time.Second)
	again := ada.resend(t, inv.Id)
	noMail(t, s.mailbox)
	assert.Equal(t, inv.ExpiresAt, again.ExpiresAt, "nothing was renewed")
	assert.Equal(t, gen.Invites{inv}, ada.invites(t))

	// The first link still works.
	_, me := s.join(t, first, testPassword)
	assert.Equal(t, "Kim", me.Member.Name)
	assert.Len(t, ada.members(t), 2)
}

// A first invite whose message the deployment-wide cooldown drops is kept,
// and sending it again later mails a working link.
func TestADroppedFirstInviteCanBeSentAgain(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	bea := membersAPI{s, s.createHousehold(t, "bea@example.com", "en")}
	bea.invite(t, "Kim", "kim@example.com")
	s.mailbox.receive(t)
	inv := ada.invite(t, "Kim", "kim@example.com")
	noMail(t, s.mailbox)
	assert.Equal(t, gen.Invites{inv}, ada.invites(t))

	s.clock.Advance(time.Minute)
	again := ada.resend(t, inv.Id)
	assert.True(t, again.ExpiresAt.After(inv.ExpiresAt), "a new link, lasting from now")
	_, me := s.join(t, inviteToken(t, s.mailbox.receive(t)), testPassword)
	assert.Equal(t, "Kim", me.Member.Name)
}

// An invite refused after its email was counted (here: another request
// holds the household's members lock) gives the count back: the retry the
// 503 asks for goes through instead of waiting out the address's minute, and
// the household's hour is spent only on invites that pass every refusal,
// even when the deployment-wide cooldown then drops the message.
func TestARefusedInviteCostsNoMail(t *testing.T) {
	httpCfg := testHTTPConfig()
	httpCfg.RequestTimeout = 5 * time.Second // longer than the members lock's wait
	cfg := appConfig(httpCfg)
	cfg.Invites.HouseholdMailLimit = 2
	s := newInviteAppStack(t, cfg)
	cookie := s.createHousehold(t, "ada@example.com", "en")
	ada := membersAPI{s, cookie}
	household := decodeMe(t, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(cookie))).Household.Id

	tx, err := s.superuser.Begin(t.Context())
	require.NoError(t, err)
	defer func() { _ = tx.Rollback(context.WithoutCancel(t.Context())) }()
	_, err = tx.Exec(t.Context(), `SELECT pg_advisory_xact_lock(hashtextextended('homeganizr.members:' || $1::text, 0))`, household.String())
	require.NoError(t, err)
	requireRefusal(t, ada.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, "Kim", "kim@example.com")), http.StatusServiceUnavailable, "unavailable")
	require.NoError(t, tx.Rollback(t.Context()))
	noMail(t, s.mailbox)

	ada.invite(t, "Kim", "kim@example.com")
	s.mailbox.receive(t)
	ada.invite(t, "Lou", "lou@example.com")
	s.mailbox.receive(t)
	requireRefusal(t, ada.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, "Max", "max@example.com")), http.StatusTooManyRequests, "too_many_requests")
	noMail(t, s.mailbox)
	assert.Len(t, ada.invites(t), 2)
}

// At the counters' ceiling, a household that may still mail an address (its
// own counters have rows) is answered as usual when the deployment-wide
// counter for the address is gone and no room can be made for a new one: the
// message is not sent, as past the cooldown, and the link already sent keeps
// working. The answer never depends on another household's mail. When room
// can be made (the flow holds rows that count nothing any more), the message
// is sent.
func TestInviteMailAtTheCounterCeiling(t *testing.T) {
	cfg := appConfig(testHTTPConfig())
	cfg.Counters.MaxRows = 50
	s := newInviteAppStack(t, cfg)
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	inv := ada.invite(t, "Kim", "kim@example.com")
	first := inviteToken(t, s.mailbox.receive(t))

	// The deployment-wide counter for Kim's address is gone (swept), and
	// the invites' unprotected rows in the table are at the ceiling, none of
	// them one the app may evict (rows of the previous version have no end
	// of window): each flow of the table has the whole ceiling.
	key := sha256.Sum256([]byte("homeganizr rate limit\x00invite_recipient\x00kim@example.com"))
	tag, err := s.superuser.Exec(t.Context(), `DELETE FROM rate_limits WHERE key = $1`, key[:])
	require.NoError(t, err)
	require.EqualValues(t, 1, tag.RowsAffected())
	_, err = s.superuser.Exec(t.Context(), `INSERT INTO rate_limits (key, namespace, window_start, hits)
		SELECT sha256(convert_to('filler ' || i, 'UTF8')), 'invites', $1, 1 FROM generate_series(1, 50) i`,
		s.clock.Now())
	require.NoError(t, err)

	s.clock.Advance(time.Minute)
	again := ada.resend(t, inv.Id)
	noMail(t, s.mailbox)
	assert.Equal(t, inv.ExpiresAt, again.ExpiresAt)

	// Once the table has room again (joining needs counters of its own),
	// the first link works.
	_, err = s.superuser.Exec(t.Context(), `DELETE FROM rate_limits
		WHERE key IN (SELECT sha256(convert_to('filler ' || i, 'UTF8')) FROM generate_series(1, 50) i)`)
	require.NoError(t, err)
	s.clock.Advance(time.Minute)
	s.join(t, first, testPassword)
}

// At the ceiling, with counters that count nothing any more among the
// flow's rows, an invite's deployment-wide counter is made room for by
// evicting them, and the message is sent.
func TestInviteMailMakesRoomAtTheCounterCeiling(t *testing.T) {
	cfg := appConfig(testHTTPConfig())
	cfg.Counters.MaxRows = 50
	s := newInviteAppStack(t, cfg)
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	_, err := s.superuser.Exec(t.Context(), `INSERT INTO rate_limits (key, namespace, window_start, hits, ends_at)
		SELECT sha256(convert_to('filler ' || i, 'UTF8')), 'invites', $1, 1, $1 FROM generate_series(1, 50) i`,
		s.clock.Now().Add(-time.Hour))
	require.NoError(t, err)

	s.clock.Advance(time.Minute) // the ceiling counts again
	ada.invite(t, "Kim", "kim@example.com")
	inviteToken(t, s.mailbox.receive(t))
	var fillers int
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT count(*) FROM rate_limits WHERE key IN (
		SELECT sha256(convert_to('filler ' || i, 'UTF8')) FROM generate_series(1, 50) i)`).Scan(&fillers))
	assert.Equal(t, 47, fillers, "three fillers made way: every counter the invite lacked, protected or not")
	assert.Equal(t, 48, s.namespaceUnprotectedRows(t, "invites"), "the address's counter took one of the places")
}

// Removing a member ends their sessions and live connections, unassigns
// their tasks and keeps the history.
func TestRemovingAMember(t *testing.T) {
	s := newLiveStack(t, liveConfig())
	s.alignInviteClock(t)
	ada := membersAPI{s.appStack, s.createHousehold(t, "ada@example.com", "en")}
	kimCookie, kimMe := s.inviteMember(t, ada, "Kim", "kim@example.com")
	kimPhone := s.signIn(t, "kim@example.com")
	kim := tasksAPI{s.appStack, kimCookie}

	assigned := kim.create(t, taskBody(t, "Kim's", "noDate", "", map[string]any{"assignee_id": kimMe.Member.Id}))
	done := kim.create(t, taskBody(t, "Done", "noDate", "", nil))
	var doneOcc string
	for _, r := range kim.now(t).AnyTime {
		if r.TaskID == done.ID {
			doneOcc = r.OccurrenceID
		}
	}
	require.Equal(t, http.StatusOK, kim.do(t, http.MethodPost, occurrencePath(doneOcc, "complete"), "").Code)

	adaLive := s.open(t, ada.cookie)
	kimLive := s.open(t, kimCookie)
	kimPhoneLive := s.open(t, kimPhone)

	require.Equal(t, http.StatusNoContent, ada.do(t, http.MethodDelete, "/api/v1/members/"+kimMe.Member.Id.String(), "").Code)

	for _, l := range []*liveClient{kimLive, kimPhoneLive} {
		assert.Equal(t, "session.ended", l.next(t).typ)
		assert.Equal(t, websocket.StatusNormalClosure, l.closedWith(t))
	}
	got := []string{adaLive.next(t).typ, adaLive.next(t).typ}
	assert.ElementsMatch(t, []string{"members.changed", "tasks.changed"}, got)

	for _, c := range []*http.Cookie{kimCookie, kimPhone} {
		assert.Equal(t, http.StatusUnauthorized, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(c)).Code)
	}
	assert.Equal(t, http.StatusUnauthorized, s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "kim@example.com", testPassword)).Code)
	assert.Len(t, ada.members(t), 1)
	var email string
	var retired time.Time
	var erased bool
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT email, retired_at, password_hash IS NULL
		FROM credentials WHERE member_id = $1`, kimMe.Member.Id).Scan(&email, &retired, &erased))
	assert.Equal(t, "kim@example.com", email)
	assert.Equal(t, s.clock.Now(), retired.UTC())
	assert.True(t, erased, "the retired email remains without its verifier")

	adaTasks := tasksAPI{s.appStack, ada.cookie}
	rec := adaTasks.do(t, http.MethodGet, "/api/v1/tasks/"+assigned.ID, "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var task taskView
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &task))
	assert.Nil(t, task.AssigneeID, "the task stays, unassigned")
	var states []string
	rows, err := s.superuser.Query(t.Context(), `SELECT state FROM occurrences WHERE task_id = $1`, done.ID)
	require.NoError(t, err)
	for rows.Next() {
		var st string
		require.NoError(t, rows.Scan(&st))
		states = append(states, st)
	}
	require.NoError(t, rows.Err())
	assert.Contains(t, states, "done", "the history is kept")

	// Removing them again: unknown.
	requireRefusal(t, ada.do(t, http.MethodDelete, "/api/v1/members/"+kimMe.Member.Id.String(), ""), http.StatusNotFound, "member_not_found")

	// Their colour is free again.
	s.clock.Advance(time.Minute)
	ada.invite(t, "Kim", "kim@example.com")
	const newPassword = "a different long password"
	_, again := s.join(t, inviteToken(t, s.mailbox.receive(t)), newPassword)
	assert.Equal(t, gen.MemberColour("yellow"), again.Member.Colour)
	assert.NotEqual(t, kimMe.Member.Id, again.Member.Id)
	assert.Equal(t, http.StatusUnauthorized, s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, email, testPassword)).Code)
	signedIn := s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, email, newPassword))
	require.Equal(t, http.StatusOK, signedIn.Code, signedIn.Body.String())
	assert.Equal(t, again.Member.Id, decodeMe(t, signedIn).Member.Id)

	lines := s.logs.Find("member removed")
	require.Len(t, lines, 1)
	assert.Equal(t, "INFO", lines[0].Level)
	assert.Equal(t, kimMe.Member.Id.String(), lines[0].Str(observability.KeyMemberID))
}

// removalTxs injects faults at the boundary of real scratch transactions.
type removalTxs struct {
	postgres.Beginner
	commit  func(context.Context, pgx.Tx) error
	confirm func(context.Context) error
	begins  int
}

func (f *removalTxs) BeginTx(ctx context.Context, opts pgx.TxOptions) (pgx.Tx, error) {
	f.begins++
	if f.begins > 1 {
		if err := f.confirm(ctx); err != nil {
			return nil, err
		}
		return f.Beginner.BeginTx(ctx, opts)
	}
	tx, err := f.Beginner.BeginTx(ctx, opts)
	if err != nil {
		return nil, err
	}
	return removalTx{Tx: tx, commit: f.commit}, nil
}

type removalTx struct {
	pgx.Tx
	commit func(context.Context, pgx.Tx) error
}

func (f removalTx) Commit(ctx context.Context) error { return f.commit(ctx, f.Tx) }

func TestMemberRemovalCommitOutcomes(t *testing.T) {
	for _, tc := range []struct {
		name             string
		commits          bool
		explicitRollback bool
		checkFails       bool
	}{
		{name: "committed with lost acknowledgement", commits: true},
		{name: "explicit rollback", explicitRollback: true},
		{name: "rollback confirmed by the database"},
		{name: "confirmation unavailable", checkFails: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newLiveStack(t, liveConfig())
			s.alignInviteClock(t)
			ada := membersAPI{s.appStack, s.createHousehold(t, "ada@example.com", "en")}
			adaMe := decodeMe(t, ada.do(t, http.MethodGet, "/api/v1/me", ""))
			kimCookie, kimMe := s.inviteMember(t, ada, "Kim", "kim@example.com")
			adaLive, kimLive := s.open(t, ada.cookie), s.open(t, kimCookie)

			ctx, cancel := context.WithCancel(auth.With(t.Context(), auth.Identity{
				HouseholdID: adaMe.Household.Id, MemberID: adaMe.Member.Id,
			}))
			defer cancel()
			fault := &removalTxs{Beginner: s.pool,
				commit: func(ctx context.Context, tx pgx.Tx) error {
					s.hub.Publish(ctx, events.ToHousehold(adaMe.Household.Id), events.Message{Type: events.TypeRoomsChanged})
					assert.Equal(t, "rooms.changed", adaLive.next(t).typ)
					switch {
					case tc.commits:
						require.NoError(t, tx.Commit(ctx))
						cancel() // The request may be gone with the acknowledgement.
					case tc.explicitRollback:
						_, err := tx.Exec(ctx, `SELECT 1 / 0`)
						require.Error(t, err)
						return tx.Commit(ctx) // PostgreSQL reports ROLLBACK.
					default:
						require.NoError(t, tx.Rollback(ctx))
					}
					return io.ErrUnexpectedEOF
				},
				confirm: func(ctx context.Context) error {
					require.NoError(t, ctx.Err())
					if tc.checkFails {
						return io.ErrClosedPipe
					}
					return nil
				},
			}
			accounts := &service.AccountService{AccountDeps: service.AccountDeps{
				HouseholdTx: postgres.NewTransactor(fault, postgres.WithClock(s.clock.Now)), Members: postgres.NewMemberRepository(), Events: s.hub, Now: s.clock.Now,
			}}
			membership := service.NewMembershipService(accounts, nil, nil, postgres.NewTaskRepository(), nil, s.hub, service.MembershipConfig{})
			err := membership.RemoveMember(ctx, kimMe.Member.Id)
			kim := membersAPI{s.appStack, kimCookie}
			switch {
			case tc.commits:
				require.NoError(t, err)
				assert.Equal(t, "session.ended", kimLive.next(t).typ)
				assert.Equal(t, websocket.StatusNormalClosure, kimLive.closedWith(t))
				assert.Equal(t, "members.changed", adaLive.next(t).typ)
				assert.Equal(t, "tasks.changed", adaLive.next(t).typ)
				assert.Equal(t, http.StatusUnauthorized, kim.do(t, http.MethodGet, "/api/v1/me", "").Code)
			case tc.checkFails:
				require.ErrorIs(t, err, store.ErrCommitOutcomeUnknown)
				assert.Equal(t, noCloseFrame, kimLive.closedWith(t))
				assert.Equal(t, http.StatusOK, kim.do(t, http.MethodGet, "/api/v1/me", "").Code)
				s.open(t, kimCookie)
			default:
				if tc.explicitRollback {
					require.ErrorIs(t, err, pgx.ErrTxCommitRollback)
					assert.NotErrorIs(t, err, store.ErrCommitOutcomeUnknown)
				} else {
					require.ErrorIs(t, err, store.ErrCommitOutcomeUnknown)
				}
				assert.Equal(t, "rooms.changed", kimLive.next(t).typ)
				assert.Equal(t, http.StatusOK, kim.do(t, http.MethodGet, "/api/v1/me", "").Code)
			}
			if tc.explicitRollback {
				assert.Equal(t, 1, fault.begins)
			} else {
				assert.Equal(t, 2, fault.begins)
			}
			s.hub.Publish(t.Context(), events.ToMember(adaMe.Household.Id, adaMe.Member.Id), events.Message{Type: events.TypeRoomsChanged})
			assert.Equal(t, "rooms.changed", adaLive.next(t).typ, "the owner connection stays open")
		})
	}
}

// invites.changed reaches the owner only; members.changed the household.
func TestLiveInviteAndMemberChanges(t *testing.T) {
	s := newLiveStack(t, liveConfig())
	s.alignInviteClock(t)
	ada := membersAPI{s.appStack, s.createHousehold(t, "ada@example.com", "en")}
	kimCookie, _ := s.inviteMember(t, ada, "Kim", "kim@example.com")
	bea := s.createHousehold(t, "bea@example.com", "en")

	adaLive := s.open(t, ada.cookie)
	kimLive := s.open(t, kimCookie)
	beaLive := s.open(t, bea)

	inv := ada.invite(t, "Lou", "lou@example.com")
	inviteToken(t, s.mailbox.receive(t))
	assert.Equal(t, "invites.changed", adaLive.next(t).typ)
	s.clock.Advance(time.Minute)
	require.Equal(t, http.StatusOK, ada.do(t, http.MethodPost, "/api/v1/invites/"+inv.Id.String()+"/resend", "").Code)
	token := inviteToken(t, s.mailbox.receive(t))
	assert.Equal(t, "invites.changed", adaLive.next(t).typ)

	s.join(t, token, testPassword)
	got := []string{adaLive.next(t).typ, adaLive.next(t).typ}
	assert.ElementsMatch(t, []string{"members.changed", "invites.changed"}, got)
	assert.Equal(t, "members.changed", kimLive.next(t).typ, "the household hears of the new member, not of invites")

	other := ada.invite(t, "Max", "max@example.com")
	s.mailbox.receive(t)
	assert.Equal(t, "invites.changed", adaLive.next(t).typ)
	require.Equal(t, http.StatusNoContent, ada.do(t, http.MethodDelete, "/api/v1/invites/"+other.Id.String(), "").Code)
	assert.Equal(t, "invites.changed", adaLive.next(t).typ)

	// Kim and bea heard nothing else: their next message is their own.
	for _, c := range []struct {
		cookie *http.Cookie
		live   *liveClient
	}{{kimCookie, kimLive}, {bea, beaLive}} {
		require.Equal(t, http.StatusOK, s.call(t, http.MethodPatch, "/api/v1/me", `{"language":"fr"}`, "Cookie", cookieHeader(c.cookie)).Code)
		assert.Equal(t, "me.updated", c.live.next(t).typ)
	}
}
