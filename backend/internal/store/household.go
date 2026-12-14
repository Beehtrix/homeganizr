package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
)

// Household data. These repositories work only inside the transactor's
// household transaction: they act on the transaction's household, take no
// household id from their caller, and fail outside one.

// Household is a household. It has no name of its own.
type Household struct {
	ID        uuid.UUID
	TimeZone  string // an IANA time zone name
	CreatedAt time.Time
}

// HouseholdRepository stores households.
type HouseholdRepository interface {
	// Create stores the transaction's household, with its id.
	Create(ctx context.Context, timeZone string, createdAt time.Time) (Household, error)
	// Get returns the transaction's household.
	Get(ctx context.Context) (Household, error)
	// HoldShared takes the household's row FOR SHARE until the transaction ends. A
	// change of the time zone writes the row, so it takes turns with the
	// holder. A member who joins holds it before the member is inserted, so
	// the version of the member's Me names one state of member and zone.
	HoldShared(ctx context.Context) error
	// DeferRollForwardAt puts the household's next visit off to at, after a
	// visit failed. A time earlier than the one recorded is ignored, and one
	// more than four days ahead of the database's clock is cut to that.
	DeferRollForwardAt(ctx context.Context, at time.Time) error
	// SetRollForwardAt records when the household's tasks are next to be
	// brought up to date: the start of its next day in timeZone, the zone the
	// visit read. It writes only while the household still has that zone, and
	// says whether it did: false means the zone was changed meanwhile and the
	// household stays due, for the next visit to work out again. A time earlier
	// than the one recorded is ignored, and one more than four days ahead of
	// the database's clock is cut to that.
	SetRollForwardAt(ctx context.Context, at time.Time, timeZone string) (bool, error)
	// SetTimeZone changes the household's time zone and, in the same
	// statement, makes the household due to be brought up to date at once, by
	// the database's clock (the owner's change of time zone: the day it is in
	// may have changed). Neither task nor occurrence is touched. The caller
	// has checked the name and that the member is the owner.
	SetTimeZone(ctx context.Context, timeZone string) error
	// MoveRollForwardAt records when the household's tasks are next to be
	// brought up to date, earlier or later than the time recorded, unlike
	// SetRollForwardAt, which only moves it on, as worked out in timeZone.
	// Like it, it writes only while the household still has that zone, and
	// says whether it did. One more than four days ahead of the database's
	// clock is cut to that.
	MoveRollForwardAt(ctx context.Context, at time.Time, timeZone string) (bool, error)
	// GetAgentSettings returns the household's limits on agents.
	GetAgentSettings(ctx context.Context) (AgentSettings, error)
	// UpdateAgentSettings applies a change to the household's limits on
	// agents in one statement, against the limits as they are when it writes,
	// so two changes at once never undo each other. It returns the limits as
	// they now are, and whether the change changed anything: the version
	// grows only then.
	UpdateAgentSettings(ctx context.Context, change AgentSettingsChange) (AgentSettings, bool, error)
}

// RollForwardLock lets one caller at a time, across instances, bring a
// household's tasks up to date.
type RollForwardLock interface {
	// Hold runs fn as the only holder of the context's household's
	// roll-forward lock. It waits at most two seconds for another holder;
	// past that it returns ErrTasksBusy and fn does not run. The lock is
	// held on one database connection, taken for the length of Hold, and
	// every transaction opened in fn runs on that connection, one after the
	// other: a holder never needs a second connection, and between its
	// transactions it is not idle in one. It is given back when fn returns.
	// When that connection is lost, every transaction fn opens afterwards
	// fails with ErrConnectionLost. It must not be called inside a
	// transaction.
	Hold(ctx context.Context, fn func(ctx context.Context) error) error
}

// ErrConnectionLost is a transaction inside RollForwardLock.Hold that failed
// because the connection the holder runs on is gone: nothing more can be
// done until Hold returns.
var ErrConnectionLost = errors.New("the roll-forward lock's connection is gone")

// ErrCommitOutcomeUnknown means a commit was attempted and the caller
// cannot assume that the database rolled back.
var ErrCommitOutcomeUnknown = errors.New("transaction commit outcome is unknown")

// RollForwardRepository finds the households whose tasks are due to be
// brought up to date. It is the one question asked across households, and
// runs in an identity transaction (which names no household): it answers
// with ids only, and only of households due by the database's clock.
type RollForwardRepository interface {
	// Due returns the ids of at most RollForwardBatch households whose time
	// to be brought up to date has come, soonest first.
	Due(ctx context.Context) ([]uuid.UUID, error)
}

// RollForwardBatch is the most households RollForwardRepository.Due
// returns at once.
const RollForwardBatch = 1000

// Member is a person of a household.
type Member struct {
	ID          uuid.UUID
	HouseholdID uuid.UUID
	Name        string
	Colour      string // a MemberColour of the API contract
	Language    string // a Language of the API contract
	// TimeFormat is the time format the member chose (a TimeFormat of the
	// API contract), or "" while they have not chosen one.
	TimeFormat string
	Owner      bool
	CreatedAt  time.Time
	UpdatedAt  time.Time
	// Version is the database's count of the changes to what Me shows of the
	// member and their household (a member's own settings, the household's
	// time zone). It only goes up, in the order the changes commit.
	Version int64
}

// MemberPreferences are a member's own settings, as a change: "" leaves a
// setting as it is.
type MemberPreferences struct {
	Language   string // a Language of the API contract
	TimeFormat string // a TimeFormat of the API contract
}

// NewMember is a member to create in the transaction's household.
type NewMember struct {
	ID        uuid.UUID
	Name      string
	Colour    string
	Language  string
	Owner     bool
	CreatedAt time.Time
}

// ErrMembersBusy is returned by MemberRepository.Lock when the household's
// lock on who belongs to it could not be had within the bounded wait: other
// requests of the household are inviting or joining. Nothing was changed;
// trying again later is right.
var ErrMembersBusy = errors.New("the household's members are busy")

// MemberRepository stores the members of the transaction's household.
type MemberRepository interface {
	// Lock holds the household's lock on who belongs to it until the
	// transaction ends. A change that adds a person (an invite, a join)
	// takes it before counting members and waiting invites, so the
	// household's ceiling holds when two such changes race. It waits a few
	// seconds at most, then returns ErrMembersBusy.
	Lock(ctx context.Context) error
	Create(ctx context.Context, m NewMember) (Member, error)
	// Get returns ErrNotFound for a member of another household.
	Get(ctx context.Context, id uuid.UUID) (Member, error)
	// GetWithHousehold returns the member and their household in one
	// statement, so that the member's Version names exactly the pair it
	// returns. Two statements could show an old member with a new household.
	// It returns ErrNotFound for a member of another household, or one removed.
	GetWithHousehold(ctx context.Context, id uuid.UUID) (Member, Household, error)
	// List returns the household's members, the oldest first.
	List(ctx context.Context) ([]Member, error)
	// UpdatePreferences changes the member's own settings: each one given
	// (not "") is written, the others keep their value. It returns
	// ErrNotFound for a member of another household, or one removed.
	UpdatePreferences(ctx context.Context, id uuid.UUID, p MemberPreferences, at time.Time) (Member, error)
	// Hold keeps the member's row from being removed until the transaction
	// ends, before a write that names them (an occurrence they act on, a
	// session of theirs). A removal under way is waited for; once it has
	// happened, Hold returns ErrNotFound, as for a member of another
	// household. It takes the lock a foreign key check takes, so it waits
	// for nothing else. A change to tasks takes it after the task's row.
	Hold(ctx context.Context, id uuid.UUID) error
	// HoldExclusive is Hold for a write that needs a count of the member's own
	// rows to be exact (their devices): it takes the stronger lock a password
	// reset takes (FOR NO KEY UPDATE), so two such writes for one member take
	// turns. A removal still waits for it, and the foreign-key checks of other
	// writes do not. The member's row comes first in a lock order that goes on
	// with the member's devices (by id), then their sessions: whatever ends
	// devices and sessions together takes them in that order
	// (00021_devices.sql, "Lock order").
	HoldExclusive(ctx context.Context, id uuid.UUID) error
	// Delete retires the member and their credentials, ends their sessions
	// and tokens, and leaves their tasks to nobody. The occurrences they acted on name
	// nobody. It first holds the rows of the tasks given to them, then the
	// member's row: the caller holds the household's tasks lock
	// (TaskRepository.Lock) before, so the locks follow the one order every
	// change to tasks follows. It never deletes the household's owner (the
	// database refuses it too). It returns ErrNotFound for a member of
	// another household, and for the owner.
	Delete(ctx context.Context, id, actor uuid.UUID, at time.Time) error
}
