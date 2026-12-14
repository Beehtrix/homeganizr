package main

import (
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/config"
)

// The caps on invite mail: a day for one household, an hour for the whole
// deployment, and one mailbox whatever tag follows a plus sign.

// mailCaps is the count of each counter of one invite message, or -1 when
// the counter has no row.
type mailCaps struct{ pair, hour, day, deployment, delivery int }

// household returns the id of the household a cookie belongs to.
func (a membersAPI) household(t *testing.T) uuid.UUID {
	t.Helper()
	return decodeMe(t, a.do(t, http.MethodGet, "/api/v1/me", "")).Household.Id
}

func (s appStack) counterHits(t *testing.T, limit, value string) int {
	t.Helper()
	key := sha256.Sum256([]byte("homeganizr rate limit\x00" + limit + "\x00" + value))
	var hits int
	err := s.superuser.QueryRow(t.Context(), `SELECT hits FROM rate_limits WHERE key = $1`, key[:]).Scan(&hits)
	if err != nil {
		return -1
	}
	return hits
}

func (a membersAPI) caps(t *testing.T, mailbox string) mailCaps {
	t.Helper()
	h := a.household(t).String()
	return mailCaps{
		pair:       a.s.counterHits(t, "invite_household_recipient", h+"\x00"+mailbox),
		hour:       a.s.counterHits(t, "invite_household", h),
		day:        a.s.counterHits(t, "invite_household_daily", h),
		deployment: a.s.counterHits(t, "invite_deployment", ""),
		delivery:   a.s.counterHits(t, "invite_recipient", mailbox),
	}
}

func (a membersAPI) tryInvite(t *testing.T, email string) *httptest.ResponseRecorder {
	t.Helper()
	return a.do(t, http.MethodPost, "/api/v1/invites", inviteBody(t, "Guest", email))
}

func (a membersAPI) tryResend(t *testing.T, id uuid.UUID) *httptest.ResponseRecorder {
	t.Helper()
	return a.do(t, http.MethodPost, "/api/v1/invites/"+id.String()+"/resend", "")
}

// requireSameAnswer fails unless two refusals are the same to the byte, the
// wait included.
func requireSameAnswer(t *testing.T, a, b *httptest.ResponseRecorder) {
	t.Helper()
	assert.Equal(t, a.Code, b.Code)
	assert.JSONEq(t, a.Body.String(), b.Body.String())
	assert.Equal(t, a.Header().Get("Retry-After"), b.Header().Get("Retry-After"))
	assert.NotEmpty(t, a.Header().Get("Retry-After"))
}

func capsConfig(daily, deployment int) config.Config {
	cfg := appConfig(testHTTPConfig())
	cfg.Invites.HouseholdMailLimit = 1000
	cfg.Invites.HouseholdDailyMailLimit = daily
	cfg.Invites.DeploymentMailLimit = deployment
	return cfg
}

// A household sends 30 messages in 24 hours from its first, for a new invite
// and for sending again alike; the count survives a sweep after two hours and
// the counter is deleted once its window is over.
func TestAHouseholdsInviteMailIsLimitedToADay(t *testing.T) {
	s := newInviteAppStack(t, capsConfig(3, 1000))
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	first := ada.invite(t, "Kim", "kim@example.com")
	s.mailbox.receive(t)
	for _, e := range []string{"lou@example.com", "max@example.com"} {
		s.clock.Advance(2 * time.Minute)
		ada.invite(t, "Guest", e)
		s.mailbox.receive(t)
	}
	s.clock.Advance(2 * time.Minute)
	before := ada.caps(t, "nan@example.com")
	require.Equal(t, 3, before.day)

	// The fourth message is refused, as a new invite and as sending again.
	rec := ada.tryInvite(t, "nan@example.com")
	e := requireRefusal(t, rec, http.StatusTooManyRequests, "invite_daily_limit")
	assert.Equal(t, "No more invites can be sent from this household today. Try again tomorrow.", e.Message)
	assert.NotEmpty(t, rec.Header().Get("Retry-After"))
	requireRefusal(t, ada.tryResend(t, first.Id), http.StatusTooManyRequests, "invite_daily_limit")
	noMail(t, s.mailbox)
	assert.Len(t, ada.invites(t), 3, "nothing was stored")
	assert.Equal(t, before, ada.caps(t, "nan@example.com"), "nothing stays counted")
	assert.Equal(t, 3, ada.caps(t, "kim@example.com").day)

	// A sweep two hours on deletes the hour's and minute's counters, not the
	// day's, and the limit still holds.
	s.clock.Advance(2 * time.Hour)
	_, err := s.sweeper.Accounts.Sweep(t.Context())
	require.NoError(t, err)
	assert.Equal(t, 1, s.namespaceRows(t, "invites"), "only the household's day is left")
	assert.Equal(t, 3, ada.caps(t, "nan@example.com").day)
	requireRefusal(t, ada.tryInvite(t, "nan@example.com"), http.StatusTooManyRequests, "invite_daily_limit")
	requireRefusal(t, ada.tryResend(t, first.Id), http.StatusTooManyRequests, "invite_daily_limit")

	// Once the day is over and a sweep has run, nothing is left, and mail
	// goes out again.
	s.clock.Advance(23 * time.Hour)
	_, err = s.sweeper.Accounts.Sweep(t.Context())
	require.NoError(t, err)
	assert.Zero(t, s.namespaceRows(t, "invites"))
	ada.invite(t, "Nan", "nan@example.com")
	s.mailbox.receive(t)
	assert.Equal(t, 1, ada.caps(t, "nan@example.com").day, "a new day starts")
}

// All households together send at most the deployment's limit in an hour; the
// answer is the same for every household, mail goes out again after the hour,
// and the operator is told once.
func TestTheWholeDeploymentsInviteMailIsLimitedToAnHour(t *testing.T) {
	cfg := capsConfig(100, 3)
	cfg.Sweep.Interval = 10 * time.Minute
	s := newInviteAppStack(t, cfg)
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	bea := membersAPI{s, s.createHousehold(t, "bea@example.com", "en")}
	cara := membersAPI{s, s.createHousehold(t, "cara@example.com", "en")}
	inv := ada.invite(t, "Kim", "kim@example.com")
	s.mailbox.receive(t)
	ada.invite(t, "Lou", "lou@example.com")
	s.mailbox.receive(t)
	bea.invite(t, "Max", "max@example.com")
	s.mailbox.receive(t)
	s.clock.Advance(2 * time.Minute)

	beforeCara := cara.caps(t, "nan@example.com")
	beforeAda := ada.caps(t, "nan@example.com")
	recCara := cara.tryInvite(t, "nan@example.com")
	e := requireRefusal(t, recCara, http.StatusTooManyRequests, "invite_mail_paused")
	assert.Equal(t, "Invite emails are paused for a little while. Try again in an hour.", e.Message)
	recAda := ada.tryInvite(t, "nan@example.com")
	requireRefusal(t, recAda, http.StatusTooManyRequests, "invite_mail_paused")
	requireRefusal(t, ada.tryResend(t, inv.Id), http.StatusTooManyRequests, "invite_mail_paused")
	requireSameAnswer(t, recCara, recAda)
	noMail(t, s.mailbox)
	assert.Empty(t, cara.invites(t), "nothing was stored")
	assert.Len(t, ada.invites(t), 2)
	assert.Equal(t, beforeCara, cara.caps(t, "nan@example.com"), "nothing stays counted")
	assert.Equal(t, beforeAda, ada.caps(t, "nan@example.com"))

	pausedLines := func() []string {
		var paused []string
		for _, l := range s.logs.AtLevel("WARN") {
			if l.Message == "invite mail paused: the deployment's hourly limit is reached" {
				paused = append(paused, fmt.Sprint(l.Attrs))
				assert.NotContains(t, fmt.Sprint(l.Attrs), "example.com")
				assert.NotContains(t, fmt.Sprint(l.Attrs), cara.household(t).String())
				assert.NotContains(t, l.Attrs, "household_id")
				assert.NotContains(t, l.Attrs, "request_id")
			}
		}
		return paused
	}
	assert.Len(t, pausedLines(), 1, "once per sweep interval, not once per refusal")

	// Within the interval the limit refuses again and says nothing more; after
	// it, the operator is told again while the pause lasts.
	s.clock.Advance(5 * time.Minute)
	requireRefusal(t, cara.tryInvite(t, "nan@example.com"), http.StatusTooManyRequests, "invite_mail_paused")
	assert.Len(t, pausedLines(), 1)
	s.clock.Advance(6 * time.Minute)
	requireRefusal(t, cara.tryInvite(t, "nan@example.com"), http.StatusTooManyRequests, "invite_mail_paused")
	assert.Len(t, pausedLines(), 2, "a second line after the sweep interval")

	s.clock.Advance(time.Hour)
	cara.invite(t, "Nan", "nan@example.com")
	s.mailbox.receive(t)
}

// A request that a later refusal ends gives every count back, the day's and
// the deployment's included.
func TestARefusedInviteGivesTheDayAndDeploymentCountsBack(t *testing.T) {
	s := newInviteAppStack(t, capsConfig(10, 10))
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	ada.invite(t, "Kim", "kim@example.com")
	s.mailbox.receive(t)
	s.clock.Advance(2 * time.Minute)
	before := ada.caps(t, "kim@example.com")
	require.Equal(t, 1, before.day)
	require.Equal(t, 1, before.deployment)

	requireRefusal(t, ada.tryInvite(t, "kim@example.com"), http.StatusConflict, "already_invited")
	after := ada.caps(t, "kim@example.com")
	assert.Equal(t, before.day, after.day)
	assert.Equal(t, before.deployment, after.deployment)
	assert.Equal(t, before.hour, after.hour)
	noMail(t, s.mailbox)
}

// More requests than the deployment's limit, from several households at
// once, never send more than the limit.
func TestConcurrentHouseholdsNeverSendMoreThanTheDeploymentLimit(t *testing.T) {
	const households, limit = 8, 5
	s := newInviteAppStack(t, capsConfig(100, limit))
	owners := make([]membersAPI, households)
	for i := range owners {
		owners[i] = membersAPI{s, s.createHousehold(t, fmt.Sprintf("owner%d@example.com", i), "en")}
	}
	codes := make([]int, households)
	errs := make([]string, households)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range owners {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			rec := owners[i].tryInvite(t, fmt.Sprintf("guest%d@example.com", i))
			codes[i] = rec.Code
			if rec.Code != http.StatusCreated {
				errs[i] = decodeError(t, rec).Code
			}
		}()
	}
	close(start)
	wg.Wait()
	created := 0
	for i, c := range codes {
		if c == http.StatusCreated {
			created++
			continue
		}
		assert.Equal(t, http.StatusTooManyRequests, c)
		assert.Equal(t, "invite_mail_paused", errs[i])
	}
	assert.Equal(t, limit, created)
	assert.Equal(t, limit, s.rows(t, "invites"))
	for range limit {
		s.mailbox.receive(t)
	}
	noMail(t, s.mailbox)
	assert.Equal(t, limit, s.counterHits(t, "invite_deployment", ""))
}

// Spellings of one mailbox that differ by a plus tag share the minute of a
// household and the minute of the deployment; the invite keeps the address
// in its stored form, plus tag included.
func TestPlusTaggedSpellingsShareTheMailboxMinute(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	bea := membersAPI{s, s.createHousehold(t, "bea@example.com", "en")}
	inv := ada.invite(t, "Kim", "kim+1@example.com")
	assert.Equal(t, "kim+1@example.com", inv.Email, "the stored form, plus tag included")
	assert.Equal(t, "kim+1@example.com", s.mailbox.receive(t).To)

	// The household's minute.
	requireRefusal(t, ada.tryInvite(t, "kim+2@example.com"), http.StatusTooManyRequests, "too_many_requests")
	assert.Len(t, ada.invites(t), 1)

	// The deployment's minute: another household's invite is stored with its
	// address in its stored form, and no message goes out.
	other := bea.invite(t, "Kim", "kim+2@example.com")
	assert.Equal(t, "kim+2@example.com", other.Email)
	noMail(t, s.mailbox)
	assert.Len(t, bea.invites(t), 1)
	// The message that was not sent is counted all the same: the household's
	// hour and day and the deployment's hour, for it is the bound on what
	// the deployment asks the mail server to do, sent or not.
	got := bea.caps(t, "kim+2@example.com")
	assert.Equal(t, 1, got.hour, "the household's hour counted it")
	assert.Equal(t, 1, got.day, "the household's day counted it")
	assert.Equal(t, 2, got.deployment, "the deployment's hour counted both")

	// A different mailbox is its own.
	bea.invite(t, "Lou", "lou+1@example.com")
	s.mailbox.receive(t)
}

// The household's day and the deployment's hour are not evicted at the
// ceiling while their window runs, though everything that is over is.
func TestTheDayAndDeploymentCountersAreNotEvictedWhileTheirWindowRuns(t *testing.T) {
	cfg := capsConfig(10, 10)
	cfg.Counters.MaxRows = 12
	s := newInviteAppStack(t, cfg)
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	bea := membersAPI{s, s.createHousehold(t, "bea@example.com", "en")}
	ada.invite(t, "Kim", "kim@example.com")
	s.mailbox.receive(t)
	s.clock.Advance(30 * time.Minute)
	// Counters of other people, long over, fill the flow to its ceiling.
	_, err := s.superuser.Exec(t.Context(), `INSERT INTO rate_limits (key, namespace, window_start, hits, ends_at)
		SELECT sha256(convert_to('over ' || i, 'UTF8')), 'invites', $1, 1, $1 FROM generate_series(1, 2) i`,
		s.clock.Now().Add(-time.Hour))
	require.NoError(t, err)
	// And live counters of others, unprotected, whose windows started after
	// the day's and the deployment's: the second step of the eviction takes
	// the oldest first, so an unprotected day counter would go before them.
	_, err = s.superuser.Exec(t.Context(), `INSERT INTO rate_limits (key, namespace, window_start, hits, ends_at)
		SELECT sha256(convert_to('live ' || i, 'UTF8')), 'invites', $1, 1, $2 FROM generate_series(1, 20) i`,
		s.clock.Now().Add(-10*time.Minute), s.clock.Now().Add(time.Hour))
	require.NoError(t, err)
	s.clock.Advance(11 * time.Second) // the ceiling counts again

	bea.invite(t, "Lou", "lou@example.com")
	s.mailbox.receive(t)
	var live int
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT count(*) FROM rate_limits WHERE namespace = 'invites' AND NOT protected AND key IN (SELECT sha256(convert_to('live ' || i, 'UTF8')) FROM generate_series(1, 20) i)`).Scan(&live))
	assert.Less(t, live, 20, "the second step of the eviction ran")
	assert.Equal(t, 1, ada.caps(t, "kim@example.com").day, "the day's counter survived")
	assert.Equal(t, 2, ada.caps(t, "kim@example.com").deployment, "the deployment's counter survived and counted Bea")
	assert.Equal(t, 1, ada.caps(t, "kim@example.com").hour)
	assert.Equal(t, 1, bea.caps(t, "lou@example.com").day)
}

// When the deployment's counter has no row and the flow is at its ceiling
// with nothing it may evict, a message is refused as any request that needs a
// new row, not as a pause that would tell the household something about the
// deployment; nothing stays counted.
func TestAMissingDeploymentCounterAtTheCeilingRefusesAsAnyFullFlow(t *testing.T) {
	cfg := capsConfig(100, 100)
	cfg.Counters.MaxRows = 8
	s := newInviteAppStack(t, cfg)
	ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	inv := ada.invite(t, "Kim", "kim@example.com")
	s.mailbox.receive(t)
	_, err := s.superuser.Exec(t.Context(), `DELETE FROM rate_limits WHERE key = $1`, deploymentKey())
	require.NoError(t, err)
	// Live protected counters of others fill the flow: none may go.
	_, err = s.superuser.Exec(t.Context(), `INSERT INTO rate_limits (key, namespace, protected, window_start, hits, ends_at)
		SELECT sha256(convert_to('held ' || i, 'UTF8')), 'invites', true, $1, 1, $2 FROM generate_series(1, 20) i`,
		s.clock.Now(), s.clock.Now().Add(24*time.Hour))
	require.NoError(t, err)
	s.clock.Advance(2 * time.Minute)

	before := ada.caps(t, "kim@example.com")
	rec := ada.tryResend(t, inv.Id)
	requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_requests")
	assert.NotEmpty(t, rec.Header().Get("Retry-After"))
	noMail(t, s.mailbox)
	assert.Equal(t, before, ada.caps(t, "kim@example.com"), "nothing stays counted")
	assert.Equal(t, -1, s.counterHits(t, "invite_deployment", ""), "no row was made")
}

func deploymentKey() []byte {
	key := sha256.Sum256([]byte("homeganizr rate limit\x00invite_deployment\x00"))
	return key[:]
}

// The answer to a refusal is the same whether or not the address has an
// account.
func TestInviteMailRefusalsAreTheSameWithOrWithoutAnAccount(t *testing.T) {
	for name, cfg := range map[string]config.Config{
		"day":        capsConfig(2, 1000),
		"deployment": capsConfig(1000, 2),
	} {
		t.Run(name, func(t *testing.T) {
			s := newInviteAppStack(t, cfg)
			ada := membersAPI{s, s.createHousehold(t, "ada@example.com", "en")}
			s.createHousehold(t, "member@example.com", "en") // addresses with an account
			s.createHousehold(t, "member2@example.com", "en")
			withAccount := ada.invite(t, "Has", "member@example.com")
			s.mailbox.receive(t) // the message that says the address has an account
			without := ada.invite(t, "None", "nobody@example.com")
			s.mailbox.receive(t)
			s.clock.Advance(2 * time.Minute)

			a := ada.tryInvite(t, "member2@example.com")
			b := ada.tryInvite(t, "nobody2@example.com")
			code := "invite_daily_limit"
			if name == "deployment" {
				code = "invite_mail_paused"
			}
			requireRefusal(t, a, http.StatusTooManyRequests, code)
			requireSameAnswer(t, a, b)
			requireSameAnswer(t, ada.tryResend(t, withAccount.Id), ada.tryResend(t, without.Id))
			noMail(t, s.mailbox)
		})
	}
}
