package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/service"
)

func decodeMe(t *testing.T, rec *httptest.ResponseRecorder) gen.Me {
	t.Helper()
	var me gen.Me
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &me), rec.Body.String())
	return me
}

func decodeError(t *testing.T, rec *httptest.ResponseRecorder) gen.Error {
	t.Helper()
	var e gen.Error
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &e), rec.Body.String())
	return e
}

func signInBody(t *testing.T, email, password string) string {
	t.Helper()
	b, err := json.Marshal(map[string]string{"email": email, "password": password})
	require.NoError(t, err)
	return string(b)
}

func householdBody(t *testing.T, name, email, password, timeZone string) string {
	t.Helper()
	b, err := json.Marshal(map[string]string{"name": name, "email": email, "password": password, "time_zone": timeZone})
	require.NoError(t, err)
	return string(b)
}

// assertCookieCleared checks that rec tells the browser to forget the
// session.
func assertCookieCleared(t *testing.T, rec *httptest.ResponseRecorder) {
	t.Helper()
	c := sessionCookie(rec)
	require.NotNil(t, c, "the session cookie is cleared")
	assert.Empty(t, c.Value)
	assert.Negative(t, c.MaxAge)
}

// The app as serve wires it hashes with the production argon2id parameters
// (service.DefaultPasswordConfig): a household is created and its member
// signs in with them, under a deadline loose enough for a slow machine. The
// other app-stack tests hash cheaply (cheapHashing).
func TestTheProductionHashingParameters(t *testing.T) {
	httpCfg := testHTTPConfig()
	httpCfg.RequestTimeout = time.Minute
	s := newAppStackHashing(t, appConfig(httpCfg), service.DefaultPasswordConfig)
	s.createHousehold(t, "ada@example.com", "en")
	var hash string
	require.NoError(t, s.superuser.QueryRow(t.Context(), "SELECT password_hash FROM credentials").Scan(&hash))
	assert.True(t, strings.HasPrefix(hash, "$argon2id$v=19$m=19456,t=2,p=1$"), "stored with the production parameters")
	assert.Equal(t, http.StatusOK, s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", testPassword)).Code)
	assert.Equal(t, http.StatusUnauthorized, s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", "wrong password")).Code)
	assert.Equal(t, http.StatusUnauthorized, s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "nobody@example.com", "wrong password")).Code)
}

// The whole journey, through the public router over a real database as the
// application role: create a household, see who you are, sign out, sign
// back in, and get a wrong password refused.
func TestCreateAHouseholdThenSignOutAndBackIn(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))

	assert.JSONEq(t, `{"open":true}`, s.call(t, http.MethodGet, "/api/v1/household-creation", "").Body.String())

	rec := s.completeSignup(t, "  Ada Lovelace ", " Ada@Example.COM ", testPassword, "Europe/Paris", "fr-FR,fr;q=0.9")
	created := decodeMe(t, rec)
	assert.Equal(t, "Ada Lovelace", created.Member.Name, "the name is trimmed")
	assert.Equal(t, "ada@example.com", created.Member.Email, "the email is stored normalised")
	assert.Equal(t, gen.MemberColour("magenta"), created.Member.Colour, "the first colour marker")
	assert.Equal(t, gen.Language("fr"), created.Member.Language, "the request's language")
	assert.True(t, created.Member.Owner)
	assert.Equal(t, "Europe/Paris", created.Household.TimeZone)

	first := sessionCookie(rec)
	require.NotNil(t, first, "the creator is signed in")
	assert.Equal(t, "/", first.Path)
	assert.True(t, first.HttpOnly)
	assert.True(t, first.Secure)
	assert.Equal(t, http.SameSiteLaxMode, first.SameSite)
	assert.Equal(t, int((30 * 24 * time.Hour).Seconds()), first.MaxAge)
	assert.GreaterOrEqual(t, len(first.Value), 43, "32 random bytes")

	rec = s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(first))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, created, decodeMe(t, rec))

	// Signing out ends the session at once and clears the cookie.
	rec = s.call(t, http.MethodDelete, "/api/v1/session", "", "Cookie", cookieHeader(first))
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	assertCookieCleared(t, rec)
	rec = s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(first))
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.Equal(t, "not_signed_in", decodeError(t, rec).Code)
	assertCookieCleared(t, rec)

	// Signing out when nobody is signed in still succeeds.
	rec = s.call(t, http.MethodDelete, "/api/v1/session", "")
	assert.Equal(t, http.StatusNoContent, rec.Code)
	assertCookieCleared(t, rec)

	// Sign in again, with the email written differently: a new session.
	rec = s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ADA@example.com ", testPassword))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, created, decodeMe(t, rec))
	second := sessionCookie(rec)
	require.NotNil(t, second)
	assert.NotEqual(t, first.Value, second.Value, "a fresh session")
	assert.Equal(t, http.StatusOK, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(second)).Code)

	// A wrong password and an unknown email get the same answer.
	wrong := s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", "not the password"))
	unknown := s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "nobody@example.com", "not the password"))
	assert.Equal(t, http.StatusUnauthorized, wrong.Code)
	assert.Equal(t, "invalid_credentials", decodeError(t, wrong).Code)
	assert.Equal(t, unknown.Code, wrong.Code)
	assert.Equal(t, unknown.Body.String(), wrong.Body.String())
	assert.Nil(t, sessionCookie(wrong))

	// The other session was not touched.
	assert.Equal(t, http.StatusOK, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(second)).Code)

	// Logging: the outcomes at Info, refused tries at Warn, ids only.
	householdID := created.Household.Id.String()
	for _, msg := range []string{"household created", "member signed in", "member signed out"} {
		line := s.logs.One(msg)
		assert.Equal(t, "INFO", line.Level, msg)
		if msg != "member signed out" {
			assert.Equal(t, householdID, line.Str(observability.KeyHouseholdID), msg)
		}
	}
	var refusedTries int
	for _, line := range s.logs.Find("request refused") {
		if line.Str(observability.KeyRule) == "invalid_credentials" {
			refusedTries++
			assert.Equal(t, "WARN", line.Level)
		}
	}
	assert.Equal(t, 2, refusedTries)
	var identified int
	for _, line := range s.logs.Find("request") {
		if line.Str(observability.KeyHouseholdID) == householdID {
			identified++
		}
	}
	assert.GreaterOrEqual(t, identified, 4, "request lines of identified requests carry the household id")

	// Nothing secret or personal is ever logged.
	text := s.logs.Text()
	for _, secret := range []string{"ada@example.com", "Ada@Example.COM", "ADA@example.com", "nobody@example.com", testPassword, "not the password", first.Value, second.Value, "Ada Lovelace"} {
		assert.NotContains(t, text, secret)
	}
}

// After five wrong tries in a row for one email, tries are refused for a
// minute, even with the right password; then the right password works.
func TestSignInSlowsDownAfterWrongTries(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	s.createHousehold(t, "ada@example.com", "en")

	for i := range 5 {
		rec := s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", "wrong password"))
		require.Equal(t, http.StatusUnauthorized, rec.Code, "try %d", i+1)
	}
	rec := s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", testPassword))
	require.Equal(t, http.StatusTooManyRequests, rec.Code, rec.Body.String())
	e := decodeError(t, rec)
	assert.Equal(t, "too_many_attempts", e.Code)
	assert.Equal(t, "60", rec.Header().Get("Retry-After"))
	assert.Nil(t, sessionCookie(rec))
	assert.Equal(t, "WARN", s.logs.One("sign-in tries paused").Level)

	// Another email from the same address is not paused.
	assert.Equal(t, http.StatusUnauthorized, s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "other@example.com", "wrong password")).Code)

	s.clock.Advance(30 * time.Second)
	rec = s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", testPassword))
	require.Equal(t, http.StatusTooManyRequests, rec.Code)
	assert.Equal(t, "30", rec.Header().Get("Retry-After"))

	s.clock.Advance(31 * time.Second)
	rec = s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", testPassword))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())

	// The right password cleared the count: five more wrong tries are
	// needed for the next pause.
	for range 4 {
		require.Equal(t, http.StatusUnauthorized, s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", "wrong password")).Code)
	}
	assert.Equal(t, http.StatusOK, s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", testPassword)).Code)
}

// Twenty wrong tries from one address, whatever the emails, pause that
// address.
func TestSignInSlowsDownPerAddress(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	s.createHousehold(t, "ada@example.com", "en")
	for i := range 20 {
		rec := s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "guess"+string(rune('a'+i))+"@example.com", "wrong password"))
		require.Equal(t, http.StatusUnauthorized, rec.Code, "try %d", i+1)
	}
	rec := s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "ada@example.com", testPassword))
	assert.Equal(t, http.StatusTooManyRequests, rec.Code)
	assert.Equal(t, "too_many_attempts", decodeError(t, rec).Code)
}

func TestHouseholdSignupValidation(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))

	tests := []struct {
		name   string
		body   string
		status int
		code   string
	}{
		{"password of nine characters", householdBody(t, "Bea", "bea@example.com", "ééééééééé", "Europe/Paris"), http.StatusUnprocessableEntity, "password_too_short"},
		{"password too long", householdBody(t, "Bea", "bea@example.com", strings.Repeat("p", 257), "Europe/Paris"), http.StatusBadRequest, "invalid_request"},
		{"unknown time zone", householdBody(t, "Bea", "bea@example.com", testPassword, "Mars/Olympus"), http.StatusUnprocessableEntity, "invalid_time_zone"},
		{"blank name", householdBody(t, "   ", "bea@example.com", testPassword, "Europe/Paris"), http.StatusUnprocessableEntity, "invalid_name"},
		{"a name of zero-width spaces", householdBody(t, "\u200b\u200b", "bea@example.com", testPassword, "Europe/Paris"), http.StatusUnprocessableEntity, "invalid_name"},
		{"a name of invisible characters", householdBody(t, " \u2060\ufeff\u3164\u2800 ", "bea@example.com", testPassword, "Europe/Paris"), http.StatusUnprocessableEntity, "invalid_name"},
		{"a name of 81 characters", householdBody(t, strings.Repeat("n", 81), "bea@example.com", testPassword, "Europe/Paris"), http.StatusUnprocessableEntity, "invalid_name"},
		{"an email of 255 characters", householdBody(t, "Bea", strings.Repeat("a", 243)+"@example.com", testPassword, "Europe/Paris"), http.StatusUnprocessableEntity, "invalid_email"},
		{"a name of 201 characters", householdBody(t, strings.Repeat("n", 201), "bea@example.com", testPassword, "Europe/Paris"), http.StatusBadRequest, "invalid_request"},
		{"an email of 601 characters", householdBody(t, "Bea", strings.Repeat("a", 589)+"@example.com", testPassword, "Europe/Paris"), http.StatusBadRequest, "invalid_request"},
		{"not an email", householdBody(t, "Bea", "bea", testPassword, "Europe/Paris"), http.StatusUnprocessableEntity, "invalid_email"},
		{"a NUL in the name", householdBody(t, "A\x00da", "bea@example.com", testPassword, "Europe/Paris"), http.StatusUnprocessableEntity, "invalid_name"},
		{"a bell in the name", householdBody(t, "Bea\a", "bea@example.com", testPassword, "Europe/Paris"), http.StatusUnprocessableEntity, "invalid_name"},
		{"a name that reverses the text after it", householdBody(t, "\u202eCarol", "bea@example.com", testPassword, "Europe/Paris"), http.StatusUnprocessableEntity, "invalid_name"},
		{"a NUL in the email", householdBody(t, "Bea", "b\x00ea@example.com", testPassword, "Europe/Paris"), http.StatusUnprocessableEntity, "invalid_email"},
		{"an invisible character in the email", householdBody(t, "Bea", "bea\u200b@example.com", testPassword, "Europe/Paris"), http.StatusUnprocessableEntity, "invalid_email"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rec := s.call(t, http.MethodPost, requestConfirmationPath, tt.body)
			assert.Equal(t, tt.status, rec.Code, rec.Body.String())
			assert.Equal(t, tt.code, decodeError(t, rec).Code)
			assert.Nil(t, sessionCookie(rec))
		})
	}

	assert.Empty(t, s.logs.AtLevel("ERROR"), "a refusal is never a server failure")

	// An invisible name gets the blank name's answer, word for word.
	blank := decodeError(t, s.call(t, http.MethodPost, requestConfirmationPath, householdBody(t, "  ", "bea@example.com", testPassword, "Europe/Paris")))
	invisible := decodeError(t, s.call(t, http.MethodPost, requestConfirmationPath, householdBody(t, "\u200b", "bea@example.com", testPassword, "Europe/Paris")))
	assert.Equal(t, blank, invisible)

	// Ten characters are enough, counted as characters and not bytes.
	s.completeSignup(t, "Bea", "bea@example.com", "éééééééééé", "America/New_York", "en")
}

// The limits are on the cleaned value, not on what was sent: a name of exactly
// 80 characters and an email of exactly 254 are accepted, spaces around a name
// never count against it (up to 200 characters as sent), and what is stored is
// the trimmed value.
func TestHouseholdSignupAcceptsTheLimitsAndStoresTheTrimmedValues(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	name80 := strings.Repeat("n", 80)
	email254 := strings.Repeat("a", 242) + "@example.com"
	require.Len(t, email254, 254)

	tests := []struct {
		label string
		name  string
		email string
	}{
		{"a name of 80 characters", name80, "name80@example.com"},
		{"an email of 254 characters", "Bea", email254},
		{"an 80-character name padded past 80 as sent", "     " + name80 + "     ", "padded@example.com"},
		{"an 80-character name padded to 200 as sent", strings.Repeat(" ", 60) + name80 + strings.Repeat(" ", 60), "padded200@example.com"},
	}
	for _, tt := range tests {
		t.Run(tt.label, func(t *testing.T) {
			s.completeSignup(t, tt.name, tt.email, testPassword, "Europe/Paris", "en")

			var storedName, storedEmail string
			require.NoError(t, s.superuser.QueryRow(t.Context(),
				`SELECT m.name, c.email FROM members m JOIN credentials c ON c.member_id = m.id WHERE c.email = $1`,
				tt.email).Scan(&storedName, &storedEmail))
			assert.Equal(t, strings.TrimSpace(tt.name), storedName)
			assert.Equal(t, tt.email, storedEmail)
		})
	}
	assert.Empty(t, s.logs.AtLevel("ERROR"))
}

// A person's name is refused for the reason that is true, on both paths that
// take one: create household and invite.
func TestPersonNameRefusalsTellTheReason(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	created := s.completeSignup(t, "Ada", "owner@example.com", testPassword, "Europe/Paris", "en")
	owner := membersAPI{s, sessionCookie(created)}

	for _, tt := range []struct {
		label string
		name  string
		id    i18n.MessageID
	}{
		{"blank", "   ", i18n.ErrorInvalidNameBlank},
		{"invisible characters only", "\u200b\u200b", i18n.ErrorInvalidNameBlank},
		{"a control character", "Be\na", i18n.ErrorInvalidNameCharacters},
		{"81 characters", strings.Repeat("n", 81), i18n.ErrorInvalidNameTooLong},
		{"81 characters between spaces", "  " + strings.Repeat("n", 81) + "  ", i18n.ErrorInvalidNameTooLong},
	} {
		t.Run(tt.label, func(t *testing.T) {
			want := i18n.Render(i18n.English, tt.id, nil)

			signup := s.call(t, http.MethodPost, requestConfirmationPath,
				householdBody(t, tt.name, "new@example.com", testPassword, "Europe/Paris"))
			e := requireRefusal(t, signup, http.StatusUnprocessableEntity, "invalid_name")
			assert.Equal(t, want, e.Message)

			invite := owner.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, tt.name, "new@example.com"))
			e = requireRefusal(t, invite, http.StatusUnprocessableEntity, "invalid_name")
			assert.Equal(t, want, e.Message)
		})
	}
	assert.Empty(t, owner.invites(t))
}

func TestSignupAndInvitesRequireAVisibleNameBase(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	const ownerName = "Jose\u0301"
	created := s.completeSignup(t, ownerName, "owner@example.com", testPassword, "Europe/Paris", "es")
	assert.Equal(t, ownerName, decodeMe(t, created).Member.Name)
	owner := membersAPI{s, sessionCookie(created)}

	for _, tt := range []struct{ label, name string }{
		{"nonspacing marks", "\u0301\u0308"},
		{"spacing mark", "\u093e"},
		{"enclosing mark", "\u20dd"},
		{"private use", "\ue000\U000f0000\U00100000"},
		{"mixed with existing invisible characters", " \u0301\ue000\u200b\u3164 "},
	} {
		t.Run(tt.label, func(t *testing.T) {
			signup := s.call(t, http.MethodPost, requestConfirmationPath,
				householdBody(t, tt.name, "new@example.com", testPassword, "Europe/Paris"), "Accept-Language", "fr")
			err := requireRefusal(t, signup, http.StatusUnprocessableEntity, "invalid_name")
			assert.Equal(t, i18n.Render(i18n.French, i18n.ErrorInvalidNameBlank, nil), err.Message)

			invite := owner.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, tt.name, "new@example.com"))
			err = requireRefusal(t, invite, http.StatusUnprocessableEntity, "invalid_name")
			assert.Equal(t, i18n.Render(i18n.Spanish, i18n.ErrorInvalidNameBlank, nil), err.Message)
		})
	}
	assert.Empty(t, owner.invites(t))
	noMail(t, s.mailbox)

	const inviteName = "👩\u200d👧"
	_, joined := s.inviteMember(t, owner, inviteName, "new@example.com")
	assert.Equal(t, inviteName, joined.Member.Name)
}

func TestHouseholdCreationCanBeClosed(t *testing.T) {
	cfg := appConfig(testHTTPConfig())
	cfg.Households.CreationOpen = false
	s := newAppStack(t, cfg)
	assert.JSONEq(t, `{"open":false}`, s.call(t, http.MethodGet, "/api/v1/household-creation", "").Body.String())
	rec := s.call(t, http.MethodPost, requestConfirmationPath, householdBody(t, "Ada", "ada@example.com", testPassword, "Europe/Paris"))
	assert.Equal(t, http.StatusForbidden, rec.Code)
	assert.Equal(t, "household_creation_closed", decodeError(t, rec).Code)
}

// Signup requests from one address are limited per window, including for an
// email with an existing account.
func TestHouseholdCreationIsLimitedPerAddress(t *testing.T) {
	cfg := appConfig(testHTTPConfig())
	cfg.Households.CreationLimit = 2
	s := newAppStack(t, cfg)
	s.createHousehold(t, "a@example.com", "en")
	s.clock.Advance(time.Minute)
	// An address already in use gets the same acceptance and counts toward the limit.
	acceptedSignup(t, s.call(t, http.MethodPost, requestConfirmationPath,
		householdBody(t, "Ada", " A@example.com ", testPassword, "Europe/Paris")))
	assert.Equal(t, "https://web.example.test/signin", s.mailbox.receive(t).Link)

	rec := s.call(t, http.MethodPost, requestConfirmationPath, householdBody(t, "Bea", "b@example.com", testPassword, "Europe/Paris"))
	assert.Equal(t, http.StatusTooManyRequests, rec.Code, rec.Body.String())
	assert.Equal(t, "too_many_requests", decodeError(t, rec).Code)
	assert.Equal(t, "3540", rec.Header().Get("Retry-After"))

	s.clock.Advance(time.Hour)
	s.createHousehold(t, "b@example.com", "en")
}

// A member sees their own household only.
func TestHouseholdsAreApart(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	a := s.createHousehold(t, "ada@example.com", "en")
	b := s.createHousehold(t, "bea@example.com", "es")

	meA := decodeMe(t, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(a)))
	meB := decodeMe(t, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(b)))
	assert.NotEqual(t, meA.Household.Id, meB.Household.Id)
	assert.Equal(t, "ada@example.com", meA.Member.Email)
	assert.Equal(t, "bea@example.com", meB.Member.Email)
	assert.Equal(t, gen.MemberColour("magenta"), meB.Member.Colour, "colours are per household")

	// Changing one member's language leaves the other alone.
	rec := s.call(t, http.MethodPatch, "/api/v1/me", `{"language":"fr"}`, "Cookie", cookieHeader(a))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, gen.Language("fr"), decodeMe(t, rec).Member.Language)
	meB = decodeMe(t, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(b)))
	assert.Equal(t, gen.Language("es"), meB.Member.Language)
}

// A session lasts 30 days after its last use. Its end is pushed back at
// most once an hour, and the cookie with it.
func TestSessionsAreRenewedThenExpire(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	c := s.createHousehold(t, "ada@example.com", "en")

	s.clock.Advance(30 * time.Minute)
	rec := s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(c))
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Nil(t, sessionCookie(rec), "not renewed within the hour")

	s.clock.Advance(time.Hour)
	rec = s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(c))
	require.Equal(t, http.StatusOK, rec.Code)
	renewed := sessionCookie(rec)
	require.NotNil(t, renewed, "renewed after an hour")
	assert.Equal(t, c.Value, renewed.Value, "the same session")
	assert.Equal(t, int((30 * 24 * time.Hour).Seconds()), renewed.MaxAge)

	// 29 days later it still works: the renewal pushed the end back.
	s.clock.Advance(29 * 24 * time.Hour)
	require.Equal(t, http.StatusOK, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(c)).Code)

	s.clock.Advance(30 * 24 * time.Hour)
	rec = s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(c))
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assertCookieCleared(t, rec)

	// A made-up cookie is no session either.
	rec = s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", s.cookieName+"=made-up")
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
}

// A request that changes something and comes from another origin is not
// signed in, even with the cookie: the cookie is ignored.
func TestCrossOriginWritesAreNotSignedIn(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	c := s.createHousehold(t, "ada@example.com", "en")

	rec := s.call(t, http.MethodPatch, "/api/v1/me", `{"language":"fr"}`, "Cookie", cookieHeader(c), "Sec-Fetch-Site", "cross-site")
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	rec = s.call(t, http.MethodPatch, "/api/v1/me", `{"language":"fr"}`, "Cookie", cookieHeader(c), "Sec-Fetch-Site", "same-site")
	assert.Equal(t, http.StatusUnauthorized, rec.Code, "a sibling subdomain is the same site, not the same origin")
	rec = s.call(t, http.MethodPatch, "/api/v1/me", `{"language":"fr"}`, "Cookie", cookieHeader(c), "Origin", "https://elsewhere.example")
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.Equal(t, "WARN", s.logs.Find("session cookie ignored on a cross-origin request")[0].Level)

	// A cross-site sign-out is refused: it ends nothing and clears nothing.
	rec = s.call(t, http.MethodDelete, "/api/v1/session", "", "Cookie", cookieHeader(c), "Sec-Fetch-Site", "cross-site")
	assert.Equal(t, http.StatusForbidden, rec.Code)
	assert.Equal(t, "cross_origin", decodeError(t, rec).Code)
	assert.Nil(t, sessionCookie(rec))
	assert.Equal(t, http.StatusOK, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(c)).Code)

	// The app's own requests work.
	rec = s.call(t, http.MethodPatch, "/api/v1/me", `{"language":"fr"}`, "Cookie", cookieHeader(c), "Sec-Fetch-Site", "same-origin")
	assert.Equal(t, http.StatusOK, rec.Code, rec.Body.String())

	// A form post is refused whatever the origin: the API takes JSON only.
	rec = s.call(t, http.MethodPost, "/api/v1/session", "", "Content-Type", "application/x-www-form-urlencoded")
	assert.Equal(t, http.StatusUnsupportedMediaType, rec.Code)
}

// The member's saved language wins over the request's.
func TestTheMembersLanguageWinsOverAcceptLanguage(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	c := s.createHousehold(t, "ada@example.com", "en")
	require.Equal(t, http.StatusOK, s.call(t, http.MethodPatch, "/api/v1/me", `{"language":"es"}`, "Cookie", cookieHeader(c)).Code)
	french := s.createHousehold(t, "bea@example.com", "fr")

	// The same refusal, asked in French by both: each reads it in their own
	// language.
	asSpanish := s.call(t, http.MethodPatch, "/api/v1/me", `{"language":"de"}`, "Cookie", cookieHeader(c), "Accept-Language", "fr")
	asFrench := s.call(t, http.MethodPatch, "/api/v1/me", `{"language":"de"}`, "Cookie", cookieHeader(french), "Accept-Language", "fr")
	require.Equal(t, http.StatusBadRequest, asSpanish.Code)
	require.Equal(t, http.StatusBadRequest, asFrench.Code)
	assert.NotEqual(t, decodeError(t, asFrench).Message, decodeError(t, asSpanish).Message)
}
