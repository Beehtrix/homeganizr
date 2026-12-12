package postgres

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

// addRoom adds a room named name to hh, in its own transaction, under the
// household's lock as the service does.
func (d tenancyDB) addRoom(t *testing.T, hh uuid.UUID, name string) store.Room {
	t.Helper()
	var room store.Room
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		rooms := NewRoomRepository()
		if err := rooms.Lock(ctx); err != nil {
			return err
		}
		var err error
		room, err = rooms.Create(ctx, store.NewRoom{ID: uuid.Must(uuid.NewV7()), Name: name, NameKey: strings.ToLower(name), CreatedAt: at})
		return err
	}))
	return room
}

func (d tenancyDB) roomNames(t *testing.T, hh uuid.UUID) []string {
	t.Helper()
	var names []string
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		list, err := NewRoomRepository().List(ctx)
		for _, r := range list {
			names = append(names, r.Name)
		}
		return err
	}))
	return names
}

func TestRoomRepositoryKeepsTheOrder(t *testing.T) {
	d := newTenancyDB(t)
	hh, actor := d.household(t, "a@example.com")
	rooms := NewRoomRepository()

	assert.Empty(t, d.roomNames(t, hh))
	kitchen := d.addRoom(t, hh, "Kitchen")
	hall := d.addRoom(t, hh, "Hall")
	garage := d.addRoom(t, hh, "Garage")
	assert.Equal(t, hh, kitchen.HouseholdID)
	assert.Equal(t, []string{"Kitchen", "Hall", "Garage"}, d.roomNames(t, hh), "a new room goes last")

	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		return rooms.Reorder(ctx, []uuid.UUID{garage.ID, kitchen.ID, hall.ID}, at.Add(time.Minute))
	}))
	assert.Equal(t, []string{"Garage", "Kitchen", "Hall"}, d.roomNames(t, hh))

	// Removing the first room leaves the others in order; a new room still
	// goes last.
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error { return rooms.Delete(ctx, garage.ID, actor, at) }))
	d.addRoom(t, hh, "Attic")
	assert.Equal(t, []string{"Kitchen", "Hall", "Attic"}, d.roomNames(t, hh))

	// Putting the rooms in the order they already have changes nothing, not
	// even their updated_at.
	require.NoError(t, d.inHousehold(t, hh, func(ctx context.Context) error {
		before, err := rooms.List(ctx)
		require.NoError(t, err)
		// (The places left a gap when a room was removed; the first reorder
		// closes it.)
		require.NoError(t, rooms.Reorder(ctx, []uuid.UUID{before[0].ID, before[1].ID, before[2].ID}, at.Add(time.Hour)))
		before, err = rooms.List(ctx)
		require.NoError(t, err)
		require.NoError(t, rooms.Reorder(ctx, []uuid.UUID{before[0].ID, before[1].ID, before[2].ID}, at.Add(2*time.Hour)))
		after, err := rooms.List(ctx)
		require.NoError(t, err)
		assert.Equal(t, before, after)
		return nil
	}))
}

func TestRoomNamesAreUniqueIgnoringCase(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	b, _ := d.household(t, "b@example.com")
	rooms := NewRoomRepository()
	kitchen := d.addRoom(t, a, "Kitchen")
	hall := d.addRoom(t, a, "Hall")

	err := d.inHousehold(t, a, func(ctx context.Context) error {
		_, err := rooms.Create(ctx, store.NewRoom{ID: uuid.Must(uuid.NewV7()), Name: "KITCHEN", NameKey: "kitchen", CreatedAt: at})
		return err
	})
	assert.ErrorIs(t, err, store.ErrRoomNameTaken)
	err = d.inHousehold(t, a, func(ctx context.Context) error {
		_, err := rooms.Rename(ctx, hall.ID, "kitchen", "kitchen", at)
		return err
	})
	assert.ErrorIs(t, err, store.ErrRoomNameTaken)

	// A room may take its own name in another case.
	require.NoError(t, d.inHousehold(t, a, func(ctx context.Context) error {
		r, err := rooms.Rename(ctx, kitchen.ID, "kitchen", "kitchen", at.Add(time.Hour))
		require.NoError(t, err)
		assert.Equal(t, "kitchen", r.Name)
		assert.True(t, at.Add(time.Hour).Equal(r.UpdatedAt))
		return nil
	}))
	// Another household may use the same name.
	d.addRoom(t, b, "Kitchen")
	assert.Equal(t, []string{"kitchen", "Hall"}, d.roomNames(t, a))
}

func TestOneHouseholdCannotReachAnothersRooms(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	b, actor := d.household(t, "b@example.com")
	rooms := NewRoomRepository()
	kitchen := d.addRoom(t, a, "Kitchen")
	hall := d.addRoom(t, a, "Hall")
	mine := d.addRoom(t, b, "Mine")

	require.NoError(t, d.inHousehold(t, b, func(ctx context.Context) error {
		list, err := rooms.List(ctx)
		require.NoError(t, err)
		assert.Equal(t, []store.Room{mine}, list, "b sees only its own room")

		_, err = rooms.Rename(ctx, kitchen.ID, "Stolen", "stolen", at)
		assert.ErrorIs(t, err, store.ErrNotFound)
		assert.ErrorIs(t, rooms.Delete(ctx, kitchen.ID, actor, at), store.ErrNotFound)
		// A reorder naming a's rooms moves nothing.
		require.NoError(t, rooms.Reorder(ctx, []uuid.UUID{hall.ID, kitchen.ID, mine.ID}, at.Add(time.Hour)))
		return nil
	}))
	assert.Equal(t, []string{"Kitchen", "Hall"}, d.roomNames(t, a))
	assert.Equal(t, []string{"Mine"}, d.roomNames(t, b))
}

func TestRoomsAreHiddenWithoutATenant(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	d.addRoom(t, a, "Kitchen")

	// The application role, on a connection that names no household, sees no
	// row and cannot add one.
	var n int
	require.NoError(t, d.app.QueryRow(t.Context(), `SELECT count(*) FROM rooms`).Scan(&n))
	assert.Zero(t, n)
	_, err := d.app.Exec(t.Context(), `INSERT INTO rooms (id, household_id, name, name_key, position) VALUES ($1, $2, 'Sneaky', 'sneaky', 9)`, uuid.Must(uuid.NewV7()), a)
	assert.Equal(t, "42501", pgCode(err), "row-level security refuses the row")
	_, err = d.app.Exec(t.Context(), `DELETE FROM rooms`)
	assert.Equal(t, "42501", pgCode(err))
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT count(*) FROM rooms`).Scan(&n))
	assert.Equal(t, 1, n, "the delete reached no row")

	// A household's transaction cannot write a row for another household.
	b, _ := d.household(t, "b@example.com")
	require.NoError(t, d.inHousehold(t, b, func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		_, err = tx.Exec(ctx, `SAVEPOINT s`)
		require.NoError(t, err)
		_, err = tx.Exec(ctx, `INSERT INTO rooms (id, household_id, name, name_key, position) VALUES ($1, $2, 'Sneaky', 'sneaky', 9)`, uuid.Must(uuid.NewV7()), a)
		assert.Equal(t, "42501", pgCode(err))
		_, err = tx.Exec(ctx, `ROLLBACK TO SAVEPOINT s`)
		return err
	}))
	// Row-level security is on and forced.
	var enabled, forced bool
	require.NoError(t, d.superuser.QueryRow(t.Context(), `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'rooms'`).Scan(&enabled, &forced))
	assert.True(t, enabled)
	assert.True(t, forced)
}

func TestRoomRepositoryRefusesOutsideAHouseholdTransaction(t *testing.T) {
	d := newTenancyDB(t)
	rooms := NewRoomRepository()
	_, err := rooms.List(t.Context())
	assert.ErrorIs(t, err, ErrNoTransaction)
	err = d.inIdentity(t, func(ctx context.Context) error { return rooms.Lock(ctx) })
	assert.ErrorIs(t, err, ErrNotHouseholdTransaction)
}

func TestRoomTableRules(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	d.addRoom(t, a, "Kitchen")
	insert := func(name string, position int) error {
		_, err := d.superuser.Exec(t.Context(), `INSERT INTO rooms (id, household_id, name, name_key, position) VALUES ($1, $2, $3, $4, $5)`, uuid.Must(uuid.NewV7()), a, name, strings.ToLower(name), position)
		return err
	}
	assert.Equal(t, "23514", pgCode(insert("", 5)), "a name has at least one character")
	assert.Equal(t, "23514", pgCode(insert(strings.Repeat("x", 41), 5)), "a name is at most 40 characters")
	assert.Equal(t, "23514", pgCode(insert("Other", -1)), "a position is not negative")
	assert.Equal(t, "23505", pgCode(insert("Other", 0)), "two rooms cannot share a place")
	assert.Equal(t, "23505", pgCode(insert("kitchen", 5)), "the name key is unique, even for a writer that skips the repository")
	require.NoError(t, insert("Other", 5))
}

// Rooms are added at the same moment: every room keeps its own place, none
// is lost, and no two share one. (Adds and removals together are in
// TestRoomOrderHoldsUnderConcurrentChanges, in cmd/homeganizr.)
func TestRoomsAddedAtOnceKeepDistinctPlaces(t *testing.T) {
	d := newTenancyDB(t)
	hh, _ := d.household(t, "a@example.com")
	const n = 24
	var wg sync.WaitGroup
	errs := make(chan error, n)
	for i := range n {
		wg.Go(func() {
			errs <- d.inHousehold(t, hh, func(ctx context.Context) error {
				rooms := NewRoomRepository()
				if err := rooms.Lock(ctx); err != nil {
					return err
				}
				_, err := rooms.Create(ctx, store.NewRoom{ID: uuid.Must(uuid.NewV7()), Name: fmt.Sprintf("Room %d", i), NameKey: fmt.Sprintf("room %d", i), CreatedAt: at})
				return err
			})
		})
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		require.NoError(t, err)
	}
	rows, err := d.superuser.Query(t.Context(), `SELECT position FROM rooms WHERE household_id = $1 AND deleted_at IS NULL ORDER BY position`, hh)
	require.NoError(t, err)
	positions, err := pgx.CollectRows(rows, pgx.RowTo[int])
	require.NoError(t, err)
	want := make([]int, n)
	for i := range want {
		want[i] = i
	}
	assert.Equal(t, want, positions)
}

func TestTheRoomLockIsPerHousehold(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	b, _ := d.household(t, "b@example.com")
	rooms := NewRoomRepository()
	held := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- NewTransactor(d.app).Do(tenant.With(t.Context(), a), func(ctx context.Context) error {
			if err := rooms.Lock(ctx); err != nil {
				return err
			}
			close(held)
			<-release
			return nil
		})
	}()
	select {
	case <-held:
	case err := <-done:
		t.Fatalf("household a never got its lock: %v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("household a did not get its lock in time")
	}
	// Another household is not made to wait: its add must finish while a
	// still holds the lock.
	added := make(chan error, 1)
	go func() { // no require in here: it must not call FailNow from this goroutine
		added <- NewTransactor(d.app).Do(tenant.With(t.Context(), b), func(ctx context.Context) error {
			rooms := NewRoomRepository()
			if err := rooms.Lock(ctx); err != nil {
				return err
			}
			_, err := rooms.Create(ctx, store.NewRoom{ID: uuid.Must(uuid.NewV7()), Name: "Kitchen", NameKey: "kitchen", CreatedAt: at})
			return err
		})
	}()
	select {
	case err := <-added:
		require.NoError(t, err)
	case <-time.After(10 * time.Second):
		close(release)
		t.Fatal("household b waited for household a's lock")
	}
	close(release)
	require.NoError(t, <-done)
}

// A request that cannot have the household's lock within the wait gives up
// with ErrRoomsBusy, instead of holding its connection until the statement
// timeout; and the wait applies only inside that transaction.
func TestTheRoomLockWaitIsBounded(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	holder := NewRoomRepository()
	waiter := &RoomRepository{lockWait: 150 * time.Millisecond}
	held := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- NewTransactor(d.app).Do(tenant.With(t.Context(), a), func(ctx context.Context) error {
			if err := holder.Lock(ctx); err != nil {
				return err
			}
			close(held)
			<-release
			return nil
		})
	}()
	select {
	case <-held:
	case err := <-done:
		t.Fatalf("the holder never got its lock: %v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("the holder did not get its lock in time")
	}
	start := time.Now()
	err := NewTransactor(d.app).Do(tenant.With(t.Context(), a), waiter.Lock)
	assert.ErrorIs(t, err, store.ErrRoomsBusy)
	assert.Less(t, time.Since(start), 5*time.Second, "it did not wait for the holder")
	close(release)
	require.NoError(t, <-done)

	// Once the holder is gone the lock is had at once.
	require.NoError(t, NewTransactor(d.app).Do(tenant.With(t.Context(), a), waiter.Lock))
}

// The wait is bounded for the lock call only: afterwards the transaction is
// back at the timeout it had, and so is the connection once it ends. The pool
// has one connection, so each check below runs on the connection the
// transaction used.
func TestTheRoomLockWaitDoesNotOutliveTheLock(t *testing.T) {
	d := newTenancyDB(t)
	a, _ := d.household(t, "a@example.com")
	cfg, err := pgxpool.ParseConfig(d.appURL)
	require.NoError(t, err)
	cfg.MaxConns = 1
	cfg.ConnConfig.RuntimeParams["lock_timeout"] = "7s" // the connection's own value, to be put back
	pool, err := pgxpool.NewWithConfig(t.Context(), cfg)
	require.NoError(t, err)
	t.Cleanup(pool.Close)
	repo := &RoomRepository{lockWait: 150 * time.Millisecond}

	require.NoError(t, NewTransactor(pool).Do(tenant.With(t.Context(), a), func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		require.NoError(t, repo.Lock(ctx))
		var wait string
		require.NoError(t, tx.QueryRow(ctx, `SHOW lock_timeout`).Scan(&wait))
		assert.Equal(t, "7s", wait, "later waits in the transaction are not cut short")
		return nil
	}))
	var wait string
	require.NoError(t, pool.QueryRow(t.Context(), `SHOW lock_timeout`).Scan(&wait))
	assert.Equal(t, "7s", wait, "nothing leaks to the connection's next use")
}

// The lock-then-read pattern needs READ COMMITTED: a household transaction
// begins at that level whatever the server's default is.
func TestHouseholdTransactionsRunAtReadCommitted(t *testing.T) {
	d := newTenancyDB(t)
	cfg, err := pgxpool.ParseConfig(d.appURL)
	require.NoError(t, err)
	cfg.ConnConfig.RuntimeParams["default_transaction_isolation"] = "repeatable read"
	pool, err := pgxpool.NewWithConfig(t.Context(), cfg)
	require.NoError(t, err)
	t.Cleanup(pool.Close)
	var level string
	require.NoError(t, pool.QueryRow(t.Context(), `SHOW default_transaction_isolation`).Scan(&level))
	require.Equal(t, "repeatable read", level, "the server default is changed for this pool")

	hh, _ := d.household(t, "a@example.com")
	require.NoError(t, NewTransactor(pool).Do(tenant.With(t.Context(), hh), func(ctx context.Context) error {
		tx, err := householdTx(ctx)
		require.NoError(t, err)
		require.NoError(t, tx.QueryRow(ctx, `SHOW transaction_isolation`).Scan(&level))
		return nil
	}))
	assert.Equal(t, "read committed", level)
}
