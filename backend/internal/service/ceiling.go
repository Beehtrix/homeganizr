package service

import (
	"context"
	"log/slog"
	"maps"
	"sync"
	"time"

	"github.com/homeganizr/homeganizr/backend/internal/observability"
)

// The ceiling on the counter tables (counters.max-rows). Every counted wrong
// sign-in try and every counted request may add rows to sign_in_throttles or
// rate_limits, and the limits per address bound how many each network adds,
// not how many networks there are. The ceiling bounds each table as a whole:
// once the rows a request would add to count to the ceiling, a request that
// would need a new one is refused with the usual wait answer (before any
// password is checked, for a sign-in), and a request whose rows all exist
// goes on as usual. It fails closed: a try that cannot be counted is not let
// through. The sweep deletes old rows, and the refusals stop once a count
// finds room again; so a refusal announces the time left until the next
// sweep (retryAfter).
//
// rate_limits is shared by several flows, and the ceiling applies to each
// flow on its own: a flow, a namespace (the limit it is refused under, such
// as LimitAgentTokens), may hold the whole ceiling, and only its own rows
// count against it. So a flood through the cheapest endpoint fills its own
// rows and refuses that endpoint's new rows, and household creation, joining
// by invite and password reset go on. The table as a whole can therefore
// hold the ceiling once for each flow (seven times) in the worst case.
// sign_in_throttles has one user and one ceiling.
//
// The rows are counted by the database at most once per ceilingRecount (all
// namespaces of a table in one grouped query), and between two counts each
// row this instance creates is added to the last count; so on one instance
// the ceiling is exact, and with several each may add, between two counts,
// the rows the others created unseen.

// DefaultMaxCounterRows is the default ceiling on the rows of a table, and,
// in rate_limits, on the rows of each of its seven flows. A row with its
// index entries takes about 200 bytes, so a full sign_in_throttles is about
// 200 MB and a rate_limits with every flow full about 1.4 GB. A self-hosted
// household writes a handful of rows a day, and a deployment of a hundred
// thousand households, each mistyping a password a few times a day, keeps far
// fewer than a million rows within the hour a row lives.
const DefaultMaxCounterRows = 1_000_000

// ceilingRecount is how often the tables are counted again.
const ceilingRecount = 10 * time.Second

// The counter tables, as the ceiling's log names them.
const (
	tableThrottles  = "sign_in_throttles"
	tableRateLimits = "rate_limits"
)

// noNamespace is the namespace of sign_in_throttles, which has one flow, and
// of the rate_limits rows that were made before namespaces existed, which no
// flow counts against its ceiling.
const noNamespace = ""

// Log keys of the ceiling's line.
const (
	keyTable     = "table"
	keyNamespace = "namespace"
	keyRows      = "rows"
	keyMaxRows   = "max_rows"
)

// counterCeiling tracks how full each counter table, and each namespace of
// it, is.
type counterCeiling struct {
	max int64
	// interval is the sweep's: how often, at most, the ceiling being reached
	// is logged (the time it takes for things to change), and the longest a
	// refusal waits for the next sweep.
	interval time.Duration
	mu       sync.Mutex
	tables   map[string]*tableRows
	// sweptAt is when the last sweep started (sweptOnce: there was one).
	sweptAt   time.Time
	sweptOnce bool
}

type tableRows struct {
	// rows is what the last count found, plus what this instance added since,
	// by namespace.
	rows      map[string]int64
	known     bool
	counting  bool
	countedAt time.Time
	warnedAt  map[string]time.Time
}

func newCounterCeiling(maxRows int64, sweepInterval time.Duration) *counterCeiling {
	return &counterCeiling{
		max: maxRows, interval: sweepInterval,
		tables: map[string]*tableRows{
			tableThrottles:  {rows: map[string]int64{}, warnedAt: map[string]time.Time{}},
			tableRateLimits: {rows: map[string]int64{}, warnedAt: map[string]time.Time{}},
		},
	}
}

// reached reports whether namespace holds the ceiling's rows of table or
// more, so that a row it would need is refused, counting the table with count
// when the last count is older than ceilingRecount. count returns the rows by
// namespace (noNamespace for a table without). Only one caller counts at a
// time; the others use the last count meanwhile. It logs a Warn, at most once
// per interval for each namespace, while the ceiling is reached.
func (c *counterCeiling) reached(ctx context.Context, table, namespace string, now time.Time, count func(ctx context.Context) (map[string]int64, error)) (bool, error) {
	if c.max <= 0 {
		return false, nil
	}
	c.mu.Lock()
	t := c.tables[table]
	if (!t.known || now.Sub(t.countedAt) >= ceilingRecount) && !t.counting {
		t.counting = true
		c.mu.Unlock()
		n, err := count(ctx)
		c.mu.Lock()
		t.counting = false
		if err != nil {
			c.mu.Unlock()
			return false, err
		}
		t.rows, t.known, t.countedAt = maps.Clone(n), true, now
	}
	// While another caller recounts, the last count (0 before the first)
	// stands.
	rows := t.rows[namespace]
	full := rows >= c.max
	last, warned := t.warnedAt[namespace]
	warn := full && (!warned || now.Sub(last) >= c.interval)
	if warn {
		t.warnedAt[namespace] = now
	}
	c.mu.Unlock()
	if warn {
		attrs := []slog.Attr{slog.String(keyTable, table)}
		if namespace != noNamespace {
			attrs = append(attrs, slog.String(keyNamespace, namespace))
		}
		attrs = append(attrs, slog.Int64(keyRows, rows), slog.Int64(keyMaxRows, c.max))
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "counter table full: requests that need a new row are refused", attrs...)
	}
	return full, nil
}

// added records n rows this instance created in namespace of table since its
// last count.
func (c *counterCeiling) added(table, namespace string, n int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	t := c.tables[table]
	if t.rows == nil {
		t.rows = map[string]int64{}
	}
	t.rows[namespace] += n
}

// swept records that a sweep started at now: the next is due one interval
// later.
func (c *counterCeiling) swept(now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sweptAt, c.sweptOnce = now, true
}

// retryAfter is the wait a refusal at the ceiling announces: the time left
// until the next sweep, which may free rows, at least a second and at most
// the sweep's interval (also before the first sweep, and when the next one
// is late).
func (c *counterCeiling) retryAfter(now time.Time) time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.sweptOnce {
		return max(c.interval, time.Second)
	}
	return min(max(c.sweptAt.Add(c.interval).Sub(now), time.Second), max(c.interval, time.Second))
}

// forget makes the next check count every table again: the sweep has just
// deleted rows. Until that count, the last one stands.
func (c *counterCeiling) forget() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, t := range c.tables {
		t.known = false
	}
}
