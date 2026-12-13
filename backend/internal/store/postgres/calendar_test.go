package postgres

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/schedule"
	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/store/postgres/gen"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

func weekday(w time.Weekday) *time.Weekday { return &w }

// Every calendar pattern, and the miss policy, are stored and read back as
// they were given, by every read.
func TestCalendarTasksAreStored(t *testing.T) {
	d := newTenancyDB(t)
	hh, _ := d.household(t, "a@example.com")
	tasks, occurrences := NewTaskRepository(), NewOccurrenceRepository()
	from := schedule.Date{Year: 2026, Month: time.December, Day: 1}
	cal := func(c schedule.Calendar) schedule.Schedule {
		c.From = from
		return schedule.Schedule{Kind: schedule.CalendarKind, Calendar: c}
	}
	schedules := []schedule.Schedule{
		cal(schedule.Calendar{Pattern: schedule.EveryInterval, Every: 2, Unit: schedule.Weeks}),
		cal(schedule.Calendar{Pattern: schedule.EveryInterval, Every: 999, Unit: schedule.Days, End: schedule.Date{Year: 2027, Month: time.June, Day: 30}}),
		cal(schedule.Calendar{Pattern: schedule.ChosenWeekdays, Every: 1, Weekdays: []time.Weekday{time.Monday, time.Thursday, time.Sunday}}),
		cal(schedule.Calendar{Pattern: schedule.DayOfMonth, Every: 3, DayOfMonth: 31}),
		cal(schedule.Calendar{Pattern: schedule.NthWeekday, Every: 1, Ordinal: schedule.Last, Weekday: weekday(time.Sunday)}),
		cal(schedule.Calendar{Pattern: schedule.NthWeekday, Every: 12, Ordinal: 2, Weekday: weekday(time.Tuesday)}),
	}
	var task store.Task
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		var err error
		task, err = tasks.Create(ctx, newID(), store.TaskFields{Title: "Bins", Schedule: schedules[0]}, at)
		require.NoError(t, err)
		assert.Equal(t, schedules[0], task.Schedule)
		assert.Equal(t, schedule.AutoDiscard, task.Policy, "left out, a calendar task's default")
		for _, s := range schedules {
			got, err := tasks.Update(ctx, task.ID, store.TaskFields{Title: "Bins", Schedule: s, Policy: schedule.StaysUntilHandled}, at)
			require.NoError(t, err)
			assert.Equal(t, s, got.Schedule)
			assert.Equal(t, schedule.StaysUntilHandled, got.Policy)
			got, err = tasks.Get(ctx, task.ID)
			require.NoError(t, err)
			assert.Equal(t, s, got.Schedule)
		}
		// Weekdays come back Monday first, whatever order they were given in.
		given := cal(schedule.Calendar{Pattern: schedule.ChosenWeekdays, Every: 2, Weekdays: []time.Weekday{time.Sunday, time.Wednesday}})
		got, err := tasks.Update(ctx, task.ID, store.TaskFields{Title: "Bins", Schedule: given, Policy: schedule.AutoDiscard}, at)
		require.NoError(t, err)
		assert.Equal(t, []time.Weekday{time.Wednesday, time.Sunday}, got.Schedule.Calendar.Weekdays)
		_, err = occurrences.Open(ctx, newID(), task.ID, from, at)
		return err
	}))
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		list, err := occurrences.ListOpen(ctx)
		require.NoError(t, err)
		require.Len(t, list, 1)
		assert.Equal(t, schedule.CalendarKind, list[0].Task.Schedule.Kind, "Now reads the rule too")
		assert.Equal(t, schedule.AutoDiscard, list[0].Task.Policy, "and the policy")
		got, err := tasks.GetForUpdate(ctx, task.ID)
		require.NoError(t, err)
		assert.Equal(t, schedule.AutoDiscard, got.Policy)

		// To one-off and back: the calendar columns are emptied.
		got, err = tasks.Update(ctx, task.ID, store.TaskFields{Title: "Bins", Schedule: noDate}, at)
		require.NoError(t, err)
		assert.Equal(t, noDate, got.Schedule)
		assert.Equal(t, schedule.StaysUntilHandled, got.Policy, "left out, a one-off task's default")
		got, err = tasks.Update(ctx, task.ID, store.TaskFields{Title: "Bins", Schedule: schedules[3], Policy: schedule.AutoDiscard}, at)
		require.NoError(t, err)
		assert.Equal(t, schedules[3], got.Schedule)

		_, err = tasks.Create(ctx, newID(), store.TaskFields{Title: "x", Schedule: schedule.Schedule{Kind: schedule.CalendarKind}}, at)
		assert.ErrorIs(t, err, errUnstorableSchedule, "a calendar schedule without its rule")
		return nil
	}))
}

// The table refuses a calendar rule that is not whole, a miss policy it
// does not know, and an expired occurrence that a member acted on or that
// is recorded on another day than its own.
func TestCalendarTaskTableRules(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "a@example.com")
	insert := func(cols string, vals ...any) error {
		args := []any{newID(), hh}
		args = append(args, vals...)
		ph := ""
		for i := range vals {
			ph += ", $" + string(rune('3'+i))
		}
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO tasks (id, household_id, title, schedule_kind, `+cols+`) VALUES ($1, $2, 't', 'calendar'`+ph+`)`, args...)
		return err
	}
	const interval = "calendar_pattern, calendar_every, calendar_unit, calendar_from"
	require.NoError(t, insert(interval, "interval", 1, "days", "2026-12-01"))
	require.NoError(t, insert("calendar_pattern, calendar_every, calendar_weekdays, calendar_from", "weekdays", 1, 127, "2026-12-01"))
	require.NoError(t, insert("calendar_pattern, calendar_every, calendar_day_of_month, calendar_from", "day_of_month", 1, 31, "2026-12-01"))
	require.NoError(t, insert("calendar_pattern, calendar_every, calendar_ordinal, calendar_weekday, calendar_from", "nth_weekday", 1, -1, "sunday", "2026-12-01"))
	require.NoError(t, insert(interval+", schedule_end", "interval", 1, "days", "2026-12-01", "2026-12-01"), "an end on its first day")
	for name, err := range map[string]error{
		"a known pattern":                  insert(interval, "fortnightly", 1, "days", "2026-12-01"),
		"every 1 at least":                 insert(interval, "interval", 0, "days", "2026-12-01"),
		"every 999 at most":                insert(interval, "interval", 1000, "days", "2026-12-01"),
		"the rule has its from date":       insert("calendar_pattern, calendar_every, calendar_unit", "interval", 1, "days"),
		"a from date is a real day":        insert(interval, "interval", 1, "days", "infinity"),
		"an interval has its unit":         insert("calendar_pattern, calendar_every, calendar_from", "interval", 1, "2026-12-01"),
		"an interval has no weekdays":      insert(interval+", calendar_weekdays", "interval", 1, "days", "2026-12-01", 1),
		"at least one weekday":             insert("calendar_pattern, calendar_every, calendar_weekdays, calendar_from", "weekdays", 1, 0, "2026-12-01"),
		"seven weekdays at most":           insert("calendar_pattern, calendar_every, calendar_weekdays, calendar_from", "weekdays", 1, 128, "2026-12-01"),
		"a day of the month up to 31":      insert("calendar_pattern, calendar_every, calendar_day_of_month, calendar_from", "day_of_month", 1, 32, "2026-12-01"),
		"a known ordinal":                  insert("calendar_pattern, calendar_every, calendar_ordinal, calendar_weekday, calendar_from", "nth_weekday", 1, 5, "sunday", "2026-12-01"),
		"the nth weekday has its weekday":  insert("calendar_pattern, calendar_every, calendar_ordinal, calendar_from", "nth_weekday", 1, 1, "2026-12-01"),
		"a known weekday":                  insert("calendar_pattern, calendar_every, calendar_ordinal, calendar_weekday, calendar_from", "nth_weekday", 1, 1, "funday", "2026-12-01"),
		"an end is not before the from":    insert(interval+", schedule_end", "interval", 1, "days", "2026-12-01", "2026-11-30"),
		"no one-off columns on a calendar": insert(interval+", one_off_mode", "interval", 1, "days", "2026-12-01", "no_date"),
		"no after-completion columns":      insert(interval+", after_completion_every", "interval", 1, "days", "2026-12-01", 1),
		"a known miss policy":              insert(interval+", miss_policy", "interval", 1, "days", "2026-12-01", "forgotten"),
	} {
		assert.Equal(t, "23514", pgCode(err), name)
	}
	_, err := d.superuser.Exec(t.Context(), `INSERT INTO tasks (id, household_id, title, schedule_kind, one_off_mode, calendar_every) VALUES ($1, $2, 't', 'one_off', 'no_date', 1)`, newID(), hh)
	assert.Equal(t, "23514", pgCode(err), "no calendar columns on a one-off task")
	oneOff := func(mode, date, policy any) error {
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO tasks (id, household_id, title, schedule_kind, one_off_mode, one_off_date, miss_policy) VALUES ($1, $2, 't', 'one_off', $3, $4, $5)`,
			newID(), hh, mode, date, policy)
		return err
	}
	require.NoError(t, oneOff("scheduled_day", "2026-12-06", "auto_discard"), "a dated one-off may auto-discard")
	require.NoError(t, oneOff("no_date", nil, "stays_until_handled"))
	assert.Equal(t, "23514", pgCode(oneOff("no_date", nil, "auto_discard")), "an undated one-off always stays until handled")

	task, _ := d.addTask(t, hh, store.TaskFields{Title: "t", Schedule: onDay})
	expire := func(due any, on string, by any) error {
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO occurrences (id, household_id, task_id, state, due, acted_on, acted_at, acted_by) VALUES ($1, $2, $3, 'expired', $4, $5, $6, $7)`,
			newID(), hh, task.ID, due, on, at, by)
		return err
	}
	require.NoError(t, expire("2026-12-06", "2026-12-06", nil))
	assert.Equal(t, "23514", pgCode(expire(nil, "2026-12-06", nil)), "an expired occurrence has a date")
	assert.Equal(t, "23514", pgCode(expire("2026-12-06", "2026-12-07", nil)), "an expired occurrence is recorded on its own date")
	assert.Equal(t, "23514", pgCode(expire("2026-12-06", "2026-12-06", member)), "nobody expires an occurrence")
}

// The closures an engine step produced without a stored occurrence (the
// days missed while nobody looked) are recorded in one go; nothing but an
// expired or superseded one can be recorded that way.
func TestMissedOccurrencesAreRecorded(t *testing.T) {
	d := newTenancyDB(t)
	hh, _ := d.household(t, "a@example.com")
	other, _ := d.household(t, "b@example.com")
	task, _ := d.addTask(t, hh, store.TaskFields{Title: "t", Schedule: onDay})
	day := func(n int) schedule.Date { return schedule.Date{Year: 2026, Month: time.December, Day: n} }
	occurrences := NewOccurrenceRepository()
	closed := []store.ClosedOccurrence{
		{ID: newID(), Due: day(1), State: schedule.Expired, On: day(1)},
		{ID: newID(), Due: day(2), State: schedule.Superseded, On: day(3)},
	}
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		return occurrences.Record(ctx, task.ID, closed, at)
	}))
	rows, err := d.superuser.Query(t.Context(), `SELECT id, state, due::text, acted_on::text, acted_by IS NULL, acted_at FROM occurrences WHERE task_id = $1 AND state <> 'open' ORDER BY due`, task.ID)
	require.NoError(t, err)
	type row struct {
		id             uuid.UUID
		state, due, on string
		nobody         bool
		actedAt        time.Time
	}
	var got []row
	for rows.Next() {
		var r row
		require.NoError(t, rows.Scan(&r.id, &r.state, &r.due, &r.on, &r.nobody, &r.actedAt))
		r.actedAt = r.actedAt.UTC()
		got = append(got, r)
	}
	require.NoError(t, rows.Err())
	assert.Equal(t, []row{
		{closed[0].ID, "expired", "2026-12-01", "2026-12-01", true, at},
		{closed[1].ID, "superseded", "2026-12-02", "2026-12-03", true, at},
	}, got)

	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		return occurrences.Record(ctx, task.ID, nil, at)
	}), "nothing to record")
	for _, s := range []schedule.State{schedule.Open, schedule.Done, schedule.Discarded} {
		err := d.inHousehold(t, hh, func(ctx context.Context) error {
			return occurrences.Record(ctx, task.ID, []store.ClosedOccurrence{{ID: newID(), Due: day(4), State: s, On: day(4)}}, at)
		})
		assert.Error(t, err, "%v is not recorded this way", s)
	}
	err = d.inHousehold(t, other, func(ctx context.Context) error {
		return occurrences.Record(ctx, task.ID, []store.ClosedOccurrence{{ID: newID(), Due: day(5), State: schedule.Expired, On: day(5)}}, at)
	})
	assert.Error(t, err, "another household's task is out of reach")
	err = d.inHousehold(t, hh, func(ctx context.Context) error {
		return occurrences.Record(ctx, task.ID, []store.ClosedOccurrence{{ID: newID(), State: schedule.Superseded, On: day(5)}}, at)
	})
	assert.Error(t, err, "a missed occurrence has a date")
	long := make([]store.ClosedOccurrence, store.MaxRecorded+1)
	for i := range long {
		long[i] = store.ClosedOccurrence{ID: newID(), Due: day(1), State: schedule.Superseded, On: day(2)}
	}
	err = d.inHousehold(t, hh, func(ctx context.Context) error { return occurrences.Record(ctx, task.ID, long, at) })
	assert.Error(t, err, "more than a year's worth at once")
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		return occurrences.Record(ctx, task.ID, long[:store.MaxRecorded], at)
	}), "up to the cap")
	assert.Equal(t, 2+store.MaxRecorded, count(t, t.Context(), d.superuser, `SELECT count(*) FROM occurrences WHERE task_id = $1 AND state <> 'open'`, task.ID))
}

// The job finds the households that are due by the database's clock, soonest
// first, and nothing else about them; it cannot ask for households that are
// not due yet. A household moves its own next visit forward only.
func TestTheHouseholdsToRollForward(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	b, _ := d.household(t, "b@example.com")
	c, _ := d.household(t, "c@example.com")
	_, err := d.superuser.Exec(t.Context(), `UPDATE households SET roll_forward_at = CASE id
		WHEN $1::uuid THEN now() - interval '1 hour' WHEN $2::uuid THEN now() - interval '2 hours' ELSE now() + interval '1 hour' END`, a, b)
	require.NoError(t, err)

	due := func() []uuid.UUID {
		var ids []uuid.UUID
		require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
			var err error
			ids, err = NewRollForwardRepository().Due(ctx)
			return err
		}))
		return ids
	}
	assert.Equal(t, []uuid.UUID{b, a}, due(), "the due ones, soonest first")

	for _, call := range []string{
		`SELECT public.households_to_roll_forward('infinity')`,
		`SELECT public.households_to_roll_forward(now() + interval '1 day')`,
	} {
		_, err := d.app.Exec(t.Context(), call)
		assert.Equal(t, "42883", pgCode(err), "%s: it takes no time", call)
	}
	assert.Zero(t, count(t, t.Context(), d.app, `SELECT count(*) FROM households`), "the application role still sees no household without a tenant")

	households := NewHouseholdRepository()
	later := time.Now().Add(24 * time.Hour)
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
		return deferred(households.SetRollForwardAt(ctx, later, "Europe/Paris"))
	}))
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error { return deferred(households.SetRollForwardAt(ctx, at, "Europe/Paris")) }), "an older time")
	var stored time.Time
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT roll_forward_at FROM households WHERE id = $1`, a).Scan(&stored))
	assert.WithinDuration(t, later, stored, time.Microsecond, "never moved back")
	assert.Equal(t, []uuid.UUID{b}, due())
	_, err = d.superuser.Exec(t.Context(), `UPDATE households SET roll_forward_at = now() - interval '1 hour' WHERE id = $1`, c)
	require.NoError(t, err)
	assert.Equal(t, []uuid.UUID{b, c}, due())

	// A household transaction moves only its own household.
	require.NoError(t, d.inHousehold(t, b, func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		if err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `UPDATE households SET roll_forward_at = now() + interval '1 year' WHERE id = $1`, c)
		require.NoError(t, err)
		assert.Zero(t, tag.RowsAffected())
		return nil
	}))
	assert.Equal(t, []uuid.UUID{b, c}, due())

	// Inside a household transaction the function answers nothing, though
	// households are due: only a transaction that names no household asks.
	require.NoError(t, d.inHousehold(t, b, func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		if err != nil {
			return err
		}
		assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM public.households_to_roll_forward()`))
		return nil
	}))

	// The time is a real instant, and the app never writes it more than four
	// days ahead: a far-future value heals at the next write.
	_, err = d.superuser.Exec(t.Context(), `UPDATE households SET roll_forward_at = 'infinity' WHERE id = $1`, c)
	assert.Equal(t, "23514", pgCode(err), "never infinity")
	require.NoError(t, d.inHousehold(t, c, func(ctx context.Context) error {
		return deferred(households.SetRollForwardAt(ctx, time.Now().Add(400*24*time.Hour), "Europe/Paris"))
	}))
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT roll_forward_at FROM households WHERE id = $1`, c).Scan(&stored))
	assert.WithinDuration(t, time.Now().Add(96*time.Hour), stored, time.Minute, "cut to four days ahead")
	_, err = d.superuser.Exec(t.Context(), `UPDATE households SET roll_forward_at = now() + interval '1 year' WHERE id = $1`, c)
	require.NoError(t, err)
	next := time.Now().Add(20 * time.Hour)
	require.NoError(t, d.inHousehold(t, c, func(ctx context.Context) error {
		return deferred(households.SetRollForwardAt(ctx, next, "Europe/Paris"))
	}))
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT roll_forward_at FROM households WHERE id = $1`, c).Scan(&stored))
	assert.WithinDuration(t, time.Now().Add(96*time.Hour), stored, time.Minute, "a wrong far-future value is brought back")
}

// One caller at a time brings a household's tasks up to date: another waits
// at most its bound, then is told the tasks are busy; another household is
// not held up, and neither is the tasks lock. The lock is given back when
// the holder ends, whether it failed or not.
func TestTheRollForwardLockIsBoundedAndPerHousehold(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	b, _ := d.household(t, "b@example.com")
	lock := NewRollForwardLock(d.app)
	held, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		done <- lock.Hold(tenant.With(t.Context(), a), func(context.Context) error {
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
	short := &RollForwardLock{db: d.app, wait: 100 * time.Millisecond, poll: 10 * time.Millisecond}
	ran := false
	start := time.Now()
	err := short.Hold(tenant.With(t.Context(), a), func(context.Context) error { ran = true; return nil })
	assert.ErrorIs(t, err, store.ErrTasksBusy)
	assert.False(t, ran, "busy: nothing runs")
	assert.Less(t, time.Since(start), 2*time.Second, "waited about its bound")
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error { return NewTaskRepository().Lock(ctx) }),
		"the tasks lock is another lock")
	require.NoError(t, short.Hold(tenant.With(t.Context(), b), func(context.Context) error { return nil }))
	close(release)
	require.NoError(t, <-done)
	d.requireRollForwardFree(t, b) // checked once a's holder has ended: a failed check must not leave it waiting
	d.requireRollForwardFree(t, a)
	require.NoError(t, short.Hold(tenant.With(t.Context(), a), func(context.Context) error { return nil }), "free once the holder ends")
	d.requireRollForwardFree(t, a)

	failed := errors.New("the walk failed")
	assert.ErrorIs(t, lock.Hold(tenant.With(t.Context(), a), func(context.Context) error { return failed }), failed)
	d.requireRollForwardFree(t, a)

	// A holder whose context ends while it holds the lock gives it back.
	ctx, cancel := context.WithCancel(tenant.With(t.Context(), a))
	err = lock.Hold(ctx, func(ctx context.Context) error {
		cancel()
		return NewTransactor(d.app).Do(ctx, func(context.Context) error { return nil })
	})
	assert.ErrorIs(t, err, context.Canceled)
	d.requireRollForwardFree(t, a)

	// Neither inside a transaction nor inside another hold.
	assert.ErrorIs(t, d.inHousehold(t, a, func(ctx context.Context) error {
		return lock.Hold(ctx, func(context.Context) error { return nil })
	}), ErrNestedTransaction)
	assert.ErrorIs(t, lock.Hold(tenant.With(t.Context(), a), func(ctx context.Context) error {
		return lock.Hold(ctx, func(context.Context) error { return nil })
	}), errNestedHold)
	assert.ErrorIs(t, lock.Hold(t.Context(), func(context.Context) error { return nil }), ErrNoTenant)
}

// A holder runs all its transactions on the connection that holds the lock,
// one after the other: with a pool of one connection it never waits for a
// second, and between its transactions it is not idle in one, so it can
// hold the lock longer than the idle-in-transaction timeout.
func TestTheRollForwardLockUsesOneConnection(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	cfg := testPoolCfg
	cfg.MaxConns, cfg.IdleInTransactionTimeout = 1, 300*time.Millisecond
	one, err := NewPool(t.Context(), d.appURL, cfg)
	require.NoError(t, err)
	t.Cleanup(one.Close)
	ctx, cancel := context.WithTimeout(tenant.With(t.Context(), a), 10*time.Second)
	defer cancel()
	var pids []int32
	pid := func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		if err != nil {
			return err
		}
		var p int32
		if err := tx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&p); err != nil {
			return err
		}
		pids = append(pids, p)
		return nil
	}
	err = NewRollForwardLock(one).Hold(ctx, func(ctx context.Context) error {
		if err := NewTransactor(one).Do(ctx, pid); err != nil {
			return err
		}
		if err := NewIdentityTransactor(one).Do(ctx, func(context.Context) error { return nil }); err != nil {
			return err
		}
		time.Sleep(600 * time.Millisecond) // twice the idle-in-transaction timeout
		if err := NewTransactor(one).Do(ctx, pid); err != nil {
			return err
		}
		// Still held: another session cannot have it.
		other := &RollForwardLock{db: d.app, wait: 50 * time.Millisecond, poll: 10 * time.Millisecond}
		err := other.Hold(tenant.With(t.Context(), a), func(context.Context) error { return nil }) //nolint:contextcheck // another session, as another instance's
		if !errors.Is(err, store.ErrTasksBusy) {
			return fmt.Errorf("another session got the lock: %v", err)
		}
		return nil
	})
	require.NoError(t, err)
	require.Len(t, pids, 2)
	assert.Equal(t, pids[0], pids[1], "one connection")
	// The pool's one connection went back, without the lock.
	d.requireRollForwardFree(t, a)
	require.NoError(t, NewRollForwardLock(one).Hold(ctx, func(context.Context) error { return nil }))
	d.requireRollForwardFree(t, a)
	require.NoError(t, NewTransactor(one).Do(ctx, func(context.Context) error { return nil }))
}

// requireRollForwardFree checks, from a session of its own, that no session
// holds the household's roll-forward lock. Asking from the holder's session
// would prove nothing: an advisory lock is re-entrant, so the session that
// still holds it gets it again.
func (d tenancyDB) requireRollForwardFree(t *testing.T, household uuid.UUID) {
	t.Helper()
	conn, err := pgx.Connect(t.Context(), d.superURL)
	require.NoError(t, err)
	defer func() { require.NoError(t, conn.Close(t.Context())) }()
	got, err := gen.New(conn).TryLockRollForward(t.Context(), household.String())
	require.NoError(t, err)
	require.True(t, got, "the roll-forward lock was given back")
	freed, err := gen.New(conn).UnlockRollForward(t.Context(), household.String())
	require.NoError(t, err)
	require.True(t, freed)
}

// When the connection a holder runs on is lost, every transaction it opens
// afterwards says so (store.ErrConnectionLost), and the lock is free: the
// session that held it has ended.
func TestALostRollForwardConnectionIsSaid(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	ctx, cancel := context.WithTimeout(tenant.With(t.Context(), a), 10*time.Second)
	defer cancel()
	tx := NewTransactor(d.app)
	err := NewRollForwardLock(d.app).Hold(ctx, func(ctx context.Context) error {
		var pid int32
		if err := tx.Do(ctx, func(ctx context.Context) error {
			q, err := householdTx(ctx)
			if err != nil {
				return err
			}
			return q.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&pid)
		}); err != nil {
			return err
		}
		if _, err := d.superuser.Exec(ctx, `SELECT pg_terminate_backend($1)`, pid); err != nil {
			return err
		}
		for range 2 {
			err := tx.Do(ctx, func(context.Context) error { return nil })
			if !errors.Is(err, store.ErrConnectionLost) {
				return fmt.Errorf("want the connection lost, got %v", err)
			}
		}
		return nil
	})
	require.NoError(t, err)
	d.requireRollForwardFree(t, a)
	require.NoError(t, tx.Do(ctx, func(context.Context) error { return nil }), "the pool carries on")
}

// deferred drops the "written" answer of a roll-forward write that must have
// written.
func deferred(written bool, err error) error {
	if err == nil && !written {
		return errors.New("the household's next visit was not written")
	}
	return err
}

// A next visit worked out for a time zone the household no longer has is not
// written: the change of zone made the household due, and the stale value
// would hide that from the job.
func TestRollForwardWritesAreTiedToTheTimeZoneTheyWereWorkedOutFor(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	households := NewHouseholdRepository()
	stored := func() time.Time {
		var at time.Time
		require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT roll_forward_at FROM households WHERE id = $1`, a).Scan(&at))
		return at
	}
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error { return households.SetTimeZone(ctx, "Asia/Tokyo") }))
	due := stored()
	assert.WithinDuration(t, time.Now(), due, time.Minute, "due at once, by the database's clock")

	// A visit that read Europe/Paris finishes after the change.
	later := time.Now().Add(20 * time.Hour)
	var written bool
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) (err error) {
		written, err = households.SetRollForwardAt(ctx, later, "Europe/Paris")
		return err
	}))
	assert.False(t, written)
	assert.True(t, due.Equal(stored()), "the household stays due")
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) (err error) {
		written, err = households.MoveRollForwardAt(ctx, later, "Europe/Paris")
		return err
	}))
	assert.False(t, written)
	assert.True(t, due.Equal(stored()))

	// The zone the household has: written, earlier or later than before.
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) (err error) {
		written, err = households.MoveRollForwardAt(ctx, later, "Asia/Tokyo")
		return err
	}))
	assert.True(t, written)
	assert.WithinDuration(t, later, stored(), time.Microsecond)
	earlier := time.Now().Add(2 * time.Hour)
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) (err error) {
		written, err = households.MoveRollForwardAt(ctx, earlier, "Asia/Tokyo")
		return err
	}))
	assert.True(t, written)
	assert.WithinDuration(t, earlier, stored(), time.Microsecond, "moved back")
}
