package main

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/config"
	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/store/postgres"
	"github.com/homeganizr/homeganizr/backend/internal/testdb"
)

// serveConfig is what serve needs to start on free ports over databaseURL.
func serveConfig(databaseURL string) config.Config {
	cfg := appConfig(testHTTPConfig())
	cfg.Addr = "127.0.0.1:0"
	cfg.Metrics.Addr = "127.0.0.1:0"
	cfg.DatabaseURL = config.DSN(databaseURL)
	cfg.PublicWebOrigin = "http://localhost"
	cfg.SMTP = config.SMTPConfig{Addr: "localhost:1025", From: "sender@example.test", Mode: "mailpit", Timeout: time.Second}
	cfg.Database = config.DatabaseConfig{
		MaxConns: 4, MaxConnLifetime: time.Hour, StatementTimeout: 5 * time.Second,
		IdleInTransactionTimeout: 5 * time.Second, SlowQueryThreshold: time.Hour,
	}
	return cfg
}

// serve refuses to start as the bootstrap superuser, before it listens: the
// role check is part of start-up, not only a function.
func TestServeRefusesASuperuser(t *testing.T) {
	ownerURL, _ := testdb.Migrated(t)
	logger, rec := logtest.New(t)
	ctx := observability.WithLogger(t.Context(), logger)

	err := serve(ctx, serveConfig(testdb.SuperuserURL(t, ownerURL)), "t")
	require.ErrorIs(t, err, postgres.ErrRoleSuperuser)
	assert.Empty(t, rec.Find("listener bound"), "nothing was served")
}

// serve refuses to start as the migration role too, which owns the tables
// and the database though it is no superuser and cannot bypass row-level
// security.
func TestServeRefusesTheMigrationRole(t *testing.T) {
	ownerURL, _ := testdb.Migrated(t)
	logger, rec := logtest.New(t)
	ctx := observability.WithLogger(t.Context(), logger)

	err := serve(ctx, serveConfig(ownerURL), "t")
	require.ErrorIs(t, err, postgres.ErrRoleOwnsRelation)
	require.ErrorIs(t, err, postgres.ErrRoleOwnsDatabase)
	assert.NotErrorIs(t, err, postgres.ErrRoleSuperuser, "the migration role is no superuser")
	assert.Empty(t, rec.Find("listener bound"), "nothing was served")
}

// serve sweeps expired sessions and stale counters at start-up and then on
// its ticker, with the server's context, and stops the sweeper on shutdown.
func TestServeSweepsOnATicker(t *testing.T) {
	_, appURL := testdb.Migrated(t)
	logger, rec := logtest.New(t)
	ctx, cancel := context.WithCancel(observability.WithLogger(t.Context(), logger))
	defer cancel()
	cfg := serveConfig(appURL)
	cfg.Sweep.Interval = 50 * time.Millisecond

	done := make(chan error, 1)
	go func() { done <- serve(ctx, cfg, "t") }()
	require.Eventually(t, func() bool { return len(rec.Find("expired sessions and counters swept")) >= 3 }, 10*time.Second, 10*time.Millisecond,
		"the first sweep at start-up, then one per tick")
	cancel()
	select {
	case err := <-done:
		require.NoError(t, err)
	case <-time.After(10 * time.Second):
		t.Fatal("serve did not stop")
	}
	rec.One("sweeper stopped")
	line := rec.Find("expired sessions and counters swept")[0]
	assert.Equal(t, "DEBUG", line.Level, "a sweep that found nothing")
	assert.Contains(t, line.Attrs, "swept_sessions")
	assert.Empty(t, rec.AtLevel("ERROR"))
}
