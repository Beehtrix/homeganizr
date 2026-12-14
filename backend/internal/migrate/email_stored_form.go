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
	"golang.org/x/text/unicode/norm"

	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/service"
)

// The migration that puts every stored email in its stored form
// (service.StoredEmail). It is written in Go because the form is Go's: SQL
// can neither decode a punycode domain nor apply the same fold, and old rows
// must get exactly the form new rows get. The checks that hold the tables to
// that form come in the next migration, 00024, in SQL.
const (
	emailStoredFormVersion = 23
	emailStoredFormName    = "00023_email_stored_form.go"
)

// goMigrations are the migrations written in Go, merged with the embedded SQL
// files by version.
func goMigrations() []*goose.Migration {
	m := goose.NewGoMigration(emailStoredFormVersion, &goose.GoFunc{RunTx: emailStoredForm}, nil)
	m.Source = emailStoredFormName
	return []*goose.Migration{m}
}

// Keys of the line the email migration writes.
const (
	keyEmailsRewritten        = "emails_rewritten"
	keyInvitesWithdrawn       = "invites_withdrawn"
	keyConfirmationsDeleted   = "confirmations_deleted"
	emailStoredFormLogMessage = "emails put in their stored form"
)

// emailStoredForm rewrites the email of every row of credentials, invites
// and pending_household_confirmations, retired and withdrawn rows included,
// into its stored form. In one transaction: it changes nothing when it
// stops.
//
//   - Two live credentials whose emails get one form stop the migration,
//     with an error naming their member ids: only a person can tell which
//     account is the right one. So does a live credential whose email has no
//     stored form any more (service.StoredEmail refuses it): that member
//     could no longer sign in.
//   - Waiting invites of one household whose emails get one form: the one
//     sent last is kept, the others are withdrawn the way the owner
//     withdraws one (deleted_at, and the owner in deleted_by). A waiting
//     invite whose email has no stored form is withdrawn the same way: the
//     account it would create could not sign in.
//   - Pending household confirmations may share an email (00005), so none
//     is dropped for that; one whose email has no stored form is deleted, and
//     its person can ask again.
//   - A retired credential or a withdrawn invite whose email has no stored
//     form keeps its email when that already meets the checks of 00024, and
//     stops the migration, naming the row, when it does not.
//
// No error and no log line holds an email.
func emailStoredForm(ctx context.Context, tx *sql.Tx) error {
	// Forced row-level security binds the migration role too; the tables are
	// opened to their owner for this transaction alone, then closed again.
	// Both steps take the tables' lock, so nothing else writes an email
	// while they are rewritten.
	if _, err := tx.ExecContext(ctx, `SET LOCAL search_path = pg_catalog, pg_temp`); err != nil {
		return fmt.Errorf("set the search path: %w", err)
	}
	tables := []string{"public.credentials", "public.invites", "public.pending_household_confirmations", "public.members"}
	for _, table := range tables {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE `+table+` NO FORCE ROW LEVEL SECURITY`); err != nil {
			return fmt.Errorf("open a table to its owner: %w", err)
		}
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
	for _, table := range tables {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE `+table+` FORCE ROW LEVEL SECURITY`); err != nil {
			return fmt.Errorf("close a table to its owner again: %w", err)
		}
	}
	if _, err := tx.ExecContext(ctx, `SET LOCAL search_path TO DEFAULT`); err != nil {
		return fmt.Errorf("reset the search path: %w", err)
	}
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, emailStoredFormLogMessage,
		slog.Int(keyEmailsRewritten, rewritten), slog.Int(keyInvitesWithdrawn, withdrawn), slog.Int(keyConfirmationsDeleted, deleted))
	return nil
}

// meetsStoredFormChecks is what 00024 holds every stored email to: NFKC, and
// no domain label that starts with "xn--".
func meetsStoredFormChecks(email string) bool {
	if !norm.NFKC.IsNormalString(email) {
		return false
	}
	domain := email[strings.LastIndexByte(email, '@')+1:]
	for label := range strings.SplitSeq(domain, ".") {
		if strings.HasPrefix(label, "xn--") {
			return false
		}
	}
	return true
}

// keptAsIs is the email of a retired or withdrawn row that has no stored
// form: kept when it meets the checks, otherwise the row is named in refused.
func keptAsIs(email, id string, refused *[]string) string {
	if !meetsStoredFormChecks(email) {
		*refused = append(*refused, id)
	}
	return email
}

func storeCredentialEmails(ctx context.Context, tx *sql.Tx) (int, error) {
	type row struct {
		member, email, form string
		live                bool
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
	var unusable, unchecked []string
	live := map[string][]string{}
	for i := range all {
		r := &all[i]
		form, err := service.StoredEmail(r.email)
		switch {
		case err == nil:
			r.form = form
		case r.live:
			unusable = append(unusable, r.member)
		default:
			r.form = keptAsIs(r.email, r.member, &unchecked)
		}
		if r.live && err == nil {
			live[r.form] = append(live[r.form], r.member)
		}
	}
	var shared []string
	for _, members := range live {
		if len(members) > 1 {
			shared = append(shared, strings.Join(members, " and "))
		}
	}
	slices.Sort(shared)
	switch {
	case len(shared) > 0:
		return 0, fmt.Errorf("members with one email once stored in one form, of which only a person can tell which keeps it: change or remove all but one of them, then migrate again: %s", strings.Join(shared, "; "))
	case len(unusable) > 0:
		return 0, fmt.Errorf("members whose email is no longer accepted, so that they could not sign in: change their email, then migrate again: %s", strings.Join(unusable, ", "))
	case len(unchecked) > 0:
		return 0, fmt.Errorf("retired credentials whose email has no stored form: change their email, then migrate again: members %s", strings.Join(unchecked, ", "))
	}
	n := 0
	for _, r := range all {
		if r.form == r.email {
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
		waiting, withdraw          bool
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
	var unchecked []string
	// The waiting invite kept for each household and stored form, by index.
	kept := map[[2]string]int{}
	for i := range all {
		r := &all[i]
		form, err := service.StoredEmail(r.email)
		if err != nil {
			// Withdrawn, or withdrawn now: the email stays as it is.
			r.withdraw = r.waiting
			r.form = keptAsIs(r.email, r.id, &unchecked)
			continue
		}
		r.form = form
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
	if len(unchecked) > 0 {
		return 0, 0, fmt.Errorf("invites whose email has no stored form: change or delete them, then migrate again: invites %s", strings.Join(unchecked, ", "))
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
			return 0, 0, fmt.Errorf("withdraw invite %s: %w", r.id, errors.Join(err, errNoRowChanged))
		}
		withdrawn++
	}
	for _, r := range all {
		if r.form == r.email {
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
