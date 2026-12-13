package postgres

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/lookup"
	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/store/postgres/gen"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

// Errors of the transaction helpers. A repository method that returns one
// of them was called where it must not be: they are programming errors,
// never a request's fault.
var (
	// ErrNoTenant: a household transaction was asked for without a tenant
	// context.
	ErrNoTenant = errors.New("household transaction without a tenant context")
	// ErrNoTransaction: a repository method ran outside any transaction.
	ErrNoTransaction = errors.New("repository call outside a transaction")
	// ErrNotHouseholdTransaction: a household repository method ran in an
	// identity transaction, which names no household (and would see no row).
	ErrNotHouseholdTransaction = errors.New("household repository call outside a household transaction")
	// ErrNotIdentityTransaction: a lookup made before any household is known
	// (by email, by session token, on a counter) ran in a household
	// transaction.
	ErrNotIdentityTransaction = errors.New("identity repository call outside an identity transaction")
	// ErrNotConfirmationTransaction: a claim ran in an ordinary household transaction.
	ErrNotConfirmationTransaction = errors.New("confirmation claim outside a confirmation transaction")
	// ErrNotInviteRedemption: an invite claim ran outside a redemption transaction.
	ErrNotInviteRedemption = errors.New("invite claim outside a redemption transaction")
	// ErrNotPasswordReset: a password reset redemption ran outside a
	// password reset transaction.
	ErrNotPasswordReset = errors.New("password reset redemption outside a password reset transaction")
	// ErrInvalidConfirmationHash: confirmation scope needs a SHA-256 hash.
	ErrInvalidConfirmationHash = errors.New("invalid confirmation token hash")
	// ErrTenantChanged: the context's tenant is not the household the
	// transaction was opened for.
	ErrTenantChanged = errors.New("tenant context differs from the transaction's household")
	// ErrNestedTransaction: a transaction was asked for inside another.
	ErrNestedTransaction = errors.New("transaction asked for inside another transaction")
)

// Beginner opens transactions: the connection pool.
type Beginner interface {
	BeginTx(ctx context.Context, opts pgx.TxOptions) (pgx.Tx, error)
}

// Transactor runs household work: the only way a household repository
// reaches the database. Do opens a transaction, sets app.household_id for
// that transaction alone (set_config(..., true): never for the session,
// since connections are pooled) from the context's tenant, and puts the
// transaction in the context. The row-level security policies of the
// household tables read that setting, so a query in it sees and writes only
// that household's rows, whatever its WHERE clause says.
//
// It also holds a request to the session it was identified with, for as long
// as the request's work lasts: see endsWithSessionCheck.
type Transactor struct {
	db  Beginner
	now func() time.Time
}

// TransactorOption configures a Transactor.
type TransactorOption func(*Transactor)

// WithClock sets the clock the session check reads: the one the services use
// for the session's own ends, so that a session is judged on the same time
// when it is renewed and when a request is held to it. Without it, the real
// clock.
func WithClock(now func() time.Time) TransactorOption {
	return func(t *Transactor) { t.now = now }
}

// NewTransactor returns the household transactor over db (the pool).
func NewTransactor(db Beginner, opts ...TransactorOption) *Transactor {
	t := &Transactor{db: db, now: time.Now}
	for _, o := range opts {
		o(t)
	}
	return t
}

// Do runs fn in a transaction scoped to the household of ctx's tenant, and
// commits when fn returns nil; otherwise, or if fn panics, it rolls back.
// Without a tenant it returns ErrNoTenant and runs nothing. For a request
// identified with a session, the transaction ends with the check that the
// session is still on, and rolls back with auth.ErrNotSignedIn when it is not.
func (t *Transactor) Do(ctx context.Context, fn func(ctx context.Context) error) error {
	id, ok := tenant.From(ctx)
	if !ok {
		return ErrNoTenant
	}
	return run(ctx, t.db, id, nil, readCommitted, t.now, fn)
}

// DoInviteRedemption runs the household transaction that claims an invite
// and creates its member. Only this transaction can call InviteRepository.Claim.
func (t *Transactor) DoInviteRedemption(ctx context.Context, fn func(ctx context.Context) error) error {
	return t.Do(ctx, func(ctx context.Context) error {
		scope, _ := ctx.Value(txKey{}).(*txScope)
		scope.inviteRedemption = true
		return fn(ctx)
	})
}

// DoPasswordReset runs the household transaction that uses a password reset
// link, writes the new password and creates the new session. Only this
// transaction can call PasswordResetRepository.Redeem.
func (t *Transactor) DoPasswordReset(ctx context.Context, fn func(ctx context.Context) error) error {
	return t.Do(ctx, func(ctx context.Context) error {
		scope, _ := ctx.Value(txKey{}).(*txScope)
		scope.passwordReset = true
		return fn(ctx)
	})
}

// DoSnapshot runs fn as Do does, in a read-only transaction at REPEATABLE
// READ: every statement in it sees the database as it was at one moment
// (when its first statement ran), whatever other transactions commit
// meanwhile, where each statement of Do's READ COMMITTED transaction sees
// its own moment. For a read made of several statements whose answers must
// agree. A write in it fails. A read-only transaction at this level is never
// refused for a serialization failure.
func (t *Transactor) DoSnapshot(ctx context.Context, fn func(ctx context.Context) error) error {
	id, ok := tenant.From(ctx)
	if !ok {
		return ErrNoTenant
	}
	return run(ctx, t.db, id, nil, snapshot, t.now, fn)
}

// DoConfirmation runs a household transaction that can also claim the
// pending signup matching tokenHash. The context still needs the new tenant.
func (t *Transactor) DoConfirmation(ctx context.Context, tokenHash []byte, fn func(ctx context.Context) error) error {
	id, ok := tenant.From(ctx)
	if !ok {
		return ErrNoTenant
	}
	if len(tokenHash) != sha256.Size {
		return ErrInvalidConfirmationHash
	}
	return run(ctx, t.db, id, tokenHash, readCommitted, t.now, fn)
}

// IdentityTransactor runs the lookups made before a household is known: a
// credential by email, a session by token hash, the sign-in counters. Its
// transaction sets no household: a household repository called inside it
// fails with ErrNotHouseholdTransaction, and the forced row-level security
// of the household tables would show it no row anyway. It sets, for that
// transaction alone, what the context presents (lookup.WithEmail,
// lookup.WithSession, lookup.WithConfirmation, lookup.WithInvite,
// lookup.WithAgentToken, lookup.WithPasswordReset). Row-level security scopes
// each lookup to its presented value.
type IdentityTransactor struct {
	db Beginner
}

// NewIdentityTransactor returns the identity transactor over db (the pool).
func NewIdentityTransactor(db Beginner) *IdentityTransactor { return &IdentityTransactor{db: db} }

// Do runs fn in a transaction that names no household, and commits when fn
// returns nil; otherwise, or if fn panics, it rolls back.
func (t *IdentityTransactor) Do(ctx context.Context, fn func(ctx context.Context) error) error {
	return run(ctx, t.db, uuid.Nil, lookup.From(ctx).ConfirmationHash, readCommitted, nil, fn)
}

// hexList writes hashes in hex, separated by commas, the form the devices'
// policies read them in.
func hexList(hashes [][]byte) string {
	parts := make([]string, len(hashes))
	for i, h := range hashes {
		parts[i] = hex.EncodeToString(h)
	}
	return strings.Join(parts, ",")
}

// setPresented sets, for the current transaction only, the email, the
// session token hash, the invite token hash, the access token hash, the
// password reset token hash and the device marker hashes (in hex) the
// identity tables', the invites', the access tokens', the password resets' and
// the devices' policies compare with.
const setPresented = "SELECT set_config('app.sign_in_email', $1, true), set_config('app.session_token_hash', $2, true), " +
	"set_config('app.invite_token_hash', $3, true), set_config('app.agent_token_hash', $4, true), " +
	"set_config('app.password_reset_token_hash', $5, true), set_config('app.device_marker_hashes', $6, true)"

type txKey struct{}

// txScope is the transaction a context carries, and the household it was
// opened for (uuid.Nil for an identity transaction).
type txScope struct {
	tx               pgx.Tx
	household        uuid.UUID
	confirmation     bool
	inviteRedemption bool
	passwordReset    bool
}

// setHousehold sets the household for the current transaction only.
const setHousehold = "SELECT set_config('app.household_id', $1, true)"

// setConfirmation sets only the confirmation hash for either transaction kind.
const setConfirmation = "SELECT set_config('app.confirmation_token_hash', $1, true)"

// The two kinds of transaction: every change and most reads (READ
// COMMITTED), and a read that must see one moment (DoSnapshot).
var (
	readCommitted = pgx.TxOptions{IsoLevel: pgx.ReadCommitted}
	snapshot      = pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}
)

func run(ctx context.Context, db Beginner, household uuid.UUID, confirmationHash []byte, opts pgx.TxOptions, now func() time.Time, fn func(ctx context.Context) error) (err error) {
	if _, open := ctx.Value(txKey{}).(*txScope); open {
		return ErrNestedTransaction
	}
	if conn, held := pinnedConn(ctx); held {
		db = conn // inside RollForwardLock.Hold: its connection, not another
		defer func() {
			if err != nil && conn.Conn().IsClosed() {
				err = fmt.Errorf("%w: %w", store.ErrConnectionLost, err)
			}
		}()
	}
	tx, err := db.BeginTx(ctx, opts)
	if err != nil {
		return fmt.Errorf("begin transaction: %w", err)
	}
	committed := false
	defer func() {
		if committed {
			return
		}
		// Rolled back even when ctx is cancelled, so the connection goes
		// back to the pool clean, but within releaseWait: a failed or
		// timed-out rollback closes it.
		after, cancel := context.WithTimeout(context.WithoutCancel(ctx), releaseWait)
		defer cancel()
		if rerr := tx.Rollback(after); rerr != nil && !errors.Is(rerr, pgx.ErrTxClosed) && err == nil {
			err = fmt.Errorf("roll back transaction: %w", rerr)
		}
	}()
	if household != uuid.Nil {
		if _, err := tx.Exec(ctx, setHousehold, household.String()); err != nil {
			return fmt.Errorf("set the transaction's household: %w", err)
		}
	} else if p := lookup.From(ctx); p.Email != "" || p.SessionHash != nil || p.InviteHash != nil || p.AgentTokenHash != nil ||
		p.PasswordResetHash != nil || len(p.DeviceHashes) > 0 {
		if _, err := tx.Exec(ctx, setPresented, p.Email, hex.EncodeToString(p.SessionHash), hex.EncodeToString(p.InviteHash),
			hex.EncodeToString(p.AgentTokenHash), hex.EncodeToString(p.PasswordResetHash), hexList(p.DeviceHashes)); err != nil {
			return fmt.Errorf("set what the transaction presents: %w", err)
		}
	}
	if len(confirmationHash) != 0 {
		if _, err := tx.Exec(ctx, setConfirmation, hex.EncodeToString(confirmationHash)); err != nil {
			return fmt.Errorf("set the transaction's confirmation scope: %w", err)
		}
	}
	scope := &txScope{tx: tx, household: household, confirmation: household != uuid.Nil && len(confirmationHash) != 0}
	if err := fn(context.WithValue(ctx, txKey{}, scope)); err != nil {
		return err
	}
	if household != uuid.Nil && now != nil {
		if err := endsWithSessionCheck(ctx, tx, household, now()); err != nil {
			return err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		if !errors.Is(err, pgx.ErrTxCommitRollback) && !pgconn.SafeToRetry(err) {
			return fmt.Errorf("%w: %w", store.ErrCommitOutcomeUnknown, err)
		}
		return fmt.Errorf("commit transaction: %w", err)
	}
	committed = true
	return nil
}

// householdTx returns the household transaction ctx carries. Household
// repositories take their queries from it, and from nothing else: outside
// Transactor.Do they fail, so no household query can run unscoped.
func householdTx(ctx context.Context) (pgx.Tx, error) {
	s, ok := ctx.Value(txKey{}).(*txScope)
	if !ok {
		return nil, ErrNoTransaction
	}
	if s.household == uuid.Nil {
		return nil, ErrNotHouseholdTransaction
	}
	if id, ok := tenant.From(ctx); !ok || id != s.household {
		return nil, ErrTenantChanged
	}
	return s.tx, nil
}

// confirmationTx gives a claim access only inside an explicit confirmation
// transaction for the tenant that the transactor scoped it to.
func confirmationTx(ctx context.Context) (pgx.Tx, error) {
	tx, err := householdTx(ctx)
	if err != nil {
		return nil, err
	}
	scope, _ := ctx.Value(txKey{}).(*txScope)
	if !scope.confirmation {
		return nil, ErrNotConfirmationTransaction
	}
	return tx, nil
}

// identityTx returns the identity transaction ctx carries, for the lookups
// made before a household is known. A household transaction is refused:
// what a household does with its own credentials and sessions goes through
// householdTx, scoped to it.
func identityTx(ctx context.Context) (pgx.Tx, error) {
	s, ok := ctx.Value(txKey{}).(*txScope)
	if !ok {
		return nil, ErrNoTransaction
	}
	if s.household != uuid.Nil {
		return nil, ErrNotIdentityTransaction
	}
	return s.tx, nil
}

// endsWithSessionCheck is the last statement of the work done for a request
// identified with a session, before the commit: the session must still be
// on, or the work is rolled back and the request is not signed in
// (auth.ErrNotSignedIn). A request is identified when it arrives, which can
// be well before its work is done (a slow body, a wait on the member's row);
// without this, a session ended meanwhile (signed out, its device removed,
// everywhere else, a new password, the member removed) would still act.
//
// How it holds, by what the transaction did:
//   - It wrote nothing (no transaction id is assigned yet): one plain look.
//     A read is ordered where it reads; one that read after the session's
//     end finds no row and is refused, and one that read before has had no
//     effect to undo.
//   - It wrote (or locked a row): the session's row is taken FOR KEY SHARE,
//     which a deletion of that row conflicts with, and is held until commit
//     a moment later. An ending of the session either committed before
//     (no row is found: rolled back) or waits for this commit (the work is
//     ordered before the ending). A renewal's update does not conflict with
//     it. Even under a snapshot transaction, which is read-only and so
//     never needs the lock, the plain look is what runs.
//
// The check is last so that it follows the lock order of 00021_devices.sql
// (the member's row, the devices, the sessions): nothing is taken after it,
// and what it waits for, a deletion of the session by a flow that locked the
// member and the devices first, never waits for anything this transaction
// holds. See docs/tenancy.md, "Signing out everywhere else".
//
// Work that ends or replaces its own session opts out
// (auth.WithoutSessionGuard); an agent's access token is not a session.
func endsWithSessionCheck(ctx context.Context, tx pgx.Tx, household uuid.UUID, now time.Time) error {
	key, guarded := auth.SessionGuarded(ctx)
	if !guarded {
		return nil
	}
	q := gen.New(tx)
	bornAfter := now.Add(-auth.SessionMaxLife)
	state, err := q.CheckSessionLive(ctx, gen.CheckSessionLiveParams{HouseholdID: household, TokenHash: key, Now: now, BornAfter: bornAfter})
	if err != nil {
		return fmt.Errorf("check the session: %w", err)
	}
	if !state.Live {
		return auth.ErrNotSignedIn
	}
	if !state.Wrote {
		return nil
	}
	if _, err := q.HoldSessionLive(ctx, gen.HoldSessionLiveParams{HouseholdID: household, TokenHash: key, Now: now, BornAfter: bornAfter}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return auth.ErrNotSignedIn
		}
		return fmt.Errorf("hold the session: %w", err)
	}
	return nil
}
