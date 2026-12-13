// Package afterwrite lets a service hand work to the moment its request's
// answer has been written: the pipeline of an operation that sets cookies
// opens a Queue in the request's context, the service calls Do, and the
// pipeline runs what was queued once the handler has returned and the answer
// has been sent to the client.
//
// It exists for what is published to live connections about a change the
// answer itself carries to the browser (a new session cookie): a window told
// at once that its session ended checks who it is signed in as, and the
// browser must hold the cookie of the answer by then, or the window leaves
// for sign-in when it needed not.
//
// Without a queue in the context (a service called from elsewhere, a test of
// the service alone), Do runs the work at once.
package afterwrite

import (
	"context"
	"sync"
)

type key struct{}

// Queue holds the work to run once the answer is written.
type Queue struct {
	mu   sync.Mutex
	fns  []func()
	done bool
}

// With returns ctx with a new queue in it.
func With(ctx context.Context) (context.Context, *Queue) {
	q := &Queue{}
	return context.WithValue(ctx, key{}, q), q
}

// Do runs fn after the answer is written, when ctx carries a queue that has
// not run yet, and at once otherwise.
func Do(ctx context.Context, fn func()) {
	if q, ok := ctx.Value(key{}).(*Queue); ok && q.add(fn) {
		return
	}
	fn()
}

func (q *Queue) add(fn func()) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.done {
		return false
	}
	q.fns = append(q.fns, fn)
	return true
}

// Pending reports whether work is waiting.
func (q *Queue) Pending() bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.fns) > 0
}

// Run runs the queued work in the order it was queued, and closes the queue:
// work offered later runs at once.
func (q *Queue) Run() {
	q.mu.Lock()
	fns := q.fns
	q.fns = nil
	q.done = true
	q.mu.Unlock()
	for _, fn := range fns {
		fn()
	}
}
