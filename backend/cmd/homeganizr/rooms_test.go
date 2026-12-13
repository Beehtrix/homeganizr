package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/config"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
)

// roomsAPI calls the rooms operations as one signed-in member.
type roomsAPI struct {
	s      appStack
	cookie *http.Cookie
}

func (r roomsAPI) do(t *testing.T, method, target, body string, headers ...string) *httptest.ResponseRecorder {
	t.Helper()
	return r.s.call(t, method, target, body, append([]string{"Cookie", cookieHeader(r.cookie)}, headers...)...)
}

func decodeRooms(t *testing.T, rec *httptest.ResponseRecorder) gen.Rooms {
	t.Helper()
	var rooms gen.Rooms
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &rooms), rec.Body.String())
	return rooms
}

func decodeRoom(t *testing.T, rec *httptest.ResponseRecorder) gen.Room {
	t.Helper()
	var room gen.Room
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &room), rec.Body.String())
	return room
}

func roomNames(rooms gen.Rooms) []string {
	out := make([]string, len(rooms))
	for i, r := range rooms {
		out[i] = r.Name
	}
	return out
}

func (r roomsAPI) list(t *testing.T) gen.Rooms {
	t.Helper()
	rec := r.do(t, http.MethodGet, "/api/v1/rooms", "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	return decodeRooms(t, rec)
}

func (r roomsAPI) create(t *testing.T, name string) gen.Room {
	t.Helper()
	body, err := json.Marshal(map[string]string{"name": name})
	require.NoError(t, err)
	rec := r.do(t, http.MethodPost, "/api/v1/rooms", string(body))
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	return decodeRoom(t, rec)
}

func roomIDs(rooms ...gen.Room) []uuid.UUID {
	out := make([]uuid.UUID, len(rooms))
	for i, r := range rooms {
		out[i] = r.Id
	}
	return out
}

func orderBody(t *testing.T, ids []uuid.UUID) string {
	t.Helper()
	b, err := json.Marshal(map[string]any{"roomIds": ids})
	require.NoError(t, err)
	return string(b)
}

// refusal checks an error answer's status and code, and returns it.
func requireRefusal(t *testing.T, rec *httptest.ResponseRecorder, status int, code string) gen.Error {
	t.Helper()
	require.Equal(t, status, rec.Code, rec.Body.String())
	e := decodeError(t, rec)
	require.Equal(t, code, e.Code)
	require.NotEmpty(t, e.Message)
	return e
}

func TestRoomsFromAddingToRemoving(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	api := roomsAPI{s, s.createHousehold(t, "ada@example.com", "en")}

	assert.Equal(t, gen.Rooms{}, api.list(t), "a new household has no rooms")
	raw := api.do(t, http.MethodGet, "/api/v1/rooms", "").Body.String()
	assert.JSONEq(t, `[]`, raw)

	kitchen := api.create(t, "  Kitchen ")
	assert.Equal(t, "Kitchen", kitchen.Name, "surrounding spaces are removed")
	hall := api.create(t, "Hall")
	garage := api.create(t, "Garage")
	assert.Equal(t, []string{"Kitchen", "Hall", "Garage"}, roomNames(api.list(t)), "a new room goes last")

	// Rename, keeping the place; the same name in another case is allowed.
	rec := api.do(t, http.MethodPatch, "/api/v1/rooms/"+hall.Id.String(), `{"name":"Entrance"}`)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, gen.Room{Id: hall.Id, Name: "Entrance"}, decodeRoom(t, rec))
	rec = api.do(t, http.MethodPatch, "/api/v1/rooms/"+kitchen.Id.String(), `{"name":"kitchen"}`)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, []string{"kitchen", "Entrance", "Garage"}, roomNames(api.list(t)))

	// Reorder.
	rec = api.do(t, http.MethodPut, "/api/v1/room-order", orderBody(t, roomIDs(garage, kitchen, hall)))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, []string{"Garage", "kitchen", "Entrance"}, roomNames(decodeRooms(t, rec)))
	assert.Equal(t, decodeRooms(t, rec), api.list(t), "the answer is the list as it is read now")

	// Remove.
	rec = api.do(t, http.MethodDelete, "/api/v1/rooms/"+kitchen.Id.String(), "")
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	assert.Empty(t, rec.Body.String())
	assert.Equal(t, []string{"Garage", "Entrance"}, roomNames(api.list(t)))
	replacement := api.create(t, "Kitchen")
	assert.NotEqual(t, kitchen.Id, replacement.Id)
	var marked bool
	require.NoError(t, s.superuser.QueryRow(t.Context(), `SELECT deleted_at IS NOT NULL AND deleted_by IS NOT NULL
		FROM rooms WHERE id = $1`, kitchen.Id).Scan(&marked))
	assert.True(t, marked)
	assert.Equal(t, []string{"Garage", "Entrance", "Kitchen"}, roomNames(api.list(t)))

	// Logged with ids, never names.
	assert.Len(t, s.logs.Find("room added"), 4)
	assert.Len(t, s.logs.Find("room renamed"), 2)
	assert.Len(t, s.logs.Find("rooms reordered"), 1)
	assert.Len(t, s.logs.Find("room removed"), 1)
	assert.Equal(t, kitchen.Id.String(), s.logs.Find("room removed")[0].Str(observability.KeyRoomID))
	assert.NotEmpty(t, s.logs.Find("room removed")[0].Str(observability.KeyHouseholdID))
	for _, name := range []string{"Kitchen", "Garage", "Entrance"} {
		assert.NotContains(t, s.logs.Text(), name)
	}
	assert.NotContains(t, s.scrape(t), "Kitchen")
}

func TestRoomRefusals(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	api := roomsAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	kitchen := api.create(t, "Kitchen")
	hall := api.create(t, "Hall")
	missing := uuid.New().String()
	path := "/api/v1/rooms/" + hall.Id.String()

	// The contract refuses a body that does not fit it.
	for name, tc := range map[string]struct{ method, target, body string }{
		"no name":              {http.MethodPost, "/api/v1/rooms", `{}`},
		"name not a string":    {http.MethodPost, "/api/v1/rooms", `{"name":3}`},
		"empty name":           {http.MethodPost, "/api/v1/rooms", `{"name":""}`},
		"far too long":         {http.MethodPost, "/api/v1/rooms", `{"name":"` + strings.Repeat("x", 201) + `"}`},
		"unknown field":        {http.MethodPost, "/api/v1/rooms", `{"name":"x","size":1}`},
		"rename empty":         {http.MethodPatch, path, `{"name":""}`},
		"rename id not a uuid": {http.MethodPatch, "/api/v1/rooms/nope", `{"name":"x"}`},
		"delete id not a uuid": {http.MethodDelete, "/api/v1/rooms/nope", ""},
		"order not a list":     {http.MethodPut, "/api/v1/room-order", `{"roomIds":"x"}`},
		"order with repeats":   {http.MethodPut, "/api/v1/room-order", orderBody(t, []uuid.UUID{kitchen.Id, kitchen.Id})},
		"order without ids":    {http.MethodPut, "/api/v1/room-order", `{}`},
		"order bad id":         {http.MethodPut, "/api/v1/room-order", `{"roomIds":["x"]}`},
	} {
		t.Run(name, func(t *testing.T) {
			requireRefusal(t, api.do(t, tc.method, tc.target, tc.body), http.StatusBadRequest, "invalid_request")
		})
	}

	// A name the contract accepts but that is not a name.
	for name, body := range map[string]string{
		"only spaces":     `{"name":"   "}`,
		"control":         `{"name":"Kit\nchen"}`,
		"only zero-width": `{"name":"\u200b"}`,
		"zero-width":      `{"name":"Kit\u200bchen"}`,
		"tag characters":  `{"name":"K\udb40\udc61\udb40\udc7f"}`,
		"too long":        `{"name":"` + fmt.Sprintf("%041d", 1) + `"}`,
	} {
		t.Run("create "+name, func(t *testing.T) {
			requireRefusal(t, api.do(t, http.MethodPost, "/api/v1/rooms", body), http.StatusUnprocessableEntity, "invalid_name")
		})
		t.Run("rename "+name, func(t *testing.T) {
			requireRefusal(t, api.do(t, http.MethodPatch, path, body), http.StatusUnprocessableEntity, "invalid_name")
		})
	}

	// Names are unique, ignoring case.
	requireRefusal(t, api.do(t, http.MethodPost, "/api/v1/rooms", `{"name":"KITCHEN"}`), http.StatusConflict, "room_name_taken")
	requireRefusal(t, api.do(t, http.MethodPost, "/api/v1/rooms", `{"name":" kitchen "}`), http.StatusConflict, "room_name_taken")
	requireRefusal(t, api.do(t, http.MethodPatch, path, `{"name":"kitchen"}`), http.StatusConflict, "room_name_taken")

	// Unknown rooms.
	requireRefusal(t, api.do(t, http.MethodPatch, "/api/v1/rooms/"+missing, `{"name":"x"}`), http.StatusNotFound, "room_not_found")
	requireRefusal(t, api.do(t, http.MethodDelete, "/api/v1/rooms/"+missing, ""), http.StatusNotFound, "room_not_found")

	// A reorder must be exactly the household's rooms.
	extra := uuid.New()
	for name, ids := range map[string][]uuid.UUID{
		"missing one":  {hall.Id},
		"none":         {},
		"an extra one": {hall.Id, kitchen.Id, extra},
		"a stranger":   {hall.Id, extra},
	} {
		t.Run("reorder "+name, func(t *testing.T) {
			requireRefusal(t, api.do(t, http.MethodPut, "/api/v1/room-order", orderBody(t, ids)), http.StatusConflict, "rooms_changed")
		})
	}
	assert.Equal(t, []string{"Kitchen", "Hall"}, roomNames(api.list(t)), "no refusal changed anything")

	// Every refusal is one Warn with its rule, and none holds a name.
	var rules []string
	for _, l := range s.logs.Find("request refused") {
		rules = append(rules, l.Str(observability.KeyRule))
	}
	assert.Contains(t, rules, "room_name_taken")
	assert.Contains(t, rules, "room_not_found")
	assert.Contains(t, rules, "rooms_changed")
	assert.Contains(t, rules, "invalid_name")
}

func TestRoomsNeedASignedInMember(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	id := uuid.New().String()
	for _, tc := range []struct{ method, target, body string }{
		{http.MethodGet, "/api/v1/rooms", ""},
		{http.MethodPost, "/api/v1/rooms", `{"name":"Kitchen"}`},
		{http.MethodPatch, "/api/v1/rooms/" + id, `{"name":"Kitchen"}`},
		{http.MethodDelete, "/api/v1/rooms/" + id, ""},
		{http.MethodPut, "/api/v1/room-order", `{"roomIds":[]}`},
	} {
		t.Run(tc.method+" "+tc.target, func(t *testing.T) {
			requireRefusal(t, s.call(t, tc.method, tc.target, tc.body), http.StatusUnauthorized, "not_signed_in")
		})
	}
	assert.Zero(t, s.rows(t, "rooms"))
}

// A refusal is in the member's language (their saved language, set from the
// request's when the household was created).
func TestRoomMessagesAreTranslated(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	for lang, api := range map[string]roomsAPI{
		"fr": {s, s.createHousehold(t, "ada@example.com", "fr")},
		"es": {s, s.createHousehold(t, "bea@example.com", "es")},
	} {
		tag := i18n.French
		if lang == "es" {
			tag = i18n.Spanish
		}
		room := api.create(t, "Cuisine")
		for _, tc := range []struct {
			id     i18n.MessageID
			do     func() *httptest.ResponseRecorder
			code   string
			status int
		}{
			{i18n.ErrorRoomNameTaken, func() *httptest.ResponseRecorder {
				return api.do(t, http.MethodPost, "/api/v1/rooms", `{"name":"cuisine"}`)
			}, "room_name_taken", http.StatusConflict},
			{i18n.ErrorRoomNotFound, func() *httptest.ResponseRecorder {
				return api.do(t, http.MethodDelete, "/api/v1/rooms/"+uuid.New().String(), "")
			}, "room_not_found", http.StatusNotFound},
			{i18n.ErrorRoomsChanged, func() *httptest.ResponseRecorder {
				return api.do(t, http.MethodPut, "/api/v1/room-order", orderBody(t, []uuid.UUID{}))
			}, "rooms_changed", http.StatusConflict},
			{i18n.ErrorInvalidRoomNameBlank, func() *httptest.ResponseRecorder {
				return api.do(t, http.MethodPatch, "/api/v1/rooms/"+room.Id.String(), `{"name":" "}`)
			}, "invalid_name", http.StatusUnprocessableEntity},
			{i18n.ErrorInvalidRoomNameCharacters, func() *httptest.ResponseRecorder {
				return api.do(t, http.MethodPatch, "/api/v1/rooms/"+room.Id.String(), `{"name":"a\nb"}`)
			}, "invalid_name", http.StatusUnprocessableEntity},
		} {
			e := requireRefusal(t, tc.do(), tc.status, tc.code)
			assert.Equal(t, i18n.Render(tag, tc.id, nil), e.Message, lang+" "+tc.code)
			assert.NotEqual(t, i18n.Render(i18n.English, tc.id, nil), e.Message, lang+" "+tc.code)
		}
	}
}

// The limit and the order hold when members act at the same moment.
func TestRoomLimitHoldsUnderConcurrentAdds(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	api := roomsAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	me := decodeMe(t, api.do(t, http.MethodGet, "/api/v1/me", ""))
	_, err := s.superuser.Exec(t.Context(), `INSERT INTO rooms (id, household_id, name, name_key, position)
		SELECT gen_random_uuid(), $1, 'Room ' || n, 'room ' || n, n FROM generate_series(0, 94) AS n`, me.Household.Id)
	require.NoError(t, err)

	const tries = 24
	codes := make([]int, tries)
	var wg sync.WaitGroup
	for i := range tries {
		wg.Go(func() {
			rec := api.do(t, http.MethodPost, "/api/v1/rooms", fmt.Sprintf(`{"name":"New %d"}`, i))
			codes[i] = rec.Code
			if rec.Code == http.StatusConflict {
				var e gen.Error
				if json.Unmarshal(rec.Body.Bytes(), &e) != nil || e.Code != "too_many_rooms" {
					codes[i] = -1
				}
			}
		})
	}
	wg.Wait()
	created, refused := 0, 0
	for _, c := range codes {
		switch c {
		case http.StatusCreated:
			created++
		case http.StatusConflict:
			refused++
		default:
			t.Errorf("unexpected answer %d", c)
		}
	}
	assert.Equal(t, 5, created, "exactly the room left for")
	assert.Equal(t, tries-5, refused, "the others were refused for the limit")
	assert.Len(t, api.list(t), 100)
	assert.Equal(t, 100, s.rows(t, "rooms"))
	requireDistinctPlaces(t, s, me.Household.Id)
}

// Adds, removals, reorders and renames at once: no lost room, no two rooms
// in one place, and each reorder either takes effect whole or is refused.
func TestRoomOrderHoldsUnderConcurrentChanges(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	api := roomsAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	me := decodeMe(t, api.do(t, http.MethodGet, "/api/v1/me", ""))

	var seeded []gen.Room
	for i := range 10 {
		seeded = append(seeded, api.create(t, fmt.Sprintf("Seed %d", i)))
	}

	var (
		wg      sync.WaitGroup
		mu      sync.Mutex
		added   []string
		removed []uuid.UUID
		failed  []string
	)
	record := func(format string, args ...any) {
		mu.Lock()
		defer mu.Unlock()
		failed = append(failed, fmt.Sprintf(format, args...))
	}
	for i := range 16 {
		wg.Go(func() {
			name := fmt.Sprintf("Added %d", i)
			rec := api.do(t, http.MethodPost, "/api/v1/rooms", fmt.Sprintf(`{"name":%q}`, name))
			if rec.Code != http.StatusCreated {
				record("add %d: %d %s", i, rec.Code, rec.Body.String())
				return
			}
			mu.Lock()
			added = append(added, name)
			mu.Unlock()
		})
	}
	for i := range 4 {
		wg.Go(func() {
			rec := api.do(t, http.MethodDelete, "/api/v1/rooms/"+seeded[i].Id.String(), "")
			if rec.Code != http.StatusNoContent {
				record("remove %d: %d", i, rec.Code)
				return
			}
			mu.Lock()
			removed = append(removed, seeded[i].Id)
			mu.Unlock()
		})
	}
	for i := 4; i < 8; i++ {
		wg.Go(func() {
			rec := api.do(t, http.MethodPatch, "/api/v1/rooms/"+seeded[i].Id.String(), fmt.Sprintf(`{"name":"Renamed %d"}`, i))
			if rec.Code != http.StatusOK {
				record("rename %d: %d", i, rec.Code)
			}
		})
	}
	for range 8 {
		wg.Go(func() {
			// Each tries the order it read, reversed: refused when the set
			// changed in between, never half done.
			rec := api.do(t, http.MethodGet, "/api/v1/rooms", "")
			list := decodeRooms(t, rec)
			ids := roomIDs(list...)
			for l, r := 0, len(ids)-1; l < r; l, r = l+1, r-1 {
				ids[l], ids[r] = ids[r], ids[l]
			}
			rec = api.do(t, http.MethodPut, "/api/v1/room-order", orderBody(t, ids))
			switch rec.Code {
			case http.StatusOK:
			case http.StatusConflict:
				var e gen.Error
				if json.Unmarshal(rec.Body.Bytes(), &e) != nil || e.Code != "rooms_changed" {
					record("reorder refused with %s", rec.Body.String())
				}
			default:
				record("reorder: %d %s", rec.Code, rec.Body.String())
			}
		})
	}
	wg.Wait()
	assert.Empty(t, failed)

	got := api.list(t)
	assert.Len(t, got, 10-4+16, "every added room is there, every removed one is gone")
	have := map[uuid.UUID]bool{}
	for _, r := range got {
		have[r.Id] = true
	}
	for _, id := range removed {
		assert.False(t, have[id])
	}
	names := roomNames(got)
	for _, n := range added {
		assert.Contains(t, names, n, "no added room was lost")
	}
	requireDistinctPlaces(t, s, me.Household.Id)

	// The stored order is the order read, and a reorder of exactly that list
	// still works.
	rec := api.do(t, http.MethodPut, "/api/v1/room-order", orderBody(t, roomIDs(got...)))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, got, decodeRooms(t, rec))
}

func requireDistinctPlaces(t *testing.T, s appStack, household uuid.UUID) {
	t.Helper()
	rows, err := s.superuser.Query(t.Context(), `SELECT position FROM rooms WHERE household_id = $1 AND deleted_at IS NULL ORDER BY position`, household)
	require.NoError(t, err)
	positions, err := pgx.CollectRows(rows, pgx.RowTo[int])
	require.NoError(t, err)
	for i := 1; i < len(positions); i++ {
		require.Greater(t, positions[i], positions[i-1], "two rooms share a place")
	}
}

func TestOneHouseholdCannotChangeAnothersRooms(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	ada := roomsAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	bea := roomsAPI{s, s.createHousehold(t, "bea@example.com", "en")}
	kitchen := ada.create(t, "Kitchen")
	hall := ada.create(t, "Hall")
	mine := bea.create(t, "Kitchen") // the same name in another household is fine

	assert.Equal(t, []string{"Kitchen"}, roomNames(bea.list(t)))
	assert.Equal(t, []string{"Kitchen", "Hall"}, roomNames(ada.list(t)))

	// bea cannot tell another household's room from one that does not exist.
	unknown := requireRefusal(t, bea.do(t, http.MethodDelete, "/api/v1/rooms/"+uuid.New().String(), ""), http.StatusNotFound, "room_not_found")
	foreign := requireRefusal(t, bea.do(t, http.MethodDelete, "/api/v1/rooms/"+hall.Id.String(), ""), http.StatusNotFound, "room_not_found")
	assert.Equal(t, unknown, foreign)
	renamed := requireRefusal(t, bea.do(t, http.MethodPatch, "/api/v1/rooms/"+hall.Id.String(), `{"name":"Mine now"}`), http.StatusNotFound, "room_not_found")
	assert.Equal(t, unknown, renamed)
	// Neither can she order them, even together with her own.
	requireRefusal(t, bea.do(t, http.MethodPut, "/api/v1/room-order", orderBody(t, []uuid.UUID{hall.Id, kitchen.Id, mine.Id})), http.StatusConflict, "rooms_changed")
	requireRefusal(t, bea.do(t, http.MethodPut, "/api/v1/room-order", orderBody(t, []uuid.UUID{hall.Id, kitchen.Id})), http.StatusConflict, "rooms_changed")

	assert.Equal(t, []string{"Kitchen", "Hall"}, roomNames(ada.list(t)), "ada's rooms are untouched")
	assert.Equal(t, []string{"Kitchen"}, roomNames(bea.list(t)))
	assert.Equal(t, 3, s.rows(t, "rooms"))
}

// Every change reaches every connection of the household, the one that made
// it included, as a bare signal; the list a browser then reads is the
// current one; another household hears nothing.
func TestLiveRoomsChangedReachesTheHousehold(t *testing.T) {
	s := newLiveStack(t, liveConfig())
	adaCookie := s.createHousehold(t, "ada@example.com", "en")
	ada := roomsAPI{s.appStack, adaCookie}
	phone := s.signIn(t, "ada@example.com")
	beaCookie := s.createHousehold(t, "bea@example.com", "en")
	bea := roomsAPI{s.appStack, beaCookie}

	first, second, other := s.open(t, adaCookie), s.open(t, phone), s.open(t, beaCookie)
	next := func(l *liveClient, want ...string) {
		t.Helper()
		m := l.next(t)
		require.Equal(t, "rooms.changed", m.typ)
		assert.JSONEq(t, `{"type":"rooms.changed"}`, string(m.raw), "a signal with no list")
		assert.Equal(t, want, roomNames(ada.list(t)), "what is read after it is the current list")
	}

	ada.create(t, "Kitchen")
	next(first, "Kitchen")
	next(second, "Kitchen")
	hall := ada.create(t, "Hall")
	next(first, "Kitchen", "Hall")
	next(second, "Kitchen", "Hall")

	rec := ada.do(t, http.MethodPatch, "/api/v1/rooms/"+hall.Id.String(), `{"name":"Entrance"}`)
	require.Equal(t, http.StatusOK, rec.Code)
	next(first, "Kitchen", "Entrance")
	next(second, "Kitchen", "Entrance")

	kitchen := ada.list(t)[0]
	require.Equal(t, http.StatusOK, ada.do(t, http.MethodPut, "/api/v1/room-order", orderBody(t, roomIDs(hall, kitchen))).Code)
	next(first, "Entrance", "Kitchen")
	next(second, "Entrance", "Kitchen")

	require.Equal(t, http.StatusNoContent, ada.do(t, http.MethodDelete, "/api/v1/rooms/"+hall.Id.String(), "").Code)
	next(first, "Kitchen")
	next(second, "Kitchen")

	// A refused change publishes nothing: the next message either connection
	// reads is the next real one.
	requireRefusal(t, ada.do(t, http.MethodPost, "/api/v1/rooms", `{"name":"kitchen"}`), http.StatusConflict, "room_name_taken")
	ada.create(t, "Attic")
	next(first, "Kitchen", "Attic")
	next(second, "Kitchen", "Attic")

	// The other household's first message is its own.
	bea.create(t, "Mine")
	next2 := other.next(t)
	require.Equal(t, "rooms.changed", next2.typ)
	assert.JSONEq(t, `{"type":"rooms.changed"}`, string(next2.raw))

	published := s.logs.Find("live event published")
	require.NotEmpty(t, published)
	last := published[len(published)-2]
	assert.Equal(t, "household", last.Str("audience"))
	assert.NotContains(t, s.logs.Text(), "Kitchen")
	assert.Contains(t, s.scrape(t), `homeganizr_live_events_delivered_total{type="rooms.changed"}`)
}

// Names with accents, in any form, and names with invisible characters, as a
// member would type or paste them, against the real database.
func TestRoomNamesWithAccentsAndInvisibleCharacters(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	api := roomsAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	post := func(name string) *httptest.ResponseRecorder {
		body, err := json.Marshal(map[string]string{"name": name})
		require.NoError(t, err)
		return api.do(t, http.MethodPost, "/api/v1/rooms", string(body))
	}

	ecurie := api.create(t, "Écurie")
	requireRefusal(t, post("écurie"), http.StatusConflict, "room_name_taken")
	requireRefusal(t, post("ÉCURIE"), http.StatusConflict, "room_name_taken")
	requireRefusal(t, post("E\u0301curie"), http.StatusConflict, "room_name_taken")

	// The name is stored in its composed form, as typed otherwise.
	decomposed := api.create(t, "Cafe\u0301")
	assert.Equal(t, "Café", decomposed.Name)
	api.create(t, "STRASSE")
	requireRefusal(t, post("straße"), http.StatusConflict, "room_name_taken")

	// The room that has the name may change its case or form.
	rec := api.do(t, http.MethodPatch, "/api/v1/rooms/"+ecurie.Id.String(), `{"name":"écurie"}`)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, "écurie", decodeRoom(t, rec).Name)
	rec = api.do(t, http.MethodPatch, "/api/v1/rooms/"+ecurie.Id.String(), `{"name":"E\u0301CURIE"}`)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, "ÉCURIE", decodeRoom(t, rec).Name)
	rec = api.do(t, http.MethodPatch, "/api/v1/rooms/"+decomposed.Id.String(), `{"name":"ecurie"}`)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())

	// Invisible characters are refused, joiners that emoji need are not.
	for _, name := range []string{"Kit\u200bchen", "Kit\u00adchen", "Kit\u2060chen", "K\U000e0061\U000e007f", "Kit\u2028chen"} {
		requireRefusal(t, post(name), http.StatusUnprocessableEntity, "invalid_name")
		raw, err := json.Marshal(map[string]string{"name": name})
		require.NoError(t, err)
		rec := api.do(t, http.MethodPatch, "/api/v1/rooms/"+ecurie.Id.String(), string(raw))
		requireRefusal(t, rec, http.StatusUnprocessableEntity, "invalid_name")
	}
	assert.Equal(t, "🛁\u200d🛁", api.create(t, "🛁\u200d🛁").Name)

	// A name of 40 characters passes whatever surrounds it; 41 is refused with
	// its own message, not the one for a blank name.
	forty := strings.Repeat("é", 40)
	assert.Equal(t, forty, api.create(t, "  "+forty+"  ").Name)
	long := requireRefusal(t, post(forty+"x"), http.StatusUnprocessableEntity, "invalid_name")
	assert.Equal(t, i18n.Render(i18n.English, i18n.ErrorInvalidRoomNameTooLong, nil), long.Message)
	blank := requireRefusal(t, post("   "), http.StatusUnprocessableEntity, "invalid_name")
	assert.Equal(t, i18n.Render(i18n.English, i18n.ErrorInvalidRoomNameBlank, nil), blank.Message)
	assert.NotEqual(t, long.Message, blank.Message)
}

// A member who changes rooms too fast is told to wait; reading is free.
func TestRoomWritesAreLimitedPerMember(t *testing.T) {
	cfg := appConfig(testHTTPConfig())
	cfg.Rooms = config.RoomsConfig{WriteRatePerMinute: 60, WriteBurst: 2}
	s := newAppStack(t, cfg)
	api := roomsAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	kitchen := api.create(t, "Kitchen")
	api.create(t, "Hall")

	body := orderBody(t, []uuid.UUID{kitchen.Id})
	for _, tc := range []struct{ method, target, body string }{
		{http.MethodPost, "/api/v1/rooms", `{"name":"Garage"}`},
		{http.MethodPatch, "/api/v1/rooms/" + kitchen.Id.String(), `{"name":"Kitchen 2"}`},
		{http.MethodDelete, "/api/v1/rooms/" + kitchen.Id.String(), ""},
		{http.MethodPut, "/api/v1/room-order", body},
	} {
		rec := api.do(t, tc.method, tc.target, tc.body)
		requireRefusal(t, rec, http.StatusTooManyRequests, "too_many_requests")
		assert.Equal(t, "1", rec.Header().Get("Retry-After"), tc.method)
	}
	assert.Equal(t, []string{"Kitchen", "Hall"}, roomNames(api.list(t)), "limited requests changed nothing, and reading is not limited")

	other := roomsAPI{s, s.createHousehold(t, "bea@example.com", "en")}
	other.create(t, "Kitchen")

	// A minute later the bucket has refilled.
	s.clock.Advance(time.Minute)
	api.create(t, "Garage")
}

// The session cookie is not read on a cross-site request that changes
// something, so it is answered as not signed in, and nothing changes.
func TestRoomChangesIgnoreTheCookieOnCrossSiteRequests(t *testing.T) {
	s := newAppStack(t, appConfig(testHTTPConfig()))
	api := roomsAPI{s, s.createHousehold(t, "ada@example.com", "en")}
	kitchen := api.create(t, "Kitchen")
	for _, tc := range []struct{ method, target, body string }{
		{http.MethodPost, "/api/v1/rooms", `{"name":"Garage"}`},
		{http.MethodPatch, "/api/v1/rooms/" + kitchen.Id.String(), `{"name":"Kitchen 2"}`},
		{http.MethodDelete, "/api/v1/rooms/" + kitchen.Id.String(), ""},
		{http.MethodPut, "/api/v1/room-order", orderBody(t, []uuid.UUID{kitchen.Id})},
	} {
		requireRefusal(t, api.do(t, tc.method, tc.target, tc.body, "Sec-Fetch-Site", "cross-site"), http.StatusUnauthorized, "not_signed_in")
		requireRefusal(t, api.do(t, tc.method, tc.target, tc.body, "Origin", "https://evil.example"), http.StatusUnauthorized, "not_signed_in")
	}
	assert.Equal(t, []string{"Kitchen"}, roomNames(api.list(t)))
}
