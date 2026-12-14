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

// stopLines are the Error lines of a stopped migration, by member id: the
// reason, and the other members of the same email.
func stopLines(t *testing.T, rec *logtest.Recorder) map[string][2]string {
	t.Helper()
	out := map[string][2]string{}
	for _, l := range rec.Find("a live credential stops the migration") {
		assert.Equal(t, "ERROR", l.Level)
		out[l.Str("member_id")] = [2]string{l.Str("reason"), l.Str("same_email_as")}
	}
	return out
}

// Live credentials stop the migration: two whose emails become one, and one
// whose email has no stored form, all reported in the same run, each by its
// member id on a line of its own. The error says where to look and is shown
// whole in the log; neither holds an email; nothing changes. The SQL the
// operator runs as the migration role then lets the migration pass.
func TestLiveCredentialsStopTheMigrationAndAreAllNamed(t *testing.T) {
	url, db := beforeEmailStoredForm(t)
	exec(t, db,
		`INSERT INTO credentials (member_id, household_id, email, password_hash) VALUES
			('`+emailOwner+`', '`+emailHousehold+`', 'zo`+"\u00e9"+`@example.com', '$argon2id$x'),
			('`+emailMember+`', '`+emailHousehold+`', 'zoe`+"\u0301"+`@example.com', '$argon2id$x'),
			('`+emailFormer+`', '`+emailHousehold+`', 'lo`+"\u034f"+`u@xn--bcher-kva.de', '$argon2id$x')`,
		`INSERT INTO invites (id, household_id, token_hash, email, name, created_at, sent_at, expires_at) VALUES
			('`+inviteOther+`', '`+emailHousehold+`', sha256('o'::bytea), 'sam@xn--bcher-kva.de', 'Sam', now(), now(), now() + interval '1 day')`,
	)

	ctx, rec := logtest.Context(t, t.Context())
	err := migrate.Run(ctx, cfg(url), migrate.Up, io.Discard)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "00023_email_stored_form.go")
	assert.Contains(t, observability.Err(err).Value.String(),
		"live credentials whose email cannot be put in its stored form: each is logged above with its member id",
		"the log shows the error's text, not a hidden value")
	assert.Equal(t, map[string][2]string{
		emailOwner:  {"shares_its_stored_form_with_another_live_credential", emailMember},
		emailMember: {"shares_its_stored_form_with_another_live_credential", emailOwner},
		emailFormer: {"email_has_no_stored_form", ""},
	}, stopLines(t, rec), "every kind of stop in one run")
	for _, part := range []string{"zo\u00e9", "zoe", "example", "@", "lo\u034f", "b\u00fccher", "xn--"} {
		assert.NotContains(t, err.Error(), part, "no email in the error")
	}
	for _, part := range []string{"example.com", "b\u00fccher", "xn--"} {
		assert.NotContains(t, rec.Text(), part, "no email in the log")
	}

	assert.Equal(t, "sam@xn--bcher-kva.de", emailOf(t, db, `SELECT email FROM invites WHERE id = $1`, inviteOther), "nothing changed")
	var version, forced, checks int
	require.NoError(t, db.QueryRowContext(t.Context(), `SELECT max(version_id) FROM goose_db_version`).Scan(&version))
	assert.Equal(t, 22, version)
	require.NoError(t, db.QueryRowContext(t.Context(), `SELECT count(*) FROM pg_class WHERE relforcerowsecurity AND oid = 'public.credentials'::regclass`).Scan(&forced))
	assert.Equal(t, 1, forced)
	require.NoError(t, db.QueryRowContext(t.Context(), `SELECT count(*) FROM pg_constraint WHERE conname LIKE '%email_nfkc'`).Scan(&checks))
	assert.Zero(t, checks)

	// What the operator runs, as the migration role, once a person has
	// chosen the new address of each member named.
	owner, err := migrate.OpenDB(url, migrate.LockTimeout)
	require.NoError(t, err)
	defer func() { _ = owner.Close() }()
	for member, email := range map[string]string{emailMember: "zoe@example.com", emailFormer: "lou@example.com"} {
		_, err := owner.ExecContext(t.Context(), `
			BEGIN;
			ALTER TABLE public.credentials NO FORCE ROW LEVEL SECURITY;
			UPDATE public.credentials SET email = '`+email+`' WHERE member_id = '`+member+`' AND retired_at IS NULL;
			ALTER TABLE public.credentials FORCE ROW LEVEL SECURITY;
			COMMIT;`)
		require.NoError(t, err)
	}
	run(t, url, migrate.Up)
	assert.Equal(t, "zoe@example.com", emailOf(t, db, `SELECT email FROM credentials WHERE member_id = $1`, emailMember))
	assert.Equal(t, "sam@b\u00fccher.de", emailOf(t, db, `SELECT email FROM invites WHERE id = $1`, inviteOther))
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
