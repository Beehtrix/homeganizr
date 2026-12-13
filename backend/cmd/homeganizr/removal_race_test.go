package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// removeDuring removes member from household as MembershipService.RemoveMember
// does (the household's tasks lock, the rows of the tasks that name the
// member, then the member's row), in a transaction of its own. While that
// removal holds its locks, uncommitted, write runs; once write waits for a
// lock, the removal commits, and write's answer is returned.
func (s appStack) removeDuring(t *testing.T, household, member string, write func() *httptest.ResponseRecorder) *httptest.ResponseRecorder {
	t.Helper()
	ctx := t.Context()
	tx, err := s.superuser.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = tx.Rollback(ctx) }()
	_, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('homeganizr.tasks:' || $1::text, 0))`, household)
	require.NoError(t, err)
	_, err = tx.Exec(ctx, `SELECT set_config('app.household_id', $1, true)`, household)
	require.NoError(t, err)
	var removed bool
	require.NoError(t, tx.QueryRow(ctx, `SELECT remove_member($1, $2,
		(SELECT id FROM members WHERE household_id = $1 AND owner), now())`, household, member).Scan(&removed))
	require.True(t, removed)

	answer := make(chan *httptest.ResponseRecorder, 1)
	go func() { answer <- write() }()
	require.Eventually(t, func() bool {
		var waiting int
		err := s.superuser.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`).Scan(&waiting)
		return err == nil && waiting > 0
	}, 5*time.Second, 5*time.Millisecond, "the write waits for the removal")
	require.NoError(t, tx.Commit(ctx))
	select {
	case rec := <-answer:
		return rec
	case <-time.After(10 * time.Second):
		t.Fatal("the write did not finish after the removal")
		return nil
	}
}

// A write that races the owner removing a member waits for the removal and
// then gets a truthful refusal: never a server failure, and never a row that
// names a member who no longer exists.
func TestWritesRacingTheRemovalOfAMember(t *testing.T) {
	type race struct {
		s         appStack
		ada, kim  tasksAPI
		household string
		kimID     string
		task      taskView // Ada's, given to nobody
		open      string   // its open occurrence
	}
	setUp := func(t *testing.T) race {
		t.Helper()
		s := newInviteAppStack(t, appConfig(testHTTPConfig()))
		adaCookie := s.createHousehold(t, "ada@example.com", "en")
		owner := membersAPI{s, adaCookie}
		kimCookie, kimMe := s.inviteMember(t, owner, "Kim", "kim@example.com")
		r := race{s: s, ada: tasksAPI{s, adaCookie}, kim: tasksAPI{s, kimCookie},
			household: kimMe.Household.Id.String(), kimID: kimMe.Member.Id.String()}
		r.task = r.ada.create(t, taskBody(t, "Bins", "noDate", "", nil))
		for _, row := range r.ada.now(t).AnyTime {
			if row.TaskID == r.task.ID {
				r.open = row.OccurrenceID
			}
		}
		require.NotEmpty(t, r.open)
		return r
	}
	// noRowNamesKim checks that nothing names the removed member.
	noRowNamesKim := func(t *testing.T, r race) {
		t.Helper()
		var n int
		require.NoError(t, r.s.superuser.QueryRow(t.Context(),
			`SELECT (SELECT count(*) FROM occurrences WHERE acted_by = $1) + (SELECT count(*) FROM tasks WHERE assignee_id = $1)
			 + (SELECT count(*) FROM sessions WHERE member_id = $1)`, r.kimID).Scan(&n))
		assert.Zero(t, n)
	}

	for _, action := range []string{"complete", "discard"} {
		t.Run("the removed member's "+action+" of a task the removal did not lock", func(t *testing.T) {
			r := setUp(t)
			rec := r.s.removeDuring(t, r.household, r.kimID, func() *httptest.ResponseRecorder {
				return r.kim.do(t, http.MethodPost, occurrencePath(r.open, action), "")
			})
			requireRefusal(t, rec, http.StatusUnauthorized, "not_signed_in")
			assert.Len(t, r.ada.now(t).AnyTime, 1, "the occurrence is still open")
			noRowNamesKim(t, r)
			assert.Empty(t, r.s.logs.Find("handler failed"))
		})
	}

	t.Run("the removed member's undo", func(t *testing.T) {
		r := setUp(t)
		require.Equal(t, http.StatusOK, r.kim.do(t, http.MethodPost, occurrencePath(r.open, "complete"), "").Code)
		rec := r.s.removeDuring(t, r.household, r.kimID, func() *httptest.ResponseRecorder {
			return r.kim.do(t, http.MethodPost, occurrencePath(r.open, "undo"), "")
		})
		requireRefusal(t, rec, http.StatusUnauthorized, "not_signed_in")
		assert.Empty(t, r.ada.now(t).AnyTime, "the occurrence stays done")
		noRowNamesKim(t, r)
	})

	t.Run("the removed member's edit giving the task to themselves", func(t *testing.T) {
		r := setUp(t)
		rec := r.s.removeDuring(t, r.household, r.kimID, func() *httptest.ResponseRecorder {
			return r.kim.do(t, http.MethodPut, "/api/v1/tasks/"+r.task.ID, taskBody(t, "Bins", "scheduledDay", r.s.clock.Now().AddDate(0, 0, 4).Format(time.DateOnly), map[string]any{"assignee_id": r.kimID}))
		})
		requireRefusal(t, rec, http.StatusUnauthorized, "not_signed_in")
		noRowNamesKim(t, r)
	})

	t.Run("another member giving a task to the member being removed", func(t *testing.T) {
		r := setUp(t)
		rec := r.s.removeDuring(t, r.household, r.kimID, func() *httptest.ResponseRecorder {
			return r.ada.do(t, http.MethodPut, "/api/v1/tasks/"+r.task.ID, taskBody(t, "Bins", "noDate", "", map[string]any{"assignee_id": r.kimID}))
		})
		requireRefusal(t, rec, http.StatusUnprocessableEntity, "member_not_found")
		noRowNamesKim(t, r)
	})

	t.Run("another member creating a task for the member being removed", func(t *testing.T) {
		r := setUp(t)
		rec := r.s.removeDuring(t, r.household, r.kimID, func() *httptest.ResponseRecorder {
			return r.ada.do(t, http.MethodPost, "/api/v1/tasks", taskBody(t, "Kim's", "noDate", "", map[string]any{"assignee_id": r.kimID}))
		})
		requireRefusal(t, rec, http.StatusUnprocessableEntity, "member_not_found")
		noRowNamesKim(t, r)
	})

	t.Run("the removed member creating a room", func(t *testing.T) {
		r := setUp(t)
		rec := r.s.removeDuring(t, r.household, r.kimID, func() *httptest.ResponseRecorder {
			return r.kim.do(t, http.MethodPost, "/api/v1/rooms", `{"name":"Hall"}`)
		})
		requireRefusal(t, rec, http.StatusUnauthorized, "not_signed_in")
		assert.Zero(t, r.s.rows(t, "rooms"))
	})

	t.Run("the removed member changing their language", func(t *testing.T) {
		r := setUp(t)
		rec := r.s.removeDuring(t, r.household, r.kimID, func() *httptest.ResponseRecorder {
			return r.kim.do(t, http.MethodPatch, "/api/v1/me", `{"language":"fr"}`)
		})
		requireRefusal(t, rec, http.StatusUnauthorized, "not_signed_in")
	})

	t.Run("the removed member signing in", func(t *testing.T) {
		r := setUp(t)
		rec := r.s.removeDuring(t, r.household, r.kimID, func() *httptest.ResponseRecorder {
			return r.s.call(t, http.MethodPost, "/api/v1/session", signInBody(t, "kim@example.com", testPassword))
		})
		requireRefusal(t, rec, http.StatusUnauthorized, "invalid_credentials")
		assert.Nil(t, sessionCookie(rec))
		noRowNamesKim(t, r)
	})
}

// The real removal (DELETE /api/v1/members/{id}) takes its locks in the order
// every change to tasks follows. A transaction that holds what a task write
// holds first (the household's tasks lock, as create, edit and undo take
// it; or a task's row, as complete and discard take it) and then the
// member's row, as every task write naming the member does last, is waited
// for by the removal and never deadlocks with it.
func TestTheRemovalWaitsForATaskWriteInProgress(t *testing.T) {
	for name, hold := range map[string]string{
		"the tasks lock": `SELECT pg_advisory_xact_lock(hashtextextended('homeganizr.tasks:' || $1::text, 0))`,
		"a task's row":   `SELECT id FROM tasks WHERE household_id = $1 AND assignee_id = $2 FOR UPDATE`,
	} {
		t.Run(name, func(t *testing.T) {
			s := newInviteAppStack(t, appConfig(testHTTPConfig()))
			adaCookie := s.createHousehold(t, "ada@example.com", "en")
			ada := tasksAPI{s, adaCookie}
			kimCookie, kimMe := s.inviteMember(t, membersAPI{s, adaCookie}, "Kim", "kim@example.com")
			household, kimID := kimMe.Household.Id.String(), kimMe.Member.Id.String()
			tasksAPI{s, kimCookie}.create(t, taskBody(t, "Kim's", "noDate", "", map[string]any{"assignee_id": kimID}))

			ctx := t.Context()
			tx, err := s.superuser.Begin(ctx)
			require.NoError(t, err)
			defer func() { _ = tx.Rollback(ctx) }()
			args := []any{household}
			if name == "a task's row" {
				args = append(args, kimID)
			}
			_, err = tx.Exec(ctx, hold, args...)
			require.NoError(t, err)

			answer := make(chan *httptest.ResponseRecorder, 1)
			go func() { answer <- ada.do(t, http.MethodDelete, "/api/v1/members/"+kimID, "") }()
			require.Eventually(t, func() bool {
				var waiting int
				err := s.superuser.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
					WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`).Scan(&waiting)
				return err == nil && waiting > 0
			}, 5*time.Second, 5*time.Millisecond, "the removal waits")
			// The write in progress now holds the member's row: the removal
			// has not taken it yet.
			var held string
			require.NoError(t, tx.QueryRow(ctx, `SELECT id::text FROM members WHERE household_id = $1 AND id = $2 FOR KEY SHARE`, household, kimID).Scan(&held))
			assert.Equal(t, kimID, held)
			require.NoError(t, tx.Commit(ctx))
			select {
			case rec := <-answer:
				require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
			case <-time.After(10 * time.Second):
				t.Fatal("the removal did not finish after the write")
			}
			assert.Zero(t, s.rows(t, "sessions WHERE member_id = '"+kimID+"'"))
		})
	}
}

// The removal holds only the rows of the tasks given to the member: a task
// they merely completed is not waited for, so a long write to it does not
// hold the removal up.
func TestTheRemovalLeavesTheTasksTheMemberOnlyActedOn(t *testing.T) {
	s := newInviteAppStack(t, appConfig(testHTTPConfig()))
	adaCookie := s.createHousehold(t, "ada@example.com", "en")
	ada := tasksAPI{s, adaCookie}
	kimCookie, kimMe := s.inviteMember(t, membersAPI{s, adaCookie}, "Kim", "kim@example.com")
	kim := tasksAPI{s, kimCookie}
	task := ada.create(t, taskBody(t, "Bins", "noDate", "", nil))
	var open string
	for _, row := range ada.now(t).AnyTime {
		if row.TaskID == task.ID {
			open = row.OccurrenceID
		}
	}
	require.Equal(t, http.StatusOK, kim.do(t, http.MethodPost, occurrencePath(open, "complete"), "").Code)

	ctx := t.Context()
	tx, err := s.superuser.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = tx.Rollback(ctx) }()
	_, err = tx.Exec(ctx, `SELECT id FROM tasks WHERE id = $1 FOR UPDATE`, task.ID)
	require.NoError(t, err)

	rec := ada.do(t, http.MethodDelete, "/api/v1/members/"+kimMe.Member.Id.String(), "")
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	require.NoError(t, tx.Commit(ctx))
	var actedBy *string
	require.NoError(t, s.superuser.QueryRow(ctx, `SELECT acted_by::text FROM occurrences WHERE id = $1`, open).Scan(&actedBy))
	assert.Nil(t, actedBy, "what Kim did stays recorded, naming nobody")
}

// The writes of a task that repeats after completion race the removal of a
// member like any other: completing or discarding opens the next occurrence
// and an undo takes it back, all in the transaction that holds the member's
// row last. The removed member's own write is refused and leaves nothing
// behind; another member's write waits for the removal, then succeeds, and
// nothing names the removed member.
func TestRepeatingTaskWritesRacingTheRemovalOfAMember(t *testing.T) {
	type race struct {
		s         appStack
		ada, kim  tasksAPI
		household string
		kimID     string
		task      string // repeats every week, first due today, given to assignee's answer, if any
		open      string // its open occurrence
		today     time.Time
	}
	setUp := func(t *testing.T, assignee func(kimID string) any) race {
		t.Helper()
		s := newInviteAppStack(t, appConfig(testHTTPConfig()))
		adaCookie := s.createHousehold(t, "ada@example.com", "en")
		kimCookie, kimMe := s.inviteMember(t, membersAPI{s, adaCookie}, "Kim", "kim@example.com")
		r := race{s: s, ada: tasksAPI{s, adaCookie}, kim: tasksAPI{s, kimCookie},
			household: kimMe.Household.Id.String(), kimID: kimMe.Member.Id.String()}
		var body map[string]any
		zone, err := time.LoadLocation("Europe/Paris")
		require.NoError(t, err)
		r.today = s.clock.Now().In(zone)
		require.NoError(t, json.Unmarshal([]byte(repeatingBody(t, "Filter", 1, "weeks", r.today.Format(time.DateOnly), "")), &body))
		if a := assignee(r.kimID); a != nil {
			body["assignee_id"] = a
		}
		b, err := json.Marshal(body)
		require.NoError(t, err)
		r.task = r.ada.create(t, string(b)).ID
		r.open = s.openOccurrence(t, r.task)
		return r
	}
	nobody := func(string) any { return nil }
	// noRowNamesKim checks that nothing names the removed member.
	noRowNamesKim := func(t *testing.T, r race) {
		t.Helper()
		var n int
		require.NoError(t, r.s.superuser.QueryRow(t.Context(),
			`SELECT (SELECT count(*) FROM occurrences WHERE acted_by = $1) + (SELECT count(*) FROM tasks WHERE assignee_id = $1)
			 + (SELECT count(*) FROM sessions WHERE member_id = $1)`, r.kimID).Scan(&n))
		assert.Zero(t, n)
	}

	for _, action := range []string{"complete", "discard"} {
		t.Run("the removed member's "+action+", which would open the next occurrence", func(t *testing.T) {
			r := setUp(t, nobody)
			rec := r.s.removeDuring(t, r.household, r.kimID, func() *httptest.ResponseRecorder {
				return r.kim.do(t, http.MethodPost, occurrencePath(r.open, action), "")
			})
			requireRefusal(t, rec, http.StatusUnauthorized, "not_signed_in")
			assert.Equal(t, []string{"open"}, r.s.occurrenceStates(t, r.task), "no next occurrence")
			assert.Equal(t, r.open, r.s.openOccurrence(t, r.task))
			noRowNamesKim(t, r)
			assert.Empty(t, r.s.logs.Find("handler failed"))
		})
	}

	t.Run("the removed member's undo, which would take the next occurrence back", func(t *testing.T) {
		r := setUp(t, nobody)
		require.Equal(t, http.StatusOK, r.kim.do(t, http.MethodPost, occurrencePath(r.open, "complete"), "").Code)
		next := r.s.openOccurrence(t, r.task)
		rec := r.s.removeDuring(t, r.household, r.kimID, func() *httptest.ResponseRecorder {
			return r.kim.do(t, http.MethodPost, occurrencePath(r.open, "undo"), "")
		})
		requireRefusal(t, rec, http.StatusUnauthorized, "not_signed_in")
		assert.Equal(t, []string{"done", "open"}, r.s.occurrenceStates(t, r.task))
		assert.Equal(t, next, r.s.openOccurrence(t, r.task), "the next occurrence stays")
		noRowNamesKim(t, r)
		assert.Empty(t, r.s.logs.Find("handler failed"))
	})

	// The removal holds the row of the task given to Kim and writes it, and
	// writes the occurrence Kim completed, which the open one follows.
	// Ada's completion waits for the task's row, then opens the next
	// occurrence after the one that followed Kim's.
	t.Run("another member completing the task given to the member being removed, after their completion", func(t *testing.T) {
		r := setUp(t, func(kimID string) any { return kimID })
		require.Equal(t, http.StatusOK, r.kim.do(t, http.MethodPost, occurrencePath(r.open, "complete"), "").Code)
		second := r.s.openOccurrence(t, r.task)
		rec := r.s.removeDuring(t, r.household, r.kimID, func() *httptest.ResponseRecorder {
			return r.ada.do(t, http.MethodPost, occurrencePath(second, "complete"), "")
		})
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		assert.JSONEq(t, `{"next_date":"`+r.today.AddDate(0, 0, 7).Format(time.DateOnly)+`"}`, rec.Body.String())
		assert.Equal(t, []string{"done", "done", "open"}, r.s.occurrenceStates(t, r.task))
		noRowNamesKim(t, r)
		assert.Empty(t, r.s.logs.Find("handler failed"))
	})

	// Undo takes the household's tasks lock, which the removal holds first.
	t.Run("another member's undo taking the next occurrence back", func(t *testing.T) {
		r := setUp(t, func(kimID string) any { return kimID })
		require.Equal(t, http.StatusOK, r.ada.do(t, http.MethodPost, occurrencePath(r.open, "complete"), "").Code)
		rec := r.s.removeDuring(t, r.household, r.kimID, func() *httptest.ResponseRecorder {
			return r.ada.do(t, http.MethodPost, occurrencePath(r.open, "undo"), "")
		})
		require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
		assert.Equal(t, []string{"open"}, r.s.occurrenceStates(t, r.task), "the next occurrence is gone")
		assert.Equal(t, r.open, r.s.openOccurrence(t, r.task))
		noRowNamesKim(t, r)
		assert.Empty(t, r.s.logs.Find("handler failed"))
	})
}
