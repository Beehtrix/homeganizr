package main

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
)

type timedNowRow struct {
	Title     string  `json:"title"`
	TimeOfDay *string `json:"time_of_day"`
}

type timedNow struct {
	DueToday []timedNowRow `json:"due_today"`
	AnyTime  []timedNowRow `json:"any_time"`
}

func timedTitles(rows []timedNowRow) []string {
	out := make([]string, len(rows))
	for i, r := range rows {
		out[i] = r.Title
	}
	return out
}

func (a tasksAPI) timedNow(t *testing.T) timedNow {
	t.Helper()
	rec := a.do(t, http.MethodGet, "/api/v1/now", "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var n timedNow
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &n), rec.Body.String())
	return n
}

// A task's time of day, from creation to Now and back out, through the app
// as serve wires it (Europe/Paris; the clock is 2026-12-05 09:00 UTC).
func TestTimesOfDayFromCreationToNow(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	api := tasksAPI{s, s.createHousehold(t, "ada@example.com", "en")}

	plain := api.create(t, taskBody(t, "No time", "scheduledDay", "2026-12-05", nil))
	rec := api.do(t, http.MethodPost, "/api/v1/tasks", taskBody(t, "Evening", "scheduledDay", "2026-12-05", map[string]any{"time_of_day": "19:30"}))
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"time_of_day":"19:30"`)
	var evening taskView
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &evening))
	// 08:00 has passed in Paris (10:00): accepted all the same.
	api.create(t, taskBody(t, "Morning", "deadline", "2026-12-05", map[string]any{"time_of_day": "08:00"}))
	api.create(t, taskBody(t, "Later", "deadline", "2026-12-09", map[string]any{"time_of_day": "07:00"}))

	now := api.timedNow(t)
	assert.Equal(t, []string{"Morning", "Evening", "No time"}, timedTitles(now.DueToday), "timed first, earliest first")
	require.NotNil(t, now.DueToday[0].TimeOfDay)
	assert.Equal(t, "08:00", *now.DueToday[0].TimeOfDay)
	assert.Nil(t, now.DueToday[2].TimeOfDay, "no time is left out")
	assert.NotContains(t, api.do(t, http.MethodGet, "/api/v1/tasks/"+plain.ID, "").Body.String(), "time_of_day")

	rec = api.do(t, http.MethodGet, "/api/v1/tasks/"+evening.ID, "")
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Contains(t, rec.Body.String(), `"time_of_day":"19:30"`)

	// Changing only the time keeps the occurrence; leaving it out removes it.
	rec = api.do(t, http.MethodPut, "/api/v1/tasks/"+evening.ID, taskBody(t, "Evening", "scheduledDay", "2026-12-05", map[string]any{"time_of_day": "06:15"}))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"time_of_day":"06:15"`)
	assert.Equal(t, []string{"open"}, s.occurrenceStates(t, evening.ID), "the same occurrence, nothing superseded")
	assert.Equal(t, []string{"Evening", "Morning", "No time"}, timedTitles(api.timedNow(t).DueToday))
	rec = api.do(t, http.MethodPut, "/api/v1/tasks/"+evening.ID, taskBody(t, "Evening", "scheduledDay", "2026-12-05", nil))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.NotContains(t, rec.Body.String(), "time_of_day")
	assert.Equal(t, []string{"Morning", "No time", "Evening"}, timedTitles(api.timedNow(t).DueToday))

	// Refusals: not a time, or a time on a task with no date.
	for _, bad := range []string{"7:30", "24:00", "07:30:00", "", "dawn"} {
		e := requireRefusal(t, api.do(t, http.MethodPost, "/api/v1/tasks", taskBody(t, "Bad", "scheduledDay", "2026-12-05", map[string]any{"time_of_day": bad})),
			http.StatusUnprocessableEntity, "invalid_time_of_day")
		assert.Equal(t, i18n.Render(i18n.English, i18n.ErrorInvalidTimeOfDay, nil), e.Message)
	}
	e := requireRefusal(t, api.do(t, http.MethodPost, "/api/v1/tasks", taskBody(t, "Bad", "noDate", "", map[string]any{"time_of_day": "08:00"})),
		http.StatusUnprocessableEntity, "invalid_time_of_day")
	assert.Contains(t, e.Message, "no date")
	requireRefusal(t, api.do(t, http.MethodPut, "/api/v1/tasks/"+plain.ID, taskBody(t, "No time", "noDate", "", map[string]any{"time_of_day": "08:00"})),
		http.StatusUnprocessableEntity, "invalid_time_of_day")
	assert.Len(t, api.timedNow(t).AnyTime, 1, "nothing was saved")

	// The database holds the rule too.
	_, err := s.superuser.Exec(t.Context(), `UPDATE tasks SET one_off_mode = 'no_date', one_off_date = NULL, time_of_day = '08:00' WHERE id = $1`, plain.ID)
	require.Error(t, err)
	_, err = s.superuser.Exec(t.Context(), `UPDATE tasks SET time_of_day = '08:00:30' WHERE id = $1`, plain.ID)
	require.Error(t, err)

	for _, typed := range []string{"Evening", "Morning"} {
		assert.NotContains(t, s.logs.Text(), typed)
	}
}

// The time format: the member's choice, else their language's; the preview
// writes the time in it.
func TestTimeFormatPreference(t *testing.T) {
	s := newPreviewStack(t, testHTTPConfig())
	me := decodeMe(t, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(s.cookie)))
	assert.Equal(t, gen.TimeFormat("h12"), me.Member.TimeFormat, "English: 12-hour")
	assert.Nil(t, me.Member.ChosenTimeFormat, "nothing chosen")

	rec := s.call(t, http.MethodPost, "/api/v1/schedule/preview?timeOfDay=08:00", onceOnSaturday, "Cookie", cookieHeader(s.cookie))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), "at 8:00 AM.")
	requireRefusal(t, s.call(t, http.MethodPost, "/api/v1/schedule/preview?timeOfDay=8am", onceOnSaturday, "Cookie", cookieHeader(s.cookie)),
		http.StatusUnprocessableEntity, "invalid_time_of_day")
	requireRefusal(t, s.call(t, http.MethodPost, "/api/v1/schedule/preview?timeOfDay=08:00", `{"kind":"oneOff","when":{"mode":"noDate"}}`, "Cookie", cookieHeader(s.cookie)),
		http.StatusUnprocessableEntity, "invalid_time_of_day")

	// French follows the language: 24-hour, still not chosen.
	s.setLanguage(t, "fr")
	me = decodeMe(t, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(s.cookie)))
	assert.Equal(t, gen.TimeFormat("h24"), me.Member.TimeFormat)
	assert.Nil(t, me.Member.ChosenTimeFormat)
	e := requireRefusal(t, s.call(t, http.MethodPost, "/api/v1/schedule/preview?timeOfDay=08:00:00", onceOnSaturday, "Cookie", cookieHeader(s.cookie)),
		http.StatusUnprocessableEntity, "invalid_time_of_day")
	assert.Equal(t, i18n.Render(i18n.French, i18n.ErrorInvalidTimeOfDay, nil), e.Message)

	// Chosen, it stays whatever the language.
	rec = s.call(t, http.MethodPatch, "/api/v1/me", `{"time_format":"h12"}`, "Cookie", cookieHeader(s.cookie))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	me = decodeMe(t, rec)
	assert.Equal(t, gen.Language("fr"), me.Member.Language, "the language is kept")
	assert.Equal(t, gen.TimeFormat("h12"), me.Member.TimeFormat)
	require.NotNil(t, me.Member.ChosenTimeFormat)
	assert.Equal(t, gen.TimeFormat("h12"), *me.Member.ChosenTimeFormat)

	s.setLanguage(t, "es")
	me = decodeMe(t, s.call(t, http.MethodGet, "/api/v1/me", "", "Cookie", cookieHeader(s.cookie)))
	assert.Equal(t, gen.Language("es"), me.Member.Language)
	assert.Equal(t, gen.TimeFormat("h12"), me.Member.TimeFormat)
	require.NotNil(t, me.Member.ChosenTimeFormat)
	assert.Equal(t, gen.TimeFormat("h12"), *me.Member.ChosenTimeFormat)

	rec = s.call(t, http.MethodPatch, "/api/v1/me", `{"language":"en","time_format":"h24"}`, "Cookie", cookieHeader(s.cookie))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	me = decodeMe(t, rec)
	assert.Equal(t, gen.Language("en"), me.Member.Language)
	assert.Equal(t, gen.TimeFormat("h24"), me.Member.TimeFormat, "English, but 24-hour as chosen")

	rec = s.call(t, http.MethodPost, "/api/v1/schedule/preview?timeOfDay=08:00", onceOnSaturday, "Cookie", cookieHeader(s.cookie))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), "at 08:00.")

	for _, body := range []string{`{}`, `{"time_format":"h36"}`, `{"time_format":null}`} {
		rec = s.call(t, http.MethodPatch, "/api/v1/me", body, "Cookie", cookieHeader(s.cookie))
		assert.Equal(t, http.StatusBadRequest, rec.Code, "%s: %s", body, rec.Body.String())
	}
	changed := s.logs.Find("member preferences changed")
	require.NotEmpty(t, changed)
	assert.Equal(t, "h24", changed[len(changed)-1].Str("time_format"))
}
