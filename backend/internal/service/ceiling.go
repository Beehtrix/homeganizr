package service

import (
	"context"
	"log/slog"
	"maps"
	"sync"
	"time"

	"github.com/homeganizr/homeganizr/backend/internal/observability"
)

// The ceiling on the counter tables (counters.max-rows), and what is evicted
// to hold it. Every counted wrong sign-in try and every counted request may
// add rows to sign_in_throttles or rate_limits, and the limits per address
// bound how many each network adds, not how many networks there are. The
// ceiling bounds each table as a whole. At the ceiling, a request that needs
// a new row does not wait and is not refused: it makes room first, by
// evicting rows (below), so that a flood of cheap rows from many addresses
// cannot keep a real member out.
//
// THE INVARIANT
//
//  1. A counter row is PROTECTED when its key names something that exists in
//     the database and whose survival the limits rest on: a member's email
//     in sign_in_throttles (an email that has an account), a household's
//     invite counters, a live link's counter (a pending confirmation, an
//     invite or a password reset token). Protected rows are bounded by what
//     the database already holds. A protected row is never evicted while it
//     counts something. In sign_in_throttles only the sweep removes one,
//     once stale. In rate_limits one whose window is over counts nothing
//     (the next hit restarts it at 1), so it is evicted first, like any
//     other row, protected or not; a live one is never evicted. Protected
//     rows count against the ceiling and need room like any other row, so
//     that a request leaves the count the same whether its rows are
//     protected or not.
//  2. Every other row is UNPROTECTED: an address, a network (/48), an email
//     and address pair, an email with no account, a recipient (a password
//     reset recipient is never protected, so that nothing tells a member
//     from another address). When a request needs new rows and its table
//     (for rate_limits, its flow) is at the ceiling, room is made for every
//     row it lacks, protected or not, by evicting rows of that table (that
//     flow), never one of the request's own keys and never a protected row
//     that counts something: unprotected rows, and in rate_limits also the
//     protected rows whose window is over. In
//     sign_in_throttles, the rows that never paused in their current state
//     go first, the least recently touched first, which takes the rows that
//     count nothing any more before the live counts; only then the rows
//     that have paused, a lapsed pause before a live one, the live pause
//     that ends soonest last. A row that has paused outlives one that never
//     did because it carries the escalation level. In rate_limits, a window
//     already over goes first, protected or not, and then the unprotected
//     live counters by when their
//     window started, the oldest first (not by when it ends): a one-minute
//     cooldown that just started outlives the counts of an hour, and is
//     evicted only if the flow took a ceiling's worth of newer counters
//     since it started. If a table or flow ever held only protected rows
//     that count something, nothing would be evictable and requests that
//     need rows would fail closed. In sign_in_throttles that takes as many
//     members (one email row each) as the ceiling. In rate_limits only live
//     windows are held: a flow needs as many live protected rows as the
//     ceiling, which is the households with an invite hour row, or the live
//     links being used, within one window (an hour at most, except a
//     household's invite day counter, which lives 24 hours from its first
//     message), not those of past hours.
//  3. So that: (a) at the ceiling a sign-in from a new address, or for a new
//     email, is answered normally; (b) the wrong passwords accepted for one
//     member's email never exceed what sign-in.email-limit and its pauses
//     allow, whatever the number of addresses and the flood, because that
//     email's row is protected, and a household's invite mail limit holds
//     the same way; (c) a paused address, network or pair stays paused while
//     any unpaused unprotected row remains; (d) known and unknown emails run
//     the same statements, evict the same number of rows and leave the same
//     count, in sign-in (eviction counts the email's row as needed whether
//     or not it will be protected) and in password reset; what differs is
//     only that a member's email row survives a turnover that an unknown
//     email's does not, which is the point of protecting it.
//  4. If room cannot be made (what was evicted is fewer rows than needed,
//     because everything evictable is locked by concurrent transactions, or
//     because the eviction failed or ran out of its short statement
//     timeout), the request is refused as it always was, with the wait
//     answer, or its mail is silently not sent: it fails closed. Then every
//     counter it needs that has no row yet is refused, protected or not, so
//     that a member's email and an unknown one are answered alike. A failed
//     eviction is logged at Warn and answered with the wait answer; a failed
//     count of the rows returns an error, as does a request whose own
//     context has ended.
//
// Eviction is its own statement, in its own transaction, committed before
// the request's counting transaction takes any row lock, and it skips rows
// other transactions hold (SKIP LOCKED): it waits for nobody, so it cannot
// deadlock with a request sharing a key. The sweep still deletes old rows,
// protected or not, as before.
//
// rate_limits is shared by several flows, and the ceiling applies to each
// flow on its own: a flow, a namespace (the limit it is counted under, such
// as LimitAgentTokens), may hold the whole ceiling, and only its own rows
// count against it and are evicted for it. So a flood through the cheapest
// endpoint turns over its own rows, and household creation, joining by
// invite and password reset go on. The table as a whole can therefore hold
// the ceiling once for each flow (seven times) in the worst case, plus the
// protected rows. sign_in_throttles has one user and one ceiling.
//
// The rows that count are counted by the database at most once per
// ceilingRecount (all namespaces of a table in one grouped query), and
// between two counts each row this instance creates is added to the last
// count and each it evicts taken off; so on one instance the ceiling is
// exact, and with several each may add, between two counts, the rows the
// others created unseen.

// DefaultMaxCounterRows is the default ceiling on the rows of a table, and,
// in rate_limits, on the rows of each of its seven flows. A row with its
// index entries takes about 200 bytes, so a full sign_in_throttles is about
// 200 MB and a rate_limits with every flow full about 1.4 GB. A self-hosted
// household writes a handful of rows a day, and a deployment of a hundred
// thousand households, each mistyping a password a few times a day, keeps far
// fewer than a million rows within the hour a row lives (a household's invite
// day counter lives 24 hours: one row for each household that sent an invite
// message in the last day).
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
	// pausedAt is when the deployment's invite mail limit last refused a
	// message and was logged (pausedOnce: it was).
	pausedAt   time.Time
	pausedOnce bool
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
// more, so that a row it would need needs room made, counting the table with count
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
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "counter table full: making room by evicting old rows", attrs...)
	}
	return full, nil
}

// excess is how many rows over the ceiling the last count of namespace of
// table found (none when it is not over), for eviction to catch up with
// rows other instances added unseen.
func (c *counterCeiling) excess(table, namespace string) int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return max(c.tables[table].rows[namespace]-c.max, 0)
}

// removed records n rows this instance evicted from namespace of table since
// its last count.
func (c *counterCeiling) removed(table, namespace string, n int64) {
	c.added(table, namespace, -n)
}

// evictionFailed logs, at most once per interval for each namespace, that
// making room failed, with the error. The request fails closed.
func (c *counterCeiling) evictionFailed(ctx context.Context, table, namespace string, now time.Time, err error) {
	c.mu.Lock()
	t := c.tables[table]
	k := namespace + "\x00failed"
	last, warned := t.warnedAt[k]
	warn := !warned || now.Sub(last) >= c.interval
	if warn {
		t.warnedAt[k] = now
	}
	c.mu.Unlock()
	if warn {
		attrs := []slog.Attr{slog.String(keyTable, table)}
		if namespace != noNamespace {
			attrs = append(attrs, slog.String(keyNamespace, namespace))
		}
		attrs = append(attrs, observability.Err(err))
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "counter table full: making room failed, requests that need a new row are refused", attrs...)
	}
}

// refused logs, at most once per interval for each namespace, that room
// could not be made and a request was refused (or its mail not sent).
func (c *counterCeiling) refused(ctx context.Context, table, namespace string, now time.Time) {
	c.mu.Lock()
	t := c.tables[table]
	k := namespace + "\x00refused"
	last, warned := t.warnedAt[k]
	warn := !warned || now.Sub(last) >= c.interval
	if warn {
		t.warnedAt[k] = now
	}
	c.mu.Unlock()
	if warn {
		attrs := []slog.Attr{slog.String(keyTable, table)}
		if namespace != noNamespace {
			attrs = append(attrs, slog.String(keyNamespace, namespace))
		}
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "counter table full: no room could be made, requests that need a new row are refused", attrs...)
	}
}

// mailPaused logs, at most once per interval, that the deployment's hourly
// limit on invite mail refused a message, so that the operator sees mail is
// paused. It carries the limit and nothing about a household, an email or a
// request.
func (c *counterCeiling) mailPaused(ctx context.Context, now time.Time, limit int) {
	c.mu.Lock()
	warn := !c.pausedOnce || now.Sub(c.pausedAt) >= c.interval
	if warn {
		c.pausedAt, c.pausedOnce = now, true
	}
	c.mu.Unlock()
	if warn {
		// Logged without the request's ids: the line is about the deployment,
		// and a household or a request it could be traced to would say who
		// was refused.
		observability.FromContext(ctx).LogAttrs(observability.WithoutRequest(ctx), slog.LevelWarn, "invite mail paused: the deployment's hourly limit is reached", slog.Int(keyLimit, limit))
	}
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
	t.rows[namespace] = max(t.rows[namespace]+n, 0)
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
