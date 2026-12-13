package postgres

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/store/postgres/gen"
)

// DeviceRepository stores remembered devices. FindForSignIn, LockPresented,
// SaveTries and DeleteStale take their queries from the identity
// transaction in the context (IdentityTransactor.Do), the others from a
// household transaction (Transactor.Do). See store/devices.go.
type DeviceRepository struct{}

func NewDeviceRepository() *DeviceRepository { return &DeviceRepository{} }

func (r *DeviceRepository) FindForSignIn(ctx context.Context, email string, after time.Time) (store.Device, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return store.Device{}, err
	}
	d, err := q.FindDeviceForSignIn(ctx, gen.FindDeviceForSignInParams{Email: email, After: after})
	if err != nil {
		return store.Device{}, notFound(err)
	}
	return device(d.ID, d.HouseholdID, d.MemberID, d.MarkerHash, d.Browser, d.System, d.LastUsedAt, d.Failures, d.Level, d.BlockedUntil, d.LastFailureAt, d.CountingSince), nil
}

func (r *DeviceRepository) LockPresented(ctx context.Context, id uuid.UUID) (store.Device, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return store.Device{}, err
	}
	d, err := q.LockPresentedDevice(ctx, id)
	if err != nil {
		return store.Device{}, notFound(err)
	}
	return device(d.ID, d.HouseholdID, d.MemberID, d.MarkerHash, d.Browser, d.System, d.LastUsedAt, d.Failures, d.Level, d.BlockedUntil, d.LastFailureAt, d.CountingSince), nil
}

func device(id, household, member uuid.UUID, marker []byte, browser, system string, lastUsed time.Time, failures, level int32,
	blockedUntil, lastFailureAt, countingSince *time.Time) store.Device {
	return store.Device{
		ID: id, HouseholdID: household, MemberID: member, MarkerHash: marker, Browser: browser, System: system, LastUsedAt: lastUsed,
		Tries: store.Throttle{
			Failures: int(failures), Level: int(level),
			BlockedUntil: blockedUntil, LastFailureAt: lastFailureAt, CountingSince: countingSince,
		},
	}
}

func (r *DeviceRepository) SaveTries(ctx context.Context, id uuid.UUID, t store.Throttle) error {
	q, err := identityQueries(ctx)
	if err != nil {
		return err
	}
	n, err := q.SaveDeviceTries(ctx, gen.SaveDeviceTriesParams{
		ID: id, Failures: clampInt32(t.Failures), Level: clampInt32(t.Level),
		BlockedUntil: t.BlockedUntil, LastFailureAt: t.LastFailureAt, CountingSince: t.CountingSince,
	})
	if err == nil && n == 0 {
		return store.ErrNotFound
	}
	return err
}

func (r *DeviceRepository) LockOwn(ctx context.Context, memberID, id uuid.UUID) (store.Device, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return store.Device{}, err
	}
	d, err := q.LockOwnDevice(ctx, gen.LockOwnDeviceParams{HouseholdID: household, MemberID: memberID, ID: id})
	if err != nil {
		return store.Device{}, notFound(err)
	}
	return device(d.ID, d.HouseholdID, d.MemberID, d.MarkerHash, d.Browser, d.System, d.LastUsedAt, d.Failures, d.Level, d.BlockedUntil, d.LastFailureAt, d.CountingSince), nil
}

func (r *DeviceRepository) SaveOwnTries(ctx context.Context, memberID, id uuid.UUID, t store.Throttle) error {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	n, err := q.SaveOwnDeviceTries(ctx, gen.SaveOwnDeviceTriesParams{
		HouseholdID: household, MemberID: memberID, ID: id, Failures: clampInt32(t.Failures), Level: clampInt32(t.Level),
		BlockedUntil: t.BlockedUntil, LastFailureAt: t.LastFailureAt, CountingSince: t.CountingSince,
	})
	if err == nil && n == 0 {
		return store.ErrNotFound
	}
	return err
}

func (r *DeviceRepository) Create(ctx context.Context, d store.NewDevice) error {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	return q.CreateDevice(ctx, gen.CreateDeviceParams{
		ID: d.ID, HouseholdID: household, MemberID: d.MemberID, MarkerHash: d.MarkerHash,
		Browser: d.Browser, System: d.System, CreatedAt: d.At,
	})
}

func (r *DeviceRepository) Rotate(ctx context.Context, id uuid.UUID, markerHash []byte, browser, system string, at time.Time, clearTries bool) error {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	n, err := q.RotateDevice(ctx, gen.RotateDeviceParams{
		HouseholdID: household, ID: id, MarkerHash: markerHash, Browser: browser, System: system, LastUsedAt: at, ClearTries: clearTries,
	})
	if err == nil && n == 0 {
		return store.ErrNotFound
	}
	return err
}

func (r *DeviceRepository) Current(ctx context.Context, memberID uuid.UUID, after time.Time) ([]store.DeviceRef, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := q.ListCurrentDevices(ctx, gen.ListCurrentDevicesParams{HouseholdID: household, MemberID: memberID, LastUsedAt: after})
	if err != nil {
		return nil, err
	}
	out := make([]store.DeviceRef, 0, len(rows))
	for _, row := range rows {
		out = append(out, store.DeviceRef{ID: row.ID, LastUsedAt: row.LastUsedAt})
	}
	return out, nil
}

func (r *DeviceRepository) Delete(ctx context.Context, ids []uuid.UUID) error {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	return q.DeleteDevices(ctx, gen.DeleteDevicesParams{HouseholdID: household, Ids: ids})
}

func (r *DeviceRepository) EndSessions(ctx context.Context, ids []uuid.UUID) ([]store.EndedSession, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := q.DeleteSessionsOfDevices(ctx, gen.DeleteSessionsOfDevicesParams{HouseholdID: household, Ids: ids})
	if err != nil {
		return nil, err
	}
	out := make([]store.EndedSession, 0, len(rows))
	for _, row := range rows {
		out = append(out, store.EndedSession{TokenHash: row.TokenHash, MemberID: row.MemberID})
	}
	return out, nil
}

func (r *DeviceRepository) ListForMember(ctx context.Context, memberID uuid.UUID, now, after, bornAfter time.Time) ([]store.DeviceListing, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := q.ListMemberDevices(ctx, gen.ListMemberDevicesParams{Now: now, BornAfter: bornAfter, HouseholdID: household, MemberID: memberID, After: after})
	if err != nil {
		return nil, err
	}
	out := make([]store.DeviceListing, 0, len(rows))
	for _, row := range rows {
		out = append(out, store.DeviceListing{ID: row.ID, Browser: row.Browser, System: row.System, LastUsedAt: row.LastUsedAt, SignedIn: row.SignedIn})
	}
	return out, nil
}

func (r *DeviceRepository) OfSession(ctx context.Context, tokenHash []byte) (uuid.UUID, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return uuid.Nil, err
	}
	id, err := q.GetSessionDevice(ctx, gen.GetSessionDeviceParams{HouseholdID: household, TokenHash: tokenHash})
	if err != nil {
		return uuid.Nil, notFound(err)
	}
	if id == nil {
		return uuid.Nil, store.ErrNotFound
	}
	return *id, nil
}

func (r *DeviceRepository) Remove(ctx context.Context, memberID, id, actor uuid.UUID, at, after time.Time) error {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	removed, err := q.RemoveDevice(ctx, gen.RemoveDeviceParams{
		PHousehold: household, PMember: memberID, PID: id, PActor: actor, PAt: at, PAfter: after,
	})
	if err != nil {
		return err
	}
	if !removed {
		return store.ErrNotFound
	}
	return nil
}

func (r *DeviceRepository) Get(ctx context.Context, id uuid.UUID) (store.Device, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return store.Device{}, err
	}
	d, err := q.GetDevice(ctx, gen.GetDeviceParams{HouseholdID: household, ID: id})
	if err != nil {
		return store.Device{}, notFound(err)
	}
	return device(d.ID, d.HouseholdID, d.MemberID, d.MarkerHash, d.Browser, d.System, d.LastUsedAt, d.Failures, d.Level, d.BlockedUntil, d.LastFailureAt, d.CountingSince), nil
}

func (r *DeviceRepository) SignOutOthers(ctx context.Context, memberID, keep uuid.UUID, at time.Time) error {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	var kept *uuid.UUID
	if keep != uuid.Nil {
		kept = &keep
	}
	done, err := q.SignOutOtherDevices(ctx, gen.SignOutOtherDevicesParams{HouseholdID: household, MemberID: memberID, Keep: kept, At: at})
	if err != nil {
		return err
	}
	if !done {
		return store.ErrNotFound
	}
	return nil
}

func (r *DeviceRepository) TouchSession(ctx context.Context, tokenHash []byte, at time.Time) (bool, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return false, err
	}
	n, err := q.TouchSessionDevice(ctx, gen.TouchSessionDeviceParams{HouseholdID: household, TokenHash: tokenHash, LastUsedAt: at})
	return n > 0, err
}

func (r *DeviceRepository) Lock(ctx context.Context, ids []uuid.UUID) error {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return err
	}
	_, err = q.LockDevices(ctx, gen.LockDevicesParams{HouseholdID: household, Ids: ids})
	return err
}

func (r *DeviceRepository) LiveMarkers(ctx context.Context, hashes [][]byte, after time.Time) ([][]byte, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := q.LiveMarkerHashes(ctx, gen.LiveMarkerHashesParams{HouseholdID: household, Hashes: hashes, After: after})
	if err != nil {
		return nil, err
	}
	return rows, nil
}

func (r *DeviceRepository) AdoptSession(ctx context.Context, tokenHash []byte, deviceID uuid.UUID, at time.Time) (bool, error) {
	q, household, err := householdQueries(ctx)
	if err != nil {
		return false, err
	}
	return q.AdoptSessionDevice(ctx, gen.AdoptSessionDeviceParams{HouseholdID: household, TokenHash: tokenHash, DeviceID: deviceID, At: at})
}

func (r *DeviceRepository) DeleteStale(ctx context.Context) (int64, error) {
	q, err := identityQueries(ctx)
	if err != nil {
		return 0, err
	}
	return q.DeleteStaleDevices(ctx)
}
