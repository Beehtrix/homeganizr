package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/mail"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
)

const (
	requestResetPath  = "/api/v1/password-reset-requests"
	resetPasswordPath = "/api/v1/password-resets"
	newPassword       = "a brand new long password"
)

func resetRequestBody(t *testing.T, email string) string {
	t.Helper()
	b, err := json.Marshal(map[string]string{"email": email})
	require.NoError(t, err)
	return string(b)
}

// askReset asks for a reset link for email.
func (s appStack) askReset(t *testing.T, email string, headers ...string) *httptest.ResponseRecorder {
	t.Helper()
	return s.call(t, http.MethodPost, requestResetPath, resetRequestBody(t, email), headers...)
}

// askedReset is askReset that must get the one answer: 202, no body, no
// cookie.
func (s appStack) askedReset(t *testing.T, email string, headers ...string) {
	t.Helper()
	acceptedSignup(t, s.askReset(t, email, headers...))
}

// resetToken is the token of a reset email's link, which keeps it in the
// fragment of the public web origin's /reset-password screen.
func resetToken(t *testing.T, m mail.Message) string {
	t.Helper()
	token, ok := strings.CutPrefix(m.Link, "https://web.example.test/reset-password#token=")
	require.True(t, ok, "the link is the reset screen of the public origin: %q", m.Link)
	require.Len(t, token, 43)
	return token
}

func tokenHash(t *testing.T, token string) []byte {
	t.Helper()
	raw, err := base64.RawURLEncoding.DecodeString(token)
	require.NoError(t, err)
	sum := sha256.Sum256(raw)
	return sum[:]
}

// resetPassword submits the token and the new password.
func (s appStack) resetPassword(t *testing.T, token, password string, headers ...string) *httptest.ResponseRecorder {
	t.Helper()
	return s.call(t, http.MethodPost, resetPasswordPath, confirmBody(t, token, password), headers...)
}

// From the email to signing in with the new password: the link works once,
// every other session ends and its windows go to sign-in, the old password
// stops working, and the member's access tokens keep working.
func TestForgottenPasswordFromTheEmailToSigningIn(t *testing.T) {
	s := newLiveStack(t, liveConfig())
	adaCookie := s.createHousehold(t, "ada@example.com", "fr")
	phone := s.signIn(t, "ada@example.com")
	token := agentsAPI{s.appStack, adaCookie}.create(t, `{"name":"Bot","access":"read"}`).Secret
	laptopLive, phoneLive := s.open(t, adaCookie), s.open(t, phone)

	rec := s.askReset(t, "  ADA@example.com ", "Accept-Language", "es")
	acceptedSignup(t, rec)
	m := s.mailbox.receive(t)
	assert.Equal(t, "ada@example.com", m.To)
	assert.Equal(t, "Choisis un nouveau mot de passe pour Homeganizr", m.Subject, "in the member's saved language, not the request's")
	assert.Contains(t, m.Text, "expire dans 1 heure.")
	assert.Equal(t, "Choisis un nouveau mot de passe", m.LinkText)
	link := resetToken(t, m)
	var stored []byte
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT token_hash FROM password_resets`).Scan(&stored))
	assert.Equal(t, tokenHash(t, link), stored, "only the hash is stored")
	s.waitForLog(t, "password reset email sent", 1)
	sent := s.logs.One("password reset email sent")
	assert.Equal(t, "INFO", sent.Level)
	assert.NotEmpty(t, sent.Str(observability.KeyMemberID))

	rec = s.call(t, http.MethodPost, resetPasswordPath, confirmBody(t, link, newPassword), "Sec-Fetch-Site", "same-site")
	requireRefusal(t, rec, http.StatusForbidden, "cross_origin")
	requireRefusal(t, s.resetPassword(t, link, "too short"), http.StatusUnprocessableEntity, "password_too_short")
	assert.Equal(t, 1, s.rows(t, "password_resets"), "a short password leaves the link usable")

	rec = s.resetPassword(t, link, newPassword)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	cookie := sessionCookie(rec)
	require.NotNil(t, cookie)
	me := decodeMe(t, rec)
	assert.Equal(t, sent.Str(observability.KeyMemberID), me.Member.Id.String())

	for _, l := range []*liveClient{laptopLive, phoneLive} {
		assert.Equal(t, "session.ended", l.next(t).typ, "every other window goes to sign-in")
	}
	for _, c := range []*http.Cookie{adaCookie, phone} {
		assert.Equal(t, http.StatusUnauthorized, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(c)).Code)
	}
	assert.Equal(t, http.StatusOK, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(cookie)).Code)
	assert.Equal(t, 1, s.rows(t, "sessions"), "only this device is signed in")

	requireRefusal(t, s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", testPassword)),
		http.StatusUnauthorized, "invalid_credentials")
	assert.Equal(t, http.StatusOK, s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", newPassword)).Code)

	requireRefusal(t, s.resetPassword(t, link, "another long password"), http.StatusGone, "password_reset_link_unusable")
	assert.Equal(t, http.StatusOK, s.rawMCP(t, "Authorization", "Bearer "+token).Code, "the access token still works")

	line := s.logs.One("password reset")
	assert.Equal(t, "INFO", line.Level)
	assert.Equal(t, me.Member.Id.String(), line.Str(observability.KeyMemberID))
	text := s.logs.Text()
	for _, secret := range []string{link, newPassword, "ada@example.com", "ADA@example.com"} {
		assert.NotContains(t, text, secret)
	}
}

// The request does the same work and gives the same answer for a member, an
// unknown address, a removed member and an address with only a waiting
// invite; only the member is sent anything, and only the member's link is
// stored.
func TestAskingForAResetLooksTheSameWhateverTheEmail(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	owner := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	_, kim := s.inviteMember(t, owner, "Kim", "kim@example.com")
	require.Equal(t, http.StatusNoContent, owner.do(t, http.MethodDelete, "/api/v1/members/"+kim.Member.Id.String(), "").Code)
	s.clock.Advance(time.Minute)
	owner.invite(t, "Lee", "lee@example.com")
	s.mailbox.receive(t)
	throttles := s.rows(t, "sign_in_throttles")

	// The network address's counter exists from here on, so that every
	// request below counts the same rows.
	s.askedReset(t, "warm-up@example.com")
	type answer struct {
		status  int
		body    string
		headers http.Header
		counted int
	}
	var answers []answer
	for _, email := range []string{"nobody@example.com", "ada@example.com", "kim@example.com", "lee@example.com"} {
		before := s.rows(t, "rate_limits")
		rec := s.askReset(t, email)
		h := rec.Header().Clone()
		h.Del("Date")
		h.Del("X-Request-Id")
		answers = append(answers, answer{rec.Code, rec.Body.String(), h, s.rows(t, "rate_limits") - before})
	}
	for _, a := range answers[1:] {
		assert.Equal(t, answers[0], a, "the same answer, and the same counters, whatever the email")
	}
	assert.Equal(t, http.StatusAccepted, answers[0].status)

	m := s.mailbox.receive(t)
	assert.Equal(t, "ada@example.com", m.To)
	noMail(t, s.mailbox)
	assert.Equal(t, 1, s.rows(t, "password_resets"))
	var member string
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT member_id::text FROM password_resets`).Scan(&member))
	assert.NotEqual(t, kim.Member.Id.String(), member)
	assert.Equal(t, throttles, s.rows(t, "sign_in_throttles"), "asking is not a sign-in try")
	assert.Len(t, s.logs.Find("password reset email sent"), 1)
	assert.Empty(t, s.logs.Find("password reset delivery failed"))
	text := s.logs.Text()
	for _, email := range []string{"nobody@example.com", "ada@example.com", "kim@example.com", "lee@example.com"} {
		assert.NotContains(t, text, email)
	}
}

// An address with no shape of an email is refused before anything is
// counted.
func TestAskingForAResetChecksTheEmailsShape(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	for _, email := range []string{"not an email", "@example.com", "ada@", "ada\u200b@example.com"} {
		requireRefusal(t, s.askReset(t, email), http.StatusUnprocessableEntity, "invalid_email")
	}
	requireRefusal(t, s.call(t, http.MethodPost, requestResetPath, `{"email":""}`), http.StatusBadRequest, "invalid_request")
	assert.Zero(t, s.rows(t, "rate_limits"))
}

// One address is sent at most one email a minute and RecipientLimit an
// hour; past either nothing is sent and the answer is the same.
func TestResetMailIsLimitedPerRecipient(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	s.createHousehold(t, "ada@example.com", "en")
	from := func(i int) string { return fmt.Sprintf("198.51.100.%d", i) }

	s.askedReset(t, "ada@example.com", "X-Forwarded-For", from(1))
	s.mailbox.receive(t)
	s.askedReset(t, "ada@example.com", "X-Forwarded-For", from(2))
	noMail(t, s.mailbox)
	for i := 3; i < 7; i++ {
		s.clock.Advance(time.Minute)
		s.askedReset(t, "ada@example.com", "X-Forwarded-For", from(i))
		s.mailbox.receive(t)
	}
	s.clock.Advance(time.Minute)
	s.askedReset(t, "ada@example.com", "X-Forwarded-For", from(7))
	noMail(t, s.mailbox)
	s.clock.Advance(time.Hour)
	s.askedReset(t, "ada@example.com", "X-Forwarded-For", from(8))
	s.mailbox.receive(t)
}

// One network address may ask five times an hour and one IPv6 /48 the
// configured number of times; past that the answer is 429, whatever the
// email.
func TestResetRequestsAreLimitedPerNetwork(t *testing.T) {
	cfg := proxiedConfig()
	cfg.PasswordResets.RequestNetworkLimit = 3
	s := newAppStack(t, cfg)
	s.createHousehold(t, "ada@example.com", "en")

	for i := range 5 {
		s.askedReset(t, fmt.Sprintf("someone-%d@example.com", i), "X-Forwarded-For", "203.0.113.5")
	}
	var bodies []string
	for _, email := range []string{"ada@example.com", "nobody@example.com"} {
		rec := s.askReset(t, email, "X-Forwarded-For", "203.0.113.5")
		e := requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_requests")
		assert.Equal(t, "Too many tries. Wait a little and try again.", e.Message)
		assert.NotEmpty(t, rec.Header().Get("Retry-After"))
		bodies = append(bodies, rec.Body.String())
	}
	assert.Equal(t, bodies[0], bodies[1], "the refusal does not depend on the email")
	noMail(t, s.mailbox)

	for i := range 3 {
		s.askedReset(t, "nobody@example.com", "X-Forwarded-For", fmt.Sprintf("2001:db8:5:%d::1", i))
	}
	requireRefusal(t, s.askReset(t, "ada@example.com", "X-Forwarded-For", "2001:db8:5:9::1"), http.StatusTooManyRequests, "too_many_requests")
}

// flakySender sends to a mailbox, or fails while failing is set, as a mail
// server that refuses the message.
type flakySender struct {
	mailbox capturedMail
	failing *atomic.Bool
}

var errMailRefused = errors.New("the mail server refused the message")

func (f flakySender) Send(ctx context.Context, m mail.Message) error {
	if f.failing.Load() {
		return errMailRefused
	}
	return f.mailbox.Send(ctx, m)
}

// A newer link replaces the earlier ones only once the mail server has
// accepted it: a failed send keeps the earlier link working, and its own
// link is not kept.
func TestANewerLinkReplacesTheEarlierOnlyOnceSent(t *testing.T) {
	mailbox := make(capturedMail, 16)
	failing := &atomic.Bool{}
	s := newAppStackSending(t, appConfig(testHTTPConfig()), cheapHashing, mailbox, flakySender{mailbox, failing})
	s.createHousehold(t, "ada@example.com", "en")

	s.askedReset(t, "ada@example.com")
	first := resetToken(t, mailbox.receive(t))
	s.waitForLog(t, "password reset email sent", 1)

	failing.Store(true)
	s.clock.Advance(time.Minute)
	s.askedReset(t, "ada@example.com")
	s.waitForLog(t, "password reset delivery failed", 1)
	assert.Equal(t, "ERROR", s.logs.One("password reset delivery failed").Level)
	assert.Equal(t, [][]byte{tokenHash(t, first)}, s.resetLinks(t), "the unsent link is gone, the earlier one stays")

	failing.Store(false)
	s.clock.Advance(time.Minute)
	s.askedReset(t, "ada@example.com")
	second := resetToken(t, mailbox.receive(t))
	s.waitForLog(t, "password reset email sent", 2)
	requireRefusal(t, s.resetPassword(t, first, newPassword), http.StatusGone, "password_reset_link_unusable")

	failing.Store(true)
	s.clock.Advance(time.Minute)
	s.askedReset(t, "ada@example.com")
	s.waitForLog(t, "password reset delivery failed", 2)
	rec := s.resetPassword(t, second, newPassword)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
}

// resetLinks are the hashes of every stored link, in their order of
// creation.
func (s appStack) resetLinks(t *testing.T) [][]byte {
	t.Helper()
	rows, err := s.superuser.Query(t.Context(), `SELECT token_hash FROM password_resets ORDER BY created_at, token_hash`)
	require.NoError(t, err)
	links, err := pgx.CollectRows(rows, pgx.RowTo[[]byte])
	require.NoError(t, err)
	return links
}

// Several links sent for one member each work once; using one uses up the
// others.
func TestUsingOneLinkUsesUpTheOthers(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	s.createHousehold(t, "ada@example.com", "en")
	s.askedReset(t, "ada@example.com")
	first := resetToken(t, s.mailbox.receive(t))
	// The worker is done with the first link (it retires the earlier links
	// once the mail is accepted) before the second is stored.
	s.waitForLog(t, "password reset email sent", 1)
	// The second's worker has not retired the first yet: both are stored.
	_, err := s.superuser.Exec(t.Context(), `INSERT INTO password_resets (token_hash, member_id, household_id, expires_at)
		SELECT sha256('second'::bytea), member_id, household_id, expires_at FROM password_resets`)
	require.NoError(t, err)
	require.Equal(t, http.StatusCreated, s.resetPassword(t, first, newPassword).Code)
	assert.Zero(t, s.rows(t, "password_resets"))
}

// A link runs out by the database's clock, and the sweep removes it.
func TestAResetLinkRunsOut(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	s.createHousehold(t, "ada@example.com", "en")
	s.askedReset(t, "ada@example.com")
	link := resetToken(t, s.mailbox.receive(t))
	_, err := s.superuser.Exec(t.Context(), `UPDATE password_resets SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second'`)
	require.NoError(t, err)
	requireRefusal(t, s.resetPassword(t, link, newPassword), http.StatusGone, "password_reset_link_unusable")
	r, err := s.sweeper.Accounts.Sweep(t.Context())
	require.NoError(t, err)
	assert.Equal(t, int64(1), r.PasswordResets)
	assert.Zero(t, s.rows(t, "password_resets"))
	assert.Equal(t, http.StatusOK, s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", testPassword)).Code)
}

// Every unusable link gets one answer, a malformed one included.
func TestUnusableResetLinksGetOneAnswer(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	unknown := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	var messages []string
	for _, token := range []string{unknown, "not-a-token", strings.Repeat("A", 43)} {
		e := requireRefusal(t, s.resetPassword(t, token, newPassword), http.StatusGone, "password_reset_link_unusable")
		messages = append(messages, e.Message)
	}
	assert.Equal(t, "This link can't be used any more. Ask for a new one.", messages[0])
	for _, m := range messages {
		assert.Equal(t, messages[0], m)
	}
}

// A browser already signed in is refused, and the session and the link stay
// as they were.
func TestResettingWhileSignedInChangesNothing(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	cookie := s.createHousehold(t, "ada@example.com", "en")
	s.askedReset(t, "ada@example.com")
	link := resetToken(t, s.mailbox.receive(t))

	requireRefusal(t, s.resetPassword(t, link, newPassword, "Cookie", cookieHeader(cookie)), http.StatusConflict, "password_reset_already_signed_in")
	assert.Equal(t, http.StatusOK, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(cookie)).Code)
	assert.Equal(t, 1, s.rows(t, "password_resets"))
	assert.Equal(t, http.StatusOK, s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", testPassword)).Code)

	// A stale cookie is not a session.
	rec := s.resetPassword(t, link, newPassword, "Cookie", s.cookieName+"=stale")
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
}

// A removed member's link is refused: the removal deletes it, and a link
// that outlived it would still be refused.
func TestARemovedMembersLinkIsRefused(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	owner := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	_, kim := s.inviteMember(t, owner, "Kim", "kim@example.com")
	s.askedReset(t, "kim@example.com")
	link := resetToken(t, s.mailbox.receive(t))
	s.waitForLog(t, "password reset email sent", 1)
	require.Equal(t, http.StatusNoContent, owner.do(t, http.MethodDelete, "/api/v1/members/"+kim.Member.Id.String(), "").Code)
	assert.Zero(t, s.rows(t, "password_resets"), "the removal deletes the member's links")
	requireRefusal(t, s.resetPassword(t, link, newPassword), http.StatusGone, "password_reset_link_unusable")

	_, err := s.superuser.Exec(t.Context(), `INSERT INTO password_resets (token_hash, member_id, household_id, expires_at)
		VALUES ($1, $2, $3, now() + interval '1 hour')`, tokenHash(t, link), kim.Member.Id, kim.Household.Id)
	require.NoError(t, err)
	requireRefusal(t, s.resetPassword(t, link, newPassword), http.StatusGone, "password_reset_link_unusable")
	assert.Zero(t, s.rows(t, "sessions WHERE member_id = '"+kim.Member.Id.String()+"'"))
}

// A reset racing the removal of its member waits for the removal, then is
// refused like any unusable link: never a server failure.
func TestAResetRacingTheRemovalOfItsMember(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	owner := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	_, kim := s.inviteMember(t, owner, "Kim", "kim@example.com")
	s.askedReset(t, "kim@example.com")
	link := resetToken(t, s.mailbox.receive(t))
	s.waitForLog(t, "password reset email sent", 1)

	rec := s.removeDuring(t, kim.Household.Id.String(), kim.Member.Id.String(), func() *httptest.ResponseRecorder {
		return s.resetPassword(t, link, newPassword)
	})
	requireRefusal(t, rec, http.StatusGone, "password_reset_link_unusable")
	assert.Zero(t, s.rows(t, "sessions WHERE member_id = '"+kim.Member.Id.String()+"'"))
}

// Tries at using links are limited per address and per link; a refused try
// changes nothing.
func TestResetTriesAreLimited(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	s.createHousehold(t, "ada@example.com", "en")
	s.askedReset(t, "ada@example.com")
	link := resetToken(t, s.mailbox.receive(t))

	for i := range 10 {
		requireRefusal(t, s.resetPassword(t, link, "short", "X-Forwarded-For", fmt.Sprintf("198.51.100.%d", i+1)),
			http.StatusUnprocessableEntity, "password_too_short")
	}
	rec := s.resetPassword(t, link, newPassword, "X-Forwarded-For", "198.51.100.50")
	requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_requests")
	assert.NotEmpty(t, rec.Header().Get("Retry-After"))
	assert.Equal(t, 1, s.rows(t, "password_resets"), "the link per token limit refuses without using it")

	unknown := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	for range 20 {
		requireRefusal(t, s.resetPassword(t, unknown, newPassword, "X-Forwarded-For", "203.0.113.9"), http.StatusGone, "password_reset_link_unusable")
	}
	requireRefusal(t, s.resetPassword(t, unknown, newPassword, "X-Forwarded-For", "203.0.113.9"), http.StatusTooManyRequests, "too_many_requests")
}

// Asking for a link and using one neither count as sign-in tries nor clear
// any count: a pause on the email stays, while the link signs the member in.
func TestAResetLeavesTheSignInPauseAlone(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	s.createHousehold(t, "ada@example.com", "en")
	for range 5 {
		assert.Equal(t, http.StatusUnauthorized, s.signInFrom(t, home, "ada@example.com", "wrong password"))
	}
	require.Equal(t, http.StatusTooManyRequests, s.signInFrom(t, home, "ada@example.com", testPassword), "paused")
	var before string
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT string_agg(encode(key, 'hex') || failures || level, ',' ORDER BY key) FROM sign_in_throttles`).Scan(&before))

	s.askedReset(t, "ada@example.com", "X-Forwarded-For", home)
	link := resetToken(t, s.mailbox.receive(t))
	rec := s.resetPassword(t, link, newPassword, "X-Forwarded-For", home)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())

	var after string
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT string_agg(encode(key, 'hex') || failures || level, ',' ORDER BY key) FROM sign_in_throttles`).Scan(&after))
	assert.Equal(t, before, after, "no sign-in counter was counted or cleared")
	assert.Equal(t, http.StatusTooManyRequests, s.signInFrom(t, home, "ada@example.com", newPassword), "the pause stays")
	assert.Equal(t, http.StatusOK, s.signInFrom(t, stranger, "ada@example.com", newPassword))
}

// Wrong tries for an email, from many addresses, pause that email everywhere.
// The member, from an address that made no wrong try, still gets out by a
// reset: the link asks for no sign-in, and choosing the password signs the
// member in while a plain sign-in for that email stays paused.
func TestAResetSignsTheMemberInWhileTheEmailIsPaused(t *testing.T) {
	cfg := proxiedConfig()
	cfg.SignIn.EmailLimit = 8
	s := newAppStack(t, cfg)
	s.createHousehold(t, "ada@example.com", "en")

	for i := range 8 {
		addr := fmt.Sprintf("203.0.113.%d", 10+i/2) // two tries per address: below both other limits
		require.Equal(t, http.StatusUnauthorized, s.signInFrom(t, addr, "ada@example.com", "guess"), "try %d", i+1)
	}
	rec := s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", testPassword), "X-Forwarded-For", home)
	requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_attempts")
	require.Equal(t, "email", s.logs.One("sign-in tries paused").Str("limit"), "the pause of the email, not of the address")

	s.askedReset(t, "ada@example.com", "X-Forwarded-For", home)
	link := resetToken(t, s.mailbox.receive(t))
	rec = s.resetPassword(t, link, newPassword, "X-Forwarded-For", home)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	cookie := sessionCookie(rec)
	require.NotNil(t, cookie)
	assert.Equal(t, "ada@example.com", decodeMe(t, rec).Member.Email)
	assert.Equal(t, http.StatusOK, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(cookie)).Code, "the new session works")

	requireRefusal(t, s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", newPassword), "X-Forwarded-For", home),
		http.StatusTooManyRequests, "too_many_attempts")
}

// A full delivery queue gets the same 503 whatever the email, and the
// refused request is not counted against its recipient.
func TestAFullDeliveryQueueRefusesEveryResetRequest(t *testing.T) {
	blocked := make(capturedMail)
	s := newAppStackWithSender(t, proxiedConfig(), cheapHashing, blocked)
	s.createHousehold(t, "ada@example.com", "en")
	// Nobody reads the mailbox now: the worker waits on the member's send,
	// and the jobs behind it fill the queue.
	s.askedReset(t, "ada@example.com", "X-Forwarded-For", "198.51.100.1")
	var full *httptest.ResponseRecorder
	for i := 0; full == nil; i++ {
		require.Less(t, i, 40, "the queue fills up")
		rec := s.askReset(t, fmt.Sprintf("someone-%d@example.com", i), "X-Forwarded-For", fmt.Sprintf("198.51.100.%d", i+2))
		if rec.Code != http.StatusAccepted {
			full = rec
		}
	}
	requireRefusal(t, full, http.StatusServiceUnavailable, "unavailable")
	// Past the one-a-minute rule of the first email: had the refused
	// request been counted against its recipient, it would hold that rule
	// for the next minute.
	s.clock.Advance(time.Minute)
	rec := s.askReset(t, "ada@example.com", "X-Forwarded-For", "198.51.100.200")
	requireRefusal(t, rec, http.StatusServiceUnavailable, "unavailable")
	assert.Equal(t, full.Body.String(), rec.Body.String(), "the refusal does not depend on the email")
	assert.Empty(t, rec.Header().Values("Set-Cookie"))

	assert.Equal(t, "ada@example.com", blocked.receive(t).To)
	// Once the queue has drained, the same minute, the recipient is sent
	// the email: the refused request was not counted against them.
	from := 200
	require.Eventually(t, func() bool {
		from++ // a fresh address each time: a refused request is counted on its own
		rec = s.askReset(t, "ada@example.com", "X-Forwarded-For", fmt.Sprintf("198.51.100.%d", from))
		return rec.Code != http.StatusServiceUnavailable || from == 254
	}, 10*time.Second, 50*time.Millisecond, "the queue drains")
	acceptedSignup(t, rec)
	assert.Equal(t, "ada@example.com", blocked.receive(t).To)
}

// Neither asking for a link nor using one is something an agent can do: no
// tool, whatever the access, does either.
func TestNoAgentToolResetsAPassword(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	ada := agentsAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	tok := ada.create(t, `{"name":"Agent","access":"read_write"}`)
	tools := append(listTools(t, agent(t, s.served(t), tok.Secret)), tok.Token.Tools...)
	require.Contains(t, tools, "delete_task")
	for _, tool := range tools {
		assert.NotContains(t, tool, "password", tool)
		assert.NotContains(t, tool, "reset", tool)
	}
}

// Asking for a link is refused from another site, and changes nothing; from
// the app it neither reads nor renews a session the browser presents.
func TestAskingForAResetIsSameOriginAndIgnoresTheSession(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	cookie := s.createHousehold(t, "ada@example.com", "en")
	counters := s.rows(t, "rate_limits")
	for _, h := range [][]string{{"Origin", "https://different.example.test"}, {"Sec-Fetch-Site", "cross-site"}, {"Sec-Fetch-Site", "same-site"}} {
		rec := s.askReset(t, "ada@example.com", append(h, "Cookie", cookieHeader(cookie))...)
		requireRefusal(t, rec, http.StatusForbidden, "cross_origin")
		assert.Empty(t, rec.Header().Values("Set-Cookie"))
	}
	assert.Equal(t, counters, s.rows(t, "rate_limits"), "a refused request is not counted")
	noMail(t, s.mailbox)
	assert.Zero(t, s.rows(t, "password_resets"))

	session := func() string {
		var row string
		require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT last_used_at::text || ' ' || expires_at::text FROM sessions`).Scan(&row))
		return row
	}
	before := session()
	s.clock.Advance(48 * time.Hour)
	s.askedReset(t, "ada@example.com", "Cookie", cookieHeader(cookie))
	s.mailbox.receive(t)
	assert.Equal(t, before, session(), "the session is not read, so not renewed")
	s.clock.Advance(time.Minute)
	s.askedReset(t, "nobody@example.com", "Cookie", s.cookieName+"=made-up")

	// The same session through an operation that reads it is renewed: the
	// check above would have seen it.
	require.Equal(t, http.StatusOK, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(cookie)).Code)
	assert.NotEqual(t, before, session())
}
