package testdb

import (
	"context"
	"errors"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The helper's refusals are behaviours of a failing or skipped test, so each
// runs New in a child process of this test binary and reads its outcome.

const childEnv = "HOMEGANIZR_TESTDB_CHILD"

// TestChildNew is the child: it only does something when a parent runs it.
func TestChildNew(t *testing.T) {
	if os.Getenv(childEnv) != "1" {
		t.Skip("only run by the tests that check New's refusals")
	}
	New(t)
}

// child runs TestChildNew with the given environment and returns its output
// and whether it exited successfully.
func child(ctx context.Context, t *testing.T, env ...string) (string, bool) {
	t.Helper()
	exe, err := os.Executable()
	require.NoError(t, err)
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestChildNew$", "-test.v")
	cmd.Env = append(os.Environ(), append([]string{childEnv + "=1", "CI="}, env...)...)
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if err != nil && !errors.As(err, &exit) {
		require.NoError(t, err)
	}
	return string(out), err == nil
}

func withUser(t *testing.T, rawURL, user, password string) string {
	t.Helper()
	u, err := url.Parse(rawURL)
	require.NoError(t, err)
	u.User = url.UserPassword(user, password)
	return u.String()
}

// superConn connects as the bootstrap superuser, or skips the test.
func superConn(t *testing.T) (*pgx.Conn, string) {
	t.Helper()
	superURL := os.Getenv(EnvSuperuserURL)
	if superURL == "" {
		unavailable(t, "%s is not set", EnvSuperuserURL)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	conn, err := pgx.Connect(ctx, superURL)
	if err != nil {
		unavailable(t, "PostgreSQL is not reachable: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close(context.WithoutCancel(ctx)) })
	return conn, superURL
}

// A role that is a superuser or can bypass row-level security is refused
// before any database is created for it.
func TestNewRefusesAPrivilegedOwnerBeforeCreatingADatabase(t *testing.T) {
	super, superURL := superConn(t)
	ctx := t.Context()
	for name, attrs := range map[string]string{"superuser": "SUPERUSER", "bypassrls": "BYPASSRLS"} {
		t.Run(name, func(t *testing.T) {
			role := "hz_testdb_priv_" + name
			_, err := super.Exec(ctx, "DROP ROLE IF EXISTS "+role)
			require.NoError(t, err)
			_, err = super.Exec(ctx, "CREATE ROLE "+role+" LOGIN PASSWORD 'x' "+attrs)
			require.NoError(t, err)
			t.Cleanup(func() { _, _ = super.Exec(context.WithoutCancel(ctx), "DROP ROLE IF EXISTS "+role) })

			out, ok := child(ctx, t, EnvOwnerURL+"="+withUser(t, superURL, role, "x"))
			assert.False(t, ok, "the test fails:\n%s", out)
			assert.Contains(t, out, "the owner role")
			assert.NotContains(t, out, "SKIP")
			var owned int
			require.NoError(t, super.QueryRow(ctx, `SELECT count(*) FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba WHERE r.rolname = $1`, role).Scan(&owned))
			assert.Zero(t, owned, "no database was created for it")
		})
	}
}

// A server where the owner role does not exist yet (an older volume): the
// test is skipped locally, with a message that says what to run, and fails
// in CI.
func TestNewSkipsOnlyWhenTheOwnerRoleDoesNotExist(t *testing.T) {
	_, superURL := superConn(t)
	ctx := t.Context()
	missing := EnvOwnerURL + "=" + withUser(t, superURL, "hz_testdb_no_such_role", "x")

	out, ok := child(ctx, t, missing)
	assert.True(t, ok, out)
	assert.Contains(t, out, "SKIP")
	assert.Contains(t, out, "mise run db:up")

	out, ok = child(ctx, t, missing, "CI=true")
	assert.False(t, ok, "in CI nothing is skipped:\n%s", out)
	assert.NotContains(t, out, "--- SKIP")
}

// Any other reason CREATE DATABASE fails is a failure, never a skip.
func TestNewFailsWhenTheDatabaseCannotBeCreated(t *testing.T) {
	super, superURL := superConn(t)
	ctx := t.Context()
	const role = "hz_testdb_no_createdb"
	_, err := super.Exec(ctx, "DROP ROLE IF EXISTS "+role)
	require.NoError(t, err)
	_, err = super.Exec(ctx, "CREATE ROLE "+role+" LOGIN PASSWORD 'x' NOSUPERUSER NOCREATEDB")
	require.NoError(t, err)
	t.Cleanup(func() { _, _ = super.Exec(context.WithoutCancel(ctx), "DROP ROLE IF EXISTS "+role) })

	// The "superuser" of the child cannot create databases; the owner is the real one.
	out, ok := child(ctx, t, EnvSuperuserURL+"="+withUser(t, superURL, role, "x"))
	assert.False(t, ok, "the test fails:\n%s", out)
	assert.NotContains(t, out, "--- SKIP")
	assert.True(t, strings.Contains(out, "create the test database"), out)
}
