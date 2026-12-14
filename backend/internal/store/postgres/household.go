package postgres

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/store/postgres/gen"
)

// HouseholdRepository stores households. It takes its queries from the
// household transaction in the context (Transactor.Do).
type HouseholdRepository struct{}

func NewHouseholdRepository() *HouseholdRepository { return &HouseholdRepository{} }

func (r *HouseholdRepository) Create(ctx context.Context, timeZone string, createdAt time.Time) (store.Household, error) {
	q, id, err := householdQueries(ctx)
	if err != nil {
		return store.Household{}, err
	}
	if err := q.CreateHousehold(ctx, gen.CreateHouseholdParams{ID: id, TimeZone: timeZone, CreatedAt: createdAt}); err != nil {
		return store.Household{}, err
	}
	return store.Household{ID: id, TimeZone: timeZone, CreatedAt: createdAt}, nil
}

func (r *HouseholdRepository) Get(ctx context.Context) (store.Household, error) {
	q, id, err := householdQueries(ctx)
	if err != nil {
		return store.Household{}, err
	}
	h, err := q.GetHousehold(ctx, id)
	if err != nil {
		return store.Household{}, notFound(err)
	}
	return store.Household{ID: h.ID, TimeZone: h.TimeZone, CreatedAt: h.CreatedAt}, nil
}

func (r *HouseholdRepository) HoldShared(ctx context.Context) error {
	q, id, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	_, err = q.HoldHousehold(ctx, id)
	return notFound(err)
}

func (r *HouseholdRepository) DeferRollForwardAt(ctx context.Context, at time.Time) error {
	q, id, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	return q.DeferRollForwardAt(ctx, gen.DeferRollForwardAtParams{ID: id, At: at})
}

func (r *HouseholdRepository) SetRollForwardAt(ctx context.Context, at time.Time, timeZone string) (bool, error) {
	q, id, err := householdQueries(ctx)
	if err != nil {
		return false, err
	}
	n, err := q.SetRollForwardAt(ctx, gen.SetRollForwardAtParams{ID: id, At: at, TimeZone: timeZone})
	return n > 0, err
}

func (r *HouseholdRepository) SetTimeZone(ctx context.Context, timeZone string) error {
	q, id, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	return q.SetHouseholdTimeZone(ctx, gen.SetHouseholdTimeZoneParams{ID: id, TimeZone: timeZone})
}

func (r *HouseholdRepository) MoveRollForwardAt(ctx context.Context, at time.Time, timeZone string) (bool, error) {
	q, id, err := householdQueries(ctx)
	if err != nil {
		return false, err
	}
	n, err := q.MoveRollForwardAt(ctx, gen.MoveRollForwardAtParams{ID: id, At: at, TimeZone: timeZone})
	return n > 0, err
}

// RollForwardRepository finds the households whose tasks are due to be
// brought up to date. It takes its queries from the identity transaction in
// the context (IdentityTransactor.Do): it names no household, and asks the
// owner's function, which answers with ids only.
type RollForwardRepository struct{}

func NewRollForwardRepository() *RollForwardRepository { return &RollForwardRepository{} }

func (r *RollForwardRepository) Due(ctx context.Context) ([]uuid.UUID, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return nil, err
	}
	return q.HouseholdsToRollForward(ctx)
}

// MemberRepository stores the members of the transaction's household.
type MemberRepository struct{}

func NewMemberRepository() *MemberRepository { return &MemberRepository{} }

func (r *MemberRepository) Create(ctx context.Context, m store.NewMember) (store.Member, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return store.Member{}, err
	}
	err = q.CreateMember(ctx, gen.CreateMemberParams{
		ID: m.ID, HouseholdID: household, Name: m.Name, Colour: m.Colour,
		Language: m.Language, Owner: m.Owner, CreatedAt: m.CreatedAt,
	})
	if err != nil {
		return store.Member{}, err
	}
	return store.Member{
		ID: m.ID, HouseholdID: household, Name: m.Name, Colour: m.Colour, Language: m.Language,
		Owner: m.Owner, CreatedAt: m.CreatedAt, UpdatedAt: m.CreatedAt, Version: 1,
	}, nil
}

func (r *MemberRepository) Get(ctx context.Context, id uuid.UUID) (store.Member, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return store.Member{}, err
	}
	m, err := q.GetMember(ctx, gen.GetMemberParams{HouseholdID: household, ID: id})
	if err != nil {
		return store.Member{}, notFound(err)
	}
	return memberFromRow(gen.GetMemberRow(m)), nil
}

func (r *MemberRepository) GetWithHousehold(ctx context.Context, id uuid.UUID) (store.Member, store.Household, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return store.Member{}, store.Household{}, err
	}
	row, err := q.GetMemberWithHousehold(ctx, gen.GetMemberWithHouseholdParams{HouseholdID: household, ID: id})
	if err != nil {
		return store.Member{}, store.Household{}, notFound(err)
	}
	m := memberFromRow(gen.GetMemberRow{
		ID: row.ID, HouseholdID: row.HouseholdID, Name: row.Name, Colour: row.Colour, Language: row.Language,
		Owner: row.Owner, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt, TimeFormat: row.TimeFormat, Version: row.Version,
	})
	return m, store.Household{ID: row.HouseholdID, TimeZone: row.TimeZone, CreatedAt: row.HouseholdCreatedAt}, nil
}

func (r *MemberRepository) List(ctx context.Context) ([]store.Member, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := q.ListMembers(ctx, household)
	if err != nil {
		return nil, err
	}
	members := make([]store.Member, len(rows))
	for i, m := range rows {
		members[i] = memberFromRow(gen.GetMemberRow(m))
	}
	return members, nil
}

func (r *MemberRepository) UpdatePreferences(ctx context.Context, id uuid.UUID, p store.MemberPreferences, at time.Time) (store.Member, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return store.Member{}, err
	}
	m, err := q.UpdateMemberPreferences(ctx, gen.UpdateMemberPreferencesParams{
		HouseholdID: household, ID: id, Language: optionalText(p.Language), TimeFormat: optionalText(p.TimeFormat), UpdatedAt: at,
	})
	if err != nil {
		return store.Member{}, notFound(err)
	}
	return memberFromRow(gen.GetMemberRow(m)), nil
}

func memberFromRow(m gen.GetMemberRow) store.Member {
	out := store.Member{
		ID: m.ID, HouseholdID: m.HouseholdID, Name: m.Name, Colour: m.Colour, Language: m.Language,
		Owner: m.Owner, CreatedAt: m.CreatedAt, UpdatedAt: m.UpdatedAt, Version: m.Version,
	}
	if m.TimeFormat != nil {
		out.TimeFormat = *m.TimeFormat
	}
	return out
}
