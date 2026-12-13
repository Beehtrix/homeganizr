import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager } from "@tanstack/react-query";
import type { components } from "../../api/gen/schema";
import { roomKeys } from "../../rooms/queries";
import { FakeWebSocket } from "../../test/fakeWebSocket";
import { json, mockSession, renderApp, sam } from "../../test/server";

type Room = components["schemas"]["Room"];

const kitchen: Room = { id: "0198b000-0000-7000-8000-000000000001", name: "Kitchen" };
const garage: Room = { id: "0198b000-0000-7000-8000-000000000002", name: "Garage" };
const attic: Room = { id: "0198b000-0000-7000-8000-000000000003", name: "Attic" };
const garden: Room = { id: "0198b000-0000-7000-8000-000000000004", name: "Garden" };
const four = [kitchen, garage, attic, garden];

const error = (status: number, code: string) => json(status, { code, message: "Server words." });

let server: ReturnType<typeof mockSession>;
afterEach(() => server.restore());

const count = (key: string) => server.requests.filter((request) => request === key).length;
const names = () =>
  within(screen.getByRole("region", { name: "Rooms" }))
    .getAllByRole("listitem")
    .map((item) => item.querySelector("[class*=name]")?.textContent ?? "");
const pressTwice = (button: HTMLElement) =>
  act(() => {
    button.click();
    button.click();
  });
function held<T extends Response>(answer: () => T) {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { release, handler: async () => (await wait, answer()) };
}

/** The House screen with `rooms` on the server, its live socket open. Extra handlers answer the writes. */
type Handlers = NonNullable<Parameters<typeof mockSession>[1]>;
type State = { rooms: Room[] };
async function open(rooms: Room[], extra: Handlers | ((state: State) => Handlers) = {}) {
  const state: State = { rooms: [...rooms] };
  server = mockSession(sam, {
    "GET /api/v1/rooms": () => json(200, state.rooms),
    ...(typeof extra === "function" ? extra(state) : extra),
  });
  const view = renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
  const socket = FakeWebSocket.all[0]!;
  act(() => socket.open());
  return { state, socket, user: userEvent.setup(), ...view };
}
/** The list has been drawn. */
const listed = () => screen.findByRole("button", { name: "Move Kitchen" });
const panel = () => screen.getByRole("region", { name: "Rooms" });
const addField = () => within(panel()).getByLabelText("Add a room");

test("it lists the rooms in the server's order, each with a handle, Rename and Remove", async () => {
  await open(four);
  await listed();
  expect(names()).toEqual(["Kitchen", "Garage", "Attic", "Garden"]);
  for (const room of four) {
    expect(screen.getByRole("button", { name: `Move ${room.name}` })).toBeVisible();
    expect(screen.getByRole("button", { name: `Rename ${room.name}` })).toBeVisible();
    expect(screen.getByRole("button", { name: `Remove ${room.name}` })).toBeVisible();
  }
  expect(screen.getByRole("button", { name: "Move Kitchen" })).toHaveAccessibleDescription(/up or down arrow/);
});

test("the screen's panels come in order: Rooms, Members, Language, Time format, Agents, Devices, then who is signed in", async () => {
  await open(four);
  await listed();
  const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
  expect(headings).toEqual(["Rooms", "Members", "Household", "Language", "Time format", "Agents", "Devices"]);
});

test("with no rooms it says so, and offers the add form", async () => {
  await open([]);
  expect(await screen.findByText("No rooms yet")).toBeVisible();
  expect(within(panel()).queryByRole("list")).toBeNull();
  expect(addField()).toBeVisible();
});

test("adding a room puts it last, empties the field, keeps focus there and announces it", async () => {
  const { state, user } = await open(four, {
    "POST /api/v1/rooms": async (request) => {
      const room = {
        id: "0198b000-0000-7000-8000-000000000005",
        name: ((await request.json()) as { name: string }).name,
      };
      state.rooms.push(room);
      return json(201, room);
    },
  });
  await listed();
  await user.type(addField(), "  Pool  ");
  await user.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(names()).toEqual(["Kitchen", "Garage", "Attic", "Garden", "Pool"]));
  expect(server.bodies["POST /api/v1/rooms"]).toEqual([{ name: "Pool" }]);
  expect(addField()).toHaveValue("");
  expect(addField()).toHaveFocus();
  expect(await within(panel()).findByText("Pool added.")).toBeInTheDocument();
});

test.each([
  [409, "room_name_taken", "There is already a room with that name. Pick another one."],
  [422, "invalid_name", "A room needs a name with at least one visible character, up to 40."],
  [409, "too_many_rooms", "The house cannot hold more than 100 rooms. Remove one to make space."],
  [500, "unavailable", "That did not work. Try again in a moment."],
])("adding: %i %s shows a plain note under the field, keeps the text and the focus", async (status, code, note) => {
  const { user } = await open(four, { "POST /api/v1/rooms": () => error(status, code) });
  await listed();
  await user.type(addField(), "kitchen");
  await user.click(screen.getByRole("button", { name: "Add" }));
  expect(await within(panel()).findByText(note)).toBeInTheDocument();
  expect(addField()).toHaveValue("kitchen");
  expect(addField()).toHaveFocus();
  expect(addField()).toBeInvalid();
  expect(addField()).toHaveAccessibleDescription(note);
  await user.type(addField(), "s"); // typing again takes the note away
  expect(within(panel()).queryByText(note)).toBeNull();
  expect(names()).toEqual(["Kitchen", "Garage", "Attic", "Garden"]);
});

test("adding a name of only spaces is refused with the same note, without asking the server", async () => {
  const { user } = await open(four);
  await listed();
  await user.type(addField(), "   {Enter}");
  expect(await within(panel()).findByText(/at least one visible character/)).toBeInTheDocument();
  expect(count("POST /api/v1/rooms")).toBe(0);
});

test("a name is trimmed and counted in characters: 40 emoji go to the server, 41 do not and get the note", async () => {
  const { user } = await open(four, (state) => ({
    "POST /api/v1/rooms": async (request) => {
      const room = {
        id: "0198b000-0000-7000-8000-000000000005",
        name: ((await request.json()) as { name: string }).name,
      };
      state.rooms.push(room);
      return json(201, room);
    },
  }));
  await listed();
  const forty = "🏠".repeat(40);
  await user.click(addField());
  await user.paste(`  ${forty}  `);
  expect(addField()).toHaveValue(`  ${forty}  `); // nothing is cut while typing
  await user.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(names()).toContain(forty));
  expect(server.bodies["POST /api/v1/rooms"]).toEqual([{ name: forty }]);

  await user.paste(`${forty}x`);
  await user.click(screen.getByRole("button", { name: "Add" }));
  expect(await within(panel()).findByText(/up to 40/)).toBeInTheDocument();
  expect(addField()).toHaveValue(`${forty}x`);
  expect(addField()).toHaveFocus();
  expect(addField()).toBeInvalid();
  expect(count("POST /api/v1/rooms")).toBe(1);
});

test("renaming: a name over 40 characters shows the note and sends nothing; the field stays filled and focused", async () => {
  const { user } = await open(four);
  await listed();
  await user.click(screen.getByRole("button", { name: "Rename Garage" }));
  const field = within(panel()).getByLabelText("Room name");
  await user.clear(field);
  await user.paste("y".repeat(41));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await within(panel()).findByText(/up to 40/)).toBeInTheDocument();
  expect(field).toHaveValue("y".repeat(41));
  expect(field).toHaveFocus();
  expect(count(`PATCH /api/v1/rooms/${garage.id}`)).toBe(0);
});

const composed = "\u00e9"; // é as one character
const decomposed = "e\u0301"; // e followed by a combining accent: one character once composed, as the server counts

test("adding: 40 accented letters typed as letter plus accent are 40 characters, as the server counts them", async () => {
  const { user } = await open(four, (state) => ({
    "POST /api/v1/rooms": async (request) => {
      const room = {
        id: "0198b000-0000-7000-8000-000000000005",
        name: ((await request.json()) as { name: string }).name,
      };
      state.rooms.push(room);
      return json(201, room);
    },
  }));
  await listed();
  await user.click(addField());
  await user.paste(decomposed.repeat(40));
  await user.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(names()).toContain(composed.repeat(40)));
  expect(server.bodies["POST /api/v1/rooms"]).toEqual([{ name: composed.repeat(40) }]);
  expect(within(panel()).queryByText(/up to 40/)).toBeNull();

  await user.paste(decomposed.repeat(41)); // one too many, however it is typed
  await user.click(screen.getByRole("button", { name: "Add" }));
  expect(await within(panel()).findByText(/up to 40/)).toBeInTheDocument();
  expect(count("POST /api/v1/rooms")).toBe(1);
});

test("renaming: 40 accented letters, composed or not, are sent; 41 are not", async () => {
  const { user } = await open(four, (state) => ({
    [`PATCH /api/v1/rooms/${garage.id}`]: async (request) => {
      const room = { id: garage.id, name: ((await request.json()) as { name: string }).name };
      state.rooms = state.rooms.map((r) => (r.id === room.id ? room : r));
      return json(200, room);
    },
  }));
  await listed();
  await user.click(screen.getByRole("button", { name: "Rename Garage" }));
  let field = within(panel()).getByLabelText("Room name");
  await user.clear(field);
  await user.paste(decomposed.repeat(41));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await within(panel()).findByText(/up to 40/)).toBeInTheDocument();
  expect(count(`PATCH /api/v1/rooms/${garage.id}`)).toBe(0);
  await user.clear(field);
  await user.paste(decomposed.repeat(40));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(names()).toContain(composed.repeat(40)));
  expect(server.bodies[`PATCH /api/v1/rooms/${garage.id}`]).toEqual([{ name: composed.repeat(40) }]);

  await user.click(screen.getByRole("button", { name: `Rename ${composed.repeat(40)}` }));
  field = within(panel()).getByLabelText("Room name");
  await user.clear(field);
  await user.paste(composed.repeat(41));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await within(panel()).findByText(/up to 40/)).toBeInTheDocument();
  expect(count(`PATCH /api/v1/rooms/${garage.id}`)).toBe(1);
});

test("adding: two presses send one request", async () => {
  const pool = { id: "0198b000-0000-7000-8000-000000000005", name: "Pool" };
  const answer = held(() => json(201, pool));
  const { user, state } = await open(four, (state) => ({
    "POST /api/v1/rooms": async () => {
      state.rooms.push(pool);
      return answer.handler();
    },
  }));
  void state;
  await listed();
  await user.type(addField(), "Pool");
  pressTwice(screen.getByRole("button", { name: "Add" }));
  answer.release();
  await waitFor(() => expect(names()).toContain("Pool"));
  expect(count("POST /api/v1/rooms")).toBe(1);
});

test("renaming in place: the form takes focus with the name selected; Save sends it, closes, and focus returns to Rename", async () => {
  const { user } = await open(four, (state) => ({
    [`PATCH /api/v1/rooms/${garage.id}`]: async (request) => {
      const room = { id: garage.id, name: ((await request.json()) as { name: string }).name };
      state.rooms = state.rooms.map((r) => (r.id === room.id ? room : r));
      return json(200, room);
    },
  }));
  await listed();
  await user.click(screen.getByRole("button", { name: "Rename Garage" }));
  const field = within(panel()).getByLabelText("Room name");
  expect(field).toHaveFocus();
  expect(field).toHaveValue("Garage");
  await user.clear(field);
  await user.type(field, " Workshop ");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(names()).toEqual(["Kitchen", "Workshop", "Attic", "Garden"]));
  expect(server.bodies[`PATCH /api/v1/rooms/${garage.id}`]).toEqual([{ name: "Workshop" }]);
  expect(screen.getByRole("button", { name: "Rename Workshop" })).toHaveFocus();
  expect(await within(panel()).findByText("Renamed to Workshop.")).toBeInTheDocument();
});

test("renaming to the same name closes the form without a request", async () => {
  const { user } = await open(four);
  await listed();
  await user.click(screen.getByRole("button", { name: "Rename Garage" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByRole("button", { name: "Rename Garage" })).toHaveFocus();
  expect(server.requests.some((request) => request.startsWith("PATCH"))).toBe(false);
});

test("Cancel and Escape close the form, send nothing and give focus back to Rename", async () => {
  const { user } = await open(four);
  await listed();
  await user.click(screen.getByRole("button", { name: "Rename Garage" }));
  await user.type(within(panel()).getByLabelText("Room name"), " extra");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(names()).toEqual(["Kitchen", "Garage", "Attic", "Garden"]);
  expect(screen.getByRole("button", { name: "Rename Garage" })).toHaveFocus();

  await user.click(screen.getByRole("button", { name: "Rename Garage" }));
  await user.type(within(panel()).getByLabelText("Room name"), " extra{Escape}");
  expect(within(panel()).queryByLabelText("Room name")).toBeNull();
  expect(names()).toEqual(["Kitchen", "Garage", "Attic", "Garden"]);
  expect(screen.getByRole("button", { name: "Rename Garage" })).toHaveFocus();
  expect(server.requests.some((request) => request.startsWith("PATCH"))).toBe(false);
});

test.each([
  [409, "room_name_taken", "There is already a room with that name. Pick another one."],
  [422, "invalid_name", "A room needs a name with at least one visible character, up to 40."],
])("renaming: %i %s shows a plain note under the field, keeps the text and the focus", async (status, code, note) => {
  const { user } = await open(four, { [`PATCH /api/v1/rooms/${garage.id}`]: () => error(status, code) });
  await listed();
  await user.click(screen.getByRole("button", { name: "Rename Garage" }));
  const field = within(panel()).getByLabelText("Room name");
  await user.clear(field);
  await user.type(field, "Kitchen");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await within(panel()).findByText(note)).toBeInTheDocument();
  expect(field).toHaveValue("Kitchen");
  expect(field).toHaveFocus();
  expect(field).toBeInvalid();
});

test("renaming a room someone else removed is not an error: the form closes and the list refreshes", async () => {
  const { user, state } = await open(four, {
    [`PATCH /api/v1/rooms/${garage.id}`]: () => error(404, "room_not_found"),
  });
  await listed();
  state.rooms = [kitchen, attic, garden];
  await user.click(screen.getByRole("button", { name: "Rename Garage" }));
  await user.type(within(panel()).getByLabelText("Room name"), "x");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(names()).toEqual(["Kitchen", "Attic", "Garden"]));
  expect(within(panel()).queryByLabelText("Room name")).toBeNull();
  expect(count("GET /api/v1/rooms")).toBe(2);
});

test("renaming: two presses on Save send one request", async () => {
  const answer = held(() => json(200, { id: garage.id, name: "Shed" }));
  const { user } = await open(four, (state) => ({
    [`PATCH /api/v1/rooms/${garage.id}`]: async () => {
      state.rooms = state.rooms.map((r) => (r.id === garage.id ? { ...r, name: "Shed" } : r));
      return answer.handler();
    },
  }));
  await listed();
  await user.click(screen.getByRole("button", { name: "Rename Garage" }));
  const field = within(panel()).getByLabelText("Room name");
  await user.clear(field);
  await user.type(field, "Shed");
  pressTwice(screen.getByRole("button", { name: "Save" }));
  answer.release();
  await waitFor(() => expect(names()).toContain("Shed"));
  expect(count(`PATCH /api/v1/rooms/${garage.id}`)).toBe(1);
});

test("removing asks first, naming the room; Keep it sends nothing and returns focus to the key", async () => {
  const { user } = await open(four);
  await listed();
  await user.click(screen.getByRole("button", { name: "Remove Garage" }));
  const dialog = await screen.findByRole("dialog", { name: "Remove Garage?" });
  expect(within(dialog).getByText("Tasks in this room keep going, just without a room.")).toBeInTheDocument();
  expect(within(dialog).getByRole("button", { name: "Keep it" })).toHaveFocus();
  await user.click(within(dialog).getByRole("button", { name: "Keep it" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(names()).toEqual(["Kitchen", "Garage", "Attic", "Garden"]);
  expect(screen.getByRole("button", { name: "Remove Garage" })).toHaveFocus();
  expect(server.requests.some((request) => request.startsWith("DELETE"))).toBe(false);
});

test("removing: Remove room deletes it, announces it, and focus goes to the next row's Rename key", async () => {
  const { user } = await open(four, (state) => ({
    [`DELETE /api/v1/rooms/${garage.id}`]: () => {
      state.rooms = state.rooms.filter((r) => r.id !== garage.id);
      return new Response(null, { status: 204 });
    },
  }));
  await listed();
  await user.click(screen.getByRole("button", { name: "Remove Garage" }));
  await user.click(await screen.findByRole("button", { name: "Remove room" }));
  await waitFor(() => expect(names()).toEqual(["Kitchen", "Attic", "Garden"]));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: "Rename Attic" })).toHaveFocus();
  expect(await within(panel()).findByText("Garage removed.")).toBeInTheDocument();
});

test("removing the last row of the list moves focus to the one before it; removing the only room moves it to the add field", async () => {
  const { user } = await open([kitchen, garage], (state) => ({
    [`DELETE /api/v1/rooms/${garage.id}`]: () => {
      state.rooms = state.rooms.filter((r) => r.id !== garage.id);
      return new Response(null, { status: 204 });
    },
    [`DELETE /api/v1/rooms/${kitchen.id}`]: () => {
      state.rooms = state.rooms.filter((r) => r.id !== kitchen.id);
      return new Response(null, { status: 204 });
    },
  }));
  await listed();
  await user.click(screen.getByRole("button", { name: "Remove Garage" }));
  await user.click(await screen.findByRole("button", { name: "Remove room" }));
  await waitFor(() => expect(names()).toEqual(["Kitchen"]));
  expect(screen.getByRole("button", { name: "Rename Kitchen" })).toHaveFocus();
  await user.click(screen.getByRole("button", { name: "Remove Kitchen" }));
  await user.click(await screen.findByRole("button", { name: "Remove room" }));
  expect(await screen.findByText("No rooms yet")).toBeVisible();
  expect(addField()).toHaveFocus();
});

test("removing a room someone else already removed is not an error: the list refreshes and the dialog closes", async () => {
  const { user, state } = await open(four, {
    [`DELETE /api/v1/rooms/${garage.id}`]: () => error(404, "room_not_found"),
  });
  await listed();
  state.rooms = [kitchen, attic, garden];
  await user.click(screen.getByRole("button", { name: "Remove Garage" }));
  await user.click(await screen.findByRole("button", { name: "Remove room" }));
  await waitFor(() => expect(names()).toEqual(["Kitchen", "Attic", "Garden"]));
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("removing: another failure keeps the dialog open with a plain note", async () => {
  const { user } = await open(four, { [`DELETE /api/v1/rooms/${garage.id}`]: () => error(500, "unavailable") });
  await listed();
  await user.click(screen.getByRole("button", { name: "Remove Garage" }));
  await user.click(await screen.findByRole("button", { name: "Remove room" }));
  expect(await screen.findByText("That did not work. Try again in a moment.")).toBeInTheDocument();
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(names()).toContain("Garage");
});

test("removing: two presses on Remove room send one request", async () => {
  const answer = held(() => new Response(null, { status: 204 }));
  const { user } = await open(four, (state) => ({
    [`DELETE /api/v1/rooms/${garage.id}`]: async () => {
      state.rooms = state.rooms.filter((r) => r.id !== garage.id);
      return answer.handler();
    },
  }));
  await listed();
  await user.click(screen.getByRole("button", { name: "Remove Garage" }));
  pressTwice(await screen.findByRole("button", { name: "Remove room" }));
  answer.release();
  await waitFor(() => expect(names()).not.toContain("Garage"));
  expect(count(`DELETE /api/v1/rooms/${garage.id}`)).toBe(1);
});

/** What the server does with a reorder: the household's order becomes the one asked for. */
function reorderState(state: State, ids: string[]): Room[] {
  state.rooms = ids.map((id) => state.rooms.find((r) => r.id === id)!);
  return state.rooms;
}
const handle = (name: string) => screen.getByRole("button", { name: `Move ${name}` });

test("the handle moves a room with the arrow keys at once, announces the place, and keeps focus on it", async () => {
  const answer = held(() => json(200, [garage, kitchen, attic, garden]));
  const { user } = await open(four, (state) => ({
    "PUT /api/v1/room-order": async (request) => {
      reorderState(state, ((await request.json()) as { roomIds: string[] }).roomIds);
      return answer.handler();
    },
  }));
  await listed();
  handle("Kitchen").focus();
  await user.keyboard("{ArrowDown}");
  expect(names()).toEqual(["Garage", "Kitchen", "Attic", "Garden"]); // before the server answered
  expect(handle("Kitchen")).toHaveFocus();
  expect(await within(panel()).findByText("Kitchen, position 2 of 4")).toBeInTheDocument();
  answer.release();
  await waitFor(() =>
    expect(server.bodies["PUT /api/v1/room-order"]).toEqual([
      { roomIds: [garage.id, kitchen.id, attic.id, garden.id] },
    ]),
  );
  expect(names()).toEqual(["Garage", "Kitchen", "Attic", "Garden"]);
});

test("Home and End send a room to the first or last place; the ends do nothing past themselves", async () => {
  const { user } = await open(four, (state) => ({
    "PUT /api/v1/room-order": async (request) =>
      json(200, reorderState(state, ((await request.json()) as { roomIds: string[] }).roomIds)),
  }));
  await listed();
  handle("Kitchen").focus();
  await user.keyboard("{ArrowUp}");
  expect(count("PUT /api/v1/room-order")).toBe(0);
  await user.keyboard("{End}");
  await waitFor(() => expect(names()).toEqual(["Garage", "Attic", "Garden", "Kitchen"]));
  expect(handle("Kitchen")).toHaveFocus();
  expect(await within(panel()).findByText("Kitchen, position 4 of 4")).toBeInTheDocument();
  await waitFor(() => expect(count("PUT /api/v1/room-order")).toBe(1)); // after the pause
  await user.keyboard("{Home}");
  await waitFor(() => expect(names()).toEqual(["Kitchen", "Garage", "Attic", "Garden"]));
  await waitFor(() => expect(count("PUT /api/v1/room-order")).toBe(2));
});

test("presses made while a request is on its way become one next request with the latest order", async () => {
  const first = held(() => json(200, [garage, kitchen, attic, garden]));
  let calls = 0;
  const { user } = await open(four, (state) => ({
    "PUT /api/v1/room-order": async (request) => {
      calls += 1;
      const ids = ((await request.json()) as { roomIds: string[] }).roomIds;
      reorderState(state, ids);
      return calls === 1 ? first.handler() : json(200, state.rooms);
    },
  }));
  await listed();
  handle("Kitchen").focus();
  await user.keyboard("{ArrowDown}"); // goes out at once
  await waitFor(() => expect(count("PUT /api/v1/room-order")).toBe(1));
  await user.keyboard("{ArrowDown}{ArrowDown}{ArrowUp}{ArrowDown}"); // four more presses while it is held
  expect(names()).toEqual(["Garage", "Attic", "Garden", "Kitchen"]);
  await act(async () => {});
  expect(count("PUT /api/v1/room-order")).toBe(1); // nothing was sent in parallel
  first.release();
  await waitFor(() => expect(count("PUT /api/v1/room-order")).toBe(2));
  expect(server.bodies["PUT /api/v1/room-order"]![1]).toEqual({
    roomIds: [garage.id, attic.id, garden.id, kitchen.id],
  });
  await waitFor(() => expect(names()).toEqual(["Garage", "Attic", "Garden", "Kitchen"]));
  await act(async () => {});
  expect(count("PUT /api/v1/room-order")).toBe(2); // one request for all of the held presses
});

test.each([
  [409, "rooms_changed", "The rooms were changed by someone else, so the list is shown as it is now."],
  [500, "unavailable", "The new order could not be saved, so the list is shown as it is now."],
])(
  "a refused reorder (%i %s) puts the list back to what the server holds, with a plain note",
  async (status, code, note) => {
    const { user, state } = await open(four, { "PUT /api/v1/room-order": () => error(status, code) });
    await listed();
    state.rooms = [kitchen, garage, attic, garden, { id: "0198b000-0000-7000-8000-000000000009", name: "Cellar" }];
    handle("Kitchen").focus();
    await user.keyboard("{ArrowDown}");
    expect(await within(panel()).findByText(note)).toBeInTheDocument();
    await waitFor(() => expect(names()).toEqual(["Kitchen", "Garage", "Attic", "Garden", "Cellar"]));
    expect(count("GET /api/v1/rooms")).toBe(2);
  },
);

test("holding an arrow key sends the order once the key is let go: 30 quick moves, few requests, the last carries the final order", async () => {
  const six = [
    ...four,
    { id: "0198b000-0000-7000-8000-000000000005", name: "Cellar" },
    { id: "0198b000-0000-7000-8000-000000000006", name: "Porch" },
  ];
  const { user, state } = await open(six, (st) => ({
    "PUT /api/v1/room-order": async (request) =>
      json(200, reorderState(st, ((await request.json()) as { roomIds: string[] }).roomIds)),
  }));
  await listed();
  handle("Kitchen").focus();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const typing = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    for (let i = 0; i < 30; i++) {
      await typing.keyboard(i % 10 < 5 ? "{ArrowDown}" : "{ArrowUp}");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30); // key repeat
      });
    }
    expect(count("PUT /api/v1/room-order")).toBe(0); // still being held
    const final = names();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(count("PUT /api/v1/room-order")).toBeLessThanOrEqual(2);
    expect(count("PUT /api/v1/room-order")).toBeGreaterThanOrEqual(1);
    const sent = server.bodies["PUT /api/v1/room-order"]!;
    expect(sent[sent.length - 1]).toEqual({ roomIds: final.map((n) => six.find((r) => r.name === n)!.id) });
    expect(state.rooms.map((r) => r.name)).toEqual(final);
  } finally {
    vi.useRealTimers();
  }
  void user;
});

test("a waiting order is sent when the screen is left, and when the page is hidden", async () => {
  const { user } = await open(four, (state) => ({
    "PUT /api/v1/room-order": async (request) =>
      json(200, reorderState(state, ((await request.json()) as { roomIds: string[] }).roomIds)),
  }));
  await listed();
  handle("Kitchen").focus();
  await user.keyboard("{ArrowDown}");
  const before = Date.now();
  await user.click(screen.getAllByRole("link", { name: "Now" })[0]!);
  await waitFor(() => expect(count("PUT /api/v1/room-order")).toBe(1), { interval: 5 });
  expect(Date.now() - before).toBeLessThan(250); // at once, not after the pause
  expect(server.bodies["PUT /api/v1/room-order"]![0]).toEqual({
    roomIds: [garage.id, kitchen.id, attic.id, garden.id],
  });
  await user.click(screen.getAllByRole("link", { name: "House" })[0]!);
  await listed();
  handle("Kitchen").focus();
  await user.keyboard("{ArrowDown}");
  expect(count("PUT /api/v1/room-order")).toBe(1);
  const hiddenAt = Date.now();
  act(() => window.dispatchEvent(new Event("pagehide")));
  await waitFor(() => expect(count("PUT /api/v1/room-order")).toBe(2), { interval: 5 });
  expect(Date.now() - hiddenAt).toBeLessThan(250);
});

const signal = (socket: FakeWebSocket) => act(() => socket.receive({ type: "rooms.changed" }));

test("a live signal reads the list again, and an open rename form keeps what was typed", async () => {
  const { user, socket, state } = await open(four);
  await listed();
  await user.click(screen.getByRole("button", { name: "Rename Garage" }));
  const field = within(panel()).getByLabelText("Room name");
  await user.clear(field);
  await user.type(field, "Work");
  const pool = { id: "0198b000-0000-7000-8000-000000000005", name: "Pool" };
  state.rooms = [pool, kitchen, { ...garage, name: "Garage 2" }, garden];
  signal(socket);
  await waitFor(() => expect(within(panel()).getByText("Pool")).toBeInTheDocument());
  expect(count("GET /api/v1/rooms")).toBe(2);
  expect(within(panel()).getByLabelText("Room name")).toBe(field); // the same field, not a new one
  expect(field).toHaveValue("Work");
  expect(field).toHaveFocus();
  expect(within(panel()).queryByText("Attic")).toBeNull();
});

test("a live signal about the room being renamed here, removed elsewhere, closes the form with its row", async () => {
  const { user, socket, state } = await open(four);
  await listed();
  await user.click(screen.getByRole("button", { name: "Rename Garage" }));
  state.rooms = [kitchen, attic, garden];
  signal(socket);
  await waitFor(() => expect(names()).toEqual(["Kitchen", "Attic", "Garden"]));
  expect(within(panel()).queryByLabelText("Room name")).toBeNull();
});

test("a read that was on its way when a newer signal came is not the one that lands", async () => {
  const gate = held(() => json(200, []));
  let reads = 0;
  const { socket, state } = await open(four, (state) => ({
    "GET /api/v1/rooms": async () => {
      reads += 1;
      const snapshot = [...state.rooms];
      if (reads === 2) await gate.handler(); // the read the first signal starts, held
      return json(200, snapshot);
    },
  }));
  await listed();
  signal(socket); // read 2, with the old list, held
  await waitFor(() => expect(reads).toBe(2));
  const pool = { id: "0198b000-0000-7000-8000-000000000005", name: "Pool" };
  state.rooms = [...four, pool];
  signal(socket); // read 3, with the new list
  await waitFor(() => expect(names()).toContain("Pool"));
  gate.release(); // the old read answers late
  await act(async () => {});
  expect(names()).toEqual(["Kitchen", "Garage", "Attic", "Garden", "Pool"]);
});

/** A promise the test resolves when it wants. */
function gate() {
  let open: () => void = () => undefined;
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { open, passed };
}
/** How many times the rooms entry has taken a list from a read. */
const listReads = (client: ReturnType<typeof renderApp>["client"]) =>
  client.getQueryState(roomKeys.list)?.dataUpdateCount ?? 0;

test("a live signal that arrives while this device's reorder is on its way is read, under this device's order, and the list is read when it settles", async () => {
  const commit = gate();
  const { user, socket, state } = await open(four, (state) => ({
    "PUT /api/v1/room-order": async (request) => {
      const ids = ((await request.json()) as { roomIds: string[] }).roomIds;
      await commit.passed; // not saved yet
      return json(200, reorderState(state, ids));
    },
  }));
  await listed();
  handle("Kitchen").focus();
  await user.keyboard("{ArrowDown}");
  await waitFor(() => expect(count("PUT /api/v1/room-order")).toBe(1));
  // Somebody else renames Garage before our reorder is saved: the read that follows has their name and the old order.
  state.rooms = state.rooms.map((r) => (r.id === garage.id ? { ...r, name: "Shed" } : r));
  signal(socket);
  await waitFor(() => expect(names()).toContain("Shed")); // the signal was read
  expect(names()).toEqual(["Shed", "Kitchen", "Attic", "Garden"]); // and our order is laid over it while it is pending
  commit.open();
  await waitFor(() => expect(count("GET /api/v1/rooms")).toBe(3));
  await waitFor(() => expect(names()).toEqual(["Shed", "Kitchen", "Attic", "Garden"]));
});

test("a rename's answer that comes after a newer name arrived by signal does not bring the older name back", async () => {
  const answer = held(() => json(200, { id: garage.id, name: "Workshop" }));
  let down = false;
  const { user, socket, state, client } = await open(four, (state) => ({
    "GET /api/v1/rooms": () => (down ? error(500, "unavailable") : json(200, state.rooms)),
    [`PATCH /api/v1/rooms/${garage.id}`]: async () => {
      state.rooms = state.rooms.map((r) => (r.id === garage.id ? { ...r, name: "Workshop" } : r));
      return answer.handler();
    },
  }));
  await listed();
  await user.click(screen.getByRole("button", { name: "Rename Garage" }));
  const field = within(panel()).getByLabelText("Room name");
  await user.clear(field);
  await user.type(field, "Workshop{Enter}");
  await waitFor(() => expect(count(`PATCH /api/v1/rooms/${garage.id}`)).toBe(1));
  state.rooms = state.rooms.map((r) => (r.id === garage.id ? { ...r, name: "Shed" } : r)); // another member, after ours
  signal(socket);
  await waitFor(() => expect(listReads(client)).toBe(2)); // the signal's read has landed
  down = true; // and the read after our answer fails, so only what the entry holds can show
  answer.release();
  await waitFor(() => expect(within(panel()).queryByLabelText("Room name")).toBeNull());
  await waitFor(() => expect(count("GET /api/v1/rooms")).toBe(3));
  expect(names()).toEqual(["Kitchen", "Shed", "Attic", "Garden"]);
});

test("a signal during the very first read is followed by a read that started after it", async () => {
  const first = gate();
  let reads = 0;
  const pool = { id: "0198b000-0000-7000-8000-000000000005", name: "Pool" };
  const { socket, state } = await open(four, (state) => ({
    "GET /api/v1/rooms": async () => {
      reads += 1;
      const snapshot = [...state.rooms];
      if (reads === 1) await first.passed; // the first read, with the list before Pool, held
      return json(200, snapshot);
    },
  }));
  await waitFor(() => expect(reads).toBe(1));
  expect(within(panel()).getByText("Loading the rooms…")).toBeInTheDocument();
  state.rooms = [...four, pool];
  signal(socket);
  first.open(); // the old read answers
  await waitFor(() => expect(names()).toEqual(["Kitchen", "Garage", "Attic", "Garden", "Pool"]));
  expect(reads).toBe(2);
});

test("an add that settles during the very first read is followed by a read that started after it", async () => {
  const first = gate();
  let reads = 0;
  const pool = { id: "0198b000-0000-7000-8000-000000000005", name: "Pool" };
  const { user } = await open(four, (state) => ({
    "GET /api/v1/rooms": async () => {
      reads += 1;
      const snapshot = [...state.rooms];
      if (reads === 1) await first.passed;
      return json(200, snapshot);
    },
    "POST /api/v1/rooms": () => {
      state.rooms.push(pool);
      return json(201, pool);
    },
  }));
  await waitFor(() => expect(reads).toBe(1));
  await user.type(addField(), "Pool{Enter}");
  expect(await within(panel()).findByText("Pool added.")).toBeInTheDocument();
  first.open();
  await waitFor(() => expect(names()).toEqual(["Kitchen", "Garage", "Attic", "Garden", "Pool"]));
  expect(reads).toBe(2);
});

test("a saved reorder whose following read fails keeps the saved order; the rooms entry holds only what the server's list said", async () => {
  let down = false;
  const { user, client } = await open(four, (state) => ({
    "GET /api/v1/rooms": () => (down ? error(500, "unavailable") : json(200, state.rooms)),
    "PUT /api/v1/room-order": async (request) => {
      const rooms = reorderState(state, ((await request.json()) as { roomIds: string[] }).roomIds);
      down = true;
      return json(200, rooms);
    },
  }));
  await listed();
  handle("Kitchen").focus();
  await user.keyboard("{ArrowDown}");
  await waitFor(() => expect(count("GET /api/v1/rooms")).toBe(2));
  await waitFor(() => expect(client.getQueryState(roomKeys.list)?.status).toBe("error"));
  expect(names()).toEqual(["Garage", "Kitchen", "Attic", "Garden"]); // the order the server gave, not the one before it
  expect(client.getQueryData(roomKeys.list)).toEqual(four); // the entry is the last list read, never written by hand
  expect(within(panel()).queryByText(/could not be saved/)).toBeNull();
});

test("a newer order read while this device's reorder was on its way is not overwritten by that reorder's late answer, even when the next read fails", async () => {
  const answer = held(() => json(200, [garage, kitchen, attic, garden]));
  let down = false;
  const { user, socket, state, client } = await open(four, (state) => ({
    "GET /api/v1/rooms": () => (down ? error(500, "unavailable") : json(200, [...state.rooms])),
    "PUT /api/v1/room-order": async (request) => {
      reorderState(state, ((await request.json()) as { roomIds: string[] }).roomIds); // saved at once, answer held
      return answer.handler();
    },
  }));
  await listed();
  handle("Kitchen").focus();
  await user.keyboard("{ArrowDown}");
  await waitFor(() => expect(count("PUT /api/v1/room-order")).toBe(1));
  state.rooms = [...four]; // another device puts Kitchen back on top, after ours was saved
  signal(socket);
  await waitFor(() => expect(listReads(client)).toBe(2)); // that newer order has been read
  expect(names()).toEqual(["Garage", "Kitchen", "Attic", "Garden"]); // ours shows while its request is out
  down = true;
  answer.release(); // our late answer, then a failed read
  await waitFor(() => expect(count("GET /api/v1/rooms")).toBe(3));
  await waitFor(() => expect(client.getQueryState(roomKeys.list)?.status).toBe("error"));
  expect(names()).toEqual(["Kitchen", "Garage", "Attic", "Garden"]);
});

test("a reorder answered after the session changed does not reach the next session's list, and its queued order is not sent", async () => {
  const user = userEvent.setup();
  const answer = held(() => json(200, [garage, kitchen, attic, garden]));
  const other = [
    { id: "0198b000-0000-7000-8000-0000000000a1", name: "Studio" },
    { id: "0198b000-0000-7000-8000-0000000000a2", name: "Loft" },
  ];
  const house = { rooms: [...four] };
  server = mockSession(sam, {
    "GET /api/v1/rooms": () => json(200, house.rooms),
    "PUT /api/v1/room-order": answer.handler,
    "DELETE /api/v1/session": () => new Response(null, { status: 204 }),
    "POST /api/v1/session": () => json(200, sam),
  });
  renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await listed();
  handle("Kitchen").focus();
  await user.keyboard("{ArrowDown}");
  await waitFor(() => expect(count("PUT /api/v1/room-order")).toBe(1));
  await user.keyboard("{ArrowDown}"); // wanted, behind the first
  await user.click(screen.getAllByRole("button", { name: "Sign out" })[0]!);
  await screen.findByRole("heading", { level: 1, name: "Welcome home" });
  house.rooms = other; // the next household
  await user.type(screen.getByLabelText("Email"), "sam@example.com");
  await user.type(screen.getByLabelText("Password"), "correct horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("heading", { level: 1, name: "Now" });
  await user.click(screen.getAllByRole("link", { name: "House" })[0]!);
  await screen.findByText("Studio");
  answer.release();
  await act(async () => {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(names()).toEqual(["Studio", "Loft"]);
  expect(count("PUT /api/v1/room-order")).toBe(1); // the queued order never left
  expect(count("GET /api/v1/rooms")).toBe(2); // and no read was asked by the old session's end
});

test("leaving House and coming back while a reorder is on its way keeps one queue: the later press waits for the earlier request", async () => {
  const first = held(() => json(200, [garage, kitchen, attic, garden]));
  let calls = 0;
  const { user } = await open(four, (state) => ({
    "PUT /api/v1/room-order": async (request) => {
      calls += 1;
      const ids = ((await request.json()) as { roomIds: string[] }).roomIds;
      if (calls === 1) await first.handler();
      reorderState(state, ids);
      return json(200, state.rooms);
    },
  }));
  await listed();
  handle("Kitchen").focus();
  await user.keyboard("{ArrowDown}");
  await waitFor(() => expect(count("PUT /api/v1/room-order")).toBe(1));
  await user.click(screen.getAllByRole("link", { name: "Now" })[0]!);
  await screen.findByRole("heading", { level: 1, name: "Now" });
  await user.click(screen.getAllByRole("link", { name: "House" })[0]!);
  await listed();
  expect(names()).toEqual(["Garage", "Kitchen", "Attic", "Garden"]); // the order of this device still shows
  handle("Kitchen").focus();
  await user.keyboard("{ArrowDown}");
  await act(async () => {});
  expect(count("PUT /api/v1/room-order")).toBe(1); // not sent while the earlier one is out
  first.release();
  await waitFor(() => expect(count("PUT /api/v1/room-order")).toBe(2));
  expect(server.bodies["PUT /api/v1/room-order"]![1]).toEqual({
    roomIds: [garage.id, attic.id, kitchen.id, garden.id],
  });
  await waitFor(() => expect(names()).toEqual(["Garage", "Attic", "Kitchen", "Garden"]));
});

test("a reorder that fails when the read that follows fails too puts the last known server order back, with the plain note", async () => {
  let down = false;
  const { user } = await open(four, {
    "GET /api/v1/rooms": () => (down ? error(500, "unavailable") : json(200, four)),
    "PUT /api/v1/room-order": () => {
      down = true;
      return error(500, "unavailable");
    },
  });
  await listed();
  handle("Kitchen").focus();
  await user.keyboard("{ArrowDown}");
  expect(
    await within(panel()).findByText("The new order could not be saved, so the list is shown as it is now."),
  ).toBeInTheDocument();
  await waitFor(() => expect(count("GET /api/v1/rooms")).toBe(2));
  expect(names()).toEqual(["Kitchen", "Garage", "Attic", "Garden"]);
});

describe("the note about a reorder", () => {
  const changed = "The rooms were changed by someone else, so the list is shown as it is now.";
  async function refused() {
    const { user, state, socket } = await open(four, {
      "PUT /api/v1/room-order": () => error(409, "rooms_changed"),
      "POST /api/v1/rooms": () => json(201, { id: "0198b000-0000-7000-8000-000000000009", name: "Cellar" }),
      [`PATCH /api/v1/rooms/${kitchen.id}`]: () => json(200, { ...kitchen, name: "Pantry" }),
      [`DELETE /api/v1/rooms/${garage.id}`]: () => new Response(null, { status: 204 }),
    });
    await listed();
    handle("Kitchen").focus();
    await user.keyboard("{ArrowDown}");
    await within(panel()).findByText(changed);
    await waitFor(() => expect(count("GET /api/v1/rooms")).toBe(2));
    await act(async () => {});
    return { user, state, socket };
  }

  test("goes when the list is read again after it was shown", async () => {
    const { socket } = await refused();
    expect(within(panel()).getByText(changed)).toBeInTheDocument(); // the read the refusal asked for does not clear it
    signal(socket);
    await waitFor(() => expect(within(panel()).queryByText(changed)).toBeNull());
  });

  test("goes when a room is added", async () => {
    const { user } = await refused();
    await user.type(addField(), "Cellar{Enter}");
    await waitFor(() => expect(within(panel()).queryByText(changed)).toBeNull());
  });

  test("goes when a room is renamed", async () => {
    const { user } = await refused();
    await user.click(screen.getByRole("button", { name: "Rename Kitchen" }));
    await user.keyboard("{Control>}a{/Control}Pantry{Enter}");
    await waitFor(() => expect(within(panel()).queryByText(changed)).toBeNull());
  });

  test("goes when a room is removed", async () => {
    const { user } = await refused();
    await user.click(screen.getByRole("button", { name: "Remove Garage" }));
    await user.click(await screen.findByRole("button", { name: "Remove room" }));
    await waitFor(() => expect(within(panel()).queryByText(changed)).toBeNull());
  });
});

test("the removal dialog closes by itself when its room was removed elsewhere, and focus goes to a neighbour", async () => {
  const { user, state, socket } = await open(four);
  await listed();
  await user.click(screen.getByRole("button", { name: "Remove Garage" }));
  await screen.findByRole("dialog");
  state.rooms = [kitchen, attic, garden];
  signal(socket);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(names()).toEqual(["Kitchen", "Attic", "Garden"]);
  await waitFor(() => expect(screen.getByRole("button", { name: "Rename Attic" })).toHaveFocus());
  expect(count(`DELETE /api/v1/rooms/${garage.id}`)).toBe(0);
});

const busy = (element: HTMLElement) => expect(element).toHaveAttribute("aria-disabled", "true");

test("while an add is on its way its field and key are busy: typing and pressing again do nothing, and its answer clears what was sent", async () => {
  const pool = { id: "0198b000-0000-7000-8000-000000000005", name: "Pool" };
  const answer = held(() => json(201, pool));
  const { user } = await open(four, (state) => ({
    "POST /api/v1/rooms": async () => {
      state.rooms.push(pool);
      return answer.handler();
    },
  }));
  await listed();
  await user.type(addField(), "Pool{Enter}");
  await waitFor(() => expect(count("POST /api/v1/rooms")).toBe(1));
  busy(addField());
  expect(addField()).toHaveAttribute("readonly");
  busy(screen.getByRole("button", { name: "Add" }));
  expect(addField()).toHaveFocus();
  await user.type(addField(), "Cellar{Enter}");
  await user.click(screen.getByRole("button", { name: "Add" }));
  expect(addField()).toHaveValue("Pool");
  answer.release();
  expect(await within(panel()).findByText("Pool added.")).toBeInTheDocument(); // the answer has done its work
  expect(addField()).toHaveValue("");
  expect(addField()).not.toHaveAttribute("aria-disabled");
  expect(addField()).toHaveFocus();
  expect(count("POST /api/v1/rooms")).toBe(1);
});

test("while a new name is being saved the form is busy: typing, saving again and closing do nothing, and its answer closes it", async () => {
  const answer = held(() => json(200, { id: garage.id, name: "Shed" }));
  const { user } = await open(four, (state) => ({
    [`PATCH /api/v1/rooms/${garage.id}`]: async () => {
      state.rooms = state.rooms.map((r) => (r.id === garage.id ? { ...r, name: "Shed" } : r));
      return answer.handler();
    },
  }));
  await listed();
  await user.click(screen.getByRole("button", { name: "Rename Garage" }));
  const field = within(panel()).getByLabelText("Room name");
  await user.clear(field);
  await user.type(field, "Shed{Enter}");
  await waitFor(() => expect(count(`PATCH /api/v1/rooms/${garage.id}`)).toBe(1));
  busy(field);
  expect(field).toHaveAttribute("readonly");
  busy(screen.getByRole("button", { name: "Save" }));
  busy(screen.getByRole("button", { name: "Cancel" }));
  expect(field).toHaveFocus();
  await user.type(field, "Workshop{Enter}{Escape}");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(within(panel()).getByLabelText("Room name")).toHaveValue("Shed");
  answer.release();
  expect(await within(panel()).findByText("Renamed to Shed.")).toBeInTheDocument(); // the answer has done its work
  await waitFor(() => expect(within(panel()).queryByLabelText("Room name")).toBeNull());
  expect(screen.getByRole("button", { name: "Rename Shed" })).toHaveFocus();
  expect(count(`PATCH /api/v1/rooms/${garage.id}`)).toBe(1);
});

test("a refused new name puts its note under the text that was sent, which is still in the field", async () => {
  const answer = held(() => error(409, "room_name_taken"));
  const { user } = await open(four, { [`PATCH /api/v1/rooms/${garage.id}`]: () => answer.handler() });
  await listed();
  await user.click(screen.getByRole("button", { name: "Rename Garage" }));
  const field = within(panel()).getByLabelText("Room name");
  await user.clear(field);
  await user.type(field, "Kitchen{Enter}");
  await waitFor(() => expect(count(`PATCH /api/v1/rooms/${garage.id}`)).toBe(1));
  await user.type(field, "ette");
  answer.release();
  const note = "There is already a room with that name. Pick another one.";
  expect(await within(panel()).findByText(note)).toBeInTheDocument();
  expect(field).toHaveValue("Kitchen");
  expect(field).toHaveAccessibleDescription(note);
  expect(field).toHaveFocus();
  expect(field).not.toHaveAttribute("readonly");
  await user.type(field, "ette"); // usable again
  expect(field).toHaveValue("Kitchenette");
});

test("while a removal is on its way its dialog stays, busy, until the answer; then another room's removal is sent at the first press", async () => {
  const answer = held(() => new Response(null, { status: 204 }));
  const { user } = await open(four, (state) => ({
    [`DELETE /api/v1/rooms/${garage.id}`]: async () => {
      state.rooms = state.rooms.filter((r) => r.id !== garage.id);
      return answer.handler();
    },
    [`DELETE /api/v1/rooms/${attic.id}`]: () => {
      state.rooms = state.rooms.filter((r) => r.id !== attic.id);
      return new Response(null, { status: 204 });
    },
  }));
  await listed();
  await user.click(screen.getByRole("button", { name: "Remove Garage" }));
  await user.click(await screen.findByRole("button", { name: "Remove room" }));
  await waitFor(() => expect(count(`DELETE /api/v1/rooms/${garage.id}`)).toBe(1));
  const dialog = screen.getByRole("dialog", { name: "Remove Garage?" });
  busy(within(dialog).getByRole("button", { name: "Keep it" }));
  busy(within(dialog).getByRole("button", { name: "Remove room" }));
  await user.click(within(dialog).getByRole("button", { name: "Keep it" }));
  await user.keyboard("{Escape}");
  await user.click(within(dialog).getByRole("button", { name: "Remove room" }));
  expect(screen.getByRole("dialog", { name: "Remove Garage?" })).toBeInTheDocument();
  answer.release();
  expect(await within(panel()).findByText("Garage removed.")).toBeInTheDocument(); // the answer has done its work
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(count(`DELETE /api/v1/rooms/${garage.id}`)).toBe(1);

  await user.click(screen.getByRole("button", { name: "Remove Attic" }));
  const next = await screen.findByRole("dialog", { name: "Remove Attic?" });
  expect(within(next).getByRole("button", { name: "Remove room" })).not.toHaveAttribute("aria-disabled");
  await user.click(within(next).getByRole("button", { name: "Remove room" }));
  await waitFor(() => expect(names()).toEqual(["Kitchen", "Garden"]));
  expect(count(`DELETE /api/v1/rooms/${attic.id}`)).toBe(1);
});

test("a room removed by someone else while its handle has focus moves focus to the next room's handle", async () => {
  const { socket, state } = await open(four);
  await listed();
  handle("Garage").focus();
  state.rooms = [kitchen, attic, garden];
  signal(socket);
  await waitFor(() => expect(names()).toEqual(["Kitchen", "Attic", "Garden"]));
  await waitFor(() => expect(handle("Attic")).toHaveFocus());
});

test("a room removed by someone else while its rename field has focus moves focus to a neighbour's Rename key; with none left, to the add field", async () => {
  const { user, socket, state } = await open([kitchen, garage]);
  await listed();
  await user.click(screen.getByRole("button", { name: "Rename Garage" }));
  state.rooms = [kitchen];
  signal(socket);
  await waitFor(() => expect(names()).toEqual(["Kitchen"]));
  await waitFor(() => expect(screen.getByRole("button", { name: "Rename Kitchen" })).toHaveFocus());
  handle("Kitchen").focus();
  state.rooms = [];
  signal(socket);
  expect(await screen.findByText("No rooms yet")).toBeVisible();
  await waitFor(() => expect(addField()).toHaveFocus());
});

test("a removal that fails says so in a polite status inside the dialog", async () => {
  const { user } = await open(four, { [`DELETE /api/v1/rooms/${garage.id}`]: () => error(500, "unavailable") });
  await listed();
  await user.click(screen.getByRole("button", { name: "Remove Garage" }));
  const dialog = await screen.findByRole("dialog");
  const status = within(dialog).getByRole("status");
  expect(status).toHaveAttribute("aria-live", "polite");
  expect(status).toBeEmptyDOMElement(); // there before the failure, so a reader is listening
  await user.click(within(dialog).getByRole("button", { name: "Remove room" }));
  expect(await within(status).findByText("That did not work. Try again in a moment.")).toBeInTheDocument();
});

test("the handle shows a grip of dots, not text", async () => {
  await open(four);
  await listed();
  const grip = handle("Kitchen").querySelector("svg");
  expect(grip).not.toBeNull();
  expect(handle("Kitchen").textContent).toBe("");
});

test("a failed list shows a plain note with Try again", async () => {
  server = mockSession(sam, { "GET /api/v1/rooms": () => error(500, "unavailable") });
  const view = renderApp("/house");
  const user = userEvent.setup();
  expect(await screen.findByText("The rooms could not be loaded.")).toBeInTheDocument();
  expect(view.container).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(count("GET /api/v1/rooms")).toBeGreaterThan(1));
});

test("a removal is over when the server has answered it: the dialog closes and the controls are free while the list is still being read", async () => {
  let reads = 0;
  const reread = held(() => json(200, [kitchen, attic, garden]));
  const { user } = await open(four, {
    "GET /api/v1/rooms": async () => {
      reads += 1;
      return reads === 1 ? json(200, four) : reread.handler();
    },
    [`DELETE /api/v1/rooms/${garage.id}`]: () => new Response(null, { status: 204 }),
  });
  await listed();
  await user.click(screen.getByRole("button", { name: "Remove Garage" }));
  await user.click(await screen.findByRole("button", { name: "Remove room" }));
  expect(await within(panel()).findByText("Garage removed.")).toBeInTheDocument();
  expect(reads).toBe(2); // the read has started and is held
  expect(screen.queryByRole("dialog")).toBeNull();
  const rename = screen.getByRole("button", { name: "Rename Attic" });
  expect(rename).not.toHaveAttribute("aria-disabled");
  await user.click(rename);
  expect(within(panel()).getByLabelText("Room name")).toBeVisible();
  await user.keyboard("{Escape}");
  reread.release();
  await waitFor(() => expect(names()).toEqual(["Kitchen", "Attic", "Garden"]));
});

test("an add is over when the server has answered, not when the list has been read again", async () => {
  let reads = 0;
  const reread = held(() => json(200, [kitchen, garage, attic, garden]));
  const { user } = await open(four, {
    "GET /api/v1/rooms": async () => {
      reads += 1;
      return reads === 1 ? json(200, four) : reread.handler();
    },
    "POST /api/v1/rooms": () => json(201, { id: "0198b000-0000-7000-8000-000000000005", name: "Pool" }),
  });
  await listed();
  await user.type(addField(), "Pool");
  await user.click(screen.getByRole("button", { name: "Add" }));
  expect(await within(panel()).findByText("Pool added.")).toBeInTheDocument();
  expect(reads).toBe(2);
  expect(addField()).not.toHaveAttribute("readonly");
  expect(addField()).toHaveFocus();
  expect(screen.getByRole("button", { name: "Add" })).not.toHaveAttribute("aria-disabled");
  reread.release();
});

describe("offline", () => {
  afterEach(() => onlineManager.setOnline(true));

  test("a removal is attempted at once and fails into the note, leaving the dialog usable", async () => {
    const { user } = await open(four, {
      [`DELETE /api/v1/rooms/${garage.id}`]: () => Promise.reject(new TypeError("Failed to fetch")),
    });
    await listed();
    await user.click(screen.getByRole("button", { name: "Remove Garage" }));
    const confirm = await screen.findByRole("button", { name: "Remove room" });
    act(() => onlineManager.setOnline(false));
    await user.click(confirm);
    expect(await screen.findByText("That did not work. Try again in a moment.")).toBeInTheDocument();
    expect(count(`DELETE /api/v1/rooms/${garage.id}`)).toBe(1);
    const dialog = screen.getByRole("dialog", { name: "Remove Garage?" });
    expect(within(dialog).getByRole("button", { name: "Keep it" })).not.toHaveAttribute("aria-disabled");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("an add is attempted at once and fails into the note under the field, keeping the text", async () => {
    const { user } = await open(four, { "POST /api/v1/rooms": () => Promise.reject(new TypeError("Failed to fetch")) });
    await listed();
    await user.type(addField(), "Pool");
    act(() => onlineManager.setOnline(false));
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(await within(panel()).findByText("That did not work. Try again in a moment.")).toBeInTheDocument();
    expect(addField()).toHaveValue("Pool");
    expect(addField()).not.toHaveAttribute("readonly");
  });

  test("a rename is attempted at once and fails into the note, keeping the text", async () => {
    const { user } = await open(four, {
      [`PATCH /api/v1/rooms/${garage.id}`]: () => Promise.reject(new TypeError("Failed to fetch")),
    });
    await listed();
    await user.click(screen.getByRole("button", { name: "Rename Garage" }));
    const field = within(panel()).getByLabelText("Room name");
    await user.clear(field);
    await user.type(field, "Shed");
    act(() => onlineManager.setOnline(false));
    await user.keyboard("{Enter}");
    expect(await screen.findByText("That did not work. Try again in a moment.")).toBeInTheDocument();
    expect(field).toHaveValue("Shed");
    expect(field).not.toHaveAttribute("readonly");
  });
});
