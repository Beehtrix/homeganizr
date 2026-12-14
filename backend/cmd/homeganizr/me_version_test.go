package main

import (
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
)

// The version of Me is counted by the database: it goes up with each change
// that Me shows, and two copies with the same version are the same.

func getMe(t *testing.T, s appStack, c *http.Cookie) gen.Me {
	t.Helper()
	rec := s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(c))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	return decodeMe(t, rec)
}

func saveMe(t *testing.T, s appStack, c *http.Cookie, body string) gen.Me {
	t.Helper()
	rec := s.call(t, http.MethodPatch, "/api/v1/me", body, "Cookie", cookieHeader(c))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	return decodeMe(t, rec)
}

func TestEveryChangeThatMeShowsRaisesItsVersion(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	adaCookie := s.createHousehold(t, "ada@example.com", "en")
	ada := tasksAPI{s, adaCookie}
	kimCookie, _ := s.inviteMember(t, membersAPI{s, adaCookie}, "Kim", "kim@example.com")

	v := getMe(t, s, adaCookie).Version
	assert.GreaterOrEqual(t, v, 1)
	assert.Equal(t, v, getMe(t, s, adaCookie).Version, "a read changes nothing")

	me := saveMe(t, s, adaCookie, `{"language":"fr"}`)
	assert.Greater(t, me.Version, v, "language")
	v = me.Version
	assert.Equal(t, v, getMe(t, s, adaCookie).Version, "the answer to the save is what a read returns")

	me = saveMe(t, s, adaCookie, `{"time_format":"h24"}`)
	assert.Greater(t, me.Version, v, "time format")
	v = me.Version

	kimBefore := getMe(t, s, kimCookie)

	// The household's time zone is part of Me, for every member of it.
	ada.changeZone(t, "Pacific/Auckland")
	adaNow := getMe(t, s, adaCookie)
	assert.Equal(t, "Pacific/Auckland", adaNow.Household.TimeZone)
	assert.Greater(t, adaNow.Version, v, "the owner's view of the time zone")
	kimNow := getMe(t, s, kimCookie)
	assert.Equal(t, "Pacific/Auckland", kimNow.Household.TimeZone)
	assert.Greater(t, kimNow.Version, kimBefore.Version, "another member's view of the time zone")

	// Something Me does not show leaves the version as it is: the time of the
	// next roll forward moves with each visit.
	_, err := s.superuser.Exec(t.Context(), `UPDATE households SET roll_forward_at = now() + interval '1 day'`)
	require.NoError(t, err)
	assert.Equal(t, kimNow.Version, getMe(t, s, kimCookie).Version)
}

func TestTheSaveAnswerAndTheLiveMessageCarryTheSameVersion(t *testing.T) {
	s := newLiveStack(t, liveConfig())
	ada := s.createHousehold(t, "ada@example.com", "en")
	conn := s.open(t, ada)

	answer := saveMe(t, s.appStack, ada, `{"language":"es"}`)
	m := conn.next(t)
	require.Equal(t, "me.updated", m.typ)
	got, err := m.msg.AsWSMeUpdated()
	require.NoError(t, err)
	assert.Equal(t, answer.Version, got.Me.Version)
	assert.Equal(t, answer, got.Me)
}

// Two saves of one member at the same moment get two versions, in the order
// they commit, and a read afterwards returns the higher. A client that keeps
// the higher version ends on the later save, whichever message came first.
func TestSavesAtTheSameMomentAreCountedInOrder(t *testing.T) {
	s := newLiveStack(t, liveConfig())
	ada := s.createHousehold(t, "ada@example.com", "en")
	phone := s.signIn(t, "ada@example.com")
	conn := s.open(t, ada)

	const saves = 12
	answers := make([]gen.Me, saves)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range saves {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c := ada
			if i%2 == 1 {
				c = phone
			}
			body := `{"language":"fr"}`
			if i%2 == 1 {
				body = `{"language":"es"}`
			}
			<-start
			rec := s.call(t, http.MethodPatch, "/api/v1/me", body, "Cookie", cookieHeader(c))
			if rec.Code == http.StatusOK {
				answers[i] = decodeMe(t, rec)
			}
		}()
	}
	close(start)
	wg.Wait()

	seen := map[int]gen.Language{}
	var highest int
	for _, a := range answers {
		require.NotZero(t, a.Version, "every save answered")
		_, dup := seen[a.Version]
		assert.False(t, dup, "version %d given twice", a.Version)
		seen[a.Version] = a.Member.Language
		highest = max(highest, a.Version)
	}

	// The messages carry the same versions as the answers.
	for range saves {
		m := conn.next(t)
		require.Equal(t, "me.updated", m.typ)
		got, err := m.msg.AsWSMeUpdated()
		require.NoError(t, err)
		lang, ok := seen[got.Me.Version]
		require.True(t, ok, "a message carries the version of a save")
		assert.Equal(t, lang, got.Me.Member.Language, "one version, one Me")
	}

	// The read afterwards is the highest, and it is the last save's Me.
	read := getMe(t, s.appStack, ada)
	assert.Equal(t, highest, read.Version)
	assert.Equal(t, seen[highest], read.Member.Language)
}

// A member who joins while the owner changes the time zone gets one version
// for one state of Me. The join is held at its commit, after it has inserted
// the member and read the household (a deferred trigger of the test waits for
// an advisory lock that the test holds), and the zone change is sent
// meanwhile. The join takes the household's row before it inserts the member,
// so the zone change waits for the join, and its trigger then moves the new
// member too: the join's answer and the read after are two versions, never
// one version with two zones.
func TestAJoinDuringAZoneChangeNeverSharesOneVersionBetweenTwoZones(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	adaCookie := s.createHousehold(t, "ada@example.com", "en")
	ada := tasksAPI{s, adaCookie}
	membersAPI{s, adaCookie}.invite(t, "Kim", "kim@example.com")
	token := inviteToken(t, s.mailbox.receive(t))

	ctx := t.Context()
	const key = 424242
	_, err := s.superuser.Exec(ctx, `
		CREATE FUNCTION public.test_hold_commit() RETURNS trigger LANGUAGE plpgsql AS
		$$ BEGIN PERFORM pg_advisory_xact_lock(424242); RETURN NULL; END $$;
		CREATE CONSTRAINT TRIGGER test_hold_commit AFTER INSERT ON public.members
			DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.test_hold_commit()`)
	require.NoError(t, err)
	conn, err := s.superuser.Acquire(ctx)
	require.NoError(t, err)
	_, err = conn.Exec(ctx, `SELECT pg_advisory_lock($1)`, key)
	require.NoError(t, err)
	released := false
	release := func() {
		if !released {
			released = true
			_, err := conn.Exec(ctx, `SELECT pg_advisory_unlock($1)`, key)
			assert.NoError(t, err)
			conn.Release()
		}
	}
	t.Cleanup(release)

	type joined struct {
		cookie *http.Cookie
		me     gen.Me
	}
	joinDone := make(chan joined, 1)
	go func() {
		rec := s.call(t, http.MethodPost, acceptInvitePath, confirmBody(t, token, testPassword))
		if !assert.Equal(t, http.StatusCreated, rec.Code, rec.Body.String()) {
			joinDone <- joined{}
			return
		}
		joinDone <- joined{sessionCookie(rec), decodeMe(t, rec)}
	}()
	require.Eventually(t, func() bool {
		var n int
		err := s.superuser.QueryRow(ctx, `SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`).Scan(&n)
		return err == nil && n == 1
	}, 5*time.Second, 10*time.Millisecond, "the join is held at its commit")

	zoneDone := make(chan struct{})
	go func() {
		defer close(zoneDone)
		rec := ada.do(t, http.MethodPatch, householdPath, zoneBody("Asia/Tokyo"))
		assert.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	}()
	// Without the join's hold on the household the zone change commits now;
	// with it, it waits for a lock. Release the join only when one of the two
	// is so, never after a fixed wait.
	zoneWaits := false
	require.Eventually(t, func() bool {
		select {
		case <-zoneDone:
			return true
		default:
		}
		var n int
		err := s.superuser.QueryRow(ctx, `
			SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND pid <> pg_backend_pid()
				AND wait_event_type = 'Lock' AND query ILIKE '%UPDATE households%SET time_zone%'`).Scan(&n)
		zoneWaits = err == nil && n == 1
		return zoneWaits
	}, 10*time.Second, 10*time.Millisecond,
		"the zone change neither finished nor waits for a lock on the household: the test cannot tell whether the join holds the household")
	if !zoneWaits {
		t.Log("the zone change committed while the join was held")
	}
	release()
	j := <-joinDone
	require.NotNil(t, j.cookie)
	<-zoneDone

	read := getMe(t, s, j.cookie)
	assert.Equal(t, "Asia/Tokyo", read.Household.TimeZone)
	if read.Version == j.me.Version {
		assert.Equal(t, j.me.Household.TimeZone, read.Household.TimeZone,
			"version %d names two zones: %s in the join's answer, %s in the read",
			read.Version, j.me.Household.TimeZone, read.Household.TimeZone)
	}
	assert.Greater(t, read.Version, j.me.Version, "the zone change committed after the join")
}

// Saves of a member and changes of the household's time zone, all at once.
// Two different states of Me never share a version, and a read afterwards
// returns the highest version seen with the state of the last commit.
func TestSavesAndZoneChangesAtTheSameMomentKeepOneStatePerVersion(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	adaCookie := s.createHousehold(t, "ada@example.com", "en")
	ada := tasksAPI{s, adaCookie}
	kimCookie, _ := s.inviteMember(t, membersAPI{s, adaCookie}, "Kim", "kim@example.com")

	type state struct {
		language, timeFormat, zone string
	}
	var (
		mu      sync.Mutex
		seen    = map[int]state{}
		highest int
	)
	note := func(me gen.Me) {
		st := state{string(me.Member.Language), string(me.Member.TimeFormat), me.Household.TimeZone}
		mu.Lock()
		defer mu.Unlock()
		if prev, ok := seen[me.Version]; ok {
			assert.Equal(t, prev, st, "version %d names two different states of Me", me.Version)
		}
		seen[me.Version] = st
		highest = max(highest, me.Version)
	}
	read := func() gen.Me {
		rec := s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(kimCookie))
		if !assert.Equal(t, http.StatusOK, rec.Code, rec.Body.String()) {
			return gen.Me{}
		}
		return decodeMe(t, rec)
	}

	zones := []string{"Asia/Tokyo", "America/New_York", "Pacific/Auckland", "Europe/Paris", "Africa/Cairo"}
	zones = append(zones, zones...)
	zones = append(zones, "Asia/Tokyo")
	languages := []string{"fr", "es", "en"}
	var wg sync.WaitGroup
	start := make(chan struct{})
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-start
		for _, z := range zones {
			rec := ada.do(t, http.MethodPatch, householdPath, zoneBody(z))
			assert.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		}
	}()
	for i := range 3 {
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			for j := range 12 {
				body := `{"language":"` + languages[(i+j)%3] + `"}`
				rec := s.call(t, http.MethodPatch, "/api/v1/me", body, "Cookie", cookieHeader(kimCookie))
				if assert.Equal(t, http.StatusOK, rec.Code, rec.Body.String()) {
					note(decodeMe(t, rec))
				}
			}
		}()
		go func() {
			defer wg.Done()
			<-start
			for range 30 {
				if me := read(); me.Version != 0 {
					note(me)
				}
			}
		}()
	}
	close(start)
	wg.Wait()

	last := read()
	note(last)
	mu.Lock()
	defer mu.Unlock()
	assert.Equal(t, highest, last.Version, "a read after everything has the highest version")
	assert.Equal(t, "Asia/Tokyo", last.Household.TimeZone)
}

// The owner-run trigger that adds one to the versions of a household's members
// when its time zone changes reaches that household only.
func TestAZoneChangeLeavesTheVersionsOfAnotherHouseholdAsTheyWere(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	adaCookie := s.createHousehold(t, "ada@example.com", "en")
	ada := tasksAPI{s, adaCookie}
	_, _ = s.inviteMember(t, membersAPI{s, adaCookie}, "Kim", "kim@example.com")
	bobCookie := s.createHousehold(t, "bob@example.com", "en")
	bob := tasksAPI{s, bobCookie}
	_, _ = s.inviteMember(t, membersAPI{s, bobCookie}, "Lee", "lee@example.com")

	versions := func(household string) map[string]int {
		rows, err := s.superuser.Query(t.Context(), `SELECT id::text, version FROM members WHERE household_id = $1`, household)
		require.NoError(t, err)
		out := map[string]int{}
		for rows.Next() {
			var id string
			var v int
			require.NoError(t, rows.Scan(&id, &v))
			out[id] = v
		}
		require.NoError(t, rows.Err())
		return out
	}
	adaBefore, bobBefore := versions(ada.householdID(t)), versions(bob.householdID(t))
	require.Len(t, adaBefore, 2)
	require.Len(t, bobBefore, 2)

	ada.changeZone(t, "Pacific/Auckland")

	assert.Equal(t, bobBefore, versions(bob.householdID(t)), "the other household's members keep their versions")
	for id, v := range versions(ada.householdID(t)) {
		assert.Greater(t, v, adaBefore[id], "every member of the household that changed")
	}
}
