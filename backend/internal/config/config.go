// Package config is the only place that reads flags, environment variables and
// config files. Everything else receives the typed Config explicitly.
//
// Precedence, highest first: flags, environment variables (prefix HOMEGANIZR_,
// dots and dashes become underscores), config file, defaults.
package config

import (
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"regexp"
	"strings"
	"time"

	"github.com/spf13/pflag"
	"github.com/spf13/viper"

	"github.com/homeganizr/homeganizr/backend/internal/clientaddr"
)

const envPrefix = "HOMEGANIZR"

// Config is the validated application configuration.
//
// It is logged at startup (see LogValue): a field that can hold a secret
// must have a type that masks itself, such as DSN. A test fails on any new
// string field that is not classified.
type Config struct {
	Addr string `mapstructure:"addr"`
	// DatabaseURL is the connection `serve` uses: the application role, which
	// is not a superuser, owns no table and cannot bypass row-level security
	// (serve checks it at start-up).
	DatabaseURL DSN `mapstructure:"database-url"`
	// Migrate is what `migrate` uses.
	Migrate MigrateConfig `mapstructure:"migrate"`
	// ValkeyURL is read but not used yet; the cache is a pass-through.
	ValkeyURL       DSN                  `mapstructure:"valkey-url"`
	Log             LogConfig            `mapstructure:"log"`
	Metrics         MetricsConfig        `mapstructure:"metrics"`
	HTTP            HTTPConfig           `mapstructure:"http"`
	Database        DatabaseConfig       `mapstructure:"database"`
	Repository      RepositoryConfig     `mapstructure:"repository"`
	Session         SessionConfig        `mapstructure:"session"`
	Households      HouseholdsConfig     `mapstructure:"households"`
	Preview         PreviewConfig        `mapstructure:"preview"`
	Rooms           RoomsConfig          `mapstructure:"rooms"`
	Tasks           TasksConfig          `mapstructure:"tasks"`
	Invites         InvitesConfig        `mapstructure:"invites"`
	PasswordResets  PasswordResetsConfig `mapstructure:"password-resets"`
	AgentTokens     AgentTokensConfig    `mapstructure:"agent-tokens"`
	Passwords       PasswordsConfig      `mapstructure:"passwords"`
	SignIn          SignInConfig         `mapstructure:"sign-in"`
	Counters        CountersConfig       `mapstructure:"counters"`
	Sweep           SweepConfig          `mapstructure:"sweep"`
	Live            LiveConfig           `mapstructure:"live"`
	PublicWebOrigin MaskedString         `mapstructure:"public-web-origin"`
	SMTP            SMTPConfig           `mapstructure:"smtp"`
}

// LiveConfig is the live connection (GET /api/v1/live): the WebSocket that
// keeps open screens current.
type LiveConfig struct {
	// PingInterval is how often the server pings each connection; one that
	// does not answer within it is dropped.
	PingInterval time.Duration `mapstructure:"ping-interval"`
	// SessionCheckInterval is how often each connection checks that its
	// session is still on, without renewing it.
	SessionCheckInterval time.Duration `mapstructure:"session-check-interval"`
	// MaxConnectionsPerMember is how many connections one member may hold
	// at once; one more is refused with 429.
	MaxConnectionsPerMember int `mapstructure:"max-connections-per-member"`
	// MaxConnections is how many connections the instance holds at once,
	// all households together; one more is refused with 503.
	MaxConnections int `mapstructure:"max-connections"`
}

// CountersConfig bounds the tables that count wrong sign-in tries and
// household creations.
type CountersConfig struct {
	// MaxRows is the ceiling on rows. It applies to sign_in_throttles as a
	// whole and to each flow of rate_limits on its own (seven flows, so that
	// table can hold up to seven times the value). Counters
	// that name a member, a household or a live link count against it like any
	// other but are never evicted. At the ceiling a request that needs a new row makes room by evicting old
	// unprotected rows, and is refused with the usual wait answer only when
	// no room can be made.
	MaxRows int `mapstructure:"max-rows"`
}

// SignInConfig is the ceiling on wrong sign-in tries per email and per IPv6
// /48. The other limits (5 wrong tries for one email from one network
// address, 20 from one address) are product rules, fixed in the service.
type SignInConfig struct {
	// EmailLimit wrong tries for one email, from every network address
	// together, within EmailWindow pause that email.
	EmailLimit  int           `mapstructure:"email-limit"`
	EmailWindow time.Duration `mapstructure:"email-window"`
	// NetworkLimit wrong tries from one IPv6 /48, whatever the emails,
	// within an hour pause that /48.
	NetworkLimit int `mapstructure:"network-limit"`
}

// SweepConfig is the background clean-up of expired sessions and stale
// counters.
type SweepConfig struct {
	// Interval between two sweeps; the first runs at start-up.
	Interval time.Duration `mapstructure:"interval"`
}

// SessionConfig is the session cookie.
type SessionConfig struct {
	// CookieSecure sets the cookie's Secure attribute: the browser sends it
	// over HTTPS only. On by default; the development tasks turn it off for
	// plain-HTTP localhost.
	CookieSecure bool `mapstructure:"cookie-secure"`
}

// HouseholdsConfig is who may create a household, and how often.
type HouseholdsConfig struct {
	// CreationOpen lets anyone who reaches the app create a household. When
	// off, the sign-in screen does not offer it and the server refuses it.
	CreationOpen bool `mapstructure:"creation-open"`
	// CreationLimit bounds confirmation requests from one network address
	// (an IPv6 /64) per CreationWindow. CreationNetworkLimit applies to an
	// IPv6 /48.
	CreationLimit        int           `mapstructure:"creation-limit"`
	CreationNetworkLimit int           `mapstructure:"creation-network-limit"`
	CreationWindow       time.Duration `mapstructure:"creation-window"`
}

// PreviewConfig limits the schedule preview, per member.
type PreviewConfig struct {
	// RatePerMinute previews a minute, after a Burst at once.
	RatePerMinute int `mapstructure:"rate-per-minute"`
	Burst         int `mapstructure:"burst"`
}

// RoomsConfig limits the changes to rooms (add, rename, move, remove), per
// member.
type RoomsConfig struct {
	// WriteRatePerMinute changes a minute, after a WriteBurst at once.
	WriteRatePerMinute int `mapstructure:"write-rate-per-minute"`
	WriteBurst         int `mapstructure:"write-burst"`
}

// TasksConfig limits the changes to tasks (create, edit, complete, discard,
// undo), per member, and says how long an undo is accepted.
type TasksConfig struct {
	// WriteRatePerMinute changes a minute, after a WriteBurst at once.
	WriteRatePerMinute int `mapstructure:"write-rate-per-minute"`
	WriteBurst         int `mapstructure:"write-burst"`
	// UndoWindow is how long after an occurrence was completed or discarded
	// it can be brought back.
	UndoWindow time.Duration `mapstructure:"undo-window"`
	// RollForwardInterval is how often each instance looks for households
	// whose day has turned and brings their tasks up to date (it also does
	// at start-up).
	RollForwardInterval time.Duration `mapstructure:"roll-forward-interval"`
}

// AgentTokensConfig limits agent access: failed uses of access tokens at the
// agent endpoint, per network address, and a member's changes to agent
// access (creating and revoking tokens, the household's limits).
type AgentTokensConfig struct {
	// FailureLimit failed token uses from one network address (an IPv6 /64)
	// within an hour pause that address's token uses until the hour is over;
	// FailureNetworkLimit from one IPv6 /48.
	FailureLimit        int `mapstructure:"failure-limit"`
	FailureNetworkLimit int `mapstructure:"failure-network-limit"`
	// WriteRatePerMinute changes a minute, after a WriteBurst at once.
	WriteRatePerMinute int `mapstructure:"write-rate-per-minute"`
	WriteBurst         int `mapstructure:"write-burst"`
	// CreationLimit is how many tokens a member may create within 30 days,
	// revoked ones included.
	CreationLimit int `mapstructure:"creation-limit"`
}

// InvitesConfig is how long an invite link lasts and how many invite emails
// a household may send.
type InvitesConfig struct {
	// Lifetime is how long an invite's link works after it was sent (or sent
	// again).
	Lifetime time.Duration `mapstructure:"lifetime"`
	// HouseholdMailLimit invite emails (new invites and sending again) one
	// household may send per hour.
	HouseholdMailLimit int `mapstructure:"household-mail-limit"`
	// HouseholdDailyMailLimit invite emails one household may send in the 24
	// hours that start at its first message.
	HouseholdDailyMailLimit int `mapstructure:"household-daily-mail-limit"`
	// DeploymentMailLimit invite emails all households together may send in
	// the hour that starts at the first message.
	DeploymentMailLimit int `mapstructure:"deployment-mail-limit"`
}

// PasswordResetsConfig is how long a password reset link lasts and how
// often one may be asked for.
type PasswordResetsConfig struct {
	// Lifetime is how long a reset link works after it was created: a whole
	// number of minutes, from MinPasswordResetLifetime to
	// MaxPasswordResetLifetime.
	Lifetime time.Duration `mapstructure:"lifetime"`
	// RequestLimit requests for a link may come from one network address
	// (an IPv6 /64) per hour, and RequestNetworkLimit from one IPv6 /48.
	RequestLimit        int `mapstructure:"request-limit"`
	RequestNetworkLimit int `mapstructure:"request-network-limit"`
	// RecipientLimit reset emails one address may be sent per hour (and at
	// most one a minute); more are silently not sent.
	RecipientLimit int `mapstructure:"recipient-limit"`
}

// PasswordsConfig bounds password hashing.
type PasswordsConfig struct {
	// MaxConcurrent password hashes are computed at once (each holds 19 MiB);
	// others wait their turn.
	MaxConcurrent int `mapstructure:"max-concurrent"`
	// MaxWaiting requests may wait for their turn beyond MaxConcurrent, and
	// one network address may have MaxPerAddress hashing or waiting at once.
	// Beyond either, a sign-in or a household creation is refused at once
	// with the usual wait answer.
	MaxWaiting    int `mapstructure:"max-waiting"`
	MaxPerAddress int `mapstructure:"max-per-address"`
}

// MigrateConfig is the configuration of `homeganizr migrate`.
type MigrateConfig struct {
	// DatabaseURL is the migration role's connection: the role that owns the
	// tables. It may be the database's admin.
	DatabaseURL DSN `mapstructure:"database-url"`
	// AppRole names the application role migrations grant their rights to.
	// Migrations never create it; they stop when it does not exist.
	AppRole string `mapstructure:"app-role"`
}

// roleNameRe is what an application role name may be: a plain PostgreSQL
// identifier, so that it needs no quoting in a log line or a message.
var roleNameRe = regexp.MustCompile(`^[a-z_][a-z0-9_]{0,62}$`)

// LogConfig is the application log.
type LogConfig struct {
	// Level is the minimum level written: debug, info, warn or error.
	Level string `mapstructure:"level"`
}

// SlogLevel is Level as a slog.Level (Validate has checked it parses).
func (c LogConfig) SlogLevel() slog.Level {
	var l slog.Level
	if err := l.UnmarshalText([]byte(c.Level)); err != nil {
		return slog.LevelInfo
	}
	return l
}

// MetricsConfig is the operator-only metrics listener. /metrics is never
// served on the public address.
type MetricsConfig struct {
	Addr string `mapstructure:"addr"`
}

// HTTPConfig bounds what a client can make the public server do.
type HTTPConfig struct {
	ReadHeaderTimeout time.Duration `mapstructure:"read-header-timeout"`
	ReadTimeout       time.Duration `mapstructure:"read-timeout"`
	WriteTimeout      time.Duration `mapstructure:"write-timeout"`
	IdleTimeout       time.Duration `mapstructure:"idle-timeout"`
	// RequestTimeout is the deadline of the context every handler receives,
	// the MCP endpoint included (its calls are plain request/response).
	RequestTimeout  time.Duration `mapstructure:"request-timeout"`
	ShutdownTimeout time.Duration `mapstructure:"shutdown-timeout"`
	MaxHeaderBytes  int           `mapstructure:"max-header-bytes"`
	MaxBodyBytes    int64         `mapstructure:"max-body-bytes"`
	// TrustedProxies lists, separated by commas, the addresses and CIDR
	// prefixes of the reverse proxies whose X-Forwarded-For header is
	// believed when deciding a request's network address. Empty (the
	// default): the connection's address is the client's.
	TrustedProxies string `mapstructure:"trusted-proxies"`
}

// DatabaseConfig is the application's connection pool.
type DatabaseConfig struct {
	MaxConns int `mapstructure:"max-conns"`
	// MaxConnLifetime recycles connections so a failover or a changed
	// credential is picked up.
	MaxConnLifetime time.Duration `mapstructure:"max-conn-lifetime"`
	// StatementTimeout is set on every connection (statement_timeout).
	StatementTimeout time.Duration `mapstructure:"statement-timeout"`
	// IdleInTransactionTimeout is set on every connection
	// (idle_in_transaction_session_timeout): a transaction left open is ended.
	IdleInTransactionTimeout time.Duration `mapstructure:"idle-in-transaction-timeout"`
	// SlowQueryThreshold is the repository call duration above which the
	// query log writes a "slow query" Warn.
	SlowQueryThreshold time.Duration `mapstructure:"slow-query-threshold"`
}

type RepositoryConfig struct {
	Cache   Switch `mapstructure:"cache"`
	Metrics Switch `mapstructure:"metrics"`
}

type Switch struct {
	Enabled bool `mapstructure:"enabled"`
}

// Bounds Validate holds some settings to.
const (
	// MinSweepInterval is the shortest sweep.interval: each sweep runs
	// several transactions, and most counters only go stale after an hour (a
	// household's invite day counter after 24).
	MinSweepInterval = time.Minute
	// MinLiveInterval is the shortest live.ping-interval and
	// live.session-check-interval: each tick costs every connection a frame
	// or a database transaction.
	MinLiveInterval = time.Second
	// MaxEmailWindow is the longest sign-in.email-window: a counter starts
	// again from zero after an hour without a wrong try (service.ForgetAfter),
	// so tries further apart never add up whatever the window.
	MaxEmailWindow = time.Hour
	// MinPasswordResetLifetime and MaxPasswordResetLifetime bound
	// password-resets.lifetime: a link must last long enough for its email
	// to arrive, and not as long as an invite, since it opens an account
	// that already holds a household's data.
	MinPasswordResetLifetime = 5 * time.Minute
	MaxPasswordResetLifetime = 24 * time.Hour
)

// Validate checks the configuration at startup.
func (c Config) Validate() error {
	var errs []error
	if c.Addr == "" {
		errs = append(errs, errors.New("addr must not be empty"))
	}
	if c.Metrics.Addr == "" {
		errs = append(errs, errors.New("metrics.addr must not be empty"))
	}
	for name, d := range map[string]time.Duration{
		"http.read-header-timeout":             c.HTTP.ReadHeaderTimeout,
		"http.read-timeout":                    c.HTTP.ReadTimeout,
		"http.write-timeout":                   c.HTTP.WriteTimeout,
		"http.idle-timeout":                    c.HTTP.IdleTimeout,
		"http.request-timeout":                 c.HTTP.RequestTimeout,
		"http.shutdown-timeout":                c.HTTP.ShutdownTimeout,
		"database.max-conn-lifetime":           c.Database.MaxConnLifetime,
		"database.statement-timeout":           c.Database.StatementTimeout,
		"database.idle-in-transaction-timeout": c.Database.IdleInTransactionTimeout,
		"database.slow-query-threshold":        c.Database.SlowQueryThreshold,
		"households.creation-window":           c.Households.CreationWindow,
		"sign-in.email-window":                 c.SignIn.EmailWindow,
		"sweep.interval":                       c.Sweep.Interval,
		"live.ping-interval":                   c.Live.PingInterval,
		"live.session-check-interval":          c.Live.SessionCheckInterval,
		"tasks.undo-window":                    c.Tasks.UndoWindow,
		"tasks.roll-forward-interval":          c.Tasks.RollForwardInterval,
		"invites.lifetime":                     c.Invites.Lifetime,
		"password-resets.lifetime":             c.PasswordResets.Lifetime,
	} {
		if d <= 0 {
			errs = append(errs, fmt.Errorf("%s must be positive", name))
		}
	}
	if c.Sweep.Interval > 0 && c.Sweep.Interval < MinSweepInterval {
		errs = append(errs, errors.New("sweep.interval must be at least one minute"))
	}
	for name, d := range map[string]time.Duration{
		"live.ping-interval":          c.Live.PingInterval,
		"live.session-check-interval": c.Live.SessionCheckInterval,
	} {
		if d > 0 && d < MinLiveInterval {
			errs = append(errs, fmt.Errorf("%s must be at least one second", name))
		}
	}
	if d := c.PasswordResets.Lifetime; d > 0 && (d < MinPasswordResetLifetime || d > MaxPasswordResetLifetime || d%time.Minute != 0) {
		errs = append(errs, errors.New("password-resets.lifetime must be a whole number of minutes, from 5 minutes to 24 hours"))
	}
	if c.SignIn.EmailWindow > MaxEmailWindow {
		errs = append(errs, errors.New("sign-in.email-window must be at most one hour: a counter starts again after an hour without a wrong try"))
	}
	if c.HTTP.MaxHeaderBytes <= 0 {
		errs = append(errs, errors.New("http.max-header-bytes must be positive"))
	}
	if c.HTTP.MaxBodyBytes <= 0 {
		errs = append(errs, errors.New("http.max-body-bytes must be positive"))
	}
	if c.Database.MaxConns <= 0 {
		errs = append(errs, errors.New("database.max-conns must be positive"))
	}
	for name, n := range map[string]int{
		"households.creation-limit":             c.Households.CreationLimit,
		"households.creation-network-limit":     c.Households.CreationNetworkLimit,
		"preview.rate-per-minute":               c.Preview.RatePerMinute,
		"preview.burst":                         c.Preview.Burst,
		"rooms.write-rate-per-minute":           c.Rooms.WriteRatePerMinute,
		"rooms.write-burst":                     c.Rooms.WriteBurst,
		"tasks.write-rate-per-minute":           c.Tasks.WriteRatePerMinute,
		"tasks.write-burst":                     c.Tasks.WriteBurst,
		"invites.household-mail-limit":          c.Invites.HouseholdMailLimit,
		"invites.household-daily-mail-limit":    c.Invites.HouseholdDailyMailLimit,
		"invites.deployment-mail-limit":         c.Invites.DeploymentMailLimit,
		"password-resets.request-limit":         c.PasswordResets.RequestLimit,
		"password-resets.request-network-limit": c.PasswordResets.RequestNetworkLimit,
		"password-resets.recipient-limit":       c.PasswordResets.RecipientLimit,
		"agent-tokens.failure-limit":            c.AgentTokens.FailureLimit,
		"agent-tokens.failure-network-limit":    c.AgentTokens.FailureNetworkLimit,
		"agent-tokens.write-rate-per-minute":    c.AgentTokens.WriteRatePerMinute,
		"agent-tokens.write-burst":              c.AgentTokens.WriteBurst,
		"agent-tokens.creation-limit":           c.AgentTokens.CreationLimit,
		"passwords.max-concurrent":              c.Passwords.MaxConcurrent,
		"passwords.max-waiting":                 c.Passwords.MaxWaiting,
		"passwords.max-per-address":             c.Passwords.MaxPerAddress,
		"sign-in.email-limit":                   c.SignIn.EmailLimit,
		"sign-in.network-limit":                 c.SignIn.NetworkLimit,
		"counters.max-rows":                     c.Counters.MaxRows,
		"live.max-connections-per-member":       c.Live.MaxConnectionsPerMember,
		"live.max-connections":                  c.Live.MaxConnections,
	} {
		if n <= 0 {
			errs = append(errs, fmt.Errorf("%s must be positive", name))
		}
	}
	if _, err := clientaddr.ParseTrusted(c.HTTP.TrustedProxies); err != nil {
		errs = append(errs, err)
	}
	var level slog.Level
	if err := level.UnmarshalText([]byte(c.Log.Level)); err != nil {
		errs = append(errs, errors.New("log.level must be debug, info, warn or error"))
	}
	// Every DSN field, found by reflection. The message never quotes the
	// URL: it may hold a password.
	errs = append(errs, ambiguousDSNs(reflect.ValueOf(c), "")...)
	return errors.Join(errs...)
}

// ValidateServe checks what `serve` needs beyond Validate.
func (c Config) ValidateServe() error {
	var errs []error
	if c.DatabaseURL == "" {
		errs = append(errs, errors.New("database-url is required (flag --database-url or HOMEGANIZR_DATABASE_URL): the application role's connection"))
	}
	_, originErr := c.ConfirmationOrigin()
	_, smtpErr := c.SMTP.Sender()
	return errors.Join(append(errs, originErr, smtpErr)...)
}

// ValidateMigrate checks what `migrate` needs beyond Validate.
func (c Config) ValidateMigrate() error {
	var errs []error
	if c.Migrate.DatabaseURL == "" {
		errs = append(errs, errors.New("migrate.database-url is required (flag --migrate.database-url or HOMEGANIZR_MIGRATE_DATABASE_URL): the migration role's connection"))
	}
	if !roleNameRe.MatchString(c.Migrate.AppRole) {
		errs = append(errs, errors.New("migrate.app-role must be a plain PostgreSQL role name: lower-case letters, digits and underscores, at most 63, not starting with a digit"))
	}
	return errors.Join(errs...)
}

// AddFlags registers every configuration flag, plus --config, on fs.
func AddFlags(fs *pflag.FlagSet) {
	fs.String("config", "", "path to an optional config file (yaml, toml or json)")
	fs.String("addr", ":8080", "HTTP listen address")
	fs.String("log.level", "info", "minimum log level: debug, info, warn or error")
	fs.String("metrics.addr", "127.0.0.1:9090", "listen address of the operator-only /metrics endpoint (never the public address)")
	fs.Duration("http.read-header-timeout", 5*time.Second, "time allowed to read request headers")
	fs.Duration("http.read-timeout", 30*time.Second, "time allowed to read a whole request, body included")
	fs.Duration("http.write-timeout", 30*time.Second, "time allowed to write a response")
	fs.Duration("http.idle-timeout", 2*time.Minute, "how long an idle keep-alive connection is kept")
	fs.Duration("http.request-timeout", 15*time.Second, "deadline of the context handed to every handler")
	fs.Duration("http.shutdown-timeout", 10*time.Second, "how long in-flight requests may drain on shutdown")
	fs.Int("http.max-header-bytes", 64<<10, "maximum size of request headers")
	fs.Int64("http.max-body-bytes", 1<<20, "maximum size of a request body")
	fs.Int("database.max-conns", 10, "maximum connections in the pool")
	fs.Duration("database.max-conn-lifetime", 30*time.Minute, "recycle pooled connections after this long")
	fs.Duration("database.statement-timeout", 10*time.Second, "PostgreSQL statement_timeout for every connection")
	fs.Duration("database.idle-in-transaction-timeout", 30*time.Second, "PostgreSQL idle_in_transaction_session_timeout for every connection")
	fs.Duration("database.slow-query-threshold", 200*time.Millisecond, "repository calls slower than this are logged as slow queries (Warn)")
	fs.String("database-url", "", "PostgreSQL connection URL of the application role, used by serve")
	fs.String("migrate.database-url", "", "PostgreSQL connection URL of the migration role (the tables' owner), used by migrate")
	fs.String("migrate.app-role", "homeganizr_app", "name of the application role that migrations grant their rights to")
	fs.String("valkey-url", "", "Valkey connection URL (unused for now)")
	fs.String("public-web-origin", "", "public origin of the web app, used in confirmation emails")
	fs.String("smtp.addr", "", "SMTP server address (host:port)")
	fs.String("smtp.mode", "starttls", "SMTP security mode: starttls, tls or local mailpit")
	fs.String("smtp.from", "", "bare sender address for confirmation emails")
	fs.String("smtp.username", "", "SMTP username (optional with password)")
	fs.String("smtp.password", "", "SMTP password (optional with username)")
	fs.Duration("smtp.timeout", 10*time.Second, "deadline for one confirmation email delivery")
	fs.String("http.trusted-proxies", "", "comma-separated addresses or CIDR prefixes of reverse proxies whose X-Forwarded-For is believed (default: none)")
	fs.Bool("session.cookie-secure", true, "send the session cookie over HTTPS only (turn off for plain-HTTP development)")
	fs.Bool("households.creation-open", true, "let anyone who reaches the app create a household")
	fs.Int("households.creation-limit", 5, "confirmation requests allowed from one network address (an IPv6 /64) per households.creation-window")
	fs.Int("households.creation-network-limit", 50, "confirmation requests allowed from one IPv6 /48, whatever the /64, per households.creation-window")
	fs.Duration("households.creation-window", time.Hour, "the window of households.creation-limit")
	fs.Int("preview.rate-per-minute", 120, "schedule previews a member may ask for per minute, after a burst")
	fs.Int("preview.burst", 20, "schedule previews a member may ask for at once")
	fs.Int("rooms.write-rate-per-minute", 60, "changes to rooms (add, rename, move, remove) a member may make per minute, after a burst")
	fs.Int("rooms.write-burst", 20, "changes to rooms a member may make at once")
	fs.Int("tasks.write-rate-per-minute", 60, "changes to tasks (create, edit, complete, discard, undo) a member may make per minute, after a burst")
	fs.Int("tasks.write-burst", 20, "changes to tasks a member may make at once")
	fs.Duration("tasks.undo-window", 10*time.Second, "how long after a task was marked done or discarded it can be brought back with Undo")
	fs.Duration("tasks.roll-forward-interval", time.Minute, "how often to bring up to date the tasks of households whose day has turned (also done at start-up)")
	fs.Duration("invites.lifetime", 7*24*time.Hour, "how long an invite link works after it was sent or sent again")
	fs.Int("invites.household-mail-limit", 20, "invite emails (new invites and sending again) one household may send per hour")
	fs.Int("invites.household-daily-mail-limit", 30, "invite emails (new invites and sending again) one household may send in the 24 hours that start at its first message")
	fs.Int("invites.deployment-mail-limit", 100, "invite emails all households together may send in the hour that starts at the first message; past it nobody's invite mail is sent until the hour is over")
	fs.Duration("password-resets.lifetime", time.Hour, "how long a password reset link works after it was sent (whole minutes, 5m to 24h)")
	fs.Int("password-resets.request-limit", 5, "password reset links that may be asked for from one network address (an IPv6 /64) per hour")
	fs.Int("password-resets.request-network-limit", 50, "password reset links that may be asked for from one IPv6 /48, whatever the /64, per hour")
	fs.Int("password-resets.recipient-limit", 5, "password reset emails one address may be sent per hour (and at most one a minute); more are silently not sent")
	fs.Int("agent-tokens.failure-limit", 20, "failed access token uses from one network address (an IPv6 /64) within an hour that pause that address's token uses")
	fs.Int("agent-tokens.failure-network-limit", 200, "failed access token uses from one IPv6 /48, whatever the /64, within an hour that pause that /48's token uses")
	fs.Int("agent-tokens.write-rate-per-minute", 10, "changes to agent access (creating or revoking a token, the household's limits) a member may make per minute, after a burst")
	fs.Int("agent-tokens.write-burst", 5, "changes to agent access a member may make at once")
	fs.Int("agent-tokens.creation-limit", 50, "access tokens a member may create within 30 days, revoked ones included")
	fs.Int("passwords.max-concurrent", 4, "password hashes computed at once (19 MiB each); others wait")
	fs.Int("passwords.max-waiting", 64, "sign-ins and household creations that may wait to hash beyond passwords.max-concurrent; more are refused at once")
	fs.Int("passwords.max-per-address", 3, "sign-ins and household creations one network address may have hashing or waiting at once; more are refused at once")
	fs.Int("sign-in.email-limit", 50, "wrong sign-in tries for one email, from all network addresses together, within sign-in.email-window that pause that email")
	fs.Duration("sign-in.email-window", time.Hour, "the window of sign-in.email-limit")
	fs.Int("sign-in.network-limit", 200, "wrong sign-in tries from one IPv6 /48, whatever the emails, within an hour that pause that /48")
	fs.Int("counters.max-rows", 1000000, "most rows sign_in_throttles may hold as a whole and each flow of rate_limits may hold on its own (seven flows, so up to seven times this in rate_limits); at the ceiling, a request that needs a new row makes room by evicting old rows of that table or flow, never one that names a member, a household or a live link, which count against it but are not evicted; it is refused only when no room can be made")
	fs.Duration("sweep.interval", time.Hour, "how often expired sessions and stale sign-in and creation counters are deleted (also once at start-up)")
	fs.Duration("live.ping-interval", 30*time.Second, "how often the server pings each live connection; one that does not answer within it is dropped")
	fs.Duration("live.session-check-interval", time.Minute, "how often each live connection checks that its session is still on (without renewing it)")
	fs.Int("live.max-connections-per-member", 10, "live connections one member may hold at once; one more is refused with 429")
	fs.Int("live.max-connections", 10000, "live connections this instance holds at once, all households together; one more is refused with 503")
	fs.Bool("repository.cache.enabled", true, "wrap repositories with the cache layer")
	fs.Bool("repository.metrics.enabled", true, "record repository call metrics")
}

// Load builds the configuration from fs (flags), the environment and the
// optional config file, then validates it.
func Load(fs *pflag.FlagSet) (Config, error) {
	v := viper.New()
	v.SetEnvPrefix(envPrefix)
	v.SetEnvKeyReplacer(strings.NewReplacer(".", "_", "-", "_"))
	v.AutomaticEnv()

	// Every key must be known so that environment variables reach Unmarshal.
	// Flag defaults serve as the defaults.
	if err := v.BindPFlags(fs); err != nil {
		return Config{}, fmt.Errorf("bind flags: %w", err)
	}

	if path := v.GetString("config"); path != "" {
		v.SetConfigFile(path)
		if err := v.ReadInConfig(); err != nil {
			return Config{}, fmt.Errorf("read config file: %w", err)
		}
	}

	var c Config
	if err := v.Unmarshal(&c); err != nil {
		return Config{}, fmt.Errorf("decode config: %w", err)
	}
	if err := c.Validate(); err != nil {
		return Config{}, fmt.Errorf("invalid configuration: %w", err)
	}
	return c, nil
}
