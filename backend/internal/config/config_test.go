package config_test

import (
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/spf13/pflag"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/config"
)

// clearEnv removes every HOMEGANIZR_* variable the developer's shell, .env or
// CI may set, so that a test sees only what it sets itself.
func clearEnv(t *testing.T) {
	t.Helper()
	for _, kv := range os.Environ() {
		if name, _, _ := strings.Cut(kv, "="); strings.HasPrefix(name, "HOMEGANIZR_") {
			t.Setenv(name, "") // registers the restore
			require.NoError(t, os.Unsetenv(name))
		}
	}
}

func newFlags(t *testing.T, args ...string) *pflag.FlagSet {
	t.Helper()
	fs := pflag.NewFlagSet("test", pflag.ContinueOnError)
	config.AddFlags(fs)
	require.NoError(t, fs.Parse(args))
	return fs
}

func TestLoadPrecedence(t *testing.T) {
	clearEnv(t)
	t.Setenv("HOMEGANIZR_DATABASE_URL", "postgres://env")
	t.Setenv("HOMEGANIZR_ADDR", ":1111")
	t.Setenv("HOMEGANIZR_REPOSITORY_CACHE_ENABLED", "false")

	cfg, err := config.Load(newFlags(t, "--addr", ":2222"))
	require.NoError(t, err)
	assert.Equal(t, config.DSN("postgres://env"), cfg.DatabaseURL, "env applied")
	assert.Equal(t, ":2222", cfg.Addr, "flag beats env")
	assert.False(t, cfg.Repository.Cache.Enabled, "nested env var applied")
}

func TestRepositoryLayersDefaultToEnabled(t *testing.T) {
	clearEnv(t)
	t.Setenv("HOMEGANIZR_DATABASE_URL", "postgres://env")
	cfg, err := config.Load(newFlags(t))
	require.NoError(t, err)
	assert.True(t, cfg.Repository.Cache.Enabled)
	assert.True(t, cfg.Repository.Metrics.Enabled)
}

func TestDefaultsAreSane(t *testing.T) {
	clearEnv(t)
	t.Setenv("HOMEGANIZR_DATABASE_URL", "postgres://env")
	cfg, err := config.Load(newFlags(t))
	require.NoError(t, err)
	assert.Equal(t, 20, cfg.Invites.HouseholdMailLimit)
	assert.Equal(t, 30, cfg.Invites.HouseholdDailyMailLimit, "the household's day")
	assert.Equal(t, 100, cfg.Invites.DeploymentMailLimit, "the whole deployment's hour")
	assert.Equal(t, "127.0.0.1:9090", cfg.Metrics.Addr)
	assert.Equal(t, 5*time.Second, cfg.HTTP.ReadHeaderTimeout)
	assert.Equal(t, 30*time.Second, cfg.HTTP.ReadTimeout)
	assert.Equal(t, 30*time.Second, cfg.HTTP.WriteTimeout)
	assert.Equal(t, 2*time.Minute, cfg.HTTP.IdleTimeout)
	assert.Equal(t, 15*time.Second, cfg.HTTP.RequestTimeout)
	assert.Equal(t, 64<<10, cfg.HTTP.MaxHeaderBytes)
	assert.EqualValues(t, 1<<20, cfg.HTTP.MaxBodyBytes)
	assert.Equal(t, 10*time.Second, cfg.Database.StatementTimeout)
	assert.Equal(t, 30*time.Second, cfg.Database.IdleInTransactionTimeout)
	assert.Equal(t, 200*time.Millisecond, cfg.Database.SlowQueryThreshold)
	assert.Equal(t, "info", cfg.Log.Level)
	assert.Equal(t, slog.LevelInfo, cfg.Log.SlogLevel())
}

func TestLogLevelFromEnvironment(t *testing.T) {
	clearEnv(t)
	t.Setenv("HOMEGANIZR_DATABASE_URL", "postgres://env")
	t.Setenv("HOMEGANIZR_LOG_LEVEL", "debug")
	t.Setenv("HOMEGANIZR_DATABASE_SLOW_QUERY_THRESHOLD", "50ms")
	cfg, err := config.Load(newFlags(t))
	require.NoError(t, err)
	assert.Equal(t, slog.LevelDebug, cfg.Log.SlogLevel())
	assert.Equal(t, 50*time.Millisecond, cfg.Database.SlowQueryThreshold)
}

func TestAnUnknownLogLevelIsRejected(t *testing.T) {
	clearEnv(t)
	t.Setenv("HOMEGANIZR_DATABASE_URL", "postgres://env")
	_, err := config.Load(newFlags(t, "--log.level", "verbose"))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "log.level")
}

func TestMetricsAndHTTPSettingsFromEnvironment(t *testing.T) {
	clearEnv(t)
	t.Setenv("HOMEGANIZR_DATABASE_URL", "postgres://env")
	t.Setenv("HOMEGANIZR_METRICS_ADDR", "0.0.0.0:9191")
	t.Setenv("HOMEGANIZR_HTTP_REQUEST_TIMEOUT", "3s")
	t.Setenv("HOMEGANIZR_HTTP_MAX_BODY_BYTES", "2048")
	cfg, err := config.Load(newFlags(t))
	require.NoError(t, err)
	assert.Equal(t, "0.0.0.0:9191", cfg.Metrics.Addr)
	assert.Equal(t, 3*time.Second, cfg.HTTP.RequestTimeout)
	assert.EqualValues(t, 2048, cfg.HTTP.MaxBodyBytes)
}

// The two invite mail limits come from the environment.
func TestInviteMailLimitsComeFromTheEnvironment(t *testing.T) {
	clearEnv(t)
	t.Setenv("HOMEGANIZR_DATABASE_URL", "postgres://env")
	t.Setenv("HOMEGANIZR_INVITES_HOUSEHOLD_DAILY_MAIL_LIMIT", "7")
	t.Setenv("HOMEGANIZR_INVITES_DEPLOYMENT_MAIL_LIMIT", "9")
	cfg, err := config.Load(newFlags(t))
	require.NoError(t, err)
	assert.Equal(t, 7, cfg.Invites.HouseholdDailyMailLimit)
	assert.Equal(t, 9, cfg.Invites.DeploymentMailLimit)
}

func TestNonPositiveLimitsAreRejected(t *testing.T) {
	clearEnv(t)
	t.Setenv("HOMEGANIZR_DATABASE_URL", "postgres://env")
	_, err := config.Load(newFlags(t, "--http.write-timeout", "0s", "--http.max-body-bytes", "0"))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "http.write-timeout")
	assert.Contains(t, err.Error(), "http.max-body-bytes")
}

// Settings that would misbehave or do nothing are refused at start-up, each
// named in the message: zero or negative limits, a sweep that would loop
// tightly, an email window longer than a counter lives.
func TestOutOfBoundsLimitsAreRejected(t *testing.T) {
	clearEnv(t)
	t.Setenv("HOMEGANIZR_DATABASE_URL", "postgres://env")
	cfg, err := config.Load(newFlags(t))
	require.NoError(t, err)
	assert.Equal(t, 50, cfg.Households.CreationNetworkLimit, "the default /48 creation limit")
	assert.Equal(t, config.LiveConfig{PingInterval: 30 * time.Second, SessionCheckInterval: time.Minute, MaxConnectionsPerMember: 10, MaxConnections: 10000}, cfg.Live, "the live defaults")

	for name, c := range map[string]struct {
		args []string
		want string
	}{
		"sweep too often":           {[]string{"--sweep.interval", "1ms"}, "sweep.interval must be at least one minute"},
		"email window too long":     {[]string{"--sign-in.email-window", "24h"}, "sign-in.email-window must be at most one hour"},
		"no creation network limit": {[]string{"--households.creation-network-limit", "0"}, "households.creation-network-limit must be positive"},
		"negative email limit":      {[]string{"--sign-in.email-limit", "-1"}, "sign-in.email-limit must be positive"},
		"no network limit":          {[]string{"--sign-in.network-limit", "0"}, "sign-in.network-limit must be positive"},
		"no counter rows":           {[]string{"--counters.max-rows", "0"}, "counters.max-rows must be positive"},
		"no daily invite mail":      {[]string{"--invites.household-daily-mail-limit", "0"}, "invites.household-daily-mail-limit must be positive"},
		"no deployment invite mail": {[]string{"--invites.deployment-mail-limit", "-1"}, "invites.deployment-mail-limit must be positive"},
		"no hashing at all":         {[]string{"--passwords.max-concurrent", "0"}, "passwords.max-concurrent must be positive"},
		"live pings too often":      {[]string{"--live.ping-interval", "10ms"}, "live.ping-interval must be at least one second"},
		"live checks too often":     {[]string{"--live.session-check-interval", "10ms"}, "live.session-check-interval must be at least one second"},
		"no live check":             {[]string{"--live.session-check-interval", "0s"}, "live.session-check-interval must be positive"},
		"no live connections":       {[]string{"--live.max-connections-per-member", "0"}, "live.max-connections-per-member must be positive"},
		"no live connection at all": {[]string{"--live.max-connections", "0"}, "live.max-connections must be positive"},
		"no token creations":        {[]string{"--agent-tokens.creation-limit", "0"}, "agent-tokens.creation-limit must be positive"},
		"negative token creations":  {[]string{"--agent-tokens.creation-limit", "-1"}, "agent-tokens.creation-limit must be positive"},
		"no failed token uses":      {[]string{"--agent-tokens.failure-limit", "0"}, "agent-tokens.failure-limit must be positive"},
		"no failed network uses":    {[]string{"--agent-tokens.failure-network-limit", "0"}, "agent-tokens.failure-network-limit must be positive"},
		"no agent access writes":    {[]string{"--agent-tokens.write-rate-per-minute", "0"}, "agent-tokens.write-rate-per-minute must be positive"},
		"no agent access burst":     {[]string{"--agent-tokens.write-burst", "0"}, "agent-tokens.write-burst must be positive"},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := config.Load(newFlags(t, c.args...))
			require.Error(t, err)
			assert.Contains(t, err.Error(), c.want)
		})
	}
	for _, args := range [][]string{{"--sweep.interval", "1m"}, {"--sign-in.email-window", "1h"}, {"--live.ping-interval", "1s", "--live.session-check-interval", "1s"}, {"--live.max-connections", "1"}} {
		_, err := config.Load(newFlags(t, args...))
		require.NoError(t, err, "the bound itself is allowed: %v", args)
	}
}

// Each command requires its own connection, and only its own: serve the
// application role's, migrate the migration role's and a role name.
func TestEachCommandRequiresItsOwnConnection(t *testing.T) {
	clearEnv(t)
	cfg, err := config.Load(newFlags(t))
	require.NoError(t, err)
	assert.ErrorContains(t, cfg.ValidateServe(), "database-url")
	assert.ErrorContains(t, cfg.ValidateServe(), "HOMEGANIZR_SMTP_ADDR")
	assert.ErrorContains(t, cfg.ValidateServe(), "HOMEGANIZR_SMTP_FROM")
	assert.ErrorContains(t, cfg.ValidateServe(), "HOMEGANIZR_PUBLIC_WEB_ORIGIN")
	assert.ErrorContains(t, cfg.ValidateMigrate(), "migrate.database-url")
	assert.Equal(t, "homeganizr_app", cfg.Migrate.AppRole, "the default role name")

	t.Setenv("HOMEGANIZR_DATABASE_URL", "postgres://app@db/app")
	t.Setenv("HOMEGANIZR_PUBLIC_WEB_ORIGIN", "https://home.example.test")
	t.Setenv("HOMEGANIZR_SMTP_ADDR", "mail.example.test:587")
	t.Setenv("HOMEGANIZR_SMTP_FROM", "sender@example.test")
	cfg, err = config.Load(newFlags(t))
	require.NoError(t, err)
	require.NoError(t, cfg.ValidateServe())
	require.Error(t, cfg.ValidateMigrate(), "the application role's URL is not the migration role's")

	t.Setenv("HOMEGANIZR_MIGRATE_DATABASE_URL", "postgres://admin@db/app")
	t.Setenv("HOMEGANIZR_MIGRATE_APP_ROLE", "my_app")
	cfg, err = config.Load(newFlags(t))
	require.NoError(t, err)
	require.NoError(t, cfg.ValidateMigrate())
	assert.Equal(t, config.DSN("postgres://admin@db/app"), cfg.Migrate.DatabaseURL)
	assert.Equal(t, "my_app", cfg.Migrate.AppRole)
}

func TestServeRestrictsDevelopmentSettingsToLoopbackHTTP(t *testing.T) {
	for _, tc := range []struct {
		name, origin, addr, mode string
		secure                   bool
		want                     string
	}{
		{"mise", "http://localhost:5173", "localhost:31025", "mailpit", false, ""},
		{"compose", "http://localhost:5173", "mailpit:1025", "mailpit", false, ""},
		{"IPv6 loopback", "http://[::1]:5173", "[::1]:1025", "mailpit", false, ""},
		{"deployment", "https://household.example.test", "smtp.example.test:587", "starttls", true, ""},
		{"public origin with insecure cookie", "https://household.example.test", "smtp.example.test:587", "starttls", false, "HOMEGANIZR_SESSION_COOKIE_SECURE"},
		{"public origin with loopback relay", "https://household.example.test", "localhost:1025", "mailpit", true, "HOMEGANIZR_SMTP_MODE"},
		{"public origin with Compose relay", "https://household.example.test", "mailpit:1025", "mailpit", true, "HOMEGANIZR_SMTP_MODE"},
		{"nonloopback HTTP origin", "http://192.168.1.1:5173", "localhost:1025", "mailpit", false, "HOMEGANIZR_PUBLIC_WEB_ORIGIN"},
		{"Compose relay on another port", "http://localhost:5173", "mailpit:2525", "mailpit", false, "plaintext SMTP requires a local Mailpit address"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := config.Config{
				DatabaseURL:     "postgres://app@db/app",
				PublicWebOrigin: config.MaskedString(tc.origin),
				Session:         config.SessionConfig{CookieSecure: tc.secure},
				SMTP: config.SMTPConfig{
					Addr: config.MaskedString(tc.addr), Mode: config.MaskedString(tc.mode),
					From: "sender@example.test", Timeout: time.Second,
				},
			}
			err := cfg.ValidateServe()
			if tc.want == "" {
				require.NoError(t, err)
			} else {
				require.ErrorContains(t, err, tc.want)
			}
		})
	}
}

// The application role's name must be a plain identifier.
func TestTheAppRoleNameIsAPlainIdentifier(t *testing.T) {
	clearEnv(t)
	t.Setenv("HOMEGANIZR_MIGRATE_DATABASE_URL", "postgres://admin@db/app")
	for _, bad := range []string{"App", "1app", "app-role", `app"; DROP TABLE x; --`, strings.Repeat("a", 64)} {
		t.Setenv("HOMEGANIZR_MIGRATE_APP_ROLE", bad)
		cfg, err := config.Load(newFlags(t))
		require.NoError(t, err)
		assert.ErrorContains(t, cfg.ValidateMigrate(), "migrate.app-role", bad)
	}
}

// A password reset link lasts an hour by default, and only a whole number of
// minutes from five minutes to a day; its limits must be positive.
func TestPasswordResetSettings(t *testing.T) {
	clearEnv(t)
	t.Setenv("HOMEGANIZR_DATABASE_URL", "postgres://env")
	cfg, err := config.Load(newFlags(t))
	require.NoError(t, err)
	assert.Equal(t, config.PasswordResetsConfig{Lifetime: time.Hour, RequestLimit: 5, RequestNetworkLimit: 50, RecipientLimit: 5}, cfg.PasswordResets)

	t.Setenv("HOMEGANIZR_PASSWORD_RESETS_LIFETIME", "90m")
	cfg, err = config.Load(newFlags(t))
	require.NoError(t, err)
	assert.Equal(t, 90*time.Minute, cfg.PasswordResets.Lifetime)

	for _, lifetime := range []string{"5m", "24h"} {
		_, err := config.Load(newFlags(t, "--password-resets.lifetime", lifetime))
		require.NoError(t, err, "the bound itself is allowed: %s", lifetime)
	}
	for name, c := range map[string]struct {
		args []string
		want string
	}{
		"too short":          {[]string{"--password-resets.lifetime", "4m"}, "password-resets.lifetime must be a whole number of minutes"},
		"too long":           {[]string{"--password-resets.lifetime", "25h"}, "password-resets.lifetime must be a whole number of minutes"},
		"part of a minute":   {[]string{"--password-resets.lifetime", "10m30s"}, "password-resets.lifetime must be a whole number of minutes"},
		"no lifetime":        {[]string{"--password-resets.lifetime", "0s"}, "password-resets.lifetime must be positive"},
		"no requests":        {[]string{"--password-resets.request-limit", "0"}, "password-resets.request-limit must be positive"},
		"no network":         {[]string{"--password-resets.request-network-limit", "0"}, "password-resets.request-network-limit must be positive"},
		"no recipient mails": {[]string{"--password-resets.recipient-limit", "-1"}, "password-resets.recipient-limit must be positive"},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := config.Load(newFlags(t, c.args...))
			require.Error(t, err)
			assert.Contains(t, err.Error(), c.want)
		})
	}
}
