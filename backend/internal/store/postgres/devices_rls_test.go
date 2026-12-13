package postgres

import (
	"context"
	"crypto/sha256"
	"github.com/jackc/pgx/v5"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/lookup"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// device inserts a device of a member of hh, as the superuser, and returns its
// id and the hash of its marker.
func (d tenancyDB) device(t *testing.T, hh, member uuid.UUID, marker string) (uuid.UUID, []byte) {
	t.Helper()
	id := uuid.Must(uuid.NewV7())
	hash := sha256.Sum256([]byte(marker))
	_, err := d.superuser.Exec(t.Context(), `INSERT INTO devices (id, household_id, member_id, marker_hash, browser, system, created_at, last_used_at)
		VALUES ($1, $2, $3, $4, 'firefox', 'linux', now(), now())`, id, hh, member, hash[:])
	require.NoError(t, err)
	return id, hash[:]
}

// A device is seen by its own household, and outside a household only by a
// transaction that presents the hash of its marker; nobody sees one that was
// removed, or one that has no marker.
func TestDevicesAreSeenOnlyThroughTheirHouseholdOrTheirMarker(t *testing.T) {
	d := newTenancyDB(t)
	a, memberA := d.household(t, "a@example.com")
	b, _ := d.household(t, "b@example.com")
	id, hash := d.device(t, a, memberA, "marker a")
	const all = `SELECT count(*) FROM devices`

	d.asApp(t, t.Context(), func(tx pgx.Tx) {
		assert.Zero(t, count(t, t.Context(), tx, all), "nothing presented, no household")
	})
	other := sha256.Sum256([]byte("another marker"))
	for name, ctx := range map[string]context.Context{
		"another marker":     lookup.WithDeviceMarkers(t.Context(), [][]byte{other[:]}),
		"no marker":          t.Context(),
		"an empty marker":    lookup.WithDeviceMarkers(t.Context(), [][]byte{{}}),
		"its marker and one": lookup.WithDeviceMarkers(t.Context(), [][]byte{other[:], hash}),
	} {
		var seen int
		require.NoError(t, d.inIdentityPresenting(t, ctx, func(ctx context.Context) error {
			tx, err := identityTx(ctx)
			if err != nil {
				return err
			}
			seen = count(t, ctx, tx, all)
			return nil
		}), name)
		if name == "its marker and one" {
			assert.Equal(t, 1, seen, name)
		} else {
			assert.Zero(t, seen, name)
		}
	}

	n, err := call[int](t, d, a, all)
	require.NoError(t, err)
	assert.Equal(t, 1, n, "its household")
	n, err = call[int](t, d, b, all)
	require.NoError(t, err)
	assert.Zero(t, n, "another household")

	// A marker-less device matches nothing.
	// (Inside a household, as a device is only written: even the superuser meets
	// the trigger that limits what is written outside one.)
	_, err = d.superuser.Exec(t.Context(), `WITH h AS (SELECT set_config('app.household_id', $2, false)) UPDATE devices SET marker_hash = NULL FROM h WHERE id = $1`, id, a.String())
	require.NoError(t, err)
	_, err = d.superuser.Exec(t.Context(), `RESET app.household_id`)
	require.NoError(t, err)
	require.NoError(t, d.inIdentityPresenting(t, lookup.WithDeviceMarkers(t.Context(), [][]byte{hash}), func(ctx context.Context) error {
		tx, err := identityTx(ctx)
		require.NoError(t, err)
		assert.Zero(t, count(t, ctx, tx, all))
		return nil
	}))
}

// The application role writes a device only in the ways the app does: it
// cannot move one to another household or member, cannot mark one removed,
// cannot write what it was not given, and outside a household may change its
// count of wrong tries and nothing else.
func TestDevicesCanBeChangedOnlyInTheAllowedWays(t *testing.T) {
	d := newTenancyDB(t)
	a, memberA := d.household(t, "a@example.com")
	b, memberB := d.household(t, "b@example.com")
	id, hash := d.device(t, a, memberA, "marker a")

	t.Run("in a household", func(t *testing.T) {
		for sql, args := range map[string][]any{
			`UPDATE devices SET member_id = $2 WHERE id = $1`:     {id, memberB},
			`UPDATE devices SET household_id = $2 WHERE id = $1`:  {id, b},
			`UPDATE devices SET removed_at = now() WHERE id = $1`: {id},
			`UPDATE devices SET removed_by = $2 WHERE id = $1`:    {id, memberA},
			`UPDATE devices SET created_at = now() WHERE id = $1`: {id},
		} {
			err := d.inHousehold(t, a, func(ctx context.Context) error {
				tx, err := householdTx(ctx)
				require.NoError(t, err)
				_, err = tx.Exec(ctx, sql, args...)
				return err
			})
			assert.Equal(t, insufficientPrivilege, pgCode(err), sql)
		}
		// A device cannot be made in another household, or for its member.
		err := d.inHousehold(t, b, func(ctx context.Context) error {
			tx, err := householdTx(ctx)
			require.NoError(t, err)
			_, err = tx.Exec(ctx, `INSERT INTO devices (id, household_id, member_id, marker_hash, browser, system, created_at, last_used_at)
				VALUES (gen_random_uuid(), $1, $2, sha256('x'::bytea), 'other', 'other', now(), now())`, a, memberA)
			return err
		})
		assert.Equal(t, insufficientPrivilege, pgCode(err), "into another household")
		err = d.inHousehold(t, b, func(ctx context.Context) error {
			tx, err := householdTx(ctx)
			require.NoError(t, err)
			_, err = tx.Exec(ctx, `INSERT INTO devices (id, household_id, member_id, marker_hash, browser, system, created_at, last_used_at)
				VALUES (gen_random_uuid(), $1, $2, sha256('x'::bytea), 'other', 'other', now(), now())`, b, memberA)
			return err
		})
		require.Error(t, err, "for a member of another household")
		// Another household's rows are not there to change.
		err = d.inHousehold(t, b, func(ctx context.Context) error {
			tx, err := householdTx(ctx)
			require.NoError(t, err)
			tag, err := tx.Exec(ctx, `UPDATE devices SET last_used_at = now() WHERE id = $1`, id)
			require.NoError(t, err)
			assert.Zero(t, tag.RowsAffected())
			return nil
		})
		require.NoError(t, err)
		_ = memberB
	})

	t.Run("outside a household", func(t *testing.T) {
		repo := NewDeviceRepository()
		presenting := lookup.WithDeviceMarkers(t.Context(), [][]byte{hash})
		// The count of wrong tries is what it may change.
		require.NoError(t, d.inIdentityPresenting(t, presenting, func(ctx context.Context) error {
			return repo.SaveTries(ctx, id, store.Throttle{Failures: 3, Level: 1, CountingSince: ptr(at)})
		}))
		var failures int
		require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT failures FROM devices WHERE id = $1`, id).Scan(&failures))
		assert.Equal(t, 3, failures)
		// Nothing else.
		for _, sql := range []string{
			`UPDATE devices SET last_used_at = now() WHERE id = $1`,
			`UPDATE devices SET marker_hash = sha256('new'::bytea) WHERE id = $1`,
			`UPDATE devices SET browser = 'chrome' WHERE id = $1`,
			`UPDATE devices SET removed_at = now() WHERE id = $1`,
			`UPDATE devices SET member_id = gen_random_uuid() WHERE id = $1`,
		} {
			err := d.inIdentityPresenting(t, presenting, func(ctx context.Context) error {
				tx, err := identityTx(ctx)
				require.NoError(t, err)
				_, err = tx.Exec(ctx, sql, id)
				return err
			})
			assert.Error(t, err, sql)
		}
		// Not presented, not changed: nothing is found, nothing is written.
		err := d.inIdentityPresenting(t, t.Context(), func(ctx context.Context) error {
			return repo.SaveTries(ctx, id, store.Throttle{Failures: 9})
		})
		assert.ErrorIs(t, err, store.ErrNotFound)
		err = d.inIdentity(t, func(ctx context.Context) error {
			tx, err := identityTx(ctx)
			require.NoError(t, err)
			_, err = tx.Exec(ctx, `DELETE FROM devices WHERE id = $1`, id)
			return err
		})
		require.NoError(t, err, "the delete finds no row to delete")
		assert.Equal(t, 1, count(t, t.Context(), d.superuser, `SELECT count(*) FROM devices WHERE id = $1 AND failures = 3`, id))
	})
}

// Removing a device marks it and erases its marker's hash through the owner's
// function; it takes the household of the transaction, the member it is of
// and the cut-off, and the application role has no way to do it itself.
func TestRemovingADeviceIsLimitedToTheMembersOwn(t *testing.T) {
	d := newTenancyDB(t)
	a, memberA := d.household(t, "a@example.com")
	b, memberB := d.household(t, "b@example.com")
	id, hash := d.device(t, a, memberA, "marker a")
	repo := NewDeviceRepository()
	now := time.Now()
	remove := func(hh, member uuid.UUID) error {
		return d.inHousehold(t, hh, func(ctx context.Context) error {
			return repo.Remove(ctx, member, id, member, now, now.Add(-90*24*time.Hour))
		})
	}
	assert.ErrorIs(t, remove(b, memberB), store.ErrNotFound, "another household's member")
	assert.ErrorIs(t, remove(a, memberB), store.ErrNotFound, "another member")
	assert.ErrorIs(t, d.inHousehold(t, a, func(ctx context.Context) error {
		return repo.Remove(ctx, memberA, id, memberA, now, now.Add(time.Hour))
	}), store.ErrNotFound, "a device last used before the cut-off is not a current one")
	// The function insists on the household of the transaction.
	got, err := call[bool](t, d, b, `SELECT public.remove_device($1, $2, $3, $2, now(), now() - interval '90 days')`, a, memberA, id)
	require.NoError(t, err)
	assert.False(t, got)
	_, err = d.app.Exec(t.Context(), `UPDATE devices SET removed_at = now() WHERE id = $1`, id)
	assert.Error(t, err)

	require.NoError(t, remove(a, memberA))
	var removedBy uuid.UUID
	var erased bool
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT removed_by, marker_hash IS NULL FROM devices WHERE id = $1`, id).Scan(&removedBy, &erased))
	assert.Equal(t, memberA, removedBy)
	assert.True(t, erased)
	assert.ErrorIs(t, remove(a, memberA), store.ErrNotFound, "twice")
	// Hidden from both kinds of lookup, though the row is kept.
	n, err := call[int](t, d, a, `SELECT count(*) FROM devices`)
	require.NoError(t, err)
	assert.Zero(t, n)
	require.NoError(t, d.inIdentityPresenting(t, lookup.WithDeviceMarkers(t.Context(), [][]byte{hash}), func(ctx context.Context) error {
		tx, err := identityTx(ctx)
		require.NoError(t, err)
		assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM devices`))
		return nil
	}))
	assert.Equal(t, 1, count(t, t.Context(), d.superuser, `SELECT count(*) FROM devices`))
}

// A device's count of wrong tries is read and written by its own member only,
// and replacing the device's marker clears it only when asked to: a session
// replaced without a password keeps the count and the pause.
func TestADevicesTriesAreTheMembersOwnAndSurviveARotationThatAsksNotToClearThem(t *testing.T) {
	d := newTenancyDB(t)
	a, memberA := d.household(t, "a@example.com")
	id, _ := d.device(t, a, memberA, "marker a")
	memberB := uuid.Must(uuid.NewV7())
	_, err := d.superuser.Exec(t.Context(), `INSERT INTO members (id, household_id, name, colour, language) VALUES ($1, $2, 'Kim', 'lime', 'en')`, memberB, a)
	require.NoError(t, err)
	repo := NewDeviceRepository()
	now := time.Now().UTC().Truncate(time.Microsecond)
	until := now.Add(time.Minute)
	tries := store.Throttle{Failures: 5, Level: 1, BlockedUntil: &until, LastFailureAt: &now, CountingSince: &now}

	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error { return repo.SaveOwnTries(ctx, memberA, id, tries) }))
	assert.ErrorIs(t, d.inHousehold(t, a, func(ctx context.Context) error { return repo.SaveOwnTries(ctx, memberB, id, store.Throttle{}) }), store.ErrNotFound, "another member's")
	assert.ErrorIs(t, d.inHousehold(t, a, func(ctx context.Context) error {
		_, err := repo.LockOwn(ctx, memberB, id)
		return err
	}), store.ErrNotFound, "another member's device is not theirs to lock")

	read := func() store.Device {
		var got store.Device
		require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) (err error) {
			got, err = repo.LockOwn(ctx, memberA, id)
			return err
		}))
		return got
	}
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
		return repo.Rotate(ctx, id, bytes32("new marker one"), "chrome", "linux", now.Add(time.Second), false)
	}))
	kept := read()
	assert.Equal(t, 5, kept.Tries.Failures)
	assert.Equal(t, 1, kept.Tries.Level)
	require.NotNil(t, kept.Tries.BlockedUntil)
	assert.Equal(t, "chrome", kept.Browser, "the label is renewed all the same")

	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
		return repo.Rotate(ctx, id, bytes32("new marker two"), "chrome", "linux", now.Add(2*time.Second), true)
	}))
	cleared := read()
	assert.Zero(t, cleared.Tries.Failures)
	assert.Zero(t, cleared.Tries.Level)
	assert.Nil(t, cleared.Tries.BlockedUntil)
	assert.Nil(t, cleared.Tries.LastFailureAt)
	assert.Nil(t, cleared.Tries.CountingSince)
}

// bytes32 is a 32-byte marker hash made from a word.
func bytes32(word string) []byte {
	h := sha256.Sum256([]byte(word))
	return h[:]
}
