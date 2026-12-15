// Package migrate applies the embedded goose migrations.
package migrate

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"path/filepath"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/lock"

	"github.com/homeganizr/homeganizr/backend/db"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/pgversion"
)

// Action is a migration command.
type Action string

const (
	Up   Action = "up"
	Down Action = "down" // one step
	// DownAll reverts every applied migration, however many there are.
	DownAll Action = "down-all"
	// CheckEmpty fails unless the database is back to nothing: version zero
	// and no object of the migrations left in schema public (see
	// ErrNotEmpty).
	CheckEmpty Action = "check-empty"
	Status     Action = "status"
)

// LockTimeout is how long a migration statement may wait for a table lock
// (lock_timeout). Without it, an ALTER TABLE queued behind a long transaction
// blocks every other query on the table until it gets its lock. A migration
// that needs longer can raise it with SET LOCAL lock_timeout.
const LockTimeout = 5 * time.Second

// Config is what a migration run needs.
type Config struct {
	// DatabaseURL is the migration role's connection: the role that owns the
	// tables.
	DatabaseURL string
	// AppRole is the application role the migrations grant their rights to.
	// It must already exist: migrations never create it.
	AppRole string
}

// AppRoleSetting is the session setting through which the migrations read
// the application role's name: a goose SQL migration takes no parameters,
// so each one that grants rights reads it with
// current_setting('homeganizr.app_role') and builds its GRANT with format().
const AppRoleSetting = "homeganizr.app_role"

// ErrAppRoleMissing is returned before any migration runs when the
// application role does not exist.
var ErrAppRoleMissing = errors.New("the application role named by migrate.app-role does not exist: create it before migrating (see docs/deployment.md)")

// OpenDB opens the database for migrations with lock_timeout set on every
// connection.
func OpenDB(databaseURL string, lockTimeout time.Duration) (*sql.DB, error) {
	return openDB(databaseURL, lockTimeout, "")
}

// openDB is OpenDB, with the application role's name set on every
// connection when appRole is not empty.
func openDB(databaseURL string, lockTimeout time.Duration, appRole string) (*sql.DB, error) {
	cfg, err := pgx.ParseConfig(databaseURL)
	if err != nil {
		return nil, fmt.Errorf("parse database url: %w", err)
	}
	if cfg.RuntimeParams == nil {
		cfg.RuntimeParams = map[string]string{}
	}
	cfg.RuntimeParams["lock_timeout"] = strconv.FormatInt(lockTimeout.Milliseconds(), 10)
	cfg.RuntimeParams["application_name"] = "homeganizr-migrate"
	if appRole != "" {
		cfg.RuntimeParams[AppRoleSetting] = appRole
	}
	return stdlib.OpenDB(*cfg), nil
}

// LockWaitWarning is how long a run may wait for the advisory lock before a
// Warn says it is waiting for another run.
const LockWaitWarning = time.Second

// gooseVerbose makes goose write its own lines. Off outside tests.
var gooseVerbose = false

// Keys of the migration lines.
const (
	keyMigrationVersion = "migration_version"
	keyMigrationName    = "migration_name"
	keyDBVersion        = "db_version"
	keyPending          = "pending"
	keyObject           = "object"
)

// Run executes action against the database at cfg.DatabaseURL. Migrations
// applied and rolled back are logged, one Info line each, then a summary.
// The status table, the output of the status action, is written to out.
// A failure is returned, not logged: the command logs it once.
//
// Every action first refuses a PostgreSQL older than 15
// (pgversion.ErrTooOld). Up then checks that the application role exists, and stops with
// ErrAppRoleMissing when it does not, before taking the lock.
func Run(ctx context.Context, cfg Config, action Action, out io.Writer) error {
	log := observability.FromContext(ctx)
	migrations, err := fs.Sub(db.Migrations, "migrations")
	if err != nil {
		return err
	}
	sqlDB, err := openDB(cfg.DatabaseURL, LockTimeout, cfg.AppRole)
	if err != nil {
		return fmt.Errorf("open database: %w", err)
	}
	defer func() {
		if err := sqlDB.Close(); err != nil {
			log.LogAttrs(ctx, slog.LevelWarn, "closing the migration database failed", observability.Err(err))
		}
	}()
	if err := sqlDB.PingContext(ctx); err != nil {
		return fmt.Errorf("ping database: %w", err)
	}
	var version string
	if err := sqlDB.QueryRowContext(ctx, pgversion.Query).Scan(&version); err != nil {
		return fmt.Errorf("read the server version: %w", err)
	}
	if err := pgversion.Check(version); err != nil {
		return err
	}
	if action == Up {
		if err := checkAppRole(ctx, sqlDB, cfg.AppRole); err != nil {
			return err
		}
	}

	// A PostgreSQL advisory lock serialises concurrent runs (several replicas,
	// or a deploy next to a manual run), so no migration is applied twice.
	locker, err := lock.NewPostgresSessionLocker()
	if err != nil {
		return err
	}
	provider, err := goose.NewProvider(goose.DialectPostgres, sqlDB, migrations,
		goose.WithSessionLocker(loggingLocker{SessionLocker: locker, warnAfter: LockWaitWarning}),
		// The migrations written in Go (goMigrations) are listed here, never
		// taken from goose's global registry.
		goose.WithDisableGlobalRegistry(true),
		goose.WithGoMigrations(goMigrations()...),
		// goose writes nothing unless verbose (tests only: this package
		// logs each migration itself); anything it does write goes through
		// slog, never to the standard library's log.
		goose.WithVerbose(gooseVerbose),
		goose.WithSlog(log))
	if err != nil {
		return err
	}

	start := time.Now()
	switch action {
	case Up:
		results, err := provider.Up(ctx)
		logResults(ctx, results, err)
		if err != nil {
			return failure(ctx, err)
		}
		version, err := provider.GetDBVersion(ctx)
		if err != nil {
			return fmt.Errorf("read database version: %w", err)
		}
		log.LogAttrs(ctx, slog.LevelInfo, "migrations up to date",
			slog.Int(observability.KeyCount, len(results)), slog.Int64(keyDBVersion, version), observability.DurationMS(time.Since(start)))
	case Down:
		r, err := provider.Down(ctx)
		if errors.Is(err, goose.ErrNoNextVersion) {
			log.LogAttrs(ctx, slog.LevelInfo, "no migration to roll back")
			return nil
		}
		if r != nil {
			logResults(ctx, []*goose.MigrationResult{r}, err)
		}
		if err != nil {
			return failure(ctx, err)
		}
	case DownAll:
		results, err := provider.DownTo(ctx, 0)
		logResults(ctx, results, err)
		if err != nil {
			return failure(ctx, err)
		}
		log.LogAttrs(ctx, slog.LevelInfo, "migrations rolled back",
			slog.Int(observability.KeyCount, len(results)), observability.DurationMS(time.Since(start)))
	case CheckEmpty:
		current, err := provider.GetDBVersion(ctx)
		if err != nil {
			return fmt.Errorf("read database version: %w", err)
		}
		left, err := objectsLeft(ctx, sqlDB)
		if err != nil {
			return err
		}
		if current != 0 || len(left) > 0 {
			// One line per leftover: the error text of this module hides
			// interpolated values, and the names here are the point.
			log.LogAttrs(ctx, slog.LevelError, "database not empty after the full revert", slog.Int64(keyDBVersion, current), slog.Int(observability.KeyCount, len(left)))
			for _, o := range left {
				log.LogAttrs(ctx, slog.LevelError, "object left behind", slog.String(keyObject, o))
			}
			return ErrNotEmpty
		}
		log.LogAttrs(ctx, slog.LevelInfo, "database is empty: version zero, no object left")
	case Status:
		statuses, err := provider.Status(ctx)
		if err != nil {
			return err
		}
		pending := 0
		for _, s := range statuses {
			if s.State == goose.StatePending {
				pending++
			}
			// The deliberate exception to "everything goes through the
			// logger": the status table is the command's output, for a
			// person, written to the command's stdout (cmd.OutOrStdout).
			if _, err := fmt.Fprintf(out, "%-8s %s\n", s.State, s.Source.Path); err != nil {
				return fmt.Errorf("write status: %w", err)
			}
		}
		log.LogAttrs(ctx, slog.LevelInfo, "migration status",
			slog.Int(observability.KeyCount, len(statuses)), slog.Int(keyPending, pending))
	default:
		return fmt.Errorf("unknown migrate action %q", action)
	}
	return nil
}

// logResults logs each migration that ran, in order. When err is a goose
// PartialError, the migrations applied before the failure are logged too.
func logResults(ctx context.Context, results []*goose.MigrationResult, err error) {
	var partial *goose.PartialError
	if errors.As(err, &partial) {
		results = partial.Applied
	}
	log := observability.FromContext(ctx)
	for _, r := range results {
		if r == nil || r.Error != nil {
			continue
		}
		attrs := []slog.Attr{
			slog.Int64(keyMigrationVersion, r.Source.Version),
			slog.String(keyMigrationName, filepath.Base(r.Source.Path)),
			observability.DurationMS(r.Duration),
		}
		if r.Direction == "down" {
			log.LogAttrs(ctx, slog.LevelInfo, "migration rolled back", attrs...)
		} else {
			log.LogAttrs(ctx, slog.LevelInfo, "migration applied", attrs...)
		}
	}
}

// lockNotAvailable is PostgreSQL's lock_not_available: a statement gave up
// waiting for a table lock after lock_timeout.
const lockNotAvailable = "55P03"

// failure names the migration that failed, and reports at Warn a migration
// that gave up waiting for a table lock. The error itself is returned.
func failure(ctx context.Context, err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == lockNotAvailable {
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "migration gave up waiting for a table lock",
			observability.Millis(observability.KeyTimeoutMS, LockTimeout))
	}
	var partial *goose.PartialError
	if errors.As(err, &partial) && partial.Failed != nil && partial.Failed.Source != nil {
		return fmt.Errorf("migration %d (%s): %w", partial.Failed.Source.Version, filepath.Base(partial.Failed.Source.Path), partial.Err)
	}
	return err
}

// loggingLocker is goose's advisory-lock locker, with a Warn when another
// run makes this one wait, and when it gives up.
type loggingLocker struct {
	lock.SessionLocker
	warnAfter time.Duration
}

func (l loggingLocker) SessionLock(ctx context.Context, conn *sql.Conn) error {
	log := observability.FromContext(ctx)
	start := time.Now()
	// The timer's function only writes one line; it runs at most once and
	// cannot outlive the wait it reports on.
	waiting := time.AfterFunc(l.warnAfter, func() {
		log.LogAttrs(ctx, slog.LevelWarn, "waiting for the migration lock held by another run")
	})
	err := l.SessionLocker.SessionLock(ctx, conn)
	waited := !waiting.Stop()
	if err != nil {
		log.LogAttrs(ctx, slog.LevelWarn, "gave up waiting for the migration lock", observability.DurationMS(time.Since(start)))
		return fmt.Errorf("migration lock: %w", err)
	}
	level := slog.LevelDebug
	if waited {
		level = slog.LevelInfo
	}
	log.LogAttrs(ctx, level, "migration lock acquired", observability.DurationMS(time.Since(start)))
	return nil
}

// checkAppRole stops a run whose application role does not exist. The
// migrations check it again themselves, but their error would reach the log
// as a bare PostgreSQL code; this one says what to do.
func checkAppRole(ctx context.Context, db *sql.DB, role string) error {
	if role == "" {
		return ErrAppRoleMissing
	}
	var exists bool
	if err := db.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)", role).Scan(&exists); err != nil {
		return fmt.Errorf("look up the application role: %w", err)
	}
	if !exists {
		return ErrAppRoleMissing
	}
	return nil
}
