package store

import (
	"context"
	"time"

	"github.com/google/uuid"
)

// Deployment-level identity: what is looked up before a household is known.
// Each method says which transaction it works in, and fails in any other:
//   - an identity transaction, for the lookups made before a household is
//     known. A credential or a session is visible there only when the
//     context presents its email or its token hash (lookup.WithEmail,
//     lookup.WithSession);
//   - a household transaction, for what a household does with its own
//     credentials and sessions: create them, read a member's email, sign a
//     device out. Like every household query, it names the transaction's
//     household itself.

// Credential is how a member signs in.
type Credential struct {
	MemberID     uuid.UUID
	HouseholdID  uuid.UUID
	Email        string // normalised: trimmed, lower-cased
	PasswordHash string // argon2id, encoded with its parameters
}

// CredentialRepository stores credentials.
type CredentialRepository interface {
	// Create stores the credential of a member of the transaction's
	// household (household transaction; c.HouseholdID is ignored). It returns
	// ErrEmailInUse when the email belongs to a member already.
	Create(ctx context.Context, c Credential, at time.Time) error
	// FindByEmail looks up a normalised email (identity transaction
	// presenting that email); ErrNotFound when no member has it.
	FindByEmail(ctx context.Context, email string) (Credential, error)
	// GetByMember reads the credential of a member of the transaction's
	// household (household transaction); ErrNotFound for anyone else.
	GetByMember(ctx context.Context, memberID uuid.UUID) (Credential, error)
	// HoldVerifier holds the live credential of a member of the
	// transaction's household until the transaction ends, against a change
	// of password (household transaction), and checks that its verifier is
	// still passwordHash. ErrNotFound when the credential is gone or its
	// password was changed since passwordHash was read. A change under way
	// is waited for.
	HoldVerifier(ctx context.Context, memberID uuid.UUID, passwordHash string) error
}

// Session is a signed-in device. Only the hash of its secret value is kept.
type Session struct {
	TokenHash   []byte
	MemberID    uuid.UUID
	HouseholdID uuid.UUID
	// DeviceID is the device the session belongs to; uuid.Nil for none.
	DeviceID   uuid.UUID
	CreatedAt  time.Time
	LastUsedAt time.Time
	ExpiresAt  time.Time
}

// SessionRepository stores sessions.
type SessionRepository interface {
	// Create starts a session for a member of the transaction's household
	// (household transaction; s.HouseholdID is ignored), with the start,
	// last use and end the session carries.
	Create(ctx context.Context, s Session) error
	// Get returns the session with the hash (identity transaction presenting
	// it), or ErrNotFound. An expired session, or one past its absolute end,
	// is returned: the caller decides.
	Get(ctx context.Context, tokenHash []byte) (Session, error)
	// Find returns a session of the transaction's household by its hash,
	// with the device it belongs to (household transaction); ErrNotFound when
	// it is gone.
	Find(ctx context.Context, tokenHash []byte) (Session, error)
	// Touch pushes back the end of the session with the hash (identity
	// transaction presenting it); ErrNotFound when it is gone. The end
	// written is expiresAt or maxLife after the session's start, whichever
	// is earlier: the database itself keeps a renewal inside the absolute
	// end, whatever the caller passes.
	Touch(ctx context.Context, tokenHash []byte, lastUsedAt, expiresAt time.Time, maxLife time.Duration) error
	// EndAllOf deletes every session of the member, whether it has a device
	// or not, and says which (household transaction).
	EndAllOf(ctx context.Context, memberID uuid.UUID) ([]EndedSession, error)
	// Delete deletes the session with the hash (identity transaction
	// presenting it), and reports whether there was one.
	Delete(ctx context.Context, tokenHash []byte) (bool, error)
	// End deletes the session with the hash if it belongs to the
	// transaction's household (household transaction), and reports whether
	// there was one: a device signs out.
	End(ctx context.Context, tokenHash []byte) (bool, error)
	// DeleteExpired deletes the sessions that have ended by the database's
	// clock (identity transaction), without seeing any, and says how many.
	// It passes over, without waiting, any that another transaction holds;
	// a later call deletes those still there. It takes no time: nothing the
	// caller passes can make it delete a live session.
	DeleteExpired(ctx context.Context) (int64, error)
}

// Throttle counts the wrong sign-in tries of one key (an email with a
// network address, a network address, a wider network, or an email; hashed).
type Throttle struct {
	Key           []byte
	Failures      int
	Level         int
	BlockedUntil  *time.Time
	LastFailureAt *time.Time
	// CountingSince is when the current count of Failures started.
	CountingSince *time.Time
	// Protected marks the row of a member's email: eviction never takes it,
	// only the sweep removes it once stale (service/ceiling.go). It counts against the ceiling like any other.
	Protected bool
}

// ThrottleRepository stores sign-in throttles (identity transaction).
type ThrottleRepository interface {
	// Peek returns the throttles that exist among keys, in no order and
	// without locking them, so a paused try can be refused before anything is
	// locked or written.
	Peek(ctx context.Context, keys [][]byte) ([]Throttle, error)
	// Lock returns the key's throttle, locked until the transaction ends, or
	// ErrNotFound when the key has none.
	Lock(ctx context.Context, key []byte) (Throttle, error)
	// Create gives a key without a throttle a fresh one, created and locked
	// in one step, which disappears with the transaction if it rolls back. If
	// a try running alongside created it first, Create takes that one, locked.
	// created reports whether this call made the row, which is protected as
	// given (a row that was there keeps its own).
	Create(ctx context.Context, key []byte, protected bool) (t Throttle, created bool, err error)
	// Save writes the throttle, its Protected included.
	Save(ctx context.Context, t Throttle, at time.Time) error
	// Count returns how many throttles are stored, protected or not.
	Count(ctx context.Context) (int64, error)
	// Evict removes at most limit unprotected throttles, never one of keep,
	// to make room, and says how many it removed. The ones not paused in
	// their current state go first, the least recently touched first; only
	// when they are not enough, the ones that did pause: a pause that has
	// lapsed, then the live ones, the pause that ends soonest first. It
	// passes over any a transaction holds locked and waits for none, so it
	// cannot deadlock with a sign-in; it is meant to commit before the
	// request that needs the room takes any lock of its own.
	//
	// It runs under a short statement timeout of its own (a local setting of
	// its transaction): an eviction that has become slow, as it does when dead
	// index entries pile up behind an old snapshot, returns an error rather
	// than hang.
	Evict(ctx context.Context, keep [][]byte, limit int) (int64, error)
	// DeleteStale removes at most limit throttles untouched since before and
	// not paused at now, passing over any a transaction holds locked.
	DeleteStale(ctx context.Context, before, now time.Time, limit int) (int64, error)
}

// RateWindow is the state of a fixed-window counter after a hit.
type RateWindow struct {
	Start time.Time
	Hits  int
	// Created reports that the hit made the key's row.
	Created bool
}

// KeyedWindow is a counter's window and count, with its key.
type KeyedWindow struct {
	Key   []byte
	Start time.Time
	Hits  int
}

// RateLimitRepository stores fixed-window request counters (identity
// transaction).
type RateLimitRepository interface {
	// Hit counts one request for key in the window that started within
	// window of now (a new one when that is over) and returns it. A row it
	// creates belongs to namespace, the flow the counter serves, is
	// protected as given (eviction takes a protected row only once its window
	// is over; it counts against the ceiling all the same; service/ceiling.go),
	// and ends when the window does; a window that restarts ends window after now. A row that exists
	// keeps its namespace and its protection.
	Hit(ctx context.Context, key []byte, namespace string, protected bool, now time.Time, window time.Duration) (RateWindow, error)
	// HitExisting is Hit for a key that already has a row. Without one it
	// counts nothing and returns ErrNotFound.
	HitExisting(ctx context.Context, key []byte, now time.Time, window time.Duration) (RateWindow, error)
	// GiveBack takes back one hit counted for key in the window that started
	// at start. A window restarted since, or a key without a row, is left
	// alone.
	GiveBack(ctx context.Context, key []byte, start time.Time) error
	// CountByNamespace returns how many counters each namespace holds,
	// protected or not. Rows made
	// before namespaces existed are under the empty one.
	CountByNamespace(ctx context.Context) (map[string]int64, error)
	// Peek returns the counters that exist among keys, in no order and
	// without locking them.
	Peek(ctx context.Context, keys [][]byte) ([]KeyedWindow, error)
	// Evict removes at most limit counters of namespace, never one of keep,
	// to make room, and says how many it removed. The counters whose window
	// is already over at now go first, protected or not (they count
	// nothing: the next hit restarts them), the one that ended first first;
	// only if that is not enough, the unprotected live
	// ones, the one whose window started first first (not the one that ends
	// first, so that a short cooldown that just started outlives the
	// counts of an hour). A counter without an end (written by the previous
	// version) is never taken. It passes over any a transaction holds locked
	// and waits for none.
	// It runs under the same short statement timeout as the throttles'.
	Evict(ctx context.Context, namespace string, keep [][]byte, now time.Time, limit int) (int64, error)
	// EndNamespaces lists the namespaces that have a counter with an end,
	// read from the head of the index on the end.
	EndNamespaces(ctx context.Context) ([]string, error)
	// DeleteStale removes at most limit counters of one namespace that know
	// their end (HitRateLimit sets it) and whose end is not after now, the
	// one that ended first first, passing over any a transaction holds
	// locked. It reads the head of the index on the end, so a namespace with
	// nothing over costs one probe.
	DeleteStale(ctx context.Context, namespace string, now time.Time, limit int) (int64, error)
	// DeleteStaleWithoutEnd removes at most limit counters without an end
	// (written by a version before it was kept) whose window started before
	// before, passing over any a transaction holds locked. Nothing indexes
	// them, so it reads every counter older than before: run it once for
	// each start of the process.
	DeleteStaleWithoutEnd(ctx context.Context, before time.Time, limit int) (int64, error)
}
