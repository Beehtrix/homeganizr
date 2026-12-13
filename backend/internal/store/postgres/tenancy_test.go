package postgres

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/lookup"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
	"github.com/homeganizr/homeganizr/backend/internal/testdb"
)

// These tests prove the tenancy rules against a real PostgreSQL, connected
// as the application role, the way serve connects.

var testPoolCfg = PoolConfig{
	MaxConns:                 4,
	MaxConnLifetime:          time.Minute,
	StatementTimeout:         5 * time.Second,
	IdleInTransactionTimeout: 5 * time.Second,
}

// tenancyDB is a migrated database, migrated and owned by the owner role (not
// a superuser, bound by the forced policies), with a pool for each of three
// roles: the application role (app), the owner (owner: what the migrations
// and the SECURITY DEFINER functions run as) and the bootstrap superuser
// (superuser), which skips row-level security and is for raw seeding and
// inspection that looks past the policies on purpose.
type tenancyDB struct {
	ownerURL, superURL, appURL string
	app, owner, superuser      *pgxpool.Pool
}

func newTenancyDB(t *testing.T) tenancyDB {
	t.Helper()
	ownerURL, appURL := testdb.Migrated(t)
	return openTenancyDB(t, ownerURL, appURL)
}

// openTenancyDB opens the three pools on a database already migrated as the
// owner role.
func openTenancyDB(t *testing.T, ownerURL, appURL string) tenancyDB {
	t.Helper()
	superURL := testdb.SuperuserURL(t, ownerURL)
	pool := func(url string) *pgxpool.Pool {
		p, err := NewPool(t.Context(), url, testPoolCfg)
		require.NoError(t, err)
		t.Cleanup(p.Close)
		return p
	}
	return tenancyDB{
		ownerURL: ownerURL, superURL: superURL, appURL: appURL,
		app: pool(appURL), owner: pool(ownerURL), superuser: pool(superURL),
	}
}

// household creates a household with one owner and its credentials, through
// the transactor as the application role, the way the app does. It returns
// the household and member ids.
func (d tenancyDB) household(t *testing.T, email string) (uuid.UUID, uuid.UUID) {
	t.Helper()
	hh, member := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	err := NewTransactor(d.app).Do(tenant.With(t.Context(), hh), func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO households (id, time_zone) VALUES ($1, 'Europe/Paris')`, hh); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO members (id, household_id, name, colour, language, owner) VALUES ($1, $2, 'Sam', 'magenta', 'en', true)`, member, hh); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES ($1, $2, $3, '$argon2id$x')`, member, hh, email)
		return err
	})
	require.NoError(t, err)
	return hh, member
}

func pgCode(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return pgErr.Code
	}
	return ""
}

const (
	insufficientPrivilege = "42501"
	codeUniqueViolation   = "23505"
	checkViolation        = "23514"
)

func count(t *testing.T, ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, sql string, args ...any) int {
	t.Helper()
	var n int
	require.NoError(t, q.QueryRow(ctx, sql, args...).Scan(&n))
	return n
}

// A query without the setting sees no household row and can write none:
// outside the transactor, and inside an identity transaction.
func TestAQueryWithoutTheHouseholdSettingSeesNothing(t *testing.T) {
	d := newTenancyDB(t)
	d.household(t, "a@example.com")
	ctx := t.Context()
	require.Equal(t, 1, count(t, ctx, d.superuser, `SELECT count(*) FROM households`), "the row exists")

	assert.Zero(t, count(t, ctx, d.app, `SELECT count(*) FROM households`))
	assert.Zero(t, count(t, ctx, d.app, `SELECT count(*) FROM members`))
	_, err := d.app.Exec(ctx, `INSERT INTO households (id, time_zone) VALUES ($1, 'UTC')`, uuid.Must(uuid.NewV7()))
	assert.Equal(t, insufficientPrivilege, pgCode(err), "new row violates row-level security")

	require.NoError(t, NewIdentityTransactor(d.app).Do(lookup.WithEmail(ctx, "a@example.com"), func(ctx context.Context) error {
		tx, err := identityTx(ctx)
		require.NoError(t, err)
		assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM households`))
		assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM members`))
		assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(*) FROM credentials`), "the credential of the email presented is reachable")
		return nil
	}))
}

// The setting is local to the transaction: on the very same connection,
// once the transaction is over, it is gone and nothing is visible.
func TestTheHouseholdSettingDoesNotOutliveItsTransaction(t *testing.T) {
	d := newTenancyDB(t)
	cfg := testPoolCfg
	cfg.MaxConns = 1
	one, err := NewPool(t.Context(), d.appURL, cfg)
	require.NoError(t, err)
	t.Cleanup(one.Close)
	hh, _ := d.household(t, "a@example.com")

	ctx := tenant.With(t.Context(), hh)
	require.NoError(t, NewTransactor(one).Do(ctx, func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(*) FROM households`))
		return nil
	}))
	var setting *string
	require.NoError(t, one.QueryRow(t.Context(), `SELECT NULLIF(current_setting('app.household_id', true), '')`).Scan(&setting))
	assert.Nil(t, setting)
	assert.Zero(t, count(t, t.Context(), one, `SELECT count(*) FROM households`))

	// A failed transaction leaves nothing behind either.
	boom := errors.New("boom")
	require.ErrorIs(t, NewTransactor(one).Do(ctx, func(context.Context) error { return boom }), boom)
	require.NoError(t, one.QueryRow(t.Context(), `SELECT NULLIF(current_setting('app.household_id', true), '')`).Scan(&setting))
	assert.Nil(t, setting)
}

// Household A's transaction cannot read or write household B's rows, even
// when its queries name B's ids explicitly.
func TestAHouseholdTransactionCannotReachAnotherHousehold(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	b, memberB := d.household(t, "b@example.com")

	err := NewTransactor(d.app).Do(tenant.With(t.Context(), a), func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(*) FROM households`))
		assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(*) FROM members`))
		assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM households WHERE id = $1`, b))
		assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM members WHERE household_id = $1 OR id = $2`, b, memberB))

		tag, err := tx.Exec(ctx, `UPDATE members SET language = 'fr' WHERE id = $1`, memberB)
		require.NoError(t, err)
		assert.Zero(t, tag.RowsAffected(), "another household's member cannot be updated")
		return nil
	})
	require.NoError(t, err)

	for name, sql := range map[string]string{
		"a member into another household": `INSERT INTO members (id, household_id, name, colour, language) VALUES (gen_random_uuid(), $1, 'X', 'lime', 'en')`,
		"another household":               `INSERT INTO households (id, time_zone) VALUES ($1, 'UTC')`,
	} {
		t.Run(name, func(t *testing.T) {
			target := b
			if name == "another household" {
				target = uuid.Must(uuid.NewV7())
			}
			err := NewTransactor(d.app).Do(tenant.With(t.Context(), a), func(ctx context.Context) error {
				tx, err := householdTx(ctx)
				require.NoError(t, err)
				_, err = tx.Exec(ctx, sql, target)
				return err
			})
			assert.Equal(t, insufficientPrivilege, pgCode(err), "new row violates row-level security")
		})
	}

	var lang string
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT language FROM members WHERE id = $1`, memberB).Scan(&lang))
	assert.Equal(t, "en", lang, "B's member is untouched")
}

// The application role cannot switch the policies off, change them, or step
// around them.
func TestTheApplicationRoleCannotDisableOrBypassThePolicies(t *testing.T) {
	d := newTenancyDB(t)
	d.household(t, "a@example.com")
	owner, err := url.Parse(d.ownerURL)
	require.NoError(t, err)
	super, err := url.Parse(d.superURL)
	require.NoError(t, err)

	for _, sql := range []string{
		`ALTER TABLE households DISABLE ROW LEVEL SECURITY`,
		`ALTER TABLE members NO FORCE ROW LEVEL SECURITY`,
		`ALTER TABLE credentials DISABLE ROW LEVEL SECURITY`,
		`ALTER TABLE sessions NO FORCE ROW LEVEL SECURITY`,
		`DROP POLICY credentials_sign_in ON credentials`,
		`ALTER POLICY sessions_household ON sessions USING (true)`,
		`CREATE POLICY everything ON credentials USING (true)`,
		`DROP FUNCTION sweep_expired_sessions()`,
		`CREATE OR REPLACE FUNCTION sweep_expired_sessions() RETURNS bigint LANGUAGE sql AS $$ SELECT 0::bigint $$`,
		`DROP POLICY households_tenant ON households`,
		`ALTER POLICY members_tenant ON members USING (true)`,
		`CREATE POLICY everything ON households USING (true)`,
		`ALTER TABLE households OWNER TO CURRENT_USER`,
		`TRUNCATE households`,
		`DELETE FROM households`,
		`ALTER ROLE CURRENT_USER BYPASSRLS`,
		`SET ROLE ` + pgx.Identifier{owner.User.Username()}.Sanitize(),
		`SET SESSION AUTHORIZATION ` + pgx.Identifier{owner.User.Username()}.Sanitize(),
		`SET ROLE ` + pgx.Identifier{super.User.Username()}.Sanitize(),
		`SET SESSION AUTHORIZATION ` + pgx.Identifier{super.User.Username()}.Sanitize(),
		`CREATE TABLE sneaky (id int)`,
	} {
		t.Run(sql, func(t *testing.T) {
			conn, err := d.app.Acquire(t.Context())
			require.NoError(t, err)
			defer conn.Release()
			_, err = conn.Exec(t.Context(), sql)
			assert.Equal(t, insufficientPrivilege, pgCode(err), "%v", err)
		})
	}

	t.Run("row_security off", func(t *testing.T) {
		conn, err := d.app.Acquire(t.Context())
		require.NoError(t, err)
		defer conn.Release()
		tx, err := conn.Begin(t.Context())
		require.NoError(t, err)
		defer func() { _ = tx.Rollback(t.Context()) }()
		_, err = tx.Exec(t.Context(), `SET LOCAL row_security = off`)
		require.NoError(t, err)
		_, err = tx.Exec(t.Context(), `SELECT * FROM households`)
		assert.Equal(t, insufficientPrivilege, pgCode(err), "a query the policies would filter fails instead")
	})
}

// The database enforces the identity and member rules itself.
func TestTheSchemaEnforcesUniqueness(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "sam@example.com")
	b, memberB := d.household(t, "alex@example.com")

	t.Run("an email belongs to one member", func(t *testing.T) {
		err := NewTransactor(d.app).Do(tenant.With(t.Context(), b), func(ctx context.Context) error {
			tx, err := householdTx(ctx)
			require.NoError(t, err)
			_, err = tx.Exec(ctx, `UPDATE credentials SET email = email`) // no UPDATE right
			assert.Equal(t, insufficientPrivilege, pgCode(err))
			return nil
		})
		require.Error(t, err, "the failed statement aborted the transaction")
		other := uuid.Must(uuid.NewV7())
		err = NewTransactor(d.app).Do(tenant.With(t.Context(), b), func(ctx context.Context) error {
			tx, err := householdTx(ctx)
			require.NoError(t, err)
			if _, err := tx.Exec(ctx, `INSERT INTO members (id, household_id, name, colour, language) VALUES ($1, $2, 'Kim', 'lime', 'en')`, other, b); err != nil {
				return err
			}
			// Stored and compared in the normalised form the server makes.
			_, err = tx.Exec(ctx, `INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES ($1, $2, 'sam@example.com', '$argon2id$x')`, other, b)
			return err
		})
		assert.Equal(t, codeUniqueViolation, pgCode(err))
	})

	t.Run("an email is stored lower-cased", func(t *testing.T) {
		insert := func(email string) error {
			member := uuid.Must(uuid.NewV7())
			_, err := d.superuser.Exec(t.Context(), `INSERT INTO members (id, household_id, name, colour, language) VALUES ($1, $2, 'Lou', 'sky', 'en')`, member, b)
			require.NoError(t, err)
			_, err = d.superuser.Exec(t.Context(), `INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES ($1, $2, $3, '$argon2id$x')`, member, b, email)
			if err != nil {
				_, derr := d.superuser.Exec(t.Context(), `DELETE FROM members WHERE id = $1`, member)
				require.NoError(t, derr)
			}
			return err
		}
		assert.Equal(t, "23514", pgCode(insert("Lou@example.com")), "check_violation: not normalised")
		// What the server's own normalising (Unicode lower-casing) makes
		// passes, letters beyond A to Z included, whatever the database's
		// locale.
		require.NoError(t, insert(strings.ToLower("ÉLODIE.Ünal@Example.COM")))
	})

	t.Run("a colour is unique within a household, not across", func(t *testing.T) {
		insert := func(hh uuid.UUID, colour string) error {
			return NewTransactor(d.app).Do(tenant.With(t.Context(), hh), func(ctx context.Context) error {
				tx, err := householdTx(ctx)
				require.NoError(t, err)
				_, err = tx.Exec(ctx, `INSERT INTO members (id, household_id, name, colour, language) VALUES (gen_random_uuid(), $1, 'X', $2, 'en')`, hh, colour)
				return err
			})
		}
		assert.Equal(t, codeUniqueViolation, pgCode(insert(a, "magenta")))
		require.NoError(t, insert(a, "yellow"))
		require.NoError(t, insert(b, "yellow"), "another household may use the same colour")
	})

	t.Run("one owner per household", func(t *testing.T) {
		err := NewTransactor(d.app).Do(tenant.With(t.Context(), a), func(ctx context.Context) error {
			tx, err := householdTx(ctx)
			require.NoError(t, err)
			_, err = tx.Exec(ctx, `INSERT INTO members (id, household_id, name, colour, language, owner) VALUES (gen_random_uuid(), $1, 'X', 'violet', 'en', true)`, a)
			return err
		})
		assert.Equal(t, codeUniqueViolation, pgCode(err))
	})

	t.Run("a session cannot pair a member with another household", func(t *testing.T) {
		hash := sha256.Sum256([]byte("token"))
		err := NewTransactor(d.app).Do(tenant.With(t.Context(), a), func(ctx context.Context) error {
			tx, err := householdTx(ctx)
			require.NoError(t, err)
			_, err = tx.Exec(ctx, `INSERT INTO sessions (token_hash, member_id, household_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`, hash[:], memberB, a)
			return err
		})
		assert.Equal(t, "23503", pgCode(err), "foreign_key_violation")
	})
}

// The transactor's rules: no household work without a tenant, no
// household query outside a household transaction, no nesting, and a
// failed or panicking function rolls back.
func TestTheTransactorRules(t *testing.T) {
	d := newTenancyDB(t)
	hh, _ := d.household(t, "a@example.com")
	tx := NewTransactor(d.app)
	ctx := tenant.With(t.Context(), hh)

	assert.ErrorIs(t, tx.Do(t.Context(), func(context.Context) error { return nil }), ErrNoTenant)

	_, err := householdTx(ctx)
	require.ErrorIs(t, err, ErrNoTransaction)
	_, err = identityTx(ctx)
	require.ErrorIs(t, err, ErrNoTransaction)

	require.NoError(t, NewIdentityTransactor(d.app).Do(ctx, func(ctx context.Context) error {
		_, err := householdTx(ctx)
		assert.ErrorIs(t, err, ErrNotHouseholdTransaction, "an identity transaction names no household")
		return nil
	}))
	require.NoError(t, tx.Do(ctx, func(ctx context.Context) error {
		_, err := identityTx(ctx)
		assert.ErrorIs(t, err, ErrNotIdentityTransaction, "a household transaction is not an identity one")
		return nil
	}))

	require.NoError(t, tx.Do(ctx, func(ctx context.Context) error {
		_, err := householdTx(tenant.With(ctx, uuid.Must(uuid.NewV7())))
		assert.ErrorIs(t, err, ErrTenantChanged)
		assert.ErrorIs(t, tx.Do(ctx, func(context.Context) error { return nil }), ErrNestedTransaction)
		assert.ErrorIs(t, NewIdentityTransactor(d.app).Do(ctx, func(context.Context) error { return nil }), ErrNestedTransaction)
		return nil
	}))

	insert := func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		_, err = tx.Exec(ctx, `INSERT INTO members (id, household_id, name, colour, language) VALUES (gen_random_uuid(), $1, 'Rolled back', 'sky', 'en')`, hh)
		return err
	}
	boom := errors.New("boom")
	require.ErrorIs(t, tx.Do(ctx, func(ctx context.Context) error {
		require.NoError(t, insert(ctx))
		return boom
	}), boom)
	assert.Panics(t, func() {
		_ = tx.Do(ctx, func(ctx context.Context) error {
			require.NoError(t, insert(ctx))
			panic("boom")
		})
	})
	assert.Zero(t, count(t, t.Context(), d.superuser, `SELECT count(*) FROM members WHERE name = 'Rolled back'`))
}

// serve refuses a role that row-level security would not hold: a superuser,
// a role with BYPASSRLS, a table's owner, or a role that can become one.
func TestCheckApplicationRole(t *testing.T) {
	d := newTenancyDB(t)
	require.NoError(t, CheckApplicationRole(t.Context(), d.app), "the application role passes")
	assert.ErrorIs(t, CheckApplicationRole(t.Context(), d.superuser), ErrRoleSuperuser)

	role := func(t *testing.T, attrs string, setup ...string) *pgxpool.Pool {
		t.Helper()
		var suffix [4]byte
		_, err := rand.Read(suffix[:])
		require.NoError(t, err)
		name := "hz_test_role_" + hex.EncodeToString(suffix[:])
		ident := pgx.Identifier{name}.Sanitize()
		_, err = d.superuser.Exec(t.Context(), `CREATE ROLE `+ident+` LOGIN PASSWORD 'test-only' `+attrs)
		require.NoError(t, err)
		t.Cleanup(func() {
			ctx := context.WithoutCancel(t.Context())
			_, _ = d.superuser.Exec(ctx, `DROP OWNED BY `+ident)
			_, _ = d.superuser.Exec(ctx, `DROP ROLE `+ident)
		})
		for _, sql := range setup {
			_, err := d.superuser.Exec(t.Context(), sql+" "+ident)
			require.NoError(t, err)
		}
		u, err := url.Parse(d.ownerURL)
		require.NoError(t, err)
		u.User = url.UserPassword(name, "test-only")
		pool, err := NewPool(t.Context(), u.String(), testPoolCfg)
		require.NoError(t, err)
		t.Cleanup(pool.Close)
		return pool
	}

	t.Run("bypasses row-level security", func(t *testing.T) {
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), role(t, "BYPASSRLS")), ErrRoleBypassesRLS)
	})
	t.Run("owns a table", func(t *testing.T) {
		pool := role(t, "", `ALTER TABLE rate_limits OWNER TO`)
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleOwnsRelation)
	})
	t.Run("can become the tables' owner", func(t *testing.T) {
		owner := role(t, "NOINHERIT", `ALTER TABLE sessions OWNER TO`)
		var ownerName string
		require.NoError(t, owner.QueryRow(t.Context(), `SELECT current_user`).Scan(&ownerName))
		pool := role(t, "NOINHERIT", `GRANT `+pgx.Identifier{ownerName}.Sanitize()+` TO`)
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleOwnsRelation)
	})
}
