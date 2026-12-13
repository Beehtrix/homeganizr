package service_test

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/events"
	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/schedule"
	"github.com/homeganizr/homeganizr/backend/internal/service"
	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

// memTasks is one household's tasks and occurrences, in memory. It is both
// repositories, as the database is.
type memTasks struct {
	mu          sync.Mutex
	tasks       map[uuid.UUID]store.Task
	occurrences map[uuid.UUID]store.Occurrence
	members     map[uuid.UUID]bool
	rooms       map[uuid.UUID]bool
	// extraOpen is added to the count of open tasks, to reach the ceiling
	// without creating a thousand tasks.
	extraOpen int
	lockErr   error
	locked    int
	counted   int
	// waited runs when a lock is granted (the household's or a task's row),
	// as if the request had waited for it.
	waited func()
	// deleted counts the occurrences taken back by an undo.
	deleted int
	// removed holds the deleted tasks, which no method returns, and by whom.
	removed map[uuid.UUID]uuid.UUID
	// extraPaused is added to the count of paused tasks, as extraOpen.
	extraPaused int
}

func newMemTasks() *memTasks {
	return &memTasks{
		tasks: map[uuid.UUID]store.Task{}, occurrences: map[uuid.UUID]store.Occurrence{},
		members: map[uuid.UUID]bool{}, rooms: map[uuid.UUID]bool{}, removed: map[uuid.UUID]uuid.UUID{},
	}
}

func (m *memTasks) CountPaused(context.Context) (int, error) {
	n := m.extraPaused
	for id, t := range m.tasks {
		if _, gone := m.removed[id]; t.Paused && !gone {
			n++
		}
	}
	return n, nil
}

func (m *memTasks) Pause(ctx context.Context, id uuid.UUID, _ time.Time) (store.Task, error) {
	return m.setPaused(ctx, id, true)
}

func (m *memTasks) Resume(ctx context.Context, id uuid.UUID) (store.Task, error) {
	return m.setPaused(ctx, id, false)
}

func (m *memTasks) setPaused(ctx context.Context, id uuid.UUID, paused bool) (store.Task, error) {
	t, err := m.Get(ctx, id)
	if err != nil {
		return t, err
	}
	t.Paused = paused
	m.tasks[id] = t
	return t, nil
}

func (m *memTasks) Delete(ctx context.Context, id, by uuid.UUID, _ time.Time) error {
	if _, err := m.Get(ctx, id); err != nil {
		return err
	}
	m.removed[id] = by
	return nil
}

func (m *memTasks) ListPaused(context.Context) ([]store.ListedTask, error) {
	var out []store.ListedTask
	for id, t := range m.tasks {
		if _, gone := m.removed[id]; t.Paused && !gone {
			out = append(out, store.ListedTask{Task: t})
		}
	}
	return out, nil
}

func (m *memTasks) Lock(context.Context) error {
	m.locked++
	if m.lockErr == nil && m.waited != nil {
		m.waited()
	}
	return m.lockErr
}

func (m *memTasks) CountOpen(context.Context) (int, error) {
	m.counted++
	n := m.extraOpen
	for _, o := range m.occurrences {
		if o.State == schedule.Open {
			n++
		}
	}
	return n, nil
}

func (m *memTasks) check(f store.TaskFields) error {
	if f.AssigneeID != nil && !m.members[*f.AssigneeID] {
		return store.ErrMemberNotFound
	}
	if f.RoomID != nil && !m.rooms[*f.RoomID] {
		return store.ErrRoomNotFound
	}
	return nil
}

func (m *memTasks) Create(_ context.Context, id uuid.UUID, f store.TaskFields, at time.Time) (store.Task, error) {
	if err := m.check(f); err != nil {
		return store.Task{}, err
	}
	t := store.Task{
		ID: id, Title: f.Title, Notes: f.Notes, Schedule: f.Schedule, Policy: f.Policy, TimeOfDay: f.TimeOfDay,
		AssigneeID: f.AssigneeID, RoomID: f.RoomID, CreatedAt: at, UpdatedAt: at,
	}
	m.tasks[id] = t
	return t, nil
}

func (m *memTasks) Get(_ context.Context, id uuid.UUID) (store.Task, error) {
	t, ok := m.tasks[id]
	if _, gone := m.removed[id]; !ok || gone {
		return store.Task{}, store.ErrNotFound
	}
	return t, nil
}

func (m *memTasks) GetForUpdate(ctx context.Context, id uuid.UUID) (store.Task, error) {
	if m.waited != nil {
		m.waited()
	}
	return m.Get(ctx, id)
}

func (m *memTasks) Update(_ context.Context, id uuid.UUID, f store.TaskFields, at time.Time) (store.Task, error) {
	t, ok := m.tasks[id]
	if _, gone := m.removed[id]; !ok || gone {
		return store.Task{}, store.ErrNotFound
	}
	if err := m.check(f); err != nil {
		return store.Task{}, err
	}
	t.Title, t.Notes, t.Schedule, t.Policy, t.AssigneeID, t.RoomID, t.UpdatedAt = f.Title, f.Notes, f.Schedule, f.Policy, f.AssigneeID, f.RoomID, at
	t.TimeOfDay = f.TimeOfDay
	m.tasks[id] = t
	return t, nil
}

// memMembers holds the members of memTasks (service.MemberHold).
type memMembers struct{ *memTasks }

func (m memMembers) Hold(_ context.Context, id uuid.UUID) error {
	if !m.members[id] {
		return store.ErrNotFound
	}
	return nil
}

// memOccurrences is the occurrence side of memTasks.
type memOccurrences struct{ *memTasks }

func (m memOccurrences) Open(ctx context.Context, id, taskID uuid.UUID, due schedule.Date, at time.Time) (store.Occurrence, error) {
	if _, err := m.GetOpen(ctx, taskID); err == nil {
		return store.Occurrence{}, store.ErrOpenOccurrenceExists
	}
	o := store.Occurrence{ID: id, TaskID: taskID, State: schedule.Open, Due: due, CreatedAt: at}
	m.occurrences[id] = o
	return o, nil
}

func (m memOccurrences) OpenNext(ctx context.Context, id, taskID, follows uuid.UUID, due schedule.Date, at time.Time) (store.Occurrence, error) {
	o, err := m.Open(ctx, id, taskID, due, at)
	if err != nil {
		return o, err
	}
	o.FollowsID = &follows
	m.occurrences[id] = o
	return o, nil
}

func (m memOccurrences) Following(_ context.Context, id uuid.UUID) (store.Occurrence, error) {
	for _, o := range m.occurrences {
		if o.FollowsID != nil && *o.FollowsID == id {
			return o, nil
		}
	}
	return store.Occurrence{}, store.ErrNotFound
}

func (m memOccurrences) DeleteNext(_ context.Context, id uuid.UUID) error {
	o, ok := m.occurrences[id]
	if !ok || o.State != schedule.Open || o.FollowsID == nil {
		return store.ErrOccurrenceNotOpen
	}
	delete(m.occurrences, id)
	m.deleted++
	return nil
}

func (m memOccurrences) Get(_ context.Context, id uuid.UUID) (store.Occurrence, error) {
	o, ok := m.occurrences[id]
	if !ok {
		return store.Occurrence{}, store.ErrNotFound
	}
	return o, nil
}

func (m memOccurrences) GetOpen(_ context.Context, taskID uuid.UUID) (store.Occurrence, error) {
	for _, o := range m.occurrences {
		if o.TaskID == taskID && o.State == schedule.Open {
			return o, nil
		}
	}
	return store.Occurrence{}, store.ErrNotFound
}

func (m memOccurrences) ListCompletions(context.Context, uuid.UUID) ([]store.TaskCompletion, error) {
	return nil, nil // completion history is exercised through PostgreSQL
}

func (m memOccurrences) Latest(_ context.Context, taskID uuid.UUID) (store.Occurrence, error) {
	var latest store.Occurrence
	found := false
	for _, o := range m.occurrences {
		if o.TaskID != taskID {
			continue
		}
		if !found || cmp.Or(o.CreatedAt.Compare(latest.CreatedAt), slices.Compare(o.ID[:], latest.ID[:])) > 0 {
			latest, found = o, true
		}
	}
	if !found {
		return store.Occurrence{}, store.ErrNotFound
	}
	return latest, nil
}

func (m memOccurrences) Record(_ context.Context, taskID uuid.UUID, closed []store.ClosedOccurrence, at time.Time) error {
	for _, c := range closed {
		if c.State != schedule.Expired && c.State != schedule.Superseded {
			return schedule.ErrInvalidTransition
		}
		m.occurrences[c.ID] = store.Occurrence{
			ID: c.ID, TaskID: taskID, State: c.State, Due: c.Due, ActedOn: c.On, ActedAt: at, CreatedAt: at,
		}
	}
	return nil
}

func (m memOccurrences) Close(_ context.Context, id uuid.UUID, a store.Action) error {
	o, ok := m.occurrences[id]
	if !ok || o.State != schedule.Open {
		return store.ErrOccurrenceNotOpen
	}
	o.State, o.ActedOn, o.ActedBy, o.ActedAt = a.State, a.On, a.By, a.At
	m.occurrences[id] = o
	return nil
}

func (m memOccurrences) Reopen(ctx context.Context, id uuid.UUID) error {
	o, ok := m.occurrences[id]
	if !ok || (o.State != schedule.Done && o.State != schedule.Discarded) {
		return store.ErrOccurrenceNotOpen
	}
	if _, err := m.GetOpen(ctx, o.TaskID); err == nil {
		return store.ErrOpenOccurrenceExists
	}
	o.State, o.ActedOn, o.ActedBy, o.ActedAt = schedule.Open, schedule.Date{}, nil, time.Time{}
	m.occurrences[id] = o
	return nil
}

func (m memOccurrences) ListOpen(context.Context) ([]store.NowOccurrence, error) {
	var out []store.NowOccurrence
	for _, o := range m.occurrences {
		t := m.tasks[o.TaskID]
		if _, gone := m.removed[o.TaskID]; o.State == schedule.Open && !t.Paused && !gone {
			out = append(out, store.NowOccurrence{ID: o.ID, Due: o.Due, Task: t})
		}
	}
	return out, nil
}

// errOf is the error of a completion or a discard, without its next date.
func errOf(_ schedule.Date, err error) error { return err }

// lockedTx runs fn holding a mutex, as a database transaction would keep
// one change from seeing another half done.
type lockedTx struct{ mu *sync.Mutex }

func (l lockedTx) Do(ctx context.Context, fn func(context.Context) error) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return fn(ctx)
}

// snapshotKey marks the context of a snapshot, with a number of its own.
type snapshotKey struct{}

var snapshots atomic.Int64

// DoSnapshot runs fn as Do does, its context marked with a new snapshot's
// number (snapshotOf).
func (l lockedTx) DoSnapshot(ctx context.Context, fn func(context.Context) error) error {
	return l.Do(context.WithValue(ctx, snapshotKey{}, snapshots.Add(1)), fn)
}

// snapshotOf is the number of the snapshot ctx is in; 0 outside any.
func snapshotOf(ctx context.Context) int64 {
	n, _ := ctx.Value(snapshotKey{}).(int64)
	return n
}

// settableClock is a clock a test moves.
type settableClock struct{ t time.Time }

func (c *settableClock) Now() time.Time          { return c.t }
func (c *settableClock) Advance(d time.Duration) { c.t = c.t.Add(d) }

type tasksFixture struct {
	svc    *service.TaskService
	repo   *memTasks
	pub    *recorded
	logs   *logtest.Recorder
	clock  *settableClock
	member uuid.UUID
}

// newTasksFixture is a task service for one household in Pacific/Auckland,
// with the clock at Saturday 5 December 2026, 23:30 UTC: already Sunday 6
// December, 12:30, in the household.
func newTasksFixture(t *testing.T) (tasksFixture, context.Context) {
	t.Helper()
	logger, logs := logtest.New(t)
	hh, member := uuid.New(), uuid.New()
	ctx := auth.With(observability.WithLogger(tenant.With(t.Context(), hh), logger), auth.Identity{MemberID: member, HouseholdID: hh})
	repo, pub := newMemTasks(), &recorded{}
	repo.members[member] = true
	clock := &settableClock{t: fixedClock()}
	return tasksFixture{
		svc: &service.TaskService{
			Tasks: repo, Occurrences: memOccurrences{repo}, Households: oneHousehold{timeZone: "Pacific/Auckland"},
			Members: memMembers{repo}, Tx: lockedTx{&repo.mu}, Now: clock.Now, Events: pub, UndoWindow: service.DefaultUndoWindow,
			// The roll-forward lock: nothing to hold across instances in one
			// process.
			RollForwardLock: inline{},
		},
		repo: repo, pub: pub, logs: logs, clock: clock, member: member,
	}, ctx
}

func day(d int) schedule.Date { return schedule.Date{Year: 2026, Month: time.December, Day: d} }

func onDay(d int) schedule.Schedule {
	return schedule.Schedule{Kind: schedule.OneOffKind, OneOff: schedule.OneOff{Mode: schedule.ScheduledDay, Date: day(d)}}
}

func byDeadline(d int) schedule.Schedule {
	return schedule.Schedule{Kind: schedule.OneOffKind, OneOff: schedule.OneOff{Mode: schedule.Deadline, Date: day(d)}}
}

func noDate() schedule.Schedule {
	return schedule.Schedule{Kind: schedule.OneOffKind, OneOff: schedule.OneOff{Mode: schedule.NoDate}}
}

// create creates a task one second after the previous one.
func (f tasksFixture) create(t *testing.T, ctx context.Context, title string, s schedule.Schedule) store.Task {
	t.Helper()
	f.clock.Advance(time.Second)
	task, err := f.svc.Create(ctx, service.TaskInput{Title: title, Schedule: s})
	require.NoError(t, err)
	return task.Task
}

func titles(list []store.NowOccurrence) []string {
	out := make([]string, len(list))
	for i, o := range list {
		out[i] = o.Task.Title
	}
	return out
}

func (f tasksFixture) now(t *testing.T, ctx context.Context) service.Now {
	t.Helper()
	now, err := f.svc.GetNow(ctx)
	require.NoError(t, err)
	return now
}

// openOf returns the task's open occurrence.
func (f tasksFixture) openOf(t *testing.T, ctx context.Context, task uuid.UUID) store.Occurrence {
	t.Helper()
	o, err := memOccurrences{f.repo}.GetOpen(ctx, task)
	require.NoError(t, err)
	return o
}

// The household's day decides the sections, not UTC's: at 23:30 UTC on the
// 5th it is already the 6th in Auckland.
func TestNowSectionsFollowTheHouseholdsDay(t *testing.T) {
	f, ctx := newTasksFixture(t)
	f.create(t, ctx, "on the 6th", onDay(6))
	f.create(t, ctx, "by the 6th", byDeadline(6))
	f.create(t, ctx, "on the 7th", onDay(7))
	f.create(t, ctx, "by the 7th", byDeadline(7))
	f.create(t, ctx, "whenever", noDate())

	now := f.now(t, ctx)
	assert.Equal(t, day(6), now.Today, "the household's day, a day ahead of UTC's")
	assert.Equal(t, []string{"on the 6th", "by the 6th"}, titles(now.DueToday))
	assert.Empty(t, now.StillOpen)
	assert.Equal(t, []string{"by the 7th", "whenever"}, titles(now.AnyTime))
	// "on the 7th" is in no list until its day.

	// A day later, in the household.
	f.clock.Advance(24 * time.Hour)
	now = f.now(t, ctx)
	assert.Equal(t, day(7), now.Today)
	assert.Equal(t, []string{"on the 7th", "by the 7th"}, titles(now.DueToday))
	assert.Equal(t, []string{"on the 6th", "by the 6th"}, titles(now.StillOpen))
	assert.Equal(t, []string{"whenever"}, titles(now.AnyTime))

	// Just before midnight in Auckland (11:59 UTC on the 7th is 00:59 on the
	// 8th there; 10:59 UTC is 23:59 on the 7th).
	f.clock.t = time.Date(2026, 12, 7, 10, 59, 0, 0, time.UTC)
	assert.Equal(t, day(7), f.now(t, ctx).Today)
	f.clock.t = time.Date(2026, 12, 7, 11, 0, 0, 0, time.UTC)
	assert.Equal(t, day(8), f.now(t, ctx).Today, "midnight in Auckland")
}

// A date that is still today in UTC but yesterday in the household is in the
// past: refused with the engine's own reason.
func TestADateBeforeTheHouseholdsDayIsRefused(t *testing.T) {
	f, ctx := newTasksFixture(t)
	for _, s := range []schedule.Schedule{onDay(5), byDeadline(5)} {
		_, err := f.svc.Create(ctx, service.TaskInput{Title: "Late", Schedule: s})
		var invalid *schedule.ValidationError
		require.ErrorAs(t, err, &invalid)
		assert.Equal(t, schedule.OneOffDatePast, invalid.Reason)
		assert.Equal(t, "oneOff.date", invalid.Field)
	}
	assert.Empty(t, f.repo.tasks, "nothing was saved")
	assert.Empty(t, f.pub.msgs, "nothing was published")
	f.create(t, ctx, "Today", onDay(6))
}

func TestNowOrderInsideASection(t *testing.T) {
	f, ctx := newTasksFixture(t)
	// Created in this order, a second apart.
	f.create(t, ctx, "today second", onDay(8))
	f.create(t, ctx, "none first", noDate())
	f.create(t, ctx, "by 12", byDeadline(12))
	f.create(t, ctx, "today first", byDeadline(8))
	f.create(t, ctx, "by 10", byDeadline(10))
	f.create(t, ctx, "none second", noDate())
	f.create(t, ctx, "still 6", onDay(6))
	f.create(t, ctx, "still 7 late", byDeadline(7))
	f.create(t, ctx, "still 7 early", onDay(7))
	f.create(t, ctx, "still 6 by", byDeadline(6))

	f.clock.t = time.Date(2026, 12, 7, 20, 0, 0, 0, time.UTC) // the 8th in Auckland
	now := f.now(t, ctx)
	assert.Equal(t, []string{"today second", "today first"}, titles(now.DueToday), "in the order the tasks were created")
	assert.Equal(t, []string{"still 6", "still 6 by", "still 7 late", "still 7 early"}, titles(now.StillOpen),
		"the earliest date first; the older task first on the same date")
	assert.Equal(t, []string{"by 10", "by 12", "none first", "none second"}, titles(now.AnyTime),
		"deadlines first, the nearest first, then no date, the oldest first")
}

func TestOnlyOpenOccurrencesAreOnNow(t *testing.T) {
	f, ctx := newTasksFixture(t)
	done := f.create(t, ctx, "done", noDate())
	discarded := f.create(t, ctx, "discarded", noDate())
	f.create(t, ctx, "open", noDate())
	require.NoError(t, errOf(f.svc.Complete(ctx, f.openOf(t, ctx, done.ID).ID)))
	require.NoError(t, errOf(f.svc.Discard(ctx, f.openOf(t, ctx, discarded.ID).ID)))
	assert.Equal(t, []string{"open"}, titles(f.now(t, ctx).AnyTime))
}

func TestCreatingATask(t *testing.T) {
	f, ctx := newTasksFixture(t)
	room := uuid.New()
	f.repo.rooms[room] = true
	task, err := f.svc.Create(ctx, service.TaskInput{
		Title: "  Take the   recycling out ", Notes: "\r\n  Blue bin\r\nnot the green one  \n\n",
		Schedule: byDeadline(9), AssigneeID: &f.member, RoomID: &room,
	})
	require.NoError(t, err)
	assert.Equal(t, "Take the recycling out", task.Title, "spaces unified and trimmed, as in a room's name")
	assert.Equal(t, "Blue bin\nnot the green one", task.Notes, "line breaks kept, the blank lines around removed")
	assert.Equal(t, byDeadline(9), task.Schedule)
	assert.Equal(t, &f.member, task.AssigneeID)
	assert.Equal(t, &room, task.RoomID)

	o := f.openOf(t, ctx, task.ID)
	assert.Equal(t, day(9), o.Due)
	assert.Equal(t, 1, f.repo.locked, "the ceiling is counted under the household's lock")

	require.Len(t, f.pub.msgs, 1)
	assert.Equal(t, events.TypeTasksChanged, f.pub.msgs[0].Type)
	assert.Equal(t, events.ToHousehold(mustHousehold(t, ctx)), f.pub.to[0])

	line := f.logs.One("task created")
	assert.Equal(t, "INFO", line.Level)
	assert.Equal(t, task.ID.String(), line.Str(observability.KeyTaskID))
	assert.Equal(t, o.ID.String(), line.Str(observability.KeyOccurrenceID))
	assert.NotContains(t, f.logs.Text(), "recycling")
	assert.NotContains(t, f.logs.Text(), "Blue bin")

	// Blank notes are no notes.
	task, err = f.svc.Create(ctx, service.TaskInput{Title: "x", Notes: " \n  \n", Schedule: noDate()})
	require.NoError(t, err)
	assert.Empty(t, task.Notes)
}

func mustHousehold(t *testing.T, ctx context.Context) uuid.UUID {
	t.Helper()
	id, ok := auth.From(ctx)
	require.True(t, ok)
	return id.HouseholdID
}

func TestTaskTextRules(t *testing.T) {
	f, ctx := newTasksFixture(t)
	for name, c := range map[string]struct {
		title, notes string
		want         error
	}{
		"empty title":                 {title: "", want: service.ErrTitleBlank},
		"spaces only":                 {title: " 　 ", want: service.ErrTitleBlank},
		"invisible only":              {title: "\u200b", want: service.ErrTitleUnusable},
		"a joiner alone":              {title: "\u200d", want: service.ErrTitleUnusable},
		"a joiner first":              {title: "\u200da", want: service.ErrTitleUnusable},
		"a joiner last":               {title: "a\u200d", want: service.ErrTitleUnusable},
		"two joiners in a row":        {title: "a\u200d\u200cb", want: service.ErrTitleUnusable},
		"a run of joiners":            {title: "Dishes" + strings.Repeat("\u200d\u200c", 56), want: service.ErrTitleUnusable},
		"a joiner after a space":      {title: "a \u200db", want: service.ErrTitleUnusable},
		"a joiner before a space":     {title: "a\u200c b", want: service.ErrTitleUnusable},
		"title of 121":                {title: strings.Repeat("é", 121), want: service.ErrTitleTooLong},
		"line break in title":         {title: "a\nb", want: service.ErrTitleUnusable},
		"tab in title":                {title: "a\tb", want: service.ErrTitleUnusable},
		"tab at the end of title":     {title: "a\t", want: service.ErrTitleUnusable},
		"line break at the end":       {title: "a\n", want: service.ErrTitleUnusable},
		"zero-width space in title":   {title: "a\u200bb", want: service.ErrTitleUnusable},
		"line separator in title":     {title: "a b", want: service.ErrTitleUnusable},
		"bidi override in title":      {title: "a\u202eb", want: service.ErrTitleUnusable},
		"selector at the start":       {title: "️a", want: service.ErrTitleUnusable},
		"notes of 2001":               {title: "t", notes: strings.Repeat("n", 2001), want: service.ErrNotesTooLong},
		"tab in notes":                {title: "t", notes: "a\tb", want: service.ErrNotesUnusable},
		"zero-width space in notes":   {title: "t", notes: "a\u200bb", want: service.ErrNotesUnusable},
		"paragraph separator in note": {title: "t", notes: "a b", want: service.ErrNotesUnusable},
		"selector starting a line":    {title: "t", notes: "a\n️b", want: service.ErrNotesUnusable},
		"joiners hiding text":         {title: "t", notes: "see" + strings.Repeat("\u200c\u200d", 995), want: service.ErrNotesUnusable},
		"a joiner ending a line":      {title: "t", notes: "a\u200d\nb", want: service.ErrNotesUnusable},
		"a joiner starting a line":    {title: "t", notes: "a\n\u200db", want: service.ErrNotesUnusable},
		"only invisible notes":        {title: "t", notes: "\u200b", want: service.ErrNotesUnusable},
		"only a joiner":               {title: "t", notes: " \u200d ", want: service.ErrNotesUnusable},
		"only a tab":                  {title: "t", notes: "\t", want: service.ErrNotesUnusable},
		"only a direction mark":       {title: "t", notes: "\n\u202e\n", want: service.ErrNotesUnusable},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := f.svc.Create(ctx, service.TaskInput{Title: c.title, Notes: c.notes, Schedule: noDate()})
			assert.ErrorIs(t, err, c.want)
		})
	}
	assert.Empty(t, f.repo.tasks)

	for name, c := range map[string]struct{ title, notes string }{
		"title of 120":        {title: strings.Repeat("é", 120)},
		"title of 120 padded": {title: "   " + strings.Repeat("x", 120) + "   "},
		"emoji family":        {title: "👨\u200d👩\u200d👧 chores"},
		"emoji with a tone":   {title: "👩🏽\u200d💻 taxes"},
		"heart on fire":       {title: "❤\ufe0f\u200d🔥 date night"},
		"persian word":        {title: "می\u200cخواهم بشویم"},
		"persian notes":       {title: "t", notes: "می\u200cخواهم\nخانه"},
		"emoji in notes":      {title: "t", notes: "👨\u200d👩\u200d👧\n❤\ufe0f\u200d🔥"},
		"emoji selector":      {title: "☀️ laundry"},
		"notes of 2000":       {title: "t", notes: "\n\n" + strings.Repeat("n", 2000) + "  \n"},
		"two titles alike":    {title: "Same"},
		"the same title":      {title: "Same"},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := f.svc.Create(ctx, service.TaskInput{Title: c.title, Notes: c.notes, Schedule: noDate()})
			assert.NoError(t, err)
		})
	}
	// Ordinary spaces and line breaks only: no notes, not a refusal.
	task, err := f.svc.Create(ctx, service.TaskInput{Title: "t", Notes: " \u00a0\r\n \n ", Schedule: noDate()})
	require.NoError(t, err)
	assert.Empty(t, task.Notes)
}

func TestTheMemberAndRoomMustBeTheHouseholds(t *testing.T) {
	f, ctx := newTasksFixture(t)
	stranger := uuid.New()
	_, err := f.svc.Create(ctx, service.TaskInput{Title: "t", Schedule: noDate(), AssigneeID: &stranger})
	assert.ErrorIs(t, err, service.ErrAssigneeNotFound)
	_, err = f.svc.Create(ctx, service.TaskInput{Title: "t", Schedule: noDate(), RoomID: &stranger})
	assert.ErrorIs(t, err, service.ErrTaskRoomNotFound)

	task := f.create(t, ctx, "t", noDate())
	_, err = f.svc.Update(ctx, task.ID, service.TaskInput{Title: "t", Schedule: noDate(), AssigneeID: &stranger})
	assert.ErrorIs(t, err, service.ErrAssigneeNotFound)
	_, err = f.svc.Update(ctx, task.ID, service.TaskInput{Title: "t", Schedule: noDate(), RoomID: &stranger})
	assert.ErrorIs(t, err, service.ErrTaskRoomNotFound)
}

func TestEditingWithTheSameScheduleLeavesTheOccurrenceAlone(t *testing.T) {
	f, ctx := newTasksFixture(t)
	task := f.create(t, ctx, "Old title", onDay(6))
	before := f.openOf(t, ctx, task.ID)

	// Days later the date has passed: an unchanged schedule is not checked
	// again, so the task can still be renamed, and it stays where it was.
	f.clock.Advance(3 * 24 * time.Hour)
	room := uuid.New()
	f.repo.rooms[room] = true
	updated, err := f.svc.Update(ctx, task.ID, service.TaskInput{Title: "New title", Notes: "n", Schedule: onDay(6), RoomID: &room})
	require.NoError(t, err)
	assert.Equal(t, "New title", updated.Title)
	assert.Equal(t, "n", updated.Notes)
	assert.Equal(t, &room, updated.RoomID)
	assert.Equal(t, before, f.openOf(t, ctx, task.ID), "the same occurrence, untouched")
	assert.Len(t, f.repo.occurrences, 1)
	assert.Equal(t, 1, f.repo.counted, "no ceiling check (only the creation's): nothing new opens")
	assert.Equal(t, []string{"New title"}, titles(f.now(t, ctx).StillOpen))

	// Every field is replaced: what is left out is emptied.
	updated, err = f.svc.Update(ctx, task.ID, service.TaskInput{Title: "New title", Schedule: onDay(6)})
	require.NoError(t, err)
	assert.Empty(t, updated.Notes)
	assert.Nil(t, updated.RoomID)
	assert.Nil(t, updated.AssigneeID)
	line := f.logs.Find("task updated")[1]
	assert.Equal(t, task.ID.String(), line.Str(observability.KeyTaskID))
	assert.NotContains(t, line.Attrs, observability.KeyOccurrenceID)
	assert.NotContains(t, f.logs.Text(), "New title")
}

func TestChangingTheScheduleReplacesTheOccurrence(t *testing.T) {
	f, ctx := newTasksFixture(t)
	task := f.create(t, ctx, "t", onDay(6))
	old := f.openOf(t, ctx, task.ID)
	f.clock.Advance(24 * time.Hour) // the 7th in the household

	// A new date must be today or later.
	_, err := f.svc.Update(ctx, task.ID, service.TaskInput{Title: "t", Schedule: onDay(6)})
	require.NoError(t, err, "the stored date is unchanged: not checked")
	_, err = f.svc.Update(ctx, task.ID, service.TaskInput{Title: "t", Schedule: byDeadline(6)})
	var invalid *schedule.ValidationError
	require.ErrorAs(t, err, &invalid, "a changed schedule follows the creation rule")
	assert.Equal(t, schedule.OneOffDatePast, invalid.Reason)
	assert.Equal(t, old, f.openOf(t, ctx, task.ID), "a refused edit changes nothing")

	_, err = f.svc.Update(ctx, task.ID, service.TaskInput{Title: "t", Schedule: byDeadline(9)})
	require.NoError(t, err)
	superseded := f.repo.occurrences[old.ID]
	assert.Equal(t, schedule.Superseded, superseded.State)
	assert.Equal(t, day(7), superseded.ActedOn, "the day of the edit, in the household")
	assert.Equal(t, &f.member, superseded.ActedBy)
	assert.Equal(t, f.clock.t, superseded.ActedAt)
	replacement := f.openOf(t, ctx, task.ID)
	assert.NotEqual(t, old.ID, replacement.ID)
	assert.Equal(t, day(9), replacement.Due)
	assert.Equal(t, replacement.ID.String(), f.logs.Find("task updated")[1].Str(observability.KeyOccurrenceID))
	assert.Equal(t, []string{"t"}, titles(f.now(t, ctx).AnyTime))
}

func TestANewDateBringsADoneTaskBack(t *testing.T) {
	f, ctx := newTasksFixture(t)
	task := f.create(t, ctx, "t", noDate())
	require.NoError(t, errOf(f.svc.Complete(ctx, f.openOf(t, ctx, task.ID).ID)))

	// The same schedule: still done.
	_, err := f.svc.Update(ctx, task.ID, service.TaskInput{Title: "renamed", Schedule: noDate()})
	require.NoError(t, err)
	_, err = memOccurrences{f.repo}.GetOpen(ctx, task.ID)
	require.ErrorIs(t, err, store.ErrNotFound)

	// A new date: back on Now.
	locks, counts := f.repo.locked, f.repo.counted
	_, err = f.svc.Update(ctx, task.ID, service.TaskInput{Title: "renamed", Schedule: onDay(6)})
	require.NoError(t, err)
	assert.Equal(t, day(6), f.openOf(t, ctx, task.ID).Due)
	assert.Equal(t, locks+1, f.repo.locked)
	assert.Equal(t, counts+1, f.repo.counted, "opening where nothing was open is counted under the lock")
}

func TestTheCeilingOnOpenTasks(t *testing.T) {
	f, ctx := newTasksFixture(t)
	open := f.create(t, ctx, "open", noDate())
	finished := f.create(t, ctx, "finished", noDate())
	require.NoError(t, errOf(f.svc.Complete(ctx, f.openOf(t, ctx, finished.ID).ID)))
	f.repo.extraOpen = service.MaxOpenTasks - 1 // with "open": exactly the ceiling
	published := len(f.pub.msgs)

	_, err := f.svc.Create(ctx, service.TaskInput{Title: "one too many", Schedule: noDate()})
	assert.ErrorIs(t, err, service.ErrTooManyTasks)
	_, err = f.svc.Update(ctx, finished.ID, service.TaskInput{Title: "finished", Schedule: onDay(6)})
	assert.ErrorIs(t, err, service.ErrTooManyTasks, "bringing a task back adds one")
	assert.Len(t, f.pub.msgs, published, "a refusal publishes nothing")

	// Replacing an open occurrence adds none, and neither does an edit that
	// opens nothing.
	_, err = f.svc.Update(ctx, open.ID, service.TaskInput{Title: "open", Schedule: onDay(6)})
	require.NoError(t, err)
	_, err = f.svc.Update(ctx, finished.ID, service.TaskInput{Title: "renamed", Schedule: noDate()})
	require.NoError(t, err)

	// One under the ceiling: allowed.
	f.repo.extraOpen--
	f.create(t, ctx, "fits", noDate())

	// The lock could not be had.
	f.repo.extraOpen = 0
	f.repo.lockErr = store.ErrTasksBusy
	_, err = f.svc.Create(ctx, service.TaskInput{Title: "busy", Schedule: noDate()})
	assert.ErrorIs(t, err, service.ErrTasksBusy)
}

func TestCompletingAndDiscarding(t *testing.T) {
	f, ctx := newTasksFixture(t)
	a := f.create(t, ctx, "secret title", byDeadline(9))
	b := f.create(t, ctx, "b", noDate())
	oa, ob := f.openOf(t, ctx, a.ID), f.openOf(t, ctx, b.ID)

	require.NoError(t, errOf(f.svc.Complete(ctx, oa.ID)))
	done := f.repo.occurrences[oa.ID]
	assert.Equal(t, schedule.Done, done.State)
	assert.Equal(t, day(6), done.ActedOn, "the day of the action, in the household")
	assert.Equal(t, &f.member, done.ActedBy)
	assert.Equal(t, f.clock.t, done.ActedAt)
	assert.ErrorIs(t, errOf(f.svc.Complete(ctx, oa.ID)), service.ErrOccurrenceNotOpen)
	assert.ErrorIs(t, errOf(f.svc.Discard(ctx, oa.ID)), service.ErrOccurrenceNotOpen)

	require.NoError(t, errOf(f.svc.Discard(ctx, ob.ID)))
	assert.Equal(t, schedule.Discarded, f.repo.occurrences[ob.ID].State)
	assert.ErrorIs(t, errOf(f.svc.Complete(ctx, ob.ID)), service.ErrOccurrenceNotOpen)

	assert.ErrorIs(t, errOf(f.svc.Complete(ctx, uuid.New())), service.ErrOccurrenceNotFound)
	assert.ErrorIs(t, errOf(f.svc.Discard(ctx, uuid.New())), service.ErrOccurrenceNotFound)

	completed := f.logs.One("occurrence completed")
	assert.Equal(t, "INFO", completed.Level)
	assert.Equal(t, oa.ID.String(), completed.Str(observability.KeyOccurrenceID))
	assert.Equal(t, a.ID.String(), completed.Str(observability.KeyTaskID))
	assert.Equal(t, ob.ID.String(), f.logs.One("occurrence discarded").Str(observability.KeyOccurrenceID))
	assert.NotContains(t, f.logs.Text(), "secret title")
	assert.Len(t, f.pub.msgs, 4, "two creations and two actions; refusals publish nothing")
}

// Two completes at the same moment: one succeeds, the other finds the
// occurrence no longer open.
func TestRacingCompletesGiveOneSuccess(t *testing.T) {
	f, ctx := newTasksFixture(t)
	task := f.create(t, ctx, "t", noDate())
	o := f.openOf(t, ctx, task.ID)
	const n = 8
	errs := make(chan error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Go(func() {
			if i%2 == 0 {
				errs <- errOf(f.svc.Complete(ctx, o.ID))
			} else {
				errs <- errOf(f.svc.Discard(ctx, o.ID))
			}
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
		assert.ErrorIs(t, err, service.ErrOccurrenceNotOpen)
	}
	assert.Equal(t, 1, ok)
}

// A member removed while their request waited for the task's row is no
// longer signed in, and nothing is written in their name.
func TestAMemberRemovedMeanwhileIsSignedOut(t *testing.T) {
	f, ctx := newTasksFixture(t)
	task := f.create(t, ctx, "t", noDate())
	o := f.openOf(t, ctx, task.ID)
	done := f.create(t, ctx, "done", noDate())
	od := f.openOf(t, ctx, done.ID)
	_, err := f.svc.Complete(ctx, od.ID)
	require.NoError(t, err)
	before := len(f.pub.msgs)
	removed := func() { delete(f.repo.members, f.member) }

	for name, write := range map[string]func() error{
		"complete": func() error { return errOf(f.svc.Complete(ctx, o.ID)) },
		"discard":  func() error { return errOf(f.svc.Discard(ctx, o.ID)) },
		"undo":     func() error { return f.svc.Undo(ctx, od.ID) },
		"edit": func() error {
			_, err := f.svc.Update(ctx, task.ID, service.TaskInput{Title: "t", Schedule: onDay(9)})
			return err
		},
		"create": func() error {
			_, err := f.svc.Create(ctx, service.TaskInput{Title: "new", Schedule: noDate()})
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			f.repo.members[f.member] = true
			f.repo.waited = removed
			t.Cleanup(func() { f.repo.waited = nil })
			assert.ErrorIs(t, write(), auth.ErrNotSignedIn)
		})
	}
	assert.Equal(t, schedule.Open, f.repo.occurrences[o.ID].State)
	assert.Equal(t, schedule.Done, f.repo.occurrences[od.ID].State)
	assert.Equal(t, schedule.OneOff{Mode: schedule.NoDate}, f.repo.tasks[task.ID].Schedule.OneOff)
	assert.Len(t, f.repo.tasks, 2)
	assert.Len(t, f.pub.msgs, before, "a refusal publishes nothing")
}

// The same for a task that repeats after completion: the removed member's
// completion or discard opens no next occurrence, and their undo leaves the
// next occurrence in place.
func TestAMemberRemovedMeanwhileIsSignedOutOfARepeatingTask(t *testing.T) {
	f, ctx := newTasksFixture(t)
	task := f.create(t, ctx, "open", every(1, schedule.Weeks, 6))
	o := f.openOf(t, ctx, task.ID)
	done := f.create(t, ctx, "done", every(1, schedule.Weeks, 6))
	od := f.openOf(t, ctx, done.ID)
	f.complete(t, ctx, od.ID)
	next := f.openOf(t, ctx, done.ID)
	occurrences, before := len(f.repo.occurrences), len(f.pub.msgs)
	removed := func() { delete(f.repo.members, f.member) }

	for name, write := range map[string]func() error{
		"complete": func() error { return errOf(f.svc.Complete(ctx, o.ID)) },
		"discard":  func() error { return errOf(f.svc.Discard(ctx, o.ID)) },
		"undo":     func() error { return f.svc.Undo(ctx, od.ID) },
	} {
		t.Run(name, func(t *testing.T) {
			f.repo.members[f.member] = true
			f.repo.waited = removed
			t.Cleanup(func() { f.repo.waited = nil })
			assert.ErrorIs(t, write(), auth.ErrNotSignedIn)
		})
	}
	assert.Equal(t, schedule.Open, f.repo.occurrences[o.ID].State)
	assert.Equal(t, o.ID, f.openOf(t, ctx, task.ID).ID, "no next occurrence")
	assert.Equal(t, schedule.Done, f.repo.occurrences[od.ID].State)
	assert.Equal(t, next.ID, f.openOf(t, ctx, done.ID).ID, "the next occurrence stays")
	assert.Len(t, f.repo.occurrences, occurrences)
	assert.Len(t, f.pub.msgs, before, "a refusal publishes nothing")
}

func TestUndo(t *testing.T) {
	f, ctx := newTasksFixture(t)
	other := uuid.New() // another member of the household
	f.repo.members[other] = true
	otherCtx := auth.With(ctx, auth.Identity{MemberID: other, HouseholdID: mustHousehold(t, ctx)})

	t.Run("within the window, by any member", func(t *testing.T) {
		task := f.create(t, ctx, "t", noDate())
		o := f.openOf(t, ctx, task.ID)
		require.NoError(t, errOf(f.svc.Complete(ctx, o.ID)))
		f.clock.Advance(service.DefaultUndoWindow)
		require.NoError(t, f.svc.Undo(otherCtx, o.ID), "exactly 10 seconds is still in time")
		back := f.repo.occurrences[o.ID]
		assert.Equal(t, store.Occurrence{ID: o.ID, TaskID: task.ID, State: schedule.Open, CreatedAt: o.CreatedAt}, back,
			"open again, the recorded action cleared")
		assert.Equal(t, o.ID.String(), f.logs.One("occurrence reopened").Str(observability.KeyOccurrenceID))

		require.NoError(t, errOf(f.svc.Discard(ctx, o.ID)))
		require.NoError(t, f.svc.Undo(ctx, o.ID), "a discard is undone the same way")
		assert.Equal(t, schedule.Open, f.repo.occurrences[o.ID].State)
		assert.ErrorIs(t, f.svc.Undo(ctx, o.ID), service.ErrCannotUndo, "an open occurrence cannot be undone")
	})
	t.Run("too late", func(t *testing.T) {
		task := f.create(t, ctx, "t", noDate())
		o := f.openOf(t, ctx, task.ID)
		require.NoError(t, errOf(f.svc.Discard(ctx, o.ID)))
		f.clock.Advance(service.DefaultUndoWindow + time.Microsecond)
		assert.ErrorIs(t, f.svc.Undo(ctx, o.ID), service.ErrCannotUndo)
		assert.Equal(t, schedule.Discarded, f.repo.occurrences[o.ID].State)
	})
	t.Run("the task has another open occurrence", func(t *testing.T) {
		task := f.create(t, ctx, "t", noDate())
		o := f.openOf(t, ctx, task.ID)
		require.NoError(t, errOf(f.svc.Complete(ctx, o.ID)))
		_, err := f.svc.Update(ctx, task.ID, service.TaskInput{Title: "t", Schedule: onDay(6)})
		require.NoError(t, err)
		assert.ErrorIs(t, f.svc.Undo(ctx, o.ID), service.ErrCannotUndo)
		assert.Equal(t, schedule.Done, f.repo.occurrences[o.ID].State)
	})
	t.Run("a superseded occurrence", func(t *testing.T) {
		task := f.create(t, ctx, "t", noDate())
		o := f.openOf(t, ctx, task.ID)
		_, err := f.svc.Update(ctx, task.ID, service.TaskInput{Title: "t", Schedule: onDay(6)})
		require.NoError(t, err)
		assert.ErrorIs(t, f.svc.Undo(ctx, o.ID), service.ErrCannotUndo)
	})
	t.Run("unknown", func(t *testing.T) {
		assert.ErrorIs(t, f.svc.Undo(ctx, uuid.New()), service.ErrOccurrenceNotFound)
	})
}

// The ceiling holds for undo too: a place freed by a discard and taken by a
// new task cannot be taken back by undoing the discard. Discard, create and
// undo, again and again, never takes the household past MaxOpenTasks.
func TestUndoKeepsTheCeiling(t *testing.T) {
	f, ctx := newTasksFixture(t)
	tasks := make([]store.Task, 5)
	for i := range tasks {
		tasks[i] = f.create(t, ctx, "t", noDate())
	}
	f.repo.extraOpen = service.MaxOpenTasks - len(tasks) // exactly the ceiling
	open := func() int {
		n, err := f.repo.CountOpen(ctx)
		require.NoError(t, err)
		return n
	}
	for _, task := range tasks {
		o := f.openOf(t, ctx, task.ID)
		require.NoError(t, errOf(f.svc.Discard(ctx, o.ID)))
		f.create(t, ctx, "takes the place", noDate())
		assert.ErrorIs(t, f.svc.Undo(ctx, o.ID), service.ErrCannotUndo, "the one answer for a refused undo")
		assert.Equal(t, schedule.Discarded, f.repo.occurrences[o.ID].State)
		assert.Equal(t, service.MaxOpenTasks, open())
	}

	// Under the ceiling, the undo is taken under the household's lock.
	f.repo.extraOpen -= 2
	last := f.create(t, ctx, "last", noDate())
	lo := f.openOf(t, ctx, last.ID)
	require.NoError(t, errOf(f.svc.Complete(ctx, lo.ID)))
	locks := f.repo.locked
	require.NoError(t, f.svc.Undo(ctx, lo.ID))
	assert.Equal(t, locks+1, f.repo.locked)

	// The lock could not be had: busy, nothing changed.
	require.NoError(t, errOf(f.svc.Complete(ctx, lo.ID)))
	f.repo.lockErr = store.ErrTasksBusy
	assert.ErrorIs(t, f.svc.Undo(ctx, lo.ID), service.ErrTasksBusy)
	assert.Equal(t, schedule.Done, f.repo.occurrences[lo.ID].State)
}

// Undo brings back only the task's latest occurrence: once a new date has
// given the task another occurrence, the earlier one stays as it is, even
// when the new one was handled too and the time to undo has not passed.
func TestUndoBringsBackOnlyTheLatestOccurrence(t *testing.T) {
	f, ctx := newTasksFixture(t)
	task := f.create(t, ctx, "t", onDay(6))
	first := f.openOf(t, ctx, task.ID)
	require.NoError(t, errOf(f.svc.Complete(ctx, first.ID)))
	f.clock.Advance(time.Second)
	_, err := f.svc.Update(ctx, task.ID, service.TaskInput{Title: "t", Schedule: onDay(9)})
	require.NoError(t, err)
	second := f.openOf(t, ctx, task.ID)
	f.clock.Advance(time.Second)
	require.NoError(t, errOf(f.svc.Complete(ctx, second.ID)))

	assert.ErrorIs(t, f.svc.Undo(ctx, first.ID), service.ErrCannotUndo)
	assert.Equal(t, schedule.Done, f.repo.occurrences[first.ID].State)
	assert.Empty(t, f.now(t, ctx).DueToday, "nothing dated the 6th comes back")

	require.NoError(t, f.svc.Undo(ctx, second.ID), "the latest one can be")
	assert.Equal(t, day(9), f.openOf(t, ctx, task.ID).Due)
}

// What a change records is the moment it is made, once its locks are held,
// not when it started waiting for them; the day recorded is that moment's.
func TestTheClockIsReadOnceTheLocksAreHeld(t *testing.T) {
	f, ctx := newTasksFixture(t)
	wait := time.Second
	f.repo.waited = func() { f.clock.Advance(wait) }

	task, err := f.svc.Create(ctx, service.TaskInput{Title: "t", Schedule: noDate()})
	require.NoError(t, err)
	assert.Equal(t, f.clock.t, task.CreatedAt, "created when the lock was had")

	// Sent at 23:59:59.5 in Auckland, it gets the task's row at midnight
	// and a half: done on the 7th, at that moment.
	f.clock.t = time.Date(2026, 12, 6, 10, 59, 59, 500_000_000, time.UTC)
	o := f.openOf(t, ctx, task.ID)
	require.NoError(t, errOf(f.svc.Complete(ctx, o.ID)))
	done := f.repo.occurrences[o.ID]
	assert.Equal(t, f.clock.t, done.ActedAt, "done when the task's row was had")
	assert.Equal(t, day(7), done.ActedOn, "the day of that same moment, in the household")

	// The time to undo is counted to the moment the undo holds its locks:
	// an undo sent in time that waits past the window is too late.
	f.repo.waited = nil
	f.clock.Advance(service.DefaultUndoWindow - time.Second)
	f.repo.waited = func() { f.clock.Advance(wait) }
	assert.ErrorIs(t, f.svc.Undo(ctx, o.ID), service.ErrCannotUndo)
}

func TestTaskWritesAreLimitedPerMember(t *testing.T) {
	f, ctx := newTasksFixture(t)
	f.svc.Limiter = service.NewMemberLimiter(60, 2, f.clock.Now)
	task := f.create(t, ctx, "t", noDate())
	o := f.openOf(t, ctx, task.ID)
	require.NoError(t, errOf(f.svc.Complete(ctx, o.ID)))

	var tooMany *service.TooManyError
	for name, call := range map[string]func() error{
		"create": func() error {
			_, err := f.svc.Create(ctx, service.TaskInput{Title: "t", Schedule: noDate()})
			return err
		},
		"update": func() error {
			_, err := f.svc.Update(ctx, task.ID, service.TaskInput{Title: "t", Schedule: noDate()})
			return err
		},
		"complete": func() error { return errOf(f.svc.Complete(ctx, o.ID)) },
		"discard":  func() error { return errOf(f.svc.Discard(ctx, o.ID)) },
		"undo":     func() error { return f.svc.Undo(ctx, o.ID) },
	} {
		err := call()
		require.ErrorAs(t, err, &tooMany, name)
		assert.Equal(t, service.LimitTaskWrites, tooMany.Limit)
		assert.Positive(t, tooMany.RetryAfter)
	}
	// Reads are not limited.
	_, err := f.svc.GetNow(ctx)
	require.NoError(t, err)
	_, err = f.svc.Get(ctx, task.ID)
	require.NoError(t, err)
}

func TestGettingATask(t *testing.T) {
	f, ctx := newTasksFixture(t)
	task := f.create(t, ctx, "t", noDate())
	got, err := f.svc.Get(ctx, task.ID)
	require.NoError(t, err)
	assert.Equal(t, task, got.Task)
	_, err = f.svc.Get(ctx, uuid.New())
	assert.ErrorIs(t, err, service.ErrTaskNotFound)
	_, err = f.svc.Update(ctx, uuid.New(), service.TaskInput{Title: "t", Schedule: noDate()})
	assert.ErrorIs(t, err, service.ErrTaskNotFound)
}

func TestTaskOperationsNeedASignedInMember(t *testing.T) {
	f, _ := newTasksFixture(t)
	ctx := t.Context()
	_, err := f.svc.GetNow(ctx)
	require.Error(t, err)
	_, err = f.svc.Create(ctx, service.TaskInput{Title: "t", Schedule: noDate()})
	require.Error(t, err)
	require.Error(t, errOf(f.svc.Complete(ctx, uuid.New())))
	require.Error(t, f.svc.Undo(ctx, uuid.New()))
	_, err = (&service.MemberService{}).List(ctx)
	require.Error(t, err)
}
