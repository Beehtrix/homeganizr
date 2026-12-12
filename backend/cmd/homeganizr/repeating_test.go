package main

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// repeatingBody is a task that repeats every n units after completion.
func repeatingBody(t *testing.T, title string, n int, unit, firstDue, end string) string {
	t.Helper()
	sch := map[string]any{"kind": "afterCompletion", "every": n, "unit": unit, "firstDue": firstDue}
	if end != "" {
		sch["end"] = end
	}
	b, err := json.Marshal(map[string]any{"title": title, "schedule": sch})
	require.NoError(t, err)
	return string(b)
}

// openOccurrence is the id of the task's open occurrence, read as the
// database's owner.
func (s appStack) openOccurrence(t *testing.T, task string) string {
	t.Helper()
	var id string
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT id FROM occurrences WHERE task_id = $1 AND state = 'open'`, task).Scan(&id))
	return id
}

func TestRepeatingTasksFromCreationToUndo(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	api := tasksAPI{s, s.createHousehold(t, "ada@example.com", "en")}

	rec := api.do(t, http.MethodPost, "/api/v1/tasks", repeatingBody(t, "Change the filter", 1, "weeks", "2026-12-05", "2026-12-19"))
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	var task struct {
		ID       string          `json:"id"`
		Schedule json.RawMessage `json:"schedule"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &task))
	assert.JSONEq(t, `{"kind":"afterCompletion","every":1,"unit":"weeks","firstDue":"2026-12-05","end":"2026-12-19"}`, string(task.Schedule))
	rec = api.do(t, http.MethodGet, "/api/v1/tasks/"+task.ID, "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"kind":"afterCompletion"`)
	requireRefusal(t, api.do(t, http.MethodPost, "/api/v1/tasks", repeatingBody(t, "Late", 1, "days", "2026-12-04", "")),
		http.StatusUnprocessableEntity, "invalid_schedule")
	requireRefusal(t, api.do(t, http.MethodPost, "/api/v1/tasks", repeatingBody(t, "Ends early", 1, "days", "2026-12-08", "2026-12-07")),
		http.StatusUnprocessableEntity, "invalid_schedule")

	now := api.now(t)
	require.Len(t, now.DueToday, 1)
	assert.Equal(t, "2026-12-05", now.DueToday[0].Date)
	first := now.DueToday[0].OccurrenceID

	// Completing sets the next one, a week later, and says when.
	rec = api.do(t, http.MethodPost, occurrencePath(first, "complete"), "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{"next_date":"2026-12-12"}`, rec.Body.String())
	assert.Equal(t, []string{"done", "open"}, s.occurrenceStates(t, task.ID))
	var follows string
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT follows_id FROM occurrences WHERE task_id = $1 AND state = 'open'`, task.ID).Scan(&follows))
	assert.Equal(t, first, follows)
	now = api.now(t)
	assert.Empty(t, now.DueToday, "the next one is not on Now before its day")
	assert.Empty(t, now.AnyTime)

	// Undo takes the next one back: nothing of it is left.
	rec = api.do(t, http.MethodPost, occurrencePath(first, "undo"), "")
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	assert.Equal(t, []string{"open"}, s.occurrenceStates(t, task.ID))
	assert.Equal(t, first, s.openOccurrence(t, task.ID))

	// Discarded, then the next one done: the discard can no longer be undone.
	rec = api.do(t, http.MethodPost, occurrencePath(first, "discard"), "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{"next_date":"2026-12-12"}`, rec.Body.String())
	next := s.openOccurrence(t, task.ID)
	s.clock.Advance(7 * 24 * time.Hour) // the 12th
	require.Equal(t, []string{"Change the filter"}, titles(api.now(t).DueToday))
	rec = api.do(t, http.MethodPost, occurrencePath(next, "complete"), "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{"next_date":"2026-12-19"}`, rec.Body.String(), "the end date is inclusive")
	requireRefusal(t, api.do(t, http.MethodPost, occurrencePath(first, "undo"), ""), http.StatusConflict, "cannot_undo")
	assert.Equal(t, []string{"discarded", "done", "open"}, s.occurrenceStates(t, task.ID))

	// The last one: nothing follows past the end date.
	s.clock.Advance(7 * 24 * time.Hour) // the 19th
	rec = api.do(t, http.MethodPost, occurrencePath(s.openOccurrence(t, task.ID), "complete"), "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{}`, rec.Body.String())
	assert.Equal(t, []string{"discarded", "done", "done"}, s.occurrenceStates(t, task.ID))

	// A later end date brings it back, due on the day of the edit.
	rec = api.do(t, http.MethodPut, "/api/v1/tasks/"+task.ID, repeatingBody(t, "Change the filter", 1, "weeks", "2026-12-05", "2027-01-31"))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	now = api.now(t)
	require.Len(t, now.DueToday, 1)
	assert.Equal(t, now.Today, now.DueToday[0].Date)

	// To one-off: an ordinary schedule change.
	rec = api.do(t, http.MethodPut, "/api/v1/tasks/"+task.ID, taskBody(t, "Change the filter", "noDate", "", nil))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, []string{"discarded", "done", "done", "superseded", "open"}, s.occurrenceStates(t, task.ID))
	rec = api.do(t, http.MethodPost, occurrencePath(s.openOccurrence(t, task.ID), "complete"), "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{}`, rec.Body.String(), "nothing follows a one-off task")

	// A task's miss policy is its kind's default unless it says another;
	// left out of an edit, the stored one is kept. A one-off with no date
	// always stays until handled, whatever is sent. A policy the contract
	// does not know breaks the contract.
	rec = api.do(t, http.MethodGet, "/api/v1/tasks/"+task.ID, "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"miss_policy":"staysUntilHandled"`)
	rec = api.do(t, http.MethodPut, "/api/v1/tasks/"+task.ID, `{"title":"Change the filter","schedule":{"kind":"oneOff","when":{"mode":"noDate"}},"miss_policy":"autoDiscard"}`)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"miss_policy":"staysUntilHandled"`, "no date: it stays until handled")
	dated := `{"title":"Change the filter","schedule":{"kind":"oneOff","when":{"mode":"scheduledDay","date":"2026-12-31"}}`
	rec = api.do(t, http.MethodPut, "/api/v1/tasks/"+task.ID, dated+`,"miss_policy":"autoDiscard"}`)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"miss_policy":"autoDiscard"`)
	rec = api.do(t, http.MethodPut, "/api/v1/tasks/"+task.ID, dated+`}`)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"miss_policy":"autoDiscard"`, "left out of an edit, the policy is kept")
	rec = api.do(t, http.MethodPut, "/api/v1/tasks/"+task.ID, `{"title":"Change the filter","schedule":{"kind":"oneOff","when":{"mode":"noDate"}}}`)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"miss_policy":"staysUntilHandled"`, "made dateless, it stays until handled")
	rec = api.do(t, http.MethodPost, "/api/v1/tasks", `{"title":"y","schedule":{"kind":"oneOff","when":{"mode":"noDate"}},"miss_policy":"autoDiscard"}`)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"miss_policy":"staysUntilHandled"`, "created with no date, it stays until handled")
	rec = api.do(t, http.MethodPost, "/api/v1/tasks", `{"title":"x","schedule":{"kind":"oneOff","when":{"mode":"noDate"}},"miss_policy":"sometimes"}`)
	assert.Equal(t, http.StatusBadRequest, rec.Code, rec.Body.String())

	logs := s.logs.Find("occurrence completed")
	require.NotEmpty(t, logs)
	assert.NotEmpty(t, logs[0].Str("next_occurrence_id"))
	assert.NotContains(t, s.logs.Text(), "Change the filter")
	assert.Empty(t, s.logs.Find("handler failed"), "no request failed")
}

// The preview of an edit counts what saving would give: a task whose date
// has passed is not refused for it when its schedule is left unchanged.
func TestPreviewingTheEditOfATaskEndToEnd(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	api := tasksAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	other := tasksAPI{s, s.createHousehold(t, "bob@example.com", "en")}
	body := `{"kind":"afterCompletion","every":1,"unit":"weeks","firstDue":"2026-12-05"}`
	rec := api.do(t, http.MethodPost, "/api/v1/tasks", `{"title":"t","schedule":`+body+`}`)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	var task struct {
		ID string `json:"id"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &task))
	s.clock.Advance(3 * 24 * time.Hour)

	requireRefusal(t, api.do(t, http.MethodPost, "/api/v1/schedule/preview", body), http.StatusUnprocessableEntity, "invalid_schedule")
	rec = api.do(t, http.MethodPost, "/api/v1/schedule/preview?taskId="+task.ID, body)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"nextDates":["2026-12-05","2026-12-12","2026-12-19"]`)

	requireRefusal(t, other.do(t, http.MethodPost, "/api/v1/schedule/preview?taskId="+task.ID, body), http.StatusNotFound, "task_not_found")
	requireRefusal(t, api.do(t, http.MethodPost, "/api/v1/schedule/preview?taskId=0193b5c0-0000-7000-8000-000000000000", body),
		http.StatusNotFound, "task_not_found")
}

// Over MCP, the preview of another household's task is refused as over
// HTTP: task_not_found, and no dates.
func TestPreviewingAnotherHouseholdsTaskOverMCP(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	api := tasksAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	bob := s.createHousehold(t, "bob@example.com", "en")
	body := map[string]any{"kind": "afterCompletion", "every": 1, "unit": "weeks", "firstDue": "2026-12-05"}
	rec := api.do(t, http.MethodPost, "/api/v1/tasks", `{"title":"t","schedule":{"kind":"afterCompletion","every":1,"unit":"weeks","firstDue":"2026-12-05"}}`)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	var task struct {
		ID string `json:"id"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &task))

	base := s.served(t)
	call := func(cookie *http.Cookie, args map[string]any) (bool, string) {
		t.Helper()
		secret := agentsAPI{s, cookie}.create(t, `{"name":"agent","access":"read"}`).Secret
		return useTool(t, agent(t, base, secret), "preview_schedule", args)
	}

	isError, text := call(api.cookie, map[string]any{"taskId": task.ID, "body": body})
	require.False(t, isError, text)
	assert.Contains(t, text, `"nextDates":["2026-12-05","2026-12-12","2026-12-19"]`, "the owner's agent previews the edit")

	isError, text = call(bob, map[string]any{"taskId": task.ID, "body": body})
	assert.True(t, isError)
	assert.Contains(t, text, `"code":"task_not_found"`)
	assert.NotContains(t, text, "nextDates")
}

// Undo, completion and a schedule edit racing on a repeating task end as if
// they ran one after the other: never two open occurrences, never a next
// occurrence left behind by an undo.
func TestRacingUndoOfARepeatingTask(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	api := tasksAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	post := func(occ, action string) func() int {
		return func() int { return api.do(t, http.MethodPost, occurrencePath(occ, action), "").Code }
	}
	for range 15 {
		rec := api.do(t, http.MethodPost, "/api/v1/tasks", repeatingBody(t, "t", 1, "days", "2026-12-05", ""))
		require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
		var task struct {
			ID string `json:"id"`
		}
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &task))
		first := s.openOccurrence(t, task.ID)
		require.Equal(t, http.StatusOK, post(first, "complete")())
		next := s.openOccurrence(t, task.ID)

		undo, done := race(t, post(first, "undo"), post(next, "complete"))
		switch {
		case undo == http.StatusNoContent && done == http.StatusNotFound: // undone first: the next one is gone
			assert.Equal(t, []string{"open"}, s.occurrenceStates(t, task.ID))
		case undo == http.StatusConflict && done == http.StatusOK: // the next one done first
			assert.Equal(t, []string{"done", "done", "open"}, s.occurrenceStates(t, task.ID))
		default:
			t.Fatalf("undo answered %d, complete %d", undo, done)
		}
	}
	// Undo against an edit that changes the task's kind, which replaces the
	// next occurrence: both lock the task, so one waits for the other.
	for range 15 {
		rec := api.do(t, http.MethodPost, "/api/v1/tasks", repeatingBody(t, "t", 1, "days", "2026-12-05", ""))
		require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
		var task struct {
			ID string `json:"id"`
		}
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &task))
		first := s.openOccurrence(t, task.ID)
		require.Equal(t, http.StatusOK, post(first, "complete")())
		edit := func() int {
			return api.do(t, http.MethodPut, "/api/v1/tasks/"+task.ID, taskBody(t, "t", "noDate", "", nil)).Code
		}

		undo, edited := race(t, post(first, "undo"), edit)
		require.Equal(t, http.StatusOK, edited)
		switch undo {
		case http.StatusNoContent: // undone first: the edit replaced the reopened one
			assert.Equal(t, []string{"superseded", "open"}, s.occurrenceStates(t, task.ID))
		case http.StatusConflict: // edited first: the next one was replaced
			assert.Equal(t, []string{"done", "superseded", "open"}, s.occurrenceStates(t, task.ID))
		default:
			t.Fatalf("undo answered %d", undo)
		}
	}
	assert.Empty(t, s.logs.Find("handler failed"), "no request failed")
}
