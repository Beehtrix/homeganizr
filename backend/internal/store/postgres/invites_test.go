package postgres

import (
	"bytes"
	"context"
	"crypto/sha256"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgproto3"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/lookup"
	"github.com/homeganizr/homeganizr/backend/internal/schedule"
	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

func inviteProof(label string) []byte {
	proof := sha256.Sum256([]byte("invite " + label))
	return proof[:]
}

func inviteHash(label string) []byte {
	sum := sha256.Sum256(inviteProof(label))
	return sum[:]
}

// addInvite stores an invite of hh for email, through the application role,
// lasting a week from at.
func (d tenancyDB) addInvite(t *testing.T, hh uuid.UUID, email string, hash []byte) store.Invite {
	t.Helper()
	var inv store.Invite
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		var err error
		inv, err = NewInviteRepository().Create(ctx, store.NewInvite{
			ID: newID(), TokenHash: hash, Name: "Kim", Email: email, At: at, ExpiresAt: at.Add(7 * 24 * time.Hour),
		})
		return err
	}))
	return inv
}

// findByToken looks an invite up as the join screen does: an identity
// transaction presenting presented, asking for asked.
func (d tenancyDB) findByToken(t *testing.T, presented, asked []byte) (store.Invite, error) {
	t.Helper()
	var inv store.Invite
	err := d.inIdentityPresenting(t, lookup.WithInvite(t.Context(), presented), func(ctx context.Context) error {
		var err error
		inv, err = NewInviteRepository().FindByToken(ctx, asked)
		return err
	})
	return inv, err
}

func TestInviteRepository(t *testing.T) {
	d := newTenancyDB(t)
	hh, owner := d.household(t, "owner@example.com")
	invites := NewInviteRepository()

	kim := d.addInvite(t, hh, "kim@example.com", inviteHash("kim"))
	assert.Equal(t, hh, kim.HouseholdID)
	assert.Equal(t, "Kim", kim.Name)
	assert.Equal(t, at, kim.SentAt.UTC())
	lee := d.addInvite(t, hh, "lee@example.com", inviteHash("lee"))

	// The same address twice in one household is refused.
	err := d.inHousehold(t, hh, func(ctx context.Context) error {
		_, err := invites.Create(ctx, store.NewInvite{ID: newID(), TokenHash: inviteHash("again"), Name: "K", Email: "kim@example.com", At: at, ExpiresAt: at.Add(time.Hour)})
		return err
	})
	assert.ErrorIs(t, err, store.ErrAlreadyInvited)

	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		list, err := invites.List(ctx)
		require.NoError(t, err)
		require.Len(t, list, 2)
		assert.Equal(t, []uuid.UUID{kim.ID, lee.ID}, []uuid.UUID{list[0].ID, list[1].ID}, "the oldest first")

		// Sending again replaces the token and the end.
		later := at.Add(time.Hour)
		renewed, err := invites.Renew(ctx, kim.ID, inviteHash("kim2"), later, later.Add(time.Hour))
		require.NoError(t, err)
		assert.Equal(t, later, renewed.SentAt.UTC())
		assert.Equal(t, later.Add(time.Hour), renewed.ExpiresAt.UTC())
		assert.Equal(t, at, renewed.CreatedAt.UTC())

		_, err = invites.Get(ctx, newID())
		assert.ErrorIs(t, err, store.ErrNotFound)
		_, err = invites.Renew(ctx, newID(), inviteHash("x"), later, later.Add(time.Hour))
		assert.ErrorIs(t, err, store.ErrNotFound)
		assert.ErrorIs(t, invites.Delete(ctx, newID(), owner, at), store.ErrNotFound)
		require.NoError(t, invites.Delete(ctx, lee.ID, owner, at))
		assert.ErrorIs(t, invites.Delete(ctx, lee.ID, owner, at), store.ErrNotFound)
		return nil
	}))

	// The old token finds nothing any more; the new one finds the invite.
	_, err = d.findByToken(t, inviteHash("kim"), inviteHash("kim"))
	assert.ErrorIs(t, err, store.ErrNotFound)
	found, err := d.findByToken(t, inviteHash("kim2"), inviteHash("kim2"))
	require.NoError(t, err)
	assert.Equal(t, kim.ID, found.ID)
	assert.Equal(t, "kim@example.com", found.Email)
}

// Headcount counts the household's members and invites, expired ones
// included, and nothing of another household.
func TestTheHeadcount(t *testing.T) {
	d := newTenancyDB(t)
	hh, _ := d.household(t, "owner@example.com")
	other, _ := d.household(t, "other@example.com")
	d.addInvite(t, other, "lee@example.com", inviteHash("other lee"))
	headcount := func(email string) store.Headcount {
		t.Helper()
		var c store.Headcount
		require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
			var err error
			c, err = NewInviteRepository().Headcount(ctx, email)
			return err
		}))
		return c
	}

	assert.Equal(t, store.Headcount{People: 1}, headcount("lee@example.com"), "the owner alone")
	d.addInvite(t, hh, "kim@example.com", inviteHash("kim"))
	_, err := d.superuser.Exec(t.Context(), `INSERT INTO invites (id, household_id, token_hash, email, name, created_at, sent_at, expires_at)
		VALUES ($1, $2, $3, 'old@example.com', 'Old', $4, $4, $5)`, newID(), hh, inviteHash("old"), at.Add(-30*24*time.Hour), at.Add(-23*24*time.Hour))
	require.NoError(t, err)
	assert.Equal(t, store.Headcount{People: 3}, headcount("lee@example.com"), "an expired invite still counts")
	assert.Equal(t, store.Headcount{People: 3, Invited: true}, headcount("kim@example.com"))
	assert.Equal(t, store.Headcount{People: 3, Invited: true}, headcount("old@example.com"))

	_, err = NewInviteRepository().Headcount(t.Context(), "kim@example.com")
	require.ErrorIs(t, err, ErrNoTransaction)
	err = d.inIdentity(t, func(ctx context.Context) error {
		_, err := NewInviteRepository().Headcount(ctx, "kim@example.com")
		return err
	})
	assert.ErrorIs(t, err, ErrNotHouseholdTransaction)
}

func TestAnInviteIsClaimedOnceWhileItLasts(t *testing.T) {
	d := newTenancyDB(t)
	hh, _ := d.household(t, "owner@example.com")
	other, _ := d.household(t, "other@example.com")
	invites := NewInviteRepository()
	inv := d.addInvite(t, hh, "kim@example.com", inviteHash("kim"))
	claim := func(household uuid.UUID, proof []byte) error {
		return NewTransactor(d.app).DoInviteRedemption(tenant.With(t.Context(), household), func(ctx context.Context) error {
			return invites.Claim(ctx, inv.ID, proof)
		})
	}
	setExpiry := func(offsetSeconds int) {
		t.Helper()
		_, err := d.superuser.Exec(t.Context(), `UPDATE invites SET created_at = clock_timestamp() - interval '1 day',
			sent_at = clock_timestamp() - interval '1 day',
			expires_at = clock_timestamp() + make_interval(secs => $2) WHERE id = $1`, inv.ID, offsetSeconds)
		require.NoError(t, err)
	}
	setExpiry(-1)
	assert.ErrorIs(t, claim(hh, inviteProof("kim")), store.ErrNotFound, "the database clock says it ran out")
	setExpiry(3600)

	assert.ErrorIs(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		return invites.Claim(ctx, inv.ID, inviteProof("kim"))
	}), ErrNotInviteRedemption)
	assert.ErrorIs(t, claim(hh, inviteProof("other")), store.ErrNotFound, "the wrong proof leaves the invite live")
	assert.ErrorIs(t, claim(hh, inviteHash("kim")), store.ErrNotFound, "the stored digest cannot serve as link proof")
	assert.ErrorIs(t, claim(other, inviteProof("kim")), store.ErrNotFound, "another household's")
	require.NoError(t, claim(hh, inviteProof("kim")))
	assert.ErrorIs(t, claim(hh, inviteProof("kim")), store.ErrNotFound, "used up")
	assert.Zero(t, count(t, t.Context(), d.superuser, `SELECT count(*) FROM invites`))
}

// Invites are household data, and the token lookup is an identity question:
// no transaction can list invites or their addresses across households.
func TestInvitesStayInTheirHousehold(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	b, ownerB := d.household(t, "b@example.com")
	invA := d.addInvite(t, a, "kim@example.com", inviteHash("a"))
	d.addInvite(t, b, "kim@example.com", inviteHash("b"))
	ctx := t.Context()
	invites := NewInviteRepository()

	require.NoError(t, d.inHousehold(t, b, func(ctx context.Context) error {
		list, err := invites.List(ctx)
		require.NoError(t, err)
		require.Len(t, list, 1, "only its own, the same address in another household included")
		assert.NotEqual(t, invA.ID, list[0].ID)
		_, err = invites.Get(ctx, invA.ID)
		assert.ErrorIs(t, err, store.ErrNotFound)
		assert.ErrorIs(t, invites.Delete(ctx, invA.ID, ownerB, at), store.ErrNotFound)
		_, err = invites.Renew(ctx, invA.ID, inviteHash("stolen"), at, at.Add(time.Hour))
		assert.ErrorIs(t, err, store.ErrNotFound)
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(*) FROM invites`))
		// Writing a row for another household is refused by the policy (in
		// a savepoint, so the transaction goes on).
		_, err = tx.Exec(ctx, "SAVEPOINT s")
		require.NoError(t, err)
		defer func() { _, _ = tx.Exec(ctx, "ROLLBACK TO SAVEPOINT s") }()
		_, err = tx.Exec(ctx, `INSERT INTO invites (id, household_id, token_hash, email, name, created_at, sent_at, expires_at)
			VALUES ($1, $2, $3, 'x@example.com', 'X', now(), now(), now() + interval '1 day')`, newID(), a, inviteHash("x"))
		assert.Equal(t, insufficientPrivilege, pgCode(err))
		return nil
	}))
	// A household transaction presenting a token hash sees nothing more:
	// the lookup policy is for identity transactions only, and FindByToken
	// refuses to run there.
	require.NoError(t, NewTransactor(d.app).Do(lookup.WithInvite(tenant.With(ctx, b), inviteHash("a")), func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		_, err = tx.Exec(ctx, `SELECT set_config('app.invite_token_hash', encode($1::bytea, 'hex'), true)`, inviteHash("a"))
		require.NoError(t, err)
		assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(*) FROM invites`), "still only its own")
		_, err = invites.FindByToken(ctx, inviteHash("a"))
		assert.ErrorIs(t, err, ErrNotIdentityTransaction)
		return nil
	}))

	// Without a presented hash, an identity transaction sees no invite;
	// presenting one, it sees that one and only it.
	require.NoError(t, d.inIdentity(t, func(ctx context.Context) error {
		tx, err := identityTx(ctx)
		require.NoError(t, err)
		assert.Zero(t, count(t, ctx, tx, `SELECT count(*) FROM invites`))
		return nil
	}))
	require.NoError(t, d.inIdentityPresenting(t, lookup.WithInvite(ctx, inviteHash("a")), func(ctx context.Context) error {
		tx, err := identityTx(ctx)
		require.NoError(t, err)
		assert.Equal(t, 1, count(t, ctx, tx, `SELECT count(*) FROM invites`))
		var canDelete, claimed bool
		require.NoError(t, tx.QueryRow(ctx, `SELECT has_table_privilege('public.invites', 'DELETE'),
			public.claim_invite($1, $2, $3)`, a, invA.ID, inviteProof("a")).Scan(&canDelete, &claimed))
		assert.False(t, canDelete, "only the checked claim may physically delete an invite")
		assert.False(t, claimed, "presenting the link still requires a household transaction to claim it")
		_, err = tx.Exec(ctx, `UPDATE invites SET expires_at = now() + interval '1 year'`)
		require.NoError(t, err)
		return nil
	}))
	assert.Equal(t, 2, count(t, ctx, d.superuser, `SELECT count(*) FROM invites`), "an identity transaction cannot write invites")
	_, err := d.findByToken(t, inviteHash("a"), inviteHash("b"))
	assert.ErrorIs(t, err, store.ErrNotFound, "asking for another hash than the one presented finds nothing")
	_, err = d.findByToken(t, nil, inviteHash("a"))
	assert.ErrorIs(t, err, store.ErrNotFound)

	_, err = invites.List(ctx)
	assert.ErrorIs(t, err, ErrNoTransaction)
	err = d.inIdentity(t, func(ctx context.Context) error { _, err := invites.List(ctx); return err })
	assert.ErrorIs(t, err, ErrNotHouseholdTransaction)
}

func TestInviteTableRules(t *testing.T) {
	d := newTenancyDB(t)
	ctx := t.Context()
	hh, _ := d.household(t, "a@example.com")
	assert.Equal(t, 1, count(t, ctx, d.superuser, `SELECT count(*) FROM pg_class
		WHERE oid = 'invites'::regclass AND relrowsecurity AND relforcerowsecurity`))
	insert := `INSERT INTO invites (id, household_id, token_hash, email, name, created_at, sent_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $6, $7)`
	for name, args := range map[string][]any{
		"an email with capitals": {newID(), hh, inviteHash("1"), "Kim@example.com", "Kim", at, at.Add(time.Hour)},
		"an email with spaces":   {newID(), hh, inviteHash("2"), " kim@example.com", "Kim", at, at.Add(time.Hour)},
		"an empty name":          {newID(), hh, inviteHash("3"), "kim@example.com", "", at, at.Add(time.Hour)},
		"a short hash":           {newID(), hh, []byte("short"), "kim@example.com", "Kim", at, at.Add(time.Hour)},
		"an end before sending":  {newID(), hh, inviteHash("4"), "kim@example.com", "Kim", at, at},
	} {
		_, err := d.superuser.Exec(ctx, insert, args...)
		assert.Equal(t, "23514", pgCode(err), name)
	}
	_, err := d.superuser.Exec(ctx, `INSERT INTO invites (id, household_id, token_hash, email, name, created_at, sent_at, expires_at)
		VALUES ($1, $2, $3, 'kim@example.com', 'Kim', $4, $5, $6)`, newID(), hh, inviteHash("5"), at, at.Add(-time.Second), at.Add(time.Hour))
	assert.Equal(t, "23514", pgCode(err), "sent before it was created")
	d.addInvite(t, hh, "kim@example.com", inviteHash("same"))
	other, _ := d.household(t, "b@example.com")
	_, err = d.superuser.Exec(ctx, insert, newID(), other, inviteHash("same"), "lee@example.com", "Lee", at, at.Add(time.Hour))
	assert.Equal(t, codeUniqueViolation, pgCode(err), "a token hash is unique across the deployment")

	// The application role changes only what sending again changes.
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		for _, sql := range []string{
			`UPDATE invites SET name = 'Other'`,
			`UPDATE invites SET email = 'other@example.com'`,
			`UPDATE invites SET household_id = household_id`,
			`TRUNCATE invites`,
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
	_, err = d.app.Exec(ctx, `ALTER TABLE invites NO FORCE ROW LEVEL SECURITY`)
	assert.Equal(t, insufficientPrivilege, pgCode(err))

	// A household's removal takes its invites with it.
	_, err = d.superuser.Exec(ctx, `DELETE FROM households WHERE id = $1`, hh)
	require.NoError(t, err)
	assert.Zero(t, count(t, ctx, d.superuser, `SELECT count(*) FROM invites`))
}

func TestRemovingAMemberThroughTheRepository(t *testing.T) {
	d := newTenancyDB(t)
	hh, owner := d.household(t, "a@example.com")
	other, otherOwner := d.household(t, "b@example.com")
	kim := d.addMember(t, hh, "Kim", "lime")
	kimHash := d.session(t, hh, kim, "kim-session")
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		return NewCredentialRepository().Create(ctx, store.Credential{MemberID: kim, Email: "kim@example.com", PasswordHash: "$argon2id$x"}, at)
	}))
	assigned, occ := d.addTask(t, hh, store.TaskFields{Title: "assigned", Schedule: noDate, AssigneeID: &kim})
	_, acted := d.addTask(t, hh, store.TaskFields{Title: "done by Kim", Schedule: noDate})
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		return NewOccurrenceRepository().Close(ctx, acted.ID, store.Action{State: schedule.Done, On: tomorrow, By: &kim, At: at})
	}))
	members := NewMemberRepository()

	// Nobody removes the owner: the database refuses it a second time,
	// whatever the application asks.
	err := d.inHousehold(t, hh, func(ctx context.Context) error { return members.Delete(ctx, owner, owner, at) })
	assert.ErrorIs(t, err, store.ErrNotFound)
	assert.Equal(t, "42501", pgCode(d.inHousehold(t, hh, func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		_, err = tx.Exec(ctx, `DELETE FROM members WHERE owner`)
		return err
	})))
	assert.Equal(t, 1, count(t, t.Context(), d.superuser, `SELECT count(*) FROM members WHERE id = $1 AND deleted_at IS NULL`, owner))

	// Another household cannot remove Kim, nor see that Kim exists.
	err = d.inHousehold(t, other, func(ctx context.Context) error { return members.Delete(ctx, kim, otherOwner, at) })
	assert.ErrorIs(t, err, store.ErrNotFound)

	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		if err := NewTaskRepository().Lock(ctx); err != nil {
			return err
		}
		return members.Delete(ctx, kim, owner, at)
	}))
	assert.Equal(t, 1, count(t, t.Context(), d.superuser, `SELECT count(*) FROM credentials WHERE member_id = $1 AND retired_at = $2`, kim, at))
	assert.Zero(t, count(t, t.Context(), d.superuser, `SELECT count(*) FROM sessions WHERE token_hash = $1`, kimHash))
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		got, err := NewTaskRepository().Get(ctx, assigned.ID)
		require.NoError(t, err)
		assert.Nil(t, got.AssigneeID, "the task goes on, given to nobody")
		o, err := NewOccurrenceRepository().Get(ctx, occ.ID)
		require.NoError(t, err)
		assert.Equal(t, schedule.Open, o.State)
		done, err := NewOccurrenceRepository().Get(ctx, acted.ID)
		require.NoError(t, err)
		assert.Equal(t, schedule.Done, done.State, "the record stays")
		assert.Nil(t, done.ActedBy, "naming nobody")
		list, err := members.List(ctx)
		require.NoError(t, err)
		require.Len(t, list, 1)
		assert.Equal(t, owner, list[0].ID)
		assert.ErrorIs(t, members.Delete(ctx, kim, owner, at), store.ErrNotFound)
		return nil
	}))
	assert.Equal(t, 1, count(t, t.Context(), d.superuser, `SELECT count(*) FROM members WHERE id = $1`, otherOwner))
}

// While a member completes a task given to them, removing that member waits
// for the completion instead of deadlocking with it: the removal takes the
// task's row before the member's.
func TestRemovingAMemberWaitsForTheirCompletion(t *testing.T) {
	d := newTenancyDB(t)
	hh, owner := d.household(t, "a@example.com")
	kim := d.addMember(t, hh, "Kim", "lime")
	task, occ := d.addTask(t, hh, store.TaskFields{Title: "t", Schedule: noDate, AssigneeID: &kim})

	holding := make(chan struct{})
	finish := make(chan struct{})
	completed := make(chan error, 1)
	go func() {
		completed <- d.inHousehold(t, hh, func(ctx context.Context) error {
			if _, err := NewTaskRepository().GetForUpdate(ctx, task.ID); err != nil {
				return err
			}
			close(holding)
			<-finish
			return NewOccurrenceRepository().Close(ctx, occ.ID, store.Action{State: schedule.Done, On: tomorrow, By: &kim, At: at})
		})
	}()
	<-holding
	removed := make(chan error, 1)
	go func() {
		removed <- d.inHousehold(t, hh, func(ctx context.Context) error {
			if err := NewTaskRepository().Lock(ctx); err != nil {
				return err
			}
			return NewMemberRepository().Delete(ctx, kim, owner, at)
		})
	}()
	// Once the removal waits for the task's row, the completion goes on and
	// needs the member's row, which the removal has not taken.
	require.Eventually(t, func() bool { return lockWaiters(t, d) > 0 }, 5*time.Second, 5*time.Millisecond, "the removal waits for the task's row")
	close(finish)
	require.NoError(t, <-completed)
	require.NoError(t, <-removed)
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		o, err := NewOccurrenceRepository().Get(ctx, occ.ID)
		require.NoError(t, err)
		assert.Equal(t, schedule.Done, o.State)
		assert.Nil(t, o.ActedBy)
		return nil
	}))
}

// lockWaiters counts the connections waiting for a lock.
func lockWaiters(t *testing.T, d tenancyDB) int {
	t.Helper()
	return count(t, t.Context(), d.superuser, `SELECT count(*) FROM pg_stat_activity
		WHERE datname = current_database() AND wait_event_type = 'Lock'`)
}

// Hold waits for a removal under way and then finds no member; a removal
// that starts while a member is held waits until the holder is done.
func TestHoldingAMember(t *testing.T) {
	d := newTenancyDB(t)
	hh, owner := d.household(t, "a@example.com")
	other, _ := d.household(t, "b@example.com")
	members := NewMemberRepository()
	hold := func(hh, id uuid.UUID) error {
		return d.inHousehold(t, hh, func(ctx context.Context) error { return members.Hold(ctx, id) })
	}
	remove := func(id uuid.UUID, held func()) error {
		return d.inHousehold(t, hh, func(ctx context.Context) error {
			if err := NewTaskRepository().Lock(ctx); err != nil {
				return err
			}
			if err := members.Delete(ctx, id, owner, at); err != nil {
				return err
			}
			held()
			return nil
		})
	}

	kim := d.addMember(t, hh, "Kim", "lime")
	require.NoError(t, hold(hh, kim))
	assert.ErrorIs(t, hold(other, kim), store.ErrNotFound, "another household's member looks unknown")
	assert.ErrorIs(t, hold(hh, uuid.New()), store.ErrNotFound)

	t.Run("a removal under way is waited for", func(t *testing.T) {
		deleted, commit := make(chan struct{}), make(chan struct{})
		removed := make(chan error, 1)
		go func() { removed <- remove(kim, func() { close(deleted); <-commit }) }()
		<-deleted
		held := make(chan error, 1)
		go func() { held <- hold(hh, kim) }()
		require.Eventually(t, func() bool { return lockWaiters(t, d) > 0 }, 5*time.Second, 5*time.Millisecond)
		close(commit)
		require.NoError(t, <-removed)
		assert.ErrorIs(t, <-held, store.ErrNotFound)
	})

	t.Run("a held member's removal waits", func(t *testing.T) {
		lea := d.addMember(t, hh, "Lea", "sky")
		holding, release := make(chan struct{}), make(chan struct{})
		held := make(chan error, 1)
		go func() {
			held <- d.inHousehold(t, hh, func(ctx context.Context) error {
				if err := members.Hold(ctx, lea); err != nil {
					return err
				}
				close(holding)
				<-release
				return nil
			})
		}()
		<-holding
		removed := make(chan error, 1)
		go func() { removed <- remove(lea, func() {}) }()
		require.Eventually(t, func() bool { return lockWaiters(t, d) > 0 }, 5*time.Second, 5*time.Millisecond)
		select {
		case err := <-removed:
			t.Fatalf("the removal went ahead while the member was held: %v", err)
		default:
		}
		close(release)
		require.NoError(t, <-held)
		require.NoError(t, <-removed)
	})
}

func TestTheMembersLockIsBoundedAndPerHousehold(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	b, _ := d.household(t, "b@example.com")
	held := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- d.inHousehold(t, a, func(ctx context.Context) error {
			if err := NewMemberRepository().Lock(ctx); err != nil {
				return err
			}
			close(held)
			<-release
			return nil
		})
	}()
	<-held
	start := time.Now()
	err := d.inHousehold(t, a, func(ctx context.Context) error { return NewMemberRepository().Lock(ctx) })
	assert.ErrorIs(t, err, store.ErrMembersBusy)
	assert.GreaterOrEqual(t, time.Since(start), membersLockWait)
	require.NoError(t, d.inHousehold(t, b, func(ctx context.Context) error { return NewMemberRepository().Lock(ctx) }))
	close(release)
	require.NoError(t, <-done)
}

func TestInviteClaimChecksExpiryAfterWaitingForTheRow(t *testing.T) {
	d := newTenancyDB(t)
	hh, _ := d.household(t, "owner@example.com")
	invite := d.addInvite(t, hh, "kim@example.com", inviteHash("locked"))
	ctx := t.Context()

	var expiry time.Time
	require.NoError(t, d.superuser.QueryRow(ctx, `UPDATE invites SET created_at = clock_timestamp() - interval '1 day',
		sent_at = clock_timestamp() - interval '1 day', expires_at = clock_timestamp() + interval '2 seconds'
		WHERE id = $1 RETURNING expires_at`, invite.ID).Scan(&expiry))
	lock, err := d.superuser.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = lock.Rollback(context.WithoutCancel(ctx)) }()
	_, err = lock.Exec(ctx, `SELECT id FROM invites WHERE id = $1 FOR UPDATE`, invite.ID)
	require.NoError(t, err)
	claimed := make(chan error, 1)
	go func() {
		claimed <- NewTransactor(d.app).DoInviteRedemption(tenant.With(ctx, hh), func(ctx context.Context) error {
			return NewInviteRepository().Claim(ctx, invite.ID, inviteProof("locked"))
		})
	}()
	require.Eventually(t, func() bool { return lockWaiters(t, d) > 0 }, time.Second, 5*time.Millisecond)

	var unexpired bool
	require.NoError(t, lock.QueryRow(ctx, `SELECT clock_timestamp() < $1`, expiry).Scan(&unexpired))
	require.True(t, unexpired, "the claim started before expiry")
	_, err = lock.Exec(ctx, `SELECT pg_sleep_until($1)`, expiry)
	require.NoError(t, err)
	require.NoError(t, lock.Commit(ctx))

	require.ErrorIs(t, <-claimed, store.ErrNotFound)
	assert.Equal(t, 1, count(t, ctx, d.superuser, `SELECT count(*) FROM invites WHERE id = $1 AND deleted_at IS NULL`, invite.ID))
}

func TestWithdrawalWinsAgainstAWaitingClaim(t *testing.T) {
	d := newTenancyDB(t)
	hh, owner := d.household(t, "owner@example.com")
	hash := inviteHash("waiting claim")
	invites := NewInviteRepository()
	var now time.Time
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT clock_timestamp()`).Scan(&now))
	var invite store.Invite
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		var err error
		invite, err = invites.Create(ctx, store.NewInvite{
			ID: newID(), TokenHash: hash, Name: "Kim", Email: "kim@example.com", At: now, ExpiresAt: now.Add(time.Hour),
		})
		return err
	}))

	marked, commit := make(chan struct{}), make(chan struct{})
	withdrawn := make(chan error, 1)
	go func() {
		withdrawn <- d.inHousehold(t, hh, func(ctx context.Context) error {
			if err := invites.Delete(ctx, invite.ID, owner, now); err != nil {
				return err
			}
			close(marked)
			<-commit
			return nil
		})
	}()
	select {
	case <-marked:
	case err := <-withdrawn:
		require.NoError(t, err)
		t.Fatal("withdrawal finished before the commit")
	}
	claimed := make(chan error, 1)
	go func() {
		claimed <- NewTransactor(d.app).DoInviteRedemption(tenant.With(t.Context(), hh), func(ctx context.Context) error {
			return invites.Claim(ctx, invite.ID, inviteProof("waiting claim"))
		})
	}()
	waiting := assert.Eventually(t, func() bool { return lockWaiters(t, d) > 0 }, 5*time.Second, 5*time.Millisecond)
	close(commit)
	require.True(t, waiting, "the competing claim waits for the withdrawal")
	require.NoError(t, <-withdrawn)
	require.ErrorIs(t, <-claimed, store.ErrNotFound)
	assert.Equal(t, 1, count(t, t.Context(), d.superuser, `SELECT count(*) FROM invites
		WHERE id = $1 AND deleted_by = $2 AND expires_at > clock_timestamp()`, invite.ID, owner),
		"the withdrawn invite was live throughout the race")

	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		_, err := invites.Renew(ctx, invite.ID, inviteHash("renew"), now, now.Add(time.Hour))
		require.ErrorIs(t, err, store.ErrNotFound)
		headcount, err := invites.Headcount(ctx, invite.Email)
		require.NoError(t, err)
		assert.Equal(t, store.Headcount{People: 1}, headcount)
		return nil
	}))
}

func TestInviteClaimBindsProofWithSimpleProtocolDefault(t *testing.T) {
	d := newTenancyDB(t)
	hh, _ := d.household(t, "owner@example.com")
	const label = "extended protocol"
	invites := NewInviteRepository()
	var now time.Time
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT clock_timestamp()`).Scan(&now))
	id := newID()
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		_, err := invites.Create(ctx, store.NewInvite{
			ID: id, TokenHash: inviteHash(label), Name: "Kim", Email: "kim@example.com", At: now, ExpiresAt: now.Add(time.Hour),
		})
		return err
	}))

	cfg, err := pgx.ParseConfig(d.appURL)
	require.NoError(t, err)
	cfg.DefaultQueryExecMode = pgx.QueryExecModeSimpleProtocol
	conn, err := pgx.ConnectConfig(t.Context(), cfg)
	require.NoError(t, err)
	defer func() { require.NoError(t, conn.Close(t.Context())) }()

	// Trace only the claim using a synthetic proof. Avoid printing the trace.
	var trace bytes.Buffer
	require.NoError(t, NewTransactor(conn).DoInviteRedemption(tenant.With(t.Context(), hh), func(ctx context.Context) error {
		frontend := conn.PgConn().Frontend()
		frontend.Trace(&trace, pgproto3.TracerOptions{SuppressTimestamps: true})
		defer frontend.Untrace()
		return invites.Claim(ctx, id, inviteProof(label))
	}))
	assert.True(t, bytes.Contains(trace.Bytes(), []byte("\tBind\t")), "claim uses a Bind message")
	assert.False(t, bytes.Contains(trace.Bytes(), []byte("\tQuery\t")), "claim sends no simple Query message")
}
