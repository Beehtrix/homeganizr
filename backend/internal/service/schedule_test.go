package service_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/schedule"
	"github.com/homeganizr/homeganizr/backend/internal/service"
	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

// fixedClock is Saturday 5 December 2026, late in the evening in UTC: the
// preview counts from that day in the household's time zone, which is
// already Sunday in New Zealand.
func fixedClock() time.Time { return time.Date(2026, 12, 5, 23, 30, 0, 0, time.UTC) }

// oneHousehold is a household repository holding one household.
type oneHousehold struct{ timeZone string }

func (h oneHousehold) Create(context.Context, string, time.Time) (store.Household, error) {
	return store.Household{}, errors.New("not in this test")
}

func (h oneHousehold) Get(ctx context.Context) (store.Household, error) {
	id, ok := tenant.From(ctx)
	if !ok {
		return store.Household{}, errors.New("no tenant")
	}
	return store.Household{ID: id, TimeZone: h.timeZone}, nil
}

func (h oneHousehold) SetRollForwardAt(context.Context, time.Time, string) (bool, error) {
	return false, errors.New("not in this test")
}

func (h oneHousehold) HoldShared(context.Context) error {
	return errors.New("not in this test")
}

func (h oneHousehold) DeferRollForwardAt(context.Context, time.Time) error {
	return errors.New("not in this test")
}

func (h oneHousehold) GetAgentSettings(context.Context) (store.AgentSettings, error) {
	return store.AgentSettings{}, errors.New("not in this test")
}

func (h oneHousehold) UpdateAgentSettings(context.Context, store.AgentSettingsChange) (store.AgentSettings, bool, error) {
	return store.AgentSettings{}, false, errors.New("not in this test")
}

// inline runs fn without a database.
type inline struct{}

func (inline) Do(ctx context.Context, fn func(context.Context) error) error { return fn(ctx) }

// Hold is the roll-forward lock of one process: nothing to wait for.
func (inline) Hold(ctx context.Context, fn func(context.Context) error) error { return fn(ctx) }

// previewIn is a schedule service for a household in timeZone, and a context
// signed in to it.
func previewIn(t *testing.T, timeZone string) (*service.ScheduleService, context.Context) {
	t.Helper()
	svc := service.NewScheduleService(fixedClock, oneHousehold{timeZone: timeZone}, inline{}, service.NewMemberLimiter(60, 100, fixedClock))
	return svc, signedIn(t.Context())
}

func signedIn(ctx context.Context) context.Context {
	return auth.With(ctx, auth.Identity{MemberID: uuid.New(), HouseholdID: uuid.New(), Language: "en"})
}

func date(t *testing.T, s string) schedule.Date {
	t.Helper()
	d, err := schedule.ParseDate(s)
	require.NoError(t, err)
	return d
}

func TestSchedulePreview(t *testing.T) {
	svc, ctx := previewIn(t, "UTC")
	thursday := time.Thursday
	s := schedule.Schedule{Kind: schedule.CalendarKind, Calendar: schedule.Calendar{
		Pattern: schedule.ChosenWeekdays, Every: 1, Weekdays: []time.Weekday{thursday, time.Monday}, From: date(t, "2026-11-30"),
	}}

	got, err := svc.Preview(ctx, s, nil)
	require.NoError(t, err)
	assert.Equal(t, "Monday and Thursday, every week.", got.Sentence)
	assert.Equal(t, "Counted from Monday 30 November 2026. Fixed to the calendar: doing it early or late never moves the next one.", got.Note)
	assert.Equal(t, []schedule.Date{date(t, "2026-12-07"), date(t, "2026-12-10"), date(t, "2026-12-14")}, got.NextDates,
		"three dates from today, the clock's day")

	// The language comes from the context.
	fr := i18n.WithLanguage(ctx, i18n.French)
	got, err = svc.Preview(fr, s, nil)
	require.NoError(t, err)
	want, err := schedule.Describe(s, i18n.French)
	require.NoError(t, err)
	assert.Equal(t, want, got.Sentence)
	wantNote, err := schedule.Note(s, i18n.French)
	require.NoError(t, err)
	assert.Equal(t, wantNote, got.Note)
}

func TestSchedulePreviewNoDate(t *testing.T) {
	svc, ctx := previewIn(t, "UTC")
	got, err := svc.Preview(ctx,
		schedule.Schedule{Kind: schedule.OneOffKind, OneOff: schedule.OneOff{Mode: schedule.NoDate}}, nil)
	require.NoError(t, err)
	assert.Equal(t, "Once, whenever it gets done.", got.Sentence)
	assert.Equal(t, "No date. It waits on the list.", got.Note)
	assert.Empty(t, got.NextDates)
}

func TestSchedulePreviewOneOffHasNoNote(t *testing.T) {
	svc, ctx := previewIn(t, "UTC")
	got, err := svc.Preview(ctx,
		schedule.Schedule{Kind: schedule.OneOffKind, OneOff: schedule.OneOff{Mode: schedule.Deadline, Date: date(t, "2026-12-12")}}, nil)
	require.NoError(t, err)
	assert.Equal(t, "Once, by Saturday 12 December 2026.", got.Sentence)
	assert.Empty(t, got.Note)
	assert.Equal(t, []schedule.Date{date(t, "2026-12-12")}, got.NextDates)
}

func TestSchedulePreviewRefusals(t *testing.T) {
	svc, ctx := previewIn(t, "UTC")
	tests := []struct {
		name   string
		s      schedule.Schedule
		field  string
		reason schedule.Reason
	}{
		{"a date before today", schedule.Schedule{Kind: schedule.OneOffKind, OneOff: schedule.OneOff{Mode: schedule.ScheduledDay, Date: date(t, "2026-12-04")}},
			"oneOff.date", schedule.OneOffDatePast},
		{"no weekday", schedule.Schedule{Kind: schedule.CalendarKind, Calendar: schedule.Calendar{Pattern: schedule.ChosenWeekdays, Every: 1, From: date(t, "2026-12-01")}},
			"calendar.weekdays", schedule.WeekdaysEmpty},
		{"no kind", schedule.Schedule{}, "kind", schedule.KindUnknown},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := svc.Preview(ctx, tt.s, nil)
			var ve *schedule.ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Equal(t, tt.field, ve.Field)
			assert.Equal(t, tt.reason, ve.Reason)
		})
	}
}

// The preview's decision is logged at Debug with ids only: the kind, the
// pattern, how many dates and the language, never the sentence.
func TestSchedulePreviewIsLoggedAtDebug(t *testing.T) {
	svc, signed := previewIn(t, "UTC")
	ctx, rec := logtest.Context(t, i18n.WithLanguage(signed, i18n.French))
	s := schedule.Schedule{Kind: schedule.CalendarKind, Calendar: schedule.Calendar{
		Pattern: schedule.ChosenWeekdays, Every: 1, Weekdays: []time.Weekday{time.Monday}, From: date(t, "2026-11-30"),
	}}
	got, err := svc.Preview(ctx, s, nil)
	require.NoError(t, err)

	line := rec.One("schedule previewed")
	assert.Equal(t, "DEBUG", line.Level)
	assert.Equal(t, schedule.CalendarKind.String(), line.Str("kind"))
	assert.Equal(t, schedule.ChosenWeekdays.String(), line.Str("pattern"))
	assert.Equal(t, i18n.French.String(), line.Str("language"))
	assert.InDelta(t, 3, line.Attrs[observability.KeyCount], 0)
	assert.NotContains(t, rec.Text(), got.Sentence)
}

// "Today" is the date in the household's time zone, not the server's.
func TestSchedulePreviewCountsFromTodayInTheHouseholdsTimeZone(t *testing.T) {
	saturday := schedule.Schedule{Kind: schedule.OneOffKind, OneOff: schedule.OneOff{Mode: schedule.ScheduledDay, Date: date(t, "2026-12-05")}}

	svc, ctx := previewIn(t, "America/Los_Angeles") // Saturday afternoon
	got, err := svc.Preview(ctx, saturday, nil)
	require.NoError(t, err)
	assert.Equal(t, []schedule.Date{date(t, "2026-12-05")}, got.NextDates)

	svc, ctx = previewIn(t, "Pacific/Auckland") // already Sunday
	_, err = svc.Preview(ctx, saturday, nil)
	var ve *schedule.ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, schedule.OneOffDatePast, ve.Reason)
}

// The preview is for signed-in members only.
func TestSchedulePreviewNeedsAMember(t *testing.T) {
	svc, _ := previewIn(t, "UTC")
	_, err := svc.Preview(t.Context(), schedule.Schedule{Kind: schedule.OneOffKind, OneOff: schedule.OneOff{Mode: schedule.NoDate}}, nil)
	require.Error(t, err)
}

// A member who asks too often is told to wait; another member is not.
func TestSchedulePreviewIsLimitedPerMember(t *testing.T) {
	svc := service.NewScheduleService(fixedClock, oneHousehold{timeZone: "UTC"}, inline{}, service.NewMemberLimiter(60, 2, fixedClock))
	s := schedule.Schedule{Kind: schedule.OneOffKind, OneOff: schedule.OneOff{Mode: schedule.NoDate}}
	ctx := signedIn(t.Context())
	for range 2 {
		_, err := svc.Preview(ctx, s, nil)
		require.NoError(t, err)
	}
	_, err := svc.Preview(ctx, s, nil)
	var tooMany *service.TooManyError
	require.ErrorAs(t, err, &tooMany)
	assert.Equal(t, service.LimitPreview, tooMany.Limit)
	assert.Equal(t, time.Second, tooMany.RetryAfter, "one a second refills")

	_, err = svc.Preview(signedIn(t.Context()), s, nil)
	assert.NoError(t, err, "each member has their own allowance")
}

func (h oneHousehold) SetTimeZone(context.Context, string) error {
	return errors.New("not in this test")
}

func (h oneHousehold) MoveRollForwardAt(context.Context, time.Time, string) (bool, error) {
	return false, errors.New("not in this test")
}
