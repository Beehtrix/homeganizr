package migrate_test

import (
	"database/sql"
	"io"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/migrate"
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
// and the other is withdrawn by the owner. Down and up again changes
// nothing more.
func TestEmailsAreRewrittenInTheirStoredForm(t *testing.T) {
	url, db := beforeEmailStoredForm(t)
	exec(t, db,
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

// Two live credentials whose emails become one stop the migration: the
// error names the two members, never the email, and nothing changes.
func TestTwoLiveCredentialsWithOneStoredFormStopTheMigration(t *testing.T) {
	url, db := beforeEmailStoredForm(t)
	exec(t, db,
		`INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES
			('`+emailOwner+`', '`+emailHousehold+`', 'zo`+"é"+`@example.com', '$argon2id$x'),
			('`+emailMember+`', '`+emailHousehold+`', 'zoe`+"\u0301"+`@example.com', '$argon2id$x'),
			('`+emailFormer+`', '`+emailHousehold+`', 'lou@xn--bcher-kva.de', '$argon2id$x')`,
		`INSERT INTO invites (id, household_id, token_hash, email, name, created_at, sent_at, expires_at) VALUES
			('`+inviteOther+`', '`+emailHousehold+`', sha256('o'::bytea), 'sam@xn--bcher-kva.de', 'Sam', now(), now(), now() + interval '1 day')`,
	)

	ctx, rec := logtest.Context(t, t.Context())
	err := migrate.Run(ctx, cfg(url), migrate.Up, io.Discard)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "00023_email_stored_form.go")
	assert.Contains(t, err.Error(), emailOwner+" and "+emailMember)
	for _, part := range []string{"zo", "example", "@", "lou", "bücher", "xn--"} {
		assert.NotContains(t, err.Error(), part, "no email in the error")
	}
	for _, part := range []string{"example.com", "bücher", "xn--"} {
		assert.NotContains(t, rec.Text(), part, "no email in the log")
	}

	assert.Equal(t, "lou@xn--bcher-kva.de", emailOf(t, db, `SELECT email FROM credentials WHERE member_id = $1`, emailFormer), "nothing changed")
	assert.Equal(t, "sam@xn--bcher-kva.de", emailOf(t, db, `SELECT email FROM invites WHERE id = $1`, inviteOther), "nothing changed")
	var version int
	require.NoError(t, db.QueryRowContext(t.Context(), `SELECT max(version_id) FROM goose_db_version`).Scan(&version))
	assert.Equal(t, 22, version)
	var forced int
	require.NoError(t, db.QueryRowContext(t.Context(), `SELECT count(*) FROM pg_class WHERE relforcerowsecurity AND oid = 'public.credentials'::regclass`).Scan(&forced))
	assert.Equal(t, 1, forced)

	// Once a person has changed one of the two, the migration runs.
	exec(t, db, `UPDATE credentials SET email = 'zoe@example.com' WHERE member_id = '`+emailMember+`'`)
	run(t, url, migrate.Up)
	assert.Equal(t, "lou@bücher.de", emailOf(t, db, `SELECT email FROM credentials WHERE member_id = $1`, emailFormer))
}

// A live credential whose email is refused now would lock its member out:
// the migration stops and names the member.
func TestALiveCredentialWithoutAStoredFormStopsTheMigration(t *testing.T) {
	url, db := beforeEmailStoredForm(t)
	exec(t, db, `INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES
		('`+emailMember+`', '`+emailHousehold+`', 'ki`+"\u034f"+`m@example.com', '$argon2id$x')`)
	err := migrate.Run(t.Context(), cfg(url), migrate.Up, io.Discard)
	require.Error(t, err)
	assert.Contains(t, err.Error(), emailMember)
	assert.NotContains(t, err.Error(), "example")
}

// After the migrations, the checks refuse an email that is not NFKC or that
// has a punycode label in its domain, in each of the three tables, whoever
// writes it; a punycode-looking local part is not a domain label.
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
