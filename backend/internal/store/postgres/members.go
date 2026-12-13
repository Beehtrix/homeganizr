package postgres

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/store/postgres/gen"
)

// membersLockWait is how long a change that adds a person to the household
// (an invite, a join) waits for its turn, as for the rooms and tasks locks.
const membersLockWait = 2 * time.Second

// Lock holds the household's members lock (MemberRepository.Lock).
func (r *MemberRepository) Lock(ctx context.Context) error {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	return boundedLock(ctx, q, membersLockWait, store.ErrMembersBusy, func() error { return q.LockMembers(ctx, household.String()) })
}

// Hold holds the member's row (MemberRepository.Hold).
func (r *MemberRepository) Hold(ctx context.Context, id uuid.UUID) error {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	_, err = q.HoldMember(ctx, gen.HoldMemberParams{HouseholdID: household, ID: id})
	return notFound(err)
}

// HoldExclusive holds the member's row against writers that count their
// devices (MemberRepository.HoldExclusive).
func (r *MemberRepository) HoldExclusive(ctx context.Context, id uuid.UUID) error {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	_, err = q.HoldMemberExclusive(ctx, gen.HoldMemberExclusiveParams{HouseholdID: household, ID: id})
	return notFound(err)
}

// Delete removes the member (MemberRepository.Delete): the rows of the tasks
// given to them first, then the member's row.
func (r *MemberRepository) Delete(ctx context.Context, id, actor uuid.UUID, at time.Time) error {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	removed, err := q.DeleteMember(ctx, gen.DeleteMemberParams{HouseholdID: household, ID: id, Actor: actor, At: at})
	if err != nil {
		return err
	}
	if !removed {
		return store.ErrNotFound
	}
	return nil
}
