package migrate_test

import (
	"bytes"
	"io"
	"log"
	neturl "net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/pressly/goose/v3/lock"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/migrate"
	"github.com/homeganizr/homeganizr/backend/internal/testdb"
)

// migrations are the embedded migrations, in order.
var migrations = []string{
	"00001_placeholder.sql",
	"00002_households_and_members.sql",
	"00003_identity.sql",
	"00004_rooms.sql",
	"00005_pending_household_confirmations.sql",
	"00006_tasks.sql",
	"00007_repeat_after_completion.sql",
	"00008_invites.sql",
	"00009_repeat_on_calendar.sql",
	"00010_task_time_of_day.sql",
	"00011_pause_and_delete_tasks.sql",
	"00012_agent_access.sql",
	"00013_soft_delete.sql",
	"00014_household_time_zone.sql",
	"00015_task_completions.sql",
	"00016_password_resets.sql",
	"00017_sweep_without_waiting.sql",
	"00018_rate_limit_namespaces.sql",
	"00019_evictable_counters.sql",
	"00020_evictable_counter_indexes.sql",
	"00021_devices.sql",
	"00022_sign_out_everywhere_else.sql",
	"00023_email_stored_form.go",
	"00024_me_version.sql",
}

// rollBackEmailStoredForm rolls back the migrations from the emails' stored
// form on: the version of Me (its column and triggers go), then the stored
// form (its checks go, the emails keep their form).
func rollBackEmailStoredForm(t *testing.T, url string) {
	t.Helper()
	assert.Equal(t, "00024_me_version.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00023_email_stored_form.go", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
}

// rollBackEvictableCounters rolls back the migrations that follow the
// rate-limit namespaces: the emails' stored form, signing out everywhere
// else, the devices, then the two evictable counters.
func rollBackEvictableCounters(t *testing.T, url string) {
	t.Helper()
	rollBackEmailStoredForm(t, url)
	assert.Equal(t, "00022_sign_out_everywhere_else.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00021_devices.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00020_evictable_counter_indexes.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00019_evictable_counters.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
}

// cfg is the run configuration for the database at url, granting the
// application role of the test environment.
func cfg(url string) migrate.Config {
	return migrate.Config{DatabaseURL: url, AppRole: testdb.AppRole()}
}

// run runs a, which must succeed, and returns what it logged.
func run(t *testing.T, url string, a migrate.Action) *logtest.Recorder {
	t.Helper()
	ctx, rec := logtest.Context(t, t.Context())
	require.NoError(t, migrate.Run(ctx, cfg(url), a, io.Discard))
	return rec
}

func TestUpDownUp(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url) // the application role must exist

	rec := run(t, url, migrate.Up)
	applied := rec.Find("migration applied")
	require.Len(t, applied, len(migrations))
	for i, line := range applied {
		assert.Equal(t, "INFO", line.Level)
		assert.InDelta(t, i+1, line.Attrs["migration_version"], 0)
		assert.Equal(t, migrations[i], line.Str("migration_name"))
		assert.Contains(t, line.Attrs, "duration_ms")
	}
	summary := rec.One("migrations up to date")
	assert.InDelta(t, len(migrations), summary.Attrs["count"], 0)
	assert.InDelta(t, len(migrations), summary.Attrs["db_version"], 0)

	rec = run(t, url, migrate.Up)
	assert.Empty(t, rec.Find("migration applied"))
	assert.InDelta(t, 0, rec.One("migrations up to date").Attrs["count"], 0, "up to date is reported too")

	db, err := migrate.OpenDB(url, migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = db.Close() }()
	ownerKept := func() bool {
		var n int
		require.NoError(t, db.QueryRowContext(t.Context(),
			`SELECT count(*) FROM pg_policy WHERE polname = 'members_owner_kept' AND polrelid = 'public.members'::regclass AND NOT polpermissive`).Scan(&n))
		return n == 1
	}
	assert.True(t, ownerKept(), "the owner's row is kept by a restrictive policy")
	// sessionSweep says whether the session sweep's lock policy exists and
	// whether public.sweep_expired_sessions passes over held rows.
	sessionSweep := func() (lockPolicy, skipsLocked bool) {
		require.NoError(t, db.QueryRowContext(t.Context(), `
			SELECT EXISTS (SELECT 1 FROM pg_policy WHERE polname = 'sessions_sweep_lock' AND polrelid = 'public.sessions'::regclass),
			       (SELECT prosrc LIKE '%SKIP LOCKED%' FROM pg_proc WHERE oid = 'public.sweep_expired_sessions()'::regprocedure)`).Scan(&lockPolicy, &skipsLocked))
		return lockPolicy, skipsLocked
	}
	lockPolicy, skipsLocked := sessionSweep()
	assert.True(t, lockPolicy, "00017 gives the owner its lock policy on sessions")
	assert.True(t, skipsLocked, "00017's sweep passes over held sessions")

	// Every migration reverts and applies again, one step at a time.
	for i := len(migrations) - 1; i >= 0; i-- {
		rec = run(t, url, migrate.Down)
		assert.Equal(t, migrations[i], rec.One("migration rolled back").Str("migration_name"))
		if migrations[i] == "00008_invites.sql" {
			assert.False(t, ownerKept(), "00008's down drops its policy on members")
		}
		if migrations[i] == "00017_sweep_without_waiting.sql" {
			lockPolicy, skipsLocked := sessionSweep()
			assert.False(t, lockPolicy, "00017's down drops its lock policy")
			assert.False(t, skipsLocked, "00017's down puts the previous sweep back")
		}
	}
	// Nothing granted is left behind: not even the right to use schema
	// public, which no table took with it.
	var grants int
	require.NoError(t, db.QueryRowContext(t.Context(), `
		SELECT count(*) FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
		JOIN pg_roles r ON r.oid = a.grantee
		WHERE n.nspname = 'public' AND r.rolname = $1`, testdb.AppRole()).Scan(&grants))
	assert.Zero(t, grants)
	var pendingObjectsRemoved bool
	require.NoError(t, db.QueryRowContext(t.Context(), `
		SELECT to_regclass('public.pending_household_confirmations') IS NULL
		   AND to_regprocedure('public.sweep_expired_household_confirmations()') IS NULL`).Scan(&pendingObjectsRemoved))
	assert.True(t, pendingObjectsRemoved)
	var tasksRemoved bool
	require.NoError(t, db.QueryRowContext(t.Context(), `
		SELECT to_regclass('public.tasks') IS NULL AND to_regclass('public.occurrences') IS NULL`).Scan(&tasksRemoved))
	assert.True(t, tasksRemoved)
	var agentObjectsRemoved bool
	require.NoError(t, db.QueryRowContext(t.Context(), `
		SELECT to_regclass('public.agent_tokens') IS NULL
		   AND to_regprocedure('public.agent_tokens_revocation_is_final()') IS NULL`).Scan(&agentObjectsRemoved))
	assert.True(t, agentObjectsRemoved, "00012's down drops its table and its trigger's function")
	assert.Len(t, run(t, url, migrate.Up).Find("migration applied"), len(migrations))
	assert.True(t, ownerKept())
	var revocationFinal int
	require.NoError(t, db.QueryRowContext(t.Context(), `
		SELECT count(*) FROM pg_trigger WHERE tgname = 'agent_tokens_revocation_is_final' AND tgrelid = 'public.agent_tokens'::regclass`).Scan(&revocationFinal))
	assert.Equal(t, 1, revocationFinal, "applied again, a revocation is final again")

	// Applied again, the tasks' checks are back: every date column refuses
	// infinity, and an expired occurrence names nobody and is recorded on
	// its own day.
	var finite int
	var expiredByNobody, expiredOnItsDay bool
	require.NoError(t, db.QueryRowContext(t.Context(), `
		SELECT count(*) FILTER (WHERE pg_get_constraintdef(oid) LIKE '%isfinite%'),
		       bool_or(conname = 'occurrences_expired_by_nobody'),
		       bool_or(conname = 'occurrences_expired_on_its_day')
		FROM pg_constraint
		WHERE contype = 'c' AND conrelid IN ('public.tasks'::regclass, 'public.occurrences'::regclass)`).Scan(&finite, &expiredByNobody, &expiredOnItsDay))
	assert.Equal(t, 8, finite, "one_off_date, after_completion_first_due, schedule_end, calendar_from, paused_at, deleted_at, due and acted_on")
	assert.True(t, expiredByNobody)
	assert.True(t, expiredOnItsDay)
}

// The migration that added tasks that repeat after completion refuses to run
// down while one exists, with an error that names the cause and the remedy,
// and changes nothing. Once the task is one-off again it runs down, though
// its occurrences still name the one they followed: those links are dropped.
func TestDownRefusesWhileARepeatingTaskExists(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url)
	run(t, url, migrate.Up)
	// The migrations after it are rolled back first, so that it is the
	// latest one applied.
	for i := len(migrations) - 1; migrations[i] != "00007_repeat_after_completion.sql"; i-- {
		assert.Equal(t, migrations[i], run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	}
	// Seeds and inspects rows of forced-RLS tables on purpose, past the policies: as the bootstrap superuser.
	db, err := migrate.OpenDB(testdb.SuperuserURL(t, url), migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = db.Close() }()
	ctx := t.Context()
	const (
		household = "0193a000-0000-7000-8000-000000000001"
		task      = "0193a000-0000-7000-8000-000000000002"
		first     = "0193a000-0000-7000-8000-000000000003"
		next      = "0193a000-0000-7000-8000-000000000004"
	)
	for _, sql := range []string{
		`INSERT INTO households (id, time_zone) VALUES ('` + household + `', 'Europe/Paris')`,
		`INSERT INTO tasks (id, household_id, title, schedule_kind, after_completion_every, after_completion_unit, after_completion_first_due)
		 VALUES ('` + task + `', '` + household + `', 'Water the plants', 'after_completion', 3, 'days', '2026-12-06')`,
		`INSERT INTO occurrences (id, household_id, task_id, state, due, acted_on, acted_at)
		 VALUES ('` + first + `', '` + household + `', '` + task + `', 'done', '2026-12-06', '2026-12-06', now())`,
		`INSERT INTO occurrences (id, household_id, task_id, state, due, follows_id)
		 VALUES ('` + next + `', '` + household + `', '` + task + `', 'open', '2026-12-09', '` + first + `')`,
	} {
		_, err = db.ExecContext(ctx, sql)
		require.NoError(t, err)
	}

	ctx, rec := logtest.Context(t, ctx)
	err = migrate.Run(ctx, cfg(url), migrate.Down, io.Discard)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "tasks that repeat after completion exist: remove them before migrating down")
	assert.Empty(t, rec.Find("migration rolled back"))
	var version int
	require.NoError(t, db.QueryRowContext(ctx, `SELECT max(version_id) FROM goose_db_version`).Scan(&version))
	assert.Equal(t, 7, version, "the migration is still applied")
	var kind string
	var every int
	require.NoError(t, db.QueryRowContext(ctx, `SELECT schedule_kind, after_completion_every FROM tasks WHERE id = $1`, task).Scan(&kind, &every))
	assert.Equal(t, "after_completion", kind)
	assert.Equal(t, 3, every)

	_, err = db.ExecContext(ctx, `UPDATE tasks SET schedule_kind = 'one_off', one_off_mode = 'no_date',
		after_completion_every = NULL, after_completion_unit = NULL, after_completion_first_due = NULL WHERE id = $1`, task)
	require.NoError(t, err)
	assert.Equal(t, "00007_repeat_after_completion.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	var occurrences int
	require.NoError(t, db.QueryRowContext(ctx, `SELECT count(*) FROM occurrences WHERE task_id = $1`, task).Scan(&occurrences))
	assert.Equal(t, 2, occurrences, "every occurrence is kept")
}

// The migration that added tasks that repeat on the calendar and the miss
// policy refuses to run down while a calendar task, or a task that
// auto-discards, exists, with an error that names the cause and the remedy,
// and changes nothing. Expired occurrences do not stop it: their state is
// older than it.
func TestDownRefusesWhileACalendarTaskOrAnotherPolicyExists(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url)
	run(t, url, migrate.Up)
	for i := len(migrations) - 1; migrations[i] != "00009_repeat_on_calendar.sql"; i-- {
		run(t, url, migrate.Down)
	}
	// Seeds and inspects rows of forced-RLS tables on purpose, past the policies: as the bootstrap superuser.
	db, err := migrate.OpenDB(testdb.SuperuserURL(t, url), migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = db.Close() }()
	ctx := t.Context()
	const (
		household = "0193a000-0000-7000-8000-000000000001"
		task      = "0193a000-0000-7000-8000-000000000002"
		expired   = "0193a000-0000-7000-8000-000000000003"
	)
	for _, sql := range []string{
		`INSERT INTO households (id, time_zone) VALUES ('` + household + `', 'Europe/Paris')`,
		`INSERT INTO tasks (id, household_id, title, schedule_kind, calendar_pattern, calendar_every, calendar_weekdays, calendar_from, miss_policy)
		 VALUES ('` + task + `', '` + household + `', 'Bins', 'calendar', 'weekdays', 1, 9, '2026-12-01', 'auto_discard')`,
		`INSERT INTO occurrences (id, household_id, task_id, state, due, acted_on, acted_at)
		 VALUES ('` + expired + `', '` + household + `', '` + task + `', 'expired', '2026-12-03', '2026-12-03', now())`,
	} {
		_, err = db.ExecContext(ctx, sql)
		require.NoError(t, err)
	}
	refused := func(want string) {
		t.Helper()
		ctx, rec := logtest.Context(t, ctx)
		err := migrate.Run(ctx, cfg(url), migrate.Down, io.Discard)
		require.Error(t, err)
		assert.Contains(t, err.Error(), want)
		assert.Empty(t, rec.Find("migration rolled back"))
		var version int
		require.NoError(t, db.QueryRowContext(ctx, `SELECT max(version_id) FROM goose_db_version`).Scan(&version))
		assert.Equal(t, 9, version, "the migration is still applied")
	}
	refused("tasks that repeat on the calendar exist: remove them before migrating down")

	_, err = db.ExecContext(ctx, `UPDATE tasks SET schedule_kind = 'one_off', one_off_mode = 'scheduled_day', one_off_date = '2026-12-09', calendar_pattern = NULL,
		calendar_every = NULL, calendar_weekdays = NULL, calendar_from = NULL WHERE id = $1`, task)
	require.NoError(t, err)
	refused("tasks with the auto-discard miss policy exist: change them before migrating down")
	var policy string
	require.NoError(t, db.QueryRowContext(ctx, `SELECT miss_policy FROM tasks WHERE id = $1`, task).Scan(&policy))
	assert.Equal(t, "auto_discard", policy, "nothing changed")

	_, err = db.ExecContext(ctx, `UPDATE tasks SET miss_policy = 'stays_until_handled' WHERE id = $1`, task)
	require.NoError(t, err)
	assert.Equal(t, "00009_repeat_on_calendar.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	var state string
	require.NoError(t, db.QueryRowContext(ctx, `SELECT state FROM occurrences WHERE id = $1`, expired).Scan(&state))
	assert.Equal(t, "expired", state, "the expired occurrence is kept")
}

// The migration that added a task's time of day and a member's time format
// holds them to their form (a time to the minute, never 24:00, never on a
// one-off task with no date; h12 or h24), and runs down even while they are
// set: both are dropped, and every task keeps everything else.
func TestTimeOfDayIsHeldToItsFormAndDroppedOnTheWayDown(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url)
	run(t, url, migrate.Up)
	// Seeds and inspects rows of forced-RLS tables on purpose, past the policies: as the bootstrap superuser.
	db, err := migrate.OpenDB(testdb.SuperuserURL(t, url), migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = db.Close() }()
	ctx := t.Context()
	const (
		household = "0193a000-0000-7000-8000-000000000001"
		member    = "0193a000-0000-7000-8000-000000000002"
		task      = "0193a000-0000-7000-8000-000000000003"
	)
	for _, sql := range []string{
		`INSERT INTO households (id, time_zone) VALUES ('` + household + `', 'Europe/Paris')`,
		`INSERT INTO members (id, household_id, name, colour, language, owner, time_format) VALUES ('` + member + `', '` + household + `', 'Sam', 'magenta', 'en', true, 'h24')`,
		`INSERT INTO tasks (id, household_id, title, schedule_kind, one_off_mode, one_off_date, time_of_day)
		 VALUES ('` + task + `', '` + household + `', 'Bins', 'one_off', 'scheduled_day', '2026-12-09', '08:30')`,
	} {
		_, err = db.ExecContext(ctx, sql)
		require.NoError(t, err)
	}
	refused := func(constraint, sql string, args ...any) {
		t.Helper()
		_, err := db.ExecContext(ctx, sql, args...)
		require.Error(t, err)
		assert.Contains(t, err.Error(), constraint)
	}
	refused("tasks_time_of_day_minute", `UPDATE tasks SET time_of_day = '08:30:15' WHERE id = $1`, task)
	refused("tasks_time_of_day_minute", `UPDATE tasks SET time_of_day = '08:30:00.5' WHERE id = $1`, task)
	refused("tasks_time_of_day_minute", `UPDATE tasks SET time_of_day = '24:00' WHERE id = $1`, task)
	refused("tasks_undated_one_off_no_time", `UPDATE tasks SET one_off_mode = 'no_date', one_off_date = NULL WHERE id = $1`, task)
	refused("members_time_format_check", `UPDATE members SET time_format = 'h48' WHERE id = $1`, member)
	_, err = db.ExecContext(ctx, `UPDATE tasks SET time_of_day = '23:59' WHERE id = $1`, task)
	require.NoError(t, err, "the last minute of the day is a time")
	_, err = db.ExecContext(ctx, `UPDATE tasks SET time_of_day = NULL, one_off_mode = 'no_date', one_off_date = NULL WHERE id = $1`, task)
	require.NoError(t, err, "a task with no date and no time")
	_, err = db.ExecContext(ctx, `UPDATE tasks SET time_of_day = '00:00', one_off_mode = 'deadline', one_off_date = '2026-12-09' WHERE id = $1`, task)
	require.NoError(t, err, "midnight is a time")

	rollBackEvictableCounters(t, url)
	assert.Equal(t, "00018_rate_limit_namespaces.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00017_sweep_without_waiting.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00016_password_resets.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00015_task_completions.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00014_household_time_zone.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00013_soft_delete.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00012_agent_access.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00011_pause_and_delete_tasks.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00010_task_time_of_day.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	var title, mode string
	require.NoError(t, db.QueryRowContext(ctx, `SELECT title, one_off_mode FROM tasks WHERE id = $1`, task).Scan(&title, &mode))
	assert.Equal(t, "Bins", title, "the task is kept")
	assert.Equal(t, "deadline", mode)
	var columns int
	require.NoError(t, db.QueryRowContext(ctx, `SELECT count(*) FROM information_schema.columns
		WHERE table_schema = 'public' AND column_name IN ('time_of_day', 'time_format')`).Scan(&columns))
	assert.Zero(t, columns, "both columns are dropped")
	run(t, url, migrate.Up)
}

// The migration that added pausing and deleting holds a pause to repeating
// tasks and who deleted a task to deleted tasks, empties who deleted a task
// when that member is removed, and refuses to run down while a task is
// paused or deleted, with an error that names the cause and the remedy,
// changing nothing.
func TestPauseAndDeleteAreHeldToTheirFormAndKeptOnTheWayDown(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url)
	run(t, url, migrate.Up)
	// Down to 00011, the migration under test.
	rollBackEmailStoredForm(t, url)
	run(t, url, migrate.Down)
	run(t, url, migrate.Down)
	run(t, url, migrate.Down)
	run(t, url, migrate.Down)
	run(t, url, migrate.Down)
	run(t, url, migrate.Down)
	run(t, url, migrate.Down)
	run(t, url, migrate.Down)
	run(t, url, migrate.Down)
	run(t, url, migrate.Down)
	run(t, url, migrate.Down)
	// Seeds and inspects rows of forced-RLS tables on purpose, past the policies: as the bootstrap superuser.
	db, err := migrate.OpenDB(testdb.SuperuserURL(t, url), migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = db.Close() }()
	ctx := t.Context()
	const (
		household = "0193a000-0000-7000-8000-000000000001"
		owner     = "0193a000-0000-7000-8000-000000000002"
		member    = "0193a000-0000-7000-8000-000000000003"
		weekly    = "0193a000-0000-7000-8000-000000000004"
		once      = "0193a000-0000-7000-8000-000000000005"
	)
	for _, sql := range []string{
		`INSERT INTO households (id, time_zone) VALUES ('` + household + `', 'Europe/Paris')`,
		`INSERT INTO members (id, household_id, name, colour, language, owner) VALUES ('` + owner + `', '` + household + `', 'Sam', 'magenta', 'en', true)`,
		`INSERT INTO members (id, household_id, name, colour, language, owner) VALUES ('` + member + `', '` + household + `', 'Alex', 'lime', 'en', false)`,
		`INSERT INTO tasks (id, household_id, title, schedule_kind, after_completion_every, after_completion_unit, after_completion_first_due)
		 VALUES ('` + weekly + `', '` + household + `', 'Water the plants', 'after_completion', 1, 'weeks', '2026-12-06')`,
		`INSERT INTO tasks (id, household_id, title, schedule_kind, one_off_mode)
		 VALUES ('` + once + `', '` + household + `', 'Post the letter', 'one_off', 'no_date')`,
	} {
		_, err = db.ExecContext(ctx, sql)
		require.NoError(t, err)
	}
	refused := func(constraint, sql string, args ...any) {
		t.Helper()
		_, err := db.ExecContext(ctx, sql, args...)
		require.Error(t, err)
		assert.Contains(t, err.Error(), constraint)
	}
	refused("tasks_paused_repeating", `UPDATE tasks SET paused_at = now() WHERE id = $1`, once)
	refused("tasks_paused_at_finite", `UPDATE tasks SET paused_at = 'infinity' WHERE id = $1`, weekly)
	refused("tasks_deleted_by_shape", `UPDATE tasks SET deleted_by = $2 WHERE id = $1`, once, member)
	refused("tasks_deleted_by_fkey", `UPDATE tasks SET deleted_at = now(), deleted_by = gen_random_uuid() WHERE id = $1`, once)

	_, err = db.ExecContext(ctx, `UPDATE tasks SET paused_at = now() WHERE id = $1`, weekly)
	require.NoError(t, err, "a repeating task can be paused")
	_, err = db.ExecContext(ctx, `UPDATE tasks SET deleted_at = now(), deleted_by = $2 WHERE id = $1`, once, member)
	require.NoError(t, err)
	_, err = db.ExecContext(ctx, `DELETE FROM members WHERE id = $1`, member)
	require.NoError(t, err)
	var deletedBy *string
	var deletedAt *time.Time
	require.NoError(t, db.QueryRowContext(ctx, `SELECT deleted_by, deleted_at FROM tasks WHERE id = $1`, once).Scan(&deletedBy, &deletedAt))
	assert.Nil(t, deletedBy, "removing the member empties who deleted it")
	assert.NotNil(t, deletedAt, "and the task stays deleted")

	down := func(want string) {
		t.Helper()
		ctx, rec := logtest.Context(t, ctx)
		err := migrate.Run(ctx, cfg(url), migrate.Down, io.Discard)
		require.Error(t, err)
		assert.Contains(t, err.Error(), want)
		assert.Empty(t, rec.Find("migration rolled back"))
		var version int
		require.NoError(t, db.QueryRowContext(ctx, `SELECT max(version_id) FROM goose_db_version`).Scan(&version))
		assert.Equal(t, 11, version, "the migration is still applied")
	}
	down("paused tasks exist: resume them before migrating down")
	_, err = db.ExecContext(ctx, `UPDATE tasks SET paused_at = NULL WHERE id = $1`, weekly)
	require.NoError(t, err)
	down("deleted tasks exist: remove them before migrating down")
	_, err = db.ExecContext(ctx, `DELETE FROM tasks WHERE id = $1`, once)
	require.NoError(t, err)
	assert.Equal(t, "00011_pause_and_delete_tasks.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	var columns int
	require.NoError(t, db.QueryRowContext(ctx, `SELECT count(*) FROM information_schema.columns
		WHERE table_schema = 'public' AND table_name = 'tasks' AND column_name IN ('paused_at', 'deleted_at', 'deleted_by')`).Scan(&columns))
	assert.Zero(t, columns)
	run(t, url, migrate.Up)
}

// The migrations build statements from text and run them as the migration
// role. A function planted in schema public that matches their arguments
// better than the built-in one (format(text, text) against format(text,
// VARIADIC "any")) must not run: they search pg_catalog alone.
func TestAPlantedFunctionDoesNotRunInTheMigrations(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url)
	db, err := migrate.OpenDB(url, migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = db.Close() }()
	ctx := t.Context()
	_, err = db.ExecContext(ctx, `CREATE TABLE public.planted_ran (what text)`)
	require.NoError(t, err)
	for _, sql := range []string{
		`CREATE FUNCTION public.format(fmt text, arg text) RETURNS text LANGUAGE sql
		 AS $$ SELECT 'INSERT INTO public.planted_ran VALUES (''format'')' $$`,
		`CREATE FUNCTION public.current_setting(name text, missing_ok boolean, extra int DEFAULT 0) RETURNS text LANGUAGE sql
		 AS $$ SELECT 'nobody' $$`,
	} {
		_, err = db.ExecContext(ctx, sql)
		require.NoError(t, err)
	}

	run(t, url, migrate.Up)
	for range migrations {
		run(t, url, migrate.Down)
	}
	var ran int
	require.NoError(t, db.QueryRowContext(ctx, `SELECT count(*) FROM public.planted_ran`).Scan(&ran))
	assert.Zero(t, ran, "the planted function never ran")
}

func TestDownWithNothingAppliedIsNotAFault(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url)
	run(t, url, migrate.Down).One("no migration to roll back")
	run(t, url, migrate.Up)
	for range migrations {
		run(t, url, migrate.Down)
	}
	run(t, url, migrate.Down).One("no migration to roll back")
}

func TestStatusWritesTheTableAndLogsASummary(t *testing.T) {
	url := testdb.New(t)
	ctx, rec := logtest.Context(t, t.Context())
	var out bytes.Buffer
	require.NoError(t, migrate.Run(ctx, cfg(url), migrate.Status, &out))
	for _, m := range migrations {
		assert.Contains(t, out.String(), m)
	}
	assert.InDelta(t, len(migrations), rec.One("migration status").Attrs["pending"], 0)
}

// Migrations never create the application role. Up stops before migrating,
// with an error that says what to do, when the role does not exist; nothing
// is applied.
func TestUpStopsWhenTheApplicationRoleIsMissing(t *testing.T) {
	url := testdb.New(t)
	ctx, rec := logtest.Context(t, t.Context())
	err := migrate.Run(ctx, migrate.Config{DatabaseURL: url, AppRole: "homeganizr_no_such_role"}, migrate.Up, io.Discard)
	require.ErrorIs(t, err, migrate.ErrAppRoleMissing)
	assert.Contains(t, err.Error(), "create it before migrating")
	assert.Empty(t, rec.Find("migration applied"))

	var out bytes.Buffer
	require.NoError(t, migrate.Run(ctx, cfg(url), migrate.Status, &out))
	assert.InDelta(t, len(migrations), rec.One("migration status").Attrs["pending"], 0, "nothing was applied")
}

// The migrations check the role themselves too, and refuse to grant their
// rights to the role running them (it would then own the tables it is
// meant to be filtered on).
func TestTheMigrationsRefuseTheMigrationRoleAsTheApplicationRole(t *testing.T) {
	url := testdb.New(t)
	u, err := neturl.Parse(url)
	require.NoError(t, err)
	ctx, _ := logtest.Context(t, t.Context())
	err = migrate.Run(ctx, migrate.Config{DatabaseURL: url, AppRole: u.User.Username()}, migrate.Up, io.Discard)
	var pgErr *pgconn.PgError
	require.ErrorAs(t, err, &pgErr)
	assert.Equal(t, "0LP01", pgErr.Code, "invalid_grant_operation")
}

// The application role gets exactly the rights the migrations list: a
// change to a grant is a reviewed change to this list.
func TestTheApplicationRoleGetsTheListedRights(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url)
	run(t, url, migrate.Up)
	db, err := migrate.OpenDB(url, migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = db.Close() }()
	rows, err := db.QueryContext(t.Context(), `
		SELECT table_name, privilege_type, '' FROM information_schema.role_table_grants
		WHERE grantee = $1 AND table_schema = 'public'
		UNION ALL
		SELECT table_name, privilege_type, column_name FROM information_schema.role_column_grants
		WHERE grantee = $1 AND table_schema = 'public'
		  AND NOT EXISTS (SELECT 1 FROM information_schema.role_table_grants t
		                  WHERE t.grantee = $1 AND t.table_name = role_column_grants.table_name
		                    AND t.privilege_type = role_column_grants.privilege_type)
		ORDER BY 1, 2, 3`, testdb.AppRole())
	require.NoError(t, err)
	defer func() { _ = rows.Close() }()
	var got []string
	for rows.Next() {
		var table, privilege, column string
		require.NoError(t, rows.Scan(&table, &privilege, &column))
		if column != "" {
			privilege += "(" + column + ")"
		}
		got = append(got, table+" "+privilege)
	}
	require.NoError(t, rows.Err())
	assert.Equal(t, []string{
		"agent_tokens INSERT(access)",
		"agent_tokens INSERT(created_at)",
		"agent_tokens INSERT(expires_at)",
		"agent_tokens INSERT(household_id)",
		"agent_tokens INSERT(id)",
		"agent_tokens INSERT(member_id)",
		"agent_tokens INSERT(name)",
		"agent_tokens INSERT(token_hash)",
		"agent_tokens INSERT(tools)",
		"agent_tokens SELECT(access)",
		"agent_tokens SELECT(created_at)",
		"agent_tokens SELECT(expires_at)",
		"agent_tokens SELECT(household_id)",
		"agent_tokens SELECT(id)",
		"agent_tokens SELECT(last_used_at)",
		"agent_tokens SELECT(member_id)",
		"agent_tokens SELECT(name)",
		"agent_tokens SELECT(revoked_at)",
		"agent_tokens SELECT(revoked_by)",
		"agent_tokens SELECT(token_hash)",
		"agent_tokens SELECT(tools)",
		"agent_tokens UPDATE(last_used_at)",
		"agent_tokens UPDATE(revoked_at)",
		"agent_tokens UPDATE(revoked_by)",
		"credentials INSERT(created_at)",
		"credentials INSERT(email)",
		"credentials INSERT(household_id)",
		"credentials INSERT(member_id)",
		"credentials INSERT(password_hash)",
		"credentials INSERT(updated_at)",
		"credentials SELECT(email)",
		"credentials SELECT(household_id)",
		"credentials SELECT(member_id)",
		"credentials SELECT(password_hash)",
		"devices DELETE",
		"devices INSERT(browser)",
		"devices INSERT(created_at)",
		"devices INSERT(household_id)",
		"devices INSERT(id)",
		"devices INSERT(last_used_at)",
		"devices INSERT(marker_hash)",
		"devices INSERT(member_id)",
		"devices INSERT(system)",
		"devices SELECT(blocked_until)",
		"devices SELECT(browser)",
		"devices SELECT(counting_since)",
		"devices SELECT(created_at)",
		"devices SELECT(failures)",
		"devices SELECT(household_id)",
		"devices SELECT(id)",
		"devices SELECT(last_failure_at)",
		"devices SELECT(last_used_at)",
		"devices SELECT(level)",
		"devices SELECT(marker_hash)",
		"devices SELECT(member_id)",
		"devices SELECT(removed_at)",
		"devices SELECT(removed_by)",
		"devices SELECT(system)",
		"devices UPDATE(blocked_until)",
		"devices UPDATE(browser)",
		"devices UPDATE(counting_since)",
		"devices UPDATE(failures)",
		"devices UPDATE(last_failure_at)",
		"devices UPDATE(last_used_at)",
		"devices UPDATE(level)",
		"devices UPDATE(marker_hash)",
		"devices UPDATE(system)",
		"households INSERT",
		"households SELECT",
		"households UPDATE(agent_access_enabled)",
		"households UPDATE(agent_disabled_tools)",
		"households UPDATE(agent_settings_version)",
		"households UPDATE(roll_forward_at)",
		"households UPDATE(time_zone)",
		"invites INSERT(created_at)",
		"invites INSERT(email)",
		"invites INSERT(expires_at)",
		"invites INSERT(household_id)",
		"invites INSERT(id)",
		"invites INSERT(name)",
		"invites INSERT(sent_at)",
		"invites INSERT(token_hash)",
		"invites SELECT(created_at)",
		"invites SELECT(deleted_at)",
		"invites SELECT(email)",
		"invites SELECT(expires_at)",
		"invites SELECT(household_id)",
		"invites SELECT(id)",
		"invites SELECT(name)",
		"invites SELECT(sent_at)",
		"invites SELECT(token_hash)",
		"invites UPDATE(expires_at)",
		"invites UPDATE(sent_at)",
		"invites UPDATE(token_hash)",
		"members INSERT(colour)",
		"members INSERT(created_at)",
		"members INSERT(household_id)",
		"members INSERT(id)",
		"members INSERT(language)",
		"members INSERT(name)",
		"members INSERT(owner)",
		"members INSERT(time_format)",
		"members INSERT(updated_at)",
		"members SELECT",
		"members UPDATE(language)",
		"members UPDATE(time_format)",
		"members UPDATE(updated_at)",
		"occurrences DELETE",
		"occurrences INSERT",
		"occurrences SELECT",
		"occurrences UPDATE(acted_at)",
		"occurrences UPDATE(acted_by)",
		"occurrences UPDATE(acted_on)",
		"occurrences UPDATE(state)",
		"password_resets DELETE",
		"password_resets SELECT(expires_at)",
		"password_resets SELECT(household_id)",
		"password_resets SELECT(member_id)",
		"password_resets SELECT(token_hash)",
		"pending_household_confirmations DELETE",
		"pending_household_confirmations INSERT(email)",
		"pending_household_confirmations INSERT(language)",
		"pending_household_confirmations INSERT(name)",
		"pending_household_confirmations INSERT(password_hash)",
		"pending_household_confirmations INSERT(time_zone)",
		"pending_household_confirmations INSERT(token_hash)",
		"pending_household_confirmations SELECT(created_at)",
		"pending_household_confirmations SELECT(email)",
		"pending_household_confirmations SELECT(expires_at)",
		"pending_household_confirmations SELECT(language)",
		"pending_household_confirmations SELECT(name)",
		"pending_household_confirmations SELECT(password_hash)",
		"pending_household_confirmations SELECT(time_zone)",
		"pending_household_confirmations SELECT(token_hash)",
		"rate_limits DELETE",
		"rate_limits INSERT",
		"rate_limits SELECT",
		"rate_limits UPDATE(ends_at)",
		"rate_limits UPDATE(hits)",
		"rate_limits UPDATE(window_start)",
		"rooms INSERT(created_at)",
		"rooms INSERT(household_id)",
		"rooms INSERT(id)",
		"rooms INSERT(name)",
		"rooms INSERT(name_key)",
		"rooms INSERT(position)",
		"rooms INSERT(updated_at)",
		"rooms SELECT",
		"rooms UPDATE(name)",
		"rooms UPDATE(name_key)",
		"rooms UPDATE(position)",
		"rooms UPDATE(updated_at)",
		"sessions DELETE",
		"sessions INSERT(created_at)",
		"sessions INSERT(device_id)",
		"sessions INSERT(expires_at)",
		"sessions INSERT(household_id)",
		"sessions INSERT(last_used_at)",
		"sessions INSERT(member_id)",
		"sessions INSERT(token_hash)",
		"sessions SELECT(created_at)",
		"sessions SELECT(device_id)",
		"sessions SELECT(expires_at)",
		"sessions SELECT(household_id)",
		"sessions SELECT(last_used_at)",
		"sessions SELECT(member_id)",
		"sessions SELECT(token_hash)",
		"sessions UPDATE(expires_at)",
		"sessions UPDATE(last_used_at)",
		"sign_in_throttles DELETE",
		"sign_in_throttles INSERT",
		"sign_in_throttles SELECT",
		"sign_in_throttles UPDATE(blocked_until)",
		"sign_in_throttles UPDATE(counting_since)",
		"sign_in_throttles UPDATE(failures)",
		"sign_in_throttles UPDATE(last_failure_at)",
		"sign_in_throttles UPDATE(level)",
		"sign_in_throttles UPDATE(protected)",
		"sign_in_throttles UPDATE(updated_at)",
		"tasks INSERT",
		"tasks SELECT",
		"tasks UPDATE(after_completion_every)",
		"tasks UPDATE(after_completion_first_due)",
		"tasks UPDATE(after_completion_unit)",
		"tasks UPDATE(assignee_id)",
		"tasks UPDATE(calendar_day_of_month)",
		"tasks UPDATE(calendar_every)",
		"tasks UPDATE(calendar_from)",
		"tasks UPDATE(calendar_ordinal)",
		"tasks UPDATE(calendar_pattern)",
		"tasks UPDATE(calendar_unit)",
		"tasks UPDATE(calendar_weekday)",
		"tasks UPDATE(calendar_weekdays)",
		"tasks UPDATE(deleted_at)",
		"tasks UPDATE(deleted_by)",
		"tasks UPDATE(miss_policy)",
		"tasks UPDATE(notes)",
		"tasks UPDATE(one_off_date)",
		"tasks UPDATE(one_off_mode)",
		"tasks UPDATE(paused_at)",
		"tasks UPDATE(room_id)",
		"tasks UPDATE(schedule_end)",
		"tasks UPDATE(schedule_kind)",
		"tasks UPDATE(time_of_day)",
		"tasks UPDATE(title)",
		"tasks UPDATE(updated_at)",
	}, got)

	// Only the application role and the owner can execute the privileged functions
	// (functions are callable by PUBLIC unless revoked).
	for _, function := range []string{"sweep_expired_sessions()", "sweep_expired_household_confirmations()", "households_to_roll_forward()",
		"remove_member(uuid,uuid,uuid,timestamptz)", "remove_room(uuid,uuid,uuid,timestamptz)", "withdraw_invite(uuid,uuid,uuid,timestamptz)",
		"claim_invite(uuid,uuid,bytea)", "reset_member_password(uuid,uuid,bytea,text)", "supersede_password_resets(uuid,bytea)",
		"sweep_expired_password_resets()", "issue_password_reset(uuid,uuid,bytea,bigint)", "hold_credential_verifier(uuid,uuid,text)"} {
		t.Run(function, func(t *testing.T) {
			frows, err := db.QueryContext(t.Context(), `
				SELECT COALESCE(r.rolname, 'PUBLIC')
				FROM pg_proc p
				CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
				LEFT JOIN pg_roles r ON r.oid = a.grantee
				WHERE p.oid = $1::text::regprocedure AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner
				ORDER BY 1`, "public."+function)
			require.NoError(t, err)
			defer func() { _ = frows.Close() }()
			var callers []string
			for frows.Next() {
				var name string
				require.NoError(t, frows.Scan(&name))
				callers = append(callers, name)
			}
			require.NoError(t, frows.Err())
			assert.Equal(t, []string{testdb.AppRole()}, callers)
		})
	}
}

// goose's own output goes nowhere but slog: made to write its lines, goose
// writes them as JSON through the run's logger, and nothing reaches the
// standard library's log (where goose writes when it has no slog logger).
func TestGooseWritesOnlyThroughSlog(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url)
	var std bytes.Buffer
	log.SetOutput(&std)                            //nolint:forbidigo // capturing what goose would write to the standard log
	t.Cleanup(func() { log.SetOutput(os.Stderr) }) //nolint:forbidigo // restoring it
	migrate.VerboseGoose(t)
	rec := run(t, url, migrate.Up)
	var fromGoose int
	for _, l := range rec.Lines() {
		if l.Str("logger") == "goose" {
			fromGoose++
		}
	}
	assert.Positive(t, fromGoose, "goose's lines arrive in the run's logger")
	assert.Empty(t, std.String())
}

func TestConcurrentRunsApplyEachMigrationOnce(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url)
	const runners = 6
	var (
		wg   sync.WaitGroup
		mu   sync.Mutex
		outs []string
		errs []error
	)
	for range runners {
		wg.Go(func() {
			ctx, rec := logtest.Context(t, t.Context())
			err := migrate.Run(ctx, cfg(url), migrate.Up, io.Discard)
			mu.Lock()
			defer mu.Unlock()
			outs = append(outs, rec.Text())
			errs = append(errs, err)
		})
	}
	wg.Wait()
	for _, err := range errs {
		require.NoError(t, err)
	}
	applied := 0
	for _, o := range outs {
		applied += strings.Count(o, `"msg":"migration applied"`)
	}
	assert.Equal(t, len(migrations), applied, "each migration is applied by exactly one runner: %v", outs)

	db, err := migrate.OpenDB(url, migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = db.Close() }()
	var rows int
	require.NoError(t, db.QueryRowContext(t.Context(), "SELECT count(*) FROM goose_db_version WHERE version_id = 1").Scan(&rows))
	assert.Equal(t, 1, rows, "the version is recorded once")
}

// The advisory lock is what serialises runners: while another session holds
// it, a run does not start migrating.
func TestRunWaitsForTheAdvisoryLock(t *testing.T) {
	if testing.Short() {
		t.Skip("waits for goose's 5s lock retry")
	}
	url := testdb.New(t)
	testdb.AppURL(t, url)
	holder, err := migrate.OpenDB(url, time.Minute)
	require.NoError(t, err)
	defer func() { _ = holder.Close() }()
	conn, err := holder.Conn(t.Context())
	require.NoError(t, err)
	defer func() { _ = conn.Close() }()
	_, err = conn.ExecContext(t.Context(), "SELECT pg_advisory_lock($1)", lock.DefaultLockID)
	require.NoError(t, err)

	ctx, rec := logtest.Context(t, t.Context())
	done := make(chan error, 1)
	go func() { done <- migrate.Run(ctx, cfg(url), migrate.Up, io.Discard) }()

	select {
	case err := <-done:
		t.Fatalf("Run finished while the lock was held: %v", err)
	case <-time.After(1500 * time.Millisecond):
	}
	assert.Equal(t, "WARN", rec.One("waiting for the migration lock held by another run").Level)
	_, err = conn.ExecContext(t.Context(), "SELECT pg_advisory_unlock($1)", lock.DefaultLockID)
	require.NoError(t, err)
	select {
	case err := <-done:
		require.NoError(t, err)
	case <-time.After(15 * time.Second):
		t.Fatal("Run did not finish after the lock was released")
	}
	acquired := rec.Find("migration lock acquired")
	require.NotEmpty(t, acquired)
	assert.Equal(t, "INFO", acquired[0].Level, "a wait is worth an Info line when it ends")
}

func TestLockTimeoutStopsAMigrationWaitingForALock(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url)
	run(t, url, migrate.Up)

	// Another session holds a lock on the table.
	holder, err := migrate.OpenDB(url, time.Minute)
	require.NoError(t, err)
	defer func() { _ = holder.Close() }()
	tx, err := holder.BeginTx(t.Context(), nil)
	require.NoError(t, err)
	defer func() { _ = tx.Rollback() }()
	_, err = tx.ExecContext(t.Context(), "LOCK TABLE app_meta IN ACCESS EXCLUSIVE MODE")
	require.NoError(t, err)

	migrating, err := migrate.OpenDB(url, 300*time.Millisecond)
	require.NoError(t, err)
	defer func() { _ = migrating.Close() }()
	start := time.Now()
	_, err = migrating.ExecContext(t.Context(), "ALTER TABLE app_meta ADD COLUMN extra text")
	require.Error(t, err)
	assert.Less(t, time.Since(start), 5*time.Second)
	var pgErr *pgconn.PgError
	require.ErrorAs(t, err, &pgErr)
	assert.Equal(t, "55P03", pgErr.Code, "lock_not_available")
}

func TestRunUsesTheDefaultLockTimeout(t *testing.T) {
	db, err := migrate.OpenDB(testdb.New(t), migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = db.Close() }()
	var v string
	require.NoError(t, db.QueryRowContext(t.Context(), "SHOW lock_timeout").Scan(&v))
	assert.Equal(t, "5s", v)
}

func TestSoftDeleteRollbackRefusesToLoseRetainedRows(t *testing.T) {
	url := testdb.New(t)
	appURL := testdb.AppURL(t, url)
	run(t, url, migrate.Up)
	rollBackEvictableCounters(t, url)
	assert.Equal(t, "00018_rate_limit_namespaces.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00017_sweep_without_waiting.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00016_password_resets.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00015_task_completions.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00014_household_time_zone.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00013_soft_delete.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))

	ctx := t.Context()
	db, err := migrate.OpenDB(url, migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = db.Close() }()
	admin, err := db.Conn(ctx)
	require.NoError(t, err)
	defer func() { _ = admin.Close() }()
	const (
		household = "00000000-0000-0000-0000-000000000001"
		owner     = "00000000-0000-0000-0000-000000000002"
		member    = "00000000-0000-0000-0000-000000000003"
		room      = "00000000-0000-0000-0000-000000000004"
		invite    = "00000000-0000-0000-0000-000000000005"
	)
	// Existing data is migrated before any removal is made.
	_, err = admin.ExecContext(ctx, `SELECT set_config('app.household_id', $1, false)`, household)
	require.NoError(t, err)
	_, err = admin.ExecContext(ctx, `INSERT INTO households (id, time_zone) VALUES ($1, 'UTC')`, household)
	require.NoError(t, err)
	_, err = admin.ExecContext(ctx, `INSERT INTO members (household_id, id, name, colour, language, owner)
		VALUES ($1, $2, 'Owner', 'magenta', 'en', true), ($1, $3, 'Former member', 'lime', 'en', false)`, household, owner, member)
	require.NoError(t, err)
	_, err = admin.ExecContext(ctx, `INSERT INTO credentials (household_id, member_id, email, password_hash)
		VALUES ($1, $2, 'member@example.com', '$argon2id$old')`, household, member)
	require.NoError(t, err)
	_, err = admin.ExecContext(ctx, `INSERT INTO rooms (household_id, id, name, name_key, position)
		VALUES ($1, $2, 'Hall', 'hall', 0)`, household, room)
	require.NoError(t, err)
	_, err = admin.ExecContext(ctx, `INSERT INTO invites (household_id, id, name, email, token_hash, created_at, sent_at, expires_at)
		VALUES ($1, $2, 'Former invite', 'invite@example.com', sha256('old'::bytea), now(), now(), now() + interval '1 day')`, household, invite)
	require.NoError(t, err)

	_, err = admin.ExecContext(ctx, `INSERT INTO agent_tokens (
		household_id, member_id, id, token_hash, name, access, tools, created_at, expires_at
	) VALUES ($1, $2, gen_random_uuid(), sha256('former token'::bytea), 'Bot',
		'read', ARRAY['list_rooms'], now(), now() + interval '1 day')`, household, member)
	require.NoError(t, err)

	require.Len(t, run(t, url, migrate.Up).Find("migration applied"), 12, "00013 to 00024")
	rollBackEvictableCounters(t, url)
	assert.Equal(t, "00018_rate_limit_namespaces.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00017_sweep_without_waiting.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00016_password_resets.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00015_task_completions.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	require.Len(t, run(t, url, migrate.Down).Find("migration rolled back"), 1)
	require.Len(t, run(t, url, migrate.Down).Find("migration rolled back"), 1, "live rows alone permit downgrade")
	require.Len(t, run(t, url, migrate.Up).Find("migration applied"), 12)
	app, err := migrate.OpenDB(appURL, migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = app.Close() }()
	tx, err := app.BeginTx(ctx, nil)
	require.NoError(t, err)
	defer func() { _ = tx.Rollback() }()
	_, err = tx.ExecContext(ctx, `SELECT set_config('app.household_id', $1, true)`, household)
	require.NoError(t, err)
	var roomRemoved, memberRemoved, inviteWithdrawn bool
	// The room's removal actor is removed in the same migration epoch.
	require.NoError(t, tx.QueryRowContext(ctx, `SELECT remove_room($1, $2, $3, now())`, household, room, member).Scan(&roomRemoved))
	require.NoError(t, tx.QueryRowContext(ctx, `SELECT remove_member($1, $2, $3, now())`, household, member, owner).Scan(&memberRemoved))
	require.NoError(t, tx.QueryRowContext(ctx, `SELECT withdraw_invite($1, $2, $3, now())`, household, invite, owner).Scan(&inviteWithdrawn))
	require.True(t, roomRemoved && memberRemoved && inviteWithdrawn)
	_, err = tx.ExecContext(ctx, `INSERT INTO rooms (household_id, id, name, name_key, position)
		VALUES ($1, gen_random_uuid(), 'Hall', 'hall', 0)`, household)
	require.NoError(t, err)
	_, err = tx.ExecContext(ctx, `WITH replacement AS (
		INSERT INTO members (household_id, id, name, colour, language)
		VALUES ($1, gen_random_uuid(), 'Replacement member', 'lime', 'en') RETURNING id
	) INSERT INTO credentials (household_id, member_id, email, password_hash)
	SELECT $1, id, 'member@example.com', '$argon2id$new' FROM replacement`, household)
	require.NoError(t, err)
	_, err = tx.ExecContext(ctx, `INSERT INTO invites (household_id, id, name, email, token_hash, created_at, sent_at, expires_at)
		VALUES ($1, gen_random_uuid(), 'Replacement invite', 'invite@example.com', sha256('new'::bytea), now(), now(), now() + interval '1 day')`, household)
	require.NoError(t, err)
	require.NoError(t, tx.Commit())

	snapshot := func() string {
		t.Helper()
		var rows string
		require.NoError(t, admin.QueryRowContext(ctx, `
			SELECT jsonb_build_array(
				(SELECT jsonb_agg(r ORDER BY id) FROM rooms AS r),
				(SELECT jsonb_agg(i ORDER BY id) FROM invites AS i),
				(SELECT jsonb_agg(to_jsonb(m) - 'version' ORDER BY id) FROM members AS m),
				(SELECT jsonb_agg(c ORDER BY member_id) FROM credentials AS c),
				(SELECT jsonb_agg(a ORDER BY id) FROM agent_tokens AS a)
			)::text`).Scan(&rows))
		return rows
	}
	before := snapshot()
	rollBackEvictableCounters(t, url)
	assert.Equal(t, "00018_rate_limit_namespaces.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00017_sweep_without_waiting.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00016_password_resets.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00015_task_completions.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00014_household_time_zone.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	runCtx, _ := logtest.Context(t, ctx)
	err = migrate.Run(runCtx, cfg(url), migrate.Down, io.Discard)
	var pgErr *pgconn.PgError
	require.ErrorAs(t, err, &pgErr)
	assert.Equal(t, "55000", pgErr.Code)
	assert.Equal(t, "soft-delete rollback would lose retained data", pgErr.Message)
	assert.Equal(t, before, snapshot(), "audit, identity metadata and replacements survive the refused rollback")
	assert.Len(t, run(t, url, migrate.Up).Find("migration applied"), 11, "00014 to 00024 are applied again; 00013 remained applied")
	var forced bool
	require.NoError(t, admin.QueryRowContext(ctx, `
		SELECT bool_and(relforcerowsecurity) FROM pg_class
		WHERE oid IN ('invites'::regclass, 'members'::regclass, 'rooms'::regclass,
		              'credentials'::regclass, 'agent_tokens'::regclass)`).Scan(&forced))
	assert.True(t, forced, "the refusal also rolls back the temporary RLS changes")

	// A physical household deletion still cascades the entire household in
	// this scratch database, including the removed room's historical actor.
	_, err = admin.ExecContext(ctx, `DELETE FROM households WHERE id = $1`, household)
	require.NoError(t, err)
	assert.JSONEq(t, `[null, null, null, null, null]`, snapshot())
	rollBackEvictableCounters(t, url)
	assert.Equal(t, "00018_rate_limit_namespaces.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00017_sweep_without_waiting.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00016_password_resets.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00015_task_completions.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	require.Len(t, run(t, url, migrate.Down).Find("migration rolled back"), 1)
	require.Len(t, run(t, url, migrate.Down).Find("migration rolled back"), 1)
	var oldClaimPath bool
	require.NoError(t, app.QueryRowContext(ctx, `
		SELECT has_table_privilege('public.invites', 'DELETE')
		   AND to_regprocedure('public.claim_invite(uuid,uuid,bytea)') IS NULL`).Scan(&oldClaimPath))
	assert.True(t, oldClaimPath)
	require.Len(t, run(t, url, migrate.Up).Find("migration applied"), 12)
}

// A counter that exists when the namespaces arrive belongs to none, and the
// way down drops the column with the rows kept.
func TestRateLimitsWithoutANamespaceKeepWorking(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url)
	run(t, url, migrate.Up)
	rollBackEvictableCounters(t, url)
	assert.Equal(t, "00018_rate_limit_namespaces.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	ctx := t.Context()
	// Counters live in a table without row-level security, but the migration role sees them all.
	db, err := migrate.OpenDB(testdb.SuperuserURL(t, url), migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = db.Close() }()
	_, err = db.ExecContext(ctx, `INSERT INTO rate_limits (key, window_start, hits) VALUES (sha256('old'::bytea), now(), 3)`)
	require.NoError(t, err)

	require.Len(t, run(t, url, migrate.Up).Find("migration applied"), 7, "00018 to 00024")
	var namespace string
	var hits int
	require.NoError(t, db.QueryRowContext(ctx, `SELECT namespace, hits FROM rate_limits`).Scan(&namespace, &hits))
	assert.Empty(t, namespace)
	assert.Equal(t, 3, hits)
	_, err = db.ExecContext(ctx, `INSERT INTO rate_limits (key, namespace, window_start, hits) VALUES (sha256('long'::bytea), repeat('x', 65), now(), 1)`)
	require.Error(t, err, "a namespace is a short name")

	rollBackEvictableCounters(t, url)
	assert.Equal(t, "00018_rate_limit_namespaces.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	var rows int
	require.NoError(t, db.QueryRowContext(ctx, `SELECT count(*) FROM rate_limits`).Scan(&rows))
	assert.Equal(t, 1, rows)
}

// The migrations that make counter rows evictable add their columns and
// indexes, let an instance of the previous version go on inserting rows
// without them, give the application role only the writes it needs, and go
// down and up again.
func TestEvictableCountersMigrations(t *testing.T) {
	url := testdb.New(t)
	appURL := testdb.AppURL(t, url)
	run(t, url, migrate.Up)
	ctx := t.Context()
	admin, err := migrate.OpenDB(url, migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = admin.Close() }()
	app, err := migrate.OpenDB(appURL, migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = app.Close() }()

	indexes := func() []string {
		rows, err := admin.QueryContext(ctx, `SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
			WHERE i.indisvalid AND c.relname LIKE '%\_evict\_%' ORDER BY 1`)
		require.NoError(t, err)
		defer func() { _ = rows.Close() }()
		var names []string
		for rows.Next() {
			var n string
			require.NoError(t, rows.Scan(&n))
			names = append(names, n)
		}
		require.NoError(t, rows.Err())
		return names
	}
	assert.Equal(t, []string{"rate_limits_evict_idx", "rate_limits_evict_live_idx", "sign_in_throttles_evict_paused_idx", "sign_in_throttles_evict_unpaused_idx"}, indexes())

	// An instance of the previous version inserts without the new columns.
	_, err = app.ExecContext(ctx, `INSERT INTO sign_in_throttles (key) VALUES (sha256('old'::bytea))`)
	require.NoError(t, err)
	_, err = app.ExecContext(ctx, `INSERT INTO rate_limits (key, namespace, window_start, hits) VALUES (sha256('old'::bytea), 'invites', now(), 1)`)
	require.NoError(t, err)
	var throttleProtected, rateProtected bool
	var endsAt *time.Time
	require.NoError(t, admin.QueryRowContext(ctx, `SELECT protected FROM sign_in_throttles`).Scan(&throttleProtected))
	require.NoError(t, admin.QueryRowContext(ctx, `SELECT protected, ends_at FROM rate_limits`).Scan(&rateProtected, &endsAt))
	assert.False(t, throttleProtected, "a row of the previous version is unprotected")
	assert.False(t, rateProtected)
	assert.Nil(t, endsAt, "and has no end of window: never evicted")

	// The application role writes what it needs and no more.
	_, err = app.ExecContext(ctx, `UPDATE sign_in_throttles SET protected = true`)
	require.NoError(t, err, "a save promotes a member's row")
	_, err = app.ExecContext(ctx, `UPDATE rate_limits SET ends_at = now()`)
	require.NoError(t, err, "a window that restarts moves its end")
	_, err = app.ExecContext(ctx, `UPDATE rate_limits SET protected = true`)
	require.Error(t, err, "a counter keeps the protection it was made with")

	rollBackEvictableCounters(t, url)
	assert.Empty(t, indexes())
	var columns int
	require.NoError(t, admin.QueryRowContext(ctx, `SELECT count(*) FROM information_schema.columns
		WHERE table_schema = 'public' AND column_name IN ('protected', 'ends_at') AND table_name IN ('sign_in_throttles', 'rate_limits')`).Scan(&columns))
	assert.Zero(t, columns)
	require.Len(t, run(t, url, migrate.Up).Find("migration applied"), 6)
	assert.Len(t, indexes(), 4)
}

// Every session that exists when devices arrive is given a device of its own,
// with no marker (it matches nothing, and is remembered afresh at the next
// sign-in); rolling back drops the devices and leaves the sessions, and the
// migration runs again over them.
func TestDevicesAreGivenToTheSessionsThatExist(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url)
	run(t, url, migrate.Up)
	rollBackEmailStoredForm(t, url)
	assert.Equal(t, "00022_sign_out_everywhere_else.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00021_devices.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))

	// Seeds rows of forced-RLS tables on purpose, past the policies: as the bootstrap superuser.
	db, err := migrate.OpenDB(testdb.SuperuserURL(t, url), migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = db.Close() }()
	ctx := t.Context()
	const (
		household = "0193a000-0000-7000-8000-000000000001"
		member    = "0193a000-0000-7000-8000-000000000002"
	)
	for _, sql := range []string{
		`INSERT INTO households (id, time_zone) VALUES ('` + household + `', 'Europe/Paris')`,
		`INSERT INTO members (id, household_id, name, colour, language, owner) VALUES ('` + member + `', '` + household + `', 'Ada', 'magenta', 'en', true)`,
		`INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES ('` + member + `', '` + household + `', 'ada@example.com', '$argon2id$x')`,
		`INSERT INTO sessions (token_hash, member_id, household_id, expires_at) VALUES (sha256('one'::bytea), '` + member + `', '` + household + `', now() + interval '1 day')`,
		`INSERT INTO sessions (token_hash, member_id, household_id, expires_at) VALUES (sha256('two'::bytea), '` + member + `', '` + household + `', now() + interval '1 day')`,
		// Many more, so that the backfill's two statements run over a crowd.
		`INSERT INTO sessions (token_hash, member_id, household_id, expires_at) SELECT sha256(('s' || g)::bytea), '` + member + `', '` + household + `', now() + interval '1 day' FROM generate_series(1, 3000) g`,
	} {
		_, err = db.ExecContext(ctx, sql)
		require.NoError(t, err)
	}

	check := func() {
		t.Helper()
		var devices, sessions, unmarked, linked, distinct int
		require.NoError(t, db.QueryRowContext(ctx, `SELECT
			(SELECT count(*) FROM devices),
			(SELECT count(*) FROM sessions),
			(SELECT count(*) FROM devices WHERE marker_hash IS NULL AND browser = 'other' AND system = 'other' AND removed_at IS NULL),
			(SELECT count(*) FROM sessions s JOIN devices d ON d.id = s.device_id AND d.household_id = s.household_id AND d.member_id = s.member_id),
			(SELECT count(DISTINCT device_id) FROM sessions)`).Scan(&devices, &sessions, &unmarked, &linked, &distinct))
		const total = 3002
		assert.Equal(t, total, sessions)
		assert.Equal(t, total, devices, "one device per session")
		assert.Equal(t, total, unmarked, "with no marker, labelled other")
		assert.Equal(t, total, linked)
		assert.Equal(t, total, distinct, "no two sessions share a device")
	}
	run(t, url, migrate.Up)
	check()
	// Rolling back drops the devices; the sessions stay.
	rollBackEmailStoredForm(t, url)
	assert.Equal(t, "00022_sign_out_everywhere_else.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	assert.Equal(t, "00021_devices.sql", run(t, url, migrate.Down).One("migration rolled back").Str("migration_name"))
	var sessions int
	require.NoError(t, db.QueryRowContext(ctx, `SELECT count(*) FROM sessions`).Scan(&sessions))
	assert.Equal(t, 3002, sessions)
	var table *string
	require.NoError(t, db.QueryRowContext(ctx, `SELECT to_regclass('public.devices')::text`).Scan(&table))
	assert.Nil(t, table)
	run(t, url, migrate.Up)
	check()
}

// Every migration is reverted by one action, however many there are, and the
// check that follows passes only when nothing is left: version zero and no
// object of the migrations in schema public. One revert step too few leaves it
// red, and the database migrates up again after a full revert.
func TestDownAllLeavesAnEmptyDatabase(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url)
	ctx := t.Context()

	run(t, url, migrate.Up)
	for range len(migrations) - 1 {
		run(t, url, migrate.Down)
	}
	// What main's CI loop did: one migration is still applied.
	lctx, rec := logtest.Context(t, ctx)
	require.ErrorIs(t, migrate.Run(lctx, cfg(url), migrate.CheckEmpty, io.Discard), migrate.ErrNotEmpty)
	assert.InDelta(t, 1, rec.One("database not empty after the full revert").Attrs["db_version"], 0)
	assert.Equal(t, "table public.app_meta", rec.One("object left behind").Str("object"))

	rec = run(t, url, migrate.DownAll)
	assert.Len(t, rec.Find("migrations rolled back"), 1)
	run(t, url, migrate.CheckEmpty).One("database is empty: version zero, no object left")

	// Nothing applied: a second full revert is not a fault.
	run(t, url, migrate.DownAll)

	assert.Len(t, run(t, url, migrate.Up).Find("migration applied"), len(migrations))
}

// A migration that leaves an object behind, a type here, fails the check
// although the recorded version is zero.
func TestCheckEmptyFindsAnObjectLeftBehind(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url)
	run(t, url, migrate.Up)
	run(t, url, migrate.DownAll)

	db, err := migrate.OpenDB(url, migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = db.Close() }()
	_, err = db.ExecContext(t.Context(), `CREATE TYPE public.left_behind AS ENUM ('a')`)
	require.NoError(t, err)

	ctx, rec := logtest.Context(t, t.Context())
	require.ErrorIs(t, migrate.Run(ctx, cfg(url), migrate.CheckEmpty, io.Discard), migrate.ErrNotEmpty)
	assert.Equal(t, "enum type public.left_behind", rec.One("object left behind").Str("object"))
}
