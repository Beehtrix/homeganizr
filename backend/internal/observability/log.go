package observability

import (
	"context"
	"io"
	"log/slog"
	"os"
	"sync"
	"time"
)

// Attribute keys used in more than one place. Every log line uses these
// spellings, so that one query finds a field wherever it was logged. A key
// used by one package only is a constant in that package.
const (
	KeyRequestID        = "request_id"         // the server-generated id of an HTTP request or an MCP tool call
	KeyParentRequestID  = "parent_request_id"  // the HTTP request an MCP tool call arrived in
	KeyMethod           = "method"             // HTTP method, from a fixed set (MethodLabel)
	KeyRoute            = "route"              // matched route pattern, or "unmatched"
	KeyStatus           = "status"             // HTTP status sent
	KeyDurationMS       = "duration_ms"        // elapsed time in milliseconds, with microsecond precision
	KeyBytes            = "bytes"              // response body bytes written
	KeyError            = "error"              // a wrapped error chain, at Error level (or Warn for a retry)
	KeyRule             = "rule"               // the rule a refused request broke
	KeyField            = "field"              // the contract field or parameter a refusal is about
	KeyReason           = "reason"             // the client-safe explanation of a refusal
	KeyRepository       = "repository"         // repository label: "health" for HealthRepository
	KeyOperation        = "operation"          // a repository method, or the API operation behind an MCP tool
	KeyOutcome          = "outcome"            // ok, error, invalid, disabled
	KeyTool             = "tool"               // MCP tool name
	KeyServer           = "server"             // which listener: api or metrics
	KeyAddr             = "addr"               // a listen address
	KeyVersion          = "version"            // the build version
	KeyPanic            = "panic"              // the Go type of a recovered panic value
	KeyStack            = "stack"              // the stack of a recovered panic
	KeyAttempt          = "attempt"            // the number of a retried attempt, from 1
	KeyCount            = "count"              // how many items a summary line covers
	KeyTimeoutMS        = "timeout_ms"         // a configured limit, in milliseconds
	KeyHouseholdID      = "household_id"       // the household a request acts for, once known
	KeyMemberID         = "member_id"          // a member, by id: never a name or an email
	KeyRoomID           = "room_id"            // a room, by id: never its name
	KeyTaskID           = "task_id"            // a task, by id: never its title or notes
	KeyOccurrenceID     = "occurrence_id"      // an occurrence of a task, by id
	KeyNextOccurrenceID = "next_occurrence_id" // the occurrence a completion or discard set, by id
	KeyInviteID         = "invite_id"          // a waiting invite, by id: never its name, email or token
	KeyTokenID          = "token_id"           // a personal access token, by id: never its name, secret or hash
	KeyDeviceID         = "device_id"          // a remembered device, by id: never its marker, its hash or the browser's description
	KeyRetryInMS        = "retry_in_ms"        // how long a refused client is asked to wait, in milliseconds
	KeyIntervalMS       = "interval_ms"        // how often a recurring job runs, in milliseconds
)

// DurationMS is the elapsed-time attribute every line uses: milliseconds
// with microsecond precision, under duration_ms.
func DurationMS(d time.Duration) slog.Attr {
	return slog.Float64(KeyDurationMS, float64(d.Microseconds())/1000)
}

// Millis is a configured duration in milliseconds under key.
func Millis(key string, d time.Duration) slog.Attr {
	return slog.Int64(key, d.Milliseconds()) //nolint:sloglint // the caller passes one of the key constants
}

// Err is the error attribute: the whole wrapped chain, as text, without the
// parts that may carry member content or a secret (see errorText).
func Err(err error) slog.Attr {
	if err == nil {
		return slog.String(KeyError, "")
	}
	return slog.String(KeyError, errorText(err))
}

// NewLogger is the application's logger: JSON lines on w, at level, with the
// request id of the context added to every line logged with a context.
func NewLogger(w io.Writer, level slog.Leveler) *slog.Logger {
	return slog.New(NewContextHandler(slog.NewJSONHandler(w, &slog.HandlerOptions{Level: level})))
}

// AtLeast is l without the lines below level: for a library whose routine
// lines are noise (the MCP SDK's connect and disconnect per call).
func AtLeast(l *slog.Logger, level slog.Level) *slog.Logger {
	return slog.New(minLevel{Handler: l.Handler(), level: level})
}

type minLevel struct {
	slog.Handler
	level slog.Level
}

func (h minLevel) Enabled(ctx context.Context, l slog.Level) bool {
	return l >= h.level && h.Handler.Enabled(ctx, l)
}

func (h minLevel) WithAttrs(attrs []slog.Attr) slog.Handler {
	return minLevel{Handler: h.Handler.WithAttrs(attrs), level: h.level}
}

func (h minLevel) WithGroup(name string) slog.Handler {
	return minLevel{Handler: h.Handler.WithGroup(name), level: h.level}
}

// NewContextHandler wraps h so that every record logged with a context gets
// the ids that context carries (request id, parent request id, and the
// household id once the request is identified). The ids are read when the line is
// written, so a logger never has to be rebuilt when an id changes.
//
// Do not open groups (WithGroup) on a logger built on it: the ids would land
// inside the group.
func NewContextHandler(h slog.Handler) slog.Handler { return contextHandler{h} }

type contextHandler struct{ slog.Handler }

func (h contextHandler) Handle(ctx context.Context, r slog.Record) error {
	if ctx != nil {
		if id := RequestIDFrom(ctx); id != "" {
			r.AddAttrs(slog.String(KeyRequestID, id))
		}
		if id := parentRequestIDFrom(ctx); id != "" {
			r.AddAttrs(slog.String(KeyParentRequestID, id))
		}
		if id := householdIDFrom(ctx); id != "" {
			r.AddAttrs(slog.String(KeyHouseholdID, id))
		}
	}
	return h.Handler.Handle(ctx, r)
}

func (h contextHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	return contextHandler{h.Handler.WithAttrs(attrs)}
}

func (h contextHandler) WithGroup(name string) slog.Handler {
	return contextHandler{h.Handler.WithGroup(name)}
}

type loggerKey struct{}

// WithLogger returns a context carrying l. main puts the application's logger
// in the root context; everything below takes it from there.
func WithLogger(ctx context.Context, l *slog.Logger) context.Context {
	return context.WithValue(ctx, loggerKey{}, l)
}

// FromContext returns the logger ctx carries. It never returns nil: without
// one (a test, or a path that lost its context) it returns Fallback.
func FromContext(ctx context.Context) *slog.Logger {
	if ctx != nil {
		if l, ok := ctx.Value(loggerKey{}).(*slog.Logger); ok && l != nil {
			return l
		}
	}
	return Fallback()
}

// HasLogger reports whether ctx carries a logger.
func HasLogger(ctx context.Context) bool {
	l, ok := ctx.Value(loggerKey{}).(*slog.Logger)
	return ok && l != nil
}

// fallbackKey marks the lines of the fallback logger, so a code path that
// lost its context logger shows up in the log instead of going silent.
const fallbackKey = "fallback_logger"

// Fallback is the safe default FromContext returns when a context carries
// no logger: JSON on standard output at Info, marked fallback_logger=true.
// It is not a logger to log through on purpose.
var Fallback = sync.OnceValue(func() *slog.Logger {
	return NewLogger(os.Stdout, slog.LevelInfo).With(slog.Bool(fallbackKey, true))
})
