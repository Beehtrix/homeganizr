package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
)

// The owner changes the household's time zone, through the app as serve
// wires it, against PostgreSQL. The clock is handed to the code: nothing
// sleeps.

const householdPath = "/api/v1/household"

func zoneBody(zone string) string { return fmt.Sprintf(`{"time_zone":%q}`, zone) }

// household is the household as /me shows it.
func (a tasksAPI) household(t *testing.T) gen.Household {
	t.Helper()
	return decodeMe(t, a.do(t, http.MethodGet, "/api/v1/me", "")).Household
}

func (a tasksAPI) changeZone(t *testing.T, zone string) gen.Household {
	t.Helper()
	rec := a.do(t, http.MethodPatch, householdPath, zoneBody(zone))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var h gen.Household
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &h))
	return h
}

func (a tasksAPI) taskRow(t *testing.T, s appStack, title string) []occRow {
	t.Helper()
	var id string
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT id::text FROM tasks WHERE title = $1 AND household_id = $2`, title, a.householdID(t)).Scan(&id))
	return s.occurrenceRows(t, id)
}

func autoDiscard() map[string]any       { return map[string]any{"miss_policy": "autoDiscard"} }
func staysUntilHandled() map[string]any { return map[string]any{"miss_policy": "staysUntilHandled"} }

// Only the owner changes it; a refusal changes nothing; an unknown zone is
// refused as at creation; the zone the household has changes nothing; another
// household is out of reach.
func TestOnlyTheOwnerChangesTheTimeZone(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	adaCookie := s.createHousehold(t, "ada@example.com", "en")
	ada := tasksAPI{s, adaCookie}
	kimCookie, _ := s.inviteMember(t, membersAPI{s, adaCookie}, "Kim", "kim@example.com")
	kim := tasksAPI{s, kimCookie}
	bea := tasksAPI{s, s.createHousehold(t, "bea@example.com", "en")}
	before := s.rollForwardAt(t, ada.householdID(t))

	requireRefusal(t, kim.do(t, http.MethodPatch, householdPath, zoneBody("Asia/Tokyo")), http.StatusForbidden, "not_household_owner")
	requireRefusal(t, kim.do(t, http.MethodPatch, householdPath, zoneBody("Mars/Olympus")), http.StatusForbidden, "not_household_owner")
	assert.Equal(t, "Europe/Paris", ada.household(t).TimeZone, "an ordinary member changed nothing")
	assert.Equal(t, "Europe/Paris", kim.household(t).TimeZone)
	assert.True(t, before.Equal(s.rollForwardAt(t, ada.householdID(t))), "nor when the household is next brought up to date")
	assert.Empty(t, s.logs.Find("household time zone changed"))

	requireRefusal(t, ada.do(t, http.MethodPatch, householdPath, zoneBody("Mars/Olympus")), http.StatusUnprocessableEntity, "invalid_time_zone")
	requireRefusal(t, ada.do(t, http.MethodPatch, householdPath, zoneBody("Local")), http.StatusUnprocessableEntity, "invalid_time_zone")
	requireRefusal(t, ada.do(t, http.MethodPatch, householdPath, `{}`), http.StatusBadRequest, "invalid_request")
	assert.Equal(t, "Europe/Paris", ada.household(t).TimeZone)

	// The zone it already has: success, nothing written, nothing logged.
	assert.Equal(t, "Europe/Paris", ada.changeZone(t, "Europe/Paris").TimeZone)
	assert.True(t, before.Equal(s.rollForwardAt(t, ada.householdID(t))))
	assert.Empty(t, s.logs.Find("household time zone changed"))

	// Another household's owner changes only their own.
	assert.Equal(t, "Asia/Tokyo", bea.changeZone(t, "Asia/Tokyo").TimeZone)
	assert.Equal(t, "Europe/Paris", ada.household(t).TimeZone)
	assert.Equal(t, "Asia/Tokyo", bea.household(t).TimeZone)

	// Not signed in.
	requireRefusal(t, s.call(t, http.MethodPatch, householdPath, zoneBody("Asia/Tokyo")), http.StatusUnauthorized, "not_signed_in")

	line := s.logs.One("household time zone changed")
	assert.Equal(t, "INFO", line.Level)
	assert.NotContains(t, fmt.Sprint(line.Attrs), "Tokyo", "no zone, nothing about a place, in the log")
}

// A zone already on a later day: the household is brought up to date at
// once, as at a day's end.
func TestChangingToALaterDayEndsTheDaysInBetween(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	// 15:00 UTC on the 5th: the 5th in Paris, the 6th in Auckland (UTC+13).
	s.clock.set(time.Date(2026, 12, 5, 15, 0, 0, 0, time.UTC))
	ada := tasksAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	ada.create(t, taskBody(t, "Auto", "scheduledDay", "2026-12-05", autoDiscard()))
	ada.create(t, taskBody(t, "Stays", "scheduledDay", "2026-12-05", staysUntilHandled()))
	ada.create(t, taskBody(t, "Tomorrow", "scheduledDay", "2026-12-06", autoDiscard()))
	n := ada.now(t)
	assert.Equal(t, "2026-12-05", n.Today)
	assert.ElementsMatch(t, []string{"Auto", "Stays"}, titles(n.DueToday))

	assert.Equal(t, "Pacific/Auckland", ada.changeZone(t, "Pacific/Auckland").TimeZone)

	assert.Equal(t, "Pacific/Auckland", ada.household(t).TimeZone)
	n = ada.now(t)
	assert.Equal(t, "2026-12-06", n.Today, "Now's today is the new zone's")
	assert.Equal(t, []string{"Tomorrow"}, titles(n.DueToday), "dated the 6th, as written")
	assert.Equal(t, []string{"Stays"}, titles(n.StillOpen), "stays until handled stays")
	auto := ada.taskRow(t, s, "Auto")
	require.Len(t, auto, 1)
	assert.Equal(t, "expired", auto[0].State)
	assert.Equal(t, "2026-12-05", auto[0].Due, "dates are not converted")
	assert.Equal(t, "2026-12-05", auto[0].ActedOn, "expired on its own day")
	assert.False(t, auto[0].ByMember)
	assert.Equal(t, "open", openRow(ada.taskRow(t, s, "Stays")).State)
	assert.Equal(t, "2026-12-05", openRow(ada.taskRow(t, s, "Stays")).Due)
	assert.True(t, firstMomentOf(t, "2026-12-07", mustZone(t, "Pacific/Auckland")).Equal(s.rollForwardAt(t, ada.householdID(t))),
		"the next visit is the new zone's next day start")

	// Visiting again changes nothing.
	s.rollForward(t)
	assert.Equal(t, "expired", ada.taskRow(t, s, "Auto")[0].State)
	assert.Len(t, s.logs.Find("household time zone changed"), 1)
}

func mustZone(t *testing.T, name string) *time.Location {
	t.Helper()
	loc, err := time.LoadLocation(name)
	require.NoError(t, err)
	return loc
}

// A zone still on the previous day: nothing returns, nothing done changes,
// and the day that begins again ends once.
func TestChangingToAnEarlierDayBringsNothingBack(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	// 09:00 UTC on the 5th: the 5th in Paris, 22:00 on the 4th in Pago Pago.
	s.clock.set(time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC))
	ada := tasksAPI{s, s.householdIn(t, "ada@example.com", "Europe/Paris").cookie}
	pago := mustZone(t, "Pacific/Pago_Pago")

	ada.create(t, taskBody(t, "Auto", "scheduledDay", "2026-12-05", autoDiscard()))
	ada.create(t, taskBody(t, "Done", "scheduledDay", "2026-12-05", staysUntilHandled()))
	daily := ada.create(t, calendarBody(t, "Daily", "2026-12-05", nil, "", ""))
	for _, r := range ada.now(t).DueToday {
		if r.Title == "Done" {
			require.Equal(t, http.StatusOK, ada.do(t, http.MethodPost, occurrencePath(r.OccurrenceID, "complete"), "").Code)
		}
	}
	// Paris midnight passes: the daily task's 5th expires, its 6th opens.
	s.clock.set(time.Date(2026, 12, 5, 23, 30, 0, 0, time.UTC))
	assert.Equal(t, "2026-12-06", ada.now(t).Today)
	s.rollForward(t)
	require.Equal(t, 1, countState(s.occurrenceRows(t, daily.ID), "expired"))
	require.Equal(t, "expired", ada.taskRow(t, s, "Auto")[0].State)

	// 23:30 UTC is 12:30 on the 5th in Pago Pago.
	ada.changeZone(t, "Pacific/Pago_Pago")
	n := ada.now(t)
	assert.Equal(t, "2026-12-05", n.Today, "the earlier day again")
	assert.Empty(t, titles(n.DueToday), "the daily task's 6th is tomorrow; the expired 5th did not come back")
	assert.Equal(t, "expired", ada.taskRow(t, s, "Auto")[0].State, "nothing that left a list comes back")
	assert.Equal(t, "done", ada.taskRow(t, s, "Done")[0].State, "done stays done")
	assert.Equal(t, "2026-12-05", ada.taskRow(t, s, "Done")[0].ActedOn, "on the day it was done")
	rows := s.occurrenceRows(t, daily.ID)
	assert.Equal(t, 1, countState(rows, "expired"))
	assert.Equal(t, "2026-12-06", openRow(rows).Due)
	assert.True(t, firstMomentOf(t, "2026-12-06", pago).Equal(s.rollForwardAt(t, ada.householdID(t))),
		"the next visit is at the new zone's midnight, later than the stored one")

	// That zone's midnight: the 6th is today, nothing ends.
	s.clock.set(firstMomentOf(t, "2026-12-06", pago).Add(time.Second))
	s.rollForward(t)
	n = ada.now(t)
	assert.Equal(t, "2026-12-06", n.Today)
	assert.Equal(t, []string{"Daily"}, titles(n.DueToday))
	rows = s.occurrenceRows(t, daily.ID)
	assert.Equal(t, 1, countState(rows, "expired"), "nothing ends twice")
	assert.Equal(t, "2026-12-06", openRow(rows).Due)

	// The 6th ends once, at the new zone's midnight.
	s.clock.set(firstMomentOf(t, "2026-12-07", pago).Add(time.Second))
	s.rollForward(t)
	s.rollForward(t)
	rows = s.occurrenceRows(t, daily.ID)
	assert.Equal(t, 2, countState(rows, "expired"), "the 5th and the 6th, each once")
	assert.Equal(t, "2026-12-07", openRow(rows).Due)
}

// Moving to a zone that is ahead but on the same day brings the next day
// start nearer than the one stored: it must be recorded, not kept.
func TestTheNextVisitMovesToTheNewZonesDayStart(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	s.clock.set(time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC))
	ada := tasksAPI{s, s.householdIn(t, "ada@example.com", "Europe/Paris").cookie}
	id := ada.householdID(t)
	ada.now(t)
	s.rollForward(t)
	paris := s.rollForwardAt(t, id)
	assert.True(t, time.Date(2026, 12, 5, 23, 0, 0, 0, time.UTC).Equal(paris), "Paris midnight: %s", paris)

	ada.changeZone(t, "Asia/Kolkata") // 14:30 on the 5th
	kolkata := s.rollForwardAt(t, id)
	assert.True(t, time.Date(2026, 12, 5, 18, 30, 0, 0, time.UTC).Equal(kolkata), "Kolkata midnight: %s", kolkata)
	assert.True(t, kolkata.Before(paris), "earlier than the stored time, which a job's write would have kept")

	// Then back to Paris, and to a zone a day behind.
	ada.changeZone(t, "Europe/Paris")
	assert.True(t, paris.Equal(s.rollForwardAt(t, id)))
	ada.changeZone(t, "Pacific/Pago_Pago")
	assert.True(t, firstMomentOf(t, "2026-12-05", mustZone(t, "Pacific/Pago_Pago")).Equal(s.rollForwardAt(t, id)))
}

// The members list says who the owner is; the agent's member list carries it;
// the time zone has no tool.
func TestTheMemberListMarksTheOwnerAndAgentsCannotChangeTheZone(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	adaCookie := s.createHousehold(t, "ada@example.com", "en")
	ada := membersAPI{s, adaCookie}
	kimCookie, kimMe := s.inviteMember(t, ada, "Kim", "kim@example.com")
	adaMe := decodeMe(t, ada.do(t, http.MethodGet, "/api/v1/me", ""))

	for _, who := range []membersAPI{ada, {s, kimCookie}} {
		members := who.members(t)
		require.Len(t, members, 2)
		assert.Equal(t, adaMe.Member.Id, members[0].Id)
		assert.True(t, members[0].Owner)
		assert.Equal(t, kimMe.Member.Id, members[1].Id)
		assert.False(t, members[1].Owner)
	}
	raw := ada.do(t, http.MethodGet, "/api/v1/members", "").Body.String()
	assert.Contains(t, raw, `"owner":true`)
	assert.Contains(t, raw, `"owner":false`)

	token := agentsAPI{s, kimCookie}.create(t, `{"name":"bot","access":"read_write"}`)
	session := agent(t, s.served(t), token.Secret)
	assert.Contains(t, listTools(t, session), "list_members")
	assert.NotContains(t, listTools(t, session), "update_household")
	isError, text := useTool(t, session, "list_members", nil)
	require.False(t, isError, text)
	var listed []struct {
		ID    string `json:"id"`
		Owner bool   `json:"owner"`
	}
	require.NoError(t, json.Unmarshal([]byte(text), &listed), text)
	require.Len(t, listed, 2)
	assert.Equal(t, adaMe.Member.Id.String(), listed[0].ID)
	assert.True(t, listed[0].Owner)
	assert.False(t, listed[1].Owner)

	// A token is honoured on the agent endpoint only.
	rec := s.call(t, http.MethodPatch, householdPath, zoneBody("Asia/Tokyo"), "Authorization", "Bearer "+token.Secret)
	assert.Equal(t, http.StatusUnauthorized, rec.Code, rec.Body.String())
}

// Every open screen of the household learns of it; a change that changes
// nothing sends nothing.
func TestTheTimeZoneChangeIsLive(t *testing.T) {
	s := newLiveStack(t, liveConfig())
	s.alignInviteClock(t)
	owner := membersAPI{s.appStack, s.createHousehold(t, "ada@example.com", "en")}
	kimCookie, _ := s.inviteMember(t, owner, "Kim", "kim@example.com")
	ada := tasksAPI{s.appStack, owner.cookie}
	adaLive, kimLive := s.open(t, owner.cookie), s.open(t, kimCookie)

	ada.changeZone(t, "Europe/Paris") // the same: nothing
	ada.changeZone(t, "Asia/Tokyo")
	for _, l := range []*liveClient{adaLive, kimLive} {
		m := l.next(t)
		assert.Equal(t, "household.changed", m.typ, "the first message: nothing came for the same zone")
		assert.JSONEq(t, `{"type":"household.changed"}`, string(m.raw), "a signal, nothing else")
		assert.Equal(t, "tasks.changed", l.next(t).typ, "the lists are read again in the new zone")
	}
}

const stillDue = "tasks not brought up to date after a time zone change; the household stays due"

// walkCannotRun arranges the household as in the later-day test (the 5th in
// Paris, the 6th in Auckland), with an auto-discard task of the 5th that the
// change must end.
func walkCannotRun(t *testing.T) (appStack, tasksAPI, string) {
	t.Helper()
	// A request may last longer than the 2 seconds a walk waits for another.
	cfg := testHTTPConfig()
	cfg.RequestTimeout = 10 * time.Second
	s := newAppStack(t, appConfig(cfg))
	s.clock.set(time.Date(2026, 12, 5, 15, 0, 0, 0, time.UTC))
	ada := tasksAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	ada.create(t, taskBody(t, "Auto", "scheduledDay", "2026-12-05", autoDiscard()))
	return s, ada, ada.householdID(t)
}

// finish is what the job and Now do afterwards: the day is brought up to
// date, and the next visit is the new zone's next day start.
func finish(t *testing.T, s appStack, ada tasksAPI, household string) {
	t.Helper()
	assert.Equal(t, "2026-12-06", ada.now(t).Today)
	assert.Equal(t, "expired", ada.taskRow(t, s, "Auto")[0].State)
	// The test's clock runs behind the database's, so the mark the change left
	// ("now", by the database) is later than any day start by the test's clock,
	// and the job's write never moves it back: put it where the two clocks
	// agreeing would have it.
	_, err := s.superuser.Exec(t.Context(), `UPDATE households SET roll_forward_at = '2026-12-01T00:00:00Z' WHERE id = $1`, household)
	require.NoError(t, err)
	s.rollForward(t)
	assert.True(t, firstMomentOf(t, "2026-12-07", mustZone(t, "Pacific/Auckland")).Equal(s.rollForwardAt(t, household)))
}

// The roll forward cannot run when the zone changes (another walk holds the
// household): the zone is still changed, the answer says so, the household
// stays due, a warning is logged, and Now and the job finish the work.
func TestTheTimeZoneChangeStandsWhenTheWalkIsBusy(t *testing.T) {
	s, ada, household := walkCannotRun(t)

	// Another instance's walk: the session-level lock the walk asks for.
	conn, err := s.superuser.Acquire(t.Context())
	require.NoError(t, err)
	released := false
	release := func() {
		if !released {
			released = true
			_, _ = conn.Exec(t.Context(), `SELECT pg_advisory_unlock(hashtextextended('homeganizr.roll_forward:' || $1::text, 0))`, household)
			conn.Release()
		}
	}
	t.Cleanup(release)
	_, err = conn.Exec(t.Context(), `SELECT pg_advisory_lock(hashtextextended('homeganizr.roll_forward:' || $1::text, 0))`, household)
	require.NoError(t, err)

	before := s.databaseNow(t)
	assert.Equal(t, "Pacific/Auckland", ada.changeZone(t, "Pacific/Auckland").TimeZone, "the answer is the new zone")
	assert.Equal(t, "Pacific/Auckland", ada.household(t).TimeZone)
	assert.False(t, s.rollForwardAt(t, household).Before(before), "still due from the change, not moved to a day start: %s", s.rollForwardAt(t, household))
	assert.Equal(t, "open", ada.taskRow(t, s, "Auto")[0].State, "nothing was rolled")
	warn := s.logs.One(stillDue)
	assert.Equal(t, "WARN", warn.Level)
	assert.NotContains(t, fmt.Sprint(warn.Attrs), "Auckland")

	release()
	finish(t, s, ada, household)
}

// A task that cannot be brought up to date does not leave the household
// marked as up to date: the zone is changed, the household stays due, and the
// next visit retries.
func TestTheTimeZoneChangeStandsWhenATaskFails(t *testing.T) {
	s, ada, household := walkCannotRun(t)
	for _, sql := range []string{
		`CREATE FUNCTION fail_expiry() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cannot expire'; END $$`,
		`CREATE TRIGGER fail_expiry BEFORE UPDATE ON occurrences FOR EACH ROW WHEN (NEW.state = 'expired') EXECUTE FUNCTION fail_expiry()`,
	} {
		_, err := s.superuser.Exec(t.Context(), sql)
		require.NoError(t, err)
	}

	before := s.databaseNow(t)
	assert.Equal(t, "Pacific/Auckland", ada.changeZone(t, "Pacific/Auckland").TimeZone, "the answer is the new zone")
	assert.False(t, s.rollForwardAt(t, household).Before(before), "still due, not moved to a day start: %s", s.rollForwardAt(t, household))
	assert.Equal(t, "open", ada.taskRow(t, s, "Auto")[0].State)
	assert.Len(t, s.logs.Find("bringing a task up to date failed"), 1)
	warn := s.logs.One(stillDue)
	assert.Equal(t, "WARN", warn.Level)
	assert.InDelta(t, 1, warn.Attrs["tasks_failed"], 0)

	_, err := s.superuser.Exec(t.Context(), `DROP TRIGGER fail_expiry ON occurrences; DROP FUNCTION fail_expiry()`)
	require.NoError(t, err)
	finish(t, s, ada, household)
}
