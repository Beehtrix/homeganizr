package migrate_test

import (
	"database/sql"
	"io"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/migrate"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/testdb"
)

const (
	emailHousehold = "0193a000-0000-7000-8000-0000000000a1"
	emailOwner     = "0193a000-0000-7000-8000-0000000000b1"
	emailMember    = "0193a000-0000-7000-8000-0000000000b2"
	emailFormer    = "0193a000-0000-7000-8000-0000000000b3"
	inviteEarlier  = "0193a000-0000-7000-8000-0000000000c1"
	inviteLater    = "0193a000-0000-7000-8000-0000000000c2"
	inviteOld      = "0193a000-0000-7000-8000-0000000000c3"
	inviteOther    = "0193a000-0000-7000-8000-0000000000c4"
	inviteHidden   = "0193a000-0000-7000-8000-0000000000c5"
	inviteGone     = "0193a000-0000-7000-8000-0000000000c6"
	emailGone      = "0193a000-0000-7000-8000-0000000000b4"
)

// beforeEmailStoredForm migrates a new database up to 00022, the migration
// before the emails' stored form, with one household of three members, and
// returns the owner's URL and a superuser connection (the tables have forced
// row-level security: rows are seeded and read past it on purpose).
func beforeEmailStoredForm(t *testing.T) (string, *sql.DB) {
	t.Helper()
	url := testdb.New(t)
	testdb.AppURL(t, url)
	run(t, url, migrate.Up)
	rollBackEmailStoredForm(t, url)
	db, err := migrate.OpenDB(testdb.SuperuserURL(t, url), migrate.LockTimeout)
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	exec(t, db,
		`INSERT INTO households (id, time_zone) VALUES ('`+emailHousehold+`', 'Europe/Paris')`,
		`INSERT INTO members (id, household_id, name, colour, language, owner) VALUES
			('`+emailOwner+`', '`+emailHousehold+`', 'Ada', 'magenta', 'en', true),
			('`+emailMember+`', '`+emailHousehold+`', 'Kim', 'yellow', 'en', false),
			('`+emailFormer+`', '`+emailHousehold+`', 'Lou', 'lime', 'en', false)`,
	)
	return url, db
}

func exec(t *testing.T, db *sql.DB, statements ...string) {
	t.Helper()
	for _, s := range statements {
		_, err := db.ExecContext(t.Context(), s)
		require.NoError(t, err, s)
	}
}

func emailOf(t *testing.T, db *sql.DB, query, id string) string {
	t.Helper()
	var email string
	require.NoError(t, db.QueryRowContext(t.Context(), query, id).Scan(&email))
	return email
}

// The rows that exist get the form new rows get: credentials (retired ones
// too), invites (withdrawn ones too) and pending household confirmations.
// Of two waiting invites that are now one address, the one sent last stays
// and the other is withdrawn by the owner. A row with no stored form: a
// waiting invite is withdrawn, a pending confirmation deleted, and a retired
// credential or a withdrawn invite keeps its email. Down and up again changes
// nothing more.
func TestEmailsAreRewrittenInTheirStoredForm(t *testing.T) {
	url, db := beforeEmailStoredForm(t)
	exec(t, db,
		`INSERT INTO members (id, household_id, name, colour, language, owner) VALUES
			('`+emailGone+`', '`+emailHousehold+`', 'Gus', 'violet', 'en', false)`,
		`INSERT INTO credentials (member_id, household_id, email, retired_at) VALUES
			('`+emailGone+`', '`+emailHousehold+`', 'gu`+"\u3164"+`s@xn--zz.com', now())`,
		`INSERT INTO invites (id, household_id, token_hash, email, name, created_at, sent_at, expires_at, deleted_at, deleted_by) VALUES
			('`+inviteGone+`', '`+emailHousehold+`', sha256('g'::bytea), 'ol`+"\u3164"+`d@xn--zz.com', 'Old', now(), now(), now() + interval '1 day', now(), '`+emailOwner+`')`,
		`INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES
			('`+emailOwner+`', '`+emailHousehold+`', 'ada@xn--bcher-kva.de', '$argon2id$x'),
			('`+emailMember+`', '`+emailHousehold+`', 'ｋｉｍ@ｅｘａｍｐｌｅ．ｃｏｍ', '$argon2id$x')`,
		`INSERT INTO credentials (member_id, household_id, email, retired_at) VALUES
			('`+emailFormer+`', '`+emailHousehold+`', 'lou@xn--bcher-kva.de', now())`,
		`INSERT INTO invites (id, household_id, token_hash, email, name, created_at, sent_at, expires_at) VALUES
			('`+inviteEarlier+`', '`+emailHousehold+`', sha256('e'::bytea), 'zoe`+"\u0301"+`@example.com', 'Zoe', now() - interval '2 hours', now() - interval '2 hours', now() + interval '1 day'),
			('`+inviteLater+`', '`+emailHousehold+`', sha256('l'::bytea), 'zo`+"é"+`@example.com', 'Zoé', now() - interval '3 hours', now() - interval '1 hour', now() + interval '1 day'),
			('`+inviteOther+`', '`+emailHousehold+`', sha256('o'::bytea), 'sam@xn--bcher-kva.de', 'Sam', now(), now(), now() + interval '1 day'),
			('`+inviteHidden+`', '`+emailHousehold+`', sha256('h'::bytea), 'ne`+"\u034f"+`d@example.com', 'Ned', now(), now(), now() + interval '1 day')`,
		`INSERT INTO invites (id, household_id, token_hash, email, name, created_at, sent_at, expires_at, deleted_at, deleted_by) VALUES
			('`+inviteOld+`', '`+emailHousehold+`', sha256('w'::bytea), 'zoe`+"\u0301"+`@example.com', 'Zoe', now() - interval '5 hours', now() - interval '5 hours', now() + interval '1 day', now() - interval '4 hours', '`+emailOwner+`')`,
		`INSERT INTO pending_household_confirmations (token_hash, email, name, password_hash, language, time_zone) VALUES
			(sha256('p1'::bytea), 'ｍａｘ@example.com', 'Max', '$argon2id$x', 'en', 'Europe/Paris'),
			(sha256('p2'::bytea), 'max@example.com', 'Max', '$argon2id$x', 'en', 'Europe/Paris'),
			(sha256('p3'::bytea), 'ma`+"\u3164"+`x@example.com', 'Max', '$argon2id$x', 'en', 'Europe/Paris')`,
	)

	rec := run(t, url, migrate.Up)
	line := rec.One("emails put in their stored form")
	assert.InDelta(t, 7, line.Attrs["emails_rewritten"], 0, "3 credentials, 3 invites, 1 confirmation")
	assert.InDelta(t, 2, line.Attrs["invites_withdrawn"], 0)
	assert.InDelta(t, 1, line.Attrs["confirmations_deleted"], 0)

	check := func() {
		t.Helper()
		const credential = `SELECT email FROM credentials WHERE member_id = $1`
		assert.Equal(t, "ada@bücher.de", emailOf(t, db, credential, emailOwner))
		assert.Equal(t, "kim@example.com", emailOf(t, db, credential, emailMember))
		assert.Equal(t, "lou@bücher.de", emailOf(t, db, credential, emailFormer), "a retired credential too")
		assert.Equal(t, "gu\u3164s@xn--zz.com", emailOf(t, db, credential, emailGone), "retired, no stored form: kept")
		assert.Equal(t, "ol\u3164d@xn--zz.com", emailOf(t, db, `SELECT email FROM invites WHERE id = $1`, inviteGone), "withdrawn, no stored form: kept")
		const invite = `SELECT email FROM invites WHERE id = $1`
		for _, id := range []string{inviteEarlier, inviteLater, inviteOld} {
			assert.Equal(t, "zoé@example.com", emailOf(t, db, invite, id), id)
		}
		assert.Equal(t, "sam@bücher.de", emailOf(t, db, invite, inviteOther))
		assert.Equal(t, "ne\u034fd@example.com", emailOf(t, db, invite, inviteHidden), "refused: withdrawn, its email kept")

		var waiting []string
		rows, err := db.QueryContext(t.Context(), `SELECT id::text FROM invites WHERE deleted_at IS NULL ORDER BY id`)
		require.NoError(t, err)
		for rows.Next() {
			var id string
			require.NoError(t, rows.Scan(&id))
			waiting = append(waiting, id)
		}
		require.NoError(t, rows.Err())
		assert.Equal(t, []string{inviteLater, inviteOther}, waiting, "the invite sent last stays")
		var by string
		require.NoError(t, db.QueryRowContext(t.Context(), `SELECT deleted_by::text FROM invites WHERE id = $1`, inviteEarlier).Scan(&by))
		assert.Equal(t, emailOwner, by, "withdrawn by the owner, as the owner withdraws one")

		var pending []string
		rows, err = db.QueryContext(t.Context(), `SELECT email FROM pending_household_confirmations ORDER BY email`)
		require.NoError(t, err)
		for rows.Next() {
			var e string
			require.NoError(t, rows.Scan(&e))
			pending = append(pending, e)
		}
		require.NoError(t, rows.Err())
		assert.Equal(t, []string{"max@example.com", "max@example.com"}, pending, "both kept: confirmations may share an email; the refused one is gone")

		var forced int
		require.NoError(t, db.QueryRowContext(t.Context(), `
			SELECT count(*) FROM pg_class WHERE relforcerowsecurity
			AND oid IN ('public.credentials'::regclass, 'public.invites'::regclass,
			            'public.pending_household_confirmations'::regclass, 'public.members'::regclass)`).Scan(&forced))
		assert.Equal(t, 4, forced, "row-level security is forced again")
	}
	check()

	rollBackEmailStoredForm(t, url)
	run(t, url, migrate.Up)
	check()
}

// keptLines are the Warn lines of the live credentials that keep an old
// email, by member id: the reason, and the member that has the stored form.
func keptLines(t *testing.T, rec *logtest.Recorder) map[string][2]string {
	t.Helper()
	out := map[string][2]string{}
	for _, msg := range []string{"a live credential keeps an email that has no stored form", "a live credential keeps an email whose stored form another has"} {
		for _, l := range rec.Find(msg) {
			assert.Equal(t, "WARN", l.Level)
			out[l.Str("member_id")] = [2]string{l.Str("reason"), l.Str("stored_form_kept_by")}
		}
	}
	return out
}

const (
	emailFifth = "0193a000-0000-7000-8000-0000000000b5"
	emailSixth = "0193a000-0000-7000-8000-0000000000b6"
	// An ASCII address main accepts, at a domain whose mail its person may
	// well receive (a wildcard MX), that has no stored form.
	attackerEmail = "me@xn--zz.attacker.example"
)

// withKeptCredentials seeds, at version 22, live credentials the migration
// cannot all give a stored form: one with no stored form, two pairs that
// share one. Kim's is newer but already in the stored form; of Ivy's two,
// neither is, and the older is Ivy's own.
func withKeptCredentials(t *testing.T) (string, *sql.DB) {
	t.Helper()
	url, db := beforeEmailStoredForm(t)
	exec(t, db,
		`INSERT INTO members (id, household_id, name, colour, language, owner) VALUES
			('`+emailGone+`', '`+emailHousehold+`', 'Gus', 'violet', 'en', false),
			('`+emailFifth+`', '`+emailHousehold+`', 'Ivy', 'sky', 'en', false)`,
		`INSERT INTO credentials (member_id, household_id, email, password_hash, created_at) VALUES
			('`+emailOwner+`', '`+emailHousehold+`', 'ada@example.com', '$argon2id$x', now() - interval '9 days'),
			('`+emailMember+`', '`+emailHousehold+`', 'zoe`+"\u0301"+`@example.com', '$argon2id$x', now() - interval '8 days'),
			('`+emailFormer+`', '`+emailHousehold+`', 'zo`+"\u00e9"+`@example.com', '$argon2id$x', now() - interval '1 day'),
			('`+emailGone+`', '`+emailHousehold+`', '`+attackerEmail+`', '$argon2id$x', now() - interval '7 days'),
			('`+emailFifth+`', '`+emailHousehold+`', '`+"\uff49"+`vy@example.com', '$argon2id$x', now() - interval '6 days')`,
	)
	// A second household for Ivy's other spelling, newer.
	exec(t, db,
		`INSERT INTO households (id, time_zone) VALUES ('0193a000-0000-7000-8000-0000000000a2', 'UTC')`,
		`INSERT INTO members (id, household_id, name, colour, language, owner) VALUES
			('`+emailSixth+`', '0193a000-0000-7000-8000-0000000000a2', 'Ivy', 'magenta', 'en', true)`,
		`INSERT INTO credentials (member_id, household_id, email, password_hash, created_at) VALUES
			('`+emailSixth+`', '0193a000-0000-7000-8000-0000000000a2', 'i`+"\uff56"+`y@example.com', '$argon2id$x', now() - interval '2 days')`,
	)
	return url, db
}

// No live credential stops the migration, not even one a person made to
// stop it. One with no stored form keeps its email; of credentials that
// share a stored form, the one already in it, or else the oldest, gets it,
// and the others keep their email. Each is named at Warn by member id, never
// by email, and the checks are in place.
func TestLiveCredentialsNeverStopTheMigration(t *testing.T) {
	url, db := withKeptCredentials(t)
	ctx, rec := logtest.Context(t, t.Context())
	require.NoError(t, migrate.Run(ctx, cfg(url), migrate.Up, io.Discard))
	assert.InDelta(t, 3, rec.One("emails put in their stored form").Attrs["credentials_kept"], 0)
	assert.Equal(t, map[string][2]string{
		emailGone:   {"email_has_no_stored_form", ""},
		emailMember: {"another_live_credential_has_its_stored_form", emailFormer},
		emailSixth:  {"another_live_credential_has_its_stored_form", emailFifth},
	}, keptLines(t, rec))
	for _, part := range []string{"example", "attacker", "xn--", "zo\u00e9", "@"} {
		assert.NotContains(t, rec.Text(), part, "no email in the log")
	}

	const credential = `SELECT email FROM credentials WHERE member_id = $1`
	assert.Equal(t, attackerEmail, emailOf(t, db, credential, emailGone), "no stored form: kept")
	assert.Equal(t, "zo\u00e9@example.com", emailOf(t, db, credential, emailFormer), "already in the stored form: it has it, though newer")
	assert.Equal(t, "zoe\u0301@example.com", emailOf(t, db, credential, emailMember), "kept as it was")
	assert.Equal(t, "ivy@example.com", emailOf(t, db, credential, emailFifth), "the older gets the stored form")
	assert.Equal(t, "i\uff56y@example.com", emailOf(t, db, credential, emailSixth), "kept as it was")
	var version int
	require.NoError(t, db.QueryRowContext(t.Context(), `SELECT max(version_id) FROM goose_db_version`).Scan(&version))
	assert.Equal(t, 23, version)
	var notValid []string
	rows, err := db.QueryContext(t.Context(), `SELECT conname FROM pg_constraint WHERE conname LIKE '%\_email\_%' AND contype = 'c' AND NOT convalidated ORDER BY conname`)
	require.NoError(t, err)
	for rows.Next() {
		var n string
		require.NoError(t, rows.Scan(&n))
		notValid = append(notValid, n)
	}
	require.NoError(t, rows.Err())
	assert.Equal(t, []string{"credentials_email_nfkc", "credentials_email_unicode_domain", "invites_email_nfkc", "invites_email_unicode_domain"}, notValid,
		"the checks of credentials and invites leave old rows unchecked")

	// Up, down, up with the kept credentials in place.
	rollBackEmailStoredForm(t, url)
	run(t, url, migrate.Up)
	assert.Equal(t, attackerEmail, emailOf(t, db, credential, emailGone))
}

// After the migration, a credential that kept an old email: the app removes
// its member; the operator's SQL gives another one an address; an update that
// keeps the old email is refused for that row alone; and a new row in an old
// form is refused, as is a changed email in an old form.
func TestAKeptCredentialAfterTheMigration(t *testing.T) {
	url, db := withKeptCredentials(t)
	run(t, url, migrate.Up)
	const credential = `SELECT email FROM credentials WHERE member_id = $1`

	// The owner removes Gus through the app's own function, as the app role.
	app, err := migrate.OpenDB(testdb.AppURL(t, url), migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = app.Close() }()
	tx, err := app.BeginTx(t.Context(), nil)
	require.NoError(t, err)
	_, err = tx.ExecContext(t.Context(), `SELECT set_config('app.household_id', $1, true)`, emailHousehold)
	require.NoError(t, err)
	var removed bool
	require.NoError(t, tx.QueryRowContext(t.Context(), `SELECT public.remove_member($1, $2, $3, now())`, emailHousehold, emailGone, emailOwner).Scan(&removed))
	require.NoError(t, tx.Commit())
	assert.True(t, removed)
	var retired bool
	require.NoError(t, db.QueryRowContext(t.Context(), `SELECT retired_at IS NOT NULL FROM credentials WHERE member_id = $1`, emailGone).Scan(&retired))
	assert.True(t, retired)
	assert.Equal(t, attackerEmail, emailOf(t, db, credential, emailGone), "retired with its email")

	// The operator gives Kim an address, with the SQL of docs/deployment.md,
	// as the migration role.
	owner, err := migrate.OpenDB(url, migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = owner.Close() }()
	_, err = owner.ExecContext(t.Context(), `
		BEGIN;
		ALTER TABLE public.credentials NO FORCE ROW LEVEL SECURITY;
		UPDATE public.credentials SET email = 'kim@example.com' WHERE member_id = '`+emailMember+`' AND retired_at IS NULL;
		ALTER TABLE public.credentials FORCE ROW LEVEL SECURITY;
		COMMIT;`)
	require.NoError(t, err)
	assert.Equal(t, "kim@example.com", emailOf(t, db, credential, emailMember))

	// An update of a kept row that keeps its old email is refused, for that
	// row alone; another member's update passes.
	_, err = db.ExecContext(t.Context(), `UPDATE credentials SET password_hash = '$argon2id$y' WHERE member_id = $1`, emailSixth)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "credentials_email_nfkc")
	_, err = db.ExecContext(t.Context(), `UPDATE credentials SET password_hash = '$argon2id$y' WHERE member_id = $1`, emailFifth)
	require.NoError(t, err)

	// New rows and changed emails are checked.
	exec(t, db, `INSERT INTO members (id, household_id, name, colour, language, owner) VALUES
		('0193a000-0000-7000-8000-0000000000b7', '0193a000-0000-7000-8000-0000000000a2', 'Ned', 'lime', 'en', false)`)
	_, err = db.ExecContext(t.Context(), `INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES
		('0193a000-0000-7000-8000-0000000000b7', '0193a000-0000-7000-8000-0000000000a2', '`+"\uff4e"+`ed@example.com', '$argon2id$x')`)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "credentials_email_nfkc")
	_, err = db.ExecContext(t.Context(), `INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES
		('0193a000-0000-7000-8000-0000000000b7', '0193a000-0000-7000-8000-0000000000a2', 'me@xn--zz.other.example', '$argon2id$x')`)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "credentials_email_unicode_domain")
	_, err = db.ExecContext(t.Context(), `UPDATE credentials SET email = 'iv`+"\uff59"+`@example.com' WHERE member_id = $1`, emailFifth)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "credentials_email_nfkc")
}

// A database that is not UTF-8 is stopped before the migration changes
// anything, with an error that says what to do.
func TestADatabaseNotInUTF8StopsTheMigration(t *testing.T) {
	url := testdb.NewEncoded(t, "SQL_ASCII")
	testdb.AppURL(t, url)
	ctx, rec := logtest.Context(t, t.Context())
	err := migrate.Run(ctx, cfg(url), migrate.Up, io.Discard)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "00023_email_stored_form.go")
	assert.Contains(t, observability.Err(err).Value.String(), "the database is not in the UTF8 server encoding")
	assert.Len(t, rec.Find("migration applied"), 22, "up to 00022, then nothing")
}

// The report of review round one: on a deployment that ran the version
// before, an owner invited addresses the stored form refuses (a Hangul
// filler, and an invisible character with a punycode domain). The migration
// does not stop: the invites are withdrawn by the owner and keep their email.
func TestARefusedInviteDoesNotStopTheMigration(t *testing.T) {
	url, db := beforeEmailStoredForm(t)
	exec(t, db,
		`INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES
			('`+emailOwner+`', '`+emailHousehold+`', 'ada@example.com', '$argon2id$x')`,
		`INSERT INTO invites (id, household_id, token_hash, email, name, created_at, sent_at, expires_at) VALUES
			('`+inviteHidden+`', '`+emailHousehold+`', sha256('h'::bytea), 'ne`+"\u3164"+`d@example.com', 'Ned', now(), now(), now() + interval '1 day'),
			('`+inviteOther+`', '`+emailHousehold+`', sha256('o'::bytea), 'ki`+"\u034f"+`m@xn--bcher-kva.de', 'Kim', now(), now(), now() + interval '1 day')`,
	)
	rec := run(t, url, migrate.Up)
	assert.InDelta(t, 2, rec.One("emails put in their stored form").Attrs["invites_withdrawn"], 0)
	for id, email := range map[string]string{inviteHidden: "ne\u3164d@example.com", inviteOther: "ki\u034fm@xn--bcher-kva.de"} {
		var kept string
		var withdrawn bool
		var by *string
		require.NoError(t, db.QueryRowContext(t.Context(), `SELECT email, deleted_at IS NOT NULL, deleted_by::text FROM invites WHERE id = $1`, id).Scan(&kept, &withdrawn, &by))
		assert.Equal(t, email, kept, id)
		assert.True(t, withdrawn, id)
		require.NotNil(t, by)
		assert.Equal(t, emailOwner, *by, "withdrawn by the owner")
	}
}

// After the migrations, the checks refuse an email that is not NFKC or that
// has a punycode label in its domain, in each of the three tables, whoever
// writes it; a punycode-looking local part is not a domain label. A retired
// credential and a withdrawn invite are not held to them.
func TestTheChecksRefuseAnEmailOutOfItsStoredForm(t *testing.T) {
	url := testdb.New(t)
	testdb.AppURL(t, url)
	run(t, url, migrate.Up)
	db, err := migrate.OpenDB(testdb.SuperuserURL(t, url), migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = db.Close() }()
	exec(t, db,
		`INSERT INTO households (id, time_zone) VALUES ('`+emailHousehold+`', 'Europe/Paris')`,
		`INSERT INTO members (id, household_id, name, colour, language, owner) VALUES ('`+emailOwner+`', '`+emailHousehold+`', 'Ada', 'magenta', 'en', true)`,
	)
	inserts := map[string]string{
		"credentials": `INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES ('` + emailOwner + `', '` + emailHousehold + `', $1, '$argon2id$x')`,
		"invites": `INSERT INTO invites (id, household_id, token_hash, email, name, created_at, sent_at, expires_at)
			VALUES ('` + inviteOther + `', '` + emailHousehold + `', sha256('o'::bytea), $1, 'Sam', now(), now(), now() + interval '1 day')`,
		"pending_household_confirmations": `INSERT INTO pending_household_confirmations (token_hash, email, name, password_hash, language, time_zone)
			VALUES (sha256('p'::bytea), $1, 'Max', '$argon2id$x', 'en', 'Europe/Paris')`,
	}
	for table, insert := range inserts {
		for email, constraint := range map[string]string{
			"ｋｉｍ@example.com":           "_email_nfkc",
			"zoe\u0301@example.com":     "_email_nfkc",
			"kim@xn--bcher-kva.de":      "_email_unicode_domain",
			"kim@mail.xn--bcher-kva.de": "_email_unicode_domain",
		} {
			_, err := db.ExecContext(t.Context(), insert, email)
			require.Error(t, err, "%s %q", table, email)
			assert.Contains(t, err.Error(), table+constraint, "%s %q", table, email)
		}
		for _, email := range []string{"xn--kim@example.com", "kim@bücher.de"} {
			tx, err := db.BeginTx(t.Context(), nil)
			require.NoError(t, err)
			_, err = tx.ExecContext(t.Context(), insert, email)
			assert.NoError(t, err, "%s %q", table, email)
			require.NoError(t, tx.Rollback())
		}
	}
	for _, insert := range []string{
		`INSERT INTO credentials (member_id, household_id, email, retired_at) VALUES ('` + emailOwner + `', '` + emailHousehold + `', $1, now())`,
		`INSERT INTO invites (id, household_id, token_hash, email, name, created_at, sent_at, expires_at, deleted_at, deleted_by)
			VALUES ('` + inviteOther + `', '` + emailHousehold + `', sha256('o'::bytea), $1, 'Sam', now(), now(), now() + interval '1 day', now(), '` + emailOwner + `')`,
	} {
		for _, email := range []string{"zoe\u0301@example.com", "kim@xn--zz.com"} {
			tx, err := db.BeginTx(t.Context(), nil)
			require.NoError(t, err)
			_, err = tx.ExecContext(t.Context(), insert, email)
			assert.NoError(t, err, "%q", email)
			require.NoError(t, tx.Rollback())
		}
	}
}

// Addresses written in ASCII alone keep the rule they had: a host name with
// an underscore or an address literal is an address, so a live member with
// one does not stop the migration, and the email is only lower-cased.
func TestAnASCIIAddressThatWorkedDoesNotStopTheMigration(t *testing.T) {
	url, db := beforeEmailStoredForm(t)
	exec(t, db,
		`INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES
			('`+emailOwner+`', '`+emailHousehold+`', 'ada@my_host.lan', '$argon2id$x'),
			('`+emailMember+`', '`+emailHousehold+`', 'kim@[127.0.0.1]', '$argon2id$x')`,
		`INSERT INTO invites (id, household_id, token_hash, email, name, created_at, sent_at, expires_at) VALUES
			('`+inviteOther+`', '`+emailHousehold+`', sha256('o'::bytea), 'sam@-example.com', 'Sam', now(), now(), now() + interval '1 day')`,
	)
	rec := run(t, url, migrate.Up)
	line := rec.One("emails put in their stored form")
	assert.InDelta(t, 0, line.Attrs["emails_rewritten"], 0)
	assert.InDelta(t, 0, line.Attrs["invites_withdrawn"], 0)
	const credential = `SELECT email FROM credentials WHERE member_id = $1`
	assert.Equal(t, "ada@my_host.lan", emailOf(t, db, credential, emailOwner))
	assert.Equal(t, "kim@[127.0.0.1]", emailOf(t, db, credential, emailMember))
	var waiting bool
	require.NoError(t, db.QueryRowContext(t.Context(), `SELECT deleted_at IS NULL FROM invites WHERE id = $1`, inviteOther).Scan(&waiting))
	assert.True(t, waiting, "the invite still waits")
}

// A domain with a final sigma is a domain of its own: the migration keeps it,
// for the mail of that member goes there, not to the domain with the other
// sigma.
func TestAFinalSigmaDomainKeepsItsSigma(t *testing.T) {
	url, db := beforeEmailStoredForm(t)
	exec(t, db,
		`INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES
			('`+emailOwner+`', '`+emailHousehold+`', 'v@`+"αλς"+`.example', '$argon2id$x'),
			('`+emailMember+`', '`+emailHousehold+`', 'w@xn--mxauv.example', '$argon2id$x')`,
	)
	run(t, url, migrate.Up)
	const credential = `SELECT email FROM credentials WHERE member_id = $1`
	assert.Equal(t, "v@αλς.example", emailOf(t, db, credential, emailOwner))
	assert.Equal(t, "w@αλς.example", emailOf(t, db, credential, emailMember), "the punycode spelling of the same domain")
}

// The reset links of a credential that keeps an old email are deleted with
// the migration, so that one sent before it answers as an unknown link; the
// links of every other member stay.
func TestTheResetLinksOfAKeptCredentialAreDeleted(t *testing.T) {
	url, db := withKeptCredentials(t)
	exec(t, db, `INSERT INTO password_resets (token_hash, member_id, household_id, expires_at) VALUES
		(sha256('r1'::bytea), '`+emailMember+`', '`+emailHousehold+`', now() + interval '1 hour'),
		(sha256('r2'::bytea), '`+emailGone+`', '`+emailHousehold+`', now() + interval '1 hour'),
		(sha256('r3'::bytea), '`+emailFifth+`', '`+emailHousehold+`', now() + interval '1 hour'),
		(sha256('r4'::bytea), '`+emailOwner+`', '`+emailHousehold+`', now() + interval '1 hour')`)
	rec := run(t, url, migrate.Up)
	assert.InDelta(t, 2, rec.One("emails put in their stored form").Attrs["password_resets_deleted"], 0)
	var members []string
	rows, err := db.QueryContext(t.Context(), `SELECT member_id::text FROM password_resets ORDER BY member_id`)
	require.NoError(t, err)
	for rows.Next() {
		var m string
		require.NoError(t, rows.Scan(&m))
		members = append(members, m)
	}
	require.NoError(t, rows.Err())
	assert.Equal(t, []string{emailOwner, emailFifth}, members)
	var forced bool
	require.NoError(t, db.QueryRowContext(t.Context(), `SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.password_resets'::regclass`).Scan(&forced))
	assert.True(t, forced, "row-level security is forced again")
}

// A waiting invite to withdraw in a household with no live owner, which only
// a hand edit can make, does not stop the migration: it is left as it is and
// logged by its id, and so is the invite that shares its stored form.
func TestAnInviteWithNoOwnerToWithdrawItIsLeft(t *testing.T) {
	url, db := beforeEmailStoredForm(t)
	const household = "0193a000-0000-7000-8000-0000000000a3"
	exec(t, db,
		`INSERT INTO households (id, time_zone) VALUES ('`+household+`', 'UTC')`,
		`INSERT INTO invites (id, household_id, token_hash, email, name, created_at, sent_at, expires_at) VALUES
			('`+inviteEarlier+`', '`+household+`', sha256('e'::bytea), 'zo`+"é"+`@example.com', 'Zo', now() - interval '2 hours', now() - interval '2 hours', now() + interval '1 day'),
			('`+inviteLater+`', '`+household+`', sha256('l'::bytea), 'zoe`+"́"+`@example.com', 'Zoe', now() - interval '1 hour', now() - interval '1 hour', now() + interval '1 day'),
			('`+inviteHidden+`', '`+household+`', sha256('h'::bytea), 'ne`+"ㅤ"+`d@example.com', 'Ned', now(), now(), now() + interval '1 day'),
			('`+inviteOther+`', '`+household+`', sha256('o'::bytea), 'sam@`+"\uff45"+`xample.com', 'Sam', now(), now(), now() + interval '1 day')`,
	)
	ctx, rec := logtest.Context(t, t.Context())
	require.NoError(t, migrate.Run(ctx, cfg(url), migrate.Up, io.Discard))
	line := rec.One("emails put in their stored form")
	assert.InDelta(t, 2, line.Attrs["invites_left"], 0)
	assert.InDelta(t, 0, line.Attrs["invites_withdrawn"], 0)
	var ids []string
	for _, l := range rec.Find("a waiting invite is left as it is: its household has no live owner") {
		assert.Equal(t, "WARN", l.Level)
		ids = append(ids, l.Str("invite_id"))
	}
	assert.ElementsMatch(t, []string{inviteEarlier, inviteHidden}, ids)
	assert.NotContains(t, rec.Text(), "example", "no email in the log")
	for id, email := range map[string]string{
		inviteEarlier: "zoé@example.com",
		inviteLater:   "zoé@example.com",
		inviteHidden:  "neㅤd@example.com",
		inviteOther:   "sam@example.com",
	} {
		var kept string
		var waiting bool
		require.NoError(t, db.QueryRowContext(t.Context(), `SELECT email, deleted_at IS NULL FROM invites WHERE id = $1`, id).Scan(&kept, &waiting))
		assert.Equal(t, email, kept, id)
		assert.True(t, waiting, id)
	}
}
