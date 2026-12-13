import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockSession, renderApp, sam } from "../../test/server";
import { FakeWebSocket } from "../../test/fakeWebSocket";
import { memberKeys } from "../../members/queries";
import { taskKeys } from "../../tasks/queries";
import en from "../../locales/en.json";
import fr from "../../locales/fr.json";
import es from "../../locales/es.json";
import { alex, emptyNow, garage, id, kitchen, samMember, task, type Now, type Task } from "../../test/tasks";

let server: ReturnType<typeof mockSession>;
afterEach(() => server.restore());

const count = (key: string) => server.requests.filter((request) => request === key).length;
const pressTwice = (element: HTMLElement) =>
  act(() => {
    element.click();
    element.click();
  });
function held<T extends Response>(answer: () => T) {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { release, handler: async () => (await wait, answer()) };
}
const refusal = (status: number, code: string, message = "Server words.") => json(status, { code, message });
const preview = () =>
  json(200, { sentence: "Once, on Saturday 12 December 2026.", note: "", nextDates: ["2026-12-12"] });

const today = "2026-12-02";
type Handlers = NonNullable<Parameters<typeof mockSession>[1]>;

async function open(
  path: string | { pathname: string; state: unknown },
  extra: Handlers = {},
  now: Now = emptyNow(today),
) {
  server = mockSession(sam, {
    "GET /api/v1/now": () => json(200, now),
    "GET /api/v1/members": () => json(200, [samMember, alex]),
    "GET /api/v1/rooms": () => json(200, [kitchen, garage]),
    "POST /api/v1/schedule/preview": preview,
    ...extra,
  });
  const view = renderApp(path);
  return { user: userEvent.setup(), ...view };
}
/** The new-task editor, drawn. */
async function openNew(extra: Handlers = {}, from?: string) {
  const view = await open(from ? { pathname: "/tasks/new", state: { from } } : "/tasks/new", extra);
  await screen.findByLabelText("Title");
  return view;
}
const saved = (n = 1): Task =>
  task(n, "Saved", { schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: today } } });

test("a new task starts empty, on a day, today, with nobody and no room; the panels are numbered and what is not offered is absent", async () => {
  await openNew();
  expect(screen.getByRole("heading", { level: 1, name: "New task" })).toBeVisible();
  const title = screen.getByLabelText("Title");
  expect(title).toHaveValue("");
  expect(title).toHaveAttribute("placeholder", "What needs doing?");
  expect(screen.getByRole("radio", { name: "On a day" })).toBeChecked();
  expect(screen.getByLabelText("Scheduled day")).toHaveValue(today);
  expect(screen.getByRole("radio", { name: "Nobody" })).toBeChecked();
  expect(screen.getByRole("combobox", { name: "Room" })).toHaveValue("");
  expect(screen.getByRole("combobox", { name: "Room" })).toHaveDisplayValue("No room");
  expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
    "What",
    "When",
    "If the day passes",
    "Who and where",
  ]);
  expect(screen.getByRole("button", { name: "Add task" })).toBeVisible();
  expect(screen.getByRole("link", { name: "Cancel" })).toBeVisible();
  expect(screen.getByRole("link", { name: /Back/ })).toBeVisible();
  for (const absent of [/ends on a date/i, /done before/i, /pause/i, /delete/i]) {
    expect(screen.queryByText(absent)).toBeNull();
  }
});

test("Person offers Nobody and each member, Room offers No room and the rooms in order", async () => {
  await openNew();
  const person = screen.getByRole("group", { name: "Person" });
  expect(
    within(person)
      .getAllByRole("radio")
      .map((radio) => (radio.closest("label") as HTMLElement).textContent),
  ).toEqual(["Nobody", "Sam", "Alex"]);
  expect(
    within(screen.getByRole("combobox", { name: "Room" }))
      .getAllByRole("option")
      .map((option) => option.textContent),
  ).toEqual(["No room", "Kitchen", "Garage"]);
});

test("In plain words shows the server's sentence and the Person and Room facts", async () => {
  const { user } = await openNew();
  expect(await screen.findByText("Once, on Saturday 12 December 2026.")).toBeVisible();
  await user.click(screen.getByRole("radio", { name: "Alex" }));
  await user.selectOptions(screen.getByRole("combobox", { name: "Room" }), "Garage");
  const side = screen.getByText("In plain words").closest("aside") as HTMLElement;
  expect(within(side).getByText("Alex")).toBeVisible();
  expect(within(side).getByText("Garage")).toBeVisible();
});

test("the date field is hidden for No date and is labelled by what it is", async () => {
  const { user } = await openNew();
  await user.click(screen.getByRole("radio", { name: "By a deadline" }));
  expect(screen.getByLabelText("Deadline")).toBeVisible();
  await user.click(screen.getByRole("radio", { name: "No date" }));
  expect(screen.queryByLabelText("Deadline")).toBeNull();
  expect(screen.queryByLabelText("Scheduled day")).toBeNull();
});

test("saving a new task posts every field and returns to Now", async () => {
  const { user } = await openNew({ "POST /api/v1/tasks": () => json(201, saved()) });
  await user.type(screen.getByLabelText("Title"), "Take the recycling out");
  await user.type(screen.getByLabelText("Notes (optional)"), "Blue bin{Enter}Before 7");
  await user.click(screen.getByRole("radio", { name: "Sam" }));
  await user.selectOptions(screen.getByRole("combobox", { name: "Room" }), "Kitchen");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  await screen.findByRole("heading", { level: 1, name: "Now" });
  expect(server.bodies["POST /api/v1/tasks"]).toEqual([
    {
      title: "Take the recycling out",
      notes: "Blue bin\nBefore 7",
      schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: today } },
      miss_policy: "staysUntilHandled",
      assignee_id: samMember.id,
      room_id: kitchen.id,
    },
  ]);
});

test("a task with nothing optional leaves the optional fields out", async () => {
  const { user } = await openNew({ "POST /api/v1/tasks": () => json(201, saved()) });
  await user.type(screen.getByLabelText("Title"), "Sweep");
  await user.click(screen.getByRole("radio", { name: "No date" }));
  await user.click(screen.getByRole("button", { name: "Add task" }));
  await screen.findByRole("heading", { level: 1, name: "Now" });
  expect(server.bodies["POST /api/v1/tasks"]).toEqual([
    { title: "Sweep", schedule: { kind: "oneOff", when: { mode: "noDate" } }, miss_policy: "staysUntilHandled" },
  ]);
});

test("a title is not cut while typing, however long", async () => {
  const { user } = await openNew();
  const long = "x".repeat(150);
  await user.click(screen.getByLabelText("Title"));
  await user.paste(long);
  expect(screen.getByLabelText("Title")).toHaveValue(long);
});

test("an empty title gets its note on submit, with no request", async () => {
  const { user } = await openNew();
  await user.type(screen.getByLabelText("Title"), "   ");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  expect(await screen.findByText("A task needs a title with at least one visible character.")).toBeVisible();
  expect(screen.getByLabelText("Title")).toHaveFocus();
  expect(screen.getByLabelText("Title")).toBeInvalid();
  expect(count("POST /api/v1/tasks")).toBe(0);
});

test("a day that was cleared gets its note on submit, with no request", async () => {
  const { user } = await openNew();
  await user.type(screen.getByLabelText("Title"), "Sweep");
  fireEvent.change(screen.getByLabelText("Scheduled day"), { target: { value: "" } });
  await user.click(screen.getByRole("button", { name: "Add task" }));
  expect(await screen.findByText("Pick a day for it, or choose No date.")).toBeVisible();
  expect(count("POST /api/v1/tasks")).toBe(0);
});

test.each([
  ["invalid_title", "Title", "Server words about the title."],
  ["invalid_notes", "Notes (optional)", "Server words about the notes."],
  ["invalid_schedule", "Scheduled day", "Server words about the day."],
])("%s is shown at the field concerned, in the server's words, and the typing stays", async (code, field, message) => {
  const { user } = await openNew({ "POST /api/v1/tasks": () => refusal(422, code, message) });
  await user.type(screen.getByLabelText("Title"), "Sweep");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  expect(await screen.findByText(message)).toBeVisible();
  expect(screen.getByLabelText(field)).toHaveFocus();
  expect(screen.getByLabelText(field)).toHaveAccessibleDescription(message);
  expect(screen.getByLabelText("Title")).toHaveValue("Sweep");
});

test("member_not_found and room_not_found are shown at Person and at Room", async () => {
  const { user } = await openNew({
    "POST /api/v1/tasks": () => refusal(422, "member_not_found", "That person is not in the household."),
  });
  await user.type(screen.getByLabelText("Title"), "Sweep");
  await user.click(screen.getByRole("radio", { name: "Sam" }));
  await user.click(screen.getByRole("button", { name: "Add task" }));
  expect(await screen.findByText("That person is not in the household.")).toBeVisible();
  expect(screen.getByRole("radio", { name: "Sam" })).toHaveFocus();
});

test("room_not_found is shown at the room", async () => {
  const { user } = await openNew({ "POST /api/v1/tasks": () => refusal(422, "room_not_found", "That room is gone.") });
  await user.type(screen.getByLabelText("Title"), "Sweep");
  await user.selectOptions(screen.getByRole("combobox", { name: "Room" }), "Kitchen");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  expect(await screen.findByText("That room is gone.")).toBeVisible();
  expect(screen.getByRole("combobox", { name: "Room" })).toHaveFocus();
});

test.each([
  [409, "too_many_tasks", "The house is full of tasks."],
  [429, "too_many_requests", "Slow down for a moment."],
])("a refusal of %s is a plain note by the save key", async (status, code, message) => {
  const { user } = await openNew({ "POST /api/v1/tasks": () => refusal(status, code, message) });
  await user.type(screen.getByLabelText("Title"), "Sweep");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  const note = await screen.findByText(message);
  expect(note).toBeVisible();
  expect(note.closest("aside")).not.toBeNull();
  // and it can be tried again
  expect(screen.getByRole("button", { name: "Add task" })).not.toHaveAttribute("aria-disabled");
});

test("a server that is busy says so in its own words by the save key", async () => {
  const { user } = await openNew({ "POST /api/v1/tasks": () => refusal(503, "unavailable", "Busy.") });
  await user.type(screen.getByLabelText("Title"), "Sweep");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  expect((await screen.findByText("Busy.")).closest("aside")).not.toBeNull();
  expect(screen.getByLabelText("Title")).toHaveValue("Sweep");
});

test("anything unexpected gets our plain note by the save key", async () => {
  const { user } = await openNew({ "POST /api/v1/tasks": () => refusal(500, "internal", "Boom.") });
  await user.type(screen.getByLabelText("Title"), "Sweep");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  expect(await screen.findByText("That did not work. Try again in a moment.")).toBeVisible();
});

test("Enter twice sends one request", async () => {
  const answer = held(() => json(201, saved()));
  const { user } = await openNew({ "POST /api/v1/tasks": answer.handler });
  await user.type(screen.getByLabelText("Title"), "Sweep");
  const title = screen.getByLabelText("Title");
  act(() => {
    fireEvent.submit(title.closest("form") as HTMLFormElement);
    fireEvent.submit(title.closest("form") as HTMLFormElement);
  });
  answer.release();
  await screen.findByRole("heading", { level: 1, name: "Now" });
  expect(count("POST /api/v1/tasks")).toBe(1);
});

test("Enter then a click sends one request", async () => {
  const answer = held(() => json(201, saved()));
  const { user } = await openNew({ "POST /api/v1/tasks": answer.handler });
  await user.type(screen.getByLabelText("Title"), "Sweep");
  act(() => {
    fireEvent.submit(screen.getByLabelText("Title").closest("form") as HTMLFormElement);
    screen.getByRole("button", { name: "Add task" }).click();
  });
  answer.release();
  await screen.findByRole("heading", { level: 1, name: "Now" });
  expect(count("POST /api/v1/tasks")).toBe(1);
});

test("two clicks on the save key send one request", async () => {
  const answer = held(() => json(201, saved()));
  const { user } = await openNew({ "POST /api/v1/tasks": answer.handler });
  await user.type(screen.getByLabelText("Title"), "Sweep");
  pressTwice(screen.getByRole("button", { name: "Add task" }));
  answer.release();
  await screen.findByRole("heading", { level: 1, name: "Now" });
  expect(count("POST /api/v1/tasks")).toBe(1);
});

test("a refused save can be pressed again afterwards", async () => {
  let refuse = true;
  const { user } = await openNew({
    "POST /api/v1/tasks": () => (refuse ? refusal(429, "too_many_requests", "Slow down.") : json(201, saved())),
  });
  await user.type(screen.getByLabelText("Title"), "Sweep");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  await screen.findByText("Slow down.");
  refuse = false;
  await user.click(screen.getByRole("button", { name: "Add task" }));
  await screen.findByRole("heading", { level: 1, name: "Now" });
  expect(count("POST /api/v1/tasks")).toBe(2);
});

test("it returns to the screen it was opened from, and to Now when that is unknown", async () => {
  const { user } = await openNew({ "POST /api/v1/tasks": () => json(201, saved()) }, "/house");
  await user.type(screen.getByLabelText("Title"), "Sweep");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  await screen.findByRole("heading", { level: 1, name: "House" });
});

test("Cancel and Back return to where it was opened from", async () => {
  await openNew({}, "/house");
  expect(screen.getByRole("link", { name: "Cancel" })).toHaveAttribute("href", "/house");
  expect(screen.getByRole("link", { name: /Back/ })).toHaveAttribute("href", "/house");
});

test("a task saved on a later day says so on Now, once", async () => {
  const later: Task = task(1, "Saved", {
    schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: "2026-12-12" } },
  });
  const { user } = await openNew({
    "POST /api/v1/tasks": () => json(201, { ...later, shows_on_now_from: "2026-12-12" }),
  });
  fireEvent.change(screen.getByLabelText("Scheduled day"), { target: { value: "2026-12-12" } });
  await user.type(screen.getByLabelText("Title"), "Sweep");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  expect(await screen.findByText("Saved. It will show on Now on Saturday 12 December 2026.")).toBeVisible();
});

test("a task saved for a later day goes to Now, which says so, even when the editor was opened from House", async () => {
  const later: Task = task(1, "Saved", {
    schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: "2026-12-12" } },
  });
  const { user } = await openNew(
    { "POST /api/v1/tasks": () => json(201, { ...later, shows_on_now_from: "2026-12-12" }) },
    "/house",
  );
  fireEvent.change(screen.getByLabelText("Scheduled day"), { target: { value: "2026-12-12" } });
  await user.type(screen.getByLabelText("Title"), "Sweep");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  await screen.findByRole("heading", { level: 1, name: "Now" });
  expect(await screen.findByText("Saved. It will show on Now on Saturday 12 December 2026.")).toBeVisible();
});

test("while a save is on its way the form is busy: what is typed then changes nothing, and the request carries what was on screen", async () => {
  const answer = held(() => json(201, saved()));
  const { user } = await openNew({ "POST /api/v1/tasks": answer.handler });
  await user.type(screen.getByLabelText("Title"), "Sweep");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  await waitFor(() => expect(count("POST /api/v1/tasks")).toBe(1));
  for (const field of [
    screen.getByLabelText("Title"),
    screen.getByLabelText("Notes (optional)"),
    screen.getByLabelText("Scheduled day"),
    screen.getByRole("combobox", { name: "Room" }),
  ]) {
    expect(field).toHaveAttribute("aria-disabled", "true");
  }
  expect(screen.getByRole("radio", { name: "Alex" })).toHaveAttribute("aria-disabled", "true");
  await user.type(screen.getByLabelText("Title"), " the porch");
  await user.click(screen.getByRole("radio", { name: "Alex" }));
  await user.selectOptions(screen.getByRole("combobox", { name: "Room" }), "Kitchen");
  expect(screen.getByLabelText("Title")).toHaveValue("Sweep");
  expect(screen.getByRole("radio", { name: "Nobody" })).toBeChecked();
  expect(screen.getByRole("combobox", { name: "Room" })).toHaveValue("");
  answer.release();
  await screen.findByRole("heading", { level: 1, name: "Now" });
  expect(server.bodies["POST /api/v1/tasks"]).toEqual([
    {
      title: "Sweep",
      schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: today } },
      miss_policy: "staysUntilHandled",
    },
  ]);
});

test("a save answered after the member has left the editor takes nobody anywhere", async () => {
  const answer = held(() => json(201, saved()));
  const { user } = await openNew({ "POST /api/v1/tasks": answer.handler }, "/now");
  await user.type(screen.getByLabelText("Title"), "Sweep");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  await waitFor(() => expect(count("POST /api/v1/tasks")).toBe(1));
  await user.click(screen.getAllByRole("link", { name: /House/ })[0]!);
  await screen.findByRole("heading", { level: 1, name: "House" });
  answer.release();
  await new Promise((resolve) => setTimeout(resolve, 100)); // the answer has landed
  expect(screen.getByRole("heading", { level: 1, name: "House" })).toBeVisible();
});

test("a task saved for today or with a deadline says nothing of the kind", async () => {
  const deadline: Task = task(1, "Saved", {
    schedule: { kind: "oneOff", when: { mode: "deadline", date: "2026-12-12" } },
  });
  const { user } = await openNew({ "POST /api/v1/tasks": () => json(201, deadline) });
  await user.click(screen.getByRole("radio", { name: "By a deadline" }));
  await user.type(screen.getByLabelText("Title"), "Sweep");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  await screen.findByRole("heading", { level: 1, name: "Now" });
  expect(screen.queryByText(/Saved\. It will show/)).toBeNull();
});

const afterPreview = (dates = ["2026-12-02", "2027-01-02", "2027-02-02"]) =>
  json(200, {
    sentence: "Every month after it's done.",
    note: "The next one is a month after it is done.",
    nextDates: dates,
  });
const savedAfter = (over: Partial<Extract<Task["schedule"], { kind: "afterCompletion" }>> = {}): Task =>
  task(1, "Saved", { schedule: { kind: "afterCompletion", every: 1, unit: "months", firstDue: today, ...over } });
const lastPreviewBody = () => server.bodies["POST /api/v1/schedule/preview"]!.at(-1);

/** The new-task editor with "Repeats after completion" chosen. */
async function openRepeating(extra: Handlers = {}, from?: string) {
  const view = await openNew({ "POST /api/v1/schedule/preview": () => afterPreview(), ...extra }, from);
  await view.user.click(screen.getByRole("radio", { name: /Repeats after completion/ }));
  return view;
}

describe("the kind of schedule", () => {
  test("three cards are offered, One-off chosen, each with its line", async () => {
    await openNew();
    const group = screen.getByRole("group", { name: "Kind of schedule" });
    const cards = within(group).getAllByRole("radio");
    expect(cards.map((card) => (card.closest("label") as HTMLElement).textContent)).toEqual([
      "One-offHappens once, on a day, by a deadline, or whenever.",
      "Repeats after completionThe clock restarts on the day it actually gets done.",
      "Repeats on the calendarFixed dates. Nothing you do moves the next one.",
    ]);
    expect(within(group).getByRole("radio", { name: /One-off/ })).toBeChecked();
    // and the one-off's own fields are there, the repeating ones are not
    expect(screen.getByRole("radio", { name: "On a day" })).toBeVisible();
    for (const absent of ["Interval", "First due", "End date"]) expect(screen.queryByLabelText(absent)).toBeNull();
    expect(screen.queryByRole("switch", { name: "Ends on a date" })).toBeNull();
  });

  test("Repeats after completion offers the rule, a first due date and the end switch, starting at every 1 month, today, no end", async () => {
    await openRepeating();
    expect(screen.getByText("Every")).toBeVisible();
    expect(screen.getByLabelText("Interval")).toHaveValue(1);
    expect(screen.getByRole("combobox", { name: "Unit" })).toHaveDisplayValue("month");
    expect(screen.getByText("after it's done")).toBeVisible();
    expect(screen.getByLabelText("First due", { selector: "input[type=date]" })).toHaveValue(today);
    expect(screen.getByLabelText("First due", { selector: "input[type=date]" })).toHaveAccessibleDescription(
      "The very first one. After that, each one is due a full interval after the day the last was done.",
    );
    expect(screen.getByRole("switch", { name: "Ends on a date" })).not.toBeChecked();
    expect(screen.queryByLabelText("End date")).toBeNull();
    for (const gone of [/^On a day$/, /^By a deadline$/, /^No date$/, /done before/i, /pause/i, /delete/i]) {
      expect(screen.queryByText(gone)).toBeNull();
    }
    expect(
      within(screen.getByRole("combobox", { name: "Unit" }))
        .getAllByRole("option")
        .map((option) => option.getAttribute("value")),
    ).toEqual(["days", "weeks", "months", "years"]);
  });

  test("the unit's name agrees with the number", async () => {
    const { user } = await openRepeating();
    const names = () =>
      within(screen.getByRole("combobox", { name: "Unit" }))
        .getAllByRole("option")
        .map((option) => option.textContent);
    expect(names()).toEqual(["day", "week", "month", "year"]);
    await user.clear(screen.getByLabelText("Interval"));
    await user.type(screen.getByLabelText("Interval"), "3");
    expect(names()).toEqual(["days", "weeks", "months", "years"]);
  });

  test("the plain words ask the server about the repeating schedule, and say what the dates assume", async () => {
    const { user } = await openRepeating();
    expect(await screen.findByText("Every month after it's done.")).toBeVisible();
    // The first preview of a new kind waits for the typing to settle.
    await waitFor(() =>
      expect(lastPreviewBody()).toEqual({ kind: "afterCompletion", every: 1, unit: "months", firstDue: today }),
    );
    expect(
      screen.getByText("If each one is done on its day. Done early or late, the rest move with it."),
    ).toBeVisible();
    await user.click(screen.getByRole("switch", { name: "Ends on a date" }));
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2027-01-10" } });
    await waitFor(() =>
      expect(lastPreviewBody()).toEqual({
        kind: "afterCompletion",
        every: 1,
        unit: "months",
        firstDue: today,
        end: "2027-01-10",
      }),
    );
  });

  test("an end date that leaves fewer than three dates says it ends", async () => {
    const { user } = await openRepeating({
      "POST /api/v1/schedule/preview": async (request) => {
        const body = (await request.clone().json()) as { end?: string };
        return body.end ? afterPreview(["2026-12-02", "2027-01-02"]) : afterPreview();
      },
    });
    await screen.findByText("Every month after it's done.");
    await user.click(screen.getByRole("switch", { name: "Ends on a date" }));
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2027-01-10" } });
    expect(await screen.findByText("Then it ends.")).toBeVisible();
    expect(screen.queryByText(/If each one is done on its day/)).toBeNull();
  });

  test("while the rule cannot be read, the plain words ask for it, and nothing is asked of the server", async () => {
    const { user } = await openRepeating();
    await screen.findByText("Every month after it's done.");
    const before = count("POST /api/v1/schedule/preview");
    await user.clear(screen.getByLabelText("Interval"));
    // The box stays, with the hint inside it, and no stale sentence.
    expect(within(screen.getByRole("complementary")).getByText("In plain words")).toBeVisible();
    expect(screen.getByText("Fill in how often to see it in plain words.")).toBeVisible();
    expect(screen.queryByText("Every month after it's done.")).toBeNull();
    expect(count("POST /api/v1/schedule/preview")).toBe(before);
  });

  test("changing the kind keeps the title, notes, person and room, and what was typed in the other kind's fields", async () => {
    const { user } = await openNew({ "POST /api/v1/schedule/preview": () => afterPreview() });
    await user.type(screen.getByLabelText("Title"), "Change AC filter");
    await user.type(screen.getByLabelText("Notes (optional)"), "Blue one");
    await user.click(screen.getByRole("radio", { name: "Alex" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Room" }), "Garage");
    await user.click(screen.getByRole("radio", { name: "By a deadline" }));
    fireEvent.change(screen.getByLabelText("Deadline"), { target: { value: "2026-12-24" } });

    await user.click(screen.getByRole("radio", { name: /Repeats after completion/ }));
    expect(screen.getByLabelText("Title")).toHaveValue("Change AC filter");
    expect(screen.getByLabelText("Notes (optional)")).toHaveValue("Blue one");
    expect(screen.getByRole("radio", { name: "Alex" })).toBeChecked();
    expect(screen.getByRole("combobox", { name: "Room" })).toHaveDisplayValue("Garage");
    await user.clear(screen.getByLabelText("Interval"));
    await user.type(screen.getByLabelText("Interval"), "5");
    await user.selectOptions(screen.getByRole("combobox", { name: "Unit" }), "weeks");
    fireEvent.change(screen.getByLabelText("First due", { selector: "input[type=date]" }), {
      target: { value: "2026-12-20" },
    });

    await user.click(screen.getByRole("radio", { name: /One-off/ }));
    expect(screen.getByRole("radio", { name: "By a deadline" })).toBeChecked();
    expect(screen.getByLabelText("Deadline")).toHaveValue("2026-12-24");
    expect(screen.getByLabelText("Title")).toHaveValue("Change AC filter");

    await user.click(screen.getByRole("radio", { name: /Repeats after completion/ }));
    expect(screen.getByLabelText("Interval")).toHaveValue(5);
    expect(screen.getByRole("combobox", { name: "Unit" })).toHaveDisplayValue("weeks");
    expect(screen.getByLabelText("First due", { selector: "input[type=date]" })).toHaveValue("2026-12-20");
  });

  test("the cards move with the arrow keys", async () => {
    const { user } = await openNew();
    screen.getByRole("radio", { name: /One-off/ }).focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("radio", { name: /Repeats after completion/ })).toBeChecked();
    expect(screen.getByLabelText("First due", { selector: "input[type=date]" })).toBeVisible();
  });

  test("the end switch shows its date when on and keeps it when switched off and on again", async () => {
    const { user } = await openRepeating();
    const end = screen.getByRole("switch", { name: "Ends on a date" });
    await user.click(end);
    expect(screen.getByLabelText("End date")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2027-06-30" } });
    await user.click(end);
    expect(screen.queryByLabelText("End date")).toBeNull();
    await user.click(end);
    expect(screen.getByLabelText("End date")).toHaveValue("2027-06-30");
  });
});

describe("saving a task that repeats after completion", () => {
  test("posts the rule, the first due date and every other field, and returns to Now", async () => {
    const { user } = await openRepeating({ "POST /api/v1/tasks": () => json(201, savedAfter()) });
    await user.type(screen.getByLabelText("Title"), "Change AC filter");
    await user.click(screen.getByRole("radio", { name: "Sam" }));
    await user.click(screen.getByRole("button", { name: "Add task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(server.bodies["POST /api/v1/tasks"]).toEqual([
      {
        title: "Change AC filter",
        schedule: { kind: "afterCompletion", every: 1, unit: "months", firstDue: today },
        miss_policy: "staysUntilHandled",
        assignee_id: samMember.id,
      },
    ]);
    expect(screen.queryByText(/Saved\. It will show/)).toBeNull();
  });

  test("with an interval, a unit and an end date of the member's choosing", async () => {
    const { user } = await openRepeating({ "POST /api/v1/tasks": () => json(201, savedAfter()) });
    await user.type(screen.getByLabelText("Title"), "Water the ferns");
    await user.clear(screen.getByLabelText("Interval"));
    await user.type(screen.getByLabelText("Interval"), "2");
    await user.selectOptions(screen.getByRole("combobox", { name: "Unit" }), "weeks");
    await user.click(screen.getByRole("switch", { name: "Ends on a date" }));
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2027-06-30" } });
    await user.click(screen.getByRole("button", { name: "Add task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(server.bodies["POST /api/v1/tasks"]).toEqual([
      {
        title: "Water the ferns",
        schedule: { kind: "afterCompletion", every: 2, unit: "weeks", firstDue: today, end: "2027-06-30" },
        miss_policy: "staysUntilHandled",
      },
    ]);
  });

  test("a first due date later than today goes to Now, which says so, once", async () => {
    const { user } = await openRepeating(
      {
        "POST /api/v1/tasks": () =>
          json(201, { ...savedAfter({ firstDue: "2026-12-12" }), shows_on_now_from: "2026-12-12" }),
      },
      "/house",
    );
    await user.type(screen.getByLabelText("Title"), "Change AC filter");
    fireEvent.change(screen.getByLabelText("First due", { selector: "input[type=date]" }), {
      target: { value: "2026-12-12" },
    });
    await user.click(screen.getByRole("button", { name: "Add task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(await screen.findByText("Saved. It will show on Now on Saturday 12 December 2026.")).toBeVisible();
  });

  test("a first due date of today says nothing of the kind", async () => {
    const { user } = await openRepeating({ "POST /api/v1/tasks": () => json(201, savedAfter()) });
    await user.type(screen.getByLabelText("Title"), "Change AC filter");
    await user.click(screen.getByRole("button", { name: "Add task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(screen.queryByText(/Saved\. It will show/)).toBeNull();
  });

  test.each([
    ["an empty interval", "Interval", "", "Pick a whole number from 1 to 999."],
    ["an interval of 0", "Interval", "0", "Pick a whole number from 1 to 999."],
    ["an interval of 1000", "Interval", "1000", "Pick a whole number from 1 to 999."],
    ["an empty first due date", "First due", "", "Pick the day it is first due."],
  ])("%s gets its note at the field on submit, with no request", async (_name, label, value, note) => {
    const { user } = await openRepeating();
    const field = () => screen.getByLabelText(label, { selector: "input:not([type=radio])" });
    await user.type(screen.getByLabelText("Title"), "Change AC filter");
    fireEvent.change(field(), { target: { value } });
    await user.click(screen.getByRole("button", { name: "Add task" }));
    expect(await screen.findByText(note)).toBeVisible();
    expect(field()).toHaveFocus();
    expect(field()).toBeInvalid();
    expect(field()).toHaveAccessibleDescription(expect.stringContaining(note));
    expect(count("POST /api/v1/tasks")).toBe(0);
  });

  test("the end switch on with no date gets its note at the date, with no request", async () => {
    const { user } = await openRepeating();
    await user.type(screen.getByLabelText("Title"), "Change AC filter");
    await user.click(screen.getByRole("switch", { name: "Ends on a date" }));
    await user.click(screen.getByRole("button", { name: "Add task" }));
    await waitFor(() =>
      expect(screen.getByLabelText("End date")).toHaveAccessibleDescription(
        "Pick the day it ends, or switch the end off.",
      ),
    );
    expect(screen.getByLabelText("End date")).toHaveFocus();
    expect(count("POST /api/v1/tasks")).toBe(0);
    // Following its advice: the date is gone, and so is the note.
    await user.click(screen.getByRole("switch", { name: "Ends on a date" }));
    expect(screen.queryByText("Pick the day it ends, or switch the end off.")).toBeNull();
  });

  test("the server's note about a date in the past is shown at First due", async () => {
    const { user } = await openRepeating({
      "POST /api/v1/tasks": () => refusal(422, "invalid_schedule", "The first due date is in the past."),
    });
    await user.type(screen.getByLabelText("Title"), "Change AC filter");
    fireEvent.change(screen.getByLabelText("First due", { selector: "input[type=date]" }), {
      target: { value: "2026-11-01" },
    });
    await user.click(screen.getByRole("button", { name: "Add task" }));
    expect(await screen.findByText("The first due date is in the past.")).toBeVisible();
    expect(screen.getByLabelText("First due", { selector: "input[type=date]" })).toHaveFocus();
    expect(screen.getByLabelText("First due", { selector: "input[type=date]" })).toHaveAccessibleDescription(
      expect.stringContaining("The first due date is in the past."),
    );
    expect(screen.getByLabelText("Title")).toHaveValue("Change AC filter");
  });

  test("the server's note about an end before the first due date is shown at the End date", async () => {
    const { user } = await openRepeating({
      "POST /api/v1/tasks": () => refusal(422, "invalid_schedule", "The end date is before the first due date."),
    });
    await user.type(screen.getByLabelText("Title"), "Change AC filter");
    fireEvent.change(screen.getByLabelText("First due", { selector: "input[type=date]" }), {
      target: { value: "2026-12-20" },
    });
    await user.click(screen.getByRole("switch", { name: "Ends on a date" }));
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2026-12-10" } });
    await user.click(screen.getByRole("button", { name: "Add task" }));
    expect(await screen.findByText("The end date is before the first due date.")).toBeVisible();
    expect(screen.getByLabelText("End date")).toHaveFocus();
    expect(screen.getByLabelText("End date")).toHaveAccessibleDescription(
      expect.stringContaining("The end date is before the first due date."),
    );
  });

  test("a server note goes as soon as the field it sits on changes; the two dates answer for each other", async () => {
    const { user } = await openRepeating({
      "POST /api/v1/tasks": () => refusal(422, "invalid_schedule", "The end date is before the first due date."),
    });
    await user.type(screen.getByLabelText("Title"), "Change AC filter");
    fireEvent.change(screen.getByLabelText("First due", { selector: "input[type=date]" }), {
      target: { value: "2026-12-20" },
    });
    await user.click(screen.getByRole("switch", { name: "Ends on a date" }));
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2026-12-10" } });
    await user.click(screen.getByRole("button", { name: "Add task" }));
    expect(await screen.findByText("The end date is before the first due date.")).toBeVisible();
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2026-12-30" } });
    expect(screen.queryByText("The end date is before the first due date.")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Add task" }));
    expect(await screen.findByText("The end date is before the first due date.")).toBeVisible();
    fireEvent.change(screen.getByLabelText("First due", { selector: "input[type=date]" }), {
      target: { value: "2026-12-05" },
    });
    expect(screen.queryByText("The end date is before the first due date.")).toBeNull();
  });

  test("with the end on and no end date, the plain words ask for the end date", async () => {
    const { user } = await openRepeating();
    await screen.findByText("Every month after it's done.");
    await user.click(screen.getByRole("switch", { name: "Ends on a date" }));
    expect(
      within(screen.getByRole("complementary")).getByText("Pick the day it ends, or switch the end off."),
    ).toBeVisible();
    expect(screen.queryByText("Fill in how often to see it in plain words.")).toBeNull();
  });

  test("Enter twice sends one request", async () => {
    const answer = held(() => json(201, savedAfter()));
    const { user } = await openRepeating({ "POST /api/v1/tasks": answer.handler });
    await user.type(screen.getByLabelText("Title"), "Change AC filter");
    const form = screen.getByLabelText("Title").closest("form") as HTMLFormElement;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    answer.release();
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(count("POST /api/v1/tasks")).toBe(1);
  });

  test("Enter then a click, and two clicks, send one request", async () => {
    const answer = held(() => json(201, savedAfter()));
    const { user } = await openRepeating({ "POST /api/v1/tasks": answer.handler });
    await user.type(screen.getByLabelText("Title"), "Change AC filter");
    act(() => {
      fireEvent.submit(screen.getByLabelText("Title").closest("form") as HTMLFormElement);
      screen.getByRole("button", { name: "Add task" }).click();
    });
    pressTwice(screen.getByRole("button", { name: "Add task" }));
    answer.release();
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(count("POST /api/v1/tasks")).toBe(1);
  });

  test("while the save is on its way the new fields are busy and the request carries what was on screen", async () => {
    const answer = held(() => json(201, savedAfter()));
    const { user } = await openRepeating({ "POST /api/v1/tasks": answer.handler });
    await user.type(screen.getByLabelText("Title"), "Change AC filter");
    await user.click(screen.getByRole("button", { name: "Add task" }));
    await waitFor(() => expect(count("POST /api/v1/tasks")).toBe(1));
    for (const field of [
      screen.getByLabelText("Interval"),
      screen.getByLabelText("First due", { selector: "input[type=date]" }),
      screen.getByRole("combobox", { name: "Unit" }),
      screen.getByRole("switch", { name: "Ends on a date" }),
      screen.getByRole("radio", { name: /One-off/ }),
    ]) {
      expect(field).toHaveAttribute("aria-disabled", "true");
    }
    await user.click(screen.getByRole("radio", { name: /One-off/ }));
    await user.click(screen.getByRole("switch", { name: "Ends on a date" }));
    expect(screen.getByRole("radio", { name: /Repeats after completion/ })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Ends on a date" })).not.toBeChecked();
    answer.release();
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(server.bodies["POST /api/v1/tasks"]).toEqual([
      {
        title: "Change AC filter",
        schedule: { kind: "afterCompletion", every: 1, unit: "months", firstDue: today },
        miss_policy: "staysUntilHandled",
      },
    ]);
  });
});

describe("editing", () => {
  const existing = task(7, "Bulk trash to the curb", {
    notes: "Old paint cans go to the depot.",
    schedule: { kind: "oneOff", when: { mode: "deadline", date: "2026-12-20" } },
    assignee_id: alex.id,
    room_id: garage.id,
  });
  const path = `/api/v1/tasks/${existing.id}`;
  async function openExisting(extra: Handlers = {}) {
    const view = await open(`/tasks/${existing.id}`, { [`GET ${path}`]: () => json(200, existing), ...extra });
    await screen.findByLabelText("Title");
    return view;
  }

  test("it loads the task into the form, with its title as the heading", async () => {
    await openExisting();
    expect(screen.getByRole("heading", { level: 1, name: "Bulk trash to the curb" })).toBeVisible();
    expect(screen.getByText("Edit task")).toBeVisible(); // the eyebrow
    expect(screen.getByLabelText("Title")).toHaveValue("Bulk trash to the curb");
    expect(screen.getByLabelText("Notes (optional)")).toHaveValue("Old paint cans go to the depot.");
    expect(screen.getByRole("radio", { name: "By a deadline" })).toBeChecked();
    expect(screen.getByLabelText("Deadline")).toHaveValue("2026-12-20");
    expect(screen.getByRole("radio", { name: "Alex" })).toBeChecked();
    expect(screen.getByRole("combobox", { name: "Room" })).toHaveDisplayValue("Garage");
    expect(screen.getByRole("button", { name: "Save task" })).toBeVisible();
  });

  test("saving sends a PUT with every field, so one emptied is sent as left out", async () => {
    const { user } = await openExisting({ [`PUT ${path}`]: () => json(200, existing) });
    await user.clear(screen.getByLabelText("Notes (optional)"));
    await user.click(screen.getByRole("radio", { name: "Nobody" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Room" }), "No room");
    await user.click(screen.getByRole("button", { name: "Save task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(server.bodies[`PUT ${path}`]).toEqual([
      {
        title: "Bulk trash to the curb",
        schedule: { kind: "oneOff", when: { mode: "deadline", date: "2026-12-20" } },
        miss_policy: "staysUntilHandled",
      },
    ]);
  });

  test("a task with no date comes back as No date, and a day is offered when it is chosen", async () => {
    const undated = task(8, "Whenever");
    const url = `/api/v1/tasks/${undated.id}`;
    const { user } = await open(`/tasks/${undated.id}`, { [`GET ${url}`]: () => json(200, undated) });
    await screen.findByLabelText("Title");
    expect(screen.getByRole("radio", { name: "No date" })).toBeChecked();
    await user.click(screen.getByRole("radio", { name: "On a day" }));
    expect(screen.getByLabelText("Scheduled day")).toHaveValue(today);
  });

  test("a day before today is not refused by the browser: the server decides", async () => {
    const old = task(9, "From before", {
      schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: "2026-11-20" } },
    });
    const url = `/api/v1/tasks/${old.id}`;
    const { user } = await open(`/tasks/${old.id}`, {
      [`GET ${url}`]: () => json(200, old),
      [`PUT ${url}`]: () => json(200, old),
    });
    await screen.findByLabelText("Title");
    await user.type(screen.getByLabelText("Title"), " renamed");
    await user.click(screen.getByRole("button", { name: "Save task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(count(`PUT ${url}`)).toBe(1);
  });

  test("Enter twice on a task sends one PUT", async () => {
    const answer = held(() => json(200, existing));
    await openExisting({ [`PUT ${path}`]: answer.handler });
    const form = screen.getByLabelText("Title").closest("form") as HTMLFormElement;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    answer.release();
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(count(`PUT ${path}`)).toBe(1);
  });

  test("what is typed is not replaced by a read of the task, nor by a live message", async () => {
    let remote = existing;
    const { user } = await openExisting({ [`GET ${path}`]: () => json(200, remote) });
    await user.type(screen.getByLabelText("Title"), " (mine)");
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    // Somebody else renames it and gives it another room: the read brings something new.
    remote = { ...existing, title: "Bulk trash, renamed elsewhere", room_id: kitchen.id };
    act(() => socket.receive({ type: "tasks.changed" }));
    await screen.findByRole("heading", { level: 1, name: "Bulk trash, renamed elsewhere" });
    act(() => socket.receive({ type: "rooms.changed" }));
    await waitFor(() => expect(count("GET /api/v1/rooms")).toBeGreaterThan(1));
    expect(screen.getByLabelText("Title")).toHaveValue("Bulk trash to the curb (mine)");
    expect(screen.getByRole("combobox", { name: "Room" })).toHaveDisplayValue("Garage");
  });

  test("the page title follows the task's title once it is read", async () => {
    const answer = held(() => json(200, existing));
    await open(`/tasks/${existing.id}`, { [`GET ${path}`]: answer.handler });
    await screen.findByRole("heading", { level: 1, name: "Edit task" });
    answer.release();
    await screen.findByRole("heading", { level: 1, name: "Bulk trash to the curb" });
    await waitFor(() => expect(document.title).toBe("Bulk trash to the curb · Homeganizr"));
  });

  test("a room removed elsewhere while the editor is open falls back, visibly, to No room, and that is what is saved", async () => {
    let rooms = [garage];
    const { user } = await openExisting({
      "GET /api/v1/rooms": () => json(200, rooms),
      [`PUT ${path}`]: () => json(200, existing),
    });
    expect(screen.getByRole("combobox", { name: "Room" })).toHaveDisplayValue("Garage");
    rooms = [];
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    act(() => socket.receive({ type: "rooms.changed" }));
    await waitFor(() =>
      expect(within(screen.getByRole("combobox", { name: "Room" })).getAllByRole("option")).toHaveLength(1),
    );
    expect(screen.getByRole("combobox", { name: "Room" })).toHaveValue("");
    expect(screen.getByRole("combobox", { name: "Room" })).toHaveDisplayValue("No room");
    const side = screen.getByText("In plain words").closest("aside") as HTMLElement;
    expect(within(side).getByText("No room")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Save task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(server.bodies[`PUT ${path}`]![0]).not.toHaveProperty("room_id");
    expect(server.bodies[`PUT ${path}`]![0]).toHaveProperty("assignee_id", alex.id);
  });

  test("a person who has left falls back, visibly, to Nobody, and that is what is saved", async () => {
    let members = [samMember, alex];
    const { user, client } = await openExisting({
      "GET /api/v1/members": () => json(200, members),
      [`PUT ${path}`]: () => json(200, existing),
    });
    expect(screen.getByRole("radio", { name: "Alex" })).toBeChecked();
    members = [samMember];
    await act(() => client.refetchQueries({ queryKey: memberKeys.list })); // read again when the window comes back to the front
    await waitFor(() => expect(screen.queryByRole("radio", { name: "Alex" })).toBeNull());
    expect(screen.getByRole("radio", { name: "Nobody" })).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Save task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(server.bodies[`PUT ${path}`]![0]).not.toHaveProperty("assignee_id");
  });

  test("a task that is not there says so plainly, with a way back to Now", async () => {
    await open("/tasks/0198d000-0000-7000-8000-000000000099", {
      "GET /api/v1/tasks/0198d000-0000-7000-8000-000000000099": () => refusal(404, "task_not_found", "No such task."),
    });
    expect(await screen.findByText("This task isn't here any more.")).toBeVisible();
    expect(screen.getByRole("link", { name: "Back to Now" })).toHaveAttribute("href", "/now");
    expect(screen.queryByLabelText("Title")).toBeNull();
  });

  test("the way to Now from a task that is not there carries the Who and Room the editor was opened with, and not Find or Sort", async () => {
    const missing = "0198d000-0000-7000-8000-000000000099";
    await open(
      { pathname: `/tasks/${missing}`, state: { from: `/tasks?q=bins&sort=az&who=me&room=${garage.id}`, tasks: true } },
      { [`GET /api/v1/tasks/${missing}`]: () => refusal(404, "task_not_found", "No such task.") },
    );
    expect(await screen.findByText("This task isn't here any more.")).toBeVisible();
    expect(screen.getByRole("link", { name: "Back to Now" })).toHaveAttribute("href", `/now?who=me&room=${garage.id}`);
  });

  test("Try again: two presses send one read", async () => {
    let fail = true;
    const answer = held(() => json(200, existing));
    const { client } = await open(`/tasks/${existing.id}`, {
      [`GET ${path}`]: () => (fail ? json(429, { code: "too_many_requests", message: "Wait." }) : answer.handler()),
    });
    expect(await screen.findByText("The task could not be loaded.")).toBeVisible();
    fail = false;
    const reads = count(`GET ${path}`);
    // With no data yet the library shares a read on its way, so the requests alone cannot tell: count the reads asked for.
    const asked = vi.spyOn(client.getQueryCache().find({ queryKey: taskKeys.one(existing.id), exact: true })!, "fetch");
    pressTwice(screen.getByRole("button", { name: "Try again" }));
    answer.release();
    expect(await screen.findByLabelText("Title")).toHaveValue("Bulk trash to the curb");
    expect(count(`GET ${path}`)).toBe(reads + 1);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  test("Try again, with a list that is kept but whose last read failed: two presses send one read of it", async () => {
    // The rooms were read, then a live signal's read of them failed; the task itself could not be read.
    let roomReads = 0;
    const rooms = held(() => json(200, [kitchen, garage]));
    let failTask = true;
    await open(`/tasks/${existing.id}`, {
      [`GET ${path}`]: () =>
        failTask ? json(429, { code: "too_many_requests", message: "Wait." }) : json(200, existing),
      "GET /api/v1/rooms": () => {
        roomReads += 1;
        return roomReads === 1
          ? json(200, [kitchen, garage])
          : roomReads === 2
            ? json(503, { code: "unavailable", message: "Busy." })
            : rooms.handler();
      },
    });
    expect(await screen.findByText("The task could not be loaded.")).toBeVisible();
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    act(() => socket.receive({ type: "rooms.changed" }));
    await waitFor(() => expect(roomReads).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    failTask = false;
    pressTwice(screen.getByRole("button", { name: "Try again" }));
    rooms.release();
    expect(await screen.findByLabelText("Title")).toHaveValue("Bulk trash to the curb");
    expect(count("GET /api/v1/rooms")).toBe(3);
  });

  test("an address that is not a task's id is a task that is not here, and nothing is asked", async () => {
    await open("/tasks/not-a-uuid");
    expect(await screen.findByText("This task isn't here any more.")).toBeVisible();
    expect(screen.queryByText("The task could not be loaded.")).toBeNull();
    expect(server.requests.some((request) => request.startsWith("GET /api/v1/tasks/"))).toBe(false);
  });

  test("a task that could not be read offers to try again", async () => {
    let fail = true;
    const { user } = await open(`/tasks/${existing.id}`, {
      [`GET ${path}`]: () => (fail ? json(429, { code: "too_many_requests", message: "Wait." }) : json(200, existing)),
    });
    expect(await screen.findByText("The task could not be loaded.")).toBeVisible();
    fail = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText("Title")).toHaveValue("Bulk trash to the curb");
  });
});

describe("editing a task that repeats after completion", () => {
  const repeating = task(7, "Change AC filter", {
    notes: "Blue one.",
    schedule: { kind: "afterCompletion", every: 1, unit: "months", firstDue: "2026-11-02" },
    assignee_id: alex.id,
    room_id: garage.id,
  });
  const path = `/api/v1/tasks/${repeating.id}`;
  async function openRepeatingTask(existing: Task = repeating, extra: Handlers = {}) {
    const view = await open(`/tasks/${existing.id}`, {
      [`GET /api/v1/tasks/${existing.id}`]: () => json(200, existing),
      "POST /api/v1/schedule/preview": () => afterPreview(["2026-12-03", "2027-01-03", "2027-02-03"]),
      ...extra,
    });
    await screen.findByLabelText("Title");
    return view;
  }

  test("opens as itself, with its rule, its first due date (in the past as it is) and its end switch", async () => {
    await openRepeatingTask();
    expect(screen.getByRole("radio", { name: /Repeats after completion/ })).toBeChecked();
    expect(screen.getByLabelText("Interval")).toHaveValue(1);
    expect(screen.getByRole("combobox", { name: "Unit" })).toHaveDisplayValue("month");
    expect(screen.getByLabelText("First due", { selector: "input[type=date]" })).toHaveValue("2026-11-02");
    expect(screen.getByRole("switch", { name: "Ends on a date" })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "Alex" })).toBeChecked();
  });

  test("a task with an end date opens with the switch on and the date shown", async () => {
    await openRepeatingTask(
      task(8, "Ends", {
        schedule: { kind: "afterCompletion", every: 3, unit: "days", firstDue: "2026-12-05", end: "2027-03-01" },
      }),
    );
    expect(screen.getByRole("switch", { name: "Ends on a date" })).toBeChecked();
    expect(screen.getByLabelText("End date")).toHaveValue("2027-03-01");
    expect(screen.getByLabelText("Interval")).toHaveValue(3);
    expect(screen.getByRole("combobox", { name: "Unit" })).toHaveDisplayValue("days");
  });

  test("the dates shown follow a change made elsewhere, and what is typed stays", async () => {
    let dates = ["2026-12-03", "2027-01-03", "2027-02-03"];
    const { user } = await openRepeatingTask(repeating, { "POST /api/v1/schedule/preview": () => afterPreview(dates) });
    await user.type(screen.getByLabelText("Title"), " (mine)");
    const side = screen.getByText("In plain words").closest("aside") as HTMLElement;
    await within(side).findByText(/3 December 2026/);
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    // Done in another window: the next occurrence is a month later.
    dates = ["2027-01-05", "2027-02-05", "2027-03-05"];
    act(() => socket.receive({ type: "tasks.changed" }));
    await within(side).findByText(/5 January 2027/);
    expect(within(side).queryByText(/3 December 2026/)).toBeNull();
    expect(screen.getByLabelText("Title")).toHaveValue("Change AC filter (mine)");
  });

  test("saved untouched it goes back as it was, even with a first due date in the past", async () => {
    const { user } = await openRepeatingTask(repeating, { [`PUT ${path}`]: () => json(200, repeating) });
    await user.click(screen.getByRole("button", { name: "Save task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(server.bodies[`PUT ${path}`]).toEqual([
      {
        title: "Change AC filter",
        notes: "Blue one.",
        schedule: { kind: "afterCompletion", every: 1, unit: "months", firstDue: "2026-11-02" },
        miss_policy: "staysUntilHandled",
        assignee_id: alex.id,
        room_id: garage.id,
      },
    ]);
    expect(screen.queryByText(/Saved\. It will show/)).toBeNull();
  });

  test("changing the interval saves the new interval and nothing else", async () => {
    const { user } = await openRepeatingTask(repeating, { [`PUT ${path}`]: () => json(200, repeating) });
    await user.clear(screen.getByLabelText("Interval"));
    await user.type(screen.getByLabelText("Interval"), "2");
    await user.selectOptions(screen.getByRole("combobox", { name: "Unit" }), "weeks");
    await user.click(screen.getByRole("button", { name: "Save task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(server.bodies[`PUT ${path}`]![0]).toMatchObject({
      schedule: { kind: "afterCompletion", every: 2, unit: "weeks", firstDue: "2026-11-02" },
    });
  });

  test("the plain words are asked about with the task's id, for a repeating task and for a one-off one, and not for a new task", async () => {
    await openRepeatingTask();
    await screen.findByText("Every month after it's done.");
    expect(server.requests.filter((request) => request === "POST /api/v1/schedule/preview")).not.toHaveLength(0);
    const asked = (calls: Array<Parameters<typeof fetch>>) =>
      calls
        .map((call) => new URL((call[0] as Request).url))
        .filter((url) => url.pathname === "/api/v1/schedule/preview")
        .map((url) => url.search);
    expect(asked(vi.mocked(globalThis.fetch).mock.calls as Array<Parameters<typeof fetch>>)).toEqual([
      `?taskId=${repeating.id}&missPolicy=staysUntilHandled`,
    ]);
  });

  test("a one-off task is previewed with its id too, and a new task without one", async () => {
    const oneOff = task(9, "Paint", {
      schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: "2026-11-20" } },
    });
    await open(`/tasks/${oneOff.id}`, { [`GET /api/v1/tasks/${oneOff.id}`]: () => json(200, oneOff) });
    await screen.findByLabelText("Title");
    await screen.findByText("Once, on Saturday 12 December 2026.");
    const searches = () =>
      vi
        .mocked(globalThis.fetch)
        .mock.calls.map((call) => new URL((call[0] as Request).url))
        .filter((url) => url.pathname === "/api/v1/schedule/preview")
        .map((url) => url.search);
    expect(searches()).toEqual([`?taskId=${oneOff.id}&missPolicy=staysUntilHandled`]);
  });

  test("a new task is previewed without an id", async () => {
    await openNew();
    await screen.findByText("Once, on Saturday 12 December 2026.");
    const searches = vi
      .mocked(globalThis.fetch)
      .mock.calls.map((call) => new URL((call[0] as Request).url))
      .filter((url) => url.pathname === "/api/v1/schedule/preview")
      .map((url) => url.search);
    expect(searches).toEqual(["?missPolicy=staysUntilHandled"]);
  });

  test("the kind can be changed on an existing task, in either direction", async () => {
    const { user } = await openRepeatingTask(repeating, { [`PUT ${path}`]: () => json(200, repeating) });
    await user.click(screen.getByRole("radio", { name: /One-off/ }));
    expect(screen.getByRole("radio", { name: "On a day" })).toBeChecked();
    expect(screen.getByLabelText("Scheduled day")).toHaveValue(today);
    await user.click(screen.getByRole("radio", { name: "No date" }));
    await user.click(screen.getByRole("button", { name: "Save task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(server.bodies[`PUT ${path}`]).toEqual([
      {
        title: "Change AC filter",
        notes: "Blue one.",
        schedule: { kind: "oneOff", when: { mode: "noDate" } },
        miss_policy: "staysUntilHandled",
        assignee_id: alex.id,
        room_id: garage.id,
      },
    ]);
  });

  test("a one-off task made to repeat starts at every 1 month, first due today", async () => {
    const oneOff = task(9, "Paint", { schedule: { kind: "oneOff", when: { mode: "deadline", date: "2026-12-20" } } });
    const { user } = await open(`/tasks/${oneOff.id}`, {
      [`GET /api/v1/tasks/${oneOff.id}`]: () => json(200, oneOff),
      [`PUT /api/v1/tasks/${oneOff.id}`]: () => json(200, savedAfter()),
      "POST /api/v1/schedule/preview": () => afterPreview(),
    });
    await screen.findByLabelText("Title");
    await user.click(screen.getByRole("radio", { name: /Repeats after completion/ }));
    expect(screen.getByLabelText("Interval")).toHaveValue(1);
    expect(screen.getByLabelText("First due", { selector: "input[type=date]" })).toHaveValue(today);
    await user.click(screen.getByRole("button", { name: "Save task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(server.bodies[`PUT /api/v1/tasks/${oneOff.id}`]).toEqual([
      {
        title: "Paint",
        schedule: { kind: "afterCompletion", every: 1, unit: "months", firstDue: today },
        miss_policy: "staysUntilHandled",
      },
    ]);
  });

  test("Enter twice sends one PUT", async () => {
    const answer = held(() => json(200, repeating));
    await openRepeatingTask(repeating, { [`PUT ${path}`]: answer.handler });
    const form = screen.getByLabelText("Title").closest("form") as HTMLFormElement;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    answer.release();
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(count(`PUT ${path}`)).toBe(1);
  });
});

test("changing screen sets the page title and puts focus on the heading", async () => {
  const { user } = await open("/now", { "GET /api/v1/now": () => json(200, emptyNow(today)) });
  await screen.findByRole("heading", { level: 1, name: "Now" });
  await user.click(screen.getAllByRole("link", { name: "Add task" })[0]!);
  const heading = await screen.findByRole("heading", { level: 1, name: "New task" });
  await waitFor(() => expect(heading).toHaveFocus());
  expect(document.title).toBe("New task · Homeganizr");
});

test("the House page header offers Add task at computer size, like the other screens", async () => {
  await open("/house", {});
  await screen.findByRole("heading", { level: 1, name: "House" });
  const head = screen.getByRole("heading", { level: 1, name: "House" }).closest("main") as HTMLElement;
  expect(within(head).getByRole("link", { name: /Add task/ })).toHaveAttribute("href", "/tasks/new");
});

test("Add task from a screen comes back to that screen", async () => {
  const { user } = await open("/house", {});
  await screen.findByRole("heading", { level: 1, name: "House" });
  await user.click(screen.getAllByRole("link", { name: /Add task/ })[0]!);
  await screen.findByLabelText("Title");
  expect(screen.getByRole("link", { name: "Cancel" })).toHaveAttribute("href", "/house");
});

test("the ids of the fixtures look like the server's", () => {
  expect(id("d", 7)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

describe("tasks that repeat on the calendar", () => {
  const calendarPreview = (dates = ["2026-12-02", "2026-12-09", "2026-12-16"]) =>
    json(200, {
      sentence: "Every week, counted from Wednesday 2 December 2026.",
      note: "Fixed to the calendar: doing it early or late never moves the next one.",
      nextDates: dates,
    });
  const savedCalendar = (over: Partial<Task> = {}): Task =>
    task(1, "Saved", {
      schedule: { kind: "calendar", from: today, rule: { pattern: "interval", every: 1, unit: "weeks" } },
      miss_policy: "autoDiscard",
      ...over,
    });
  const previews = () => server.bodies["POST /api/v1/schedule/preview"] ?? [];
  const previewSearches = () =>
    vi
      .mocked(globalThis.fetch)
      .mock.calls.map((call) => new URL((call[0] as Request).url))
      .filter((url) => url.pathname === "/api/v1/schedule/preview")
      .map((url) => url.search);
  const policy = () => screen.getByRole("group", { name: "What happens if the day passes" });
  const sentRule = () => (server.bodies["POST /api/v1/tasks"]![0] as { schedule: unknown }).schedule;

  /** The new-task editor with "Repeats on the calendar" chosen. */
  async function openCalendar(extra: Handlers = {}, from?: string) {
    const view = await openNew({ "POST /api/v1/schedule/preview": () => calendarPreview(), ...extra }, from);
    await view.user.click(screen.getByRole("radio", { name: /Repeats on the calendar/ }));
    return view;
  }

  test("a new task still starts one-off; the calendar card is the third", async () => {
    await openNew();
    const group = screen.getByRole("group", { name: "Kind of schedule" });
    expect(within(group).getByRole("radio", { name: /One-off/ })).toBeChecked();
    expect(
      within(group)
        .getAllByRole("radio")
        .map((card) => (card.closest("label") as HTMLElement).textContent),
    ).toContain("Repeats on the calendarFixed dates. Nothing you do moves the next one.");
    expect(screen.queryByLabelText("Pattern")).toBeNull();
  });

  test("chosen, it starts at every 1 week counted from today, with no end, and offers the four patterns", async () => {
    await openCalendar();
    expect(screen.getByRole("combobox", { name: "Pattern" })).toHaveDisplayValue("Regular interval");
    expect(
      within(screen.getByRole("combobox", { name: "Pattern" }))
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Regular interval", "Chosen weekdays", "A day of the month", "Weekday of the month"]);
    expect(screen.getByLabelText("Interval")).toHaveValue(1);
    expect(screen.getByRole("combobox", { name: "Unit" })).toHaveDisplayValue("week");
    expect(screen.getByLabelText("Counted from")).toHaveValue(today);
    expect(screen.getByLabelText("Counted from")).toHaveAccessibleDescription(
      "Decides which weeks count. A new schedule starts on the first match on or after this date and today.",
    );
    expect(screen.getByRole("switch", { name: "Ends on a date" })).not.toBeChecked();
    expect(await screen.findByText("Every week, counted from Wednesday 2 December 2026.")).toBeVisible();
    await waitFor(() =>
      expect(previews().at(-1)).toEqual({
        kind: "calendar",
        from: today,
        rule: { pattern: "interval", every: 1, unit: "weeks" },
      }),
    );
    expect(previewSearches().at(-1)).toBe("?missPolicy=autoDiscard");
    expect(screen.getByText("Fixed to the calendar: doing it early or late never moves the next one.")).toBeVisible();
    expect(screen.getByText("Wednesday 2 December 2026")).toBeVisible();
  });

  test("the hint under the counted-from date follows what is counted", async () => {
    const { user } = await openCalendar();
    const hint = () => screen.getByLabelText("Counted from").getAttribute("aria-describedby");
    const text = () => document.getElementById(hint()!)!.textContent;
    await user.selectOptions(screen.getByRole("combobox", { name: "Unit" }), "days");
    expect(text()).toMatch(/^Decides which days count\./);
    await user.selectOptions(screen.getByRole("combobox", { name: "Unit" }), "years");
    expect(text()).toMatch(/^Decides which years count\./);
    await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "weekdays");
    expect(text()).toMatch(/^Decides which weeks count\./);
    await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "dayOfMonth");
    expect(text()).toMatch(/^Decides which months count\./);
    await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "nthWeekday");
    expect(text()).toMatch(/^Decides which months count\./);
  });

  test("the counted-from date may be in the past: nothing refuses it in the browser", async () => {
    const { user } = await openCalendar({ "POST /api/v1/tasks": () => json(201, savedCalendar()) });
    await user.type(screen.getByLabelText("Title"), "Bulk trash");
    fireEvent.change(screen.getByLabelText("Counted from"), { target: { value: "2026-03-01" } });
    await user.click(screen.getByRole("button", { name: "Add task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(sentRule()).toEqual({
      kind: "calendar",
      from: "2026-03-01",
      rule: { pattern: "interval", every: 1, unit: "weeks" },
    });
  });

  test("every pattern has its own fields and is posted as the contract says", async () => {
    const { user } = await openCalendar({ "POST /api/v1/tasks": () => json(201, savedCalendar()) });
    await user.type(screen.getByLabelText("Title"), "Bulk trash");

    await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "nthWeekday");
    expect(screen.getByRole("combobox", { name: "Which one" })).toHaveDisplayValue("first");
    expect(
      within(screen.getByRole("combobox", { name: "Which one" }))
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["first", "second", "third", "fourth", "last"]);
    expect(
      within(screen.getByRole("combobox", { name: "Weekday" }))
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]);
    await user.selectOptions(screen.getByRole("combobox", { name: "Which one" }), "last");
    await user.selectOptions(screen.getByRole("combobox", { name: "Weekday" }), "wednesday");
    await user.clear(screen.getByLabelText("Every how many months"));
    await user.type(screen.getByLabelText("Every how many months"), "3");
    await waitFor(() =>
      expect(previews().at(-1)).toEqual({
        kind: "calendar",
        from: today,
        rule: { pattern: "nthWeekday", every: 3, ordinal: "last", weekday: "wednesday" },
      }),
    );

    await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "dayOfMonth");
    expect(screen.getByText("of the month, every")).toBeVisible();
    await user.clear(screen.getByLabelText("Day of the month"));
    await user.type(screen.getByLabelText("Day of the month"), "31");
    await waitFor(() =>
      expect(previews().at(-1)).toEqual({
        kind: "calendar",
        from: today,
        rule: { pattern: "dayOfMonth", every: 3, day: 31 },
      }),
    );

    await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "weekdays");
    const days = screen.getByRole("group", { name: "Weekdays" });
    expect(
      within(days)
        .getAllByRole("checkbox")
        .map((box) => box.getAttribute("value")),
    ).toEqual(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]);
    // Chosen out of order, saved Monday first
    await user.click(within(days).getByRole("checkbox", { name: "Thursday" }));
    await user.click(within(days).getByRole("checkbox", { name: "Monday" }));
    await user.clear(screen.getByLabelText("Every how many weeks"));
    await user.type(screen.getByLabelText("Every how many weeks"), "2");
    await waitFor(() =>
      expect(previews().at(-1)).toEqual({
        kind: "calendar",
        from: today,
        rule: { pattern: "weekdays", every: 2, weekdays: ["monday", "thursday"] },
      }),
    );

    await user.click(screen.getByRole("button", { name: "Add task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(sentRule()).toEqual({
      kind: "calendar",
      from: today,
      rule: { pattern: "weekdays", every: 2, weekdays: ["monday", "thursday"] },
    });
  });

  test("the fields of a pattern are kept when another is chosen and the first is chosen again", async () => {
    const { user } = await openCalendar();
    await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "dayOfMonth");
    await user.clear(screen.getByLabelText("Day of the month"));
    await user.type(screen.getByLabelText("Day of the month"), "15");
    await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "interval");
    await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "dayOfMonth");
    expect(screen.getByLabelText("Day of the month")).toHaveValue(15);
  });

  test("with the end switch on, the end goes in the schedule", async () => {
    const { user } = await openCalendar({ "POST /api/v1/tasks": () => json(201, savedCalendar()) });
    await user.type(screen.getByLabelText("Title"), "Bulk trash");
    await user.click(screen.getByRole("switch", { name: "Ends on a date" }));
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2027-06-30" } });
    await user.click(screen.getByRole("button", { name: "Add task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(sentRule()).toEqual({
      kind: "calendar",
      from: today,
      end: "2027-06-30",
      rule: { pattern: "interval", every: 1, unit: "weeks" },
    });
  });

  describe("with no weekday chosen", () => {
    test("the plain words say to pick one, nothing is asked of the server, and Add task says so at the field", async () => {
      const { user } = await openCalendar();
      await screen.findByText("Every week, counted from Wednesday 2 December 2026.");
      await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "weekdays");
      const side = screen.getByRole("complementary");
      expect(within(side).getByText("Pick at least one weekday.")).toBeVisible();
      expect(within(side).getByText("Pick a weekday to see the dates.")).toBeVisible();
      const asked = previews().length;
      await user.type(screen.getByLabelText("Title"), "Bulk trash");
      await user.click(screen.getByRole("button", { name: "Add task" }));
      await waitFor(() => expect(screen.getAllByText("Pick at least one weekday.")).toHaveLength(2)); // the note, and the plain words
      expect(screen.getByRole("group", { name: "Weekdays" }).closest("form")).toContainElement(
        screen.getAllByText("Pick at least one weekday.")[0]!,
      );
      expect(within(screen.getByRole("group", { name: "Weekdays" })).getAllByRole("checkbox")[0]).toHaveFocus();
      expect(count("POST /api/v1/tasks")).toBe(0);
      expect(previews()).toHaveLength(asked);
      // Choosing one takes the note away and asks the server
      await user.click(
        within(screen.getByRole("group", { name: "Weekdays" })).getByRole("checkbox", { name: "Friday" }),
      );
      expect(screen.queryByText("Pick at least one weekday.")).toBeNull();
      await waitFor(() =>
        expect(previews().at(-1)).toMatchObject({ rule: { pattern: "weekdays", weekdays: ["friday"] } }),
      );
    });

    test("the weekday keys show two letters and are read by their whole name", async () => {
      const { user } = await openCalendar();
      await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "weekdays");
      const days = within(screen.getByRole("group", { name: "Weekdays" }));
      expect(days.getByRole("checkbox", { name: "Wednesday" })).not.toBeChecked();
      expect((days.getByRole("checkbox", { name: "Wednesday" }).closest("label") as HTMLElement).textContent).toBe(
        "WeWednesday",
      );
    });
  });

  test.each([
    ["an empty interval", "Interval", "", "Pick a whole number from 1 to 999."],
    ["an interval of 1000", "Interval", "1000", "Pick a whole number from 1 to 999."],
    ["an empty counted-from date", "Counted from", "", "Pick the day it is counted from."],
  ])("%s gets its note at the field on submit, with no request", async (_name, field, value, note) => {
    const { user } = await openCalendar();
    await user.type(screen.getByLabelText("Title"), "Bulk trash");
    fireEvent.change(screen.getByLabelText(field), { target: { value } });
    await user.click(screen.getByRole("button", { name: "Add task" }));
    expect(await screen.findByText(note)).toBeVisible();
    expect(screen.getByLabelText(field)).toHaveFocus();
    expect(screen.getByLabelText(field)).toBeInvalid();
    expect(screen.getByLabelText(field)).toHaveAccessibleDescription(expect.stringContaining(note));
    expect(count("POST /api/v1/tasks")).toBe(0);
  });

  test.each(["", "0", "32"])("a day of the month of %j gets its note at the day, with no request", async (value) => {
    const { user } = await openCalendar();
    await user.type(screen.getByLabelText("Title"), "Bulk trash");
    await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "dayOfMonth");
    fireEvent.change(screen.getByLabelText("Day of the month"), { target: { value } });
    await user.click(screen.getByRole("button", { name: "Add task" }));
    expect(await screen.findByText("Pick a day of the month from 1 to 31.")).toBeVisible();
    expect(screen.getByLabelText("Day of the month")).toHaveFocus();
    expect(screen.getByLabelText("Day of the month")).toBeInvalid();
    expect(count("POST /api/v1/tasks")).toBe(0);
  });

  test("the server's note for an end date before the counted-from date is shown at the end date, and goes when a date changes", async () => {
    const { user } = await openCalendar({
      "POST /api/v1/tasks": () =>
        refusal(422, "invalid_schedule", "The end date is before the date it is counted from."),
    });
    await user.type(screen.getByLabelText("Title"), "Bulk trash");
    await user.click(screen.getByRole("switch", { name: "Ends on a date" }));
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2026-12-01" } });
    await user.click(screen.getByRole("button", { name: "Add task" }));
    await waitFor(() =>
      expect(screen.getByLabelText("End date")).toHaveAccessibleDescription(
        "The end date is before the date it is counted from.",
      ),
    );
    expect(screen.getByLabelText("End date")).toHaveFocus();
    fireEvent.change(screen.getByLabelText("Counted from"), { target: { value: "2026-11-01" } });
    expect(screen.queryByText("The end date is before the date it is counted from.")).toBeNull();
  });

  test("the server's note for a rule that can never occur is shown at the rule", async () => {
    const { user } = await openCalendar({
      "POST /api/v1/tasks": () => refusal(422, "invalid_schedule", "There is no such date. Pick another day."),
    });
    await user.type(screen.getByLabelText("Title"), "Bulk trash");
    await user.click(screen.getByRole("button", { name: "Add task" }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Pattern" })).toHaveAccessibleDescription(
        "There is no such date. Pick another day.",
      ),
    );
    expect(screen.getByRole("combobox", { name: "Pattern" })).toHaveFocus();
  });

  test("a new rule whose first date comes after its end is refused by the plain words: the server's own words stand in place of the sentence and the dates", async () => {
    // Today is Wednesday 2 December: the 1st of the month next comes on 1 January, after an end date of the 10th.
    const { user } = await openCalendar({
      "POST /api/v1/schedule/preview": async (request) => {
        const body = (await request.clone().json()) as {
          kind: string;
          end?: string;
          rule: { pattern: string; day?: number };
        };
        return body.kind === "calendar" &&
          body.rule.pattern === "dayOfMonth" &&
          body.rule.day === 1 &&
          body.end === "2026-12-10"
          ? refusal(422, "invalid_schedule", "None of this schedule's days falls between today and the end date.")
          : calendarPreview();
      },
    });
    await screen.findByText("Every week, counted from Wednesday 2 December 2026.");
    await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "dayOfMonth");
    await user.clear(screen.getByLabelText("Day of the month"));
    await user.type(screen.getByLabelText("Day of the month"), "1");
    await user.click(screen.getByRole("switch", { name: "Ends on a date" }));
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2026-12-10" } });
    const side = within(screen.getByRole("complementary"));
    expect(await side.findByText("None of this schedule's days falls between today and the end date.")).toBeVisible();
    expect(side.queryByText(/counted from/)).toBeNull();
    expect(side.queryByText("Next dates")).toBeNull();
  });

  test("an existing task whose rule has no date left (nothing open after it ended) is answered with no dates, and the plain words say so", async () => {
    const ended = task(7, "Old rule", {
      schedule: {
        kind: "calendar",
        from: "2026-03-01",
        end: "2026-11-30",
        rule: { pattern: "interval", every: 1, unit: "weeks" },
      },
      miss_policy: "autoDiscard",
    });
    await open(`/tasks/${ended.id}`, {
      [`GET /api/v1/tasks/${ended.id}`]: () => json(200, ended),
      "POST /api/v1/schedule/preview": () => calendarPreview([]),
    });
    expect(await screen.findByText("No dates left before it ends.")).toBeVisible();
    expect(previewSearches()[0]).toContain(`taskId=${ended.id}`);
  });

  test("with fewer than three dates the plain words say it then ends", async () => {
    await openCalendar({ "POST /api/v1/schedule/preview": () => calendarPreview(["2026-12-02", "2026-12-09"]) });
    expect(await screen.findByText("Then it ends.")).toBeVisible();
  });

  describe("saving", () => {
    const later = (over: Partial<Task> = {}) => ({ ...savedCalendar(over), shows_on_now_from: "2026-12-09" });

    test("the day the server gives with the saved task sends the editor to Now, which says so, once, even from House", async () => {
      const { user } = await openCalendar({ "POST /api/v1/tasks": () => json(201, later()) }, "/house");
      await user.type(screen.getByLabelText("Title"), "Bulk trash");
      await user.click(screen.getByRole("button", { name: "Add task" }));
      await screen.findByRole("heading", { level: 1, name: "Now" });
      expect(await screen.findByText("Saved. It will show on Now on Wednesday 9 December 2026.")).toBeVisible();
    });

    test("a save makes no request but the save: nothing is read for the saved task afterwards", async () => {
      const { user } = await openCalendar({ "POST /api/v1/tasks": () => json(201, later()) });
      await user.type(screen.getByLabelText("Title"), "Bulk trash");
      await screen.findByText("Wednesday 2 December 2026");
      const before = previewSearches().length;
      await user.click(screen.getByRole("button", { name: "Add task" }));
      await screen.findByRole("heading", { level: 1, name: "Now" });
      expect(count("POST /api/v1/tasks")).toBe(1);
      expect(
        previewSearches()
          .slice(before)
          .filter((search) => search.includes(savedCalendar().id)),
      ).toEqual([]);
    });

    test("an edit saved with a later day says so, however the box looked before", async () => {
      const stored = task(7, "Bulk trash", {
        schedule: { kind: "calendar", from: "2026-03-01", rule: { pattern: "interval", every: 1, unit: "weeks" } },
        miss_policy: "autoDiscard",
      });
      const url = `/api/v1/tasks/${stored.id}`;
      const { user } = await open(`/tasks/${stored.id}`, {
        [`GET ${url}`]: () => json(200, stored),
        [`PUT ${url}`]: () => json(200, { ...stored, shows_on_now_from: "2026-12-09" }),
        "POST /api/v1/schedule/preview": () => calendarPreview(["2026-12-02"]), // the box's cache says today
      });
      await screen.findByText("Wednesday 2 December 2026");
      await user.type(screen.getByLabelText("Title"), " now");
      await user.click(screen.getByRole("button", { name: "Save task" }));
      await screen.findByRole("heading", { level: 1, name: "Now" });
      expect(await screen.findByText("Saved. It will show on Now on Wednesday 9 December 2026.")).toBeVisible();
    });

    test("without a day in the answer nothing is said, whatever the schedule looks like", async () => {
      const { user } = await openCalendar({
        "POST /api/v1/tasks": () =>
          json(
            201,
            savedCalendar({
              schedule: {
                kind: "calendar",
                from: "2027-01-01",
                rule: { pattern: "interval", every: 1, unit: "weeks" },
              },
            }),
          ),
      });
      await user.type(screen.getByLabelText("Title"), "Bulk trash");
      await user.click(screen.getByRole("button", { name: "Add task" }));
      await screen.findByRole("heading", { level: 1, name: "Now" });
      expect(screen.queryByText(/Saved\. It will show/)).toBeNull();
    });

    test("Enter twice sends one request", async () => {
      const answer = held(() => json(201, savedCalendar()));
      const { user } = await openCalendar({ "POST /api/v1/tasks": answer.handler });
      await user.type(screen.getByLabelText("Title"), "Bulk trash");
      const form = screen.getByLabelText("Title").closest("form") as HTMLFormElement;
      act(() => {
        fireEvent.submit(form);
        fireEvent.submit(form);
      });
      answer.release();
      await screen.findByRole("heading", { level: 1, name: "Now" });
      expect(count("POST /api/v1/tasks")).toBe(1);
    });

    test("Enter then a click, and two clicks, send one request", async () => {
      const answer = held(() => json(201, savedCalendar()));
      const { user } = await openCalendar({ "POST /api/v1/tasks": answer.handler });
      await user.type(screen.getByLabelText("Title"), "Bulk trash");
      act(() => {
        fireEvent.submit(screen.getByLabelText("Title").closest("form") as HTMLFormElement);
        screen.getByRole("button", { name: "Add task" }).click();
      });
      pressTwice(screen.getByRole("button", { name: "Add task" }));
      answer.release();
      await screen.findByRole("heading", { level: 1, name: "Now" });
      expect(count("POST /api/v1/tasks")).toBe(1);
    });

    test("while it is on its way the calendar fields and the policy are busy, and the request carries what was on screen", async () => {
      const answer = held(() => json(201, savedCalendar()));
      const { user } = await openCalendar({ "POST /api/v1/tasks": answer.handler });
      await user.type(screen.getByLabelText("Title"), "Bulk trash");
      await user.click(screen.getByRole("button", { name: "Add task" }));
      await waitFor(() => expect(count("POST /api/v1/tasks")).toBe(1));
      for (const field of [
        screen.getByRole("combobox", { name: "Pattern" }),
        screen.getByLabelText("Interval"),
        screen.getByLabelText("Counted from"),
        within(policy()).getByRole("radio", { name: /Stays until handled/ }),
      ]) {
        expect(field).toHaveAttribute("aria-disabled", "true");
      }
      await user.click(within(policy()).getByRole("radio", { name: /Stays until handled/ }));
      expect(within(policy()).getByRole("radio", { name: /Auto-discard/ })).toBeChecked();
      answer.release();
      await screen.findByRole("heading", { level: 1, name: "Now" });
      expect(server.bodies["POST /api/v1/tasks"]).toEqual([
        {
          title: "Bulk trash",
          schedule: { kind: "calendar", from: today, rule: { pattern: "interval", every: 1, unit: "weeks" } },
          miss_policy: "autoDiscard",
        },
      ]);
    });
  });

  describe("editing a task on the calendar", () => {
    const stored = task(7, "Bulk trash", {
      schedule: {
        kind: "calendar",
        from: "2026-03-01",
        end: "2028-12-31",
        rule: { pattern: "nthWeekday", every: 3, ordinal: "first", weekday: "wednesday" },
      },
      miss_policy: "staysUntilHandled",
      assignee_id: alex.id,
    });
    const path = `/api/v1/tasks/${stored.id}`;
    async function openStored(over: Task = stored, extra: Handlers = {}) {
      const url = `/api/v1/tasks/${over.id}`;
      const view = await open(`/tasks/${over.id}`, {
        [`GET ${url}`]: () => json(200, over),
        "POST /api/v1/schedule/preview": () => calendarPreview(),
        ...extra,
      });
      await screen.findByLabelText("Title");
      return view;
    }

    test("opens as itself, with the policy it has, and the plain words are asked with the task's id and its policy", async () => {
      await openStored();
      expect(screen.getByRole("radio", { name: /Repeats on the calendar/ })).toBeChecked();
      expect(screen.getByRole("combobox", { name: "Pattern" })).toHaveDisplayValue("Weekday of the month");
      expect(screen.getByRole("combobox", { name: "Which one" })).toHaveDisplayValue("first");
      expect(screen.getByRole("combobox", { name: "Weekday" })).toHaveDisplayValue("Wednesday");
      expect(screen.getByLabelText("Every how many months")).toHaveValue(3);
      expect(screen.getByLabelText("Counted from")).toHaveValue("2026-03-01");
      expect(screen.getByRole("switch", { name: "Ends on a date" })).toBeChecked();
      expect(screen.getByLabelText("End date")).toHaveValue("2028-12-31");
      expect(within(policy()).getByRole("radio", { name: /Stays until handled/ })).toBeChecked();
      await screen.findByText("Every week, counted from Wednesday 2 December 2026.");
      expect(previewSearches()).toEqual([`?taskId=${stored.id}&missPolicy=staysUntilHandled`]);
    });

    test("saved untouched it goes back as it was, with a counted-from date in the past and its own policy", async () => {
      const { user } = await openStored(stored, { [`PUT ${path}`]: () => json(200, stored) });
      await user.click(screen.getByRole("button", { name: "Save task" }));
      await screen.findByRole("heading", { level: 1, name: "Now" });
      expect(server.bodies[`PUT ${path}`]).toEqual([
        {
          title: "Bulk trash",
          schedule: {
            kind: "calendar",
            from: "2026-03-01",
            end: "2028-12-31",
            rule: { pattern: "nthWeekday", every: 3, ordinal: "first", weekday: "wednesday" },
          },
          miss_policy: "staysUntilHandled",
          assignee_id: alex.id,
        },
      ]);
    });

    test("each other pattern opens with its own fields", async () => {
      await openStored(
        task(8, "Gym", {
          schedule: {
            kind: "calendar",
            from: "2026-12-01",
            rule: { pattern: "weekdays", every: 2, weekdays: ["thursday", "monday"] },
          },
          miss_policy: "autoDiscard",
        }),
      );
      const days = within(screen.getByRole("group", { name: "Weekdays" }));
      expect(days.getByRole("checkbox", { name: "Monday" })).toBeChecked();
      expect(days.getByRole("checkbox", { name: "Thursday" })).toBeChecked();
      expect(days.getByRole("checkbox", { name: "Tuesday" })).not.toBeChecked();
      expect(screen.getByLabelText("Every how many weeks")).toHaveValue(2);
      expect(screen.getByRole("switch", { name: "Ends on a date" })).not.toBeChecked();
    });

    test("changing the kind does not change the policy it has", async () => {
      const { user } = await openStored();
      await user.click(screen.getByRole("radio", { name: /One-off/ }));
      expect(within(policy()).getByRole("radio", { name: /Stays until handled/ })).toBeChecked();
      await user.click(screen.getByRole("radio", { name: /Repeats after completion/ }));
      await user.click(screen.getByRole("radio", { name: /Repeats on the calendar/ }));
      expect(within(policy()).getByRole("radio", { name: /Stays until handled/ })).toBeChecked();
    });

    test("an existing one-off task with a stored auto-discard shows it, and changing it to a calendar task keeps it", async () => {
      const oneOff = task(9, "Auto", {
        schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: "2026-12-20" } },
        miss_policy: "autoDiscard",
      });
      const { user } = await openStored(oneOff, { [`PUT /api/v1/tasks/${oneOff.id}`]: () => json(200, oneOff) });
      expect(within(policy()).getByRole("radio", { name: /Auto-discard/ })).toBeChecked();
      await user.click(screen.getByRole("radio", { name: /Repeats on the calendar/ }));
      expect(within(policy()).getByRole("radio", { name: /Auto-discard/ })).toBeChecked();
      await user.click(screen.getByRole("button", { name: "Save task" }));
      await screen.findByRole("heading", { level: 1, name: "Now" });
      expect(server.bodies[`PUT /api/v1/tasks/${oneOff.id}`]![0]).toMatchObject({
        miss_policy: "autoDiscard",
        schedule: { kind: "calendar" },
      });
    });

    test("Enter twice sends one PUT", async () => {
      const answer = held(() => json(200, stored));
      await openStored(stored, { [`PUT ${path}`]: answer.handler });
      const form = screen.getByLabelText("Title").closest("form") as HTMLFormElement;
      act(() => {
        fireEvent.submit(form);
        fireEvent.submit(form);
      });
      answer.release();
      await screen.findByRole("heading", { level: 1, name: "Now" });
      expect(count(`PUT ${path}`)).toBe(1);
    });
  });
});

describe("If the day passes", () => {
  const preview = () => json(200, { sentence: "Once.", nextDates: ["2026-12-02"] });
  const policy = () => screen.getByRole("group", { name: "What happens if the day passes" });
  const chosen = () =>
    (within(policy()).getByRole("radio", { name: /Auto-discard/ }) as HTMLInputElement).checked ? "auto" : "stays";
  const facts = () => within(screen.getByRole("complementary"));

  test("two cards with the mockup's words and hint, and it is the third panel", async () => {
    await openNew();
    const cards = within(policy()).getAllByRole("radio");
    expect(cards.map((card) => (card.closest("label") as HTMLElement).textContent)).toEqual([
      "Auto-discardIt drops off the list on its own at the end of its day.",
      "Stays until handledIt stays on the list until someone completes or discards it.",
    ]);
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "What",
      "When",
      "If the day passes",
      "Who and where",
    ]);
    expect(screen.getByText('These tasks start on "stays until handled". Change it whenever you like.')).toBeVisible();
  });

  test("a one-off task starts on stays until handled; choosing the calendar kind moves it to auto-discard, and back, until it is touched", async () => {
    const { user } = await openNew();
    expect(chosen()).toBe("stays");
    expect(facts().getByText("Stays")).toBeVisible();
    await user.click(screen.getByRole("radio", { name: /Repeats on the calendar/ }));
    expect(chosen()).toBe("auto");
    expect(facts().getByText("Drops off")).toBeVisible();
    expect(screen.getByText("Calendar tasks start on auto-discard. Change it whenever you like.")).toBeVisible();
    await user.click(screen.getByRole("radio", { name: /Repeats after completion/ }));
    expect(chosen()).toBe("stays");
  });

  test("once chosen, it stays as chosen when the kind changes", async () => {
    const { user } = await openNew();
    await user.click(within(policy()).getByRole("radio", { name: /Auto-discard/ }));
    await user.click(screen.getByRole("radio", { name: /Repeats after completion/ }));
    expect(chosen()).toBe("auto");
    await user.click(screen.getByRole("radio", { name: /Repeats on the calendar/ }));
    await user.click(within(policy()).getByRole("radio", { name: /Stays until handled/ }));
    await user.click(screen.getByRole("radio", { name: /One-off/ }));
    expect(chosen()).toBe("stays");
  });

  test("it is shown for every kind, and hidden only for a one-off task with no date, which is saved as stays until handled", async () => {
    const { user } = await openNew({ "POST /api/v1/tasks": () => json(201, task(1, "Sweep")) });
    await user.click(within(policy()).getByRole("radio", { name: /Auto-discard/ }));
    await user.click(screen.getByRole("radio", { name: "By a deadline" }));
    expect(policy()).toBeVisible();
    await user.click(screen.getByRole("radio", { name: "No date" }));
    expect(screen.queryByRole("group", { name: "What happens if the day passes" })).toBeNull();
    expect(screen.queryByRole("heading", { level: 2, name: "If the day passes" })).toBeNull();
    expect(facts().queryByText("If the day passes")).toBeNull();
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "What",
      "When",
      "Who and where",
    ]);
    await user.click(screen.getByRole("radio", { name: /Repeats after completion/ }));
    expect(policy()).toBeVisible();
    await user.click(screen.getByRole("radio", { name: /One-off/ }));
    expect(screen.queryByRole("group", { name: "What happens if the day passes" })).toBeNull();
    await user.type(screen.getByLabelText("Title"), "Sweep");
    await user.click(screen.getByRole("button", { name: "Add task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(server.bodies["POST /api/v1/tasks"]).toEqual([
      { title: "Sweep", schedule: { kind: "oneOff", when: { mode: "noDate" } }, miss_policy: "staysUntilHandled" },
    ]);
  });

  test("the choice goes with the save, and with the plain words' question", async () => {
    const { user } = await openNew({
      "POST /api/v1/tasks": () => json(201, task(1, "Sweep")),
      "POST /api/v1/schedule/preview": preview,
    });
    await user.type(screen.getByLabelText("Title"), "Sweep");
    await screen.findByText("Once.");
    await user.click(within(policy()).getByRole("radio", { name: /Auto-discard/ }));
    await waitFor(() => {
      const searches = vi
        .mocked(globalThis.fetch)
        .mock.calls.map((call) => new URL((call[0] as Request).url))
        .filter((url) => url.pathname === "/api/v1/schedule/preview")
        .map((url) => url.search);
      expect(searches.at(-1)).toBe("?missPolicy=autoDiscard");
    });
    await user.click(screen.getByRole("button", { name: "Add task" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    expect(server.bodies["POST /api/v1/tasks"]![0]).toMatchObject({ miss_policy: "autoDiscard" });
  });

  test("the cards move with the arrow keys, and a click is one choice", async () => {
    const { user } = await openNew();
    within(policy())
      .getByRole("radio", { name: /Stays until handled/ })
      .focus();
    await user.keyboard("{ArrowLeft}");
    expect(chosen()).toBe("auto");
  });

  test("it says what will happen and never what did", async () => {
    await openNew();
    expect(policy().closest("section")!.textContent).not.toMatch(/missed|late|overdue|expired|replaced|superseded/i);
  });
});

describe("review fixes of the calendar editor", () => {
  const preview = () => json(200, { sentence: "Every week.", nextDates: ["2026-12-02", "2026-12-09", "2026-12-16"] });
  const policy = () => screen.getByRole("group", { name: "What happens if the day passes" });
  const frSession = { ...sam, member: { ...sam.member, language: "fr" as const } };
  const esSession = { ...sam, member: { ...sam.member, language: "es" as const } };

  test("pressing the policy that is already chosen is a choice: a later change of kind does not override it", async () => {
    server = mockSession(sam, { "POST /api/v1/schedule/preview": preview });
    renderApp("/tasks/new");
    await screen.findByLabelText("Title");
    const user = userEvent.setup();
    await user.click(within(policy()).getByRole("radio", { name: /Stays until handled/ })); // already chosen
    await user.click(screen.getByRole("radio", { name: /Repeats on the calendar/ }));
    expect(within(policy()).getByRole("radio", { name: /Stays until handled/ })).toBeChecked();
  });

  test("the keyboard does the same, and just arriving on the card does not", async () => {
    server = mockSession(sam, { "POST /api/v1/schedule/preview": preview });
    renderApp("/tasks/new");
    await screen.findByLabelText("Title");
    const user = userEvent.setup();
    within(policy())
      .getByRole("radio", { name: /Stays until handled/ })
      .focus();
    await user.click(screen.getByRole("radio", { name: /Repeats on the calendar/ }));
    expect(within(policy()).getByRole("radio", { name: /Auto-discard/ })).toBeChecked(); // only focus before: still following the kind
    await user.click(screen.getByRole("radio", { name: /One-off/ }));
    within(policy())
      .getByRole("radio", { name: /Stays until handled/ })
      .focus();
    await user.keyboard(" ");
    await user.click(screen.getByRole("radio", { name: /Repeats on the calendar/ }));
    expect(within(policy()).getByRole("radio", { name: /Stays until handled/ })).toBeChecked();
  });

  test("the weekday note is the group's description, and no single key is marked invalid, until a weekday is chosen", async () => {
    server = mockSession(sam, { "POST /api/v1/schedule/preview": preview });
    renderApp("/tasks/new");
    await screen.findByLabelText("Title");
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: /Repeats on the calendar/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "weekdays");
    await user.type(screen.getByLabelText("Title"), "Gym");
    const group = () => screen.getByRole("group", { name: "Weekdays" });
    expect(group()).not.toHaveAccessibleDescription();
    await user.click(screen.getByRole("button", { name: "Add task" }));
    await waitFor(() => expect(group()).toHaveAccessibleDescription("Pick at least one weekday."));
    for (const key of within(group()).getAllByRole("checkbox")) expect(key).not.toHaveAttribute("aria-invalid");
    await user.click(within(group()).getByRole("checkbox", { name: "Friday" }));
    expect(group()).not.toHaveAccessibleDescription();
  });

  test("pressing the kind that is already chosen changes nothing: the notes stay", async () => {
    server = mockSession(sam, { "POST /api/v1/schedule/preview": preview });
    renderApp("/tasks/new");
    await screen.findByLabelText("Title");
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: /Repeats on the calendar/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "weekdays");
    await user.type(screen.getByLabelText("Title"), "Gym");
    await user.click(screen.getByRole("button", { name: "Add task" }));
    const group = () => screen.getByRole("group", { name: "Weekdays" });
    await waitFor(() => expect(group()).toHaveAccessibleDescription("Pick at least one weekday."));
    await user.click(screen.getByRole("radio", { name: /Repeats on the calendar/ })); // already chosen
    screen.getByRole("radio", { name: /Repeats on the calendar/ }).focus();
    await user.keyboard(" ");
    expect(group()).toHaveAccessibleDescription("Pick at least one weekday.");
    await user.click(screen.getByRole("radio", { name: /One-off/ })); // a real change clears it
    await user.click(screen.getByRole("radio", { name: /Repeats on the calendar/ }));
    expect(group()).not.toHaveAccessibleDescription();
  });

  test("the counted-from hint says a new schedule starts on or after this date and today", async () => {
    server = mockSession(sam, { "POST /api/v1/schedule/preview": preview });
    renderApp("/tasks/new");
    await screen.findByLabelText("Title");
    await userEvent.setup().click(screen.getByRole("radio", { name: /Repeats on the calendar/ }));
    expect(screen.getByLabelText("Counted from")).toHaveAccessibleDescription(
      "Decides which weeks count. A new schedule starts on the first match on or after this date and today.",
    );
  });

  test("the leading words of the rule row follow the number, in French", async () => {
    server = mockSession(frSession, { "POST /api/v1/schedule/preview": preview });
    renderApp("/tasks/new");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("radio", { name: /Suit le calendrier/ }));
    const interval = screen.getByLabelText("Intervalle");
    const lead = () =>
      within(screen.getByRole("group", { name: "À quelle fréquence" })).getByText(/^(Chaque|Tous les|Toutes les)$/)
        .textContent;
    expect(lead()).toBe("Chaque"); // 1 semaine
    await user.clear(interval);
    await user.type(interval, "2");
    expect(lead()).toBe("Toutes les"); // 2 semaines
    await user.selectOptions(screen.getByRole("combobox", { name: "Unité" }), "years");
    expect(lead()).toBe("Tous les"); // 2 ans
    await user.clear(interval);
    await user.type(interval, "1");
    expect(lead()).toBe("Chaque"); // 1 an
    expect(
      within(screen.getByRole("combobox", { name: "Unité" })).getByRole("option", { selected: true }),
    ).toHaveTextContent(/^an$/);
  });

  test('the day-of-month row has a leading word of its own: Spanish says "El día", the Nth-weekday row "El"', async () => {
    server = mockSession(esSession, { "POST /api/v1/schedule/preview": preview });
    renderApp("/tasks/new");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("radio", { name: /Sigue el calendario/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Repetición" }), "dayOfMonth");
    expect(screen.getByText("El día")).toBeVisible();
    await user.selectOptions(screen.getByRole("combobox", { name: "Repetición" }), "nthWeekday");
    expect(screen.queryByText("El día")).toBeNull();
    expect(screen.getByText("El")).toBeVisible();
  });

  test("the words around the number agree for 1 and for more in English too", async () => {
    server = mockSession(sam, { "POST /api/v1/schedule/preview": preview });
    renderApp("/tasks/new");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("radio", { name: /Repeats on the calendar/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Pattern" }), "dayOfMonth");
    expect(screen.getByText("of the month, every")).toBeVisible();
    expect(within(screen.getByRole("group", { name: "How often" })).getByText("month")).toBeVisible();
    await user.clear(screen.getByLabelText("Every how many months"));
    await user.type(screen.getByLabelText("Every how many months"), "3");
    expect(within(screen.getByRole("group", { name: "How often" })).getByText("months")).toBeVisible();
  });
});

// The closed Pattern select shows its label on one line: at 320px it has room for about 22 characters (192px of bold 16px
// text; the longest label of any language is 177px). A longer one is cut with an ellipsis.
test.each([
  ["English", en],
  ["French", fr],
  ["Spanish", es],
])("the Pattern options are short enough for the closed select at 320px in %s", (_language, catalogue) => {
  const editor = catalogue.screens.editor;
  for (const label of [editor.patternInterval, editor.patternWeekdays, editor.patternDayOfMonth, editor.patternNth]) {
    expect(Array.from(label).length, label).toBeLessThanOrEqual(22);
  }
});

test.each([
  ["English", en],
  ["French", fr],
  ["Spanish", es],
])(
  "the Pattern option for the weekday of the month names no ordinal and no weekday, so it never reads as one fixed rule in %s",
  (_language, catalogue) => {
    expect(catalogue.screens.editor.patternNth).not.toMatch(
      /\b(1er|premier|lundi|primer|primero|lunes|first|monday|last|dernier|último)\b/i,
    );
  },
);

const timeToggle = () => screen.getByRole("switch", { name: "At a set time" });
const timeField = () => screen.getByLabelText("Time of day");

test("the time switch starts off, validates an empty time, and sends a filled time to preview and create", async () => {
  const { user } = await openNew({
    "POST /api/v1/schedule/preview": (request) =>
      new URL(request.url).searchParams.get("timeOfDay") === "08:00"
        ? json(200, { sentence: "Once, on Wednesday 2 December 2026, at 8:00 AM.", nextDates: [] })
        : preview(),
    "POST /api/v1/tasks": () => json(201, saved()),
  });
  expect(timeToggle()).not.toBeChecked();
  expect(screen.queryByLabelText("Time of day")).toBeNull();
  await user.type(screen.getByLabelText("Title"), "Take out the bins");
  timeToggle().focus();
  await user.keyboard(" ");
  expect(timeToggle()).toHaveFocus();
  await user.tab();
  expect(timeField()).toHaveFocus();
  expect(timeField()).toHaveAttribute("type", "time");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  expect(timeField()).toHaveFocus();
  expect(timeField()).toHaveAccessibleDescription("Enter a time of day.");
  expect(count("POST /api/v1/tasks")).toBe(0);

  fireEvent.change(timeField(), { target: { value: "08:00" } });
  expect(await screen.findByText("Once, on Wednesday 2 December 2026, at 8:00 AM.")).toBeVisible();
  expect(timeField()).not.toHaveAttribute("aria-invalid");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  await screen.findByRole("heading", { level: 1, name: "Now" });
  expect(server.bodies["POST /api/v1/tasks"]).toEqual([expect.objectContaining({ time_of_day: "08:00" })]);
});

test("a deadline can have a time, and choosing No date resets and hides both time controls", async () => {
  const { user } = await openNew();
  await user.click(screen.getByRole("radio", { name: "By a deadline" }));
  await user.click(timeToggle());
  fireEvent.change(timeField(), { target: { value: "18:00" } });
  await user.click(screen.getByRole("radio", { name: "No date" }));
  expect(screen.queryByRole("switch", { name: "At a set time" })).toBeNull();
  expect(screen.queryByLabelText("Time of day")).toBeNull();
  await user.click(screen.getByRole("radio", { name: "On a day" }));
  expect(timeToggle()).not.toBeChecked();
  await user.click(timeToggle());
  expect(timeField()).toHaveValue("");
});

test.each(["Repeats after completion", "Repeats on the calendar"])(
  "a time is available before the end-date switch for %s",
  async (kind) => {
    const { user } = await openNew();
    await user.click(screen.getByRole("radio", { name: new RegExp(kind) }));
    expect(timeToggle()).not.toBeChecked();
    await user.click(timeToggle());
    expect(timeField().compareDocumentPosition(screen.getByRole("switch", { name: "Ends on a date" }))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  },
);

test("editing a task opens its time, sends time-only edits with the same schedule, and puts a refusal on the field", async () => {
  const timed = { ...saved(), time_of_day: "12:30" };
  const put = `PUT /api/v1/tasks/${timed.id}`;
  const { user } = await open(`/tasks/${timed.id}`, {
    [`GET /api/v1/tasks/${timed.id}`]: () => json(200, timed),
    [put]: () =>
      count(put) === 1 ? refusal(422, "invalid_time_of_day", "Use hours and minutes.") : json(200, saved()),
  });
  expect(await screen.findByLabelText("Time of day")).toHaveValue("12:30");
  expect(timeToggle()).toBeChecked();
  fireEvent.change(timeField(), { target: { value: "00:01" } });
  const save = screen.getByRole("button", { name: "Save task" });
  pressTwice(save);
  expect(await screen.findByText("Use hours and minutes.")).toBeVisible();
  expect(timeField()).toHaveAccessibleDescription("Use hours and minutes.");
  expect(timeField()).toHaveFocus();
  const body = { title: timed.title, schedule: timed.schedule, miss_policy: timed.miss_policy };
  expect(server.bodies[put]).toEqual([{ ...body, time_of_day: "00:01" }]);

  await user.click(timeToggle());
  await user.click(save);
  await screen.findByRole("heading", { level: 1, name: "Now" });
  expect(server.bodies[put]).toEqual([{ ...body, time_of_day: "00:01" }, body]);
});
