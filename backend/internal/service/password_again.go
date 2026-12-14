package service

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// ErrWrongPassword: the password given again is not the signed-in member's.
// The request creates and sends nothing, and the member stays signed in.
var ErrWrongPassword = errors.New("the password is not the signed-in member's")

// errNoDevices: the service was built without the devices repository, which
// is where a password try is counted. The password is then not checked at
// all: unlimited tries are never an option, so this is a refusal that
// answers as a server error and says so in the log.
var errNoDevices = errors.New("the password cannot be asked again: the service was built without the devices repository")

// ConfirmPassword asks the signed-in member for their own current password
// again (docs/product.md, "Devices", "The password, asked again"). Two
// operations ask for it, because each opens a way into the household that
// outlasts the session: creating an agent token and inviting a member. It
// returns nil for the right password, ErrWrongPassword for another one, and a
// *TooManyError while the device waits.
//
// Wrong tries are counted on the device row of the session making the
// request, with the ladder (deviceRule) and the counters of that device's
// wrong tries at sign-in, so the two share one count in both directions: five
// in a row and it waits 1 minute, then 2, 4, 8 and at most 15; a right password
// here or at sign-in, or an hour without a wrong try, starts again. As at
// sign-in (signInRemembered), a try is counted before the password is hashed
// and under the row's lock, so tries sent together cannot exceed the ladder;
// one made during a pause is refused without being hashed; hashing is
// admitted through the same queue (Passwords.AdmitRemembered); and a try
// that the queue refused before the check is given back (one whose hashing
// then fails, a timeout in the queue, stays counted, as at sign-in). Only a
// right password clears the count: replacing a session without one
// (SignOutOthers) keeps it. The service must have the devices repository: a
// service built without it refuses (errNoDevices), it never checks a
// password with no count of tries. The work is bookkeeping
// about the password, not an effect for the member, so what settles a try
// is not held to the session being on; the counting is (it is a write of
// the request's own transaction: a session that ended counts nothing).
//
// A session that has no device (an older version made it during a rolling
// deploy, and renewal has not given it one yet) is given one first, as
// renewal does, so that its tries are counted and never free.
//
// Nothing about the count is returned or logged beyond what sign-in logs
// (the device's id when a pause starts), and never the password. The caller
// runs it before any effect of its own and before the transaction whose
// final check covers the whole operation.
func (s *AccountService) ConfirmPassword(ctx context.Context, password string) error {
	id, ok := auth.From(ctx)
	if !ok || id.SessionKey == nil {
		return errNotSignedIn
	}
	if s.Devices == nil {
		return errNoDevices // never check a password with no count of tries
	}
	now := s.now()
	var (
		dev           store.Device
		cred          store.Credential
		retry         time.Duration
		before, after store.Throttle
	)
	err := s.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		retry = 0 // a retried transaction starts afresh
		c, err := s.Credentials.GetByMember(ctx, id.MemberID)
		if errors.Is(err, store.ErrNotFound) {
			return auth.ErrNotSignedIn // removed while this request was on its way
		}
		if err != nil {
			return err
		}
		cred = c
		deviceID, err := s.deviceOfSession(ctx, id.SessionKey, now)
		if err != nil {
			return err
		}
		d, err := s.Devices.LockOwn(ctx, id.MemberID, deviceID)
		if errors.Is(err, store.ErrNotFound) {
			return auth.ErrNotSignedIn // the device was removed: so was the session
		}
		if err != nil {
			return err
		}
		if wait := pausedFor(d.Tries, now); wait > 0 {
			retry = wait
			return errPaused
		}
		t := countTry(d.Tries, now, deviceRule)
		if wait := pausedFor(t, now); wait > 0 {
			observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "sign-in tries paused",
				slog.String(keyLimit, throttleDevice), slog.String(observability.KeyDeviceID, d.ID.String()), observability.Millis(keyPauseMS, wait))
		}
		if err := s.Devices.SaveOwnTries(ctx, id.MemberID, d.ID, t); err != nil {
			return err
		}
		dev, before, after = d, d.Tries, t
		return nil
	})
	switch {
	case errors.Is(err, errPaused):
		return &TooManyError{Limit: LimitSignIn, RetryAfter: retry}
	case err != nil:
		return err
	}

	// One try in flight per device on this instance, and no other cap of the
	// hashing queue; a try the queue refuses never reaches the check, so it is
	// given back.
	release, err := s.Passwords.AdmitRemembered(dev.ID.String())
	if err != nil {
		if n := s.hashingWarn.note(hashingDevice, s.now()); n > 0 {
			observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "password hashing refused: a remembered device already has a try",
				slog.String(keyLimit, hashingDevice), slog.Int(keyRefused, n))
		}
		if gerr := s.settleOwnDevice(ctx, id.MemberID, dev.ID, before, after, false); gerr != nil {
			return gerr
		}
		return &TooManyError{Limit: LimitSignIn, RetryAfter: hashingRetryAfter}
	}
	okPassword, err := s.Passwords.Verify(ctx, password, cred.PasswordHash)
	release()
	if err != nil {
		// The password was never compared (a wait for a hashing slot that
		// timed out): the try is given back, as a refusal by the queue's is.
		// A failure is logged and the try stays counted.
		if gerr := s.settleOwnDevice(ctx, id.MemberID, dev.ID, before, after, false); gerr != nil {
			observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "password try not given back",
				slog.String(observability.KeyMemberID, id.MemberID.String()), slog.String(observability.KeyDeviceID, dev.ID.String()), observability.Err(gerr))
		}
		return err
	}
	if !okPassword {
		return ErrWrongPassword
	}
	// A right password starts the device's count again, as it does at sign-in.
	// It runs even when the client has gone away; a failure is logged and
	// fails nothing (the count then simply stays).
	if err := s.settleOwnDevice(ctx, id.MemberID, dev.ID, before, after, true); err != nil {
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "password try not given back",
			slog.String(observability.KeyMemberID, id.MemberID.String()), slog.String(observability.KeyDeviceID, dev.ID.String()), observability.Err(err))
	}
	return nil
}

// deviceOfSession returns the device a session belongs to, in the household
// transaction of ctx, giving the session one when it has none (the way
// identify does at renewal). auth.ErrNotSignedIn when the session is gone.
func (s *AccountService) deviceOfSession(ctx context.Context, tokenHash []byte, now time.Time) (uuid.UUID, error) {
	for range 2 { // the second look: another request gave it one first
		deviceID, err := s.Devices.OfSession(ctx, tokenHash)
		if err == nil {
			return deviceID, nil
		}
		if !errors.Is(err, store.ErrNotFound) {
			return uuid.Nil, err
		}
		newID, err := uuid.NewV7()
		if err != nil {
			return uuid.Nil, err
		}
		if _, err := s.Devices.AdoptSession(ctx, tokenHash, newID, now); err != nil {
			return uuid.Nil, err
		}
	}
	return uuid.Nil, auth.ErrNotSignedIn
}

// settleOwnDevice gives back a try counted on a device (the count starts again
// when the password was right, the try alone is taken back when it never
// reached the check), within settleTimeout and even when the client has gone
// away. A device that is gone has nothing to give back.
func (s *AccountService) settleOwnDevice(ctx context.Context, memberID, id uuid.UUID, before, after store.Throttle, right bool) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), settleTimeout)
	defer cancel()
	return s.HouseholdTx.Do(auth.WithoutSessionGuard(ctx), func(ctx context.Context) error {
		d, err := s.Devices.LockOwn(ctx, memberID, id)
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
		err = s.Devices.SaveOwnTries(ctx, memberID, id, t)
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		return err
	})
}
