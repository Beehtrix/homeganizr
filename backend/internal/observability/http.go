// Package observability provides request logging and Prometheus metrics.
// It never records request bodies or any user content.
package observability

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"runtime/debug"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/homeganizr/homeganizr/backend/internal/i18n"
)

// Metrics owns the app's metrics registry and records HTTP metrics.
type Metrics struct {
	registry *prometheus.Registry
	requests *prometheus.CounterVec
	duration *prometheus.HistogramVec
	panics   prometheus.Counter
}

func NewMetrics() *Metrics {
	m := &Metrics{
		registry: prometheus.NewRegistry(),
		requests: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "homeganizr_http_requests_total",
			Help: "HTTP requests by method, route pattern and status.",
		}, []string{"method", "route", "status"}),
		duration: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "homeganizr_http_request_duration_seconds",
			Help:    "HTTP request duration by method, route pattern and status.",
			Buckets: prometheus.DefBuckets,
		}, []string{"method", "route", "status"}),
	}
	m.panics = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "homeganizr_http_panics_total",
		Help: "Panics recovered and answered with an internal error, in HTTP handlers and MCP tool calls.",
	})
	m.registry.MustRegister(m.requests, m.duration, m.panics,
		collectors.NewGoCollector(), collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}))
	return m
}

// Registerer lets other components register their collectors on /metrics.
func (m *Metrics) Registerer() prometheus.Registerer { return m.registry }

// Handler serves /metrics.
func (m *Metrics) Handler() http.Handler {
	return promhttp.HandlerFor(m.registry, promhttp.HandlerOpts{})
}

// MethodLabel maps an HTTP method to a bounded label value. Go accepts any
// method token, so the raw value must never become a metric label or an
// unbounded log field: anything outside the standard set is OTHER.
func MethodLabel(method string) string {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch,
		http.MethodDelete, http.MethodOptions, http.MethodConnect, http.MethodTrace:
		return method
	}
	return "OTHER"
}

// routePattern returns the matched chi route pattern, or "unmatched". A
// request that reached a mounted router without matching a route there has
// only the mount's catch-all pattern ("/*"), which is not a route either.
func routePattern(r *http.Request) string {
	if rc := chi.RouteContext(r.Context()); rc != nil {
		if p := rc.RoutePattern(); p != "" && p != "/*" {
			return p
		}
	}
	return "unmatched"
}

// Middleware records metrics and writes one log line per request, when it
// completes: method, route pattern, status, duration and response bytes, and
// the household id once the request was identified (WithHouseholdID); the
// request id comes from the context. The line is at Info, or at Debug for a
// quiet route (the health check, so that probes do not flood the log) that
// answered below 400.
//
// It puts logger in the request's context, for everything below it.
func (m *Metrics) Middleware(logger *slog.Logger, quietRoutes ...string) func(http.Handler) http.Handler {
	quiet := make(map[string]bool, len(quietRoutes))
	for _, r := range quietRoutes {
		quiet[r] = true
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()
			ctx, facts := withRequestFacts(WithLogger(r.Context(), logger))
			r = r.WithContext(ctx)
			ww := middleware.NewWrapResponseWriter(w, r.ProtoMajor)
			next.ServeHTTP(ww, r)

			status := ww.Status()
			if status == 0 {
				status = http.StatusOK
			}
			route := routePattern(r)
			elapsed := time.Since(start)
			method := MethodLabel(r.Method)
			labels := []string{method, route, strconv.Itoa(status)}
			m.requests.WithLabelValues(labels...).Inc()
			m.duration.WithLabelValues(labels...).Observe(elapsed.Seconds())

			level := slog.LevelInfo
			if quiet[route] && status < http.StatusBadRequest {
				// A probe that fails is worth seeing; one that succeeds is not.
				level = slog.LevelDebug
			}
			attrs := []slog.Attr{
				slog.String(KeyMethod, method),
				slog.String(KeyRoute, route),
				slog.Int(KeyStatus, status),
				DurationMS(elapsed),
				slog.Int(KeyBytes, ww.BytesWritten()),
			}
			// The household, when the request was identified further in.
			if id := facts.household(); id != "" {
				attrs = append(attrs, slog.String(KeyHouseholdID, id))
			}
			logger.LogAttrs(ctx, level, "request", attrs...)
		})
	}
}

// RecordPanic counts a recovered panic and logs it at Error with the stack.
// Call it from the deferred function that recovered, so that the stack still
// shows where the panic happened. HTTP handlers and MCP tool calls share it.
func (m *Metrics) RecordPanic(ctx context.Context, recovered any) {
	m.panics.Inc()
	LogPanic(ctx, recovered)
}

// LogPanic logs a recovered panic at Error, with its Go type and stack. Call
// it from the deferred function that recovered. The recovered value itself is
// not logged: a panic can carry household content (#152).
func LogPanic(ctx context.Context, recovered any) {
	FromContext(ctx).LogAttrs(ctx, slog.LevelError, "panic in handler",
		slog.String(KeyPanic, panicType(recovered)), slog.String(KeyStack, string(debug.Stack())))
}

// panicType names the Go type of a recovered panic value, and nothing else.
func panicType(recovered any) string {
	if recovered == nil {
		return "nil"
	}
	return fmt.Sprintf("%T", recovered)
}

// Recoverer turns a handler panic into a logged, counted 500 in the standard
// Error shape. Place it inside Middleware, so the request is still logged and
// recorded with status 500.
func (m *Metrics) Recoverer() func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := r.Context()
			sw := statusWriter(w, r)
			defer func() {
				rec := recover()
				if rec == nil {
					return
				}
				if rec == http.ErrAbortHandler { //nolint:errorlint // sentinel panic value, not an error chain
					panic(rec)
				}
				m.RecordPanic(ctx, rec)
				if sw.Status() != 0 {
					// Already answered (a 504 from Timeout, or a handler that
					// panicked mid-response): a second answer cannot be sent.
					return
				}
				writeError(sw, http.StatusInternalServerError, "internal", i18n.RenderContext(ctx, i18n.ErrorInternalUnexpected, nil))
			}()
			next.ServeHTTP(sw, r)
		})
	}
}

// statusWriter returns w if it already reports the status it sent (the
// request middleware's writer), or wraps it so that it does.
func statusWriter(w http.ResponseWriter, r *http.Request) middleware.WrapResponseWriter {
	if sw, ok := w.(middleware.WrapResponseWriter); ok {
		return sw
	}
	return middleware.NewWrapResponseWriter(w, r.ProtoMajor)
}

// writeError answers status with a JSON error in the standard shape. The
// message is already rendered in the request's language.
func writeError(w http.ResponseWriter, status int, code, message string) {
	// Marshalling two strings cannot fail.
	body, _ := json.Marshal(struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}{code, message})
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	// A failed write means the client is gone: there is no one left to
	// answer, and whatever led here is logged by the caller.
	_, _ = w.Write(append(body, '\n'))
}

// Timeout gives every request a context with deadline d. A request still
// running when it passes is logged at Warn, and answered 504 with the timeout
// error if its handler has not answered yet; that holds when the handler
// panicked after the deadline too (the panic is then logged and counted by
// Recoverer, which sees the answer already sent). The failure itself, if any,
// is logged at Error where it was handled, by whoever saw the expired context.
func Timeout(d time.Duration) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx, cancel := context.WithTimeout(r.Context(), d)
			sw := statusWriter(w, r)
			defer func() {
				cancel()
				if errors.Is(ctx.Err(), context.DeadlineExceeded) {
					FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "request deadline exceeded", Millis(KeyTimeoutMS, d))
					if sw.Status() == 0 {
						writeError(sw, http.StatusGatewayTimeout, "timeout", i18n.RenderContext(ctx, i18n.ErrorTimeoutDeadline, nil))
					}
				}
			}()
			next.ServeHTTP(sw, r.WithContext(ctx))
		})
	}
}
