package service

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// memThrottles keeps throttles in memory. Once broken, every lock fails; a
// lock in a cancelled context fails as the database's would.
type memThrottles struct {
	store.ThrottleRepository
	mu     sync.Mutex
	rows   map[string]store.Throttle
	broken bool
	// evictErr makes Evict fail, noRoom makes it remove nothing (every row
	// is held by someone else), evictions counts the calls.
	evictErr  error
	noRoom    bool
	evictions int
	// beforeEvict runs first in Evict (a client that goes away).
	beforeEvict func()
	// onSave, when set, runs after each Save, holding no lock.
	onSave func()
}

func (m *memThrottles) Peek(_ context.Context, keys [][]byte) ([]store.Throttle, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var found []store.Throttle
	for _, k := range keys {
		if t, ok := m.rows[string(k)]; ok {
			found = append(found, t)
		}
	}
	return found, nil
}

func (m *memThrottles) Lock(ctx context.Context, key []byte) (store.Throttle, error) {
	if err := ctx.Err(); err != nil {
		return store.Throttle{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.broken {
		return store.Throttle{}, errors.New("connection lost")
	}
	t, ok := m.rows[string(key)]
	if !ok {
		return store.Throttle{}, store.ErrNotFound
	}
	return t, nil
}

func (m *memThrottles) Create(_ context.Context, key []byte, protected bool) (store.Throttle, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t := store.Throttle{Key: key, Protected: protected}
	m.rows[string(key)] = t
	return t, true, nil
}

func (m *memThrottles) Save(_ context.Context, t store.Throttle, _ time.Time) error {
	m.mu.Lock()
	m.rows[string(t.Key)] = t
	m.mu.Unlock()
	if m.onSave != nil {
		m.onSave()
	}
	return nil
}

// Count is every row, as the database counts them.
func (m *memThrottles) Count(context.Context) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return int64(len(m.rows)), nil
}

// Evict removes up to limit unprotected rows that are not in keep, unless
// evictErr says it fails or noRoom says everything is held.
func (m *memThrottles) Evict(_ context.Context, keep [][]byte, limit int) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.evictions++
	if m.beforeEvict != nil {
		m.beforeEvict()
	}
	if m.evictErr != nil {
		return 0, m.evictErr
	}
	if m.noRoom {
		return 0, nil
	}
	var n int64
	for k, t := range m.rows {
		if n >= int64(limit) || t.Protected || slices.ContainsFunc(keep, func(b []byte) bool { return string(b) == k }) {
			continue
		}
		delete(m.rows, k)
		n++
	}
	return n, nil
}

// failures is each throttle's count of wrong tries.
func (m *memThrottles) failures() []int {
	m.mu.Lock()
	defer m.mu.Unlock()
	var n []int
	for _, t := range m.rows {
		n = append(n, t.Failures)
	}
	return n
}

// signInMember is the one member the fakes know, with their password's hash.
type signInMember struct {
	hash string
	// members, when set, is the emails that have an account; any other is
	// unknown. Unset, every email is the member's.
	members map[string]bool
	// Each step of the household transaction, in order; nil succeeds.
	hold, holdVerifier, createSession, load func(ctx context.Context) error
	sessions                                int
}

var (
	signInHousehold = uuid.MustParse("01930000-0000-7000-8000-000000000011")
	signInMemberID  = uuid.MustParse("01930000-0000-7000-8000-000000000012")
)

func (f *signInMember) credential() store.Credential {
	return store.Credential{MemberID: signInMemberID, HouseholdID: signInHousehold, Email: "ada@example.com", PasswordHash: f.hash}
}

func step(ctx context.Context, fn func(context.Context) error) error {
	if fn == nil {
		return nil
	}
	return fn(ctx)
}

type signInCredentials struct {
	store.CredentialRepository
	f *signInMember
}

func (c signInCredentials) FindByEmail(_ context.Context, email string) (store.Credential, error) {
	if c.f.members != nil && !c.f.members[email] {
		return store.Credential{}, store.ErrNotFound
	}
	return c.f.credential(), nil
}

func (c signInCredentials) GetByMember(context.Context, uuid.UUID) (store.Credential, error) {
	return c.f.credential(), nil
}

func (c signInCredentials) HoldVerifier(ctx context.Context, _ uuid.UUID, _ string) error {
	return step(ctx, c.f.holdVerifier)
}

type signInMembers struct {
	store.MemberRepository
	f *signInMember
}

func (m signInMembers) Hold(ctx context.Context, _ uuid.UUID) error { return step(ctx, m.f.hold) }

func (m signInMembers) Get(ctx context.Context, _ uuid.UUID) (store.Member, error) {
	return store.Member{ID: signInMemberID}, step(ctx, m.f.load)
}

func (m signInMembers) GetWithHousehold(ctx context.Context, _ uuid.UUID) (store.Member, store.Household, error) {
	return store.Member{ID: signInMemberID}, store.Household{ID: signInHousehold}, step(ctx, m.f.load)
}

type signInSessions struct {
	store.SessionRepository
	f *signInMember
}

func (s signInSessions) Create(ctx context.Context, _ store.Session) error {
	if err := step(ctx, s.f.createSession); err != nil {
		return err
	}
	s.f.sessions++
	return nil
}

type signInHouseholds struct{ store.HouseholdRepository }

func (signInHouseholds) Get(context.Context) (store.Household, error) {
	return store.Household{ID: signInHousehold}, nil
}

// A try is given back whenever the sign-in did not fail on the password:
// once the session is committed it has succeeded, even when giving the try
// back fails or the client has gone away meanwhile (one Warn, with the ids,
// and the cookie all the same); a failure of the database or a client gone
// before commit says nothing against the password, and pauses no one. Only
// a try refused as for a wrong password (the member removed, or the password
// changed since it was checked) stays counted.
func TestASignInWithTheRightPasswordIsCountedOnlyWhenRefused(t *testing.T) {
	removed := func(context.Context) error { return store.ErrNotFound }
	databaseGone := func(context.Context) error { return errors.New("database gone") }
	for name, c := range map[string]struct {
		set func(f *signInMember, th *memThrottles, cancel context.CancelFunc)
		// committed is whether the sign-in succeeds; counted, whether the
		// try stays counted on every throttle.
		committed, counted, warn bool
		err                      error
	}{
		"giving the try back fails after commit": {
			set: func(f *signInMember, th *memThrottles, _ context.CancelFunc) {
				f.load = func(context.Context) error { th.broken = true; return nil }
			},
			committed: true, counted: true, warn: true,
		},
		"the client goes away once committed": {
			set: func(f *signInMember, _ *memThrottles, cancel context.CancelFunc) {
				f.load = func(context.Context) error { cancel(); return nil }
			},
			committed: true,
		},
		"the member was removed meanwhile": {
			set:     func(f *signInMember, _ *memThrottles, _ context.CancelFunc) { f.hold = removed },
			counted: true, err: ErrInvalidCredentials,
		},
		"the password was changed meanwhile": {
			set:     func(f *signInMember, _ *memThrottles, _ context.CancelFunc) { f.holdVerifier = removed },
			counted: true, err: ErrInvalidCredentials,
		},
		"the session cannot be made": {
			set: func(f *signInMember, _ *memThrottles, _ context.CancelFunc) { f.createSession = databaseGone },
		},
		"the member cannot be read": {
			set: func(f *signInMember, _ *memThrottles, _ context.CancelFunc) { f.load = databaseGone },
		},
		"the client goes away before commit": {
			set: func(f *signInMember, _ *memThrottles, cancel context.CancelFunc) {
				f.createSession = func(ctx context.Context) error { cancel(); return ctx.Err() }
			},
			err: context.Canceled,
		},
	} {
		t.Run(name, func(t *testing.T) {
			logger, logs := logtest.New(t)
			ctx, cancel := context.WithCancel(observability.WithLogger(t.Context(), logger))
			defer cancel()
			passwords, err := NewPasswords(t.Context(), cheap)
			require.NoError(t, err)
			hash, err := passwords.Hash(t.Context(), "correct horse")
			require.NoError(t, err)
			f := &signInMember{hash: hash}
			th := &memThrottles{rows: map[string]store.Throttle{}}
			c.set(f, th, cancel)
			// A transaction whose work runs and then commits, in a context
			// that may since have been cancelled.
			pass := confirmationLookupFunc(func(ctx context.Context, fn func(context.Context) error) error {
				if err := ctx.Err(); err != nil {
					return err
				}
				return fn(ctx)
			})
			s := NewAccountService(AccountDeps{
				Households: signInHouseholds{}, Members: signInMembers{f: f}, Credentials: signInCredentials{f: f}, Sessions: signInSessions{f: f}, Throttles: th,
				IdentityTx: pass, HouseholdTx: pass, Passwords: passwords, Now: time.Now,
			}, AccountConfig{EmailLimit: 10, EmailWindow: time.Hour})

			got, err := s.SignIn(ctx, "ada@example.com", "correct horse", Client{Address: "192.0.2.1"})

			if c.committed {
				require.NoError(t, err)
				assert.NotEmpty(t, got.Token, "the cookie is set")
				assert.Equal(t, 1, f.sessions)
			} else {
				require.Error(t, err)
				if c.err != nil {
					require.ErrorIs(t, err, c.err)
				}
			}
			want := 0
			if c.counted {
				want = 1
			}
			assert.Equal(t, []int{want, want, want}, th.failures(), "the address, the pair and the email")
			if !c.warn {
				assert.Empty(t, logs.AtLevel("WARN"))
				return
			}
			warn := logs.One("sign-in try not given back")
			assert.Equal(t, "WARN", warn.Level)
			assert.Equal(t, signInHousehold.String(), warn.Str(observability.KeyHouseholdID))
			assert.Equal(t, signInMemberID.String(), warn.Str(observability.KeyMemberID))
		})
	}
}
