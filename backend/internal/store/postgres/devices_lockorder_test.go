package postgres

import (
	"context"
	"crypto/sha256"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// memberWithADeviceAndSession is a second member of hh, with a device and the
// session that belongs to it, as the superuser seeds them.
func (d tenancyDB) memberWithADeviceAndSession(t *testing.T, hh uuid.UUID) (member, device uuid.UUID, session []byte) {
	t.Helper()
	member, device = uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	_, err := d.superuser.Exec(t.Context(), `INSERT INTO members (id, household_id, name, colour, language, owner) VALUES ($1, $2, 'Pat', 'sky', 'en', false)`, member, hh)
	require.NoError(t, err)
	_, err = d.superuser.Exec(t.Context(), `INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES ($1, $2, 'sam@example.com', '$argon2id$x')`, member, hh)
	require.NoError(t, err)
	_, err = d.superuser.Exec(t.Context(), `INSERT INTO devices (id, household_id, member_id, marker_hash, browser, system, created_at, last_used_at)
		VALUES ($1, $2, $3, sha256('marker'::bytea), 'firefox', 'linux', now(), now())`, device, hh, member)
	require.NoError(t, err)
	hash := sha256.Sum256([]byte("session"))
	_, err = d.superuser.Exec(t.Context(), `INSERT INTO sessions (token_hash, member_id, household_id, device_id, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')`, hash[:], member, hh, device)
	require.NoError(t, err)
	return member, device, hash[:]
}

// waitsForALock waits until a statement of the database is waiting for a lock
// and its text holds fragment.
func (d tenancyDB) waitsForALock(t *testing.T, fragment string) {
	t.Helper()
	require.Eventually(t, func() bool {
		var n int
		require.NoError(t, d.superuser.QueryRow(t.Context(),
			`SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%' || $1 || '%'`, fragment).Scan(&n))
		return n > 0
	}, 5*time.Second, 5*time.Millisecond, "a statement with %q was never seen waiting for a lock", fragment)
}

// sessionIsFree says whether nobody holds the session's row.
func (d tenancyDB) sessionIsFree(t *testing.T, hash []byte) bool {
	t.Helper()
	tx, err := d.superuser.Begin(t.Context())
	require.NoError(t, err)
	defer func() { _ = tx.Rollback(context.WithoutCancel(t.Context())) }()
	_, err = tx.Exec(t.Context(), `SELECT 1 FROM sessions WHERE token_hash = $1 FOR UPDATE NOWAIT`, hash)
	return err == nil
}

// Everything that ends devices and sessions together takes the member's
// devices before their sessions (docs/tenancy.md, "Remembered devices"), so
// that a sign-in or a removal holding a device and waiting for its session can
// never meet one that holds the session and waits for the device. A removal of
// a member and a password reset wait for a held device without having taken
// the session yet.
func TestEndingAMembersDevicesAndSessionsTakesTheDevicesFirst(t *testing.T) {
	type ender struct {
		name     string
		fragment string
		run      func(t *testing.T, d tenancyDB, hh, owner, member uuid.UUID) error
	}
	enders := []ender{
		{"a member's removal", "remove_member", func(t *testing.T, d tenancyDB, hh, owner, member uuid.UUID) error {
			_, err := call[bool](t, d, hh, `SELECT public.remove_member($1, $2, $3, now())`, hh, member, owner)
			return err
		}},
		{"a password reset", "reset_member_password", func(t *testing.T, d tenancyDB, hh, owner, member uuid.UUID) error {
			_, err := d.superuser.Exec(t.Context(), `INSERT INTO password_resets (token_hash, member_id, household_id, created_at, expires_at)
				VALUES (sha256('link'::bytea), $1, $2, now() - interval '1 minute', now() + interval '1 hour')`, member, hh)
			require.NoError(t, err)
			link := sha256.Sum256([]byte("link"))
			ok, err := call[bool](t, d, hh, `SELECT public.reset_member_password($1, $2, $3, '$argon2id$new')`, hh, member, link[:])
			if err == nil {
				assert.True(t, ok)
			}
			return err
		}},
	}
	for _, e := range enders {
		t.Run(e.name, func(t *testing.T) {
			d := newTenancyDB(t)
			hh, owner := d.household(t, "a@example.com")
			member, device, session := d.memberWithADeviceAndSession(t, hh)

			// Somebody holds the device, as a sign-in that renews it would.
			holder, err := d.superuser.Begin(t.Context())
			require.NoError(t, err)
			_, err = holder.Exec(t.Context(), `SELECT 1 FROM devices WHERE id = $1 FOR UPDATE`, device)
			require.NoError(t, err)

			done := make(chan error, 1)
			go func() { done <- e.run(t, d, hh, owner, member) }()
			d.waitsForALock(t, e.fragment)
			assert.True(t, d.sessionIsFree(t, session), "waiting for the device, it holds no session yet")
			require.NoError(t, holder.Commit(t.Context()))
			require.NoError(t, <-done)
			var left int
			require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT count(*) FROM sessions WHERE member_id = $1`, member).Scan(&left))
			assert.Zero(t, left, "and then the session ended")
		})
	}
}

// A session without a device is given one, once, by the owner's function that
// only the transaction's own household may call; it works through the tenant
// policies alone.
func TestASessionWithoutADeviceIsAdoptedThroughTheTenantPolicies(t *testing.T) {
	setup := func(t *testing.T) (d tenancyDB, hh, other, member uuid.UUID, token []byte) {
		d = newTenancyDB(t)
		hh, member = d.household(t, "a@example.com")
		other, _ = d.household(t, "b@example.com")
		token = d.session(t, hh, member, "an old session")
		return
	}
	adopt := func(t *testing.T, d tenancyDB, in uuid.UUID, token []byte, id uuid.UUID) (bool, error) {
		var adopted bool
		err := d.inHousehold(t, in, func(ctx context.Context) error {
			var err error
			adopted, err = NewDeviceRepository().AdoptSession(ctx, token, id, time.Now())
			return err
		})
		return adopted, err
	}

	t.Run("adopted once", func(t *testing.T) {
		d, hh, other, member, token := setup(t)
		id := uuid.Must(uuid.NewV7())
		ok, err := adopt(t, d, other, token, id)
		require.NoError(t, err)
		assert.False(t, ok, "another household's transaction cannot")
		ok, err = adopt(t, d, hh, token, id)
		require.NoError(t, err)
		require.True(t, ok)
		var onSession uuid.UUID
		var browser, system string
		var marked bool
		require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT s.device_id, d.browser, d.system, d.marker_hash IS NOT NULL
			FROM sessions s JOIN devices d ON d.id = s.device_id WHERE s.token_hash = $1 AND d.member_id = $2`, token, member).Scan(&onSession, &browser, &system, &marked))
		assert.Equal(t, id, onSession)
		assert.Equal(t, "other", browser)
		assert.Equal(t, "other", system)
		assert.False(t, marked, "no marker: a sign-in on it is an ordinary one")
		ok, err = adopt(t, d, hh, token, uuid.Must(uuid.NewV7()))
		require.NoError(t, err)
		assert.False(t, ok, "a session that has a device keeps it")
		assert.Equal(t, 1, count(t, t.Context(), d.superuser, `SELECT count(*) FROM devices WHERE member_id = $1`, member))
	})
	t.Run("with no owner policy", func(t *testing.T) {
		d, hh, _, _, token := setup(t)
		d.dropOwnerPolicies(t, func(string) bool { return false })
		ok, err := adopt(t, d, hh, token, uuid.Must(uuid.NewV7()))
		require.NoError(t, err)
		assert.True(t, ok, "the tenant policies are all it relies on")
	})
	t.Run("without the tenant policy nothing is adopted", func(t *testing.T) {
		d, hh, _, _, token := setup(t)
		d.dropOwnerPolicies(t, func(string) bool { return false })
		_, err := d.owner.Exec(t.Context(), `DROP POLICY devices_household ON devices`)
		require.NoError(t, err)
		ok, err := adopt(t, d, hh, token, uuid.Must(uuid.NewV7()))
		if err == nil {
			assert.False(t, ok)
		}
		assert.Zero(t, count(t, t.Context(), d.superuser, `SELECT count(*) FROM devices`))
	})
}
