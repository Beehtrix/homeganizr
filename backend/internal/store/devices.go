package store

import (
	"context"
	"time"

	"github.com/google/uuid"
)

// Device is a browser that has signed in for a member and is remembered
// (docs/tenancy.md, "Remembered devices"). What makes it remembered, the
// marker the browser keeps, is stored only as a hash and is never read back.
type Device struct {
	ID          uuid.UUID
	HouseholdID uuid.UUID
	MemberID    uuid.UUID
	// MarkerHash is the hash of the marker the device holds, as a sign-in
	// reads it to tell which of the presented markers it matched.
	MarkerHash []byte
	// Browser and System are closed lists of families ("firefox", "mac", ...,
	// "other"), worked out at each sign-in.
	Browser, System string
	LastUsedAt      time.Time
	// Tries is the device's own count of wrong tries, with the ladder of the
	// sign-in counters. Its Key and Protected are unused.
	Tries Throttle
}

// NewDevice is a device to create for a member of the transaction's
// household.
type NewDevice struct {
	ID              uuid.UUID
	MemberID        uuid.UUID
	MarkerHash      []byte
	Browser, System string
	At              time.Time
}

// DeviceRef is a device of a member, for the count that caps them.
type DeviceRef struct {
	ID         uuid.UUID
	LastUsedAt time.Time
}

// DeviceListing is a device as its member lists it.
type DeviceListing struct {
	ID              uuid.UUID
	Browser, System string
	LastUsedAt      time.Time
	// SignedIn: the device has a session that is still on.
	SignedIn bool
}

// EndedSession is a session that ended with its device.
type EndedSession struct {
	TokenHash []byte
	MemberID  uuid.UUID
}

// DeviceRepository stores remembered devices. Each method says which
// transaction it works in and fails in any other, as the identity
// repositories do (identity.go).
type DeviceRepository interface {
	// FindForSignIn returns the current device, among the marker hashes the
	// context presents (lookup.WithDeviceMarkers), of the member who has the
	// normalised email, locked until the transaction ends (identity
	// transaction presenting that email and those hashes); ErrNotFound when
	// there is none: no marker, an unknown or forgotten one, one of another
	// member, an email with no account, a device last used before after.
	FindForSignIn(ctx context.Context, email string, after time.Time) (Device, error)
	// LockPresented returns one of the presented devices, by id, locked until
	// the transaction ends (identity transaction presenting its hash);
	// ErrNotFound when it is gone or its marker has been replaced.
	LockPresented(ctx context.Context, id uuid.UUID) (Device, error)
	// SaveTries writes the device's count of wrong tries, which is all an
	// identity transaction may change of it; ErrNotFound when no presented
	// device has that id.
	SaveTries(ctx context.Context, id uuid.UUID, t Throttle) error
	// LockOwn returns a current device of the member, in the transaction's
	// household, by id, locked until the transaction ends, so that tries at
	// the member's password made from a session (not a sign-in) are counted
	// one after the other (household transaction); ErrNotFound when it is
	// gone, removed or another member's.
	LockOwn(ctx context.Context, memberID, id uuid.UUID) (Device, error)
	// SaveOwnTries writes the count of wrong tries of a current device of the
	// member (household transaction); ErrNotFound when it is gone, removed or
	// another member's.
	SaveOwnTries(ctx context.Context, memberID, id uuid.UUID, t Throttle) error
	// Create makes a device for a member of the transaction's household
	// (household transaction).
	Create(ctx context.Context, d NewDevice) error
	// Rotate gives the device a new marker hash and label, writes its last
	// use (household transaction); ErrNotFound when the device is not a
	// current one of the household. Its count of wrong tries and its pause
	// are cleared only when clearTries is true, which only a sign-in whose
	// password was right asks for: a session replaced without a password
	// keeps both.
	Rotate(ctx context.Context, id uuid.UUID, markerHash []byte, browser, system string, at time.Time, clearTries bool) error
	// Current returns the member's devices last used after after, the one
	// used longest ago first (household transaction).
	Current(ctx context.Context, memberID uuid.UUID, after time.Time) ([]DeviceRef, error)
	// Lock holds the current devices among ids, in id order, until the
	// transaction ends (household transaction). Whatever ends devices and
	// their sessions in one transaction takes the devices first, then the
	// sessions: see 00021_devices.sql, "Lock order".
	Lock(ctx context.Context, ids []uuid.UUID) error
	// LiveMarkers returns, of the marker hashes, those that belong to a
	// device of the transaction's household last used after after
	// (household transaction). It says nothing of which member's.
	LiveMarkers(ctx context.Context, hashes [][]byte, after time.Time) ([][]byte, error)
	// AdoptSession gives the session with the hash, when it has no device,
	// a new device with no marker, with the id given (household
	// transaction); false when the session has one, or is gone.
	AdoptSession(ctx context.Context, tokenHash []byte, deviceID uuid.UUID, at time.Time) (bool, error)
	// Delete deletes devices of the transaction's household outright, for
	// housekeeping (household transaction). Their sessions go with them.
	Delete(ctx context.Context, ids []uuid.UUID) error
	// EndSessions deletes the sessions of the devices and says which ended
	// (household transaction).
	EndSessions(ctx context.Context, ids []uuid.UUID) ([]EndedSession, error)
	// ListForMember returns the member's devices last used after after,
	// the most recently used first, with whether each has a session that
	// is still on at now and was started after bornAfter, the absolute end
	// of a session counted back from now (household transaction).
	ListForMember(ctx context.Context, memberID uuid.UUID, now, after, bornAfter time.Time) ([]DeviceListing, error)
	// Get returns a current device of the transaction's household
	// (household transaction); ErrNotFound when it is gone or removed.
	Get(ctx context.Context, id uuid.UUID) (Device, error)
	// SignOutOthers marks every device of the member but keep removed, at
	// at, by the member, and erases their marker hashes, in one statement,
	// after taking all of the member's devices in id order (household
	// transaction). keep may be uuid.Nil: none stays. ErrNotFound when the
	// member is not a live member of the household.
	SignOutOthers(ctx context.Context, memberID, keep uuid.UUID, at time.Time) error
	// OfSession returns the device the session with the hash belongs to
	// (household transaction); ErrNotFound for a session of no device.
	OfSession(ctx context.Context, tokenHash []byte) (uuid.UUID, error)
	// Remove marks the member's own device removed, by actor, at at, and
	// erases its marker hash (household transaction); ErrNotFound when the
	// member has no such current device (last used after after).
	Remove(ctx context.Context, memberID, id, actor uuid.UUID, at, after time.Time) error
	// TouchSession writes the last use of the device the session with the
	// hash belongs to (household transaction), and says whether there was
	// one: a session may have none (AdoptSession).
	TouchSession(ctx context.Context, tokenHash []byte, at time.Time) (bool, error)
	// DeleteStale deletes the devices not used for 90 days by the database's
	// clock, at most a batch, passing over any that a transaction holds
	// (identity transaction), and says how many.
	DeleteStale(ctx context.Context) (int64, error)
}
