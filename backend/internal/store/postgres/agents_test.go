package postgres

import (
	"context"
	"crypto/sha256"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/lookup"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

func tokenHash(label string) []byte {
	sum := sha256.Sum256([]byte("agent token " + label))
	return sum[:]
}

// addToken stores a token of member in hh, through the application role,
// created at created and lasting a week.
func (d tenancyDB) addToken(t *testing.T, hh, member uuid.UUID, hash []byte, created time.Time) store.NewAgentToken {
	t.Helper()
	tok := store.NewAgentToken{
		ID: newID(), MemberID: member, TokenHash: hash, Name: "Kitchen assistant", Access: store.AgentAccessRead,
		Tools: []string{"get_now", "list_tasks"}, CreatedAt: created, ExpiresAt: created.Add(7 * 24 * time.Hour),
	}
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		return NewAgentTokenRepository().Create(ctx, tok)
	}))
	return tok
}

// byHash looks a token up as the agent endpoint does: an identity
// transaction presenting presented, asking for asked.
func (d tenancyDB) byHash(t *testing.T, presented, asked []byte) (store.AgentTokenGrant, error) {
	t.Helper()
	var g store.AgentTokenGrant
	err := d.inIdentityPresenting(t, lookup.WithAgentToken(t.Context(), presented), func(ctx context.Context) error {
		var err error
		g, err = NewAgentTokenRepository().GetByHash(ctx, asked)
		return err
	})
	return g, err
}

func TestAgentTokenRepository(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "owner@example.com")
	tokens := NewAgentTokenRepository()

	first := d.addToken(t, hh, member, tokenHash("first"), at)
	second := d.addToken(t, hh, member, tokenHash("second"), at.Add(time.Minute))

	// The hash finds its token, with whose it is and what it gives.
	g, err := d.byHash(t, tokenHash("first"), tokenHash("first"))
	require.NoError(t, err)
	assert.Equal(t, store.AgentTokenGrant{
		ID: first.ID, HouseholdID: hh, MemberID: member, Access: store.AgentAccessRead,
		Tools: []string{"get_now", "list_tasks"}, ExpiresAt: first.ExpiresAt,
	}, normalise(g))
	_, err = d.byHash(t, tokenHash("nope"), tokenHash("nope"))
	require.ErrorIs(t, err, store.ErrNotFound)
	_, err = d.byHash(t, tokenHash("second"), tokenHash("first"))
	require.ErrorIs(t, err, store.ErrNotFound, "only the token presented is visible")

	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		require.NoError(t, tokens.LockOwner(ctx, member))
		require.ErrorIs(t, tokens.LockOwner(ctx, newID()), store.ErrNotFound)

		n, err := tokens.CountActive(ctx, member, at.Add(time.Hour))
		require.NoError(t, err)
		assert.Equal(t, 2, n)
		n, err = tokens.CountActive(ctx, member, first.ExpiresAt)
		require.NoError(t, err)
		assert.Equal(t, 1, n, "a token is expired at its expiry instant")

		list, err := tokens.List(ctx, member, at.Add(time.Hour), at, 100)
		require.NoError(t, err)
		require.Len(t, list, 2)
		assert.Equal(t, second.ID, list[0].ID, "the newest first")
		assert.Equal(t, "Kitchen assistant", list[0].Name)

		got, err := tokens.Get(ctx, member, first.ID)
		require.NoError(t, err)
		assert.Nil(t, got.RevokedAt)
		_, err = tokens.Get(ctx, newID(), first.ID)
		require.ErrorIs(t, err, store.ErrNotFound, "another member's token is not found")

		// Revoking marks it once.
		revoked, err := tokens.Revoke(ctx, member, first.ID, at.Add(time.Hour))
		require.NoError(t, err)
		assert.True(t, revoked)
		revoked, err = tokens.Revoke(ctx, member, first.ID, at.Add(2*time.Hour))
		require.NoError(t, err)
		assert.False(t, revoked)
		revoked, err = tokens.Revoke(ctx, newID(), second.ID, at.Add(time.Hour))
		require.NoError(t, err)
		assert.False(t, revoked, "not another member's token")
		n, err = tokens.CountActive(ctx, member, at.Add(time.Hour))
		require.NoError(t, err)
		assert.Equal(t, 1, n)

		// Touch writes the last use only when the one recorded is older.
		require.NoError(t, tokens.Touch(ctx, second.ID, at.Add(time.Hour), at))
		require.NoError(t, tokens.Touch(ctx, second.ID, at.Add(90*time.Minute), at.Add(30*time.Minute)))
		got, err = tokens.Get(ctx, member, second.ID)
		require.NoError(t, err)
		require.NotNil(t, got.LastUsedAt)
		assert.Equal(t, at.Add(time.Hour), got.LastUsedAt.UTC(), "a use within the hour is not written again")
		require.NoError(t, tokens.Touch(ctx, second.ID, at.Add(3*time.Hour), at.Add(2*time.Hour)))
		got, err = tokens.Get(ctx, member, second.ID)
		require.NoError(t, err)
		assert.Equal(t, at.Add(3*time.Hour), got.LastUsedAt.UTC())
		return nil
	}))
	var revokedAt time.Time
	var revokedBy uuid.UUID
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT revoked_at, revoked_by FROM agent_tokens WHERE id = $1`, first.ID).Scan(&revokedAt, &revokedBy))
	assert.Equal(t, at.Add(time.Hour), revokedAt.UTC(), "revoked once, at the first time")
	assert.Equal(t, member, revokedBy)

	// The hash still finds a revoked token: the service refuses it.
	g, err = d.byHash(t, tokenHash("first"), tokenHash("first"))
	require.NoError(t, err)
	require.NotNil(t, g.RevokedAt)
}

func normalise(g store.AgentTokenGrant) store.AgentTokenGrant {
	g.ExpiresAt = g.ExpiresAt.UTC()
	return g
}

// The list keeps a token that stopped working for as long as asked: one
// revoked or expired at or after listedSince is listed, an older one is not.
func TestTheListOfTokensDropsLongEndedOnes(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "owner@example.com")
	active := d.addToken(t, hh, member, tokenHash("active"), at.Add(30*24*time.Hour))
	expired := d.addToken(t, hh, member, tokenHash("expired"), at) // expires at + 7 days
	revoked := d.addToken(t, hh, member, tokenHash("revoked"), at.Add(20*24*time.Hour))
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		_, err := NewAgentTokenRepository().Revoke(ctx, member, revoked.ID, at.Add(21*24*time.Hour))
		return err
	}))
	listed := func(since time.Time) []uuid.UUID {
		t.Helper()
		var ids []uuid.UUID
		require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
			list, err := NewAgentTokenRepository().List(ctx, member, since, since, 100)
			for _, tok := range list {
				ids = append(ids, tok.ID)
			}
			return err
		}))
		return ids
	}
	assert.Equal(t, []uuid.UUID{active.ID, revoked.ID, expired.ID}, listed(at.Add(7*24*time.Hour)), "ended at the instant: still listed")
	assert.Equal(t, []uuid.UUID{active.ID, revoked.ID}, listed(at.Add(7*24*time.Hour+time.Second)))
	assert.Equal(t, []uuid.UUID{active.ID}, listed(at.Add(21*24*time.Hour+time.Second)), "a revoked token ends when it is revoked, whatever its expiry")
}

// The list shows the tokens that work first, the newest first, then the
// ended ones, the most recently ended first, and at most as many as asked;
// the count of recent creations includes revoked tokens.
func TestTheListOfTokensIsOrderedAndBounded(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "owner@example.com")
	now := at.Add(10 * 24 * time.Hour)
	// Created first, ended last: an old token revoked just now.
	oldRevoked := d.addTokenLasting(t, hh, member, tokenHash("old revoked"), at, 30*24*time.Hour)
	// Still working, created on days 2 and 3.
	older := d.addTokenLasting(t, hh, member, tokenHash("older"), at.Add(24*time.Hour), 30*24*time.Hour)
	newer := d.addTokenLasting(t, hh, member, tokenHash("newer"), at.Add(2*24*time.Hour), 30*24*time.Hour)
	// Created last, ended on day 8: expired.
	expired := d.addTokenLasting(t, hh, member, tokenHash("expired"), at.Add(7*24*time.Hour), 24*time.Hour)
	tokens := NewAgentTokenRepository()
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		_, err := tokens.Revoke(ctx, member, oldRevoked.ID, now.Add(-time.Hour))
		return err
	}))
	listed := func(limit int) []uuid.UUID {
		t.Helper()
		var ids []uuid.UUID
		require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
			list, err := tokens.List(ctx, member, now, now.Add(-30*24*time.Hour), limit)
			for _, tok := range list {
				ids = append(ids, tok.ID)
			}
			return err
		}))
		return ids
	}
	assert.Equal(t, []uuid.UUID{newer.ID, older.ID, oldRevoked.ID, expired.ID}, listed(100))
	assert.Equal(t, []uuid.UUID{newer.ID, older.ID, oldRevoked.ID}, listed(3), "the ended ones are cut first")
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		n, err := tokens.CountCreatedSince(ctx, member, at)
		require.NoError(t, err)
		assert.Equal(t, 4, n, "revoked and expired ones count")
		n, err = tokens.CountCreatedSince(ctx, member, at.Add(24*time.Hour+time.Second))
		require.NoError(t, err)
		assert.Equal(t, 2, n, "from the instant asked")
		return nil
	}))
}

// addTokenLasting is addToken with the lifetime given.
func (d tenancyDB) addTokenLasting(t *testing.T, hh, member uuid.UUID, hash []byte, created time.Time, lifetime time.Duration) store.NewAgentToken {
	t.Helper()
	tok := store.NewAgentToken{
		ID: newID(), MemberID: member, TokenHash: hash, Name: "t", Access: store.AgentAccessRead,
		Tools: []string{"get_now"}, CreatedAt: created, ExpiresAt: created.Add(lifetime),
	}
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		return NewAgentTokenRepository().Create(ctx, tok)
	}))
	return tok
}

// Two creations for one member take turns on the member's row: counted
// under the lock, the cap holds whatever the interleaving.
func TestTheTokenCapHoldsUnderConcurrency(t *testing.T) {
	d := newTenancyDB(t)
	hh, member := d.household(t, "owner@example.com")
	const limit, tries = 3, 8
	var wg sync.WaitGroup
	created := make(chan bool, tries)
	for i := range tries {
		wg.Go(func() {
			err := d.inHousehold(t, hh, func(ctx context.Context) error {
				tokens := NewAgentTokenRepository()
				if err := tokens.LockOwner(ctx, member); err != nil {
					return err
				}
				n, err := tokens.CountActive(ctx, member, at)
				if err != nil {
					return err
				}
				if n >= limit {
					created <- false
					return nil
				}
				created <- true
				return tokens.Create(ctx, store.NewAgentToken{
					ID: newID(), MemberID: member, TokenHash: tokenHash(string(rune('a' + i))), Name: "t", Access: store.AgentAccessRead,
					Tools: []string{"get_now"}, CreatedAt: at, ExpiresAt: at.Add(time.Hour),
				})
			})
			assert.NoError(t, err)
		})
	}
	wg.Wait()
	close(created)
	n := 0
	for ok := range created {
		if ok {
			n++
		}
	}
	assert.Equal(t, limit, n)
	assert.Equal(t, limit, count(t, t.Context(), d.superuser, `SELECT count(*) FROM agent_tokens`))
}

// A household transaction sees its own tokens only; nothing without a
// setting; an identity transaction only the token whose hash it presents.
func TestTokensStayInTheirHousehold(t *testing.T) {
	d := newTenancyDB(t)
	a, ada := d.household(t, "ada@example.com")
	b, bob := d.household(t, "bob@example.com")
	adas := d.addToken(t, a, ada, tokenHash("ada"), at)
	d.addToken(t, b, bob, tokenHash("bob"), at)
	ctx := t.Context()

	require.NoError(t, d.inHousehold(t, b, func(ctx context.Context) error {
		tokens := NewAgentTokenRepository()
		_, err := tokens.Get(ctx, ada, adas.ID)
		require.ErrorIs(t, err, store.ErrNotFound)
		list, err := tokens.List(ctx, ada, at, at, 100)
		require.NoError(t, err)
		assert.Empty(t, list)
		revoked, err := tokens.Revoke(ctx, ada, adas.ID, at)
		require.NoError(t, err)
		assert.False(t, revoked)
		require.ErrorIs(t, tokens.LockOwner(ctx, ada), store.ErrNotFound)
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(*) FROM agent_tokens`))
		return nil
	}))
	// A token for another household's member cannot be written.
	err := d.inHousehold(t, b, func(ctx context.Context) error {
		return NewAgentTokenRepository().Create(ctx, store.NewAgentToken{
			ID: newID(), MemberID: ada, TokenHash: tokenHash("cross"), Name: "x", Access: store.AgentAccessRead,
			Tools: []string{"get_now"}, CreatedAt: at, ExpiresAt: at.Add(time.Hour),
		})
	})
	assert.Equal(t, "23503", pgCode(err))
	assert.Zero(t, count(t, ctx, d.app, `SELECT count(*) FROM agent_tokens`), "no setting, no row")
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		tx, err := identityTx(ctx)
		require.NoError(t, err)
		assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM agent_tokens`), "an identity transaction presenting nothing sees nothing")
		return nil
	}))
	require.NoError(t, d.inIdentityPresenting(t, lookup.WithAgentToken(ctx, tokenHash("ada")), func(ctx context.Context) error {
		tx, err := identityTx(ctx)
		require.NoError(t, err)
		assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(*) FROM agent_tokens`))
		_, err = tx.Exec(ctx, `UPDATE agent_tokens SET revoked_at = now(), revoked_by = member_id`)
		require.NoError(t, err)
		assert.Zero(t, count(t, ctx, d.superuser, `SELECT count(*) FROM agent_tokens WHERE revoked_at IS NOT NULL`), "it cannot change the token it reads")
		return nil
	}))
}

func TestAgentTokenTableRules(t *testing.T) {
	d := newTenancyDB(t)
	ctx := t.Context()
	hh, member := d.household(t, "a@example.com")
	assert.Equal(t, 1, count(t, ctx, d.superuser, `SELECT count(*) FROM pg_class
		WHERE oid = 'agent_tokens'::regclass AND relrowsecurity AND relforcerowsecurity`))
	insert := `INSERT INTO agent_tokens (id, household_id, member_id, token_hash, name, access, tools, created_at, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`
	for name, args := range map[string][]any{
		"a short hash":                   {newID(), hh, member, []byte("short"), "t", "read", []string{"get_now"}, at, at.Add(time.Hour)},
		"an empty name":                  {newID(), hh, member, tokenHash("1"), "", "read", []string{"get_now"}, at, at.Add(time.Hour)},
		"a long name":                    {newID(), hh, member, tokenHash("2"), strings.Repeat("a", 61), "read", []string{"get_now"}, at, at.Add(time.Hour)},
		"another access":                 {newID(), hh, member, tokenHash("3"), "t", "admin", []string{"get_now"}, at, at.Add(time.Hour)},
		"no tools":                       {newID(), hh, member, tokenHash("4"), "t", "read", []string{}, at, at.Add(time.Hour)},
		"an end before":                  {newID(), hh, member, tokenHash("5"), "t", "read", []string{"get_now"}, at, at},
		"an infinite lifetime":           {newID(), hh, member, tokenHash("6"), "t", "read", []string{"get_now"}, at, "infinity"},
		"over 365 days":                  {newID(), hh, member, tokenHash("7"), "t", "read", []string{"get_now"}, at, at.Add(365*24*time.Hour + time.Second)},
		"a NULL tool":                    {newID(), hh, member, tokenHash("8"), "t", "read", "{get_now,NULL}", at, at.Add(time.Hour)},
		"tools in two dims":              {newID(), hh, member, tokenHash("9"), "t", "read", "{{get_now},{get_me}}", at, at.Add(time.Hour)},
		"an empty tool name":             {newID(), hh, member, tokenHash("10"), "t", "read", []string{"get_now", ""}, at, at.Add(time.Hour)},
		"a long tool name":               {newID(), hh, member, tokenHash("11"), "t", "read", []string{strings.Repeat("a", 65)}, at, at.Add(time.Hour)},
		"a tool name, spelled otherwise": {newID(), hh, member, tokenHash("12"), "t", "read", []string{"Get-Now"}, at, at.Add(time.Hour)},
		"a comma in a tool":              {newID(), hh, member, tokenHash("13"), "t", "read", []string{"get_now,get_me"}, at, at.Add(time.Hour)},
	} {
		_, err := d.superuser.Exec(ctx, insert, args...)
		assert.Equal(t, "23514", pgCode(err), name)
	}
	tok := d.addToken(t, hh, member, tokenHash("same"), at)
	other, otherMember := d.household(t, "b@example.com")
	_, err := d.superuser.Exec(ctx, insert, newID(), other, otherMember, tokenHash("same"), "t", "read", []string{"get_now"}, at, at.Add(time.Hour))
	assert.Equal(t, codeUniqueViolation, pgCode(err), "a token hash is unique across the deployment")
	_, err = d.superuser.Exec(ctx, insert, newID(), other, member, tokenHash("pair"), "t", "read", []string{"get_now"}, at, at.Add(time.Hour))
	assert.Equal(t, "23503", pgCode(err), "a member of another household")
	_, err = d.superuser.Exec(ctx, `UPDATE agent_tokens SET revoked_by = $2 WHERE id = $1`, tok.ID, member)
	assert.Equal(t, "23514", pgCode(err), "revoked by someone, but not revoked")
	_, err = d.superuser.Exec(ctx, insert, newID(), hh, member, tokenHash("longest"), "t", "read", []string{strings.Repeat("a", 64)}, at, at.Add(365*24*time.Hour))
	require.NoError(t, err, "a 64-character tool name and a 365-day lifetime are allowed")
	for name, value := range map[string]string{
		"more than 200":     `array_fill('x'::text, ARRAY[201])`,
		"a NULL":            `'{get_now,NULL}'`,
		"two dimensions":    `'{{get_now},{get_me}}'`,
		"an empty name":     `'{""}'`,
		"another spelling":  `'{GET_NOW}'`,
		"a comma in a name": `'{"get_now,get_me"}'`,
	} {
		_, err = d.superuser.Exec(ctx, `UPDATE households SET agent_disabled_tools = `+value+` WHERE id = $1`, hh)
		assert.Equal(t, "23514", pgCode(err), "switched-off tools: "+name)
	}
	_, err = d.superuser.Exec(ctx, `UPDATE households SET agent_settings_version = -1 WHERE id = $1`, hh)
	assert.Equal(t, "23514", pgCode(err), "the version is never negative")

	// The application role changes only the last use and the revocation:
	// never the hash, the scope, the lifetime; and never deletes a token.
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		for _, sql := range []string{
			`UPDATE agent_tokens SET expires_at = expires_at + interval '1 year'`,
			`UPDATE agent_tokens SET tools = '{create_task}'`,
			`UPDATE agent_tokens SET access = 'read_write'`,
			`UPDATE agent_tokens SET token_hash = token_hash`,
			`UPDATE agent_tokens SET member_id = member_id`,
			`DELETE FROM agent_tokens`,
			`TRUNCATE agent_tokens`,
			`UPDATE households SET created_at = now()`,
		} {
			_, err := tx.Exec(ctx, "SAVEPOINT s")
			require.NoError(t, err)
			_, err = tx.Exec(ctx, sql)
			assert.Equal(t, insufficientPrivilege, pgCode(err), sql)
			_, err = tx.Exec(ctx, "ROLLBACK TO SAVEPOINT s")
			require.NoError(t, err)
		}
		return nil
	}))

	// A revocation is final: neither the application role nor the
	// migrations' role can clear it, move it, or change who revoked it.
	third := d.addMember(t, hh, "Lou", "violet")
	_, err = d.superuser.Exec(ctx, `UPDATE agent_tokens SET revoked_at = $2, revoked_by = member_id WHERE id = $1`, tok.ID, at.Add(time.Minute))
	require.NoError(t, err)
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		for _, sql := range []string{
			`UPDATE agent_tokens SET revoked_at = NULL, revoked_by = NULL`,
			`UPDATE agent_tokens SET revoked_at = revoked_at + interval '1 hour'`,
			`UPDATE agent_tokens SET revoked_by = '` + third.String() + `'`,
			`UPDATE agent_tokens SET revoked_by = NULL, revoked_at = now()`,
		} {
			_, err := tx.Exec(ctx, "SAVEPOINT s")
			require.NoError(t, err)
			_, err = tx.Exec(ctx, sql)
			assert.Equal(t, "23514", pgCode(err), sql)
			_, err = tx.Exec(ctx, "ROLLBACK TO SAVEPOINT s")
			require.NoError(t, err)
		}
		return nil
	}))
	_, err = d.superuser.Exec(ctx, `UPDATE agent_tokens SET revoked_at = NULL, revoked_by = NULL WHERE id = $1`, tok.ID)
	assert.Equal(t, "23514", pgCode(err), "a trigger raising check_violation, so not even a superuser can undo it")
	_, err = d.superuser.Exec(ctx, `UPDATE agent_tokens SET revoked_by = $2 WHERE id = $1`, tok.ID, third)
	assert.Equal(t, "23514", pgCode(err), "who revoked it: the same trigger, so not even a superuser can change it")

	// Removing the member, as the app does (the application role, in a
	// household transaction), ends their tokens; the household's other
	// tokens keep who revoked them only while that member exists.
	second := d.addMember(t, hh, "Kim", "lime")
	kims := d.addToken(t, hh, second, tokenHash("kim"), at)
	byKim := d.addToken(t, hh, member, tokenHash("revoked by kim"), at)
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		// Revoked by Kim, both columns set together, once.
		_, err = tx.Exec(ctx, `UPDATE agent_tokens SET revoked_at = $3, revoked_by = $2 WHERE id = $1`, byKim.ID, second, at.Add(time.Minute))
		require.NoError(t, err)
		return NewMemberRepository().Delete(ctx, second, member, at.Add(time.Hour))
	}))
	assert.Equal(t, 1, count(t, ctx, d.superuser, `SELECT count(*) FROM agent_tokens WHERE id = $1 AND owner_removed AND revoked_at = $2 AND revoked_by = $3`, kims.ID, at.Add(time.Hour), member))
	assert.Equal(t, 1, count(t, ctx, d.superuser, `SELECT count(*) FROM agent_tokens WHERE id = $1 AND revoked_by IS NULL AND revoked_at IS NOT NULL`, byKim.ID),
		"removal still clears who revoked it")
	assert.Equal(t, 1, count(t, ctx, d.superuser, `SELECT count(*) FROM agent_tokens WHERE id = $1 AND revoked_by = $2`, tok.ID, member))
}

func TestTheHouseholdsLimitsOnAgents(t *testing.T) {
	d := newTenancyDB(t)
	hh, _ := d.household(t, "a@example.com")
	other, _ := d.household(t, "b@example.com")
	households := NewHouseholdRepository()
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		st, err := households.GetAgentSettings(ctx)
		require.NoError(t, err)
		assert.Equal(t, store.AgentSettings{Enabled: true, DisabledTools: []string{}}, st, "on, nothing switched off, by default")

		off := false
		st, changed, err := households.UpdateAgentSettings(ctx, store.AgentSettingsChange{Enabled: &off})
		require.NoError(t, err)
		assert.True(t, changed)
		assert.Equal(t, store.AgentSettings{Enabled: false, DisabledTools: []string{}, Version: 1}, st)

		st, changed, err = households.UpdateAgentSettings(ctx, store.AgentSettingsChange{SwitchOff: []string{"delete_task", "create_room"}})
		require.NoError(t, err)
		assert.True(t, changed)
		assert.Equal(t, store.AgentSettings{Enabled: false, DisabledTools: []string{"create_room", "delete_task"}, Version: 2}, st,
			"a change keeps what it leaves out")

		st, changed, err = households.UpdateAgentSettings(ctx, store.AgentSettingsChange{SwitchOff: []string{"get_now"}, SwitchOn: []string{"delete_task", "list_tasks"}})
		require.NoError(t, err)
		assert.True(t, changed)
		assert.Equal(t, []string{"create_room", "get_now"}, st.DisabledTools, "only the tools named change")
		assert.Equal(t, int64(3), st.Version)

		// Nothing to change: no row is written, the version stays.
		st, changed, err = households.UpdateAgentSettings(ctx, store.AgentSettingsChange{
			Enabled: &off, SwitchOff: []string{"get_now"}, SwitchOn: []string{"delete_task"},
		})
		require.NoError(t, err)
		assert.False(t, changed)
		assert.Equal(t, store.AgentSettings{Enabled: false, DisabledTools: []string{"create_room", "get_now"}, Version: 3}, st)
		st, changed, err = households.UpdateAgentSettings(ctx, store.AgentSettingsChange{})
		require.NoError(t, err)
		assert.False(t, changed, "an empty change changes nothing")
		assert.Equal(t, int64(3), st.Version)
		return nil
	}))
	require.NoError(t, d.inHousehold(t, other, func(ctx context.Context) error {
		st, err := households.GetAgentSettings(ctx)
		require.NoError(t, err)
		assert.True(t, st.Enabled, "another household's limits are its own")
		assert.Zero(t, st.Version)
		return nil
	}))
}

// Two changes at the same moment to different tools both stick: the second
// waits for the first's row and is applied to its result, not to what it
// read before.
func TestChangesToTheLimitsAtOnceDoNotUndoEachOther(t *testing.T) {
	d := newTenancyDB(t)
	hh, _ := d.household(t, "a@example.com")
	households := NewHouseholdRepository()
	firstWrote, finish := make(chan struct{}), make(chan struct{})
	first := make(chan error, 1)
	go func() {
		first <- d.inHousehold(t, hh, func(ctx context.Context) error {
			_, _, err := households.UpdateAgentSettings(ctx, store.AgentSettingsChange{SwitchOff: []string{"delete_task"}})
			close(firstWrote)
			<-finish
			return err
		})
	}()
	<-firstWrote
	second := make(chan store.AgentSettings, 1)
	secondErr := make(chan error, 1)
	go func() {
		secondErr <- d.inHousehold(t, hh, func(ctx context.Context) error {
			st, _, err := households.UpdateAgentSettings(ctx, store.AgentSettingsChange{SwitchOff: []string{"create_room"}, SwitchOn: []string{"get_now"}})
			second <- st
			return err
		})
	}()
	require.Eventually(t, func() bool { return lockWaiters(t, d) > 0 }, 5*time.Second, 5*time.Millisecond, "the second waits for the first's row")
	close(finish)
	require.NoError(t, <-first)
	require.NoError(t, <-secondErr)
	st := <-second
	assert.Equal(t, []string{"create_room", "delete_task"}, st.DisabledTools, "both tools are off")
	assert.Equal(t, int64(2), st.Version)
}
