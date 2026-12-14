package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Tests of "Evict stale counter rows instead of refusing sign-in when the
// counters are full": at the ceiling, a request that needs a new counter row
// is served, room being made by evicting rows that do not protect a member,
// and what protects a member is never evicted (service/ceiling.go states the
// rule).

// throttleCeiling is the ceiling of sign_in_throttles in these tests.
const throttleCeiling = 6

// flooder sends wrong sign-in tries from a new address for a new email each
// time, as an attacker with many addresses would: three new rows each.
type flooder struct {
	s appStack
	n int
}

func (f *flooder) try(t *testing.T) int {
	t.Helper()
	f.n++
	addr := fmt.Sprintf("10.%d.%d.1", f.n/250, f.n%250)
	return f.s.signInFrom(t, addr, fmt.Sprintf("ghost%d@example.com", f.n), "guess")
}

func (f *flooder) flood(t *testing.T, n int) {
	t.Helper()
	for range n {
		require.Equal(t, http.StatusUnauthorized, f.try(t), "a wrong try from a new address for a new email gets the ordinary answer")
	}
}

func (s appStack) protectedThrottles(t *testing.T) int {
	t.Helper()
	var n int
	require.NoError(t, s.superuser.QueryRow(t.Context(), "SELECT count(*) FROM sign_in_throttles WHERE protected").Scan(&n))
	return n
}

// With the table full of rows from wrong tries, a member signing in from a
// new address gets in, and a wrong try from a new address for a new email
// gets the ordinary wrong-credentials answer: neither is refused for want of
// room.
func TestASignInAtTheCeilingIsAnsweredNormally(t *testing.T) {
	cfg := proxiedConfig()
	cfg.Counters.MaxRows = throttleCeiling
	s := newAppStack(t, cfg)
	s.createHousehold(t, "ada@example.com", "en")
	f := &flooder{s: s}
	f.flood(t, 2)
	require.Equal(t, throttleCeiling, s.rows(t, "sign_in_throttles"), "the ceiling is reached")

	assert.Equal(t, http.StatusOK, s.signInFrom(t, "203.0.113.50", "ada@example.com", testPassword), "a member from a new network gets in")
	assert.Equal(t, http.StatusUnauthorized, s.signInFrom(t, "203.0.113.51", "nobody@example.com", "guess"))
	assert.Equal(t, http.StatusUnauthorized, s.signInFrom(t, "203.0.113.52", "ada@example.com", "guess"))
	assert.Equal(t, 1, s.protectedThrottles(t), "the row of the member's email, and no other, is protected")
	assert.LessOrEqual(t, s.rows(t, "sign_in_throttles"), throttleCeiling+1, "room was made by evicting rows")
	assert.Equal(t, "WARN", s.logs.One("counter table full: making room by evicting old rows").Level)
	assert.Empty(t, s.logs.AtLevel("ERROR"))
}

// A paused address, and a paused pair, stay paused through enough
// new-address traffic to turn the table over many times, and so does a
// paused member's email.
func TestPausesSurviveATurnoverOfTheTable(t *testing.T) {
	cfg := proxiedConfig()
	cfg.Counters.MaxRows = 9
	cfg.SignIn.EmailLimit = 6
	s := newAppStack(t, cfg)
	s.createHousehold(t, "ada@example.com", "en")
	s.createHousehold(t, "bea@example.com", "en")
	f := &flooder{s: s}

	// A pair: five wrong tries for Ada from one address.
	for range 5 {
		require.Equal(t, http.StatusUnauthorized, s.signInFrom(t, stranger, "ada@example.com", "guess"))
	}
	// An address: twenty wrong tries for twenty emails, which turn the table
	// over by themselves.
	const loud = "172.16.0.9"
	for i := range 20 {
		require.Equal(t, http.StatusUnauthorized, s.signInFrom(t, loud, fmt.Sprintf("loud%d@example.com", i), "guess"))
	}
	// A member's email: six wrong tries for Bea from three addresses.
	for i := range 6 {
		require.Equal(t, http.StatusUnauthorized, s.signInFrom(t, fmt.Sprintf("172.17.0.%d", i/2+1), "bea@example.com", "guess"))
	}
	assert.Equal(t, http.StatusTooManyRequests, s.signInFrom(t, stranger, "ada@example.com", testPassword), "the pair is paused")
	assert.Equal(t, http.StatusTooManyRequests, s.signInFrom(t, loud, "ada@example.com", testPassword), "the address is paused")
	assert.Equal(t, http.StatusTooManyRequests, s.signInFrom(t, "172.17.0.9", "bea@example.com", testPassword), "the email is paused")

	f.flood(t, 60) // at three rows each: twenty times the ceiling

	assert.Equal(t, http.StatusTooManyRequests, s.signInFrom(t, stranger, "ada@example.com", testPassword), "the pair is still paused")
	assert.Equal(t, http.StatusTooManyRequests, s.signInFrom(t, loud, "carol@example.com", "guess"), "the address is still paused")
	assert.Equal(t, http.StatusTooManyRequests, s.signInFrom(t, "172.17.0.10", "bea@example.com", testPassword), "the member's email is still paused")
	assert.Equal(t, http.StatusOK, s.signInFrom(t, "172.17.0.11", "ada@example.com", testPassword), "another member, from a new address, signs in")
	assert.LessOrEqual(t, s.rows(t, "sign_in_throttles"), cfg.Counters.MaxRows+2+2, "the table turned over within its ceiling and its protected rows")
}

// An attacker with more addresses than the table holds rows, guessing
// against one member's email, gets no more tries at the password than the
// email's own limit allows: the email's row is protected, so the flood
// cannot erase its count. Against an email with no account, the same traffic
// gets the same answers for as long as nothing paused it.
func TestManyAddressesCannotGuessPastTheEmailLimit(t *testing.T) {
	cfg := proxiedConfig()
	cfg.Counters.MaxRows = throttleCeiling
	cfg.SignIn.EmailLimit = 8
	s := newAppStack(t, cfg)
	s.createHousehold(t, "ada@example.com", "en")

	// Each try is followed by enough traffic from other addresses to turn
	// the whole table over: whatever could be evicted of the email's count
	// is gone before the next try.
	other := 0
	reached := func(email string) (checked int, answers []string) {
		for i := range 20 {
			rec := s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, email, "guess"), "X-Forwarded-For", fmt.Sprintf("10.9.%d.1", i))
			if rec.Code == http.StatusUnauthorized {
				checked++
			}
			answers = append(answers, fmt.Sprintf("%d %s", rec.Code, rec.Body.String()))
			for range 3 * throttleCeiling {
				other++
				s.signInFrom(t, fmt.Sprintf("10.10.%d.%d", other/250, other%250), fmt.Sprintf("ghost%d@example.com", other), "guess")
			}
		}
		return checked, answers
	}
	checked, known := reached("ada@example.com")
	assert.Equal(t, 8, checked, "the tries that reach the password check never exceed the email limit")
	assert.GreaterOrEqual(t, len(s.logs.Find("counter table full: making room by evicting old rows")), 1, "rows were being evicted, so the test is not vacuous")
	assert.LessOrEqual(t, s.rows(t, "sign_in_throttles"), throttleCeiling+1)
	assert.Equal(t, http.StatusTooManyRequests, s.signInFrom(t, "10.200.0.1", "ada@example.com", testPassword), "even with the right password: paused")

	_, unknown := reached("nobody@example.com")
	for i := range 8 {
		assert.Equal(t, known[i], unknown[i], "try %d: the same answer for an email without an account", i+1)
	}
	for i, a := range unknown {
		assert.Regexp(t, `^(401|429) `, a, "try %d: only the ordinary answers", i+1)
	}
}

// Many sign-ins at once at the ceiling: no deadlock, no error, only the
// answers a sign-in has, and the table stays within the ceiling plus what is
// in flight. The table holds more rows than the sign-ins in flight need, as a
// real one does: evictions that run at once take different rows, each
// passing over those another holds.
func TestSignInsAtTheCeilingAtOnce(t *testing.T) {
	const ceiling, workers = 60, 12
	cfg := proxiedConfig()
	cfg.Counters.MaxRows = ceiling
	s := newAppStack(t, cfg)
	s.createHousehold(t, "ada@example.com", "en")
	f := &flooder{s: s}
	f.flood(t, ceiling/3)
	require.Equal(t, ceiling, s.rows(t, "sign_in_throttles"))

	codes := make([]int, workers)
	var wg sync.WaitGroup
	for i := range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			addr := fmt.Sprintf("10.50.%d.1", i)
			if i%2 == 0 {
				codes[i] = s.signInFrom(t, addr, "ada@example.com", testPassword)
			} else {
				codes[i] = s.signInFrom(t, addr, fmt.Sprintf("racer%d@example.com", i), "guess")
			}
		}()
	}
	wg.Wait()
	for i, code := range codes {
		if i%2 == 0 {
			assert.Equal(t, http.StatusOK, code, "worker %d: the member", i)
		} else {
			assert.Equal(t, http.StatusUnauthorized, code, "worker %d: the wrong try", i)
		}
	}
	assert.Empty(t, s.logs.AtLevel("ERROR"))
	assert.LessOrEqual(t, s.rows(t, "sign_in_throttles"), ceiling+3*workers+1, "bounded overshoot")
}

// A household's invite-mail limit holds through a turnover of the flow's
// rows driven by other households' invitations.
func TestAHouseholdsInviteMailLimitSurvivesATurnover(t *testing.T) {
	cfg := appConfig(testHTTPConfig())
	cfg.Counters.MaxRows = 12 // the households' own protected rows count too: each has its minute, hour and day, and the deployment has one
	cfg.Invites.HouseholdMailLimit = 2
	s := newInviteAppStack(t, cfg)
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	ada.invite(t, "Kim", "kim@example.com")
	s.mailbox.receive(t)
	ada.invite(t, "Lou", "lou@example.com")
	s.mailbox.receive(t)

	for i := range 3 {
		other := membersAPI{s, s.createHousehold(t, fmt.Sprintf("owner%d@example.com", i), "en")}
		other.invite(t, "Guest", fmt.Sprintf("guest%d@example.com", i))
		s.mailbox.receive(t)
	}
	assert.Less(t, s.namespaceUnprotectedRows(t, "invites"), 5, "the flow turned over: five addresses were counted")
	assert.LessOrEqual(t, s.namespaceRows(t, "invites"), s.protectedNamespaceRows(t, "invites")+1, "the protected counters and the newest address")
	requireRefusal(t, ada.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, "Max", "max@example.com")), http.StatusTooManyRequests, "too_many_requests")
	noMail(t, s.mailbox)
}

// protectedNamespaceRows counts the protected rows of one flow.
func (s appStack) protectedNamespaceRows(t *testing.T, namespace string) int {
	t.Helper()
	var n int
	require.NoError(t, s.superuser.QueryRow(t.Context(), "SELECT count(*) FROM rate_limits WHERE namespace = $1 AND protected", namespace).Scan(&n))
	return n
}

// Which counters name something that exists: a live link, a household, a
// member's email, and nothing a requester can type freely.
func TestWhichCountersAreProtected(t *testing.T) {
	cfg := proxiedConfig()
	s := newAppStack(t, cfg)
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	// A request for an address nobody has, and one for a member's: nothing
	// in a reset request is protected, so that nothing tells them apart.
	s.askedReset(t, "nobody@example.com", "X-Forwarded-For", "10.1.0.1")
	s.askedReset(t, "ada@example.com", "X-Forwarded-For", "10.1.0.2")
	resetToken(t, s.mailbox.receive(t))
	assert.Zero(t, s.protectedNamespaceRows(t, "password_reset_request"))
	// A household creation request: address and recipient, whoever they are.
	s.completeSignup(t, "Bea", "bea@example.com", testPassword, "Europe/Paris", "en")
	assert.Zero(t, s.protectedNamespaceRows(t, "request_household_confirmation"))
	assert.Equal(t, 2, s.protectedNamespaceRows(t, "confirm_household"), "the live link of each of the two households, and nothing else")
	// An invite: the household's minute with the mailbox, its hour and its
	// day, and the deployment's hour, not the deployment-wide mailbox.
	ada.invite(t, "Kim", "kim@example.com")
	assert.Equal(t, 4, s.protectedNamespaceRows(t, "invites"))
	assert.Equal(t, 1, s.namespaceUnprotectedRows(t, "invites"))
}

// liveFillers fills a flow of rate_limits with n counters of other people
// that are all still live: their windows started half an hour ago and end in
// half an hour, so that no stale counter is left to make room with.
func (s appStack) liveFillers(t *testing.T, namespace string, n int) {
	t.Helper()
	_, err := s.superuser.Exec(t.Context(), `INSERT INTO rate_limits (key, namespace, window_start, hits, ends_at)
		SELECT sha256(convert_to('live ' || $1::text || i, 'UTF8')), $1, $2, 1, $3 FROM generate_series(1, $4::int) i`,
		namespace, s.clock.Now().Add(-30*time.Minute), s.clock.Now().Add(30*time.Minute), n)
	require.NoError(t, err)
}

// The recipient's cooldown of a minute is not erased by traffic from other
// addresses at the flow's ceiling: it is evicted only after the counters that
// started before it, so a second request for the same recipient inside the
// minute still sends no second message, though the cooldown ends before any
// of the hour-long counts around it.
func TestACooldownSurvivesNewAddressTrafficAtTheCeiling(t *testing.T) {
	cfg := proxiedConfig()
	cfg.Counters.MaxRows = 8
	s := newAppStack(t, cfg)
	s.liveFillers(t, "request_household_confirmation", 8)
	signup := func(addr, email string) *httptest.ResponseRecorder {
		return s.call(t, http.MethodPost, requestConfirmationPath, householdBody(t, "Ada", email, testPassword, "Europe/Paris"), "X-Forwarded-For", addr)
	}

	acceptedSignup(t, signup(home, "victim@example.com"))
	confirmationToken(t, s.mailbox.receive(t))
	for i := range 2 { // fewer than the ceiling's worth of counters since the cooldown started
		acceptedSignup(t, signup(fmt.Sprintf("10.20.0.%d", i+1), fmt.Sprintf("other%d@example.com", i)))
		confirmationToken(t, s.mailbox.receive(t))
	}
	require.LessOrEqual(t, s.namespaceUnprotectedRows(t, "request_household_confirmation"), 8+2, "the flow is at its ceiling and turning over")

	acceptedSignup(t, signup("10.20.1.1", "victim@example.com"))
	noMail(t, s.mailbox)
}

// The same for the deployment-wide minute of an invited address: other
// households' invitations at the ceiling do not erase it, so a third
// household inviting the same address inside the minute sends nothing.
func TestAnInviteCooldownSurvivesOtherInvitationsAtTheCeiling(t *testing.T) {
	cfg := appConfig(testHTTPConfig())
	cfg.Counters.MaxRows = 14 // the households' own rows count against it too
	s := newInviteAppStack(t, cfg)
	owners := make([]membersAPI, 4)
	for i := range owners {
		owners[i] = membersAPI{s, s.createHousehold(t, fmt.Sprintf("owner%d@example.com", i), "en")}
	}
	s.liveFillers(t, "invites", 14)
	s.clock.Advance(11 * time.Second) // the ceiling counts the table again

	owners[0].invite(t, "Kim", "kim@example.com")
	s.mailbox.receive(t)
	for i := 1; i <= 2; i++ {
		owners[i].invite(t, "Guest", fmt.Sprintf("guest%d@example.com", i))
		s.mailbox.receive(t)
	}
	owners[3].invite(t, "Kim", "kim@example.com")
	noMail(t, s.mailbox)
}

// At a flow's ceiling, a password reset request for a member and one for an
// email with no account do the same work: the same rows are evicted, the same
// rows are left and the same count, on the first request, on the next request
// from another address, and on a second request for the same email a minute
// later. Nothing a requester can time tells the two apart.
func TestResetRequestsLeaveTheSameTraceForAMemberAndAnUnknownEmail(t *testing.T) {
	type trace struct{ fillers, total int }
	run := func(email string) []trace {
		cfg := proxiedConfig()
		cfg.Counters.MaxRows = 12
		s := newAppStack(t, cfg)
		s.liveFillers(t, "password_reset_request", 12)
		s.createHousehold(t, "ada@example.com", "en")
		look := func() trace {
			var tr trace
			require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT count(*) FROM rate_limits WHERE key IN (
				SELECT sha256(convert_to('live password_reset_request' || i, 'UTF8')) FROM generate_series(1, 12) i)`).Scan(&tr.fillers))
			tr.total = s.namespaceRows(t, "password_reset_request")
			return tr
		}
		var out []trace
		s.askedReset(t, email, "X-Forwarded-For", "10.30.0.1")
		out = append(out, look())
		s.clock.Advance(11 * time.Second) // the ceiling counts the table again
		s.askedReset(t, "other@example.com", "X-Forwarded-For", "10.30.0.2")
		out = append(out, look())
		s.clock.Advance(time.Minute)
		s.askedReset(t, email, "X-Forwarded-For", "10.30.0.1")
		s.askedReset(t, "another@example.com", "X-Forwarded-For", "10.30.0.3")
		out = append(out, look())
		return out
	}
	member, unknown := run("ada@example.com"), run("nobody@example.com")
	require.Len(t, unknown, 3)
	assert.Less(t, unknown[0].fillers, 12, "the flow was making room")
	assert.Equal(t, unknown, member)
}

// The same at the ceiling of sign_in_throttles: after a wrong try for a
// member's email and after one for an unknown email, the next request from
// another address evicts the same number of rows, because the first left the
// ceiling's count where the other did.
func TestASignInTryLeavesTheSameCountForAMemberAndAnUnknownEmail(t *testing.T) {
	run := func(email string) (fillers, total int) {
		cfg := proxiedConfig()
		cfg.Counters.MaxRows = 18
		s := newAppStack(t, cfg)
		s.createHousehold(t, "ada@example.com", "en")
		_, err := s.superuser.Exec(t.Context(), `INSERT INTO sign_in_throttles (key, updated_at)
			SELECT sha256(convert_to('filler ' || i, 'UTF8')), $1 FROM generate_series(1, 18) i`, s.clock.Now().Add(-time.Hour))
		require.NoError(t, err)
		s.signInFrom(t, "10.31.0.1", email, "guess")
		s.clock.Advance(11 * time.Second) // the ceiling counts the table again
		s.signInFrom(t, "10.31.0.2", "other@example.com", "guess")
		require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT count(*) FROM sign_in_throttles WHERE key IN (
			SELECT sha256(convert_to('filler ' || i, 'UTF8')) FROM generate_series(1, 18) i)`).Scan(&fillers))
		return fillers, s.rows(t, "sign_in_throttles")
	}
	mf, mt := run("ada@example.com")
	uf, ut := run("nobody@example.com")
	assert.Equal(t, 12, uf, "two requests of three rows each made room")
	assert.Equal(t, uf, mf)
	assert.Equal(t, ut, mt)
}

// Households of an outsider's own cannot fill the invites flow with counters
// that nobody can evict: the household-and-recipient counters they leave
// behind are protected, but once their minute is over they count nothing and
// are evicted like any other, so another household's invite still goes out.
func TestProtectedInviteCountersWhoseWindowIsOverDoNotFillTheFlow(t *testing.T) {
	cfg := appConfig(testHTTPConfig())
	cfg.Counters.MaxRows = 20
	s := newInviteAppStack(t, cfg)
	victim := membersAPI{s, s.createHousehold(t, "victim@example.com", "en")}
	attackers := make([]membersAPI, 3)
	for i := range attackers {
		attackers[i] = membersAPI{s, s.createHousehold(t, fmt.Sprintf("attacker%d@example.com", i), "en")}
	}
	for i := 1; i <= 4; i++ {
		attackers[0].invite(t, "G", fmt.Sprintf("e%d@catch.example", i))
		s.mailbox.receive(t)
	}
	for i := 1; i <= 4; i++ {
		attackers[1].invite(t, "G", fmt.Sprintf("e%d@catch.example", i))
	}
	attackers[2].invite(t, "G", "e1@catch.example")
	require.Equal(t, 16, s.protectedNamespaceRows(t, "invites"), "the flow is nearly all protected counters")

	s.clock.Advance(2*time.Minute + 11*time.Second) // every minute window is over; the ceiling counts again
	victim.invite(t, "Kim", "kim@example.com")
	s.mailbox.receive(t)
}
