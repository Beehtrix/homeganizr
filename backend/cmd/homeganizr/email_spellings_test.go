package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Spellings of one address that a browser or a keyboard may send: full-width
// letters, a decomposed accent, capitals, and the punycode spelling of a
// domain. Each is the same address as the stored one.
const (
	zoeStored     = "zoé@bücher.de"
	zoeDecomposed = "zoe\u0301@bücher.de"
	zoeWide       = "ＺＯＥ\u0301@ＢÜＣＨＥＲ．ＤＥ"
	zoePunycode   = "Zoé@XN--BCHER-KVA.DE"
)

// A member signs in with any spelling of their email, and every spelling
// counts on the one sign-in counter: wrong tries with two spellings pause
// both.
func TestSignInWithAnotherSpellingOfTheEmail(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	s.createHousehold(t, zoeDecomposed, "en")
	var stored string
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT email FROM credentials`).Scan(&stored))
	assert.Equal(t, zoeStored, stored)

	for _, spelling := range []string{zoeStored, zoeWide, zoePunycode} {
		rec := s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, spelling, testPassword), "X-Forwarded-For", home)
		require.Equal(t, http.StatusOK, rec.Code, "%q: %s", spelling, rec.Body.String())
		assert.Equal(t, zoeStored, decodeMe(t, rec).Member.Email)
	}

	base := s.rows(t, "sign_in_throttles")
	require.Equal(t, http.StatusUnauthorized, s.signInFrom(t, stranger, zoeStored, "guess"))
	assert.Equal(t, 2, s.rows(t, "sign_in_throttles")-base, "the address, and the email from that address: the email's own row exists")
	require.Equal(t, http.StatusUnauthorized, s.signInFrom(t, stranger, zoeWide, "guess"))
	require.Equal(t, http.StatusUnauthorized, s.signInFrom(t, stranger, zoePunycode, "guess"))
	assert.Equal(t, 2, s.rows(t, "sign_in_throttles")-base, "the other spellings are counted on the same rows")
	require.Equal(t, http.StatusUnauthorized, s.signInFrom(t, stranger, zoeDecomposed, "guess"))
	require.Equal(t, http.StatusUnauthorized, s.signInFrom(t, stranger, zoeStored, "guess"), "the fifth wrong try")
	assert.Equal(t, http.StatusTooManyRequests, s.signInFrom(t, stranger, zoePunycode, testPassword), "paused for every spelling")
	assert.Equal(t, http.StatusTooManyRequests, s.signInFrom(t, stranger, zoeWide, testPassword))
	assert.Equal(t, http.StatusOK, s.signInFrom(t, home, zoeWide, testPassword), "at home")

	// An invisible character is refused, whatever else the email is: it
	// counts on the address only, as a control character always did.
	before := s.rows(t, "sign_in_throttles")
	rec := s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "zo\u034fe@bücher.de", testPassword), "X-Forwarded-For", "198.51.100.77")
	requireRefusal(t, rec, http.StatusUnprocessableEntity, "invalid_email")
	assert.Equal(t, 1, s.rows(t, "sign_in_throttles")-before, "the address alone")
	for _, text := range []string{zoeStored, "bücher", "xn--"} {
		assert.NotContains(t, s.logs.Text(), text, "no email in the log")
	}
}

// A remembered device is the member's whatever spelling of the email the
// sign-in sends: it signs in while the email is paused.
func TestARememberedDeviceMatchesAnotherSpellingOfTheEmail(t *testing.T) {
	cfg := proxiedConfig()
	cfg.SignIn.EmailLimit = 8
	s := newAppStack(t, cfg)
	zoe := s.newMember(t, zoeStored)
	require.Len(t, zoe.markers(t), 1)
	require.Equal(t, http.StatusNoContent, s.asBrowser(t, zoe, http.MethodDelete, "/api/v1/session", "").Code)

	s.exhaustEmail(t, zoePunycode, 8)
	requireRefusal(t, s.signInAs(t, newBrowser(), home, zoeStored, testPassword), http.StatusTooManyRequests, "too_many_attempts")

	before := s.rows(t, "sign_in_throttles")
	rec := s.signInAs(t, zoe, home, zoeWide, testPassword)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, zoeStored, decodeMe(t, rec).Member.Email)
	assert.NotNil(t, deviceCookie(rec), "the marker is renewed")
	assert.Equal(t, before, s.rows(t, "sign_in_throttles"), "the remembered path writes no counter")
}

// An invite to another spelling of a waiting invite's address is "Already
// invited", and spellings of one mailbox share the mail limits.
func TestAnInviteToAnotherSpellingIsAlreadyInvited(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	bea := membersAPI{s, s.createHousehold(t, "bea@example.com", "en")}
	inv := ada.invite(t, "Zoé", zoeDecomposed)
	assert.Equal(t, zoeStored, inv.Email, "the stored form")
	assert.Equal(t, zoeStored, s.mailbox.receive(t).To)

	for _, spelling := range []string{zoeStored, zoeWide, zoePunycode} {
		requireRefusal(t, ada.tryInvite(t, spelling), http.StatusConflict, "already_invited")
	}
	noMail(t, s.mailbox)
	assert.Len(t, ada.invites(t), 1)

	// Another household's invite to another spelling: the deployment's
	// minute for the mailbox is the same one, so no message goes out.
	other := bea.invite(t, "Zoé", zoePunycode)
	assert.Equal(t, zoeStored, other.Email)
	noMail(t, s.mailbox)
	assert.Equal(t, 2, s.counterHits(t, "invite_recipient", zoeStored), "one counter for the mailbox, counted twice")

	// A plus tag and a full-width letter: the household's minute for the
	// mailbox refuses.
	requireRefusal(t, ada.tryInvite(t, "ｚoé+1@xn--bcher-kva.de"), http.StatusTooManyRequests, "too_many_requests")
	s.clock.Advance(2 * time.Minute)
	tagged := ada.invite(t, "Zoé", "ｚoé+1@xn--bcher-kva.de")
	assert.Equal(t, "zoé+1@bücher.de", tagged.Email, "a plus tag stays a different address")
	assert.Equal(t, "zoé+1@bücher.de", s.mailbox.receive(t).To)
}

// A reset link asked for with another spelling goes to the stored address,
// and the spellings share the recipient's counters.
func TestAResetForAnotherSpellingGoesToTheStoredAddress(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	s.createHousehold(t, zoeStored, "en")

	s.askedReset(t, zoePunycode, "X-Forwarded-For", "198.51.100.1")
	m := s.mailbox.receive(t)
	assert.Equal(t, zoeStored, m.To)
	s.askedReset(t, zoeWide, "X-Forwarded-For", "198.51.100.2")
	noMail(t, s.mailbox)
	for _, limit := range []string{"password_reset_recipient_minute", "password_reset_recipient"} {
		assert.Positive(t, s.counterHits(t, limit, zoeStored), limit)
		for _, spelling := range []string{zoeWide, zoePunycode} {
			assert.Equal(t, -1, s.counterHits(t, limit, spelling), "no counter of its own: %s %q", limit, spelling)
		}
	}

	rec := s.resetPassword(t, resetToken(t, m), newPassword)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	assert.Equal(t, http.StatusOK, s.signInFrom(t, home, zoeDecomposed, newPassword))
}

// Asking to create a household with another spelling of a member's email
// gets what the exact email gets: the same answer, a sign-in link, no
// pending confirmation, and the same recipient counter.
func TestCreatingAHouseholdWithAnotherSpellingOfAMembersEmail(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	s.createHousehold(t, zoeStored, "en")
	ask := func(email string) *httptest.ResponseRecorder {
		return s.call(t, http.MethodPost, requestConfirmationPath, householdBody(t, "Zoé", email, testPassword, "UTC"))
	}
	type outcome struct {
		code              int
		body, link        string
		pending, counters int
	}
	var outcomes []outcome
	for _, spelling := range []string{zoeStored, zoePunycode, zoeWide} {
		s.clock.Advance(time.Minute)
		pending, counters := s.rows(t, "pending_household_confirmations"), s.rows(t, "rate_limits")
		rec := ask(spelling)
		acceptedSignup(t, rec)
		m := s.mailbox.receive(t)
		assert.Equal(t, zoeStored, m.To, "%q", spelling)
		outcomes = append(outcomes, outcome{rec.Code, rec.Body.String(), m.Link,
			s.rows(t, "pending_household_confirmations") - pending, s.rows(t, "rate_limits") - counters})
	}
	assert.Equal(t, "https://web.example.test/signin", outcomes[0].link, "the member is sent to sign in")
	for _, o := range outcomes[1:] {
		assert.Equal(t, outcomes[0], o, "the same as for the exact email")
	}
	assert.Equal(t, 1, s.rows(t, "credentials"))
	assert.Positive(t, s.counterHits(t, "confirmation_recipient", zoeStored))
	assert.Equal(t, -1, s.counterHits(t, "confirmation_recipient", zoeWide))

	// Within the minute, another spelling is the same recipient: nothing is
	// sent, with the same answer.
	acceptedSignup(t, ask(zoeDecomposed))
	noMail(t, s.mailbox)
}

// Two texts that only a compatibility mapping makes alike are two mailboxes:
// a provider that keeps NFC forms apart may give them to two people. The Thai
// "คำ" as a keyboard types it (sara am, U+0E33), and the same word with the
// nikhahit and sara aa (U+0E4D U+0E32).
const (
	thaiComposed   = "คำ@mail.example"
	thaiDecomposed = "คํา@mail.example"
)

// A reset asked for with the other spelling finds no member and sends
// nothing: the holder of that mailbox cannot take the member's account.
func TestAResetForACompatibilitySpellingFindsNoMember(t *testing.T) {
	s := newAppStack(t, proxiedConfig())
	s.createHousehold(t, thaiComposed, "en")
	var stored string
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT email FROM credentials`).Scan(&stored))
	assert.Equal(t, thaiComposed, stored, "kept as typed")

	s.askedReset(t, thaiDecomposed, "X-Forwarded-For", "198.51.100.9")
	noMail(t, s.mailbox)
	assert.Equal(t, http.StatusUnauthorized, s.signInFrom(t, "198.51.100.9", thaiDecomposed, testPassword), "no account for that spelling")
	assert.Equal(t, http.StatusOK, s.signInFrom(t, home, thaiComposed, testPassword), "the member's password still works")

	s.askedReset(t, thaiComposed, "X-Forwarded-For", "198.51.100.10")
	assert.Equal(t, thaiComposed, s.mailbox.receive(t).To, "the member's own spelling reaches the member")
}

// An invite goes to the spelling the owner typed, and the other spelling is
// another address, not "Already invited".
func TestAnInviteToACompatibilitySpellingIsAnotherAddress(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	inv := ada.invite(t, "Kham", thaiComposed)
	assert.Equal(t, thaiComposed, inv.Email)
	assert.Equal(t, thaiComposed, s.mailbox.receive(t).To)

	other := ada.invite(t, "Kham", thaiDecomposed)
	assert.Equal(t, thaiDecomposed, other.Email)
	assert.Equal(t, thaiDecomposed, s.mailbox.receive(t).To)
	assert.Len(t, ada.invites(t), 2)
}
