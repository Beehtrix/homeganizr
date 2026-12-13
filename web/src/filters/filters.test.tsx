import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { memberKeys } from "../members/queries";
import { FakeWebSocket } from "../test/fakeWebSocket";
import { json, mockSession, renderApp, sam } from "../test/server";
import {
  alex,
  emptyNow,
  entry,
  garage,
  id,
  kitchen,
  projection,
  running,
  samMember,
  task,
  taskList,
  upcoming,
  upcomingEntry,
  paused,
  type Now,
} from "../test/tasks";

let server: ReturnType<typeof mockSession>;
afterEach(() => {
  server.restore();
  vi.useRealTimers();
});

const robin = { id: id("a", 3), name: "Robin", colour: "violet" } as const;
const longName = {
  id: id("a", 4),
  name: "Bartholomew-Alexander Featherstonehaugh-Cholmondeley",
  colour: "sky",
} as const;
type Member = typeof samMember;

type World = { members: Member[]; rooms: (typeof kitchen)[] };
const world = (): World => ({ members: [samMember, alex, robin], rooms: [kitchen, garage] });

type Handlers = NonNullable<Parameters<typeof mockSession>[1]>;
async function start(path: string, heading: string, handlers: Handlers, state: World = world()) {
  server = mockSession(sam, {
    "GET /api/v1/members": () => json(200, state.members),
    "GET /api/v1/rooms": () => json(200, state.rooms),
    ...handlers,
  });
  const view = renderApp(path);
  await screen.findByRole("heading", { level: 1, name: heading });
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
  act(() => FakeWebSocket.all[0]!.open());
  return { user: userEvent.setup(), state, ...view };
}

const key = (name: string) => screen.getByRole("radio", { name });
const keys = (group: string) =>
  within(screen.getByRole("group", { name: group }))
    .getAllByRole("radio")
    .map((radio) => (radio.closest("label") as HTMLElement).textContent);
const link = (title: string) => screen.queryByRole("link", { name: title });

// ---- Now ---------------------------------------------------------------------------------------------------------

const wiring = entry(1, "Take the recycling out", { assignee: samMember, room: kitchen });
const acFilter = entry(2, "Change the AC filter", { date: "2026-11-28" });
const gutters = entry(3, "Clean the gutters", { date: "2026-11-29", room: garage });
const boiler = entry(4, "Book the boiler service", { date: "2026-12-11", assignee: alex });
const plants = entry(5, "Water the plants", { assignee: samMember });
const sampleNow: Now = {
  today: "2026-12-02",
  due_today: [wiring],
  still_open: [acFilter, gutters],
  any_time: [boiler, plants],
};

async function openNow(path = "/now", now: Now = sampleNow, extra: Handlers = {}, state?: World) {
  const box = { now: structuredClone(now) };
  const view = await start(path, "Now", { "GET /api/v1/now": () => json(200, box.now), ...extra }, state);
  return { ...view, box };
}
const nowTitles = () =>
  screen
    .queryAllByRole("link")
    .map((l) => l.textContent)
    .filter((text) =>
      sampleNow.due_today.concat(sampleNow.still_open, sampleNow.any_time).some((e) => e.title === text),
    );

describe("Now", () => {
  test("the keys: Who is Everyone, Mine, the other members in House's order, Nobody's; Room is Any room and the rooms in their order; nothing counts", async () => {
    await openNow();
    await screen.findByRole("link", { name: "Take the recycling out" });
    expect(keys("Who")).toEqual(["Everyone", "Mine", "Alex", "Robin", "Nobody's"]);
    expect(keys("Room")).toEqual(["Any room", "Kitchen", "Garage"]);
    expect(key("Everyone")).toBeChecked();
    expect(key("Any room")).toBeChecked();
    const form = screen.getByRole("form", { name: "Filter tasks" });
    expect(form.textContent).not.toMatch(/\d/);
    expect(form).not.toHaveTextContent(/No room/i);
  });

  test("Room is not there when the household has no rooms; Who always is", async () => {
    await openNow("/now", sampleNow, {}, { members: [samMember], rooms: [] });
    await screen.findByRole("link", { name: "Take the recycling out" });
    expect(keys("Who")).toEqual(["Everyone", "Mine", "Nobody's"]);
    expect(screen.queryByRole("group", { name: "Room" })).toBeNull();
  });

  test("a long member name stays on one line, cut, with its whole name as its title and its accessible name", async () => {
    await openNow("/now", sampleNow, {}, { members: [samMember, longName], rooms: [] });
    await screen.findByRole("link", { name: "Take the recycling out" });
    expect(key(longName.name)).toBeInTheDocument();
    expect(screen.getByTitle(longName.name)).toBeInTheDocument();
  });

  test("Mine, a member, Nobody's and a room narrow the list, each choice a history entry, and the address says so", async () => {
    const { user, location, back } = await openNow();
    await screen.findByRole("link", { name: "Take the recycling out" });
    await user.click(key("Mine"));
    expect(location()).toBe("/now?who=me");
    expect(nowTitles()).toEqual(["Take the recycling out", "Water the plants"]);
    await user.click(key("Alex"));
    expect(location()).toBe(`/now?who=${alex.id}`);
    expect(nowTitles()).toEqual(["Book the boiler service"]);
    await user.click(key("Nobody's"));
    expect(location()).toBe("/now?who=none");
    expect(nowTitles()).toEqual(["Change the AC filter", "Clean the gutters"]);
    await user.click(key("Garage"));
    expect(location()).toBe(`/now?who=none&room=${garage.id}`);
    expect(nowTitles()).toEqual(["Clean the gutters"]);
    // back undoes one choice at a time
    act(() => back());
    await waitFor(() => expect(location()).toBe("/now?who=none"));
    expect(nowTitles()).toEqual(["Change the AC filter", "Clean the gutters"]);
    await user.click(key("Everyone"));
    expect(location()).toBe(`/now`);
    expect(nowTitles()).toHaveLength(5);
  });

  test("one press, one history entry: a key pressed twice before the screen has drawn adds one step, and back undoes it", async () => {
    const { location, back } = await openNow();
    await screen.findByRole("link", { name: "Take the recycling out" });
    // both events arrive in the same tick, before React has rendered the first
    act(() => {
      fireEvent.click(key("Kitchen"));
      fireEvent.click(key("Kitchen"));
    });
    await waitFor(() => expect(location()).toBe(`/now?room=${kitchen.id}`));
    act(() => {
      fireEvent.click(key("Alex"));
      fireEvent.click(key("Alex"));
    });
    await waitFor(() => expect(location()).toBe(`/now?room=${kitchen.id}&who=${alex.id}`));
    act(() => back());
    await waitFor(() => expect(location()).toBe(`/now?room=${kitchen.id}`));
    act(() => back());
    await waitFor(() => expect(location()).toBe("/now"));
  });

  test("the reset key pressed twice before the screen has drawn adds one step", async () => {
    const { location, back } = await openNow(`/now?who=none&room=${garage.id}`);
    await waitFor(() => expect(nowTitles()).toEqual(["Clean the gutters"]));
    const showAll = screen.getByRole("button", { name: /show every/i });
    act(() => {
      fireEvent.click(showAll);
      fireEvent.click(showAll);
    });
    await waitFor(() => expect(location()).toBe("/now"));
    act(() => back());
    await waitFor(() => expect(location()).toBe(`/now?who=none&room=${garage.id}`));
  });

  test("a reload keeps the filter: the address is the whole state", async () => {
    await openNow(`/now?who=${alex.id}&room=${garage.id}`);
    await screen.findByRole("heading", { level: 2, name: "Today" });
    expect(key("Alex")).toBeChecked();
    expect(key("Garage")).toBeChecked();
  });

  test("an address with the member's own id is Mine, rewritten in place (no extra history entry)", async () => {
    const { location, back } = await openNow(`/now?who=${sam.member.id}`);
    await waitFor(() => expect(location()).toBe("/now?who=me"));
    expect(key("Mine")).toBeChecked();
    expect(nowTitles()).toEqual(["Take the recycling out", "Water the plants"]);
    // the entry was replaced: there is nothing behind it to go back to
    act(() => back());
    expect(location()).toBe("/now?who=me");
  });

  test("a member or room that does not exist falls back to everyone and any room, cleans the address and says nothing", async () => {
    const { location } = await openNow(`/now?who=${id("a", 99)}&room=${id("b", 99)}`);
    await waitFor(() => expect(location()).toBe("/now"));
    expect(key("Everyone")).toBeChecked();
    expect(key("Any room")).toBeChecked();
    expect(nowTitles()).toHaveLength(5);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("a members read that is held keeps the filter meanwhile, and a missing member then cleans it", async () => {
    let release: () => void = () => undefined;
    const wait = new Promise<void>((resolve) => (release = resolve));
    const missing = id("a", 99);
    const box = { now: structuredClone(sampleNow) };
    server = mockSession(sam, {
      "GET /api/v1/now": () => json(200, box.now),
      "GET /api/v1/members": async () => (await wait, json(200, [samMember, alex])),
      "GET /api/v1/rooms": () => json(200, [kitchen, garage]),
    });
    const view = renderApp(`/now?who=${missing}`);
    await screen.findByRole("heading", { level: 1, name: "Now" });
    await screen.findByText("Nothing here today"); // asked for a member nobody has been shown to be: nothing matches yet
    expect(view.location()).toBe(`/now?who=${missing}`);
    release();
    await waitFor(() => expect(view.location()).toBe("/now"));
    expect(nowTitles()).toHaveLength(5);
  });

  test("a members read that fails keeps the filter and shows no alarm", async () => {
    const box = { now: structuredClone(sampleNow) };
    server = mockSession(sam, {
      "GET /api/v1/now": () => json(200, box.now),
      "GET /api/v1/members": () => json(500, { code: "internal", message: "Broken." }),
      "GET /api/v1/rooms": () => json(200, [kitchen, garage]),
    });
    const view = renderApp(`/now?who=${alex.id}`);
    await screen.findByRole("heading", { level: 1, name: "Now" });
    await screen.findByRole("link", { name: "Book the boiler service" });
    await waitFor(() => expect(server.requests.filter((r) => r === "GET /api/v1/members").length).toBeGreaterThan(0));
    expect(view.location()).toBe(`/now?who=${alex.id}`);
    expect(nowTitles()).toEqual(["Book the boiler service"]);
  });

  test("a cached members list whose refresh is paused (offline) does not drop a member it has not seen", async () => {
    const { location, state, navigate, client } = await openNow("/now");
    await screen.findByRole("link", { name: "Take the recycling out" });
    try {
      act(() => onlineManager.setOnline(false));
      state.members = [samMember, alex, robin, longName];
      // the household changed; the refresh is wanted but cannot run
      act(() => FakeWebSocket.all[0]!.receive({ type: "members.changed" }));
      await waitFor(() => expect(client.getQueryState(memberKeys.list)?.fetchStatus).toBe("paused"));
      // a shared link to a member the cached list does not have yet
      act(() => navigate(`/now?who=${longName.id}`));
      await waitFor(() => expect(location()).toBe(`/now?who=${longName.id}`));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(location()).toBe(`/now?who=${longName.id}`);
      // back online, the read lands and the member is there: the filter stands
      act(() => onlineManager.setOnline(true));
      expect(await screen.findByRole("radio", { name: longName.name })).toBeChecked();
      expect(location()).toBe(`/now?who=${longName.id}`);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  test("a member removed while the screen is open: the address is cleaned and the whole list shows", async () => {
    const { location, state } = await openNow(`/now?who=${alex.id}`);
    await screen.findByRole("link", { name: "Book the boiler service" });
    expect(nowTitles()).toEqual(["Book the boiler service"]);
    state.members = [samMember, robin];
    act(() => FakeWebSocket.all[0]!.receive({ type: "members.changed" }));
    await waitFor(() => expect(location()).toBe("/now"));
    expect(nowTitles()).toHaveLength(5);
    expect(key("Everyone")).toBeChecked();
  });

  test("a room removed while the screen is open: likewise", async () => {
    const { location, state } = await openNow(`/now?room=${garage.id}`);
    await screen.findByRole("link", { name: "Clean the gutters" });
    state.rooms = [kitchen];
    act(() => FakeWebSocket.all[0]!.receive({ type: "rooms.changed" }));
    await waitFor(() => expect(location()).toBe("/now"));
    expect(nowTitles()).toHaveLength(5);
  });

  test("a cached rooms list that is being read again does not remove a room it does not have yet; the room that arrives is kept", async () => {
    const attic = { ...garage, id: id("b", 7), name: "Attic" };
    const state = world();
    let release: () => void = () => undefined;
    let hold = false;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { navigate, location } = await openNow(
      "/now",
      sampleNow,
      {
        "GET /api/v1/rooms": async () => {
          if (hold) await gate;
          return json(200, state.rooms);
        },
      },
      state,
    );
    await screen.findByRole("link", { name: "Take the recycling out" });
    hold = true;
    state.rooms = [kitchen, garage, attic];
    act(() => FakeWebSocket.all[0]!.receive({ type: "rooms.changed" }));
    act(() => navigate(`/now?room=${attic.id}`));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(location()).toBe(`/now?room=${attic.id}`);
    release();
    expect(await screen.findByRole("radio", { name: "Attic" })).toBeChecked();
    expect(location()).toBe(`/now?room=${attic.id}`);
  });

  test("a cached members list whose new read failed does not remove a member it does not have", async () => {
    const state = world();
    let fail = false;
    const { navigate, location } = await openNow(
      "/now",
      sampleNow,
      {
        "GET /api/v1/members": () =>
          fail ? json(500, { code: "internal", message: "Broken." }) : json(200, state.members),
      },
      state,
    );
    await screen.findByRole("link", { name: "Take the recycling out" });
    fail = true;
    act(() => FakeWebSocket.all[0]!.receive({ type: "members.changed" }));
    await waitFor(() => expect(server.requests.filter((r) => r === "GET /api/v1/members").length).toBeGreaterThan(1));
    act(() => navigate(`/now?who=${id("a", 55)}`));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(location()).toBe(`/now?who=${id("a", 55)}`);
  });

  test("a filter that leaves Today empty says so in its own words, offers Show everything, and Show everything clears it, moves focus and announces it", async () => {
    const { user, location } = await openNow();
    await screen.findByRole("link", { name: "Take the recycling out" });
    await user.click(key("Robin"));
    expect(await screen.findByText("Nothing here today")).toBeVisible();
    expect(screen.getByText("Nothing for today matches these filters.")).toBeVisible();
    expect(screen.queryByText("Nothing planned for today")).toBeNull();
    expect(screen.queryByRole("heading", { level: 2, name: "Still open" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show everything" }));
    expect(location()).toBe("/now");
    expect(nowTitles()).toHaveLength(5);
    expect(key("Everyone")).toHaveFocus();
    await waitFor(() => expect(screen.getByText("Filters cleared. Showing everything.")).toBeInTheDocument());
  });

  test("a day with nothing at all keeps its plain words and has no Show everything key", async () => {
    await openNow("/now", emptyNow());
    expect(await screen.findByText("Nothing planned for today")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Show everything" })).toBeNull();
  });

  test("with a filter on and nothing at all today, the plain words stay (the filter hid nothing)", async () => {
    const { user } = await openNow("/now", emptyNow());
    await user.click(key("Mine"));
    expect(screen.getByText("Nothing planned for today")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Show everything" })).toBeNull();
  });

  test("a filter that leaves the whole of Now empty says so in Today, even when Today had no rows itself", async () => {
    const lonely = entry(9, "Sort the shed", {});
    const { user } = await openNow("/now", { ...emptyNow(), any_time: [lonely] });
    await screen.findByRole("link", { name: "Sort the shed" });
    await user.click(key("Mine"));
    expect(await screen.findByText("Nothing for today matches these filters.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Show everything" }));
    expect(await screen.findByRole("link", { name: "Sort the shed" })).toBeVisible();
  });

  test("with Today empty and another section still showing rows, Today keeps its ordinary words", async () => {
    const mine = entry(8, "Water the ferns", { assignee: samMember });
    const other = entry(9, "Sort the shed", {});
    const { user } = await openNow("/now", { ...emptyNow(), any_time: [mine, other] });
    await screen.findByRole("link", { name: "Sort the shed" });
    await user.click(key("Mine"));
    expect(screen.getByText("Nothing planned for today")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Show everything" })).toBeNull();
  });

  test("a row that was just completed stays with its Undo, whatever the filter, until its Undo ends", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { user } = await openNow("/now?who=me", sampleNow, {
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: () => new Response(null, { status: 204 }),
    });
    await screen.findByRole("link", { name: "Take the recycling out" });
    act(() => screen.getByRole("checkbox", { name: "Done: Take the recycling out" }).click());
    await screen.findByRole("button", { name: "Undo done: Take the recycling out" });
    await user.click(key("Alex"));
    expect(screen.getByRole("button", { name: "Undo done: Take the recycling out" })).toBeVisible();
    expect(link("Book the boiler service")).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(7000));
    await waitFor(() => expect(link("Take the recycling out")).toBeNull());
  });

  test("a task changed elsewhere leaves the filtered list when it no longer matches, and one that now matches appears", async () => {
    const { box } = await openNow("/now?who=me");
    await screen.findByRole("link", { name: "Take the recycling out" });
    expect(nowTitles()).toEqual(["Take the recycling out", "Water the plants"]);
    box.now = {
      ...box.now,
      any_time: [
        { ...boiler, assignee: samMember },
        { ...plants, assignee: alex },
      ],
    };
    act(() => FakeWebSocket.all[0]!.receive({ type: "tasks.changed" }));
    await waitFor(() => expect(link("Book the boiler service")).not.toBeNull());
    expect(link("Water the plants")).toBeNull();
  });
});

// ---- the shell and the editor ------------------------------------------------------------------------------------

describe("the filter follows the member", () => {
  const navHref = (name: string) =>
    within(screen.getByRole("navigation", { name: "Main" }))
      .getByRole("link", { name })
      .getAttribute("href");

  test("the links to Now, Upcoming and All tasks carry Who and Room, and not Find or Sort", async () => {
    await start(`/tasks?q=bins&sort=az&who=me&room=${garage.id}`, "All tasks", {
      "GET /api/v1/tasks": () =>
        json(200, taskList([running(1, "Put the bins out", { assignee: samMember, room: garage })])),
    });
    await screen.findByRole("link", { name: "Put the bins out" });
    const carried = `?who=me&room=${garage.id}`;
    expect(navHref("Now")).toBe(`/now${carried}`);
    expect(navHref("Upcoming")).toBe(`/upcoming${carried}`);
    expect(navHref("All tasks")).toBe(`/tasks${carried}`);
    expect(navHref("House")).toBe("/house");
  });

  test("the header logo carries Who and Room like the navigation link to Now", async () => {
    await start(`/tasks?who=me&room=${garage.id}`, "All tasks", {
      "GET /api/v1/tasks": () =>
        json(200, taskList([running(1, "Put the bins out", { assignee: samMember, room: garage })])),
    });
    await screen.findByRole("link", { name: "Put the bins out" });
    expect(screen.getByRole("link", { name: "Homeganizr, Now" })).toHaveAttribute(
      "href",
      `/now?who=me&room=${garage.id}`,
    );
  });

  test("an unfiltered screen leaves the links plain", async () => {
    await openNow();
    await screen.findByRole("link", { name: "Take the recycling out" });
    expect(navHref("Now")).toBe("/now");
    expect(navHref("Upcoming")).toBe("/upcoming");
    expect(navHref("All tasks")).toBe("/tasks");
  });

  test("choosing a screen from the menu keeps the filter, and an editor way back returns to the filtered screen", async () => {
    const { user, location } = await openNow(`/now?who=${alex.id}`, sampleNow, {
      "GET /api/v1/upcoming": () =>
        json(
          200,
          upcoming([
            {
              date: "2026-12-11",
              entries: [upcomingEntry(4, "Book the boiler service", { assignee: alex, deadline: true })],
            },
          ]),
        ),
      [`GET /api/v1/tasks/${boiler.task_id}`]: () =>
        json(200, task(4, "Book the boiler service", { assignee_id: alex.id })),
      "POST /api/v1/schedule/preview": () => json(200, { sentence: "Once.", note: "", nextDates: [] }),
    });
    await screen.findByRole("link", { name: "Book the boiler service" });
    await user.click(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Upcoming" }));
    await screen.findByRole("heading", { level: 1, name: "Upcoming" });
    expect(location()).toBe(`/upcoming?who=${alex.id}`);
    expect(key("Alex")).toBeChecked();
    await user.click(await screen.findByRole("link", { name: "Book the boiler service" }));
    const back = await screen.findByRole("link", { name: /Back/ });
    expect(back).toHaveAttribute("href", `/upcoming?who=${alex.id}`);
    await user.click(back);
    await screen.findByRole("heading", { level: 1, name: "Upcoming" });
    expect(location()).toBe(`/upcoming?who=${alex.id}`);
    expect(key("Alex")).toBeChecked();
  });

  test("an editor opened from a filtered Now returns to it", async () => {
    const { user, location } = await openNow(`/now?room=${garage.id}`, sampleNow, {
      [`GET /api/v1/tasks/${gutters.task_id}`]: () => json(200, task(3, "Clean the gutters", { room_id: garage.id })),
      "POST /api/v1/schedule/preview": () => json(200, { sentence: "Once.", note: "", nextDates: [] }),
    });
    await user.click(await screen.findByRole("link", { name: "Clean the gutters" }));
    const back = await screen.findByRole("link", { name: /Back/ });
    expect(back).toHaveAttribute("href", `/now?room=${garage.id}`);
    await user.click(back);
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(location()).toBe(`/now?room=${garage.id}`);
  });
});

// ---- Upcoming ----------------------------------------------------------------------------------------------------

const vacuum = upcomingEntry(1, "Vacuum the stairs", { assignee: samMember });
const lights = upcomingEntry(2, "Put up the lights", { room: garage });
const recycling = projection(3, "Take out the recycling", { assignee: alex, room: kitchen });
const oven = upcomingEntry(4, "Clean the oven", { assignee: samMember, room: kitchen });
const sampleUpcoming = upcoming([
  { date: "2026-12-03", entries: [vacuum] },
  { date: "2026-12-05", entries: [lights] },
  { date: "2026-12-07", entries: [recycling] },
  { date: "2026-12-19", entries: [oven, projection(5, "Top up the salt")] },
]);
async function openUpcoming(path = "/upcoming", extra: Handlers = {}) {
  return start(path, "Upcoming", { "GET /api/v1/upcoming": () => json(200, sampleUpcoming), ...extra });
}
const dateHeadings = () =>
  screen
    .getAllByRole("heading", { level: 2 })
    .map((h) => h.textContent)
    .filter((text) => text !== "Calendar");
const calendarKeys = () =>
  within(screen.getByRole("navigation", { name: "Calendar" }))
    .queryAllByRole("button")
    .map((b) => b.textContent);

describe("Upcoming", () => {
  test("it has the same keys, in a panel beside the calendar, and says nothing with a count", async () => {
    await openUpcoming();
    await screen.findByRole("link", { name: "Vacuum the stairs" });
    expect(keys("Who")).toEqual(["Everyone", "Mine", "Alex", "Robin", "Nobody's"]);
    expect(keys("Room")).toEqual(["Any room", "Kitchen", "Garage"]);
    expect(screen.getByRole("form", { name: "Filter upcoming tasks" })).toBeVisible();
    expect(screen.getByRole("complementary", { name: "Filters and calendar" })).toBeVisible();
  });

  test("a date with nothing that matches is not listed and its calendar day is not a key", async () => {
    const { user, location } = await openUpcoming();
    await screen.findByRole("link", { name: "Vacuum the stairs" });
    expect(dateHeadings()).toEqual(["Tomorrow", "Saturday", "Monday", "Saturday"]);
    expect(calendarKeys()).toHaveLength(4);
    await user.click(key("Mine"));
    expect(location()).toBe("/upcoming?who=me");
    expect(dateHeadings()).toEqual(["Tomorrow", "Saturday"]);
    expect(link("Put up the lights")).toBeNull();
    expect(link("Clean the oven")).not.toBeNull();
    expect(calendarKeys()).toHaveLength(2);
    await user.click(key("Nobody's"));
    expect(dateHeadings()).toEqual(["Saturday", "Saturday"]); // the lights on the 5th, and the salt on the 19th
    expect(link("Top up the salt")).not.toBeNull();
    await user.click(key("Kitchen"));
    expect(location()).toBe(`/upcoming?who=none&room=${kitchen.id}`);
    expect(screen.getByText("Nothing coming up here")).toBeVisible();
    expect(calendarKeys()).toHaveLength(0);
  });

  test("a filter that leaves nothing says so in its own words, offers Show everything and Show everything clears it", async () => {
    const { user, location } = await openUpcoming(`/upcoming?who=${robin.id}`);
    expect(await screen.findByText("Nothing coming up here")).toBeVisible();
    expect(screen.getByText("Nothing planned for the next five weeks matches these filters.")).toBeVisible();
    expect(screen.queryByText("Nothing coming up")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show everything" }));
    expect(location()).toBe("/upcoming");
    expect(await screen.findByRole("link", { name: "Vacuum the stairs" })).toBeVisible();
    expect(key("Everyone")).toHaveFocus();
    await waitFor(() => expect(screen.getByText("Filters cleared. Showing everything.")).toBeInTheDocument());
  });

  test("when nothing is planned at all, the plain words stay and there is no Show everything key", async () => {
    const { user } = await openUpcoming("/upcoming", { "GET /api/v1/upcoming": () => json(200, upcoming([])) });
    await screen.findByText("Nothing coming up");
    await user.click(key("Mine"));
    expect(screen.getByText("Nothing coming up")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Show everything" })).toBeNull();
  });

  test("today's day on the calendar opens Now with the filter", async () => {
    await openUpcoming(`/upcoming?room=${kitchen.id}`);
    await screen.findByRole("link", { name: "Clean the oven" });
    const today = within(screen.getByRole("navigation", { name: "Calendar" })).getByRole("link");
    expect(today).toHaveAttribute("href", `/now?room=${kitchen.id}`);
  });

  test("a row waiting out its Undo stays, whatever the filter", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { user } = await openUpcoming("/upcoming?who=me", {
      [`POST /api/v1/occurrences/${vacuum.occurrence_id}/complete`]: () => new Response(null, { status: 204 }),
    });
    await screen.findByRole("link", { name: "Vacuum the stairs" });
    act(() => screen.getByRole("checkbox", { name: "Done early: Vacuum the stairs" }).click());
    await screen.findByRole("button", { name: "Undo done: Vacuum the stairs" });
    await user.click(key("Alex"));
    expect(screen.getByRole("button", { name: "Undo done: Vacuum the stairs" })).toBeVisible();
    expect(link("Take out the recycling")).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(7000));
    await waitFor(() => expect(link("Vacuum the stairs")).toBeNull());
  });
});

// ---- All tasks ---------------------------------------------------------------------------------------------------

const sampleTasks = taskList(
  [
    running(1, "Water the fiddle-leaf", { assignee: samMember }),
    running(2, "Wipe the fridge shelves", { room: kitchen }),
    running(3, "Put the bins out", { assignee: alex, room: kitchen }),
    running(4, "Sweep the garage", { room: garage }),
    running(5, "Zebra crossing", { assignee: samMember, room: kitchen }),
  ],
  [
    paused(8, "Water the garden beds", { assignee: samMember, room: kitchen }),
    paused(9, "Mow the lawn", { room: garage }),
  ],
);
async function openTasks(path = "/tasks") {
  return start(path, "All tasks", { "GET /api/v1/tasks": () => json(200, sampleTasks) });
}
const shownTitles = () =>
  screen
    .queryAllByRole("link")
    .map((l) => l.textContent)
    .filter((text) => !!text && sampleTasks.running.concat(sampleTasks.paused as never).some((t) => t.title === text));

describe("All tasks", () => {
  test("Find, Who and Room are one panel, Find first", async () => {
    await openTasks();
    await screen.findByRole("link", { name: "Put the bins out" });
    const form = screen.getByRole("form", { name: "Find and filter tasks" });
    expect(within(form).getByRole("searchbox", { name: "Find" })).toBeVisible();
    expect(within(form).getByRole("group", { name: "Who" })).toBeVisible();
    expect(within(form).getByRole("group", { name: "Room" })).toBeVisible();
    expect(form.firstElementChild).toContainElement(within(form).getByRole("searchbox", { name: "Find" }));
  });

  test("with no task at all the Who and Room keys are still there, and the chosen one is checked", async () => {
    await start("/tasks?who=me", "All tasks", { "GET /api/v1/tasks": () => json(200, taskList([])) });
    expect(await screen.findByText("No tasks yet")).toBeVisible();
    expect(key("Mine")).toBeChecked();
    expect(key("Everyone")).toBeVisible();
    expect(key("Kitchen")).toBeVisible();
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  test("Who and Room apply to Running and Paused, and a section left with nothing is hidden", async () => {
    const { user, location } = await openTasks();
    await screen.findByRole("link", { name: "Put the bins out" });
    await user.click(key("Mine"));
    expect(location()).toBe("/tasks?who=me");
    expect(shownTitles()).toEqual(["Water the fiddle-leaf", "Zebra crossing", "Water the garden beds"]);
    await user.click(key("Garage"));
    expect(location()).toBe(`/tasks?who=me&room=${garage.id}`);
    expect(screen.getByText("No tasks match")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Running" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Paused" })).toBeNull();
    await user.click(key("Any room"));
    await user.click(key("Nobody's"));
    expect(shownTitles()).toEqual(["Wipe the fridge shelves", "Sweep the garage", "Mow the lawn"]);
    await user.click(key("Everyone"));
    await user.click(key("Kitchen"));
    expect(shownTitles()).toEqual([
      "Wipe the fridge shelves",
      "Put the bins out",
      "Zebra crossing",
      "Water the garden beds",
    ]);
  });

  test("filters combine with Find and Sort, and all three are in the address", async () => {
    const { user, location } = await openTasks();
    await screen.findByRole("link", { name: "Put the bins out" });
    await user.click(key("Kitchen"));
    await user.click(screen.getByRole("radio", { name: "A to Z" }));
    await user.type(screen.getByRole("searchbox", { name: "Find" }), "the");
    expect(location()).toBe(`/tasks?q=the&sort=az&room=${kitchen.id}`);
    expect(shownTitles()).toEqual(["Put the bins out", "Wipe the fridge shelves", "Water the garden beds"]);
    // another choice keeps the typed word and the sort
    await user.click(key("Alex"));
    expect(location()).toBe(`/tasks?q=the&sort=az&who=${alex.id}&room=${kitchen.id}`);
    expect(shownTitles()).toEqual(["Put the bins out"]);
  });

  test("Show every task clears Find, Who and Room, keeps Sort, announces it and moves focus", async () => {
    const { user, location } = await openTasks(`/tasks?q=zzz&sort=az&who=none&room=${garage.id}`);
    expect(await screen.findByText("No tasks match")).toBeVisible();
    expect(screen.getByText("Try another word, or clear the filters to see every task.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Show every task" }));
    expect(location()).toBe("/tasks?sort=az");
    expect(screen.getByRole("searchbox", { name: "Find" })).toHaveValue("");
    expect(key("Everyone")).toBeChecked();
    expect(key("Everyone")).toHaveFocus();
    expect(screen.getByRole("radio", { name: "A to Z" })).toBeChecked();
    expect(shownTitles()).toHaveLength(7);
    await waitFor(() => expect(screen.getByText("Filters cleared. Showing everything.")).toBeInTheDocument());
  });

  test("an own id, a missing member and a missing room in the address are cleaned, keeping Find and Sort", async () => {
    const { location } = await openTasks(`/tasks?q=the&sort=az&who=${sam.member.id}&room=${id("b", 99)}`);
    await waitFor(() => expect(location()).toBe("/tasks?q=the&sort=az&who=me"));
    expect(screen.getByRole("searchbox", { name: "Find" })).toHaveValue("the");
    expect(key("Mine")).toBeChecked();
  });

  test("back undoes a filter choice and leaves what was typed", async () => {
    const { user, location, back } = await openTasks();
    await screen.findByRole("link", { name: "Put the bins out" });
    await user.type(screen.getByRole("searchbox", { name: "Find" }), "water");
    await user.click(key("Mine"));
    expect(location()).toBe("/tasks?q=water&who=me");
    act(() => back());
    // typing replaced its entry, so back lands on the address as it was typed
    await waitFor(() => expect(location()).toBe("/tasks?q=water"));
    expect(key("Everyone")).toBeChecked();
    expect(screen.getByRole("searchbox", { name: "Find" })).toHaveValue("water");
  });
});
