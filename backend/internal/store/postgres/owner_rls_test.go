package postgres

import (
	"net/url"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The migration role owns every table and every SECURITY DEFINER function, so
// whatever a definer function does, it does as that role. Row-level security is
// forced on the tables, which binds an owner, but never a superuser or a role
// with BYPASSRLS: were the test databases owned by one, a definer function
// without a policy for its owner would work in every test and fail in
// production. These tests keep the owner honest.

// The role the migrations ran as is a plain role, and forced row-level
// security binds it.
func TestTheMigrationRoleIsNotASuperuserAndTheTablesAreBoundByTheirPolicies(t *testing.T) {
	d := newTenancyDB(t)
	ctx := t.Context()

	var user string
	var isSuper, bypass, createRole, createDB, replication bool
	require.NoError(t, d.owner.QueryRow(ctx, `SELECT r.rolname, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb, r.rolreplication
		FROM pg_roles r WHERE r.rolname = current_user`).Scan(&user, &isSuper, &bypass, &createRole, &createDB, &replication))
	assert.False(t, isSuper, "not a superuser")
	assert.False(t, bypass, "no BYPASSRLS")
	assert.False(t, createRole || createDB || replication, "no CREATEROLE, CREATEDB or REPLICATION")

	owner, err := url.Parse(d.ownerURL)
	require.NoError(t, err)
	super, err2 := url.Parse(d.superURL)
	require.NoError(t, err2)
	assert.Equal(t, owner.User.Username(), user, "the role the test database is migrated as")
	assert.NotEqual(t, super.User.Username(), user, "and not the bootstrap superuser")

	// Everything the migrations made belongs to that role: the tables (and their sequences and views), and the
	// functions, whose SECURITY DEFINER runs as it.
	var strangers int
	require.NoError(t, d.superuser.QueryRow(ctx, `SELECT
		(SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S') AND c.relowner <> (SELECT oid FROM pg_roles WHERE rolname = $1))
		+ (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
			WHERE n.nspname = 'public' AND p.proowner <> (SELECT oid FROM pg_roles WHERE rolname = $1))`, user).Scan(&strangers))
	assert.Zero(t, strangers, "every table and function of the schema is owned by the migration role")
	var definers int
	require.NoError(t, d.superuser.QueryRow(ctx, `SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
		WHERE n.nspname = 'public' AND p.prosecdef`).Scan(&definers))
	assert.Positive(t, definers, "there are SECURITY DEFINER functions, which run as that owner")

	// Forced row-level security binds it: a row only the superuser can see is invisible to the owner, on a table with
	// no policy for the owner.
	hh, _ := d.household(t, "a@example.com")
	assert.Equal(t, 1, count(t, ctx, d.superuser, `SELECT count(*) FROM members WHERE household_id = $1`, hh), "the superuser sees the member")
	assert.Zero(t, count(t, ctx, d.owner, `SELECT count(*) FROM members WHERE household_id = $1`, hh), "the owner does not: forced row-level security binds it")
	_, err = d.owner.Exec(ctx, `INSERT INTO households (id, time_zone) VALUES ($1, 'UTC')`, uuid.New())
	assert.Equal(t, "42501", pgCode(err), "nor can it write what no policy lets it")
}

// Each owner sweep (a SECURITY DEFINER function that reads or deletes rows
// across households) works because the migration that made it gave its owner a
// policy. These tests run every sweep twice, on a database whose owner is not
// a superuser: with its policies it does its work; with them dropped it finds
// nothing and leaves the rows alone. That is the failure a missing owner
// policy would be, in tests as in production.
func TestEveryOwnerSweepNeedsItsOwnerPolicies(t *testing.T) {
	type sweep struct {
		name string
		// seed makes one row the sweep must take (an expired one).
		seed func(t *testing.T, d tenancyDB)
		// run calls the sweep as the application role and says how many rows it took or found.
		run func(t *testing.T, d tenancyDB) int
		// left counts the rows that remain, seen by the superuser.
		left func(t *testing.T, d tenancyDB) int
		// policies are what the sweep's migration gave its owner, as "name ON table".
		policies []string
	}
	called := func(sql string) func(t *testing.T, d tenancyDB) int {
		return func(t *testing.T, d tenancyDB) int {
			t.Helper()
			var n int64
			require.NoError(t, d.app.QueryRow(t.Context(), sql).Scan(&n))
			return int(n)
		}
	}
	seeded := func(t *testing.T, d tenancyDB) (uuid.UUID, uuid.UUID) {
		t.Helper()
		return d.household(t, "a@example.com")
	}
	sweeps := []sweep{
		{
			name: "expired sessions",
			seed: func(t *testing.T, d tenancyDB) {
				hh, member := seeded(t, d)
				_, err := d.superuser.Exec(t.Context(), `INSERT INTO sessions (token_hash, member_id, household_id, expires_at)
					VALUES (sha256('ended'::bytea), $1, $2, now() - interval '1 second')`, member, hh)
				require.NoError(t, err)
			},
			run: called(`SELECT public.sweep_expired_sessions()`),
			left: func(t *testing.T, d tenancyDB) int {
				return count(t, t.Context(), d.superuser, `SELECT count(*) FROM sessions`)
			},
			policies: []string{"sessions_sweep_read ON sessions", "sessions_sweep_delete ON sessions"},
		},
		{
			name: "expired pending confirmations",
			seed: func(t *testing.T, d tenancyDB) {
				_, err := d.superuser.Exec(t.Context(), `INSERT INTO pending_household_confirmations
					(token_hash, email, name, password_hash, language, time_zone, created_at, expires_at)
					VALUES (sha256('expired'::bytea), 'e@example.com', 'Expired', '$argon2id$fixture', 'en', 'UTC',
						now() - interval '25 hours', now() - interval '1 hour')`)
				require.NoError(t, err)
			},
			run: called(`SELECT public.sweep_expired_household_confirmations()`),
			left: func(t *testing.T, d tenancyDB) int {
				return count(t, t.Context(), d.superuser, `SELECT count(*) FROM pending_household_confirmations`)
			},
			policies: []string{
				"pending_confirmations_sweep_read ON pending_household_confirmations",
				"pending_confirmations_sweep_lock ON pending_household_confirmations",
				"pending_confirmations_sweep_delete ON pending_household_confirmations",
			},
		},
		{
			name: "expired password resets",
			seed: func(t *testing.T, d tenancyDB) {
				hh, member := seeded(t, d)
				_, err := d.superuser.Exec(t.Context(), `INSERT INTO password_resets (token_hash, member_id, household_id, expires_at)
					VALUES (sha256('expired'::bytea), $1, $2, now() + interval '1 hour')`, member, hh)
				require.NoError(t, err)
				_, err = d.superuser.Exec(t.Context(), `UPDATE password_resets SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second'`)
				require.NoError(t, err)
			},
			run: called(`SELECT public.sweep_expired_password_resets()`),
			left: func(t *testing.T, d tenancyDB) int {
				return count(t, t.Context(), d.superuser, `SELECT count(*) FROM password_resets`)
			},
			policies: []string{
				"password_resets_sweep_read ON password_resets",
				"password_resets_sweep_lock ON password_resets",
				"password_resets_sweep_delete ON password_resets",
			},
		},
		{
			name: "households due to roll forward",
			seed: func(t *testing.T, d tenancyDB) {
				hh, _ := seeded(t, d)
				_, err := d.superuser.Exec(t.Context(), `UPDATE households SET roll_forward_at = now() - interval '1 hour' WHERE id = $1`, hh)
				require.NoError(t, err)
			},
			run: called(`SELECT count(*) FROM public.households_to_roll_forward()`),
			left: func(t *testing.T, d tenancyDB) int {
				return count(t, t.Context(), d.superuser, `SELECT count(*) FROM households`)
			},
			policies: []string{"households_roll_forward_read ON households"},
		},
	}
	for _, s := range sweeps {
		t.Run(s.name+" with the owner's policies", func(t *testing.T) {
			d := newTenancyDB(t)
			s.seed(t, d)
			assert.Equal(t, 1, s.run(t, d), "the sweep takes the expired row")
		})
		t.Run(s.name+" without the owner's policies", func(t *testing.T) {
			d := newTenancyDB(t)
			s.seed(t, d)
			before := s.left(t, d)
			require.Positive(t, before)
			for _, p := range s.policies {
				_, err := d.owner.Exec(t.Context(), "DROP POLICY "+p)
				require.NoError(t, err, p)
			}
			assert.Zero(t, s.run(t, d), "the owner, bound by forced row-level security, sees nothing to sweep")
			assert.Equal(t, before, s.left(t, d), "and no row is touched")
		})
	}
}
