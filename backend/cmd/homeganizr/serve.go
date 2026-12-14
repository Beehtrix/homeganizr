package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/spf13/cobra"

	"github.com/homeganizr/homeganizr/backend/internal/api"
	"github.com/homeganizr/homeganizr/backend/internal/clientaddr"
	"github.com/homeganizr/homeganizr/backend/internal/config"
	"github.com/homeganizr/homeganizr/backend/internal/events"
	"github.com/homeganizr/homeganizr/backend/internal/handler"
	"github.com/homeganizr/homeganizr/backend/internal/mcp"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/service"
	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/store/cache"
	"github.com/homeganizr/homeganizr/backend/internal/store/postgres"
	"github.com/homeganizr/homeganizr/backend/internal/store/querylog"
	"github.com/homeganizr/homeganizr/backend/internal/store/querymetrics"
)

const keyLayers = "layers"

func newServeCmd(version string, level *slog.LevelVar) *cobra.Command {
	return &cobra.Command{
		Use:   "serve",
		Short: "Run the HTTP server",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			cfg, err := loadConfig(cmd, level, config.Config.ValidateServe)
			if err != nil {
				return err
			}
			return serve(cmd.Context(), cfg, version)
		},
	}
}

func serve(ctx context.Context, cfg config.Config, version string) error {
	log := observability.FromContext(ctx)
	log.LogAttrs(ctx, slog.LevelInfo, "starting", slog.String(observability.KeyVersion, version))

	sender, err := cfg.SMTP.Sender()
	if err != nil {
		return err
	}
	origin, err := cfg.ConfirmationOrigin()
	if err != nil {
		return err
	}

	pool, err := postgres.NewPool(ctx, string(cfg.DatabaseURL), postgres.PoolConfig{
		MaxConns:                 int32(cfg.Database.MaxConns), //nolint:gosec // validated positive, set by the operator
		MaxConnLifetime:          cfg.Database.MaxConnLifetime,
		StatementTimeout:         cfg.Database.StatementTimeout,
		IdleInTransactionTimeout: cfg.Database.IdleInTransactionTimeout,
	})
	if err != nil {
		return fmt.Errorf("database: %w", err)
	}
	// Closed after the servers have drained (below), or here on a failed start.
	poolOpen := true
	defer func() {
		if poolOpen {
			postgres.ClosePool(ctx, pool)
		}
	}()
	if err := postgres.CheckServerVersion(ctx, pool); err != nil {
		return err
	}
	// Row-level security is what keeps households apart in the database: it
	// does nothing for a superuser or a role that bypasses it, and a role
	// that owns or can create objects can take it apart. serve refuses to run
	// as any of them.
	if err := postgres.CheckApplicationRole(ctx, pool); err != nil {
		return err
	}

	if !cfg.Session.CookieSecure {
		// For plain-HTTP development only: the cookie then travels over
		// HTTP, without the __Host- prefix that stops a sibling site from
		// setting it.
		log.LogAttrs(ctx, slog.LevelWarn, "session cookie is not secure: serve the app over HTTPS and keep session.cookie-secure on outside development")
	}

	warnInviteMailLimits(ctx, cfg.Invites)

	metrics := observability.NewMetrics()
	observability.RegisterDBPoolMetrics(metrics.Registerer(), pool)
	mailCtx, stopMail := context.WithCancel(ctx)
	defer stopMail()
	app, err := wireApp(mailCtx, wiring{
		pool: pool, health: postgres.NewHealthRepository(pool), cfg: cfg,
		reg: metrics.Registerer(), version: version, now: time.Now,
		hashing: service.DefaultPasswordConfig, confirmationSender: sender, publicOrigin: origin,
	})
	if err != nil {
		return err
	}
	apiHandler, mcpServer, err := newAPI(app.handler, metrics, cfg.HTTP, log, version, app.auth)
	if err != nil {
		return err
	}
	public := newPublicHandler(apiHandler, mcpServer, metrics, cfg.HTTP, log, app.clients)

	var lc net.ListenConfig
	publicLn, err := lc.Listen(ctx, "tcp", cfg.Addr)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", cfg.Addr, err)
	}
	log.LogAttrs(ctx, slog.LevelInfo, "listener bound", slog.String(observability.KeyServer, serverAPI), slog.String(observability.KeyAddr, publicLn.Addr().String()))
	metricsLn, err := lc.Listen(ctx, "tcp", cfg.Metrics.Addr)
	if err != nil {
		return errors.Join(fmt.Errorf("listen on %s: %w", cfg.Metrics.Addr, err), publicLn.Close())
	}
	log.LogAttrs(ctx, slog.LevelInfo, "listener bound", slog.String(observability.KeyServer, serverMetrics), slog.String(observability.KeyAddr, metricsLn.Addr().String()))
	log.LogAttrs(ctx, slog.LevelInfo, "ready", slog.String(observability.KeyVersion, version))

	// The sweep of expired sessions and stale counters runs beside the
	// servers, from now until they have stopped.
	sweepCtx, stopSweep := context.WithCancel(ctx)
	swept := make(chan struct{})
	go func() {
		defer close(swept)
		app.sweeper.Run(sweepCtx)
	}()
	// So does the job that brings tasks up to date as days turn: once now,
	// then on its interval.
	rollCtx, stopRoll := context.WithCancel(ctx)
	rolled := make(chan struct{})
	go func() {
		defer close(rolled)
		app.rollForwarder.Run(rollCtx)
	}()
	// The live hub too. A signal cancels ctx, so its connections are closed
	// ("going away") while the servers drain: a hijacked connection is not
	// in-flight work net/http waits for.
	hubCtx, stopHub := context.WithCancel(ctx)
	hubDone := make(chan struct{})
	go func() {
		defer close(hubDone)
		app.hub.Run(hubCtx)
	}()
	mailDone := make(chan struct{})
	go func() {
		defer close(mailDone)
		app.confirmations.Run(mailCtx)
	}()
	err = runServers(ctx, cfg.HTTP.ShutdownTimeout,
		boundServer{name: serverAPI, srv: newServer(ctx, public, cfg.HTTP), ln: publicLn},
		boundServer{name: serverMetrics, srv: newMetricsServer(ctx, metrics, cfg.HTTP), ln: metricsLn},
	)
	// The job publishes to the hub and reads the database: stopped first. A
	// run in progress stops at its next query. A job that does not stop
	// within the shutdown timeout is left behind (logged at Error), so that
	// it cannot hang the process.
	stopRoll()
	waitForRollForward(ctx, log, rolled, cfg.HTTP.ShutdownTimeout)
	// Connections still check their sessions in the database: closed before
	// the pool.
	stopMail()
	<-mailDone
	stopHub()
	<-hubDone
	stopSweep()
	<-swept
	postgres.ClosePool(ctx, pool)
	poolOpen = false
	if err != nil {
		return err
	}
	log.LogAttrs(ctx, slog.LevelInfo, "shutdown complete")
	return nil
}

// Layer names, as the "repository chain wired" line lists them.
const (
	layerStorage      = "postgres"
	layerQueryLog     = "query_log"
	layerQueryMetrics = "query_metrics"
	layerCache        = "cache"
)

// app is what serve builds from the configuration: the handler, how
// requests are identified, and how their client address is found.
type app struct {
	handler *handler.Handler
	auth    apiAuth
	clients *clientaddr.Resolver
	sweeper service.Sweeper
	// rollForwarder brings tasks up to date as days turn; its Run must run
	// beside the servers.
	rollForwarder service.RollForwarder
	confirmations *service.Confirmations
	// passwords is the hasher and its queue.
	passwords *service.Passwords
	// hub holds the live connections; its Run must run beside the servers.
	hub *events.Hub
}

// wiring is what wireApp builds from.
type wiring struct {
	pool    *pgxpool.Pool
	health  store.HealthRepository // the health check's storage
	cfg     config.Config
	reg     prometheus.Registerer
	version string
	now     func() time.Time
	// hashing is how passwords are hashed, given the queue's bounds:
	// service.DefaultPasswordConfig in serve, a cheaper one in most tests.
	hashing func(maxConcurrent, maxWaiting, maxPerClient int) service.PasswordConfig
	// liveChecks starts the tickers of the live connections' session
	// checks: nil (real time) in serve; tests tick them themselves.
	liveChecks events.TickerFunc
	// livePings starts the tickers of the live connections' pings: nil
	// (real time) in serve; tests tick them themselves.
	livePings          events.TickerFunc
	confirmationSender service.ConfirmationSender
	publicOrigin       string
	// wrapDevices wraps the devices' storage: nil in serve; a test puts a
	// fault or a pause between two of the service's statements.
	wrapDevices func(store.DeviceRepository) store.DeviceRepository
}

// wireApp builds the repositories, the services and the handler.
func wireApp(ctx context.Context, w wiring) (app, error) {
	pool, cfg, now := w.pool, w.cfg, w.now
	trusted, err := clientaddr.ParseTrusted(cfg.HTTP.TrustedProxies)
	if err != nil {
		return app{}, err
	}
	passwords, err := service.NewPasswords(ctx, w.hashing(cfg.Passwords.MaxConcurrent, cfg.Passwords.MaxWaiting, cfg.Passwords.MaxPerAddress))
	if err != nil {
		return app{}, err
	}
	c := newChain(cfg, w.reg)
	health := wire(c, w.health,
		func(r store.HealthRepository, l querylog.QueryLog) store.HealthRepository {
			return querylog.NewHealthRepository(r, l)
		},
		func(r store.HealthRepository, g prometheus.Registerer) store.HealthRepository {
			return querymetrics.NewHealthRepository(r, g)
		},
		func(r store.HealthRepository) store.HealthRepository { return cache.NewHealthRepository(r) })
	households := wire(c, store.HouseholdRepository(postgres.NewHouseholdRepository()),
		func(r store.HouseholdRepository, l querylog.QueryLog) store.HouseholdRepository {
			return querylog.NewHouseholdRepository(r, l)
		},
		func(r store.HouseholdRepository, g prometheus.Registerer) store.HouseholdRepository {
			return querymetrics.NewHouseholdRepository(r, g)
		},
		func(r store.HouseholdRepository) store.HouseholdRepository {
			return cache.NewHouseholdRepository(r)
		})
	members := wire(c, store.MemberRepository(postgres.NewMemberRepository()),
		func(r store.MemberRepository, l querylog.QueryLog) store.MemberRepository {
			return querylog.NewMemberRepository(r, l)
		},
		func(r store.MemberRepository, g prometheus.Registerer) store.MemberRepository {
			return querymetrics.NewMemberRepository(r, g)
		},
		func(r store.MemberRepository) store.MemberRepository { return cache.NewMemberRepository(r) })
	rooms := wire(c, store.RoomRepository(postgres.NewRoomRepository()),
		func(r store.RoomRepository, l querylog.QueryLog) store.RoomRepository {
			return querylog.NewRoomRepository(r, l)
		},
		func(r store.RoomRepository, g prometheus.Registerer) store.RoomRepository {
			return querymetrics.NewRoomRepository(r, g)
		},
		func(r store.RoomRepository) store.RoomRepository { return cache.NewRoomRepository(r) })
	tasks := wire(c, store.TaskRepository(postgres.NewTaskRepository()),
		func(r store.TaskRepository, l querylog.QueryLog) store.TaskRepository {
			return querylog.NewTaskRepository(r, l)
		},
		func(r store.TaskRepository, g prometheus.Registerer) store.TaskRepository {
			return querymetrics.NewTaskRepository(r, g)
		},
		func(r store.TaskRepository) store.TaskRepository { return cache.NewTaskRepository(r) })
	occurrences := wire(c, store.OccurrenceRepository(postgres.NewOccurrenceRepository()),
		func(r store.OccurrenceRepository, l querylog.QueryLog) store.OccurrenceRepository {
			return querylog.NewOccurrenceRepository(r, l)
		},
		func(r store.OccurrenceRepository, g prometheus.Registerer) store.OccurrenceRepository {
			return querymetrics.NewOccurrenceRepository(r, g)
		},
		func(r store.OccurrenceRepository) store.OccurrenceRepository {
			return cache.NewOccurrenceRepository(r)
		})
	rollForward := wire(c, store.RollForwardRepository(postgres.NewRollForwardRepository()),
		func(r store.RollForwardRepository, l querylog.QueryLog) store.RollForwardRepository {
			return querylog.NewRollForwardRepository(r, l)
		},
		func(r store.RollForwardRepository, g prometheus.Registerer) store.RollForwardRepository {
			return querymetrics.NewRollForwardRepository(r, g)
		},
		func(r store.RollForwardRepository) store.RollForwardRepository {
			return cache.NewRollForwardRepository(r)
		})
	credentials := wire(c, store.CredentialRepository(postgres.NewCredentialRepository()),
		func(r store.CredentialRepository, l querylog.QueryLog) store.CredentialRepository {
			return querylog.NewCredentialRepository(r, l)
		},
		func(r store.CredentialRepository, g prometheus.Registerer) store.CredentialRepository {
			return querymetrics.NewCredentialRepository(r, g)
		},
		func(r store.CredentialRepository) store.CredentialRepository {
			return cache.NewCredentialRepository(r)
		})
	sessions := wire(c, store.SessionRepository(postgres.NewSessionRepository()),
		func(r store.SessionRepository, l querylog.QueryLog) store.SessionRepository {
			return querylog.NewSessionRepository(r, l)
		},
		func(r store.SessionRepository, g prometheus.Registerer) store.SessionRepository {
			return querymetrics.NewSessionRepository(r, g)
		},
		func(r store.SessionRepository) store.SessionRepository {
			return cache.NewSessionRepository(r)
		})
	devices := wire(c, store.DeviceRepository(postgres.NewDeviceRepository()),
		func(r store.DeviceRepository, l querylog.QueryLog) store.DeviceRepository {
			return querylog.NewDeviceRepository(r, l)
		},
		func(r store.DeviceRepository, g prometheus.Registerer) store.DeviceRepository {
			return querymetrics.NewDeviceRepository(r, g)
		},
		func(r store.DeviceRepository) store.DeviceRepository {
			return cache.NewDeviceRepository(r)
		})
	if w.wrapDevices != nil {
		devices = w.wrapDevices(devices)
	}
	throttles := wire(c, store.ThrottleRepository(postgres.NewThrottleRepository()),
		func(r store.ThrottleRepository, l querylog.QueryLog) store.ThrottleRepository {
			return querylog.NewThrottleRepository(r, l)
		},
		func(r store.ThrottleRepository, g prometheus.Registerer) store.ThrottleRepository {
			return querymetrics.NewThrottleRepository(r, g)
		},
		func(r store.ThrottleRepository) store.ThrottleRepository {
			return cache.NewThrottleRepository(r)
		})
	rateLimits := wire(c, store.RateLimitRepository(postgres.NewRateLimitRepository()),
		func(r store.RateLimitRepository, l querylog.QueryLog) store.RateLimitRepository {
			return querylog.NewRateLimitRepository(r, l)
		},
		func(r store.RateLimitRepository, g prometheus.Registerer) store.RateLimitRepository {
			return querymetrics.NewRateLimitRepository(r, g)
		},
		func(r store.RateLimitRepository) store.RateLimitRepository {
			return cache.NewRateLimitRepository(r)
		})
	invites := wire(c, store.InviteRepository(postgres.NewInviteRepository()),
		func(r store.InviteRepository, l querylog.QueryLog) store.InviteRepository {
			return querylog.NewInviteRepository(r, l)
		},
		func(r store.InviteRepository, g prometheus.Registerer) store.InviteRepository {
			return querymetrics.NewInviteRepository(r, g)
		},
		func(r store.InviteRepository) store.InviteRepository { return cache.NewInviteRepository(r) })
	pending := wire(c, store.PendingConfirmationRepository(postgres.NewPendingConfirmationRepository()),
		func(r store.PendingConfirmationRepository, l querylog.QueryLog) store.PendingConfirmationRepository {
			return querylog.NewPendingConfirmationRepository(r, l)
		},
		func(r store.PendingConfirmationRepository, g prometheus.Registerer) store.PendingConfirmationRepository {
			return querymetrics.NewPendingConfirmationRepository(r, g)
		},
		func(r store.PendingConfirmationRepository) store.PendingConfirmationRepository {
			return cache.NewPendingConfirmationRepository(r)
		})
	passwordResets := wire(c, store.PasswordResetRepository(postgres.NewPasswordResetRepository()),
		func(r store.PasswordResetRepository, l querylog.QueryLog) store.PasswordResetRepository {
			return querylog.NewPasswordResetRepository(r, l)
		},
		func(r store.PasswordResetRepository, g prometheus.Registerer) store.PasswordResetRepository {
			return querymetrics.NewPasswordResetRepository(r, g)
		},
		func(r store.PasswordResetRepository) store.PasswordResetRepository {
			return cache.NewPasswordResetRepository(r)
		})
	agentTokens := wire(c, store.AgentTokenRepository(postgres.NewAgentTokenRepository()),
		func(r store.AgentTokenRepository, l querylog.QueryLog) store.AgentTokenRepository {
			return querylog.NewAgentTokenRepository(r, l)
		},
		func(r store.AgentTokenRepository, g prometheus.Registerer) store.AgentTokenRepository {
			return querymetrics.NewAgentTokenRepository(r, g)
		},
		func(r store.AgentTokenRepository) store.AgentTokenRepository {
			return cache.NewAgentTokenRepository(r)
		})
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "repository chain wired", slog.Any(keyLayers, c.layers()))

	householdTx := postgres.NewTransactor(pool, postgres.WithClock(now))
	// The hub checks sessions through the account service, which publishes
	// to the hub: the checker reaches the service once both exist.
	var accounts *service.AccountService
	hub, err := events.NewHub(events.Config{
		Version:                 w.version,
		MaxConnectionsPerMember: cfg.Live.MaxConnectionsPerMember,
		MaxConnections:          cfg.Live.MaxConnections,
		PingInterval:            cfg.Live.PingInterval,
		SessionCheckInterval:    cfg.Live.SessionCheckInterval,
		CheckTicker:             w.liveChecks,
		PingTicker:              w.livePings,
	}, handler.EncodeLive, func(ctx context.Context) error { return accounts.CheckSession(ctx) }, w.reg)
	if err != nil {
		return app{}, err
	}
	accounts = service.NewAccountService(service.AccountDeps{
		Households: households, Members: members, Credentials: credentials,
		Sessions: sessions, Throttles: throttles, RateLimits: rateLimits,
		HouseholdTx: householdTx, IdentityTx: postgres.NewIdentityTransactor(pool),
		Passwords: passwords, Now: now, Events: hub,
		PendingConfirmations: pending, ConfirmationTx: householdTx, PasswordResets: passwordResets,
		Devices: devices,
	}, service.AccountConfig{
		CreationOpen:         cfg.Households.CreationOpen,
		CreationLimit:        cfg.Households.CreationLimit,
		CreationNetworkLimit: cfg.Households.CreationNetworkLimit,
		CreationWindow:       cfg.Households.CreationWindow,
		EmailLimit:           cfg.SignIn.EmailLimit,
		EmailWindow:          cfg.SignIn.EmailWindow,
		NetworkLimit:         cfg.SignIn.NetworkLimit,
		MaxCounterRows:       int64(cfg.Counters.MaxRows),
		SweepInterval:        cfg.Sweep.Interval,
	})
	schedules := service.NewScheduleService(now, households, householdTx,
		service.NewMemberLimiter(cfg.Preview.RatePerMinute, cfg.Preview.Burst, now)).WithTasks(tasks, occurrences)
	roomService := &service.RoomService{
		Rooms: rooms, Tasks: tasks, Members: members, Tx: householdTx, Now: now, Events: hub,
		Limiter: service.NewMemberLimiter(cfg.Rooms.WriteRatePerMinute, cfg.Rooms.WriteBurst, now),
	}
	taskService := &service.TaskService{
		Tasks: tasks, Occurrences: occurrences, Households: households, Members: members, Tx: householdTx, Now: now, Events: hub,
		RollForwardLock: postgres.NewRollForwardLock(pool),
		Limiter:         service.NewMemberLimiter(cfg.Tasks.WriteRatePerMinute, cfg.Tasks.WriteBurst, now),
		UndoWindow:      cfg.Tasks.UndoWindow,
		IdentityTx:      postgres.NewIdentityTransactor(pool), RollForward: rollForward,
	}
	householdService := &service.HouseholdService{Tasks: taskService, Members: members}
	memberService := &service.MemberService{Members: members, Tx: householdTx}
	cookie := api.NewSessionCookie(cfg.Session.CookieSecure, service.SessionLifetime)
	confirmations := service.NewConfirmations(ctx, accounts, w.confirmationSender, w.publicOrigin)
	membership := service.NewMembershipService(accounts, confirmations, invites, tasks, householdTx, hub, service.MembershipConfig{
		InviteLifetime: cfg.Invites.Lifetime, HouseholdMailLimit: cfg.Invites.HouseholdMailLimit,
		HouseholdDailyMailLimit: cfg.Invites.HouseholdDailyMailLimit, DeploymentMailLimit: cfg.Invites.DeploymentMailLimit,
	})
	resets := service.NewPasswordResetService(accounts, confirmations, passwordResets, householdTx, service.PasswordResetConfig{
		Lifetime: cfg.PasswordResets.Lifetime, RequestLimit: cfg.PasswordResets.RequestLimit,
		RequestNetworkLimit: cfg.PasswordResets.RequestNetworkLimit, RecipientLimit: cfg.PasswordResets.RecipientLimit,
	})
	deviceService := service.NewDeviceService(accounts, service.NewMemberLimiter(service.DeviceWriteRatePerMinute, service.DeviceWriteBurst, now))
	agents := service.NewAgentService(accounts, agentTokens,
		service.NewMemberLimiter(cfg.AgentTokens.WriteRatePerMinute, cfg.AgentTokens.WriteBurst, now),
		service.AgentConfig{
			FailureLimit: cfg.AgentTokens.FailureLimit, FailureNetworkLimit: cfg.AgentTokens.FailureNetworkLimit,
			CreationLimit: cfg.AgentTokens.CreationLimit,
		})
	return app{
		handler: handler.New(service.NewHealthService(health, w.version), schedules, accounts, cookie).
			WithLive(hub).WithRooms(roomService).WithTasks(taskService).WithMembers(memberService).
			WithConfirmations(confirmations).WithMembership(membership).WithAgents(agents).WithHouseholds(householdService).
			WithPasswordResets(resets).WithDevices(deviceService),
		confirmations: confirmations,
		auth: apiAuth{
			authenticator: service.Authenticator{Sessions: accounts, Tokens: agents},
			// The cookie on the app's requests; an access token only on a
			// tool call through the agent endpoint, which its gate accepted.
			carriers: []api.Carrier{cookie, api.AgentTokenCarrier{}},
			policy:   service.AgentPolicy{Agents: agents},
			gate:     api.AgentTokenGate(agents),
			devices:  api.NewDeviceCookie(cfg.Session.CookieSecure),
		},
		clients: clientaddr.New(trusted),
		sweeper: service.Sweeper{Accounts: accounts, Interval: cfg.Sweep.Interval},
		rollForwarder: service.RollForwarder{
			Tasks: taskService, Interval: cfg.Tasks.RollForwardInterval, Metrics: observability.NewRollForwardMetrics(w.reg),
		},
		passwords: passwords,
		hub:       hub,
	}, nil
}

// apiAuth is how the pipeline identifies requests: the authenticator, and
// the carriers a proof can arrive in, in the order they are read; and how
// the agent endpoint does: its gate (the access token) and its tool policy.
type apiAuth struct {
	authenticator api.Authenticator
	carriers      []api.Carrier
	// policy decides which tools a caller may use; nil allows all.
	policy mcp.ToolPolicy
	// gate authenticates a request to the agent endpoint; nil for none.
	gate func(http.Handler) http.Handler
	// devices is the cookie that remembers a member's devices.
	devices *api.DeviceCookie
}

// chain is the repository layer configuration every repository is wired
// with, from storage up: postgres, query log, then query metrics and cache
// when enabled, then the services. A disabled layer is simply absent. The
// query log is always there: the log level decides whether it writes.
type chain struct {
	log     querylog.QueryLog
	reg     prometheus.Registerer
	metrics bool
	cache   bool
}

func newChain(cfg config.Config, reg prometheus.Registerer) chain {
	return chain{
		log:     querylog.NewQueryLog(cfg.Database.SlowQueryThreshold),
		reg:     reg,
		metrics: cfg.Repository.Metrics.Enabled,
		cache:   cfg.Repository.Cache.Enabled,
	}
}

// layers names the layers of the chain, storage first.
func (c chain) layers() []string {
	layers := []string{layerStorage, layerQueryLog}
	if c.metrics {
		layers = append(layers, layerQueryMetrics)
	}
	if c.cache {
		layers = append(layers, layerCache)
	}
	return layers
}

// wire wraps a storage repository in the chain's layers.
func wire[R any](c chain, storage R, logged func(R, querylog.QueryLog) R, measured func(R, prometheus.Registerer) R, cached func(R) R) R {
	repo := logged(storage, c.log)
	if c.metrics {
		repo = measured(repo, c.reg)
	}
	if c.cache {
		repo = cached(repo)
	}
	return repo
}

// waitForRollForward waits until the roll-forward job has stopped (done is
// closed), at most bound. Past it, it logs at Error and returns: shutdown
// goes on without the job.
func waitForRollForward(ctx context.Context, log *slog.Logger, done <-chan struct{}, bound time.Duration) {
	timer := time.NewTimer(bound)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
		log.LogAttrs(ctx, slog.LevelError, "the roll-forward job did not stop in time: shutting down without it",
			observability.Millis(observability.KeyTimeoutMS, bound))
	}
}

// Keys of the invite mail limits' start-up line: the settings' values.
const (
	keyHouseholdMailLimit      = "household_mail_limit"
	keyHouseholdDailyMailLimit = "household_daily_mail_limit"
	keyDeploymentMailLimit     = "deployment_mail_limit"
)

// warnInviteMailLimits writes one Warn when a household's invite mail limit
// is not below the deployment's: a household is capped by the lower of its
// hour's and its day's limit, so when both reach the deployment's, that
// household's own limit never refuses before the deployment's does, and one
// household can use up the deployment's hour and pause invite mail for every
// other. It does not refuse to start, so that an existing deployment gains no
// required setting.
func warnInviteMailLimits(ctx context.Context, c config.InvitesConfig) {
	if min(c.HouseholdMailLimit, c.HouseholdDailyMailLimit) < c.DeploymentMailLimit {
		return
	}
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn,
		"invite mail limits: a household's limit is not below the deployment's, so one household can pause invite mail for all",
		slog.Int(keyHouseholdMailLimit, c.HouseholdMailLimit),
		slog.Int(keyHouseholdDailyMailLimit, c.HouseholdDailyMailLimit),
		slog.Int(keyDeploymentMailLimit, c.DeploymentMailLimit))
}
