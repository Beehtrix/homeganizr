package main

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/api"
	"github.com/homeganizr/homeganizr/backend/internal/config"
	"github.com/homeganizr/homeganizr/backend/internal/events"
	"github.com/homeganizr/homeganizr/backend/internal/events/eventstest"
	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/service"
	"github.com/homeganizr/homeganizr/backend/internal/store/postgres"
	"github.com/homeganizr/homeganizr/backend/internal/testdb"
)

// clock is a settable clock, shared by every service of an app stack.
type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

// appConfig is the configuration of an app stack: the defaults, with a
// creation limit high enough for a test to create several households.
func appConfig(httpCfg config.HTTPConfig) config.Config {
	return config.Config{
		HTTP:       httpCfg,
		Database:   config.DatabaseConfig{SlowQueryThreshold: time.Hour},
		Session:    config.SessionConfig{CookieSecure: true},
		Households: config.HouseholdsConfig{CreationOpen: true, CreationLimit: 50, CreationNetworkLimit: 500, CreationWindow: time.Hour},
		Preview:    config.PreviewConfig{RatePerMinute: 600, Burst: 100},
		Rooms:      config.RoomsConfig{WriteRatePerMinute: 6000, WriteBurst: 1000},
		Tasks:      config.TasksConfig{WriteRatePerMinute: 6000, WriteBurst: 1000, UndoWindow: service.DefaultUndoWindow, RollForwardInterval: time.Minute},
		Invites: config.InvitesConfig{
			Lifetime: 7 * 24 * time.Hour, HouseholdMailLimit: 20,
			HouseholdDailyMailLimit: service.DefaultHouseholdDailyMailLimit, DeploymentMailLimit: service.DefaultDeploymentMailLimit,
		},
		PasswordResets: config.PasswordResetsConfig{
			Lifetime: service.DefaultPasswordResetLifetime, RequestLimit: service.DefaultPasswordResetRequestLimit,
			RequestNetworkLimit: service.DefaultPasswordResetRequestNetworkLimit, RecipientLimit: service.DefaultPasswordResetRecipientLimit,
		},
		AgentTokens: config.AgentTokensConfig{
			FailureLimit: service.DefaultAgentTokenFailureLimit, FailureNetworkLimit: service.DefaultAgentTokenFailureNetworkLimit,
			WriteRatePerMinute: 6000, WriteBurst: 1000, CreationLimit: service.DefaultAgentTokenCreationLimit,
		},
		Passwords: config.PasswordsConfig{MaxConcurrent: 4, MaxWaiting: service.DefaultMaxWaiting, MaxPerAddress: service.DefaultMaxPerClient},
		SignIn: config.SignInConfig{
			EmailLimit: service.DefaultEmailLimit, EmailWindow: service.DefaultEmailWindow, NetworkLimit: service.DefaultNetworkLimit,
		},
		Counters: config.CountersConfig{MaxRows: service.DefaultMaxCounterRows},
		Sweep:    config.SweepConfig{Interval: time.Hour},
		Live:     config.LiveConfig{PingInterval: 30 * time.Second, SessionCheckInterval: time.Minute, MaxConnectionsPerMember: 10, MaxConnections: 10000},
	}
}

// appStack is the public handler as serve wires it, over a fresh migrated
// database reached as the application role, with a settable clock.
type appStack struct {
	stack
	clock   *clock
	mailbox capturedMail
	// superuser is a pool of the bootstrap superuser, which skips row-level
	// security and so sees every row, for seeding and checking what the app
	// wrote. It is not the migration role: that one is a plain owner, bound
	// by the policies (testdb).
	superuser *pgxpool.Pool
	pool      *pgxpool.Pool
	hub       *events.Hub
	// sweeper is the sweep serve runs on a ticker; tests call it directly.
	sweeper service.Sweeper
	// rollForwarder is the roll-forward job serve runs on a ticker; tests
	// call it directly (rollForward).
	rollForwarder service.RollForwarder
	// logger is the stack's logger, whose lines logs records.
	logger *slog.Logger
	// cookieName is the session cookie's name for the configuration.
	cookieName string
	// passwords is the app's hasher, whose queue a test may fill itself.
	passwords *service.Passwords
	// stopHub stops the live hub, as a shutdown does, and waits for it.
	stopHub func()
	// publicWith builds the public handler of this same app with the HTTP
	// settings given (the request timeout is part of it), so that a test
	// can set up under normal settings and put the part it tests under
	// others.
	publicWith func(config.HTTPConfig) http.Handler
	// liveChecks runs the live connections' session checks: they run
	// when a test ticks them, not on real time.
	liveChecks *eventstest.Ticks
	// livePings pings the live connections: when a test ticks them, not on
	// real time.
	livePings *eventstest.Ticks
	// otherInstance wires another instance of the app over the same
	// database and clock, and returns its roll-forward job: what a second
	// server would run.
	otherInstance func(t *testing.T) service.RollForwarder
}

// cheapHashing hashes passwords with tiny argon2id parameters, so that the
// app stack's tests check their rule and not the machine's speed under a
// request deadline. TestTheProductionHashingParameters runs the real ones.
func cheapHashing(maxConcurrent, maxWaiting, maxPerClient int) service.PasswordConfig {
	cfg := service.DefaultPasswordConfig(maxConcurrent, maxWaiting, maxPerClient)
	cfg.MemoryKiB, cfg.Iterations = 64, 1
	return cfg
}

// newAppStack is the app stack with cheap password hashing.
func newAppStack(t *testing.T, cfg config.Config) appStack {
	t.Helper()
	return newAppStackHashing(t, cfg, cheapHashing)
}

// newAppStackHashing is the app stack, hashing passwords with hashing.
func newAppStackHashing(t *testing.T, cfg config.Config, hashing func(int, int, int) service.PasswordConfig) appStack {
	t.Helper()
	return newAppStackWithSender(t, cfg, hashing, make(capturedMail, 16))
}

func newAppStackWithSender(t *testing.T, cfg config.Config, hashing func(int, int, int) service.PasswordConfig, mailbox capturedMail) appStack {
	t.Helper()
	return newAppStackSending(t, cfg, hashing, mailbox, mailbox)
}

// newAppStackSending is the app stack whose delivery worker sends through
// sender; mailbox is what the stack's tests read (sender may deliver to it).
func newAppStackSending(t *testing.T, cfg config.Config, hashing func(int, int, int) service.PasswordConfig, mailbox capturedMail, sender service.ConfirmationSender) appStack {
	t.Helper()
	ownerURL, appURL := testdb.Migrated(t)
	logger, rec := logtest.New(t)
	ctx := observability.WithLogger(t.Context(), logger)
	// Eight connections, unless the configuration names a size.
	maxConns := int32(8)
	if cfg.Database.MaxConns > 0 {
		maxConns = int32(cfg.Database.MaxConns) //nolint:gosec // a test's small pool size
	}
	pool, err := postgres.NewPool(ctx, appURL, postgres.PoolConfig{
		MaxConns: maxConns, MaxConnLifetime: time.Hour, StatementTimeout: 10 * time.Second, IdleInTransactionTimeout: 10 * time.Second,
	})
	require.NoError(t, err)
	t.Cleanup(pool.Close)
	require.NoError(t, postgres.CheckApplicationRole(ctx, pool), "the stack runs as the application role")
	// Four connections: a test may hold two rows and still look around.
	superuser, err := postgres.NewPool(ctx, testdb.SuperuserURL(t, ownerURL), postgres.PoolConfig{
		MaxConns: 4, MaxConnLifetime: time.Hour, StatementTimeout: 10 * time.Second, IdleInTransactionTimeout: 10 * time.Second,
	})
	require.NoError(t, err)
	t.Cleanup(superuser.Close)

	c := &clock{t: time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)}
	m := observability.NewMetrics()
	p := &pinger{}
	checks, pings := eventstest.NewTicks(), eventstest.NewTicks()
	a, err := wireApp(ctx, wiring{
		pool: pool, health: p, cfg: cfg, reg: m.Registerer(), version: "t", now: c.Now, hashing: hashing,
		liveChecks: checks.Ticker, livePings: pings.Ticker,
		confirmationSender: sender, publicOrigin: "https://web.example.test", wrapDevices: deviceFault,
	})
	require.NoError(t, err)
	mailCtx, stopMail := context.WithCancel(ctx)
	mailDone := make(chan struct{})
	go func() {
		defer close(mailDone)
		a.confirmations.Run(mailCtx)
	}()
	t.Cleanup(func() {
		stopMail()
		<-mailDone
	})
	apiHandler, srv, err := newAPI(a.handler, m, cfg.HTTP, logger, "t", a.auth)
	require.NoError(t, err)
	// The live hub runs as in serve; stopped before the pool closes.
	hubCtx, cancelHub := context.WithCancel(ctx)
	hubDone := make(chan struct{})
	go func() {
		defer close(hubDone)
		a.hub.Run(hubCtx)
	}()
	stopHub := func() {
		cancelHub()
		<-hubDone
	}
	t.Cleanup(stopHub)
	cookieName := api.SessionCookieName
	if !cfg.Session.CookieSecure {
		cookieName = api.InsecureSessionCookieName
	}
	return appStack{
		stack:         stack{public: newPublicHandler(apiHandler, srv, m, cfg.HTTP, logger, a.clients), metrics: m, pinger: p, logs: rec},
		clock:         c,
		superuser:     superuser,
		pool:          pool,
		hub:           a.hub,
		sweeper:       a.sweeper,
		rollForwarder: a.rollForwarder,
		logger:        logger,
		cookieName:    cookieName,
		passwords:     a.passwords,
		stopHub:       stopHub,
		publicWith: func(h config.HTTPConfig) http.Handler {
			return newPublicHandler(apiHandler, srv, m, h, logger, a.clients)
		},
		liveChecks:   checks,
		livePings:     pings,
		mailbox:       mailbox,
		otherInstance: func(t *testing.T) service.RollForwarder {
			t.Helper()
			other, err := wireApp(ctx, wiring{
				pool: pool, health: &pinger{}, cfg: cfg, reg: observability.NewMetrics().Registerer(), version: "t", now: c.Now, hashing: hashing,
				liveChecks: eventstest.NewTicks().Ticker, livePings: eventstest.NewTicks().Ticker,
				confirmationSender: sender, publicOrigin: "https://web.example.test",
			})
			require.NoError(t, err)
			return other.rollForwarder
		},
	}
}

// call sends a request through the public handler. headers are name, value
// pairs.
func (s stack) call(t *testing.T, method, target, body string, headers ...string) *httptest.ResponseRecorder {
	t.Helper()
	return s.callContext(t, t.Context(), method, target, body, headers...)
}

// callContext is call with the request's context.
func (s stack) callContext(t *testing.T, ctx context.Context, method, target, body string, headers ...string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequestWithContext(ctx, method, target, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Add(headers[i], headers[i+1])
	}
	rec := httptest.NewRecorder()
	s.public.ServeHTTP(rec, req)
	return rec
}

// sessionCookie returns the session cookie a response sets, under either
// name, or nil.
func sessionCookie(rec *httptest.ResponseRecorder) *http.Cookie {
	for _, c := range rec.Result().Cookies() { //nolint:bodyclose // a recorder's body needs no closing
		if c.Name == api.SessionCookieName || c.Name == api.InsecureSessionCookieName {
			return c
		}
	}
	return nil
}

// deviceCookie is the cookie that remembers the browser's devices, which the
// response sets, or nil.
func deviceCookie(rec *httptest.ResponseRecorder) *http.Cookie {
	for _, c := range rec.Result().Cookies() { //nolint:bodyclose // a recorder's body needs no closing
		if c.Name == api.DevicesCookieName || c.Name == api.InsecureDevicesCookieName {
			return c
		}
	}
	return nil
}

// rows counts the rows of a table, as the migration role, which sees them
// all.
func (s appStack) rows(t *testing.T, table string) int {
	t.Helper()
	var n int
	require.NoError(t, s.superuser.QueryRow(t.Context(), "SELECT count(*) FROM "+table).Scan(&n))
	return n
}

// cookieHeader is the Cookie header that sends c back.
func cookieHeader(c *http.Cookie) string { return c.Name + "=" + c.Value }

// testPassword is the password of every household these tests create.
const testPassword = "correct horse battery"

// createHousehold creates a household for email, in the language of
// acceptLanguage, and returns its first member's session cookie.
func (s appStack) createHousehold(t *testing.T, email, acceptLanguage string) *http.Cookie {
	t.Helper()
	rec := s.completeSignup(t, "Ada", email, testPassword, "Europe/Paris", acceptLanguage)
	c := sessionCookie(rec)
	require.NotNil(t, c)
	return c
}

// completeSignup submits the signup form and explicitly redeems the emailed link.
func (s appStack) completeSignup(t *testing.T, name, email, password, zone, acceptLanguage string) *httptest.ResponseRecorder {
	t.Helper()
	acceptedSignup(t, s.call(t, http.MethodPost, requestConfirmationPath,
		householdBody(t, name, email, password, zone), "Accept-Language", acceptLanguage))
	token := confirmationToken(t, s.mailbox.receive(t))
	rec := s.call(t, http.MethodPost, confirmHouseholdPath, confirmBody(t, token, password))
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	return rec
}
