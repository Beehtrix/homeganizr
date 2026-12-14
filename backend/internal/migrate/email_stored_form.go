package migrate

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/pressly/goose/v3"

	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/service"
)

// The migration that puts every stored email in its stored form
// (service.StoredEmail), then adds the checks that hold the live rows to it,
// in one transaction. It is written in Go because the form is Go's: SQL can
// neither decode a punycode domain nor apply the same fold, and old rows must
// get exactly the form new rows get.
//
// It calls the live service.StoredEmail, on purpose: there is one definition
// of the stored form, and a frozen copy here would drift from the one the
// server writes. The cost is that a change to an output of StoredEmail changes
// what this migration writes too; TestStoredFormsArePinned (service) holds the
// outputs still, and a change to one needs a new migration that rewrites the
// rows already stored.
const (
	emailStoredFormVersion = 23
	emailStoredFormName    = "00023_email_stored_form.go"
)

// goMigrations are the migrations written in Go, merged with the embedded SQL
// files by version.
func goMigrations() []*goose.Migration {
	m := goose.NewGoMigration(emailStoredFormVersion,
		&goose.GoFunc{RunTx: emailStoredForm}, &goose.GoFunc{RunTx: dropEmailStoredFormChecks})
	m.Source = emailStoredFormName
	return []*goose.Migration{m}
}

// Keys of the lines the email migration writes.
const (
	keyEmailsRewritten      = "emails_rewritten"
	keyInvitesWithdrawn     = "invites_withdrawn"
	keyConfirmationsDeleted = "confirmations_deleted"
	keyReason               = "reason"
	keySameEmailAs          = "same_email_as"
)

// Why a live credential stops the migration (the reason of its line).
const (
	reasonSharedStoredForm = "shares_its_stored_form_with_another_live_credential"
	reasonNoStoredForm     = "email_has_no_stored_form"
)

// errLiveCredentials is the one error of a stopped migration. The rows are
// in the Error lines logged just before it, by member id: the error itself
// names none, so that nothing in it is hidden from the operator, and holds no
// email.
var errLiveCredentials = errors.New("live credentials whose email cannot be put in its stored form: each is logged above with its member id and the reason; change their email or remove them, then migrate again")

// The checks, on the live rows only: the scope of the unique indexes. A
// retired credential or a withdrawn invite keeps whatever email it had when
// that email has no stored form. Each check states the stored form's two
// rules: NFKC, and no domain label (after the last @) that starts with
// "xn--". They do not compute the form: Go is the only authority on it, and
// nothing here depends on the database's locale. The lower-case checks of
// 00003, 00005 and 00008 stay.
var emailStoredFormChecks = []struct{ table, name, check string }{
	{"public.credentials", "credentials_email_nfkc", `retired_at IS NOT NULL OR email IS NFKC NORMALIZED`},
	{"public.credentials", "credentials_email_unicode_domain", `retired_at IS NOT NULL OR email !~ '@([^@.]*\.)*xn--[^@]*$'`},
	{"public.invites", "invites_email_nfkc", `deleted_at IS NOT NULL OR email IS NFKC NORMALIZED`},
	{"public.invites", "invites_email_unicode_domain", `deleted_at IS NOT NULL OR email !~ '@([^@.]*\.)*xn--[^@]*$'`},
	{"public.pending_household_confirmations", "pending_household_confirmations_email_nfkc", `email IS NFKC NORMALIZED`},
	{"public.pending_household_confirmations", "pending_household_confirmations_email_unicode_domain", `email !~ '@([^@.]*\.)*xn--[^@]*$'`},
}

// emailStoredForm rewrites the email of every row of credentials, invites
// and pending_household_confirmations, retired and withdrawn rows included,
// into its stored form, then adds the checks. In one transaction, with the
// tables locked from the first statement, so that no other instance writes
// an old form between the rewrite and the checks; it changes nothing when it
// stops.
//
// Only a live credential stops it, since only a person can decide about an
// account:
//   - two live credentials whose emails get one stored form;
//   - a live credential whose email has no stored form (StoredEmail refuses
//     it): that member could no longer sign in.
//
// Every such credential is logged at Error with its member id and the
// reason, all of them in one run, then the migration stops with
// errLiveCredentials. No other row can stop it:
//   - A retired credential or a withdrawn invite gets its stored form, or
//     keeps its email when it has none.
//   - Waiting invites of one household whose emails get one form: the one
//     sent last is kept, the others are withdrawn the way the owner withdraws
//     one (deleted_at, and the owner in deleted_by). A waiting invite whose
//     email has no stored form is withdrawn the same way and keeps its email:
//     the account it would create could not sign in.
//   - Pending household confirmations may share an email (00005), so none
//     is dropped for that; one whose email has no stored form is deleted, and
//     its person can ask again.
//
// No error and no log line holds an email.
func emailStoredForm(ctx context.Context, tx *sql.Tx) error {
	tables, err := openEmailTables(ctx, tx)
	if err != nil {
		return err
	}
	rewritten, err := storeCredentialEmails(ctx, tx)
	if err != nil {
		return err
	}
	n, withdrawn, err := storeInviteEmails(ctx, tx)
	if err != nil {
		return err
	}
	rewritten += n
	n, deleted, err := storeConfirmationEmails(ctx, tx)
	if err != nil {
		return err
	}
	rewritten += n
	for _, c := range emailStoredFormChecks {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE `+c.table+` ADD CONSTRAINT `+c.name+` CHECK (`+c.check+`)`); err != nil {
			return fmt.Errorf("add a check of the stored form: %w", err)
		}
	}
	if err := closeEmailTables(ctx, tx, tables); err != nil {
		return err
	}
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "emails put in their stored form",
		slog.Int(keyEmailsRewritten, rewritten), slog.Int(keyInvitesWithdrawn, withdrawn), slog.Int(keyConfirmationsDeleted, deleted))
	return nil
}

// dropEmailStoredFormChecks is the way down: the checks go, the emails keep
// their stored form, which the earlier checks accept.
func dropEmailStoredFormChecks(ctx context.Context, tx *sql.Tx) error {
	if _, err := tx.ExecContext(ctx, `SET LOCAL search_path = pg_catalog, pg_temp`); err != nil {
		return fmt.Errorf("set the search path: %w", err)
	}
	for _, c := range slices.Backward(emailStoredFormChecks) {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE `+c.table+` DROP CONSTRAINT `+c.name); err != nil {
			return fmt.Errorf("drop a check of the stored form: %w", err)
		}
	}
	if _, err := tx.ExecContext(ctx, `SET LOCAL search_path TO DEFAULT`); err != nil {
		return fmt.Errorf("reset the search path: %w", err)
	}
	return nil
}

// openEmailTables pins the search path and opens the tables to their owner
// for this transaction: forced row-level security binds the migration role
// too. Each ALTER takes the table's lock, held until the end, so nothing
// else writes an email meanwhile.
func openEmailTables(ctx context.Context, tx *sql.Tx) ([]string, error) {
	if _, err := tx.ExecContext(ctx, `SET LOCAL search_path = pg_catalog, pg_temp`); err != nil {
		return nil, fmt.Errorf("set the search path: %w", err)
	}
	tables := []string{"public.credentials", "public.invites", "public.pending_household_confirmations", "public.members"}
	for _, table := range tables {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE `+table+` NO FORCE ROW LEVEL SECURITY`); err != nil {
			return nil, fmt.Errorf("open a table to its owner: %w", err)
		}
	}
	return tables, nil
}

func closeEmailTables(ctx context.Context, tx *sql.Tx, tables []string) error {
	for _, table := range tables {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE `+table+` FORCE ROW LEVEL SECURITY`); err != nil {
			return fmt.Errorf("close a table to its owner again: %w", err)
		}
	}
	if _, err := tx.ExecContext(ctx, `SET LOCAL search_path TO DEFAULT`); err != nil {
		return fmt.Errorf("reset the search path: %w", err)
	}
	return nil
}

func storeCredentialEmails(ctx context.Context, tx *sql.Tx) (int, error) {
	type row struct {
		member, email, form string
		live, ok            bool
	}
	rows, err := tx.QueryContext(ctx, `SELECT member_id::text, email, retired_at IS NULL FROM public.credentials ORDER BY member_id`)
	if err != nil {
		return 0, fmt.Errorf("read the credentials: %w", err)
	}
	var all []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.member, &r.email, &r.live); err != nil {
			_ = rows.Close()
			return 0, fmt.Errorf("read the credentials: %w", err)
		}
		all = append(all, r)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return 0, fmt.Errorf("read the credentials: %w", err)
	}
	log := observability.FromContext(ctx)
	stopped := false
	live := map[string][]string{}
	for i := range all {
		r := &all[i]
		form, err := service.StoredEmail(r.email)
		r.form, r.ok = form, err == nil
		switch {
		case r.ok && r.live:
			live[form] = append(live[form], r.member)
		case r.live:
			stopped = true
			log.LogAttrs(ctx, slog.LevelError, "a live credential stops the migration",
				slog.String(observability.KeyMemberID, r.member), slog.String(keyReason, reasonNoStoredForm))
		}
	}
	groups := make([][]string, 0, len(live))
	for _, members := range live {
		if len(members) > 1 {
			groups = append(groups, members)
		}
	}
	slices.SortFunc(groups, func(a, b []string) int { return strings.Compare(a[0], b[0]) })
	for _, members := range groups {
		stopped = true
		for _, member := range members {
			log.LogAttrs(ctx, slog.LevelError, "a live credential stops the migration",
				slog.String(observability.KeyMemberID, member), slog.String(keyReason, reasonSharedStoredForm),
				slog.String(keySameEmailAs, strings.Join(slices.DeleteFunc(slices.Clone(members), func(m string) bool { return m == member }), ",")))
		}
	}
	if stopped {
		return 0, errLiveCredentials
	}
	n := 0
	for _, r := range all {
		// A retired credential with no stored form keeps its email.
		if !r.ok || r.form == r.email {
			continue
		}
		if _, err := tx.ExecContext(ctx, `UPDATE public.credentials SET email = $1 WHERE member_id = $2`, r.form, r.member); err != nil {
			return 0, fmt.Errorf("store a credential's email: %w", err)
		}
		n++
	}
	return n, nil
}

func storeInviteEmails(ctx context.Context, tx *sql.Tx) (rewritten, withdrawn int, err error) {
	type row struct {
		id, household, email, form string
		waiting, ok, withdraw      bool
		sent, created              time.Time
	}
	rows, err := tx.QueryContext(ctx, `
		SELECT id::text, household_id::text, email, deleted_at IS NULL, sent_at, created_at
		FROM public.invites ORDER BY household_id, id`)
	if err != nil {
		return 0, 0, fmt.Errorf("read the invites: %w", err)
	}
	var all []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.id, &r.household, &r.email, &r.waiting, &r.sent, &r.created); err != nil {
			_ = rows.Close()
			return 0, 0, fmt.Errorf("read the invites: %w", err)
		}
		all = append(all, r)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return 0, 0, fmt.Errorf("read the invites: %w", err)
	}
	// The waiting invite kept for each household and stored form, by index.
	kept := map[[2]string]int{}
	for i := range all {
		r := &all[i]
		form, err := service.StoredEmail(r.email)
		r.form, r.ok = form, err == nil
		if !r.ok {
			// Withdrawn now if it was waiting; its email stays as it is.
			r.withdraw = r.waiting
			continue
		}
		if !r.waiting {
			continue
		}
		key := [2]string{r.household, form}
		j, ok := kept[key]
		if !ok {
			kept[key] = i
			continue
		}
		// The one sent last stays; ties go to the one created last, then
		// to the larger id, so that the choice never depends on the order
		// the rows were read in.
		other := &all[j]
		if later(r.sent, r.created, r.id, other.sent, other.created, other.id) {
			other.withdraw = true
			kept[key] = i
		} else {
			r.withdraw = true
		}
	}
	// Withdrawn first, so that the kept invite can take the stored form
	// without meeting another waiting one.
	for _, r := range all {
		if !r.withdraw {
			continue
		}
		res, err := tx.ExecContext(ctx, `
			UPDATE public.invites SET deleted_at = pg_catalog.now(), deleted_by = (
				SELECT m.id FROM public.members m
				WHERE m.household_id = public.invites.household_id AND m.owner AND m.deleted_at IS NULL)
			WHERE id = $1 AND deleted_at IS NULL`, r.id)
		if err != nil {
			return 0, 0, fmt.Errorf("withdraw an invite: %w", err)
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return 0, 0, fmt.Errorf("withdraw an invite: %w", errors.Join(err, errNoRowChanged))
		}
		withdrawn++
	}
	for _, r := range all {
		if !r.ok || r.form == r.email {
			continue
		}
		if _, err := tx.ExecContext(ctx, `UPDATE public.invites SET email = $1 WHERE id = $2`, r.form, r.id); err != nil {
			return 0, 0, fmt.Errorf("store an invite's email: %w", err)
		}
		rewritten++
	}
	return rewritten, withdrawn, nil
}

// errNoRowChanged: a statement meant for one row changed none.
var errNoRowChanged = errors.New("no row changed")

// later tells whether the invite sent at sent (created at created, with id)
// comes after the other one.
func later(sent, created time.Time, id string, otherSent, otherCreated time.Time, otherID string) bool {
	switch {
	case !sent.Equal(otherSent):
		return sent.After(otherSent)
	case !created.Equal(otherCreated):
		return created.After(otherCreated)
	default:
		return id > otherID
	}
}

func storeConfirmationEmails(ctx context.Context, tx *sql.Tx) (rewritten, deleted int, err error) {
	type row struct {
		token []byte
		email string
	}
	rows, err := tx.QueryContext(ctx, `SELECT token_hash, email FROM public.pending_household_confirmations ORDER BY token_hash`)
	if err != nil {
		return 0, 0, fmt.Errorf("read the household confirmations: %w", err)
	}
	var all []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.token, &r.email); err != nil {
			_ = rows.Close()
			return 0, 0, fmt.Errorf("read the household confirmations: %w", err)
		}
		all = append(all, r)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return 0, 0, fmt.Errorf("read the household confirmations: %w", err)
	}
	for _, r := range all {
		form, err := service.StoredEmail(r.email)
		switch {
		case err != nil:
			if _, err := tx.ExecContext(ctx, `DELETE FROM public.pending_household_confirmations WHERE token_hash = $1`, r.token); err != nil {
				return 0, 0, fmt.Errorf("delete a household confirmation: %w", err)
			}
			deleted++
		case form != r.email:
			if _, err := tx.ExecContext(ctx, `UPDATE public.pending_household_confirmations SET email = $1 WHERE token_hash = $2`, form, r.token); err != nil {
				return 0, 0, fmt.Errorf("store a household confirmation's email: %w", err)
			}
			rewritten++
		}
	}
	return rewritten, deleted, nil
}
