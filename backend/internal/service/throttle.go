package service

import (
	"crypto/sha256"
	"time"

	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// The rules for too many wrong sign-in tries (docs/product.md, "Too many
// wrong tries"). Wrong tries are counted under three keys at once, four for
// an IPv6 address:
//   - an email from one network address (the pair): PairThreshold wrong tries
//     pause that email from that address only, so a stranger's wrong tries
//     do not pause the member on their own connection;
//   - a network address, whatever the emails: AddressThreshold wrong tries;
//   - an email, from every address together: a ceiling, EmailLimit wrong
//     tries within EmailWindow (ThrottleConfig), so that guessing spread over
//     many addresses is bounded too;
//   - for an IPv6 address, its /48 network (clientaddr.NetworkKey), whatever
//     the emails: NetworkLimit wrong tries within an hour (ThrottleConfig).
//     IPv6 /64s are cheap and one site usually holds a whole /48, so without
//     it the per-address limit would multiply with every /64 an attacker
//     takes. An IPv4 address has no such tier.
//
// A key's first pause lasts FirstPause. Once a pause has ended, each further
// wrong try starts the next pause, twice as long as the one before, up to
// MaxPause. ForgetAfter without a wrong try starts a key again from zero, and
// a right password does so for its pair. An account is never locked for
// good: once the pause is over, a right password works as usual.
//
// IPv6 addresses are counted by their /64 network (clientaddr.Key), and every
// key is stored hashed.
const (
	PairThreshold    = 5
	AddressThreshold = 20
	FirstPause       = time.Minute
	MaxPause         = 15 * time.Minute
	// ForgetAfter is how long without a wrong try it takes for a key's count
	// and the length of its pauses to start again from zero. It is longer
	// than MaxPause, so the pauses can grow.
	ForgetAfter = time.Hour
)

// The default ceiling per email (sign-in.email-limit, sign-in.email-window).
const (
	DefaultEmailLimit  = 50
	DefaultEmailWindow = time.Hour
)

// DefaultNetworkLimit is the default of sign-in.network-limit: wrong tries
// from one IPv6 /48 within NetworkWindow before that /48 is paused. A campus
// or a company sharing one /48 among thousands of people makes a few wrong
// tries an hour at most (each person a typo now and then); 200 leaves them
// far below it, and holds one /48 to 200 counted tries an hour, about 800
// counter rows, where it could otherwise count 20 tries on each of its 65 536
// /64s.
const (
	DefaultNetworkLimit = 200
	NetworkWindow       = time.Hour
)

// maxLevel caps the doubling, which reaches MaxPause long before.
const maxLevel = 8

// Which key a pause is about, in the log (sign-in tries paused).
const (
	throttlePair    = "email_and_address"
	throttleAddress = "address"
	throttleEmail   = "email"
	throttleNetwork = "network"
)

// throttleRule is when a key's count starts a pause: at threshold wrong
// tries; with a window, only when they fall within it (the count starts
// again when its first try is older).
type throttleRule struct {
	threshold int
	window    time.Duration
}

// throttleKey is the key a throttle is stored under: a SHA-256 of its kind
// and values, so the table holds no email or address, and a key exists for an
// email whether or not a member has it.
func throttleKey(kind string, values ...string) []byte {
	h := sha256.New()
	h.Write([]byte("homeganizr sign-in throttle\x00" + kind))
	for _, v := range values {
		h.Write([]byte("\x00" + v))
	}
	return h.Sum(nil)
}

// pausedFor is how long t still refuses tries at now, or zero.
func pausedFor(t store.Throttle, now time.Time) time.Duration {
	if t.BlockedUntil == nil || !now.Before(*t.BlockedUntil) {
		return 0
	}
	return t.BlockedUntil.Sub(now)
}

// countTry counts one wrong try against t, which is not paused, before the
// password is checked, so that tries sent at the same moment cannot all slip
// in before the pause: the try that reaches the threshold starts it. A try
// that then turns out right is given back (giveBack, forgetTries).
func countTry(t store.Throttle, now time.Time, rule throttleRule) store.Throttle {
	if t.LastFailureAt == nil || now.Sub(*t.LastFailureAt) >= ForgetAfter {
		t.Failures, t.Level, t.BlockedUntil, t.CountingSince = 0, 0, nil, nil
	}
	if rule.window > 0 && t.Level == 0 && t.CountingSince != nil && now.Sub(*t.CountingSince) >= rule.window {
		t.Failures, t.CountingSince = 0, nil
	}
	if t.CountingSince == nil {
		since := now
		t.CountingSince = &since
	}
	t.Failures++
	at := now
	t.LastFailureAt = &at
	// A pause has come and gone since the last reset: each further wrong
	// try starts the next one. Otherwise the threshold starts the first.
	if t.Level > 0 || t.Failures >= rule.threshold {
		pause := min(FirstPause<<min(t.Level, maxLevel), MaxPause)
		until := now.Add(pause)
		t.BlockedUntil = &until
		t.Level = min(t.Level+1, maxLevel)
	}
	return t
}

// forgetTries clears a pair's throttle after a right password: the member
// knows their password from there.
func forgetTries(t store.Throttle) store.Throttle {
	t.Failures, t.Level, t.BlockedUntil, t.LastFailureAt, t.CountingSince = 0, 0, nil, nil, nil
	return t
}

// giveBack takes back the try counted for a right password on an address's
// or an email's throttle, where other people's wrong tries still count. When
// nothing has changed since that try was counted (current is still what was
// saved, after), the throttle goes back to exactly what it was before it
// (before): count, time of the last wrong try and any pause the try started.
// Otherwise other tries were counted in between, and only the count is
// lowered, never below zero, and any pause stays.
//
// The count is lowered only while the row still holds the try that is taken
// back: the count's start (CountingSince) is still the one the try saw after
// it was counted. A count that started again since (the window ended, the
// ForgetAfter quiet time passed, a right password cleared it, or the row was
// swept and made again) holds only the tries counted in its own window, and
// this try is not one of them: taking it back would remove another try's
// count and give its sender a free guess. Such a row is left as it is.
func giveBack(current, before, after store.Throttle) store.Throttle {
	if sameThrottle(current, after) {
		return before
	}
	if !sameTime(current.CountingSince, after.CountingSince) {
		return current
	}
	current.Failures = max(0, current.Failures-1)
	return current
}

func sameThrottle(a, b store.Throttle) bool {
	return a.Failures == b.Failures && a.Level == b.Level &&
		sameTime(a.BlockedUntil, b.BlockedUntil) && sameTime(a.LastFailureAt, b.LastFailureAt) &&
		sameTime(a.CountingSince, b.CountingSince)
}

// sameTime compares two instants as the database keeps them, to the
// microsecond.
func sameTime(a, b *time.Time) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return a.Truncate(time.Microsecond).Equal(b.Truncate(time.Microsecond))
}
