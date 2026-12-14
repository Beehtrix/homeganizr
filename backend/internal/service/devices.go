package service

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/homeganizr/homeganizr/backend/internal/afterwrite"
	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/device"
	"github.com/homeganizr/homeganizr/backend/internal/events"
	"github.com/homeganizr/homeganizr/backend/internal/lookup"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// Remembered devices (docs/product.md, "Devices"; docs/tenancy.md,
// "Remembered devices"). A device that has signed in holds a marker; a
// sign-in that presents the marker of one of the typed email's member's
// devices is counted on the device and not on the counters a stranger can
// spend (signInRemembered). Every operation that starts a session also
// makes or renews a device for the member (startSession).
const (
	// DeviceLifetime is how long a device stays remembered without being
	// used. The database's sweep deletes the devices past it (00021); until
	// then a device past it is neither matched, listed nor counted.
	DeviceLifetime = 90 * 24 * time.Hour
	// MaxDevices is how many current devices one member has: an eleventh
	// takes the place of the one used longest ago.
	MaxDevices = 10
)

// The limit on a member removing devices, kept in each instance's memory like
// the other writes of a member, far above what a hand does.
const (
	DeviceWriteRatePerMinute = 60
	DeviceWriteBurst         = 20
)

// LimitDeviceWrites is the TooManyError.Limit of a member removing devices
// too fast.
const LimitDeviceWrites = "device_writes"

// Why a request about a device is refused.
var (
	// ErrDeviceNotFound: the member has no such device. Another member's
	// device, another household's and an unknown id all get it.
	ErrDeviceNotFound = errors.New("the member has no such device")
	// ErrCurrentDevice: the device is the one making the request.
	ErrCurrentDevice = errors.New("the device is the one making the request")
)

// keySweptDevices is the log key of how many devices a sweep deleted.
const keySweptDevices = "swept_devices"

// deviceGrant is what starting a session gave the browser.
type deviceGrant struct {
	deviceID uuid.UUID
	// markers is what the browser's devices cookie holds from now on.
	markers []string
	// ended are the sessions of the devices that gave way, or of the device's
	// previous sign-in.
	ended []store.EndedSession
}

// startSession makes or renews the device of a new session and creates the
// session, in the household transaction of ctx. The caller holds the
// member's row for the count to be exact (Members.HoldExclusive), or the
// member is new in this transaction.
//
// Lock order, the one every place that ends devices and sessions together
// follows (the sweep, a reset, a member's removal, removing a device, this):
// the member's row, then the member's devices (by id when several), then their
// sessions. A sign-in, removing a device and signing out everywhere else all
// hold the member's row FOR NO KEY UPDATE, so they take turns there. The devices that give
// way are locked before their sessions are ended, and so is the device that is
// renewed. See 00021_devices.sql, "Lock order" (its note that removing a device
// holds the member FOR KEY SHARE is out of date: it holds it exclusively).
//
// With known (a device of this member that the sign-in matched), the device
// is renewed: a new marker in its row, its label as of this request, its
// count of wrong tries cleared only when the caller says so (clearTries, see
// startSessionBorn), and its previous session replaced. Without
// it, a device is made. Either way the member ends with at most MaxDevices
// current devices, this one among them: the others used longest ago go, with
// their sessions, as many as it takes, never the device signing in (a member
// may be over the limit after an upgrade, or when a session an older version
// made was given a device). replaced is the presented marker that known had.
func (s *AccountService) startSession(ctx context.Context, memberID uuid.UUID, sessionHash []byte, now time.Time, known *store.Device) (deviceGrant, error) {
	return s.startSessionBorn(ctx, memberID, sessionHash, now, now, known, true)
}

// startSessionBorn is startSession for a session that carries the start of
// another, born: its absolute end (SessionMaxLife) is counted from there, so
// that replacing a session without a password never lengthens a sign-in.
// Every other start is born now.
//
// The count of wrong tries of a device that is renewed (known) is cleared
// only when clearTries is true: only a start that follows a right password
// says so (startSession). A session replaced without a password
// (SignOutOthers) keeps the count and its pause as they are, so a copied
// session cannot restart the ladder by replacing itself.
func (s *AccountService) startSessionBorn(ctx context.Context, memberID uuid.UUID, sessionHash []byte, now, born time.Time, known *store.Device, clearTries bool) (deviceGrant, error) {
	req := device.From(ctx)
	session := store.Session{
		TokenHash: sessionHash, MemberID: memberID, CreatedAt: born, LastUsedAt: now, ExpiresAt: sessionEnd(born, now),
	}
	if s.Devices == nil {
		// Nothing is remembered (a service built without the repository).
		return deviceGrant{}, s.Sessions.Create(ctx, session)
	}
	marker, markerHash, err := device.NewMarker()
	if err != nil {
		return deviceGrant{}, err
	}
	browser, system := device.Classify(req.UserAgent)
	var grant deviceGrant
	// Lock first, then count: a removal of one of the member's devices that is
	// under way holds that device's row, and the count must not include a
	// device that is about to be gone, or one more would be displaced than
	// the limit asks (a browser signed out unasked). The ids come from a read
	// without locks; the count is taken again once they are held, and a
	// device removed meanwhile is no longer in it.
	after := now.Add(-DeviceLifetime)
	seen, err := s.Devices.Current(ctx, memberID, after)
	if err != nil {
		return deviceGrant{}, err
	}
	if len(seen) > 0 {
		ids := make([]uuid.UUID, 0, len(seen))
		for _, c := range seen {
			ids = append(ids, c.ID)
		}
		if err := s.Devices.Lock(ctx, ids); err != nil {
			return deviceGrant{}, err
		}
	}
	current, err := s.Devices.Current(ctx, memberID, after)
	if err != nil {
		return deviceGrant{}, err
	}
	others := make([]uuid.UUID, 0, len(current))
	for _, c := range current {
		if known == nil || c.ID != known.ID {
			others = append(others, c.ID)
		}
	}
	if over := len(others) - (MaxDevices - 1); over > 0 {
		gone := others[:over]
		if grant.ended, err = s.Devices.EndSessions(ctx, gone); err != nil {
			return deviceGrant{}, err
		}
		if err := s.Devices.Delete(ctx, gone); err != nil {
			return deviceGrant{}, err
		}
	}
	replaced := ""
	if known != nil {
		if err := s.Devices.Rotate(ctx, known.ID, markerHash, browser, system, now, clearTries); err != nil {
			return deviceGrant{}, err
		}
		previous, err := s.Devices.EndSessions(ctx, []uuid.UUID{known.ID})
		if err != nil {
			return deviceGrant{}, err
		}
		grant.ended = append(grant.ended, previous...)
		grant.deviceID = known.ID
		for _, m := range req.Markers {
			if h, ok := device.Hash(m); ok && string(h) == string(known.MarkerHash) {
				replaced = m
			}
		}
	} else {
		if grant.deviceID, err = uuid.NewV7(); err != nil {
			return deviceGrant{}, err
		}
		if err := s.Devices.Create(ctx, store.NewDevice{
			ID: grant.deviceID, MemberID: memberID, MarkerHash: markerHash, Browser: browser, System: system, At: now,
		}); err != nil {
			return deviceGrant{}, err
		}
	}
	session.DeviceID = grant.deviceID
	if err := s.Sessions.Create(ctx, session); err != nil {
		return deviceGrant{}, err
	}
	live, err := s.liveMarkers(ctx, req.Markers, replaced, now)
	if err != nil {
		return deviceGrant{}, err
	}
	grant.markers = device.Next(req.Markers, replaced, marker, live)
	return grant, nil
}

// liveMarkers tells which of the presented markers (all but replaced) belong
// to a current device of the household, so that a marker that belongs to
// nothing here is the one to give way when the cookie is full (device.Next).
// It looks only when the cookie would be over its limit: the answer for a
// request that carries few markers is what it was without the look. A marker
// of another household is not seen and counts as belonging to nothing: the
// rule cannot tell it from a dead one. nil means not looked at.
func (s *AccountService) liveMarkers(ctx context.Context, presented []string, replaced string, now time.Time) (map[string]bool, error) {
	var hashes [][]byte
	byHash := map[string]string{}
	for _, m := range presented {
		if h, ok := device.Hash(m); ok && m != replaced {
			hashes = append(hashes, h)
			byHash[string(h)] = m
		}
	}
	if len(hashes)+1 <= device.MaxMarkers {
		return nil, nil
	}
	found, err := s.Devices.LiveMarkers(ctx, hashes, now.Add(-DeviceLifetime))
	if err != nil {
		return nil, err
	}
	live := make(map[string]bool, len(found))
	for _, h := range found {
		live[byHash[string(h)]] = true
	}
	return live, nil
}

// sessionStarted tells what a committed session start changed: the windows of
// the sessions that gave way go to sign-in, and the member's screens read
// their devices again, and the answer sets the devices cookie.
func (s *AccountService) sessionStarted(ctx context.Context, householdID, memberID uuid.UUID, grant deviceGrant) {
	if s.Devices == nil {
		return
	}
	device.Set(ctx, grant.markers)
	for _, e := range grant.ended {
		s.publish(ctx, events.ToSession(householdID, e.MemberID, e.TokenHash), events.Message{Type: events.TypeSessionEnded})
	}
	s.publish(ctx, events.ToMember(householdID, memberID), events.Message{Type: events.TypeDevicesChanged})
}

// deviceRule is the ladder of a device's wrong tries: that of the email and
// address pair (5 wrong tries, then pauses of 1, 2, 4, 8 and 15 minutes).
var deviceRule = throttleRule{threshold: PairThreshold}

// signInRemembered is the sign-in of a browser that presents device markers,
// when one of them is a current device of the member who has the typed email
// (docs/tenancy.md, "Remembered devices"). handled is false when none is: the
// request is then an ordinary one, and nothing has been written. The lookup
// joins on the typed email, so it finds a row or nothing, whether the email
// has an account or not: a marker is no way to ask.
//
// It reads and writes no row of the sign-in counters. The device's own count
// is kept on its row: a try is counted before the password is hashed, under
// the row's lock, so tries sent together cannot exceed the ladder, and a try
// during a pause is refused without being checked. Hashing is admitted
// outside the caps on addresses and on the waiting room (Passwords.
// AdmitRemembered). On success the device's count is cleared in the
// transaction that renews it.
func (s *AccountService) signInRemembered(ctx context.Context, email, password string, now time.Time) (out SignedIn, handled bool, err error) {
	if s.Devices == nil {
		return SignedIn{}, false, nil
	}
	hashes := device.Hashes(device.From(ctx).Markers)
	if len(hashes) == 0 {
		return SignedIn{}, false, nil
	}
	var (
		dev           store.Device
		cred          store.Credential
		found         bool
		retry         time.Duration
		before, after store.Throttle
	)
	err = s.IdentityTx.Do(lookup.WithDeviceMarkers(lookup.WithEmail(ctx, email), hashes), func(ctx context.Context) error {
		found = false // a retried transaction starts afresh
		d, err := s.Devices.FindForSignIn(ctx, email, now.Add(-DeviceLifetime))
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		c, err := s.Credentials.FindByEmail(ctx, email)
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		found = true
		if wait := pausedFor(d.Tries, now); wait > 0 {
			retry = wait
			return errPaused
		}
		t := countTry(d.Tries, now, deviceRule)
		if wait := pausedFor(t, now); wait > 0 {
			observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "sign-in tries paused",
				slog.String(keyLimit, throttleDevice), slog.String(observability.KeyDeviceID, d.ID.String()), observability.Millis(keyPauseMS, wait))
		}
		if err := s.Devices.SaveTries(ctx, d.ID, t); err != nil {
			return err
		}
		dev, cred, before, after = d, c, d.Tries, t
		return nil
	})
	switch {
	case errors.Is(err, errPaused):
		return SignedIn{}, true, &TooManyError{Limit: LimitSignIn, RetryAfter: retry}
	case err != nil:
		return SignedIn{}, true, err
	case !found:
		return SignedIn{}, false, nil
	}

	// One try in flight per device on this instance, and no other cap of the
	// hashing queue; it still waits for its turn to hash. A try the queue
	// refuses never reaches the password check: it is given back.
	release, err := s.Passwords.AdmitRemembered(dev.ID.String())
	if err != nil {
		if n := s.hashingWarn.note(hashingDevice, s.now()); n > 0 {
			observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "password hashing refused: a remembered device already has a try",
				slog.String(keyLimit, hashingDevice), slog.Int(keyRefused, n))
		}
		if gerr := s.settleDeviceBounded(ctx, hashes, dev.ID, before, after, now, false); gerr != nil {
			return SignedIn{}, true, gerr
		}
		return SignedIn{}, true, &TooManyError{Limit: LimitSignIn, RetryAfter: hashingRetryAfter}
	}
	ok, err := s.Passwords.Verify(ctx, password, cred.PasswordHash)
	release()
	if err != nil {
		// The password was never compared (a wait for a hashing slot that
		// timed out): the try is given back, as a refusal by the queue's is.
		s.giveBackDeviceUnchecked(ctx, cred, hashes, dev.ID, before, after, now)
		return SignedIn{}, true, err
	}
	if !ok {
		return SignedIn{}, true, ErrInvalidCredentials
	}

	token, tokenHash, err := newSessionToken()
	if err != nil {
		return SignedIn{}, true, err
	}
	ctx = auth.With(ctx, auth.Identity{MemberID: cred.MemberID, HouseholdID: cred.HouseholdID, SessionKey: tokenHash})
	var (
		me    Me
		grant deviceGrant
	)
	err = s.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		// As an ordinary sign-in: refused as for a wrong password when the
		// member was removed, or the password changed, since it was checked.
		if err := s.Members.HoldExclusive(ctx, cred.MemberID); errors.Is(err, store.ErrNotFound) {
			return ErrInvalidCredentials
		} else if err != nil {
			return err
		}
		if err := s.Credentials.HoldVerifier(ctx, cred.MemberID, cred.PasswordHash); errors.Is(err, store.ErrNotFound) {
			return ErrInvalidCredentials
		} else if err != nil {
			return err
		}
		grant, err = s.startSession(ctx, cred.MemberID, tokenHash, now, &dev)
		if errors.Is(err, store.ErrNotFound) {
			// The device was removed or forgotten since: a reset or a removal.
			return ErrInvalidCredentials
		}
		if err != nil {
			return err
		}
		me, err = s.load(ctx, cred.MemberID)
		return err
	})
	if err != nil {
		// As for the pair: refused here as for a wrong password, the try stays
		// counted; any other failure says nothing against the password, and
		// the device's count starts again.
		if !errors.Is(err, ErrInvalidCredentials) {
			s.settleDeviceRight(ctx, cred, hashes, dev.ID, before, after, now)
		}
		return SignedIn{}, true, err
	}
	s.sessionStarted(ctx, cred.HouseholdID, cred.MemberID, grant)
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "member signed in",
		slog.String(observability.KeyHouseholdID, cred.HouseholdID.String()), slog.String(observability.KeyMemberID, cred.MemberID.String()),
		slog.String(observability.KeyDeviceID, grant.deviceID.String()))
	return SignedIn{Me: me, Token: token}, true, nil
}

// throttleDevice names the device's count in the log (sign-in tries paused).
const throttleDevice = "device"

// hashingDevice names the bound of the hashing queue a remembered device
// meets (log only).
const hashingDevice = "hashing_per_device"

// settleDeviceRight starts the device's count again after a try whose
// password was right but whose sign-in failed for another reason, and logs
// the failure at Warn (the try then stays counted) without failing anything.
func (s *AccountService) settleDeviceRight(ctx context.Context, cred store.Credential, hashes [][]byte, id uuid.UUID, before, after store.Throttle, now time.Time) {
	if err := s.settleDeviceBounded(ctx, hashes, id, before, after, now, true); err != nil {
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "sign-in try not given back",
			slog.String(observability.KeyHouseholdID, cred.HouseholdID.String()), slog.String(observability.KeyMemberID, cred.MemberID.String()),
			slog.String(observability.KeyDeviceID, id.String()), observability.Err(err))
	}
}

// giveBackDeviceUnchecked gives back the try counted on a device when the
// password check ended in an error, so that the password was never compared.
// It runs even when the request's context is done; a failure is logged at
// Warn (the try then stays counted) and fails nothing.
func (s *AccountService) giveBackDeviceUnchecked(ctx context.Context, cred store.Credential, hashes [][]byte, id uuid.UUID, before, after store.Throttle, now time.Time) {
	if err := s.settleDeviceBounded(ctx, hashes, id, before, after, now, false); err != nil {
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "sign-in try not given back",
			slog.String(observability.KeyHouseholdID, cred.HouseholdID.String()), slog.String(observability.KeyMemberID, cred.MemberID.String()),
			slog.String(observability.KeyDeviceID, id.String()), observability.Err(err))
	}
}

// settleDeviceBounded is settleDevice that runs even when the client has gone
// away, within settleTimeout: a try counted and never checked must not stay
// counted because the request was cancelled.
func (s *AccountService) settleDeviceBounded(ctx context.Context, hashes [][]byte, id uuid.UUID, before, after store.Throttle, now time.Time, right bool) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), settleTimeout)
	defer cancel()
	return s.settleDevice(ctx, hashes, id, before, after, now, right)
}

// settleDevice gives back a try counted on a device: the count starts again
// when the password was right, and the try alone is taken back when it never
// reached the password check. A device that is gone, or whose marker has been
// replaced since, has nothing to give back.
func (s *AccountService) settleDevice(ctx context.Context, hashes [][]byte, id uuid.UUID, before, after store.Throttle, now time.Time, right bool) error {
	return s.IdentityTx.Do(lookup.WithDeviceMarkers(ctx, hashes), func(ctx context.Context) error {
		d, err := s.Devices.LockPresented(ctx, id)
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		t := giveBack(d.Tries, before, after)
		if right {
			t = forgetTries(d.Tries)
		}
		err = s.Devices.SaveTries(ctx, id, t)
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		return err
	})
}

// DeviceService lists a member's devices and lets them remove one.
type DeviceService struct {
	accounts *AccountService
	limiter  *MemberLimiter
}

// NewDeviceService returns the service. limiter limits a member's removals;
// nil for none.
func NewDeviceService(accounts *AccountService, limiter *MemberLimiter) *DeviceService {
	return &DeviceService{accounts: accounts, limiter: limiter}
}

// DeviceView is a device as its member sees it. Nothing about tries or
// pauses.
type DeviceView struct {
	ID              uuid.UUID
	Browser, System string
	Current         bool
	SignedIn        bool
	LastUsedAt      time.Time
}

// List returns the signed-in member's own devices: this one first, then the
// others, the most recently used first. Every current device is listed, none
// is hidden: a member has MaxDevices or fewer, except after an upgrade or
// when a session an older version made was given a device, until their next
// sign-in ends the extra ones. Nobody sees another member's devices.
func (s *DeviceService) List(ctx context.Context) ([]DeviceView, error) {
	id, ok := auth.From(ctx)
	if !ok {
		return nil, errNotSignedIn
	}
	a := s.accounts
	now := a.now()
	var (
		rows    []store.DeviceListing
		current uuid.UUID
	)
	err := a.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		var err error
		if current, err = a.Devices.OfSession(ctx, id.SessionKey); err != nil && !errors.Is(err, store.ErrNotFound) {
			return err
		}
		rows, err = a.Devices.ListForMember(ctx, id.MemberID, now, now.Add(-DeviceLifetime), now.Add(-SessionMaxLife))
		return err
	})
	if err != nil {
		return nil, err
	}
	out := make([]DeviceView, 0, len(rows))
	for _, r := range rows {
		v := DeviceView{ID: r.ID, Browser: r.Browser, System: r.System, SignedIn: r.SignedIn, LastUsedAt: r.LastUsedAt, Current: r.ID == current && current != uuid.Nil}
		if v.Current {
			out = append([]DeviceView{v}, out...)
		} else {
			out = append(out, v)
		}
	}
	return out, nil
}

// Remove forgets one of the signed-in member's devices other than the one
// making the request: the row stays, marked, with the hash of its marker
// erased, and its session ends (ErrCurrentDevice for this device,
// ErrDeviceNotFound for another member's, another household's or an unknown
// id). The windows open on that session go to sign-in, and every screen of the
// member reads their devices again.
func (s *DeviceService) Remove(ctx context.Context, deviceID uuid.UUID) error {
	id, ok := auth.From(ctx)
	if !ok {
		return errNotSignedIn
	}
	if s.limiter != nil {
		if ok, retry := s.limiter.Allow(id.MemberID); !ok {
			return &TooManyError{Limit: LimitDeviceWrites, RetryAfter: retry}
		}
	}
	a := s.accounts
	now := a.now()
	var ended []store.EndedSession
	err := a.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		// The member's row first, and exclusively, as a sign-in and signing
		// out everywhere else take it (docs/tenancy.md): what ends this
		// member's sessions then happens one after the other, so the final
		// session check of two such requests never waits crosswise.
		if err := a.Members.HoldExclusive(ctx, id.MemberID); errors.Is(err, store.ErrNotFound) {
			return auth.ErrNotSignedIn
		} else if err != nil {
			return err
		}
		current, err := a.Devices.OfSession(ctx, id.SessionKey)
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return err
		}
		if err == nil && current == deviceID {
			return ErrCurrentDevice
		}
		if err := a.Devices.Remove(ctx, id.MemberID, deviceID, id.MemberID, now, now.Add(-DeviceLifetime)); errors.Is(err, store.ErrNotFound) {
			return ErrDeviceNotFound
		} else if err != nil {
			return err
		}
		ended, err = a.Devices.EndSessions(ctx, []uuid.UUID{deviceID})
		return err
	})
	if err != nil {
		return err
	}
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "device removed",
		slog.String(observability.KeyMemberID, id.MemberID.String()), slog.String(observability.KeyDeviceID, deviceID.String()))
	for _, e := range ended {
		a.publish(ctx, events.ToSession(id.HouseholdID, e.MemberID, e.TokenHash), events.Message{Type: events.TypeSessionEnded})
	}
	a.publish(ctx, events.ToMember(id.HouseholdID, id.MemberID), events.Message{Type: events.TypeDevicesChanged})
	return nil
}

// SignedOutOthers is what signing out everywhere else gave the asking
// browser: the value of its new session, and how long the session lasts, for
// the age of the cookie that carries it.
type SignedOutOthers struct {
	Token     string
	Remaining time.Duration
}

// SignOutOthers signs the member out everywhere but on the device making the
// request, and forgets those devices (docs/tenancy.md, "Signing out
// everywhere else"), in one transaction in the lock order of "Remembered
// devices": the member's row, then their devices, then their sessions.
//
//   - Every session of the member ends, selected by member, so one that has
//     no device (an older version made it during a rolling deploy) ends too.
//   - Every device of the member but this one is marked removed, its marker's
//     hash erased, in one statement.
//   - This device gets a new session and a new marker, as a sign-in from a
//     remembered device does, but the new session takes the start of the one
//     it replaces: the absolute end of a sign-in does not move, so a stolen
//     session cannot buy time by asking. A session with no device is given
//     one.
//
// The member's row is held exclusively, as a sign-in does, so that a sign-in
// of the same member on another browser either commits first and is ended
// here, or waits and starts after; none that began before this commit
// survives it. ErrNotSignedIn (auth) when the session was ended meanwhile.
// Once committed, every window on an ended session, the asking one's old one
// included, is sent session.ended after the answer has been written
// (afterwrite), and the member's screens read their devices again.
func (s *DeviceService) SignOutOthers(ctx context.Context) (SignedOutOthers, error) {
	id, ok := auth.From(ctx)
	if !ok || id.SessionKey == nil {
		return SignedOutOthers{}, errNotSignedIn
	}
	if s.limiter != nil {
		if ok, retry := s.limiter.Allow(id.MemberID); !ok {
			return SignedOutOthers{}, &TooManyError{Limit: LimitDeviceWrites, RetryAfter: retry}
		}
	}
	a := s.accounts
	now := a.now()
	token, tokenHash, err := newSessionToken()
	if err != nil {
		return SignedOutOthers{}, err
	}
	var (
		grant     deviceGrant
		ended     []store.EndedSession
		remaining time.Duration
	)
	// The session making the request is ended and replaced here, and found
	// ended by someone else below: this work is its own check, so it is not
	// held to the session being on at its end (it no longer is).
	err = a.HouseholdTx.Do(auth.WithoutSessionGuard(ctx), func(ctx context.Context) error {
		grant, ended, remaining = deviceGrant{}, nil, 0 // a retried transaction starts afresh
		if err := a.Members.HoldExclusive(ctx, id.MemberID); errors.Is(err, store.ErrNotFound) {
			return auth.ErrNotSignedIn
		} else if err != nil {
			return err
		}
		asking, err := a.Sessions.Find(ctx, id.SessionKey)
		if errors.Is(err, store.ErrNotFound) {
			return auth.ErrNotSignedIn
		} else if err != nil {
			return err
		}
		if asking.MemberID != id.MemberID || sessionOver(asking.CreatedAt, asking.ExpiresAt, now) {
			return auth.ErrNotSignedIn
		}
		var (
			known *store.Device
			keep  uuid.UUID
		)
		if asking.DeviceID != uuid.Nil {
			d, err := a.Devices.Get(ctx, asking.DeviceID)
			switch {
			case err == nil:
				known, keep = &d, d.ID
			case !errors.Is(err, store.ErrNotFound):
				return err
			}
		}
		// Takes every device of the member, the asking one included, FOR UPDATE
		// before any session is deleted below (sign_out_other_devices): the
		// password check holds that device and then waits on this session, so
		// the device must be taken first. The rotation in startSessionBorn finds
		// its row already held.
		if err := a.Devices.SignOutOthers(ctx, id.MemberID, keep, now); errors.Is(err, store.ErrNotFound) {
			return auth.ErrNotSignedIn
		} else if err != nil {
			return err
		}
		if ended, err = a.Sessions.EndAllOf(ctx, id.MemberID); err != nil {
			return err
		}
		// The session making the request was ended by someone else since it
		// was identified (signed out, its device removed): nothing is left to
		// sign in again, and nothing is changed.
		if !slices.ContainsFunc(ended, func(e store.EndedSession) bool { return bytes.Equal(e.TokenHash, id.SessionKey) }) {
			return auth.ErrNotSignedIn
		}
		if grant, err = a.startSessionBorn(ctx, id.MemberID, tokenHash, now, asking.CreatedAt, known, false); errors.Is(err, store.ErrNotFound) {
			return auth.ErrNotSignedIn
		} else if err != nil {
			return err
		}
		remaining = sessionEnd(asking.CreatedAt, now).Sub(now)
		return nil
	})
	if err != nil {
		return SignedOutOthers{}, err
	}
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "member signed out everywhere else",
		slog.String(observability.KeyMemberID, id.MemberID.String()), slog.String(observability.KeyDeviceID, grant.deviceID.String()),
		slog.Int(observability.KeyCount, len(ended)))
	// The devices cookie of the answer; the windows are told once it is written.
	device.Set(ctx, grant.markers)
	afterwrite.Do(ctx, func() {
		for _, e := range ended {
			a.publish(ctx, events.ToSession(id.HouseholdID, e.MemberID, e.TokenHash), events.Message{Type: events.TypeSessionEnded})
		}
		a.publish(ctx, events.ToMember(id.HouseholdID, id.MemberID), events.Message{Type: events.TypeDevicesChanged})
	})
	return SignedOutOthers{Token: token, Remaining: remaining}, nil
}
