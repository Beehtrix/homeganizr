package postgres

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/lookup"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// Signing out everywhere else marks every device of the member but one, with
// when and by whom, and erases the marker hashes, in one statement; a device of
// another member of the household, or of another household, is untouched, and
// the household of the transaction is the only one the function serves.
func TestSigningOutOtherDevicesMarksThemInOneStatement(t *testing.T) {
	d := newTenancyDB(t)
	a, ada := d.household(t, "a@example.com")
	b, bea := d.household(t, "b@example.com")
	pat := d.addMember(t, a, "Pat", "yellow")
	keep, _ := d.device(t, a, ada, "ada keep")
	second, _ := d.device(t, a, ada, "ada second")
	third, _ := d.device(t, a, ada, "ada third")
	patDevice, _ := d.device(t, a, pat, "pat")
	beaDevice, _ := d.device(t, b, bea, "bea")
	repo := NewDeviceRepository()
	at := time.Now().UTC().Truncate(time.Microsecond)

	state := func(id uuid.UUID) (removed bool, by *uuid.UUID, erased bool) {
		t.Helper()
		var removedAt *time.Time
		require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT removed_at, removed_by, marker_hash IS NULL FROM devices WHERE id = $1`, id).Scan(&removedAt, &by, &erased))
		return removedAt != nil, by, erased
	}

	// Another household's transaction cannot name this household's member.
	assert.ErrorIs(t, d.inHousehold(t, b, func(ctx context.Context) error {
		return repo.SignOutOthers(ctx, ada, keep, at)
	}), store.ErrNotFound)
	// The function insists on the household of the transaction.
	got, err := call[bool](t, d, b, `SELECT public.sign_out_other_devices($1, $2, $3, now())`, a, ada, keep)
	require.NoError(t, err)
	assert.False(t, got)
	for _, id := range []uuid.UUID{keep, second, third, patDevice, beaDevice} {
		removed, _, _ := state(id)
		assert.False(t, removed, "nothing was changed")
	}

	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
		return repo.SignOutOthers(ctx, ada, keep, at)
	}))
	for _, id := range []uuid.UUID{second, third} {
		removed, by, erased := state(id)
		assert.True(t, removed)
		require.NotNil(t, by)
		assert.Equal(t, ada, *by, "removed by the member")
		assert.True(t, erased, "a marked device can never match a marker again")
	}
	for name, id := range map[string]uuid.UUID{"the asking device": keep, "another member's": patDevice, "another household's": beaDevice} {
		removed, _, erased := state(id)
		assert.False(t, removed, name)
		assert.False(t, erased, name)
	}

	// With no device to keep, every device goes; a member the household does
	// not have is not found.
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
		return repo.SignOutOthers(ctx, ada, uuid.Nil, at)
	}))
	removed, _, _ := state(keep)
	assert.True(t, removed)
	assert.ErrorIs(t, d.inHousehold(t, a, func(ctx context.Context) error {
		return repo.SignOutOthers(ctx, uuid.Must(uuid.NewV7()), uuid.Nil, at)
	}), store.ErrNotFound)

	// The application role cannot call it on its own say-so as another role
	// can: it holds the right to execute it and no other right on those columns.
	_, err = d.app.Exec(t.Context(), `UPDATE devices SET removed_at = now(), marker_hash = NULL WHERE id = $1`, patDevice)
	assert.Error(t, err)
}

// The function takes every device of the member, the one that stays included,
// before it changes any: a sign-in of that device that holds it cannot be met
// by a statement that holds another device and waits for it.
func TestSigningOutOtherDevicesTakesTheAskingDeviceToo(t *testing.T) {
	d := newTenancyDB(t)
	a, ada := d.household(t, "a@example.com")
	keep, _ := d.device(t, a, ada, "ada keep")
	other, _ := d.device(t, a, ada, "ada other")
	repo := NewDeviceRepository()

	holder, err := d.superuser.Begin(t.Context())
	require.NoError(t, err)
	released := false
	defer func() {
		if !released {
			_ = holder.Rollback(context.WithoutCancel(t.Context()))
		}
	}()
	_, err = holder.Exec(t.Context(), `SELECT 1 FROM devices WHERE id = $1 FOR UPDATE`, keep)
	require.NoError(t, err)

	done := make(chan error, 1)
	go func() {
		done <- d.inHousehold(t, a, func(ctx context.Context) error {
			return repo.SignOutOthers(ctx, ada, keep, time.Now())
		})
	}()
	d.waitsForALock(t, "sign_out_other_devices")
	select {
	case err := <-done:
		t.Fatalf("it did not wait for the asking device: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	var removed bool
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT removed_at IS NOT NULL FROM devices WHERE id = $1`, other).Scan(&removed))
	assert.False(t, removed, "nothing is changed before every device is held")
	require.NoError(t, holder.Rollback(t.Context()))
	released = true
	require.NoError(t, <-done)
}

// insertSession seeds a session as the superuser, with the start and end it is
// given: a row of any age, as an earlier version may have written it.
func (d tenancyDB) insertSession(t *testing.T, hh, member uuid.UUID, device *uuid.UUID, hash []byte, created, expires time.Time) {
	t.Helper()
	_, err := d.superuser.Exec(t.Context(), `INSERT INTO sessions (token_hash, member_id, household_id, device_id, created_at, last_used_at, expires_at)
		VALUES ($1, $2, $3, $4, $5, $5, $6)`, hash, member, hh, device, created, expires)
	require.NoError(t, err)
}

// A renewal never writes an end past the session's absolute end, whatever the
// caller passes; the session's start is read, and never changes.
func TestRenewingASessionNeverPassesItsAbsoluteEnd(t *testing.T) {
	d := newTenancyDB(t)
	a, ada := d.household(t, "a@example.com")
	repo := NewSessionRepository()
	now := time.Now().UTC().Truncate(time.Microsecond)
	young, old, legacy := sessionHash("young"), sessionHash("old"), sessionHash("legacy")
	d.insertSession(t, a, ada, nil, young, now.Add(-time.Hour), now.Add(time.Hour))
	d.insertSession(t, a, ada, nil, old, now.Add(-89*24*time.Hour), now.Add(time.Hour))
	d.insertSession(t, a, ada, nil, legacy, now.Add(-200*24*time.Hour), now.Add(100*24*time.Hour))

	touch := func(hash []byte, asked time.Time) store.Session {
		t.Helper()
		var s store.Session
		require.NoError(t, d.inIdentityPresenting(t, lookup.WithSession(t.Context(), hash), func(ctx context.Context) error {
			require.NoError(t, repo.Touch(ctx, hash, now, asked, auth.SessionMaxLife))
			var err error
			s, err = repo.Get(ctx, hash)
			return err
		}))
		return s
	}
	s := touch(young, now.Add(30*24*time.Hour))
	assert.WithinDuration(t, now.Add(30*24*time.Hour), s.ExpiresAt, time.Millisecond, "an ordinary renewal is as asked")
	s = touch(old, now.Add(30*24*time.Hour))
	assert.WithinDuration(t, now.Add(-89*24*time.Hour).Add(auth.SessionMaxLife), s.ExpiresAt, time.Millisecond, "a session near its end is held to it")
	assert.WithinDuration(t, now.Add(-89*24*time.Hour), s.CreatedAt, time.Millisecond, "its start is read, never written")
	s = touch(old, now.Add(1000*24*time.Hour))
	assert.WithinDuration(t, now.Add(-89*24*time.Hour).Add(auth.SessionMaxLife), s.ExpiresAt, time.Millisecond, "whatever the caller asks")
	s = touch(legacy, now.Add(30*24*time.Hour))
	assert.True(t, s.ExpiresAt.Before(now), "a row past its absolute end is renewed to a time already gone, never to the future: %v", s.ExpiresAt)
}

// Every session of a member ends, the one with no device included, and nobody
// else's; a session is found only by its own household.
func TestEveryOneOfAMembersSessionsEnds(t *testing.T) {
	d := newTenancyDB(t)
	a, ada := d.household(t, "a@example.com")
	b, bea := d.household(t, "b@example.com")
	pat := d.addMember(t, a, "Pat", "yellow")
	device, _ := d.device(t, a, ada, "ada")
	now := time.Now().UTC().Truncate(time.Microsecond)
	withDevice, without, patSession, beaSession := sessionHash("with"), sessionHash("without"), sessionHash("pat"), sessionHash("bea")
	d.insertSession(t, a, ada, &device, withDevice, now, now.Add(time.Hour))
	d.insertSession(t, a, ada, nil, without, now, now.Add(time.Hour))
	d.insertSession(t, a, pat, nil, patSession, now, now.Add(time.Hour))
	d.insertSession(t, b, bea, nil, beaSession, now, now.Add(time.Hour))
	repo := NewSessionRepository()

	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
		s, err := repo.Find(ctx, withDevice)
		require.NoError(t, err)
		assert.Equal(t, device, s.DeviceID)
		assert.True(t, s.CreatedAt.Equal(now))
		s, err = repo.Find(ctx, without)
		require.NoError(t, err)
		assert.Equal(t, uuid.Nil, s.DeviceID)
		_, err = repo.Find(ctx, beaSession)
		assert.ErrorIs(t, err, store.ErrNotFound, "another household's session is not seen")
		return nil
	}))
	var ended []store.EndedSession
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
		var err error
		ended, err = repo.EndAllOf(ctx, ada)
		return err
	}))
	hashes := make([][]byte, 0, len(ended))
	for _, e := range ended {
		assert.Equal(t, ada, e.MemberID)
		hashes = append(hashes, e.TokenHash)
	}
	assert.ElementsMatch(t, [][]byte{withDevice, without}, hashes)
	assert.Equal(t, 2, count(t, t.Context(), d.superuser, `SELECT count(*) FROM sessions`), "Pat's and Bea's remain")
	require.NoError(t, d.inHousehold(t, b, func(ctx context.Context) error {
		ended, err := repo.EndAllOf(ctx, pat)
		require.NoError(t, err)
		assert.Empty(t, ended, "another household's transaction cannot end a member's sessions")
		return nil
	}))
}

// The device list counts a session as signed in only inside its absolute end,
// as the application counts it (auth.SessionMaxLife, passed in). The sweep is
// not about that end: it takes expired sessions by their index and leaves one
// that is past its absolute end but not expired, which the lookup refuses and
// deletes at its next use.
func TestTheDeviceListHoldsASessionToItsAbsoluteEndAndTheSweepDoesNotScanForIt(t *testing.T) {
	d := newTenancyDB(t)
	a, ada := d.household(t, "a@example.com")
	young, old := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	now := time.Now().UTC().Truncate(time.Microsecond)
	for _, id := range []uuid.UUID{young, old} {
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO devices (id, household_id, member_id, browser, system, created_at, last_used_at) VALUES ($1, $2, $3, 'other', 'other', now(), now())`, id, a, ada)
		require.NoError(t, err)
	}
	d.insertSession(t, a, ada, &young, sessionHash("young"), now.Add(-time.Hour), now.Add(time.Hour))
	d.insertSession(t, a, ada, &old, sessionHash("old"), now.Add(-100*24*time.Hour), now.Add(10*24*time.Hour))

	listed := map[uuid.UUID]bool{}
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
		rows, err := NewDeviceRepository().ListForMember(ctx, ada, now, now.Add(-90*24*time.Hour), now.Add(-auth.SessionMaxLife))
		require.NoError(t, err)
		for _, r := range rows {
			listed[r.ID] = r.SignedIn
		}
		return nil
	}))
	assert.Equal(t, map[uuid.UUID]bool{young: true, old: false}, listed, "a session past its absolute end is not signed in, whatever its end says")

	n, err := d.sweepSessions(t)
	require.NoError(t, err)
	assert.Equal(t, int64(0), n, "neither is expired: the sweep leaves the one past its absolute end to the lookup")
	assert.Equal(t, 2, count(t, t.Context(), d.superuser, `SELECT count(*) FROM sessions`))
	_, err = d.superuser.Exec(t.Context(), `UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE device_id = $1`, old)
	require.NoError(t, err)
	n, err = d.sweepSessions(t)
	require.NoError(t, err)
	assert.Equal(t, int64(1), n, "an expired one goes")
	assert.Equal(t, 1, count(t, t.Context(), d.superuser, `SELECT count(*) FROM sessions`))
}
