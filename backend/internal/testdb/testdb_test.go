package testdb

import (
	"context"
	"crypto/rand"
	"encoding/hex"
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

// TestMain turns a run started by child into the child: the one test it runs
// calls New and nothing else, so the suite has no test that only skips.
func TestMain(m *testing.M) {
	if os.Getenv(childEnv) == "1" {
		testing.Main(
			func(_, _ string) (bool, error) { return true, nil },
			[]testing.InternalTest{{Name: "ChildNew", F: func(t *testing.T) { New(t) }}},
			nil, nil)
		return
	}
	os.Exit(m.Run())
}

// randomHex returns a random string, for role names and passwords that must
// not collide between concurrent runs or be guessable.
func randomHex(t *testing.T) string {
	t.Helper()
	b := make([]byte, 8)
	_, err := rand.Read(b)
	require.NoError(t, err)
	return hex.EncodeToString(b)
}

// throwawayRole creates a role named hz_testdb_<kind>_<random> with the given
// attributes and drops it when the test ends, failed or not. It returns the
// name.
func throwawayRole(ctx context.Context, t *testing.T, super *pgx.Conn, kind, attrs string) string {
	t.Helper()
	role := "hz_testdb_" + kind + "_" + randomHex(t)
	t.Cleanup(func() { _, _ = super.Exec(context.WithoutCancel(ctx), "DROP ROLE IF EXISTS "+role) })
	_, err := super.Exec(ctx, "CREATE ROLE "+role+" "+attrs)
	require.NoError(t, err)
	return role
}

// child runs New in a child process with the given environment and returns its output
// and whether it exited successfully.
func child(ctx context.Context, t *testing.T, env ...string) (string, bool) {
	t.Helper()
	exe, err := os.Executable()
	require.NoError(t, err)
	cmd := exec.CommandContext(ctx, exe, "-test.v")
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
			// NOLOGIN, no password: the helper refuses the role from pg_roles and never connects as it.
			role := throwawayRole(ctx, t, super, name, "NOLOGIN "+attrs)

			out, ok := child(ctx, t, EnvOwnerURL+"="+withUser(t, superURL, role, "unused"))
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
	password := randomHex(t)
	role := throwawayRole(ctx, t, super, "no_createdb", "LOGIN PASSWORD '"+password+"' NOSUPERUSER NOCREATEDB")

	// The "superuser" of the child cannot create databases; the owner is the real one.
	out, ok := child(ctx, t, EnvSuperuserURL+"="+withUser(t, superURL, role, password))
	assert.False(t, ok, "the test fails:\n%s", out)
	assert.NotContains(t, out, "--- SKIP")
	assert.True(t, strings.Contains(out, "create the test database"), out)
}
