package postgres

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/schedule"
	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

func newID() uuid.UUID { return uuid.Must(uuid.NewV7()) }

var (
	tomorrow = schedule.Date{Year: 2026, Month: time.December, Day: 6}
	noDate   = schedule.Schedule{Kind: schedule.OneOffKind, OneOff: schedule.OneOff{Mode: schedule.NoDate}}
	onDay    = schedule.Schedule{Kind: schedule.OneOffKind, OneOff: schedule.OneOff{Mode: schedule.ScheduledDay, Date: tomorrow}}
	deadline = schedule.Schedule{Kind: schedule.OneOffKind, OneOff: schedule.OneOff{Mode: schedule.Deadline, Date: tomorrow}}
)

// addTask creates a task of hh with its open occurrence, as the service
// does, and returns both.
func (d tenancyDB) addTask(t *testing.T, hh uuid.UUID, f store.TaskFields) (store.Task, store.Occurrence) {
	t.Helper()
	var task store.Task
	var occ store.Occurrence
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		tasks := NewTaskRepository()
		if err := tasks.Lock(ctx); err != nil {
			return err
		}
		var err error
		if task, err = tasks.Create(ctx, newID(), f, at); err != nil {
			return err
		}
		occ, err = NewOccurrenceRepository().Open(ctx, newID(), task.ID, f.Schedule.OneOff.Date, at)
		return err
	}))
	return task, occ
}

// addMember adds a member to hh, through the application role.
func (d tenancyDB) addMember(t *testing.T, hh uuid.UUID, name, colour string) uuid.UUID {
	t.Helper()
	id := newID()
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		_, err := NewMemberRepository().Create(ctx, store.NewMember{ID: id, Name: name, Colour: colour, Language: "en", CreatedAt: time.Now().Add(time.Minute)})
		return err
	}))
	return id
}

func TestTaskAndOccurrenceRepositories(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "a@example.com")
	room := d.addRoom(t, hh, "Kitchen")
	tasks, occurrences := NewTaskRepository(), NewOccurrenceRepository()

	for _, s := range []schedule.Schedule{noDate, onDay, deadline} {
		task, occ := d.addTask(t, hh, store.TaskFields{Title: "Bins", Notes: "Blue\nGreen", Schedule: s, AssigneeID: &member, RoomID: &room.ID})
		require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
			got, err := tasks.Get(ctx, task.ID)
			require.NoError(t, err)
			assert.Equal(t, task, got)
			assert.Equal(t, s, got.Schedule, "the schedule reads back as written")
			assert.Equal(t, "Blue\nGreen", got.Notes)
			assert.Equal(t, hh, got.HouseholdID)
			assert.Equal(t, &member, got.AssigneeID)
			assert.Equal(t, &room.ID, got.RoomID)

			o, err := occurrences.Get(ctx, occ.ID)
			require.NoError(t, err)
			assert.Equal(t, occ, o)
			assert.Equal(t, schedule.Open, o.State)
			assert.Equal(t, s.OneOff.Date, o.Due)
			assert.True(t, o.ActedOn.IsZero())
			assert.Nil(t, o.ActedBy)
			open, err := occurrences.GetOpen(ctx, task.ID)
			require.NoError(t, err)
			assert.Equal(t, occ, open)
			return nil
		}))
	}

	// Notes left empty are stored as none; an update replaces every field.
	task, occ := d.addTask(t, hh, store.TaskFields{Title: "Plain", Schedule: noDate})
	assert.Empty(t, task.Notes)
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		locked, err := tasks.GetForUpdate(ctx, task.ID)
		require.NoError(t, err)
		assert.Equal(t, task, locked)
		updated, err := tasks.Update(ctx, task.ID, store.TaskFields{Title: "Renamed", Notes: "n", Schedule: deadline, RoomID: &room.ID}, at.Add(time.Hour))
		require.NoError(t, err)
		assert.Equal(t, "Renamed", updated.Title)
		assert.Equal(t, deadline, updated.Schedule)
		assert.True(t, at.Add(time.Hour).Equal(updated.UpdatedAt))
		assert.True(t, at.Equal(updated.CreatedAt))
		updated, err = tasks.Update(ctx, task.ID, store.TaskFields{Title: "Renamed", Schedule: noDate}, at.Add(2*time.Hour))
		require.NoError(t, err)
		assert.Empty(t, updated.Notes)
		assert.Nil(t, updated.RoomID)

		n, err := tasks.CountOpen(ctx)
		require.NoError(t, err)
		assert.Equal(t, 4, n)

		// Close, then bring back.
		acted := at.Add(3 * time.Hour)
		require.NoError(t, occurrences.Close(ctx, occ.ID, store.Action{State: schedule.Done, On: tomorrow, By: &member, At: acted}))
		closed, err := occurrences.Get(ctx, occ.ID)
		require.NoError(t, err)
		assert.Equal(t, schedule.Done, closed.State)
		assert.Equal(t, tomorrow, closed.ActedOn)
		assert.Equal(t, &member, closed.ActedBy)
		assert.True(t, acted.Equal(closed.ActedAt))
		assert.ErrorIs(t, occurrences.Close(ctx, occ.ID, store.Action{State: schedule.Discarded, On: tomorrow, By: &member, At: acted}),
			store.ErrOccurrenceNotOpen, "only an open occurrence changes state")
		_, err = occurrences.GetOpen(ctx, task.ID)
		require.ErrorIs(t, err, store.ErrNotFound)
		n, err = tasks.CountOpen(ctx)
		require.NoError(t, err)
		assert.Equal(t, 3, n)

		require.NoError(t, occurrences.Reopen(ctx, occ.ID))
		back, err := occurrences.Get(ctx, occ.ID)
		require.NoError(t, err)
		assert.Equal(t, occ.ID, back.ID)
		assert.Equal(t, schedule.Open, back.State)
		assert.True(t, back.ActedOn.IsZero(), "the recorded action is cleared")
		assert.Nil(t, back.ActedBy)
		assert.True(t, back.ActedAt.IsZero())
		assert.ErrorIs(t, occurrences.Reopen(ctx, occ.ID), store.ErrOccurrenceNotOpen, "an open occurrence is not brought back")

		// The latest occurrence is the one created last.
		latest, err := occurrences.Latest(ctx, task.ID)
		require.NoError(t, err)
		assert.Equal(t, occ.ID, latest.ID, "the only one")
		require.NoError(t, occurrences.Close(ctx, occ.ID, store.Action{State: schedule.Done, On: tomorrow, By: &member, At: acted}))
		next, err := occurrences.Open(ctx, newID(), task.ID, schedule.Date{}, at.Add(4*time.Hour))
		require.NoError(t, err)
		latest, err = occurrences.Latest(ctx, task.ID)
		require.NoError(t, err)
		assert.Equal(t, next.ID, latest.ID)
		_, err = occurrences.Latest(ctx, newID())
		assert.ErrorIs(t, err, store.ErrNotFound)
		require.NoError(t, occurrences.Close(ctx, next.ID, store.Action{State: schedule.Done, On: tomorrow, By: &member, At: acted}))
		require.NoError(t, occurrences.Reopen(ctx, occ.ID))

		// A superseded one cannot be brought back.
		require.NoError(t, occurrences.Close(ctx, occ.ID, store.Action{State: schedule.Superseded, On: tomorrow, By: &member, At: acted}))
		assert.ErrorIs(t, occurrences.Reopen(ctx, occ.ID), store.ErrOccurrenceNotOpen)
		return nil
	}))

	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		list, err := occurrences.ListOpen(ctx)
		require.NoError(t, err)
		assert.Len(t, list, 3)
		for _, o := range list {
			assert.Equal(t, "Bins", o.Task.Title)
			assert.Empty(t, o.Task.Notes, "Now does not read the notes")
			require.NotNil(t, o.Assignee)
			assert.Equal(t, store.Member{ID: member, HouseholdID: hh, Name: "Sam", Colour: "magenta"}, *o.Assignee)
			require.NotNil(t, o.Room)
			assert.Equal(t, store.Room{ID: room.ID, HouseholdID: hh, Name: "Kitchen"}, *o.Room)
		}
		return nil
	}))
}

func TestATaskHasAtMostOneOpenOccurrence(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "a@example.com")
	task, occ := d.addTask(t, hh, store.TaskFields{Title: "t", Schedule: noDate})
	occurrences := NewOccurrenceRepository()

	err := d.inHousehold(t, hh, func(ctx context.Context) error {
		_, err := occurrences.Open(ctx, newID(), task.ID, schedule.Date{}, at)
		return err
	})
	assert.ErrorIs(t, err, store.ErrOpenOccurrenceExists)

	// Done, then a new one opened: the done one cannot come back beside it.
	var second store.Occurrence
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		if err := occurrences.Close(ctx, occ.ID, store.Action{State: schedule.Done, On: tomorrow, By: &member, At: at}); err != nil {
			return err
		}
		var err error
		second, err = occurrences.Open(ctx, newID(), task.ID, tomorrow, at)
		return err
	}))
	err = d.inHousehold(t, hh, func(ctx context.Context) error { return occurrences.Reopen(ctx, occ.ID) })
	assert.ErrorIs(t, err, store.ErrOpenOccurrenceExists)

	// The rule holds for a writer that skips the repository.
	_, err = d.superuser.Exec(t.Context(), `INSERT INTO occurrences (id, household_id, task_id, state) VALUES ($1, $2, $3, 'open')`, newID(), hh, task.ID)
	assert.Equal(t, codeUniqueViolation, pgCode(err))
	assert.NotEqual(t, occ.ID, second.ID)
}

// Another household's task, occurrence, member and room answer exactly as
// unknown ids do.
func TestOneHouseholdCannotReachAnothersTasks(t *testing.T) {
	d := newTenancyDB(t)
	a, memberA := d.household(t, "a@example.com")
	b, memberB := d.household(t, "b@example.com")
	roomA := d.addRoom(t, a, "Kitchen")
	taskA, occA := d.addTask(t, a, store.TaskFields{Title: "a's", Schedule: noDate, AssigneeID: &memberA, RoomID: &roomA.ID})
	taskB, occB := d.addTask(t, b, store.TaskFields{Title: "b's", Schedule: noDate})
	tasks, occurrences := NewTaskRepository(), NewOccurrenceRepository()

	unknown := newID()
	require.NoError(t, d.inHousehold(t, b, func(ctx context.Context) error {
		for _, id := range []uuid.UUID{taskA.ID, unknown} {
			_, err := tasks.Get(ctx, id)
			assert.ErrorIs(t, err, store.ErrNotFound)
			_, err = tasks.GetForUpdate(ctx, id)
			assert.ErrorIs(t, err, store.ErrNotFound)
			_, err = tasks.Update(ctx, id, store.TaskFields{Title: "stolen", Schedule: noDate}, at)
			assert.ErrorIs(t, err, store.ErrNotFound)
			_, err = occurrences.GetOpen(ctx, id)
			assert.ErrorIs(t, err, store.ErrNotFound)
		}
		for _, id := range []uuid.UUID{occA.ID, unknown} {
			_, err := occurrences.Get(ctx, id)
			assert.ErrorIs(t, err, store.ErrNotFound)
			assert.ErrorIs(t, occurrences.Close(ctx, id, store.Action{State: schedule.Done, On: tomorrow, By: &memberB, At: at}), store.ErrOccurrenceNotOpen)
			assert.ErrorIs(t, occurrences.Reopen(ctx, id), store.ErrOccurrenceNotOpen)
		}
		list, err := occurrences.ListOpen(ctx)
		require.NoError(t, err)
		require.Len(t, list, 1)
		assert.Equal(t, occB.ID, list[0].ID)
		n, err := tasks.CountOpen(ctx)
		require.NoError(t, err)
		assert.Equal(t, 1, n)
		return nil
	}))

	// A's member and room, named by b, are unknown to b: the database refuses
	// them as it refuses an id nobody has.
	for _, f := range []store.TaskFields{
		{Title: "t", Schedule: noDate, AssigneeID: &memberA},
		{Title: "t", Schedule: noDate, AssigneeID: &unknown},
	} {
		err := d.inHousehold(t, b, func(ctx context.Context) error { _, err := tasks.Create(ctx, newID(), f, at); return err })
		assert.ErrorIs(t, err, store.ErrMemberNotFound)
		err = d.inHousehold(t, b, func(ctx context.Context) error { _, err := tasks.Update(ctx, taskB.ID, f, at); return err })
		assert.ErrorIs(t, err, store.ErrMemberNotFound)
	}
	for _, f := range []store.TaskFields{
		{Title: "t", Schedule: noDate, RoomID: &roomA.ID},
		{Title: "t", Schedule: noDate, RoomID: &unknown},
	} {
		err := d.inHousehold(t, b, func(ctx context.Context) error { _, err := tasks.Create(ctx, newID(), f, at); return err })
		assert.ErrorIs(t, err, store.ErrRoomNotFound)
		err = d.inHousehold(t, b, func(ctx context.Context) error { _, err := tasks.Update(ctx, taskB.ID, f, at); return err })
		assert.ErrorIs(t, err, store.ErrRoomNotFound)
	}
	// An occurrence of b cannot be opened on a's task, nor closed by a's member.
	err := d.inHousehold(t, b, func(ctx context.Context) error {
		_, err := occurrences.Open(ctx, newID(), taskA.ID, schedule.Date{}, at)
		return err
	})
	assert.Equal(t, "23503", pgCode(err), "the task is not b's")
	err = d.inHousehold(t, b, func(ctx context.Context) error {
		return occurrences.Close(ctx, occB.ID, store.Action{State: schedule.Done, On: tomorrow, By: &memberA, At: at})
	})
	assert.Equal(t, "23503", pgCode(err), "the member is not b's")

	// a's rows are untouched.
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
		got, err := tasks.Get(ctx, taskA.ID)
		require.NoError(t, err)
		assert.Equal(t, "a's", got.Title)
		o, err := occurrences.Get(ctx, occA.ID)
		require.NoError(t, err)
		assert.Equal(t, schedule.Open, o.State)
		return nil
	}))
}

func TestTasksAreHiddenWithoutATenant(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	task, _ := d.addTask(t, a, store.TaskFields{Title: "t", Schedule: noDate})

	for _, table := range []string{"tasks", "occurrences"} {
		var n int
		require.NoError(t, d.app.QueryRow(t.Context(), `SELECT count(*) FROM `+table).Scan(&n))
		assert.Zero(t, n, table)
		var enabled, forced bool
		require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1`, table).Scan(&enabled, &forced))
		assert.True(t, enabled, table)
		assert.True(t, forced, table)
	}
	_, err := d.app.Exec(t.Context(), `INSERT INTO tasks (id, household_id, title, schedule_kind, one_off_mode) VALUES ($1, $2, 'x', 'one_off', 'no_date')`, newID(), a)
	assert.Equal(t, insufficientPrivilege, pgCode(err))
	_, err = d.app.Exec(t.Context(), `INSERT INTO occurrences (id, household_id, task_id, state) VALUES ($1, $2, $3, 'done')`, newID(), a, task.ID)
	assert.Equal(t, insufficientPrivilege, pgCode(err))
	tag, err := d.app.Exec(t.Context(), `UPDATE occurrences SET state = 'done', acted_on = '2026-12-05', acted_at = now()`)
	require.NoError(t, err)
	assert.Zero(t, tag.RowsAffected())

	// The application role cannot delete tasks, and of occurrences only an
	// open one an action set (see TestOnlyAnOpenNextOccurrenceCanBeDeleted).
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		_, err = tx.Exec(ctx, `SAVEPOINT s`)
		require.NoError(t, err)
		_, err = tx.Exec(ctx, `DELETE FROM tasks`)
		assert.Equal(t, insufficientPrivilege, pgCode(err), "tasks")
		_, err = tx.Exec(ctx, `ROLLBACK TO SAVEPOINT s`)
		require.NoError(t, err)
		tag, err := tx.Exec(ctx, `DELETE FROM occurrences`)
		require.NoError(t, err)
		assert.Zero(t, tag.RowsAffected(), "a task's first occurrence is kept")
		return nil
	}))
}

// The application role deletes an occurrence only when it is open and
// follows another (an undone next occurrence), and only in its household.
func TestOnlyAnOpenNextOccurrenceCanBeDeleted(t *testing.T) {
	d := newTenancyDB(t)
	a, member := d.household(t, "a@example.com")
	b, _ := d.household(t, "b@example.com")
	task, first := d.addTask(t, a, store.TaskFields{Title: "t", Schedule: noDate})
	otherTask, otherFirst := d.addTask(t, b, store.TaskFields{Title: "t", Schedule: noDate})
	insert := func(hh, task, follows uuid.UUID, state string) uuid.UUID {
		t.Helper()
		id := newID()
		var actedOn, actedAt any
		if state != "open" {
			actedOn, actedAt = "2026-12-06", at
		}
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO occurrences (id, household_id, task_id, state, follows_id, acted_on, acted_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			id, hh, task, state, follows, actedOn, actedAt)
		require.NoError(t, err)
		return id
	}
	_, err := d.superuser.Exec(t.Context(), `UPDATE occurrences SET state = 'done', acted_on = '2026-12-06', acted_at = $2, acted_by = $3 WHERE id = $1`, first.ID, at, member)
	require.NoError(t, err)
	doneNext := insert(a, task.ID, first.ID, "done")
	openNext := insert(a, task.ID, doneNext, "open")
	_, err = d.superuser.Exec(t.Context(), `UPDATE occurrences SET state = 'done', acted_on = '2026-12-06', acted_at = $2 WHERE id = $1`, otherFirst.ID, at)
	require.NoError(t, err)
	otherNext := insert(b, otherTask.ID, otherFirst.ID, "open")

	deleted := func(id uuid.UUID) int64 {
		t.Helper()
		var n int64
		require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
			tx, err := householdTx(ctx)
			require.NoError(t, err)
			tag, err := tx.Exec(ctx, `DELETE FROM occurrences WHERE id = $1`, id)
			n = tag.RowsAffected()
			return err
		}))
		return n
	}
	assert.Zero(t, deleted(first.ID), "a task's first occurrence is kept")
	assert.Zero(t, deleted(doneNext), "a next occurrence once done is kept")
	assert.Zero(t, deleted(otherNext), "another household's is out of reach")
	assert.EqualValues(t, 1, deleted(openNext), "an open next occurrence is taken back")
}

// An occurrence that another one follows is never deleted, even when the
// application role reopens it so that the delete policy would let it go:
// the link from the occurrence after it is kept. Removing the task still
// removes the whole chain.
func TestAnOccurrenceAnotherFollowsIsNeverDeleted(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	task, first := d.addTask(t, a, store.TaskFields{Title: "t", Schedule: noDate})
	insert := func(follows uuid.UUID, state string) uuid.UUID {
		t.Helper()
		id := newID()
		var actedOn, actedAt any
		if state != "open" {
			actedOn, actedAt = "2026-12-06", at
		}
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO occurrences (id, household_id, task_id, state, follows_id, acted_on, acted_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			id, a, task.ID, state, follows, actedOn, actedAt)
		require.NoError(t, err)
		return id
	}
	_, err := d.superuser.Exec(t.Context(), `UPDATE occurrences SET state = 'done', acted_on = '2026-12-06', acted_at = $2 WHERE id = $1`, first.ID, at)
	require.NoError(t, err)
	second := insert(first.ID, "done")
	third := insert(second, "open")

	err = d.inHousehold(t, a, func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		// Everything the application role may write: the third closed, the
		// second reopened, which the delete policy alone would let go.
		_, err = tx.Exec(ctx, `UPDATE occurrences SET state = 'superseded', acted_on = '2026-12-06', acted_at = $2 WHERE id = $1`, third, at)
		require.NoError(t, err)
		_, err = tx.Exec(ctx, `UPDATE occurrences SET state = 'open', acted_on = NULL, acted_by = NULL, acted_at = NULL WHERE id = $1`, second)
		require.NoError(t, err)
		_, err = tx.Exec(ctx, `DELETE FROM occurrences WHERE id = $1`, second)
		return err
	})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "occurrences_follows_fkey", "the delete is refused, not the link erased")

	var follows *uuid.UUID
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT follows_id FROM occurrences WHERE id = $1`, third).Scan(&follows))
	require.NotNil(t, follows)
	assert.Equal(t, second, *follows)

	_, err = d.superuser.Exec(t.Context(), `DELETE FROM tasks WHERE id = $1`, task.ID)
	require.NoError(t, err, "removing the task removes the chain")
	var left int
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT count(*) FROM occurrences WHERE task_id = $1`, task.ID).Scan(&left))
	assert.Zero(t, left)
}

// An occurrence can only follow an occurrence of its own task: the database
// refuses a follower of another task's occurrence, in the same household too.
func TestAnOccurrenceCannotFollowAnotherTasksOccurrence(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	_, first := d.addTask(t, a, store.TaskFields{Title: "one", Schedule: noDate})
	other, _ := d.addTask(t, a, store.TaskFields{Title: "two", Schedule: noDate})

	_, err := d.superuser.Exec(t.Context(), `INSERT INTO occurrences (id, household_id, task_id, state, follows_id, acted_on, acted_at) VALUES ($1, $2, $3, 'done', $4, '2026-12-06', $5)`,
		newID(), a, other.ID, first.ID, at)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "occurrences_follows_fkey")
}

func TestRemovingARoomLeavesItsTasksWithoutARoom(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "a@example.com")
	kitchen := d.addRoom(t, hh, "Kitchen")
	hall := d.addRoom(t, hh, "Hall")
	inKitchen, _ := d.addTask(t, hh, store.TaskFields{Title: "k", Schedule: noDate, AssigneeID: &member, RoomID: &kitchen.ID})
	inHall, _ := d.addTask(t, hh, store.TaskFields{Title: "h", Schedule: noDate, RoomID: &hall.ID})

	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error { return NewRoomRepository().Delete(ctx, kitchen.ID, member, at) }))
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		got, err := NewTaskRepository().Get(ctx, inKitchen.ID)
		require.NoError(t, err)
		assert.Nil(t, got.RoomID, "the room is emptied")
		assert.Equal(t, hh, got.HouseholdID, "nothing else changes")
		assert.Equal(t, &member, got.AssigneeID)
		assert.Equal(t, "k", got.Title)
		got, err = NewTaskRepository().Get(ctx, inHall.ID)
		require.NoError(t, err)
		assert.Equal(t, &hall.ID, got.RoomID, "another room's tasks keep it")
		return nil
	}))
	err := d.inHousehold(t, hh, func(ctx context.Context) error {
		_, err := NewTaskRepository().Update(ctx, inHall.ID,
			store.TaskFields{Title: "h", Schedule: noDate, RoomID: &kitchen.ID}, at)
		return err
	})
	assert.ErrorIs(t, err, store.ErrRoomNotFound, "a retained room cannot be reassigned")
}

// Removing a member empties their assignments and anonymizes their actions.
func TestRemovingAMemberLeavesTheirTasksUnassigned(t *testing.T) {
	d := newTenancyDB(t)
	hh, owner := d.household(t, "a@example.com")
	kim := d.addMember(t, hh, "Kim", "lime")
	task, occ := d.addTask(t, hh, store.TaskFields{Title: "t", Schedule: noDate, AssigneeID: &kim})
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		return NewOccurrenceRepository().Close(ctx, occ.ID, store.Action{State: schedule.Done, On: tomorrow, By: &kim, At: at})
	}))

	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		return NewMemberRepository().Delete(ctx, kim, owner, at)
	}))
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		got, err := NewTaskRepository().Get(ctx, task.ID)
		require.NoError(t, err)
		assert.Nil(t, got.AssigneeID)
		o, err := NewOccurrenceRepository().Get(ctx, occ.ID)
		require.NoError(t, err)
		assert.Nil(t, o.ActedBy)
		assert.Equal(t, schedule.Done, o.State, "the record stays")
		members, err := NewMemberRepository().List(ctx)
		require.NoError(t, err)
		require.Len(t, members, 1)
		assert.Equal(t, owner, members[0].ID)
		return nil
	}))
}

func TestMembersAreListedOldestFirst(t *testing.T) {
	d := newTenancyDB(t)
	hh, owner := d.household(t, "a@example.com")
	other, _ := d.household(t, "b@example.com")
	kim := d.addMember(t, hh, "Kim", "lime")
	d.addMember(t, other, "Lee", "sky")
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		members, err := NewMemberRepository().List(ctx)
		require.NoError(t, err)
		require.Len(t, members, 2, "only the household's own")
		assert.Equal(t, owner, members[0].ID)
		assert.Equal(t, kim, members[1].ID)
		assert.Equal(t, "Kim", members[1].Name)
		assert.Equal(t, "lime", members[1].Colour)
		return nil
	}))
}

func TestTaskTableRules(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "a@example.com")
	task, _ := d.addTask(t, hh, store.TaskFields{Title: "t", Schedule: noDate})
	insertTask := func(title string, notes *string, mode, date any) error {
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO tasks (id, household_id, title, notes, schedule_kind, one_off_mode, one_off_date) VALUES ($1, $2, $3, $4, 'one_off', $5, $6)`,
			newID(), hh, title, notes, mode, date)
		return err
	}
	empty := ""
	long := strings.Repeat("n", 2001)
	assert.Equal(t, "23514", pgCode(insertTask("", nil, "no_date", nil)), "a title has at least one character")
	assert.Equal(t, "23514", pgCode(insertTask(strings.Repeat("x", 121), nil, "no_date", nil)), "a title is at most 120 characters")
	assert.Equal(t, "23514", pgCode(insertTask("t", &empty, "no_date", nil)), "no notes is NULL, never empty")
	assert.Equal(t, "23514", pgCode(insertTask("t", &long, "no_date", nil)), "notes are at most 2000 characters")
	assert.Equal(t, "23514", pgCode(insertTask("t", nil, "no_date", "2026-12-06")), "no date has no date")
	assert.Equal(t, "23514", pgCode(insertTask("t", nil, "deadline", nil)), "a deadline has a date")
	assert.Equal(t, "23514", pgCode(insertTask("t", nil, "scheduled_day", nil)), "a scheduled day has a date")
	assert.Equal(t, "23514", pgCode(insertTask("t", nil, nil, nil)), "a one-off task has a mode")
	assert.Equal(t, "23514", pgCode(insertTask("t", nil, "sometime", nil)), "a known mode")
	assert.Equal(t, "23514", pgCode(insertTask("t", nil, "deadline", "infinity")), "a date is a real day")
	assert.Equal(t, "23514", pgCode(insertTask("t", nil, "scheduled_day", "-infinity")), "a date is a real day")
	require.NoError(t, insertTask(strings.Repeat("x", 120), &[]string{strings.Repeat("n", 2000)}[0], "scheduled_day", "2026-12-06"))

	insertOcc := func(state string, actedOn, actedAt any) error {
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO occurrences (id, household_id, task_id, state, acted_on, acted_by, acted_at) VALUES ($1, $2, $3, $4, $5, NULL, $6)`,
			newID(), hh, task.ID, state, actedOn, actedAt)
		return err
	}
	assert.Equal(t, "23514", pgCode(insertOcc("lost", "2026-12-06", at)), "a known state")
	assert.Equal(t, "23514", pgCode(insertOcc("done", nil, at)), "a state change has its day")
	assert.Equal(t, "23514", pgCode(insertOcc("done", "2026-12-06", nil)), "a state change has its time")
	assert.Equal(t, "23514", pgCode(insertOcc("open", "2026-12-06", at)), "an open occurrence has no action")
	assert.Equal(t, "23514", pgCode(insertOcc("done", "infinity", at)), "the day of an action is a real day")
	assert.Equal(t, "23514", pgCode(insertOcc("discarded", "-infinity", at)), "the day of an action is a real day")
	_, err := d.superuser.Exec(t.Context(), `INSERT INTO occurrences (id, household_id, task_id, state, due, acted_on, acted_at) VALUES ($1, $2, $3, 'expired', '2026-12-06', '2026-12-06', $4)`,
		newID(), hh, task.ID, at)
	require.NoError(t, err, "nobody acts on an expired one")
	_, err = d.superuser.Exec(t.Context(), `INSERT INTO occurrences (id, household_id, task_id, state, acted_by) VALUES ($1, $2, $3, 'open', $4)`, newID(), hh, task.ID, member)
	assert.Equal(t, "23514", pgCode(err), "an open occurrence names nobody who acted")
	_, err = d.superuser.Exec(t.Context(), `INSERT INTO occurrences (id, household_id, task_id, state, due, acted_on, acted_by, acted_at) VALUES ($1, $2, $3, 'expired', '2026-12-06', '2026-12-06', $4, $5)`,
		newID(), hh, task.ID, member, at)
	assert.Equal(t, "23514", pgCode(err), "an expired occurrence names nobody: the day passing expired it")
	_, err = d.superuser.Exec(t.Context(), `INSERT INTO occurrences (id, household_id, task_id, state, acted_on, acted_by, acted_at) VALUES ($1, $2, $3, 'done', '2026-12-06', $4, $5)`,
		newID(), hh, task.ID, member, at)
	require.NoError(t, err, "a done occurrence names who did it")
	for _, due := range []string{"infinity", "-infinity"} {
		_, err = d.superuser.Exec(t.Context(), `INSERT INTO occurrences (id, household_id, task_id, state, due) VALUES ($1, $2, $3, 'expired', $4)`, newID(), hh, task.ID, due)
		assert.Equal(t, "23514", pgCode(err), "an occurrence's date is a real day: "+due)
	}
}

func TestRepeatingTaskTableRules(t *testing.T) {
	d := newTenancyDB(t)
	hh, _ := d.household(t, "a@example.com")
	task, first := d.addTask(t, hh, store.TaskFields{Title: "t", Schedule: noDate})
	insertTask := func(kind, mode, date, every, unit, firstDue, end any) error {
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO tasks (id, household_id, title, schedule_kind, one_off_mode, one_off_date,
			after_completion_every, after_completion_unit, after_completion_first_due, schedule_end) VALUES ($1, $2, 't', $3, $4, $5, $6, $7, $8, $9)`,
			newID(), hh, kind, mode, date, every, unit, firstDue, end)
		return err
	}
	const ac = "after_completion"
	require.NoError(t, insertTask(ac, nil, nil, 1, "months", "2026-12-06", nil), "a repeating task without end")
	require.NoError(t, insertTask(ac, nil, nil, 999, "days", "2026-12-06", "2026-12-06"), "an end date on the first due date")
	assert.Equal(t, "23514", pgCode(insertTask("calendar", nil, nil, 1, "months", "2026-12-06", nil)), "a known kind")
	assert.Equal(t, "23514", pgCode(insertTask(ac, nil, nil, nil, "months", "2026-12-06", nil)), "the rule has its count")
	assert.Equal(t, "23514", pgCode(insertTask(ac, nil, nil, 1, nil, "2026-12-06", nil)), "the rule has its unit")
	assert.Equal(t, "23514", pgCode(insertTask(ac, nil, nil, 1, "months", nil, nil)), "the rule has its first due date")
	assert.Equal(t, "23514", pgCode(insertTask(ac, nil, nil, 0, "months", "2026-12-06", nil)), "every 1 at least")
	assert.Equal(t, "23514", pgCode(insertTask(ac, nil, nil, 1000, "months", "2026-12-06", nil)), "every 999 at most")
	assert.Equal(t, "23514", pgCode(insertTask(ac, nil, nil, 1, "fortnights", "2026-12-06", nil)), "a known unit")
	assert.Equal(t, "23514", pgCode(insertTask(ac, nil, nil, 1, "months", "infinity", nil)), "a first due date is a real day")
	assert.Equal(t, "23514", pgCode(insertTask(ac, nil, nil, 1, "months", "2026-12-06", "infinity")), "an end date is a real day")
	assert.Equal(t, "23514", pgCode(insertTask(ac, nil, nil, 1, "months", "2026-12-06", "2026-12-05")), "an end date is not before the first due date")
	assert.Equal(t, "23514", pgCode(insertTask(ac, "no_date", nil, 1, "months", "2026-12-06", nil)), "no one-off columns on a repeating task")
	assert.Equal(t, "23514", pgCode(insertTask("one_off", "no_date", nil, 1, "months", "2026-12-06", nil)), "no rule on a one-off task")
	assert.Equal(t, "23514", pgCode(insertTask("one_off", "no_date", nil, nil, nil, nil, "2026-12-06")), "no end date on a one-off task")

	// An occurrence follows another of its own household, never itself, and
	// an action sets at most one.
	self := newID()
	_, err := d.superuser.Exec(t.Context(), `INSERT INTO occurrences (id, household_id, task_id, state, follows_id, acted_on, acted_at) VALUES ($1, $2, $3, 'done', $1, '2026-12-06', $4)`,
		self, hh, task.ID, at)
	assert.Equal(t, "23514", pgCode(err), "an occurrence does not follow itself")
	other, _ := d.household(t, "b@example.com")
	_, otherOcc := d.addTask(t, other, store.TaskFields{Title: "t", Schedule: noDate})
	insertNext := func(follows uuid.UUID) error {
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO occurrences (id, household_id, task_id, state, follows_id, acted_on, acted_at) VALUES ($1, $2, $3, 'done', $4, '2026-12-06', $5)`,
			newID(), hh, task.ID, follows, at)
		return err
	}
	assert.Equal(t, "23503", pgCode(insertNext(otherOcc.ID)), "the occurrence followed is of the same household")
	require.NoError(t, insertNext(first.ID))
	assert.Equal(t, codeUniqueViolation, pgCode(insertNext(first.ID)), "an action sets one next occurrence")
}

// Two transactions close the same occurrence at once: exactly one does.
func TestRacingClosesChangeTheOccurrenceOnce(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "a@example.com")
	_, occ := d.addTask(t, hh, store.TaskFields{Title: "t", Schedule: noDate})
	const n = 8
	errs := make(chan error, n)
	var wg sync.WaitGroup
	for i := range n {
		state := schedule.Done
		if i%2 == 1 {
			state = schedule.Discarded
		}
		wg.Go(func() {
			errs <- d.inHousehold(t, hh, func(ctx context.Context) error {
				return NewOccurrenceRepository().Close(ctx, occ.ID, store.Action{State: state, On: tomorrow, By: &member, At: at})
			})
		})
	}
	wg.Wait()
	close(errs)
	ok := 0
	for err := range errs {
		if err == nil {
			ok++
			continue
		}
		assert.ErrorIs(t, err, store.ErrOccurrenceNotOpen)
	}
	assert.Equal(t, 1, ok)
}

// The household's lock on its open tasks is bounded: a request that cannot
// have it in time is told the tasks are busy, and another household is not
// held up.
func TestTheTaskLockIsBoundedAndPerHousehold(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	b, _ := d.household(t, "b@example.com")
	held := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- NewTransactor(d.app).Do(tenant.With(t.Context(), a), func(ctx context.Context) error {
			if err := NewTaskRepository().Lock(ctx); err != nil {
				return err
			}
			close(held)
			<-release
			return nil
		})
	}()
	select {
	case <-held:
	case err := <-done:
		t.Fatalf("household a never got its lock: %v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("household a did not get its lock in time")
	}
	short := &TaskRepository{lockWait: 100 * time.Millisecond}
	err := d.inHousehold(t, a, func(ctx context.Context) error { return short.Lock(ctx) })
	assert.ErrorIs(t, err, store.ErrTasksBusy)
	require.NoError(t, d.inHousehold(t, b, func(ctx context.Context) error {
		if err := short.Lock(ctx); err != nil {
			return err
		}
		// The bound is put back once the lock is held.
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		var timeout string
		require.NoError(t, tx.QueryRow(ctx, `SELECT current_setting('lock_timeout')`).Scan(&timeout))
		assert.Equal(t, "0", timeout)
		return nil
	}))
	close(release)
	require.NoError(t, <-done)
}

func TestTaskRepositoriesRefuseOutsideAHouseholdTransaction(t *testing.T) {
	d := newTenancyDB(t)
	_, err := NewTaskRepository().Get(t.Context(), newID())
	assert.ErrorIs(t, err, ErrNoTransaction)
	_, err = NewOccurrenceRepository().ListOpen(t.Context())
	assert.ErrorIs(t, err, ErrNoTransaction)
	err = d.inIdentity(t, func(ctx context.Context) error { return NewTaskRepository().Lock(ctx) })
	assert.ErrorIs(t, err, ErrNotHouseholdTransaction)
}

// A task that repeats after completion is written and read back whole, by
// every read, and an edit to another kind empties its columns.
func TestRepeatingTasksAreStored(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "a@example.com")
	tasks, occurrences := NewTaskRepository(), NewOccurrenceRepository()
	monthly := schedule.Schedule{Kind: schedule.AfterCompletionKind, AfterCompletion: schedule.AfterCompletion{
		Interval: schedule.Interval{Every: 3, Unit: schedule.Months}, FirstDue: tomorrow,
	}}
	ending := monthly
	ending.AfterCompletion.End = schedule.Date{Year: 2027, Month: time.June, Day: 30}
	ending.AfterCompletion.Interval = schedule.Interval{Every: 999, Unit: schedule.Days}

	var task store.Task
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		var err error
		task, err = tasks.Create(ctx, newID(), store.TaskFields{Title: "Filter", Schedule: monthly}, at)
		require.NoError(t, err)
		assert.Equal(t, monthly, task.Schedule)
		got, err := tasks.Get(ctx, task.ID)
		require.NoError(t, err)
		assert.Equal(t, monthly, got.Schedule)
		for _, unit := range []schedule.Unit{schedule.Days, schedule.Weeks, schedule.Years} {
			s := ending
			s.AfterCompletion.Interval.Unit = unit
			got, err = tasks.Update(ctx, task.ID, store.TaskFields{Title: "Filter", Schedule: s}, at)
			require.NoError(t, err)
			assert.Equal(t, s, got.Schedule, unit.String())
		}
		got, err = tasks.Update(ctx, task.ID, store.TaskFields{Title: "Filter", Schedule: ending}, at)
		require.NoError(t, err)
		assert.Equal(t, ending, got.Schedule, "with its end date")
		_, err = occurrences.Open(ctx, newID(), task.ID, tomorrow, at)
		return err
	}))
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		list, err := occurrences.ListOpen(ctx)
		require.NoError(t, err)
		require.Len(t, list, 1)
		assert.Equal(t, ending, list[0].Task.Schedule, "Now reads the schedule too")
		got, err := tasks.GetForUpdate(ctx, task.ID)
		require.NoError(t, err)
		assert.Equal(t, ending, got.Schedule)

		// To one-off and back: the other kind's columns are emptied, or the
		// table's checks would refuse the row.
		got, err = tasks.Update(ctx, task.ID, store.TaskFields{Title: "Filter", Schedule: noDate}, at)
		require.NoError(t, err)
		assert.Equal(t, noDate, got.Schedule)
		got, err = tasks.Update(ctx, task.ID, store.TaskFields{Title: "Filter", Schedule: monthly, AssigneeID: &member}, at)
		require.NoError(t, err)
		assert.Equal(t, monthly, got.Schedule)

		_, err = tasks.Create(ctx, newID(), store.TaskFields{Title: "x", Schedule: schedule.Schedule{Kind: schedule.CalendarKind}}, at)
		assert.ErrorIs(t, err, errUnstorableSchedule, "a calendar schedule without its rule cannot be stored")
		return nil
	}))
}

// The next occurrence an action set is found by the one it follows, and
// only an open one is taken back.
func TestTheNextOccurrenceIsFoundAndTakenBack(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "a@example.com")
	other, _ := d.household(t, "b@example.com")
	task, first := d.addTask(t, hh, store.TaskFields{Title: "t", Schedule: noDate})
	occurrences := NewOccurrenceRepository()
	next := schedule.Date{Year: 2026, Month: time.December, Day: 13}

	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		_, err := occurrences.Following(ctx, first.ID)
		require.ErrorIs(t, err, store.ErrNotFound, "nothing follows yet")
		require.NoError(t, occurrences.Close(ctx, first.ID, store.Action{State: schedule.Done, On: tomorrow, By: &member, At: at}))
		opened, err := occurrences.OpenNext(ctx, newID(), task.ID, first.ID, next, at.Add(time.Second))
		require.NoError(t, err)
		require.NotNil(t, opened.FollowsID)
		assert.Equal(t, first.ID, *opened.FollowsID)
		assert.Equal(t, next, opened.Due)
		assert.Nil(t, first.FollowsID, "a task's first occurrence follows none")

		found, err := occurrences.Following(ctx, first.ID)
		require.NoError(t, err)
		assert.Equal(t, opened, found)
		latest, err := occurrences.Latest(ctx, task.ID)
		require.NoError(t, err)
		assert.Equal(t, opened.ID, latest.ID)

		assert.ErrorIs(t, occurrences.DeleteNext(ctx, first.ID), store.ErrOccurrenceNotOpen, "a task's first occurrence is never removed")
		require.NoError(t, occurrences.DeleteNext(ctx, opened.ID))
		_, err = occurrences.Get(ctx, opened.ID)
		require.ErrorIs(t, err, store.ErrNotFound, "removed, not kept")
		_, err = occurrences.Following(ctx, first.ID)
		require.ErrorIs(t, err, store.ErrNotFound)
		require.NoError(t, occurrences.Reopen(ctx, first.ID))

		// A next occurrence that was handled stays.
		require.NoError(t, occurrences.Close(ctx, first.ID, store.Action{State: schedule.Discarded, On: tomorrow, By: &member, At: at}))
		again, err := occurrences.OpenNext(ctx, newID(), task.ID, first.ID, next, at.Add(2*time.Second))
		require.NoError(t, err)
		require.NoError(t, occurrences.Close(ctx, again.ID, store.Action{State: schedule.Done, On: tomorrow, By: &member, At: at}))
		assert.ErrorIs(t, occurrences.DeleteNext(ctx, again.ID), store.ErrOccurrenceNotOpen)
		return nil
	}))

	// One open occurrence per task still (the statement fails, so in a
	// transaction of its own).
	err := d.inHousehold(t, hh, func(ctx context.Context) error {
		require.NoError(t, occurrences.Reopen(ctx, first.ID))
		_, err := occurrences.OpenNext(ctx, newID(), task.ID, first.ID, next, at)
		return err
	})
	require.ErrorIs(t, err, store.ErrOpenOccurrenceExists)

	// Another household reaches none of it.
	require.NoError(t, d.inHousehold(t, other, func(ctx context.Context) error {
		_, err := occurrences.Following(ctx, first.ID)
		require.ErrorIs(t, err, store.ErrNotFound)
		return nil
	}))
	err = d.inHousehold(t, other, func(ctx context.Context) error {
		_, err := occurrences.OpenNext(ctx, newID(), task.ID, first.ID, next, at)
		return err
	})
	assert.Equal(t, "23503", pgCode(err), "neither the task nor the occurrence is b's")
}
