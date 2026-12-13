package service

import (
	"context"
	"time"

	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// evictCatchUp bounds the rows an eviction takes beyond the ones the request
// needs, to bring a table that other instances pushed over the ceiling back
// towards it. The whole eviction is bounded by the keys a request has plus
// this, so one request takes at most that many rows, within the timeouts.
const evictCatchUp = 4

// roomTimeout bounds the whole of making room (the peek and the eviction,
// each its own transaction), whatever the database does. The eviction
// itself is held to a much shorter statement timeout (the store's
// evictStatementTimeout), so that a slow one fails closed quickly.
const roomTimeout = 5 * time.Second

// roomFor makes room in namespace of rate_limits for the counters among
// limits that have no row yet, protected or not, when the flow is at its
// ceiling (ceiling.go: the invariant). It returns true when the flow is
// full and room could not be made (the eviction failed, timed out or took
// too few rows): the caller then refuses every counter of the request that
// has no row yet, protected or not, as it always did, so that the request
// does the same for something that exists as for something that does not.
// An error is a count that failed, or the request's own context ended (the
// request fails closed). The peek and the eviction are their own
// transactions, committed before the caller's counting transaction takes any
// lock. Every missing counter is counted as needed, protected or not, so
// that a request for a member's email and one for an unknown email run the
// same statements and evict the same number of rows. own are counters of the same request that need no room here (the
// request counted them already, or counts them elsewhere) and are never
// evicted for it.
func (s *AccountService) roomFor(ctx context.Context, namespace string, now time.Time, limits []confirmationLimit, own ...confirmationLimit) (bool, error) {
	full, err := s.ceiling.reached(ctx, tableRateLimits, namespace, now, s.countRows(tableRateLimits))
	if err != nil || !full {
		return false, err
	}
	keys := make([][]byte, 0, len(limits)+len(own))
	for _, l := range limits {
		keys = append(keys, l.key)
	}
	for _, l := range own {
		keys = append(keys, l.key)
	}
	var found []store.KeyedWindow
	parent := ctx
	ctx, cancel := context.WithTimeout(ctx, roomTimeout)
	defer cancel()
	err = s.IdentityTx.Do(ctx, func(ctx context.Context) error {
		var err error
		found, err = s.RateLimits.Peek(ctx, keys[:len(limits)])
		return err
	})
	if err != nil {
		return s.roomFailed(parent, tableRateLimits, namespace, now, err)
	}
	byKey := make(map[string]store.KeyedWindow, len(found))
	for _, w := range found {
		byKey[string(w.Key)] = w
	}
	need := 0
	for _, l := range limits {
		w, ok := byKey[string(l.key)]
		if !ok {
			need++
			continue
		}
		if now.Before(w.Start.Add(l.window)) && w.Hits >= l.max {
			// This hit makes it refuse, and the limits after it are not
			// reached: they get no row, so they need no room.
			break
		}
	}
	if need == 0 {
		return false, nil
	}
	want := need + int(min(s.ceiling.excess(tableRateLimits, namespace), evictCatchUp))
	var removed int64
	err = s.IdentityTx.Do(ctx, func(ctx context.Context) error {
		var err error
		removed, err = s.RateLimits.Evict(ctx, namespace, keys, now, want)
		return err
	})
	if err != nil {
		return s.roomFailed(parent, tableRateLimits, namespace, now, err)
	}
	s.ceiling.removed(tableRateLimits, namespace, removed)
	if removed < int64(need) {
		s.ceiling.refused(ctx, tableRateLimits, namespace, now)
		return true, nil
	}
	return false, nil
}

// roomForThrottles is roomFor for sign_in_throttles and the keys of one
// sign-in, widest first. A try that a pause refuses needs no room, and
// is left to the counting transaction to refuse. The email's key counts as
// needed whether or not it will be protected (the email has an account),
// so that known and unknown emails do the same work.
func (s *AccountService) roomForThrottles(ctx context.Context, keys []throttleKeyed, now time.Time) (bool, error) {
	full, err := s.ceiling.reached(ctx, tableThrottles, noNamespace, now, s.countRows(tableThrottles))
	if err != nil || !full {
		return false, err
	}
	raw := make([][]byte, len(keys))
	for i, k := range keys {
		raw[i] = k.key
	}
	parent := ctx
	ctx, cancel := context.WithTimeout(ctx, roomTimeout)
	defer cancel()
	var (
		paused  time.Duration
		missing []throttleKeyed
	)
	err = s.IdentityTx.Do(ctx, func(ctx context.Context) error {
		var err error
		paused, missing, err = s.peek(ctx, keys, now)
		return err
	})
	if err != nil {
		return s.roomFailed(parent, tableThrottles, noNamespace, now, err)
	}
	if paused > 0 || len(missing) == 0 {
		return false, nil
	}
	need := len(missing)
	want := need + int(min(s.ceiling.excess(tableThrottles, noNamespace), evictCatchUp))
	var removed int64
	err = s.IdentityTx.Do(ctx, func(ctx context.Context) error {
		var err error
		removed, err = s.Throttles.Evict(ctx, raw, want)
		return err
	})
	if err != nil {
		return s.roomFailed(parent, tableThrottles, noNamespace, now, err)
	}
	s.ceiling.removed(tableThrottles, noNamespace, removed)
	if removed < int64(need) {
		s.ceiling.refused(ctx, tableThrottles, noNamespace, now)
		return true, nil
	}
	return false, nil
}

// roomFailed handles a failed attempt to make room. When the request's own
// context has ended, that is the answer (the client went away; no wait
// answer is owed). Otherwise it logs the error at Warn, at most once per
// sweep interval for each table and flow, and fails closed: the flow is
// full, room could not be made.
func (s *AccountService) roomFailed(ctx context.Context, table, namespace string, now time.Time, err error) (bool, error) {
	if ctxErr := ctx.Err(); ctxErr != nil {
		return false, ctxErr
	}
	s.ceiling.evictionFailed(ctx, table, namespace, now, err)
	return true, nil
}
