package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
)

const schedulePreviewPath = "/api/v1/schedule/preview"

func TestTaskEditorLastDoneStartsTheSameScheduleItPreviews(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	// 28 February in Paris while UTC is still on the 27th.
	s.clock.Advance(time.Date(2027, 2, 27, 23, 30, 0, 0, time.UTC).Sub(s.clock.Now()))
	api := tasksAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	require.Equal(t, "2027-02-28", api.now(t).Today)

	tests := []struct {
		name, sch, policy, due string
		dates                  []string
	}{
		{
			name:   "month end and inclusive end",
			sch:    `{"kind":"afterCompletion","every":1.0,"unit":"months","lastDone":"2027-01-31","end":"2027-02-28"}`,
			policy: "autoDiscard", due: "2027-02-28", dates: []string{"2027-02-28"},
		},
		{
			name:   "future first date",
			sch:    `{"kind":"afterCompletion","every":2,"unit":"days","lastDone":"2027-02-27"}`,
			policy: "staysUntilHandled", due: "2027-03-01", dates: []string{"2027-03-01", "2027-03-03", "2027-03-05"},
		},
		{
			name:   "year step clamps leap day",
			sch:    `{"kind":"afterCompletion","every":3,"unit":"years","lastDone":"2024-02-29"}`,
			policy: "staysUntilHandled", due: "2027-02-28", dates: []string{"2027-02-28", "2030-02-28", "2033-02-28"},
		},
		{
			name:   "week step from last done",
			sch:    `{"kind":"afterCompletion","every":1,"unit":"weeks","lastDone":"2027-02-25"}`,
			policy: "autoDiscard", due: "2027-03-04", dates: []string{"2027-03-04", "2027-03-11", "2027-03-18"},
		},
		{
			name:   "first due today",
			sch:    `{"kind":"afterCompletion","every":1,"unit":"days","firstDue":"2027-02-28"}`,
			policy: "staysUntilHandled", due: "2027-02-28", dates: []string{"2027-02-28", "2027-03-01", "2027-03-02"},
		},
		{
			name:   "first due with day step",
			sch:    `{"kind":"afterCompletion","every":3,"unit":"days","firstDue":"2027-03-02"}`,
			policy: "autoDiscard", due: "2027-03-02", dates: []string{"2027-03-02", "2027-03-05", "2027-03-08"},
		},
		{
			name:   "first due with month end shortening and an end",
			sch:    `{"kind":"afterCompletion","every":1,"unit":"months","firstDue":"2027-03-31","end":"2027-05-30"}`,
			policy: "staysUntilHandled", due: "2027-03-31", dates: []string{"2027-03-31", "2027-04-30", "2027-05-30"},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			rec := api.do(t, http.MethodPost, schedulePreviewPath+"?timeOfDay=23:00&missPolicy="+tc.policy, tc.sch)
			require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
			var preview previewAnswer
			require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &preview))
			assert.Equal(t, tc.dates, preview.NextDates)

			body := fmt.Sprintf(`{"title":"Filter","schedule":%s,"miss_policy":%q,"time_of_day":"23:00"}`, tc.sch, tc.policy)
			rec = api.do(t, http.MethodPost, "/api/v1/tasks", body)
			require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
			var saved gen.SavedTask
			require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &saved))
			sch, err := saved.Schedule.AsAfterCompletionSchedule()
			require.NoError(t, err)
			assert.Equal(t, tc.due, sch.FirstDue.String())
			require.NotNil(t, saved.TimeOfDay)
			assert.Equal(t, "23:00", *saved.TimeOfDay)
			assert.Equal(t, tc.policy, string(saved.MissPolicy))
			assert.NotContains(t, rec.Body.String(), "lastDone")
			assert.NotContains(t, rec.Body.String(), "done_before")
			if tc.due == api.now(t).Today {
				assert.Nil(t, saved.ShowsOnNowFrom)
			} else {
				require.NotNil(t, saved.ShowsOnNowFrom)
				assert.Equal(t, tc.due, saved.ShowsOnNowFrom.String())
			}

			var count int
			var due, state string
			require.NoError(t, s.superuser.QueryRow(t.Context(), `
				SELECT count(*), min(due)::text, min(state) FROM occurrences WHERE task_id = $1
			`, saved.Id).Scan(&count, &due, &state))
			assert.Equal(t, 1, count, "creating with lastDone only opens the first occurrence")
			assert.Equal(t, "open", state)
			assert.Equal(t, tc.due, due)

			rec = api.do(t, http.MethodGet, "/api/v1/tasks/"+saved.Id.String(), "")
			require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
			assert.Contains(t, rec.Body.String(), `"done_before":[]`)
			assert.NotContains(t, rec.Body.String(), "lastDone")
		})
	}
}

func TestTaskEditorLastDoneRefusals(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	api := tasksAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	for _, tc := range []struct {
		name, sch, field string
	}{
		{"today", `{"kind":"afterCompletion","every":1,"unit":"days","lastDone":"2026-12-05"}`, "lastDone"},
		{"future", `{"kind":"afterCompletion","every":1,"unit":"days","lastDone":"2026-12-06"}`, "lastDone"},
		{"too early", `{"kind":"afterCompletion","every":1,"unit":"days","lastDone":"2026-12-03"}`, "lastDone"},
		{"end before derived first date", `{"kind":"afterCompletion","every":2,"unit":"days","lastDone":"2026-12-04","end":"2026-12-05"}`, "end"},
		{"both dates", `{"kind":"afterCompletion","every":2,"unit":"days","lastDone":"2026-12-04","firstDue":"2026-12-05"}`, "lastDone"},
		{"neither date", `{"kind":"afterCompletion","every":2,"unit":"days"}`, "firstDue"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := fmt.Sprintf(`{"title":"Filter","schedule":%s}`, tc.sch)
			preview := requireRefusal(t, api.do(t, http.MethodPost, schedulePreviewPath, tc.sch), http.StatusUnprocessableEntity, "invalid_schedule")
			create := requireRefusal(t, api.do(t, http.MethodPost, "/api/v1/tasks", body), http.StatusUnprocessableEntity, "invalid_schedule")
			require.NotNil(t, preview.Field)
			assert.Equal(t, "afterCompletion."+tc.field, *preview.Field)
			assert.Equal(t, preview, create)
		})
	}
	localized := previewStack{appStack: s, cookie: api.cookie}
	for _, lang := range i18n.Supported() {
		localized.setLanguage(t, lang.String())
		rec := localized.preview(t, "", `{"kind":"afterCompletion","every":1,"unit":"days","lastDone":"2026-12-03"}`)
		got := requireRefusal(t, rec, http.StatusUnprocessableEntity, "invalid_schedule")
		assert.Equal(t, i18n.Render(lang, i18n.ScheduleInvalidLastDoneDuePast, nil), got.Message)
	}
	for _, sch := range []string{
		`{"kind":"oneOff","when":{"mode":"noDate"},"lastDone":"2026-12-04"}`,
		`{"kind":"calendar","from":"2026-12-05","rule":{"pattern":"interval","every":1,"unit":"days"},"lastDone":"2026-12-04"}`,
	} {
		require.Equal(t, http.StatusBadRequest, api.do(t, http.MethodPost, schedulePreviewPath, sch).Code)
		body := fmt.Sprintf(`{"title":"Filter","schedule":%s}`, sch)
		require.Equal(t, http.StatusBadRequest, api.do(t, http.MethodPost, "/api/v1/tasks", body).Code)
	}
	var count int
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT count(*) FROM tasks`).Scan(&count))
	assert.Zero(t, count, "refused inputs leave no task")

	once := api.create(t, taskBody(t, "One-off", "noDate", "", nil))
	repeating := api.create(t, repeatingBody(t, "Repeating", 1, "days", "2026-12-05", ""))
	sch := `{"kind":"afterCompletion","every":1,"unit":"days","lastDone":"2026-12-04"}`
	for _, id := range []string{once.ID, repeating.ID} {
		body := fmt.Sprintf(`{"title":"Filter","schedule":%s}`, sch)
		p := requireRefusal(t, api.do(t, http.MethodPost, schedulePreviewPath+"?taskId="+id, sch),
			http.StatusUnprocessableEntity, "invalid_schedule")
		u := requireRefusal(t, api.do(t, http.MethodPut, "/api/v1/tasks/"+id, body),
			http.StatusUnprocessableEntity, "invalid_schedule")
		require.NotNil(t, p.Field)
		assert.Equal(t, "afterCompletion.lastDone", *p.Field)
		assert.Equal(t, p, u)
	}
}

func TestTaskEditorCompletionHistory(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	ada := tasksAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	adaMe := decodeMe(t, ada.do(t, http.MethodGet, "/api/v1/me", ""))
	kimCookie, kimMe := s.inviteMember(t, membersAPI{s, ada.cookie}, "Kim", "kim@example.com")
	kim := tasksAPI{s, kimCookie}
	// The invite claim uses the database clock. Once the member has joined,
	// take the next UTC date as the anchor for a Paris midnight boundary.
	tomorrow := s.clock.Now().UTC().AddDate(0, 0, 1)
	firstDay := time.Date(tomorrow.Year(), tomorrow.Month(), tomorrow.Day(), 0, 0, 0, 0, time.UTC)
	s.clock.set(firstDay.Add(9 * time.Hour))
	day := func(n int) string { return firstDay.AddDate(0, 0, n).Format(time.DateOnly) }
	calendar := fmt.Sprintf(`{"kind":"calendar","from":%q,"rule":{"pattern":"interval","every":1,"unit":"days"}}`, day(0))
	task := ada.create(t, fmt.Sprintf(`{"title":"Bins","schedule":%s}`, calendar))
	path := "/api/v1/tasks/" + task.ID
	type completion struct {
		Date     string `json:"date"`
		MemberID string `json:"member_id"`
	}
	history := func(want ...completion) {
		t.Helper()
		rec := ada.do(t, http.MethodGet, path, "")
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		var detail struct {
			DoneBefore []completion `json:"done_before"`
		}
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &detail))
		assert.Equal(t, append([]completion{}, want...), detail.DoneBefore)
	}
	history()

	once := ada.create(t, taskBody(t, "Call", "deadline", day(0), nil))
	first := s.openOccurrence(t, task.ID)
	// Paris has reached the next day while UTC is still on day zero.
	s.clock.set(firstDay.Add(23*time.Hour + 30*time.Minute))
	rec := kim.do(t, http.MethodPost, occurrencePath(s.openOccurrence(t, once.ID), "complete"), "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	rec = ada.do(t, http.MethodGet, "/api/v1/tasks/"+once.ID, "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), fmt.Sprintf(`"done_before":[{"date":%q,"member_id":%q}]`, day(1), kimMe.Member.Id))

	// The calendar's expired occurrence, the discard and a later
	// supersession are stored but should stay out of the editor.
	edit := fmt.Sprintf(`{"title":"Bins","miss_policy":"staysUntilHandled","schedule":%s}`, calendar)
	rec = ada.do(t, http.MethodPut, path, edit)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.NotEqual(t, first, s.openOccurrence(t, task.ID))
	act := func(as tasksAPI, action string) string {
		t.Helper()
		id := s.openOccurrence(t, task.ID)
		rec := as.do(t, http.MethodPost, occurrencePath(id, action), "")
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		return id
	}
	act(ada, "discard")
	history()
	s.clock.Advance(24 * time.Hour)
	secondDay := act(ada, "complete")
	s.clock.Advance(24 * time.Hour)
	thirdDay := act(ada, "complete")
	s.clock.Advance(24 * time.Hour)
	fourthDay := act(kim, "complete")
	s.clock.Advance(24 * time.Hour)
	last := act(ada, "complete")
	doneSecond := completion{day(2), adaMe.Member.Id.String()}
	doneThird := completion{day(3), adaMe.Member.Id.String()}
	doneFourth := completion{day(4), kimMe.Member.Id.String()}
	end := s.clock.Now()
	history(completion{day(5), adaMe.Member.Id.String()}, doneFourth, doneThird)

	rec = ada.do(t, http.MethodPost, occurrencePath(last, "undo"), "")
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	history(doneFourth, doneThird, doneSecond)

	// Reorder timestamps independently of the action day, and tie the two
	// later days, to check the timestamp ordering and the ID tie-break.
	_, err := s.superuser.Exec(t.Context(), `UPDATE occurrences
		SET acted_at = CASE WHEN id = $1 THEN $4::timestamptz ELSE $5::timestamptz END
		WHERE id IN ($1, $2, $3)`, secondDay, thirdDay, fourthDay, end, end.Add(-time.Second))
	require.NoError(t, err)
	if fourthDay > thirdDay {
		history(doneSecond, doneFourth, doneThird)
	} else {
		history(doneSecond, doneThird, doneFourth)
	}

	rec = ada.do(t, http.MethodPut, path, repeatingBody(t, "Bins", 1, "days", day(5), ""))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	rec = ada.do(t, http.MethodPost, path+"/pause", "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	rec = ada.do(t, http.MethodDelete, "/api/v1/members/"+kimMe.Member.Id.String(), "")
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	doneFourth.MemberID = ""
	if fourthDay > thirdDay {
		history(doneSecond, doneFourth, doneThird)
	} else {
		history(doneSecond, doneThird, doneFourth)
	}
	rec = ada.do(t, http.MethodGet, path, "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), fmt.Sprintf(`{"date":%q}`, day(4)))
	assert.NotContains(t, rec.Body.String(), kimMe.Member.Id.String())

	other := tasksAPI{s, s.createHousehold(t, "other@example.com", "en")}
	for _, p := range []string{path, "/api/v1/tasks/" + uuid.NewString()} {
		requireRefusal(t, other.do(t, http.MethodGet, p, ""), http.StatusNotFound, "task_not_found")
	}
	rec = ada.do(t, http.MethodDelete, path, "")
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	requireRefusal(t, ada.do(t, http.MethodGet, path, ""), http.StatusNotFound, "task_not_found")
}
