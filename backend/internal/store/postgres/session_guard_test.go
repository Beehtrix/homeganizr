package postgres

import (
	"context"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

// The work done for a request identified with a session ends with the check
// that the session is still on (docs/tenancy.md, "Signing out everywhere
// else"): the transactor's, for every household transaction, in one place.

// guardedCtx is the context of a request identified with the session whose hash
// is key, for the member of the household.
func guardedCtx(ctx context.Context, hh, member uuid.UUID, key []byte) context.Context {
	return auth.With(ctx, auth.Identity{MemberID: member, HouseholdID: hh, SessionKey: key})
}

// addRoom is a write of the household: it assigns the transaction an id.
func addRoom(ctx context.Context, name string) error {
	tx, err := householdTx(ctx)
	if err != nil {
		return err
	}
	household, _ := tenant.From(ctx)
	_, err = tx.Exec(ctx, `INSERT INTO rooms (id, household_id, name, name_key, position, created_at, updated_at) VALUES ($1, $2, $3, lower($3), 0, now(), now())`,
		uuid.Must(uuid.NewV7()), household, name)
	return err
}

func (d tenancyDB) rooms(t *testing.T) int {
	t.Helper()
	return count(t, t.Context(), d.superuser, `SELECT count(*) FROM rooms`)
}

func (d tenancyDB) endSession(ctx context.Context, t *testing.T, key []byte) {
	t.Helper()
	_, err := d.superuser.Exec(ctx, `DELETE FROM sessions WHERE token_hash = $1`, key)
	require.NoError(t, err)
}

// A write whose session ended while it was on its way changes nothing and is
// refused as not signed in, whichever way the session ended; the same write
// that commits first stays.
func TestAWriteWhoseSessionEndedMeanwhileIsRolledBack(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "a@example.com")
	key := d.session(t, hh, member, "asking")
	ctx := guardedCtx(tenant.With(t.Context(), hh), hh, member, key)
	tx := NewTransactor(d.app)

	err := tx.Do(ctx, func(ctx context.Context) error {
		if err := addRoom(ctx, "Hall"); err != nil {
			return err
		}
		d.endSession(ctx, t, key) // signed out, its device removed, a new password: it commits meanwhile
		return nil
	})
	assert.ErrorIs(t, err, auth.ErrNotSignedIn)
	assert.Zero(t, d.rooms(t), "nothing it did stays")

	key = d.session(t, hh, member, "second")
	ctx = guardedCtx(tenant.With(t.Context(), hh), hh, member, key)
	require.NoError(t, tx.Do(ctx, func(ctx context.Context) error { return addRoom(ctx, "Kitchen") }))
	d.endSession(t.Context(), t, key) // the ending comes after the commit
	assert.Equal(t, 1, d.rooms(t), "committed first: it stays")
}

// A write that reaches its check while the session's deletion is under way
// waits for it, and is refused when it commits: it does not slip in between.
func TestAWriteWaitsForTheDeletionOfItsSessionAndIsRefused(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "a@example.com")
	key := d.session(t, hh, member, "asking")
	ctx := guardedCtx(tenant.With(t.Context(), hh), hh, member, key)

	deleter, err := d.superuser.Begin(t.Context())
	require.NoError(t, err)
	t.Cleanup(func() { _ = deleter.Rollback(context.WithoutCancel(t.Context())) })
	_, err = deleter.Exec(t.Context(), `DELETE FROM sessions WHERE token_hash = $1`, key)
	require.NoError(t, err)

	done := make(chan error, 1)
	go func() {
		done <- NewTransactor(d.app).Do(ctx, func(ctx context.Context) error { return addRoom(ctx, "Hall") })
	}()
	d.waitsForALock(t, "FOR KEY SHARE") // proven blocked on the session's row, not slept for
	require.NoError(t, deleter.Commit(t.Context()))
	assert.ErrorIs(t, <-done, auth.ErrNotSignedIn)
	assert.Zero(t, d.rooms(t))
}

// What the check holds: a write holds the session's row against its deletion
// until it commits, and not against a renewal; a read holds nothing.
func TestTheCheckHoldsTheSessionAgainstItsDeletionButNotItsRenewal(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "a@example.com")
	key := d.session(t, hh, member, "asking")
	now := time.Now().UTC()

	// begin starts a household transaction the way run does, and runs the check
	// as its last statement, leaving it open.
	begin := func(t *testing.T, write bool) pgx.Tx {
		t.Helper()
		tx, err := d.app.Begin(t.Context())
		require.NoError(t, err)
		t.Cleanup(func() { _ = tx.Rollback(context.WithoutCancel(t.Context())) })
		_, err = tx.Exec(t.Context(), setHousehold, hh.String())
		require.NoError(t, err)
		if write {
			_, err = tx.Exec(t.Context(), `INSERT INTO rooms (id, household_id, name, name_key, position, created_at, updated_at) VALUES ($1, $2, 'Hall', 'hall', 0, now(), now())`,
				uuid.Must(uuid.NewV7()), hh)
			require.NoError(t, err)
		}
		ctx := guardedCtx(tenant.With(t.Context(), hh), hh, member, key)
		require.NoError(t, endsWithSessionCheck(ctx, tx, hh, now))
		return tx
	}
	// tryWith runs a statement on the superuser connection that must not wait.
	tryWith := func(t *testing.T, sql string) error {
		t.Helper()
		tx, err := d.superuser.Begin(t.Context())
		require.NoError(t, err)
		defer func() { _ = tx.Rollback(context.WithoutCancel(t.Context())) }()
		_, err = tx.Exec(t.Context(), sql, key)
		return err
	}

	write := begin(t, true)
	assert.Equal(t, lockNotAvailable, pgCode(tryWith(t, `SELECT 1 FROM sessions WHERE token_hash = $1 FOR UPDATE NOWAIT`)), "a deletion would wait for the write")
	assert.NoError(t, tryWith(t, `UPDATE sessions SET last_used_at = now() WHERE token_hash = $1`), "a renewal does not")
	require.NoError(t, write.Rollback(t.Context()))

	read := begin(t, false)
	assert.NoError(t, tryWith(t, `SELECT 1 FROM sessions WHERE token_hash = $1 FOR UPDATE NOWAIT`), "a read holds nothing: one look, no lock")
	require.NoError(t, read.Rollback(t.Context()))
}

const lockNotAvailable = "55P03"

// A read, in an ordinary transaction or a snapshot, is refused when the
// session is gone, and passes while it is there.
func TestAReadIsRefusedWhenItsSessionIsGone(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "a@example.com")
	key := d.session(t, hh, member, "asking")
	ctx := guardedCtx(tenant.With(t.Context(), hh), hh, member, key)
	tx := NewTransactor(d.app)
	read := func(ctx context.Context) error {
		_, err := householdTx(ctx)
		return err
	}
	require.NoError(t, tx.Do(ctx, read))
	require.NoError(t, tx.DoSnapshot(ctx, read))
	d.endSession(t.Context(), t, key)
	assert.ErrorIs(t, tx.Do(ctx, read), auth.ErrNotSignedIn)
	assert.ErrorIs(t, tx.DoSnapshot(ctx, read), auth.ErrNotSignedIn)
}

// A session is on until either end: its own, and the absolute one counted from
// its start, which Go alone defines and passes in.
func TestTheCheckHoldsASessionToEitherEnd(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "a@example.com")
	now := time.Now().UTC().Truncate(time.Microsecond)
	read := func(ctx context.Context) error { _, err := householdTx(ctx); return err }
	run := func(t *testing.T, label string, created, expires time.Time) error {
		t.Helper()
		key := sessionHash(label)
		d.insertSession(t, hh, member, nil, key, created, expires)
		ctx := guardedCtx(tenant.With(t.Context(), hh), hh, member, key)
		return NewTransactor(d.app, WithClock(func() time.Time { return now })).Do(ctx, read)
	}
	far := now.Add(200 * 24 * time.Hour)
	assert.NoError(t, run(t, "young", now.Add(-time.Hour), now.Add(time.Hour)))
	assert.ErrorIs(t, run(t, "unused", now.Add(-time.Hour), now), auth.ErrNotSignedIn, "its own end is at or before now")
	assert.NoError(t, run(t, "last minute", now.Add(-auth.SessionMaxLife+time.Minute), far), "a minute inside the absolute end")
	assert.ErrorIs(t, run(t, "a minute late", now.Add(-auth.SessionMaxLife-time.Minute), far), auth.ErrNotSignedIn, "a minute past it, whatever its own end says")
	assert.ErrorIs(t, run(t, "at the end", now.Add(-auth.SessionMaxLife), far), auth.ErrNotSignedIn, "exactly at the absolute end is over, as the application counts it")
}

// What is not a session is not held to one: an access token has its own
// credential, work without an identity has none, and work that is about the
// session itself asks not to be.
func TestWorkNotDoneForASessionIsNotCheckedAgainstOne(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "a@example.com")
	gone := sessionHash("gone")
	tx := NewTransactor(d.app)
	read := func(ctx context.Context) error { _, err := householdTx(ctx); return err }
	base := tenant.With(t.Context(), hh)

	assert.NoError(t, tx.Do(base, read), "no identity")
	agent := auth.With(base, auth.Identity{MemberID: member, HouseholdID: hh, Agent: &auth.AgentGrant{}})
	assert.NoError(t, tx.Do(agent, read), "an access token")
	agentWithKey := auth.With(base, auth.Identity{MemberID: member, HouseholdID: hh, SessionKey: gone, Agent: &auth.AgentGrant{}})
	assert.NoError(t, tx.Do(agentWithKey, read), "a token's identity never holds a session")
	asking := guardedCtx(base, hh, member, gone)
	assert.NoError(t, tx.Do(auth.WithoutSessionGuard(asking), read), "work about the session itself")
	assert.ErrorIs(t, tx.Do(asking, read), auth.ErrNotSignedIn, "and the same work for a session that is not there")
}

// The absolute length has one source, the Go constant: no SQL names it. SQL
// that needs it is given it as a parameter, so that the sweep, the renewal's
// clamp, the devices' "signed in" and the check that ends a request cannot
// drift from the application's count. Every migration and every query, of any
// number, is read; one that writes the length as a literal fails here. The one
// thing allowed is what a device's 90 days of disuse is written as, and only
// in 00021_devices.sql, on a device that is not removed (its policies and
// sweep: another length, the device's own).
func TestNoSQLWritesTheSessionLengthAsALiteral(t *testing.T) {
	literal := regexp.MustCompile(`(?i)2160|interval\s+'90\s*days'|90\s*\*\s*24`)
	deviceDisuse := regexp.MustCompile(`(?i)removed_at\s+IS\s+NULL\s+AND\s+(d\.)?last_used_at\s*<=\s*(pg_catalog\.)?statement_timestamp\(\)\s*-\s*interval\s+'90 days'`)
	var files []string
	for _, pattern := range []string{"../../../db/queries/*.sql", "../../../db/migrations/*.sql"} {
		found, err := filepath.Glob(pattern)
		require.NoError(t, err)
		files = append(files, found...)
	}
	require.NotEmpty(t, files)
	for _, f := range files {
		raw, err := os.ReadFile(f)
		require.NoError(t, err)
		var code []string
		for line := range strings.SplitSeq(string(raw), "\n") {
			if before, _, ok := strings.Cut(line, "--"); ok {
				line = before
			}
			code = append(code, line)
		}
		text := strings.Join(code, "\n")
		if filepath.Base(f) == "00021_devices.sql" {
			text = deviceDisuse.ReplaceAllString(text, "")
		}
		assert.False(t, literal.MatchString(text), "%s writes the session's absolute length as a literal: pass auth.SessionMaxLife in", f)
	}
}
