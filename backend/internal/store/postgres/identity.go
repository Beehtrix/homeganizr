package postgres

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/store/postgres/gen"
)

// The identity repositories take their queries from the transaction in the
// context: the identity transaction (IdentityTransactor.Do) for the lookups
// made before a household is known, and the household transaction
// (Transactor.Do) for what a household does with its own credentials and
// sessions. Each method refuses the other kind (store/identity.go).

// CredentialRepository stores credentials.
type CredentialRepository struct{}

func NewCredentialRepository() *CredentialRepository { return &CredentialRepository{} }

// credentialsEmailKey is the unique constraint on email.
const credentialsEmailKey = "credentials_email_key"

func (r *CredentialRepository) Create(ctx context.Context, c store.Credential, at time.Time) error {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	err = q.CreateCredential(ctx, gen.CreateCredentialParams{
		MemberID: c.MemberID, HouseholdID: household, Email: c.Email, PasswordHash: &c.PasswordHash, CreatedAt: at,
	})
	if uniqueViolation(err, credentialsEmailKey) {
		return store.ErrEmailInUse
	}
	return err
}

func (r *CredentialRepository) FindByEmail(ctx context.Context, email string) (store.Credential, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return store.Credential{}, err
	}
	c, err := q.GetCredentialByEmail(ctx, email)
	if err != nil {
		return store.Credential{}, notFound(err)
	}
	if c.PasswordHash == nil {
		return store.Credential{}, store.ErrNotFound
	}
	return store.Credential{MemberID: c.MemberID, HouseholdID: c.HouseholdID, Email: c.Email, PasswordHash: *c.PasswordHash}, nil
}

func (r *CredentialRepository) GetByMember(ctx context.Context, memberID uuid.UUID) (store.Credential, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return store.Credential{}, err
	}
	c, err := q.GetCredentialByMember(ctx, gen.GetCredentialByMemberParams{HouseholdID: household, MemberID: memberID})
	if err != nil {
		return store.Credential{}, notFound(err)
	}
	if c.PasswordHash == nil {
		return store.Credential{}, store.ErrNotFound
	}
	return store.Credential{MemberID: c.MemberID, HouseholdID: c.HouseholdID, Email: c.Email, PasswordHash: *c.PasswordHash}, nil
}

func (r *CredentialRepository) HoldVerifier(ctx context.Context, memberID uuid.UUID, passwordHash string) error {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	held, err := q.HoldCredentialVerifier(ctx, gen.HoldCredentialVerifierParams{
		HouseholdID: household, MemberID: memberID, PasswordHash: passwordHash,
	})
	if err != nil {
		return err
	}
	if !held {
		return store.ErrNotFound
	}
	return nil
}

// SessionRepository stores sessions.
type SessionRepository struct{}

func NewSessionRepository() *SessionRepository { return &SessionRepository{} }

func (r *SessionRepository) Create(ctx context.Context, s store.Session) error {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	var device *uuid.UUID
	if s.DeviceID != uuid.Nil {
		device = &s.DeviceID
	}
	return q.CreateSession(ctx, gen.CreateSessionParams{
		TokenHash: s.TokenHash, MemberID: s.MemberID, HouseholdID: household, DeviceID: device,
		CreatedAt: s.CreatedAt, LastUsedAt: s.LastUsedAt, ExpiresAt: s.ExpiresAt,
	})
}

func (r *SessionRepository) Get(ctx context.Context, tokenHash []byte) (store.Session, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return store.Session{}, err
	}
	s, err := q.GetSession(ctx, tokenHash)
	if err != nil {
		return store.Session{}, notFound(err)
	}
	return store.Session{
		TokenHash: s.TokenHash, MemberID: s.MemberID, HouseholdID: s.HouseholdID,
		CreatedAt: s.CreatedAt, LastUsedAt: s.LastUsedAt, ExpiresAt: s.ExpiresAt,
	}, nil
}

func (r *SessionRepository) Find(ctx context.Context, tokenHash []byte) (store.Session, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return store.Session{}, err
	}
	s, err := q.FindSession(ctx, gen.FindSessionParams{HouseholdID: household, TokenHash: tokenHash})
	if err != nil {
		return store.Session{}, notFound(err)
	}
	out := store.Session{
		TokenHash: s.TokenHash, MemberID: s.MemberID, HouseholdID: s.HouseholdID,
		CreatedAt: s.CreatedAt, LastUsedAt: s.LastUsedAt, ExpiresAt: s.ExpiresAt,
	}
	if s.DeviceID != nil {
		out.DeviceID = *s.DeviceID
	}
	return out, nil
}

func (r *SessionRepository) EndAllOf(ctx context.Context, memberID uuid.UUID) ([]store.EndedSession, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := q.DeleteSessionsOfMember(ctx, gen.DeleteSessionsOfMemberParams{HouseholdID: household, MemberID: memberID})
	if err != nil {
		return nil, err
	}
	out := make([]store.EndedSession, 0, len(rows))
	for _, row := range rows {
		out = append(out, store.EndedSession{TokenHash: row.TokenHash, MemberID: row.MemberID})
	}
	return out, nil
}

func (r *SessionRepository) Touch(ctx context.Context, tokenHash []byte, lastUsedAt, expiresAt time.Time, maxLife time.Duration) error {
	q, err := identityQueries(ctx)
	if err != nil {
		return err
	}
	n, err := q.TouchSession(ctx, gen.TouchSessionParams{
		TokenHash: tokenHash, LastUsedAt: lastUsedAt, ExpiresAt: expiresAt, MaxLifeSeconds: maxLife.Seconds(),
	})
	if err == nil && n == 0 {
		// Ended between the read and the renewal (signed out on the device).
		return store.ErrNotFound
	}
	return err
}

func (r *SessionRepository) Delete(ctx context.Context, tokenHash []byte) (bool, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return false, err
	}
	n, err := q.DeleteSession(ctx, tokenHash)
	return n > 0, err
}

func (r *SessionRepository) End(ctx context.Context, tokenHash []byte) (bool, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return false, err
	}
	n, err := q.EndSession(ctx, gen.EndSessionParams{HouseholdID: household, TokenHash: tokenHash})
	return n > 0, err
}

func (r *SessionRepository) DeleteExpired(ctx context.Context) (int64, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return 0, err
	}
	return q.DeleteExpiredSessions(ctx)
}

// ThrottleRepository stores sign-in throttles.
type ThrottleRepository struct{}

func NewThrottleRepository() *ThrottleRepository { return &ThrottleRepository{} }

func (r *ThrottleRepository) Peek(ctx context.Context, keys [][]byte) ([]store.Throttle, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := q.PeekThrottles(ctx, keys)
	if err != nil {
		return nil, err
	}
	out := make([]store.Throttle, 0, len(rows))
	for _, t := range rows {
		out = append(out, store.Throttle{Key: t.Key, BlockedUntil: t.BlockedUntil})
	}
	return out, nil
}

func (r *ThrottleRepository) Lock(ctx context.Context, key []byte) (store.Throttle, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return store.Throttle{}, err
	}
	t, err := q.FindThrottle(ctx, key)
	if err != nil {
		return store.Throttle{}, notFound(err)
	}
	return throttle(t.Key, t.Failures, t.Level, t.BlockedUntil, t.LastFailureAt, t.CountingSince, t.Protected), nil
}

func (r *ThrottleRepository) Create(ctx context.Context, key []byte, protected bool) (store.Throttle, bool, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return store.Throttle{}, false, err
	}
	// Created and locked in one statement, so no sweep or concurrent try
	// can slip in between.
	c, err := q.CreateThrottle(ctx, gen.CreateThrottleParams{Key: key, Protected: protected})
	if err != nil {
		return store.Throttle{}, false, err
	}
	return throttle(c.Key, c.Failures, c.Level, c.BlockedUntil, c.LastFailureAt, c.CountingSince, c.Protected), c.Inserted, nil
}

func (r *ThrottleRepository) Count(ctx context.Context) (int64, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return 0, err
	}
	return q.CountThrottles(ctx)
}

func throttle(key []byte, failures, level int32, blockedUntil, lastFailureAt, countingSince *time.Time, protected bool) store.Throttle {
	return store.Throttle{
		Key: key, Failures: int(failures), Level: int(level),
		BlockedUntil: blockedUntil, LastFailureAt: lastFailureAt, CountingSince: countingSince, Protected: protected,
	}
}

func (r *ThrottleRepository) Save(ctx context.Context, t store.Throttle, at time.Time) error {
	q, err := identityQueries(ctx)
	if err != nil {
		return err
	}
	return q.SaveThrottle(ctx, gen.SaveThrottleParams{
		Key: t.Key, Failures: clampInt32(t.Failures), Level: clampInt32(t.Level),
		BlockedUntil: t.BlockedUntil, LastFailureAt: t.LastFailureAt, CountingSince: t.CountingSince, UpdatedAt: at, Protected: t.Protected,
	})
}

func (r *ThrottleRepository) DeleteStale(ctx context.Context, before, now time.Time, limit int) (int64, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return 0, err
	}
	return q.DeleteStaleThrottles(ctx, gen.DeleteStaleThrottlesParams{Before: before, Now: &now, MaxRows: clampInt32(limit)})
}

// evictStatementTimeout is the statement timeout of an eviction's
// transaction: when dead index entries pile up behind an old snapshot, an
// eviction that has become slow fails (and the request with it is refused,
// closed) after this long instead of hanging. The limit is per statement, and
// an eviction runs up to three (the setting and one or two deletes), so its
// transaction may take up to about twice as long. A variable so that a test can
// shorten it until a real eviction runs out of time.
var evictStatementTimeout = "250ms"

// Evict makes room: the unprotected throttles that never paused first, the
// least recently touched first, then, for what is still needed, those that
// did (the lapsed pauses and then the live ones). Each statement takes what
// it can without waiting.
func (r *ThrottleRepository) Evict(ctx context.Context, keep [][]byte, limit int) (int64, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return 0, err
	}
	if keep == nil {
		keep = [][]byte{}
	}
	if err := q.SetEvictionTimeout(ctx, evictStatementTimeout); err != nil {
		return 0, err
	}
	want := clampInt32(limit)
	removed, err := q.EvictUnpausedThrottles(ctx, gen.EvictUnpausedThrottlesParams{Keep: keep, MaxRows: want})
	if err != nil || removed >= int64(want) {
		return removed, err
	}
	more, err := q.EvictPausedThrottles(ctx, gen.EvictPausedThrottlesParams{Keep: keep, MaxRows: want - int32(removed)}) //nolint:gosec // removed < want, an int32
	return removed + more, err
}

// RateLimitRepository stores fixed-window request counters.
type RateLimitRepository struct{}

func NewRateLimitRepository() *RateLimitRepository { return &RateLimitRepository{} }

func (r *RateLimitRepository) Hit(ctx context.Context, key []byte, namespace string, protected bool, now time.Time, window time.Duration) (store.RateWindow, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return store.RateWindow{}, err
	}
	endsAt := now.Add(window)
	w, err := q.HitRateLimit(ctx, gen.HitRateLimitParams{
		Key: key, Namespace: namespace, Protected: protected, Now: now, WindowOver: now.Add(-window), EndsAt: &endsAt,
	})
	if err != nil {
		return store.RateWindow{}, err
	}
	return store.RateWindow{Start: w.WindowStart, Hits: int(w.Hits), Created: w.Inserted}, nil
}

func (r *RateLimitRepository) HitExisting(ctx context.Context, key []byte, now time.Time, window time.Duration) (store.RateWindow, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return store.RateWindow{}, err
	}
	endsAt := now.Add(window)
	w, err := q.HitExistingRateLimit(ctx, gen.HitExistingRateLimitParams{Key: key, Now: now, WindowOver: now.Add(-window), EndsAt: &endsAt})
	if err != nil {
		return store.RateWindow{}, notFound(err)
	}
	return store.RateWindow{Start: w.WindowStart, Hits: int(w.Hits)}, nil
}

func (r *RateLimitRepository) GiveBack(ctx context.Context, key []byte, start time.Time) error {
	q, err := identityQueries(ctx)
	if err != nil {
		return err
	}
	return q.GiveBackRateLimit(ctx, gen.GiveBackRateLimitParams{Key: key, WindowStart: start})
}

func (r *RateLimitRepository) CountByNamespace(ctx context.Context) (map[string]int64, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := q.CountRateLimitsByNamespace(ctx)
	if err != nil {
		return nil, err
	}
	counts := make(map[string]int64, len(rows))
	for _, row := range rows {
		counts[row.Namespace] = row.Rows
	}
	return counts, nil
}

func (r *RateLimitRepository) Peek(ctx context.Context, keys [][]byte) ([]store.KeyedWindow, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := q.PeekRateLimits(ctx, keys)
	if err != nil {
		return nil, err
	}
	out := make([]store.KeyedWindow, 0, len(rows))
	for _, row := range rows {
		out = append(out, store.KeyedWindow{Key: row.Key, Start: row.WindowStart, Hits: int(row.Hits)})
	}
	return out, nil
}

func (r *RateLimitRepository) Evict(ctx context.Context, namespace string, keep [][]byte, now time.Time, limit int) (int64, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return 0, err
	}
	if keep == nil {
		keep = [][]byte{}
	}
	if err := q.SetEvictionTimeout(ctx, evictStatementTimeout); err != nil {
		return 0, err
	}
	want := clampInt32(limit)
	removed, err := q.EvictOverRateLimits(ctx, gen.EvictOverRateLimitsParams{Namespace: namespace, Keep: keep, Now: &now, MaxRows: want})
	if err != nil || removed >= int64(want) {
		return removed, err
	}
	more, err := q.EvictLiveRateLimits(ctx, gen.EvictLiveRateLimitsParams{Namespace: namespace, Keep: keep, MaxRows: want - int32(removed)}) //nolint:gosec // removed < want, an int32
	return removed + more, err
}

func (r *RateLimitRepository) DeleteStale(ctx context.Context, now time.Time, limit int) (int64, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return 0, err
	}
	namespaces, err := q.ListRateLimitEndNamespaces(ctx)
	if err != nil {
		return 0, err
	}
	var removed int64
	for _, namespace := range namespaces {
		if removed >= int64(limit) {
			break
		}
		n, err := q.DeleteStaleRateLimits(ctx, gen.DeleteStaleRateLimitsParams{Namespace: namespace, Now: &now, MaxRows: clampInt32(limit - int(removed))})
		if err != nil {
			return removed, err
		}
		removed += n
	}
	return removed, nil
}

func (r *RateLimitRepository) DeleteStaleWithoutEnd(ctx context.Context, before time.Time, limit int) (int64, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return 0, err
	}
	return q.DeleteStaleRateLimitsWithoutEnd(ctx, gen.DeleteStaleRateLimitsWithoutEndParams{Before: before, MaxRows: clampInt32(limit)})
}

// clampInt32 keeps a counter within the column's range.
func clampInt32(n int) int32 {
	return int32(max(0, min(n, 1<<31-1))) //nolint:gosec // clamped to the int32 range just above
}
