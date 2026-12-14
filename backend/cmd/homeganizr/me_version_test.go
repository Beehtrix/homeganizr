package main

import (
	"net/http"
	"sync"
	"testing"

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
