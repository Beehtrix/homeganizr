// Package testdb gives a test its own, empty PostgreSQL database, and the
// connections the app uses on it. Three roles take part, as in production
// plus one:
//
//   - the owner (the migration role): owns the database and, through the
//     migrations, every table and function in it. It is NOT a superuser and
//     cannot bypass row-level security, so the forced policies bind it as
//     they bind it in production. New and Migrated return its URL, and the
//     migrations run as it.
//   - the application role: what serve connects as.
//   - the bootstrap superuser (SuperuserURL): used only to create and drop
//     databases and roles, and by tests that deliberately look past
//     row-level security (raw seeding and inspection). Never use it for
//     anything the app does as the owner, such as calling a sweep.
package testdb

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"io"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/migrate"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
)

// Variables the tests read. mise sets them to the compose server; CI sets
// them to its own PostgreSQL service.
const (
	// EnvSuperuserURL names the bootstrap superuser's connection URL: any
	// database of a PostgreSQL server the tests may create databases and
	// roles on.
	EnvSuperuserURL = "HOMEGANIZR_TEST_SUPERUSER_URL"
	// EnvOwnerURL names the owner role's connection URL, the migration role
	// that owns the development database and the test databases (the variable
	// `migrate` and production use): the same server; only its user and
	// password are used, on each test's own database.
	EnvOwnerURL = "HOMEGANIZR_MIGRATE_DATABASE_URL"
	// EnvAppURL names the application role's connection URL. Only its user
	// and password are used, on the test's own database.
	EnvAppURL = "HOMEGANIZR_DATABASE_URL"
	// EnvAppRole names the application role migrations grant their rights to.
	EnvAppRole = "HOMEGANIZR_MIGRATE_APP_ROLE"
)

// DefaultAppRole is the application role's name when EnvAppRole is unset.
const DefaultAppRole = "homeganizr_app"

// New creates a fresh database owned by the owner role, drops it when the
// test ends and returns the owner's URL for it. Outside CI the test is
// skipped when no server answers: storage tests need a real PostgreSQL
// (`mise run db:up`). With CI=true (GitHub Actions sets it) a missing or
// unreachable server fails the test instead, so CI can never pass by
// skipping. It fails the test when the owner role is a superuser or can
// bypass row-level security: the point of the owner is that it cannot.
func New(t *testing.T) string {
	t.Helper()
	superURL := os.Getenv(EnvSuperuserURL)
	if superURL == "" {
		unavailable(t, "%s is not set: start PostgreSQL with `mise run db:up`", EnvSuperuserURL)
	}
	ownerURL := os.Getenv(EnvOwnerURL)
	if ownerURL == "" {
		unavailable(t, "%s is not set: it names the owner (migration) role", EnvOwnerURL)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	super, err := pgx.Connect(ctx, superURL)
	if err != nil {
		unavailable(t, "PostgreSQL is not reachable (`mise run db:up`): %v", err)
	}

	var owner string
	owner, err = userOf(ownerURL)
	require.NoError(t, err)
	var suffix [6]byte
	_, err = rand.Read(suffix[:])
	require.NoError(t, err)
	name := "hz_test_" + hex.EncodeToString(suffix[:])
	_, err = super.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{name}.Sanitize()+" OWNER "+pgx.Identifier{owner}.Sanitize())
	if err != nil {
		_ = super.Close(ctx)
		unavailable(t, "cannot create a database owned by %q (`mise run db:up` creates the role): %v", owner, err)
	}
	t.Cleanup(func() {
		ctx := context.WithoutCancel(t.Context())
		defer func() {
			if err := super.Close(ctx); err != nil {
				t.Logf("closing the superuser connection: %v", err)
			}
		}()
		drop := "DROP DATABASE IF EXISTS " + pgx.Identifier{name}.Sanitize() + " WITH (FORCE)"
		if _, err := super.Exec(ctx, drop); err != nil {
			// Not a failure of the test: the database is left behind, named
			// hz_test_*, for the operator to drop.
			t.Logf("dropping test database %s: %v", name, err)
		}
	})

	u, err := url.Parse(ownerURL)
	require.NoError(t, err)
	u.Path = "/" + name
	requireUnprivileged(t, u.String())
	return u.String()
}

// requireUnprivileged fails the test unless the role of rawURL is neither a
// superuser nor able to bypass row-level security.
func requireUnprivileged(t *testing.T, rawURL string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	conn, err := pgx.Connect(ctx, rawURL)
	require.NoError(t, err, "connect as the owner role")
	defer func() { _ = conn.Close(ctx) }()
	var super, bypass bool
	require.NoError(t, conn.QueryRow(ctx, `SELECT rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user`).Scan(&super, &bypass))
	require.False(t, super, "the owner role must not be a superuser, or row-level security would not bind it (%s)", EnvOwnerURL)
	require.False(t, bypass, "the owner role must not have BYPASSRLS (%s)", EnvOwnerURL)
}

func userOf(rawURL string) (string, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return "", err
	}
	return u.User.Username(), nil
}

// SuperuserURL is the bootstrap superuser's URL for the database of
// ownerURL. A superuser skips row-level security, forced or not: use it only
// to seed and inspect rows on purpose, never to do what the app does as the
// owner.
func SuperuserURL(t *testing.T, ownerURL string) string {
	t.Helper()
	superURL := os.Getenv(EnvSuperuserURL)
	if superURL == "" {
		unavailable(t, "%s is not set", EnvSuperuserURL)
	}
	super, err := url.Parse(superURL)
	require.NoError(t, err)
	u, err := url.Parse(ownerURL)
	require.NoError(t, err)
	u.User = super.User
	return u.String()
}

// AppRole is the application role's name.
func AppRole() string {
	if r := os.Getenv(EnvAppRole); r != "" {
		return r
	}
	return DefaultAppRole
}

// AppURL is the application role's URL for the database of ownerURL: the
// owner URL with the user and password of EnvAppURL. The test is skipped
// (failed in CI) when EnvAppURL is unset or the role does not exist; `mise
// run db:up` creates it.
func AppURL(t *testing.T, ownerURL string) string {
	t.Helper()
	appURL := os.Getenv(EnvAppURL)
	if appURL == "" {
		unavailable(t, "%s is not set: it names the application role", EnvAppURL)
	}
	app, err := url.Parse(appURL)
	require.NoError(t, err)
	u, err := url.Parse(ownerURL)
	require.NoError(t, err)
	u.User = app.User
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	conn, err := pgx.Connect(ctx, u.String())
	if err != nil {
		unavailable(t, "cannot connect as the application role (`mise run db:up` creates it): %v", err)
	}
	require.NoError(t, conn.Close(ctx))
	return u.String()
}

// Migrated is New with every migration applied, as the owner role, granting
// the application role its rights. It returns the owner's URL and the
// application role's URL.
func Migrated(t *testing.T) (ownerURL, appURL string) {
	t.Helper()
	ownerURL = New(t)
	appURL = AppURL(t, ownerURL)
	ctx := observability.WithLogger(t.Context(), logtest.Discard())
	require.NoError(t, migrate.Run(ctx, migrate.Config{DatabaseURL: ownerURL, AppRole: AppRole()}, migrate.Up, io.Discard))
	return ownerURL, appURL
}

// unavailable skips the test, or fails it when CI=true.
func unavailable(t *testing.T, format string, args ...any) {
	t.Helper()
	if os.Getenv("CI") == "true" {
		t.Fatalf("CI requires PostgreSQL: "+format, args...)
	}
	t.Skipf(format, args...)
}
