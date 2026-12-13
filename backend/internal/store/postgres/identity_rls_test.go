package postgres

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/url"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/lookup"
	"github.com/homeganizr/homeganizr/backend/internal/pgversion"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

// What the application role cannot do with the identity tables, as serve
// connects, with raw SQL: whatever a query says, it reaches only the
// credential of the email its transaction presents, the session of the token
// hash it presents, or its own household's rows.

// session inserts a session for a member of hh, as the household does.
func (d tenancyDB) session(t *testing.T, hh, member uuid.UUID, token string) []byte {
	t.Helper()
	hash := sha256.Sum256([]byte(token))
	require.NoError(t, NewTransactor(d.app).Do(tenant.With(t.Context(), hh), func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		_, err = tx.Exec(ctx, `INSERT INTO sessions (token_hash, member_id, household_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`, hash[:], member, hh)
		return err
	}))
	return hash[:]
}

// asApp runs fn on one connection of the application role, in a
// transaction that is always rolled back.
func (d tenancyDB) asApp(t *testing.T, ctx context.Context, fn func(tx pgx.Tx)) {
	t.Helper()
	tx, err := d.app.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
	fn(tx)
}

// The sweep function is the one thing that steps past the policies on
// sessions. Whatever the application role sends, it deletes only sessions
// that have ended by the database's clock: it takes no cut-off, so "delete
// every session before infinity" cannot be asked.
func TestTheSweepFunctionDeletesOnlyEndedSessions(t *testing.T) {
	d := newTenancyDB(t)
	a, memberA := d.household(t, "a@example.com")
	b, memberB := d.household(t, "b@example.com")
	d.session(t, a, memberA, "live a")
	d.session(t, b, memberB, "live b")
	ended := sha256.Sum256([]byte("ended"))
	_, err := d.superuser.Exec(t.Context(), `INSERT INTO sessions (token_hash, member_id, household_id, expires_at) VALUES ($1, $2, $3, now() - interval '1 second')`, ended[:], memberA, a)
	require.NoError(t, err)

	for _, call := range []string{
		`SELECT public.sweep_expired_sessions('infinity')`,
		`SELECT public.sweep_expired_sessions(now() + interval '100 years')`,
	} {
		_, err := d.app.Exec(t.Context(), call)
		assert.Equal(t, "42883", pgCode(err), "%s: there is no such function: it takes no cut-off", call)
	}
	var swept int64
	require.NoError(t, d.app.QueryRow(t.Context(), `SELECT public.sweep_expired_sessions()`).Scan(&swept))
	assert.Equal(t, int64(1), swept, "only the ended session")
	require.NoError(t, d.app.QueryRow(t.Context(), `SELECT public.sweep_expired_sessions()`).Scan(&swept))
	assert.Zero(t, swept, "however often it is called")
	assert.Equal(t, 2, count(t, t.Context(), d.superuser, `SELECT count(*) FROM sessions`), "every live session of every household is kept")
}

func TestIdentityTablesShowOnlyWhatIsPresented(t *testing.T) {
	d := newTenancyDB(t)
	a, memberA := d.household(t, "a@example.com")
	b, memberB := d.household(t, "b@example.com")
	hashA := d.session(t, a, memberA, "token a")
	hashB := d.session(t, b, memberB, "token b")
	ctx := t.Context()

	t.Run("nothing presented: no email, no hash, no session", func(t *testing.T) {
		assert.Zero(t, count(t, ctx, d.app, `SELECT count(*) FROM credentials`))
		assert.Zero(t, count(t, ctx, d.app, `SELECT count(*) FROM sessions`))
		require.NoError(t, NewIdentityTransactor(d.app).Do(ctx, func(ctx context.Context) error {
			tx, err := identityTx(ctx)
			require.NoError(t, err)
			assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM credentials`))
			assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM sessions`))
			return nil
		}))
	})

	t.Run("a sign-in reads only the credential of its email", func(t *testing.T) {
		require.NoError(t, NewIdentityTransactor(d.app).Do(lookup.WithEmail(ctx, "a@example.com"), func(ctx context.Context) error {
			tx, err := identityTx(ctx)
			require.NoError(t, err)
			var emails []string
			rows, err := tx.Query(ctx, `SELECT email FROM credentials`)
			require.NoError(t, err)
			for rows.Next() {
				var e string
				require.NoError(t, rows.Scan(&e))
				emails = append(emails, e)
			}
			require.NoError(t, rows.Err())
			assert.Equal(t, []string{"a@example.com"}, emails)
			assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM credentials WHERE household_id = $1`, b))
			assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM sessions`), "an email shows no session")
			return nil
		}))
	})

	t.Run("a request reads, renews and ends only the session it presents", func(t *testing.T) {
		rollBack := errors.New("roll back")
		require.ErrorIs(t, NewIdentityTransactor(d.app).Do(lookup.WithSession(ctx, hashA), func(ctx context.Context) error {
			tx, err := identityTx(ctx)
			require.NoError(t, err)
			assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(*) FROM sessions`))
			assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM sessions WHERE token_hash = $1`, hashB))
			assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM credentials`), "a session shows no credential")
			tag, err := tx.Exec(ctx, `UPDATE sessions SET expires_at = 'infinity' WHERE true`)
			require.NoError(t, err)
			assert.Equal(t, int64(1), tag.RowsAffected(), "only the presented session")
			tag, err = tx.Exec(ctx, `DELETE FROM sessions WHERE true`)
			require.NoError(t, err)
			assert.Equal(t, int64(1), tag.RowsAffected(), "only the presented session")
			return rollBack
		}), rollBack)
		assert.Equal(t, 2, count(t, ctx, d.superuser, `SELECT count(*) FROM sessions WHERE expires_at <> 'infinity'`), "rolled back")
	})

	t.Run("without a presented hash nothing is renewed or ended", func(t *testing.T) {
		d.asApp(t, ctx, func(tx pgx.Tx) {
			tag, err := tx.Exec(ctx, `UPDATE sessions SET expires_at = 'infinity' WHERE true`)
			require.NoError(t, err)
			assert.Zero(t, tag.RowsAffected())
			tag, err = tx.Exec(ctx, `DELETE FROM sessions WHERE true`)
			require.NoError(t, err)
			assert.Zero(t, tag.RowsAffected())
		})
	})

	t.Run("a household reaches its own rows only", func(t *testing.T) {
		require.NoError(t, NewTransactor(d.app).Do(tenant.With(ctx, a), func(ctx context.Context) error {
			tx, err := householdTx(ctx)
			require.NoError(t, err)
			assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(*) FROM credentials`))
			assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(DISTINCT household_id) FROM credentials`))
			assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM credentials WHERE member_id = $1 OR household_id = $2`, memberB, b))
			assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(*) FROM sessions`))
			assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM sessions WHERE token_hash = $1`, hashB))
			tag, err := tx.Exec(ctx, `DELETE FROM sessions WHERE token_hash = $1`, hashB)
			require.NoError(t, err)
			assert.Zero(t, tag.RowsAffected(), "another household's session cannot be ended")
			return nil
		}))
	})

	t.Run("a credential or session for another household is refused", func(t *testing.T) {
		other := sha256.Sum256([]byte("planted"))
		for name, insert := range map[string]struct {
			sql  string
			args []any
		}{
			"session": {
				`INSERT INTO sessions (token_hash, member_id, household_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`,
				[]any{other[:], memberB, b},
			},
			"credential": {
				`INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES ($1, $2, 'planted@example.com', '$argon2id$x')`,
				[]any{memberB, b},
			},
		} {
			t.Run(name, func(t *testing.T) {
				err := NewTransactor(d.app).Do(tenant.With(ctx, a), func(ctx context.Context) error {
					tx, err := householdTx(ctx)
					require.NoError(t, err)
					_, err = tx.Exec(ctx, insert.sql, insert.args...)
					return err
				})
				assert.Equal(t, insufficientPrivilege, pgCode(err), "new row violates row-level security")
			})
		}
		t.Run("from an identity transaction", func(t *testing.T) {
			err := NewIdentityTransactor(d.app).Do(lookup.WithSession(ctx, other[:]), func(ctx context.Context) error {
				tx, err := identityTx(ctx)
				require.NoError(t, err)
				_, err = tx.Exec(ctx, `INSERT INTO sessions (token_hash, member_id, household_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`, other[:], memberA, a)
				return err
			})
			assert.Equal(t, insufficientPrivilege, pgCode(err), "a session is only started inside its household")
		})
	})

	t.Run("rights are the columns and commands the app uses", func(t *testing.T) {
		for _, sql := range []string{
			`SELECT created_at FROM credentials`,
			`UPDATE sessions SET created_at = created_at`, // the start of a session is never written again
			`UPDATE credentials SET password_hash = '$argon2id$y'`,
			`DELETE FROM credentials`,
			`UPDATE sessions SET household_id = household_id`,
			`TRUNCATE sessions`,
			`UPDATE sign_in_throttles SET key = key`,
			`UPDATE rate_limits SET key = key`,
		} {
			t.Run(sql, func(t *testing.T) {
				d.asApp(t, ctx, func(tx pgx.Tx) {
					_, err := tx.Exec(ctx, sql)
					assert.Equal(t, insufficientPrivilege, pgCode(err), "%v", err)
				})
			})
		}
	})
}

// A transaction whose context is cancelled while it runs is rolled back,
// whatever fn returns, and its connection goes back to the pool usable.
func TestTheTransactorRollsBackWhenTheContextIsCancelled(t *testing.T) {
	d := newTenancyDB(t)
	cfg := testPoolCfg
	cfg.MaxConns = 1 // the same connection serves the query afterwards
	one, err := NewPool(t.Context(), d.appURL, cfg)
	require.NoError(t, err)
	t.Cleanup(one.Close)
	hh, _ := d.household(t, "a@example.com")

	for name, result := range map[string]func(ctx context.Context) error{
		"fn returns nil":       func(context.Context) error { return nil },
		"fn returns ctx.Err()": func(ctx context.Context) error { return ctx.Err() },
	} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(tenant.With(t.Context(), hh))
			defer cancel()
			err := NewTransactor(one).Do(ctx, func(ctx context.Context) error {
				tx, err := householdTx(ctx)
				require.NoError(t, err)
				_, err = tx.Exec(ctx, `INSERT INTO members (id, household_id, name, colour, language) VALUES (gen_random_uuid(), $1, 'Cancelled', 'sky', 'en')`, hh)
				require.NoError(t, err)
				cancel()
				return result(ctx)
			})
			require.ErrorIs(t, err, context.Canceled)
			assert.Zero(t, count(t, t.Context(), d.superuser, `SELECT count(*) FROM members WHERE name = 'Cancelled'`), "rolled back")
			assert.Zero(t, count(t, t.Context(), one, `SELECT count(*) FROM households`), "the pool still serves, with no setting left behind")
		})
	}
}

// serve refuses, besides superusers, roles that bypass row-level security
// and table owners (TestCheckApplicationRole), every role that could take
// the policies apart or step around them: the reviewers' scenarios, one by
// one.
func TestCheckApplicationRoleRefusesWhatCouldTakeThePoliciesApart(t *testing.T) {
	d := newTenancyDB(t)
	// The database belongs to the owner role: a test that hands it to another role gives it back at the end.
	var dbName, ownerName string
	require.NoError(t, d.owner.QueryRow(t.Context(), `SELECT current_database(), current_user`).Scan(&dbName, &ownerName))
	db, dbOwner := pgx.Identifier{dbName}.Sanitize(), pgx.Identifier{ownerName}.Sanitize()

	// role creates a login role, applies setup (each statement ends with the
	// role's name) and returns a pool connected as it, and its name.
	role := func(t *testing.T, attrs string, setup ...string) (*pgxpool.Pool, string) {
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
			require.NoError(t, err, sql)
		}
		u, err := url.Parse(d.ownerURL)
		require.NoError(t, err)
		u.User = url.UserPassword(name, "test-only")
		pool, err := NewPool(t.Context(), u.String(), testPoolCfg)
		require.NoError(t, err)
		t.Cleanup(pool.Close)
		return pool, ident
	}
	// restore runs sql as the bootstrap superuser when the test ends, before the role is
	// dropped (cleanups run last registered first).
	restore := func(t *testing.T, sql string) {
		t.Cleanup(func() {
			_, err := d.superuser.Exec(context.WithoutCancel(t.Context()), sql)
			assert.NoError(t, err, sql)
		})
	}

	t.Run("owns the database", func(t *testing.T) {
		pool, _ := role(t, "", `ALTER DATABASE `+db+` OWNER TO`)
		restore(t, `ALTER DATABASE `+db+` OWNER TO `+dbOwner)
		err := CheckApplicationRole(t.Context(), pool)
		require.ErrorIs(t, err, ErrRoleOwnsDatabase)
		// What it could do: replace a protected table by an unprotected one.
		_, err = pool.Exec(t.Context(), `CREATE TABLE public.evil (id int)`)
		assert.NoError(t, err, "the database owner owns schema public")
	})
	t.Run("can act as the database's owner", func(t *testing.T) {
		owner, ownerIdent := role(t, "NOINHERIT", `ALTER DATABASE `+db+` OWNER TO`)
		restore(t, `ALTER DATABASE `+db+` OWNER TO `+dbOwner)
		_ = owner
		pool, _ := role(t, "NOINHERIT", `GRANT `+ownerIdent+` TO`)
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleOwnsDatabase)
	})
	t.Run("owns schema public", func(t *testing.T) {
		pool, _ := role(t, "", `ALTER SCHEMA public OWNER TO`)
		restore(t, `ALTER SCHEMA public OWNER TO pg_database_owner`)
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleCanCreate)
	})
	t.Run("may create in schema public", func(t *testing.T) {
		pool, ident := role(t, "", `GRANT CREATE ON SCHEMA public TO`)
		restore(t, `REVOKE CREATE ON SCHEMA public FROM `+ident)
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleCanCreate)
	})
	t.Run("may create in schema public through PUBLIC, as before PostgreSQL 15", func(t *testing.T) {
		_, err := d.superuser.Exec(t.Context(), `GRANT CREATE ON SCHEMA public TO PUBLIC`)
		require.NoError(t, err)
		restore(t, `REVOKE CREATE ON SCHEMA public FROM PUBLIC`)
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), d.app), ErrRoleCanCreate, "the application role itself is refused")
	})
	t.Run("owns another schema", func(t *testing.T) {
		pool, _ := role(t, "", `CREATE SCHEMA evil AUTHORIZATION`)
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleCanCreate)
	})
	t.Run("may create schemas in the database", func(t *testing.T) {
		pool, _ := role(t, "", `GRANT CREATE ON DATABASE `+db+` TO`)
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleCanCreate)
	})
	for _, builtIn := range []string{"pg_write_all_data", "pg_read_all_data", "pg_maintain", "pg_execute_server_program", "pg_read_server_files", "pg_write_server_files"} {
		t.Run("is in "+builtIn, func(t *testing.T) {
			pool, _ := role(t, "", `GRANT `+builtIn+` TO`)
			assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleBuiltIn)
		})
	}
	t.Run("inherits pg_write_all_data through another role", func(t *testing.T) {
		_, writerIdent := role(t, "", `GRANT pg_write_all_data TO`)
		pool, _ := role(t, "NOINHERIT", `GRANT `+writerIdent+` TO`)
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleBuiltIn)
	})
	t.Run("can create roles", func(t *testing.T) {
		pool, _ := role(t, "CREATEROLE")
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleCreatesRoles)
	})
	t.Run("may truncate a table", func(t *testing.T) {
		pool, _ := role(t, "", `GRANT TRUNCATE ON public.sessions TO`)
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleTableRights)
	})
	t.Run("may add triggers to a table", func(t *testing.T) {
		pool, _ := role(t, "", `GRANT TRIGGER ON public.households TO`)
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleTableRights)
	})
	t.Run("can replicate", func(t *testing.T) {
		pool, _ := role(t, "REPLICATION")
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleReplication)
	})
	t.Run("can become a role that replicates", func(t *testing.T) {
		_, replicatorIdent := role(t, "REPLICATION")
		pool, _ := role(t, "NOINHERIT", `GRANT `+replicatorIdent+` TO`)
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleReplication)
	})
	t.Run("can create databases", func(t *testing.T) {
		pool, _ := role(t, "CREATEDB")
		assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleCreatesDBs)
	})
	for _, builtIn := range []string{"pg_read_all_stats", "pg_read_all_settings", "pg_stat_scan_tables", "pg_monitor"} {
		t.Run("is in "+builtIn, func(t *testing.T) {
			pool, _ := role(t, "", `GRANT `+builtIn+` TO`)
			assert.ErrorIs(t, CheckApplicationRole(t.Context(), pool), ErrRoleReadsServer)
		})
	}
	for _, harmless := range []string{"pg_signal_backend", "pg_checkpoint"} {
		t.Run("is in "+harmless+", which reaches no data", func(t *testing.T) {
			pool, _ := role(t, "", `GRANT `+harmless+` TO`)
			assert.NoError(t, CheckApplicationRole(t.Context(), pool))
		})
	}

	require.NoError(t, CheckApplicationRole(t.Context(), d.app), "the application role still passes")
}

func TestTheServerVersionIsChecked(t *testing.T) {
	d := newTenancyDB(t)
	require.NoError(t, CheckServerVersion(t.Context(), d.app), "the development and CI server is recent enough")
	assert.ErrorIs(t, pgversion.Check("140011"), pgversion.ErrTooOld)
	assert.NoError(t, pgversion.Check("150000"))
	assert.NoError(t, pgversion.Check("180007"))
	assert.Error(t, pgversion.Check("eighteen"))
}
