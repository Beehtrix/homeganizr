package postgres

import (
	"bytes"
	"context"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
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
	// functions, whose SECURITY DEFINER runs as it, and the types (enums, domains, ranges, and composites that are
	// not a table's row type).
	var strangers int
	require.NoError(t, d.superuser.QueryRow(ctx, `SELECT
		(SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S') AND c.relowner <> (SELECT oid FROM pg_roles WHERE rolname = $1))
		+ (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
			WHERE n.nspname = 'public' AND p.proowner <> (SELECT oid FROM pg_roles WHERE rolname = $1))
		+ (SELECT count(*) FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
			WHERE n.nspname = 'public' AND t.typtype IN ('e', 'd', 'r', 'c')
			AND (t.typtype <> 'c' OR (SELECT c.relkind FROM pg_class c WHERE c.oid = t.typrelid) = 'c')
			AND t.typowner <> (SELECT oid FROM pg_roles WHERE rolname = $1))`, user).Scan(&strangers))
	assert.Zero(t, strangers, "every table, function and type of the schema is owned by the migration role")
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
			policies: []string{"sessions_sweep_read ON sessions", "sessions_sweep_lock ON sessions", "sessions_sweep_delete ON sessions"},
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
			name: "stale devices",
			seed: func(t *testing.T, d tenancyDB) {
				hh, member := seeded(t, d)
				_, err := d.superuser.Exec(t.Context(), `INSERT INTO devices (id, household_id, member_id, marker_hash, browser, system, created_at, last_used_at)
					VALUES (gen_random_uuid(), $1, $2, sha256('stale'::bytea), 'other', 'other', now() - interval '100 days', now() - interval '91 days')`, hh, member)
				require.NoError(t, err)
			},
			run: called(`SELECT public.sweep_stale_devices()`),
			left: func(t *testing.T, d tenancyDB) int {
				return count(t, t.Context(), d.superuser, `SELECT count(*) FROM devices`)
			},
			policies: []string{"devices_sweep_read ON devices", "devices_sweep_lock ON devices", "devices_sweep_delete ON devices"},
		},
		{
			name: "households due to roll forward",
			seed: func(t *testing.T, d tenancyDB) {
				hh, _ := seeded(t, d)
				_, err := d.superuser.Exec(t.Context(), `UPDATE households SET roll_forward_at = now() - interval '1 hour' WHERE id = $1`, hh)
				require.NoError(t, err)
			},
			// The function returns the households themselves: assert on the one
			// returned, not on how many rows the table holds.
			run: func(t *testing.T, d tenancyDB) int {
				t.Helper()
				var want uuid.UUID
				require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT id FROM households`).Scan(&want))
				rows, err := d.app.Query(t.Context(), `SELECT * FROM public.households_to_roll_forward()`)
				require.NoError(t, err)
				got, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
				require.NoError(t, err)
				for _, id := range got {
					assert.Equal(t, want, id, "the household that is due")
				}
				return len(got)
			},
			left: func(t *testing.T, d tenancyDB) int {
				return count(t, t.Context(), d.superuser, `SELECT count(*) FROM households WHERE roll_forward_at <= now()`)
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

// The session sweep's lock policy is needed on its own, and it is the
// owner's alone: without it, the read and delete policies still in place,
// the sweep takes nothing; and the application role still cannot lock
// another household's sessions, expired or not.
func TestTheSessionSweepLockPolicyIsNeededAndTheOwnersAlone(t *testing.T) {
	seed := func(t *testing.T, d tenancyDB) (a, b uuid.UUID) {
		t.Helper()
		a, _ = d.household(t, "a@example.com")
		b, memberB := d.household(t, "b@example.com")
		d.session(t, b, memberB, "live b")
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO sessions (token_hash, member_id, household_id, expires_at)
			VALUES (sha256('ended b'::bytea), $1, $2, now() - interval '1 second')`, memberB, b)
		require.NoError(t, err)
		return a, b
	}

	t.Run("without only the lock policy the sweep takes nothing", func(t *testing.T) {
		d := newTenancyDB(t)
		seed(t, d)
		_, err := d.owner.Exec(t.Context(), `DROP POLICY sessions_sweep_lock ON sessions`)
		require.NoError(t, err)
		var n int64
		require.NoError(t, d.app.QueryRow(t.Context(), `SELECT public.sweep_expired_sessions()`).Scan(&n))
		assert.Zero(t, n, "the owner sees the expired session but cannot lock it")
		assert.Equal(t, 2, count(t, t.Context(), d.superuser, `SELECT count(*) FROM sessions`), "and no row is touched")
	})

	t.Run("the application role cannot lock another household's sessions", func(t *testing.T) {
		d := newTenancyDB(t)
		a, _ := seed(t, d)
		var roles []string
		require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT array_agg(r.rolname ORDER BY r.rolname)
			FROM pg_policy pol JOIN pg_roles r ON r.oid = ANY (pol.polroles)
			WHERE pol.polname = 'sessions_sweep_lock' AND pol.polrelid = 'sessions'::regclass`).Scan(&roles))
		var owner string
		require.NoError(t, d.owner.QueryRow(t.Context(), `SELECT current_user`).Scan(&owner))
		// This catalog check is what catches the policy opened to every role: the lock counts below would stay 0.
		assert.Equal(t, []string{owner}, roles, "the lock policy names the owner and no other role")

		const lockAll = `SELECT count(*) FROM (SELECT 1 FROM sessions FOR UPDATE) AS locked`
		const lockExpired = `SELECT count(*) FROM (SELECT 1 FROM sessions WHERE expires_at <= now() FOR UPDATE) AS locked`
		d.asApp(t, t.Context(), func(tx pgx.Tx) {
			assert.Zero(t, count(t, t.Context(), tx, lockAll), "nothing presented: no session to lock")
			assert.Zero(t, count(t, t.Context(), tx, lockExpired), "not even an expired one")
		})
		for _, sql := range []string{lockAll, lockExpired} {
			n, err := call[int64](t, d, a, sql)
			require.NoError(t, err)
			assert.Zero(t, n, "household a locks none of b's sessions: %s", sql)
		}
	})
}

// definerCoverage says, for every SECURITY DEFINER function of the schema,
// which test shows what it needs from the owner role: a function that runs as
// the owner works under forced row-level security only through a policy that
// names the owner (a "TO CURRENT_USER" policy) or through the tenant policies,
// which bind the owner too, and a missing policy shows only as a function
// that does less than it should. Adding such a function means adding it here,
// with the test that covers it.
var definerCoverage = map[string]string{
	// Sweeps: TestEveryOwnerSweepNeedsItsOwnerPolicies.
	"sweep_expired_sessions":                "sweep: sessions_sweep_*",
	"sweep_expired_household_confirmations": "sweep: pending_confirmations_sweep_*",
	"sweep_expired_password_resets":         "sweep: password_resets_sweep_*",
	"households_to_roll_forward":            "sweep: households_roll_forward_read",
	"sweep_stale_devices":                   "sweep: devices_sweep_*",
	"remove_device":                         "tenant policies only (devices_household)",
	"sign_out_other_devices":                "tenant policies only (devices_household): TestSigningOutOtherDevicesMarksThemInOneStatement",
	"adopt_session_device":                  "tenant policies only (sessions_household, devices_household): TestASessionWithoutADeviceIsAdoptedThroughTheTenantPolicies",
	// TestPasswordResetFunctionsNeedTheirOwnerPolicies.
	"issue_password_reset":      "owner policies: password_resets_owner_insert, password_resets_owner_read (RETURNING reads the new row)",
	"reset_member_password":     "owner policies: password_resets_owner_read, password_resets_owner_delete, devices_household (TestDeviceMarkingRelaysOnTheTenantPolicy)",
	"supersede_password_resets": "owner policies: password_resets_owner_read, password_resets_owner_delete",
	"remove_member":             "owner policies: password_resets_owner_read, password_resets_owner_delete; devices_household (TestDeviceMarkingRelaysOnTheTenantPolicy)",
	"hold_credential_verifier":  "tenant policies only (credentials_household)",
	"remove_room":               "tenant policies only",
	"withdraw_invite":           "tenant policies only",
	"claim_invite":              "tenant policies only",
	// A change of the time zone adds one to its members' versions
	// (tenant policy members_tenant): TestEveryChangeThatMeShowsRaisesItsVersion.
	"household_zone_moves_members": "tenant policies only (members_tenant): TestAZoneChangeLeavesTheVersionsOfAnotherHouseholdAsTheyWere",
}

func TestEverySecurityDefinerFunctionHasDeclaredCoverage(t *testing.T) {
	d := newTenancyDB(t)
	rows, err := d.superuser.Query(t.Context(), `SELECT DISTINCT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
		WHERE n.nspname = 'public' AND p.prosecdef ORDER BY 1`)
	require.NoError(t, err)
	found, err := pgx.CollectRows(rows, pgx.RowTo[string])
	require.NoError(t, err)
	declared := make([]string, 0, len(definerCoverage))
	for name := range definerCoverage {
		declared = append(declared, name)
	}
	assert.ElementsMatch(t, declared, found,
		"every SECURITY DEFINER function in public needs an entry in definerCoverage saying which test covers what it needs from the owner role (and an entry for a function that is gone must go)")
}

// ownerPolicies lists every policy that names the migration role, as
// "name ON table".
func (d tenancyDB) ownerPolicies(t *testing.T) []string {
	t.Helper()
	var owner string
	require.NoError(t, d.owner.QueryRow(t.Context(), `SELECT current_user`).Scan(&owner))
	rows, err := d.superuser.Query(t.Context(), `SELECT pol.polname || ' ON ' || pol.polrelid::regclass::text
		FROM pg_policy pol WHERE (SELECT oid FROM pg_roles WHERE rolname = $1) = ANY (pol.polroles) ORDER BY 1`, owner)
	require.NoError(t, err)
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	require.NoError(t, err)
	require.NotEmpty(t, names, "the migrations gave the owner policies")
	return names
}

// dropOwnerPolicies drops, as the owner, every policy that names it except
// those for which keep is true.
func (d tenancyDB) dropOwnerPolicies(t *testing.T, keep func(policy string) bool) {
	t.Helper()
	for _, p := range d.ownerPolicies(t) {
		if keep(p) {
			continue
		}
		_, err := d.owner.Exec(t.Context(), "DROP POLICY "+p)
		require.NoError(t, err, p)
	}
}

// call runs one SELECT in a household transaction as the application role
// and scans its single value.
func call[T any](t *testing.T, d tenancyDB, hh uuid.UUID, sql string, args ...any) (T, error) {
	t.Helper()
	var out T
	err := d.inHousehold(t, hh, func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		if err != nil {
			return err
		}
		return tx.QueryRow(ctx, sql, args...).Scan(&out)
	})
	return out, err
}

// The functions that touch password_resets run as the owner, and that table's
// only household-scoped policies for the owner are password_resets_owner_*.
// Each one is called twice, with them and without them. The three owner
// policies are dropped together; hold_credential_verifier, which does not
// read password_resets at all, and the other three soft-deletion functions
// are shown not to need any owner policy.
func TestPasswordResetFunctionsNeedTheirOwnerPolicies(t *testing.T) {
	isOwnerPasswordResetPolicy := func(p string) bool { return strings.HasPrefix(p, "password_resets_owner_") }
	// fixture: a household with its owner (credentials '$argon2id$x') and a second member with credentials.
	type fixture struct {
		d              tenancyDB
		hh, owner, sam uuid.UUID
	}
	setup := func(t *testing.T) fixture {
		d := newTenancyDB(t)
		hh, owner := d.household(t, "a@example.com")
		sam := uuid.Must(uuid.NewV7())
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO members (id, household_id, name, colour, language, owner) VALUES ($1, $2, 'Pat', 'sky', 'en', false)`, sam, hh)
		require.NoError(t, err)
		_, err = d.superuser.Exec(t.Context(), `INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES ($1, $2, 'sam@example.com', '$argon2id$x')`, sam, hh)
		require.NoError(t, err)
		return fixture{d, hh, owner, sam}
	}
	link := func(t *testing.T, f fixture, member uuid.UUID, seed string, age string) []byte {
		t.Helper()
		var h []byte
		require.NoError(t, f.d.superuser.QueryRow(t.Context(), `INSERT INTO password_resets (token_hash, member_id, household_id, created_at, expires_at)
			VALUES (sha256($1::bytea), $2, $3, now() - $4::interval, now() + interval '1 hour') RETURNING token_hash`, seed, member, f.hh, age).Scan(&h))
		return h
	}
	resets := func(t *testing.T, f fixture) int {
		return count(t, t.Context(), f.d.superuser, `SELECT count(*) FROM password_resets`)
	}

	t.Run("issue_password_reset", func(t *testing.T) {
		f := setup(t)
		hash := make([]byte, 32)
		issued, err := call[*time.Time](t, f.d, f.hh, `SELECT public.issue_password_reset($1, $2, $3, 3600000000)`, f.hh, f.owner, hash)
		require.NoError(t, err)
		assert.NotNil(t, issued, "with the owner policies")
		assert.Equal(t, 1, resets(t, f))

		f = setup(t)
		f.d.dropOwnerPolicies(t, func(p string) bool { return !isOwnerPasswordResetPolicy(p) })
		_, err = call[*time.Time](t, f.d, f.hh, `SELECT public.issue_password_reset($1, $2, $3, 3600000000)`, f.hh, f.owner, hash)
		assert.Equal(t, insufficientPrivilege, pgCode(err), "without them the insert is refused")
		assert.Zero(t, resets(t, f))
	})

	t.Run("reset_member_password", func(t *testing.T) {
		f := setup(t)
		hash := link(t, f, f.owner, "one", "1 minute")
		ok, err := call[bool](t, f.d, f.hh, `SELECT public.reset_member_password($1, $2, $3, '$argon2id$new')`, f.hh, f.owner, hash)
		require.NoError(t, err)
		assert.True(t, ok, "with the owner policies")
		assert.Zero(t, resets(t, f))

		f = setup(t)
		hash = link(t, f, f.owner, "one", "1 minute")
		f.d.dropOwnerPolicies(t, func(p string) bool { return !isOwnerPasswordResetPolicy(p) })
		ok, err = call[bool](t, f.d, f.hh, `SELECT public.reset_member_password($1, $2, $3, '$argon2id$new')`, f.hh, f.owner, hash)
		require.NoError(t, err)
		assert.False(t, ok, "without them the link cannot be found, so no password changes")
		assert.Equal(t, 1, resets(t, f))
		assert.Equal(t, "$argon2id$x", func() string {
			var h string
			require.NoError(t, f.d.superuser.QueryRow(t.Context(), `SELECT password_hash FROM credentials WHERE member_id = $1`, f.owner).Scan(&h))
			return h
		}())
	})

	t.Run("supersede_password_resets", func(t *testing.T) {
		f := setup(t)
		link(t, f, f.owner, "old", "10 minutes")
		newest := link(t, f, f.owner, "new", "1 minute")
		n, err := call[int64](t, f.d, f.hh, `SELECT public.supersede_password_resets($1, $2)`, f.hh, newest)
		require.NoError(t, err)
		assert.Equal(t, int64(1), n, "with the owner policies the older link goes")
		assert.Equal(t, 1, resets(t, f))

		f = setup(t)
		link(t, f, f.owner, "old", "10 minutes")
		newest = link(t, f, f.owner, "new", "1 minute")
		f.d.dropOwnerPolicies(t, func(p string) bool { return !isOwnerPasswordResetPolicy(p) })
		n, err = call[int64](t, f.d, f.hh, `SELECT public.supersede_password_resets($1, $2)`, f.hh, newest)
		require.NoError(t, err)
		assert.Zero(t, n, "without them it sees no link")
		assert.Equal(t, 2, resets(t, f), "and the older link stays valid")
	})

	t.Run("remove_member deletes the member's links through password_resets_owner_read and _delete", func(t *testing.T) {
		f := setup(t)
		link(t, f, f.sam, "sam", "1 minute")
		// It needs two owner policies and no other (a DELETE with a WHERE also reads the rows): all the rest are gone.
		f.d.dropOwnerPolicies(t, func(p string) bool {
			return strings.HasPrefix(p, "password_resets_owner_delete ") || strings.HasPrefix(p, "password_resets_owner_read ")
		})
		ok, err := call[bool](t, f.d, f.hh, `SELECT public.remove_member($1, $2, $3, now())`, f.hh, f.sam, f.owner)
		require.NoError(t, err)
		assert.True(t, ok)
		assert.Zero(t, resets(t, f), "with the owner policies the removed member's link is gone")

		f = setup(t)
		link(t, f, f.sam, "sam", "1 minute")
		f.d.dropOwnerPolicies(t, func(p string) bool { return !isOwnerPasswordResetPolicy(p) })
		ok, err = call[bool](t, f.d, f.hh, `SELECT public.remove_member($1, $2, $3, now())`, f.hh, f.sam, f.owner)
		require.NoError(t, err)
		assert.True(t, ok, "the member is removed all the same")
		assert.Equal(t, 1, resets(t, f), "but without the policy the link is left behind")
	})

	// Everything else runs with no owner policy at all: only the tenant
	// policies (which bind the owner as they bind the application role)
	// give these functions their rows.
	t.Run("hold_credential_verifier relies on the tenant policies, not on password_resets_owner_*", func(t *testing.T) {
		f := setup(t)
		f.d.dropOwnerPolicies(t, func(string) bool { return false })
		held, err := call[bool](t, f.d, f.hh, `SELECT public.hold_credential_verifier($1, $2, '$argon2id$x')`, f.hh, f.owner)
		require.NoError(t, err)
		assert.True(t, held, "with every owner policy dropped it still holds the credential")

		_, err = f.d.owner.Exec(t.Context(), `DROP POLICY credentials_household ON credentials`)
		require.NoError(t, err)
		held, err = call[bool](t, f.d, f.hh, `SELECT public.hold_credential_verifier($1, $2, '$argon2id$x')`, f.hh, f.owner)
		require.NoError(t, err)
		assert.False(t, held, "the tenant policy it does rely on")
	})

	t.Run("remove_room, withdraw_invite and claim_invite rely on the tenant policies only", func(t *testing.T) {
		f := setup(t)
		room, withdrawn, claimed := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
		_, err := f.d.superuser.Exec(t.Context(), `INSERT INTO rooms (id, household_id, name, name_key, position) VALUES ($1, $2, 'Kitchen', 'kitchen', 0)`, room, f.hh)
		require.NoError(t, err)
		proof := bytes.Repeat([]byte{7}, 32)
		for id, email := range map[uuid.UUID]string{withdrawn: "w@example.com", claimed: "c@example.com"} {
			_, err = f.d.superuser.Exec(t.Context(), `INSERT INTO invites (id, household_id, token_hash, email, name, created_at, sent_at, expires_at)
				VALUES ($1, $2, sha256($3::bytea || $4::bytea), $5, 'Guest', now() - interval '1 minute', now() - interval '1 minute', now() + interval '1 day')`,
				id, f.hh, proof[:31], []byte{email[0]}, email)
			require.NoError(t, err)
		}
		f.d.dropOwnerPolicies(t, func(string) bool { return false })

		ok, err := call[bool](t, f.d, f.hh, `SELECT public.remove_room($1, $2, $3, now())`, f.hh, room, f.owner)
		require.NoError(t, err)
		assert.True(t, ok, "remove_room")
		ok, err = call[bool](t, f.d, f.hh, `SELECT public.withdraw_invite($1, $2, $3, now())`, f.hh, withdrawn, f.owner)
		require.NoError(t, err)
		assert.True(t, ok, "withdraw_invite")
		ok, err = call[bool](t, f.d, f.hh, `SELECT public.claim_invite($1, $2, $3)`, f.hh, claimed, append(append([]byte{}, proof[:31]...), 'c'))
		require.NoError(t, err)
		assert.True(t, ok, "claim_invite")
	})
}

// Removing a member and choosing a new password mark the member's devices
// and erase their markers' hashes in the same transaction. The marking runs
// as the owner and needs no owner policy: devices_household binds the owner
// as it binds the application role. Each function runs with every owner
// policy dropped, and the marking still happens; with the tenant policy
// dropped as well it does not.
func TestDeviceMarkingRelaysOnTheTenantPolicy(t *testing.T) {
	type fixture struct {
		d              tenancyDB
		hh, owner, sam uuid.UUID
		device         uuid.UUID
	}
	setup := func(t *testing.T) fixture {
		d := newTenancyDB(t)
		hh, owner := d.household(t, "a@example.com")
		sam := uuid.Must(uuid.NewV7())
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO members (id, household_id, name, colour, language, owner) VALUES ($1, $2, 'Pat', 'sky', 'en', false)`, sam, hh)
		require.NoError(t, err)
		_, err = d.superuser.Exec(t.Context(), `INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES ($1, $2, 'sam@example.com', '$argon2id$x')`, sam, hh)
		require.NoError(t, err)
		device := uuid.Must(uuid.NewV7())
		_, err = d.superuser.Exec(t.Context(), `INSERT INTO devices (id, household_id, member_id, marker_hash, browser, system, created_at, last_used_at)
			VALUES ($1, $2, $3, sha256('marker'::bytea), 'firefox', 'linux', now(), now())`, device, hh, sam)
		require.NoError(t, err)
		return fixture{d, hh, owner, sam, device}
	}
	marked := func(t *testing.T, f fixture) (removed bool, hashErased bool) {
		t.Helper()
		require.NoError(t, f.d.superuser.QueryRow(t.Context(), `SELECT removed_at IS NOT NULL, marker_hash IS NULL FROM devices WHERE id = $1`, f.device).Scan(&removed, &hashErased))
		return removed, hashErased
	}
	link := func(t *testing.T, f fixture) []byte {
		var h []byte
		require.NoError(t, f.d.superuser.QueryRow(t.Context(), `INSERT INTO password_resets (token_hash, member_id, household_id, created_at, expires_at)
			VALUES (sha256('link'::bytea), $1, $2, now() - interval '1 minute', now() + interval '1 hour') RETURNING token_hash`, f.sam, f.hh).Scan(&h))
		return h
	}
	// The reset's own owner policies are kept: they are what finds the link.
	keepResets := func(p string) bool { return strings.HasPrefix(p, "password_resets_owner_") }

	t.Run("remove_member", func(t *testing.T) {
		f := setup(t)
		f.d.dropOwnerPolicies(t, keepResets)
		ok, err := call[bool](t, f.d, f.hh, `SELECT public.remove_member($1, $2, $3, now())`, f.hh, f.sam, f.owner)
		require.NoError(t, err)
		require.True(t, ok)
		removed, erased := marked(t, f)
		assert.True(t, removed, "the device is marked with no owner policy of its own")
		assert.True(t, erased, "and its marker's hash is erased")
	})

	t.Run("reset_member_password", func(t *testing.T) {
		f := setup(t)
		hash := link(t, f)
		f.d.dropOwnerPolicies(t, keepResets)
		ok, err := call[bool](t, f.d, f.hh, `SELECT public.reset_member_password($1, $2, $3, '$argon2id$new')`, f.hh, f.sam, hash)
		require.NoError(t, err)
		require.True(t, ok)
		removed, erased := marked(t, f)
		assert.True(t, removed)
		assert.True(t, erased)
	})

	t.Run("without the tenant policy nothing is marked", func(t *testing.T) {
		f := setup(t)
		f.d.dropOwnerPolicies(t, keepResets)
		_, err := f.d.owner.Exec(t.Context(), `DROP POLICY devices_household ON devices`)
		require.NoError(t, err)
		ok, err := call[bool](t, f.d, f.hh, `SELECT public.remove_member($1, $2, $3, now())`, f.hh, f.sam, f.owner)
		require.NoError(t, err)
		require.True(t, ok)
		removed, _ := marked(t, f)
		assert.False(t, removed, "the policy it does rely on")
	})
}
