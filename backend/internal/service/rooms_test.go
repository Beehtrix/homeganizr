package service_test

import (
	"context"
	"strings"
	"testing"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/events"
	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/service"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// memRooms is a household's rooms held in memory, in order.
type memRooms struct {
	rooms  []store.Room
	keys   map[uuid.UUID]string // each room's name key
	locked int
	// lockErr is what Lock returns, when set.
	lockErr error
}

func (m *memRooms) Lock(context.Context) error { m.locked++; return m.lockErr }

func (m *memRooms) List(context.Context) ([]store.Room, error) {
	return append([]store.Room(nil), m.rooms...), nil
}

func (m *memRooms) taken(key string, except uuid.UUID) bool {
	for _, r := range m.rooms {
		if r.ID != except && m.keys[r.ID] == key {
			return true
		}
	}
	return false
}

func (m *memRooms) Create(_ context.Context, n store.NewRoom) (store.Room, error) {
	if m.taken(n.NameKey, uuid.Nil) {
		return store.Room{}, store.ErrRoomNameTaken
	}
	r := store.Room{ID: n.ID, Name: n.Name, CreatedAt: n.CreatedAt, UpdatedAt: n.CreatedAt}
	m.rooms = append(m.rooms, r)
	if m.keys == nil {
		m.keys = map[uuid.UUID]string{}
	}
	m.keys[r.ID] = n.NameKey
	return r, nil
}

func (m *memRooms) Rename(_ context.Context, id uuid.UUID, name, key string, at time.Time) (store.Room, error) {
	for i, r := range m.rooms {
		if r.ID != id {
			continue
		}
		if m.taken(key, id) {
			return store.Room{}, store.ErrRoomNameTaken
		}
		m.keys[id] = key
		m.rooms[i].Name, m.rooms[i].UpdatedAt = name, at
		return m.rooms[i], nil
	}
	return store.Room{}, store.ErrNotFound
}

func (m *memRooms) Delete(_ context.Context, id, _ uuid.UUID, _ time.Time) error {
	for i, r := range m.rooms {
		if r.ID == id {
			m.rooms = append(m.rooms[:i], m.rooms[i+1:]...)
			return nil
		}
	}
	return store.ErrNotFound
}

func (m *memRooms) Reorder(_ context.Context, ids []uuid.UUID, _ time.Time) error {
	byID := map[uuid.UUID]store.Room{}
	for _, r := range m.rooms {
		byID[r.ID] = r
	}
	m.rooms = m.rooms[:0:0]
	for _, id := range ids {
		m.rooms = append(m.rooms, byID[id])
	}
	return nil
}

// directTx runs fn at once.
type directTx struct{}

func (directTx) Do(ctx context.Context, fn func(context.Context) error) error { return fn(ctx) }

// recorded is a publisher that keeps what it was given.
type recorded struct {
	to   []events.Audience
	msgs []events.Message
}

func (r *recorded) Publish(_ context.Context, to events.Audience, msg events.Message) {
	r.to = append(r.to, to)
	r.msgs = append(r.msgs, msg)
}

type roomsFixture struct {
	svc       *service.RoomService
	repo      *memRooms
	pub       *recorded
	logs      *logtest.Recorder
	members   *memTasks
	household uuid.UUID
}

func newRoomsFixture(t *testing.T) (roomsFixture, context.Context) {
	t.Helper()
	logger, logs := logtest.New(t)
	hh := uuid.New()
	member := uuid.New()
	ctx := auth.With(observability.WithLogger(t.Context(), logger), auth.Identity{MemberID: member, HouseholdID: hh})
	members := newMemTasks()
	members.members[member] = true
	repo, pub := &memRooms{}, &recorded{}
	return roomsFixture{
		svc:  &service.RoomService{Rooms: repo, Members: memMembers{members}, Tx: directTx{}, Now: fixedClock, Events: pub},
		repo: repo, pub: pub, logs: logs, members: members, household: hh,
	}, ctx
}

func names(rooms []store.Room) []string {
	out := make([]string, len(rooms))
	for i, r := range rooms {
		out[i] = r.Name
	}
	return out
}

func TestRoomNameRules(t *testing.T) {
	long := strings.Repeat("é", 40)
	decomposed := strings.Repeat("e\u0301", 40) // 80 code points, 40 after normalising
	for name, tc := range map[string]struct {
		in   string
		want string // the stored name, or ""
		err  error
	}{
		"plain":                 {in: "Kitchen", want: "Kitchen"},
		"trimmed":               {in: "  Kitchen  ", want: "Kitchen"},
		"inner spaces collapse": {in: "Guest  room", want: "Guest room"},
		"forty characters":      {in: long, want: long},
		"forty-one characters":  {in: long + "x", err: service.ErrRoomNameTooLong},
		"forty around spaces":   {in: "  " + long + "  ", want: long},
		"forty-one trimmed":     {in: " " + long + "x ", err: service.ErrRoomNameTooLong},
		"counted once normal":   {in: decomposed, want: long},
		"empty":                 {in: "", err: service.ErrRoomNameBlank},
		"spaces only":           {in: "   ", err: service.ErrRoomNameBlank},
		"zero width only":       {in: "\u200b\u200b", err: service.ErrRoomNameUnusable},
		"joiners only":          {in: "\u200d\u200c", err: service.ErrRoomNameUnusable},
		"joiner first":          {in: "\u200dKitchen", err: service.ErrRoomNameUnusable},
		"joiner last":           {in: "Kitchen\u200c", err: service.ErrRoomNameUnusable},
		"two joiners in a row":  {in: "Kit\u200d\u200dchen", err: service.ErrRoomNameUnusable},
		"joiner by a space":     {in: "Guest \u200droom", err: service.ErrRoomNameUnusable},
		"hidden joiner bits":    {in: "K" + strings.Repeat("i\u200d", 19), err: service.ErrRoomNameUnusable},
		"heart on fire":         {in: "❤\ufe0f\u200d🔥", want: "❤\ufe0f\u200d🔥"},
		"tone and joiner":       {in: "👩🏽\u200d🍳 corner", want: "👩🏽\u200d🍳 corner"},
		"blank braille":         {in: "\u2800", err: service.ErrRoomNameUnusable},
		"selector at start":     {in: "\ufe0fKitchen", err: service.ErrRoomNameUnusable},
		"two selectors":         {in: "K\ufe0f\ufe0f", err: service.ErrRoomNameUnusable},
		"selector after joiner": {in: "K\u200d\ufe0f", err: service.ErrRoomNameUnusable},
		"text selector":         {in: "K\ufe0e", want: "K\ufe0e"},
		"emoji family":          {in: "👨\u200d👩\u200d👧\u200d👦", want: "👨\u200d👩\u200d👧\u200d👦"},
		"keycap":                {in: "1\ufe0f\u20e3", want: "1\ufe0f\u20e3"},
		"selector 1":            {in: "K\ufe00", err: service.ErrRoomNameUnusable},
		"selector 15":           {in: "K\ufe0d", err: service.ErrRoomNameUnusable},
		"supplement selector":   {in: "K\U000e0100", err: service.ErrRoomNameUnusable},
		"hidden bytes":          {in: "K" + strings.Repeat("\ufe01", 38), err: service.ErrRoomNameUnusable},
		"control character":     {in: "Kit\nchen", err: service.ErrRoomNameUnusable},
		"bidirectional control": {in: "Kit\u202echen", err: service.ErrRoomNameUnusable},
		"emoji with a joiner":   {in: "🛁\u200d🛁", want: "🛁\u200d🛁"},
		"emoji with selector":   {in: "☃\ufe0f", want: "☃\ufe0f"},
		"non-joiner allowed":    {in: "می\u200cخواهم", want: "می\u200cخواهم"},
		"normalised":            {in: "Cafe\u0301", want: "Café"},
		"zero width inside":     {in: "Kit\u200bchen", err: service.ErrRoomNameUnusable},
		"soft hyphen":           {in: "Kit\u00adchen", err: service.ErrRoomNameUnusable},
		"word joiner":           {in: "Kit\u2060chen", err: service.ErrRoomNameUnusable},
		"byte order mark":       {in: "Kit\ufeffchen", err: service.ErrRoomNameUnusable},
		"tag characters":        {in: "K\U000e0061\U000e0062\U000e007f", err: service.ErrRoomNameUnusable},
		"line separator":        {in: "Kit\u2028chen", err: service.ErrRoomNameUnusable},
		"paragraph separator":   {in: "Kit\u2029chen", err: service.ErrRoomNameUnusable},
		"tab at the end":        {in: "Kitchen\t", err: service.ErrRoomNameUnusable},
		"tab at the start":      {in: "\tKitchen", err: service.ErrRoomNameUnusable},
		"newline at the end":    {in: "Kitchen\n", err: service.ErrRoomNameUnusable},
		"carriage return":       {in: "\rKitchen", err: service.ErrRoomNameUnusable},
	} {
		t.Run(name, func(t *testing.T) {
			f, ctx := newRoomsFixture(t)
			room, err := f.svc.Create(ctx, tc.in)
			if tc.err != nil {
				assert.ErrorIs(t, err, tc.err)
				assert.Empty(t, f.repo.rooms)
				assert.Empty(t, f.pub.msgs, "nothing is published for a refusal")
				// Renaming follows the same rules.
				seed, err := f.svc.Create(ctx, "Seed")
				require.NoError(t, err)
				_, err = f.svc.Rename(ctx, seed.ID, tc.in)
				assert.ErrorIs(t, err, tc.err)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tc.want, room.Name)
		})
	}
}

func TestCreateRoomsGoLastAndAreAnnounced(t *testing.T) {
	f, ctx := newRoomsFixture(t)
	for _, n := range []string{"Kitchen", "Hall", "Garage"} {
		_, err := f.svc.Create(ctx, n)
		require.NoError(t, err)
	}
	list, err := f.svc.List(ctx)
	require.NoError(t, err)
	assert.Equal(t, []string{"Kitchen", "Hall", "Garage"}, names(list))

	require.Len(t, f.pub.msgs, 3)
	assert.Equal(t, events.ToHousehold(f.household), f.pub.to[2], "the whole household hears of it")
	assert.Equal(t, events.TypeRoomsChanged, f.pub.msgs[2].Type)
	assert.Nil(t, f.pub.msgs[2].Payload, "a signal only: the screens read the list again")
	assert.Equal(t, 3, f.repo.locked, "each add holds the household's lock")
}

func TestCreateRefusesTheNameAnotherRoomHas(t *testing.T) {
	f, ctx := newRoomsFixture(t)
	_, err := f.svc.Create(ctx, "Kitchen")
	require.NoError(t, err)
	_, err = f.svc.Create(ctx, "  KITCHEN ")
	assert.ErrorIs(t, err, service.ErrRoomNameTaken)
	assert.Len(t, f.pub.msgs, 1)
}

func TestTheHouseholdHoldsAtMostOneHundredRooms(t *testing.T) {
	f, ctx := newRoomsFixture(t)
	for i := range service.MaxRooms {
		_, err := f.svc.Create(ctx, "Room "+strings.Repeat("x", i%5)+string(rune('A'+i/5)))
		require.NoError(t, err, i)
	}
	_, err := f.svc.Create(ctx, "One too many")
	assert.ErrorIs(t, err, service.ErrTooManyRooms)
	assert.Len(t, f.repo.rooms, service.MaxRooms)
	assert.Len(t, f.pub.msgs, service.MaxRooms, "the refusal publishes nothing")

	// Removing one makes room for one.
	require.NoError(t, f.svc.Delete(ctx, f.repo.rooms[0].ID))
	_, err = f.svc.Create(ctx, "One too many")
	require.NoError(t, err)
}

func TestRenameAllowsTheRoomsOwnNameInAnotherCase(t *testing.T) {
	f, ctx := newRoomsFixture(t)
	k, err := f.svc.Create(ctx, "kitchen")
	require.NoError(t, err)
	h, err := f.svc.Create(ctx, "Hall")
	require.NoError(t, err)

	got, err := f.svc.Rename(ctx, k.ID, "Kitchen")
	require.NoError(t, err)
	assert.Equal(t, "Kitchen", got.Name)
	assert.Equal(t, k.ID, got.ID)
	_, err = f.svc.Rename(ctx, h.ID, "KITCHEN")
	assert.ErrorIs(t, err, service.ErrRoomNameTaken)
	_, err = f.svc.Rename(ctx, uuid.New(), "Elsewhere")
	assert.ErrorIs(t, err, service.ErrRoomNotFound)

	assert.Equal(t, events.TypeRoomsChanged, f.pub.msgs[len(f.pub.msgs)-1].Type)
}

func TestDeleteRemovesTheRoomAndAnnouncesIt(t *testing.T) {
	f, ctx := newRoomsFixture(t)
	k, _ := f.svc.Create(ctx, "Kitchen")
	_, _ = f.svc.Create(ctx, "Hall")
	require.NoError(t, f.svc.Delete(ctx, k.ID))
	assert.ErrorIs(t, f.svc.Delete(ctx, k.ID), service.ErrRoomNotFound, "a second time it is gone")
	assert.Equal(t, events.TypeRoomsChanged, f.pub.msgs[len(f.pub.msgs)-1].Type)
	assert.Len(t, f.pub.msgs, 3, "the refused delete announced nothing")
}

func TestReorderNeedsExactlyTheCurrentRooms(t *testing.T) {
	f, ctx := newRoomsFixture(t)
	var ids []uuid.UUID
	for _, n := range []string{"Kitchen", "Hall", "Garage"} {
		r, err := f.svc.Create(ctx, n)
		require.NoError(t, err)
		ids = append(ids, r.ID)
	}
	k, h, g := ids[0], ids[1], ids[2]
	before := len(f.pub.msgs)

	for name, order := range map[string][]uuid.UUID{
		"one missing":                   {g, k},
		"none":                          {},
		"an extra room":                 {g, h, k, uuid.New()},
		"a stranger":                    {g, h, uuid.New()},
		"a duplicate":                   {g, g, k},
		"a duplicate and a missing one": {g, k, k},
	} {
		_, err := f.svc.Reorder(ctx, order)
		assert.ErrorIs(t, err, service.ErrRoomsChanged, name)
	}
	list, _ := f.svc.List(ctx)
	assert.Equal(t, []string{"Kitchen", "Hall", "Garage"}, names(list), "a refused reorder changes nothing")
	assert.Len(t, f.pub.msgs, before, "and announces nothing")

	got, err := f.svc.Reorder(ctx, []uuid.UUID{g, k, h})
	require.NoError(t, err)
	assert.Equal(t, []string{"Garage", "Kitchen", "Hall"}, names(got))
	assert.Equal(t, events.TypeRoomsChanged, f.pub.msgs[len(f.pub.msgs)-1].Type)
	assert.Nil(t, f.pub.msgs[len(f.pub.msgs)-1].Payload)
}

func TestReorderOfNoRoomsIsAllowed(t *testing.T) {
	f, ctx := newRoomsFixture(t)
	got, err := f.svc.Reorder(ctx, nil)
	require.NoError(t, err)
	assert.Empty(t, got)
}

func TestRoomsNeedASignedInMember(t *testing.T) {
	f, _ := newRoomsFixture(t)
	ctx := t.Context()
	_, err := f.svc.List(ctx)
	assert.Error(t, err)
	_, err = f.svc.Create(ctx, "Kitchen")
	assert.Error(t, err)
	_, err = f.svc.Rename(ctx, uuid.New(), "Kitchen")
	assert.Error(t, err)
	assert.Error(t, f.svc.Delete(ctx, uuid.New()))
	_, err = f.svc.Reorder(ctx, nil)
	assert.Error(t, err)
	assert.Empty(t, f.repo.rooms)
}

func TestRoomChangesAreLoggedWithIdsOnly(t *testing.T) {
	f, ctx := newRoomsFixture(t)
	const secret = "Secret Lair"
	k, err := f.svc.Create(ctx, secret)
	require.NoError(t, err)
	_, err = f.svc.Rename(ctx, k.ID, secret+" 2")
	require.NoError(t, err)
	_, err = f.svc.Reorder(ctx, []uuid.UUID{k.ID})
	require.NoError(t, err)
	require.NoError(t, f.svc.Delete(ctx, k.ID))

	for _, msg := range []string{"room added", "room renamed", "rooms reordered", "room removed"} {
		line := f.logs.One(msg)
		assert.Equal(t, "INFO", line.Level, msg)
	}
	assert.Equal(t, k.ID.String(), f.logs.One("room added").Str(observability.KeyRoomID))
	assert.NotContains(t, f.logs.Text(), "Secret")
}

func TestAnAbsentPublisherIsFine(t *testing.T) {
	f, ctx := newRoomsFixture(t)
	f.svc.Events = nil
	_, err := f.svc.Create(ctx, "Kitchen")
	require.NoError(t, err)
}

// "The same name" is decided by the service, by Unicode case folding after
// normalising, not by the database's locale.
func TestRoomNamesAreTheSameByFoldingAndNormalising(t *testing.T) {
	for name, tc := range map[string]struct{ first, second string }{
		"accented capital":        {"Écurie", "écurie"},
		"all capitals":            {"Écurie", "ÉCURIE"},
		"composed and decomposed": {"Écurie", "E\u0301curie"},
		"decomposed in lower":     {"écurie", "E\u0301CURIE"},
		"sharp s":                 {"STRASSE", "straße"},
		"sharp s the other way":   {"Straße", "STRASSE"},
		"greek final sigma":       {"ΟΔΥΣΣΕΥΣ", "οδυσσευς"},
		"spaces around":           {"Kitchen", "  kitchen  "},
	} {
		t.Run(name, func(t *testing.T) {
			f, ctx := newRoomsFixture(t)
			first, err := f.svc.Create(ctx, tc.first)
			require.NoError(t, err)
			_, err = f.svc.Create(ctx, tc.second)
			assert.ErrorIs(t, err, service.ErrRoomNameTaken)

			other, err := f.svc.Create(ctx, "Other")
			require.NoError(t, err)
			_, err = f.svc.Rename(ctx, other.ID, tc.second)
			assert.ErrorIs(t, err, service.ErrRoomNameTaken, "renaming follows the same rule")

			// The room that has the name may write it in another case or form.
			got, err := f.svc.Rename(ctx, first.ID, tc.second)
			require.NoError(t, err)
			assert.Equal(t, first.ID, got.ID)
		})
	}
	// Different names stay different.
	f, ctx := newRoomsFixture(t)
	for _, n := range []string{"Écurie", "Ecurie", "Hall"} {
		_, err := f.svc.Create(ctx, n)
		require.NoError(t, err, n)
	}
}

// The invisible code points no real name needs are refused, whatever their
// category; every default-ignorable code point is in the list or is a joiner,
// a non-joiner, or U+FE0E and U+FE0F (which have their own rules).
func TestInvisibleCharactersAreRefusedInRoomNames(t *testing.T) {
	for name, r := range map[string]rune{
		"hangul choseong filler":    0x115F,
		"hangul jungseong filler":   0x1160,
		"hangul filler":             0x3164,
		"halfwidth hangul filler":   0xFFA0,
		"combining grapheme joiner": 0x034F,
		"blank braille":             0x2800,
		"khmer inherent vowel aq":   0x17B4,
		"khmer inherent vowel aa":   0x17B5,
		"mongolian selector 1":      0x180B,
		"mongolian selector 3":      0x180D,
		"mongolian vowel separator": 0x180E,
		"mongolian selector 4":      0x180F,
		"arabic letter mark":        0x061C,
		"invisible times":           0x2062,
		"unassigned ignorable":      0x2065,
		"unassigned specials":       0xFFF0,
		"shorthand format control":  0x1BCA0,
		"musical format control":    0x1D173,
		"language tag":              0xE0001,
		"unassigned tag block":      0xE0FFF,
	} {
		for where, in := range map[string]string{"inside": "Kit" + string(r) + "chen", "after": "Kitchen" + string(r), "alone": string(r)} {
			f, ctx := newRoomsFixture(t)
			_, err := f.svc.Create(ctx, in)
			require.Error(t, err, name+" "+where)
			assert.Contains(t, []error{service.ErrRoomNameUnusable, service.ErrRoomNameBlank}, err, name+" "+where)
			assert.Empty(t, f.repo.rooms)
		}
	}
	// Names with those characters in them are refused, not just the lists
	// above: every code point of the Unicode tables for ignorables and
	// variation selectors, bar the ones that are allowed in their place.
	allowed := map[rune]bool{0x200C: true, 0x200D: true, 0xFE0E: true, 0xFE0F: true}
	tables := []*unicode.RangeTable{unicode.Other_Default_Ignorable_Code_Point, unicode.Variation_Selector, unicode.Cf}
	f, ctx := newRoomsFixture(t)
	for _, tab := range tables {
		for r := rune(0); r <= unicode.MaxRune; r++ {
			if !unicode.Is(tab, r) || allowed[r] {
				continue
			}
			if _, err := f.svc.Create(ctx, "Kit"+string(r)+"chen"); err == nil {
				t.Fatalf("U+%04X is accepted in a room name", r)
			}
		}
	}
	assert.Empty(t, f.repo.rooms)
}

// A name differing only by what cannot be seen (a joiner that is allowed in
// a name, a selector) is the same name as the one without it.
func TestInvisibleJoinersAndSelectorsDoNotMakeAnotherRoom(t *testing.T) {
	for name, tc := range map[string]struct{ first, second string }{
		"non-joiner inside":     {"Kitchen", "Kit\u200cchen"},
		"joiner inside":         {"Kitchen", "Kit\u200dchen"},
		"selector after":        {"Kitchen", "Kitchen\ufe0f"},
		"text selector after":   {"Kitchen", "Kitchen\ufe0e"},
		"selector in the first": {"Kitchen\ufe0f", "KITCHEN"},
		"emoji joiner":          {"Bath 🛁🛁", "Bath 🛁\u200d🛁"},
		"both":                  {"Kit\u200dchen\ufe0f", "Kit\u200cchen"},
		"accent over a joiner":  {"Écurie", "E\u200d\u0301curie"},
		"no-break space":        {"Living room", "Living\u00a0room"},
		"thin space":            {"Living room", "Living\u2009room"},
		"ideographic space":     {"Living room", "Living\u3000room"},
		"double space":          {"Living room", "Living  room"},
		"mixed run of spaces":   {"Living room", "Living \u00a0\u2009room"},
	} {
		t.Run(name, func(t *testing.T) {
			f, ctx := newRoomsFixture(t)
			_, err := f.svc.Create(ctx, tc.first)
			require.NoError(t, err)
			_, err = f.svc.Create(ctx, tc.second)
			assert.ErrorIs(t, err, service.ErrRoomNameTaken)
		})
	}
}

func TestSpacesInTheStoredNameAreOrdinaryAndSingle(t *testing.T) {
	for in, want := range map[string]string{
		"Living\u00a0room":         "Living room",
		"Living\u2009\u2009room":   "Living room",
		"\u3000Living  room\u00a0": "Living room",
		"Living \u202f room":       "Living room",
	} {
		f, ctx := newRoomsFixture(t)
		room, err := f.svc.Create(ctx, in)
		require.NoError(t, err)
		assert.Equal(t, want, room.Name)
		assert.Equal(t, "living room", f.repo.keys[room.ID])
	}
	f, ctx := newRoomsFixture(t)
	_, err := f.svc.Create(ctx, "Living\troom")
	assert.ErrorIs(t, err, service.ErrRoomNameUnusable, "a tab stays refused")
}

func TestTheStoredNameIsNormalisedAndTheKeyIsFolded(t *testing.T) {
	f, ctx := newRoomsFixture(t)
	room, err := f.svc.Create(ctx, "  E\u0301CURIE ")
	require.NoError(t, err)
	assert.Equal(t, "\u00c9CURIE", room.Name, "the name as typed, normalised and trimmed")
	assert.Equal(t, "\u00e9curie", f.repo.keys[room.ID], "the key is folded")
}

func TestARoomsBusyLockIsNotAFailure(t *testing.T) {
	f, ctx := newRoomsFixture(t)
	k, err := f.svc.Create(ctx, "Kitchen")
	require.NoError(t, err)
	before := len(f.pub.msgs)
	f.repo.lockErr = store.ErrRoomsBusy
	_, err = f.svc.Create(ctx, "Hall")
	assert.ErrorIs(t, err, service.ErrRoomsBusy)
	assert.ErrorIs(t, f.svc.Delete(ctx, k.ID), service.ErrRoomsBusy)
	_, err = f.svc.Reorder(ctx, []uuid.UUID{k.ID})
	assert.ErrorIs(t, err, service.ErrRoomsBusy)
	assert.Len(t, f.pub.msgs, before, "nothing is announced")
	assert.Len(t, f.repo.rooms, 1)
}

func TestRoomWritesAreLimitedPerMember(t *testing.T) {
	f, ctx := newRoomsFixture(t)
	f.svc.Limiter = service.NewMemberLimiter(60, 3, fixedClock)
	k, err := f.svc.Create(ctx, "Kitchen")
	require.NoError(t, err)
	_, err = f.svc.Rename(ctx, k.ID, "Kitchen 2")
	require.NoError(t, err)
	_, err = f.svc.Reorder(ctx, []uuid.UUID{k.ID})
	require.NoError(t, err)

	var tooMany *service.TooManyError
	_, err = f.svc.Create(ctx, "Hall")
	require.ErrorAs(t, err, &tooMany)
	assert.Equal(t, service.LimitRoomWrites, tooMany.Limit)
	assert.Positive(t, tooMany.RetryAfter)
	_, err = f.svc.Rename(ctx, k.ID, "Kitchen 3")
	assert.ErrorAs(t, err, &tooMany)
	assert.ErrorAs(t, f.svc.Delete(ctx, k.ID), &tooMany)
	_, err = f.svc.Reorder(ctx, []uuid.UUID{k.ID})
	assert.ErrorAs(t, err, &tooMany)
	assert.Len(t, f.repo.rooms, 1, "a limited request changes nothing")

	// Reading is not limited, and another member has a bucket of their own.
	_, err = f.svc.List(ctx)
	assert.NoError(t, err)
	otherID := uuid.New()
	f.members.members[otherID] = true
	other := auth.With(ctx, auth.Identity{MemberID: otherID, HouseholdID: f.household})
	_, err = f.svc.Create(other, "Hall")
	assert.NoError(t, err)
}

// tasksLockSpy is the household's lock on its tasks, recording when it is
// taken against the rooms removed.
type tasksLockSpy struct {
	rooms *memRooms
	// roomsLeft is how many rooms there were when the lock was taken.
	roomsLeft []int
	err       error
}

func (s *tasksLockSpy) Lock(context.Context) error {
	s.roomsLeft = append(s.roomsLeft, len(s.rooms.rooms))
	return s.err
}

// Removing a room writes its tasks' rows (they are left without a room), so
// it takes the tasks' lock before it touches the room: the order every task
// change takes its locks in, so that the two never wait on each other.
func TestDeleteTakesTheTasksLockBeforeTheRoom(t *testing.T) {
	f, ctx := newRoomsFixture(t)
	spy := &tasksLockSpy{rooms: f.repo}
	f.svc.Tasks = spy
	kitchen, err := f.svc.Create(ctx, "Kitchen")
	require.NoError(t, err)
	require.Empty(t, spy.roomsLeft, "adding a room does not touch tasks")

	require.NoError(t, f.svc.Delete(ctx, kitchen.ID))
	assert.Equal(t, []int{1}, spy.roomsLeft, "taken once, while the room was still there")

	hall, err := f.svc.Create(ctx, "Hall")
	require.NoError(t, err)
	spy.err = store.ErrTasksBusy
	assert.ErrorIs(t, f.svc.Delete(ctx, hall.ID), service.ErrRoomsBusy)
	assert.Len(t, f.repo.rooms, 1, "nothing removed")
}
