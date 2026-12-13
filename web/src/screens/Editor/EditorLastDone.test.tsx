import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockSession, renderApp, sam } from "../../test/server";
import { alex, emptyNow, kitchen, samMember, task } from "../../test/tasks";

let server: ReturnType<typeof mockSession>;
afterEach(() => server.restore());

const today = "2026-12-02";
const after = () =>
  json(200, {
    sentence: "Every week after it's done.",
    note: "",
    nextDates: ["2026-12-05", "2026-12-12", "2026-12-19"],
  });
const previews = () => server.bodies["POST /api/v1/schedule/preview"] ?? [];
const count = (key: string) => server.requests.filter((request) => request === key).length;
const dateField = (name: string) => screen.getByLabelText(name, { selector: "input[type=date]" });

async function openRepeating(extra: Parameters<typeof mockSession>[1] = {}) {
  server = mockSession(sam, {
    "GET /api/v1/now": () => json(200, emptyNow(today)),
    "GET /api/v1/members": () => json(200, [samMember, alex]),
    "GET /api/v1/rooms": () => json(200, [kitchen]),
    "POST /api/v1/schedule/preview": after,
    ...extra,
  });
  renderApp("/tasks/new");
  const user = userEvent.setup();
  await screen.findByLabelText("Title");
  await user.click(screen.getByRole("radio", { name: /Repeats after completion/ }));
  await user.clear(screen.getByLabelText("Interval"));
  await user.type(screen.getByLabelText("Interval"), "1");
  await user.selectOptions(screen.getByRole("combobox", { name: "Unit" }), "weeks");
  return user;
}

test("First due is the start by default, and the choice is offered only for a new repeating task", async () => {
  const user = await openRepeating();
  const group = screen.getByRole("group", { name: "Count from" });
  expect(
    within(group)
      .getAllByRole("radio")
      .map((radio) => (radio.closest("label") as HTMLElement).textContent),
  ).toEqual(["First due", "Last done"]);
  expect(screen.getByRole("radio", { name: "First due" })).toBeChecked();
  expect(dateField("First due")).toHaveValue(today);
  await user.click(screen.getByRole("radio", { name: /One-off/ }));
  expect(screen.queryByRole("group", { name: "Count from" })).toBeNull();
});

test("an existing task keeps First due and offers no choice", async () => {
  const existing = task(7, "Water", {
    schedule: { kind: "afterCompletion", every: 1, unit: "weeks", firstDue: "2026-12-10" },
  });
  server = mockSession(sam, {
    "GET /api/v1/now": () => json(200, emptyNow(today)),
    "GET /api/v1/members": () => json(200, [samMember]),
    "GET /api/v1/rooms": () => json(200, []),
    "POST /api/v1/schedule/preview": after,
    [`GET /api/v1/tasks/${existing.id}`]: () => json(200, { ...existing, done_before: [] }),
  });
  renderApp(`/tasks/${existing.id}`);
  await screen.findByLabelText("Title");
  expect(screen.queryByRole("group", { name: "Count from" })).toBeNull();
  expect(dateField("First due")).toHaveValue("2026-12-10");
  expect(screen.queryByLabelText("Last done")).toBeNull();
});

test("Last done sends lastDone and never firstDue, in the preview and in the save", async () => {
  const user = await openRepeating({ "POST /api/v1/tasks": () => json(201, task(1, "Saved")) });
  await user.click(screen.getByRole("radio", { name: "Last done" }));
  expect(screen.queryByLabelText("First due", { selector: "input[type=date]" })).toBeNull();
  fireEvent.change(dateField("Last done"), { target: { value: "2026-11-28" } });
  const expected = { kind: "afterCompletion", every: 1, unit: "weeks", lastDone: "2026-11-28" };
  await waitFor(() => expect(previews().at(-1)).toEqual(expected));
  expect(previews().some((body) => body && "lastDone" in (body as object) && "firstDue" in (body as object))).toBe(
    false,
  );
  await user.type(screen.getByLabelText("Title"), "Water the plants");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  await screen.findByRole("heading", { level: 1, name: "Now" });
  const [body] = server.bodies["POST /api/v1/tasks"]!;
  expect((body as { schedule: unknown }).schedule).toEqual(expected);
});

test("Last done with an end date sends both, and still no firstDue", async () => {
  const user = await openRepeating();
  await user.click(screen.getByRole("radio", { name: "Last done" }));
  fireEvent.change(dateField("Last done"), { target: { value: "2026-11-28" } });
  await user.click(screen.getByRole("switch", { name: "Ends on a date" }));
  fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2027-03-01" } });
  await waitFor(() =>
    expect(previews().at(-1)).toEqual({
      kind: "afterCompletion",
      every: 1,
      unit: "weeks",
      lastDone: "2026-11-28",
      end: "2027-03-01",
    }),
  );
});

test("a Last done that is not before today gets its note at the field, with no request", async () => {
  const user = await openRepeating();
  await user.click(screen.getByRole("radio", { name: "Last done" }));
  await user.type(screen.getByLabelText("Title"), "Water");
  fireEvent.change(dateField("Last done"), { target: { value: today } });
  await user.click(screen.getByRole("button", { name: "Add task" }));
  // Said once where it is announced (the field's note); the box repeats it for the eye only.
  const copies = await screen.findAllByText("Pick a day before today.");
  expect(copies.filter((copy) => copy.getAttribute("aria-hidden") !== "true")).toHaveLength(1);
  expect(dateField("Last done")).toHaveFocus();
  expect(dateField("Last done")).toBeInvalid();
  expect(dateField("Last done")).toHaveAccessibleDescription(expect.stringContaining("Pick a day before today."));
  expect(count("POST /api/v1/tasks")).toBe(0);
});

test("the server's refusal of the preview names the field and its note sits at Last done", async () => {
  const user = await openRepeating({
    "POST /api/v1/schedule/preview": async (request) => {
      const body = (await request.clone().json()) as { lastDone?: string };
      return body.lastDone === "2020-01-01"
        ? json(422, {
            code: "invalid_schedule",
            message: "That day is too long ago.",
            field: "afterCompletion.lastDone",
          })
        : after();
    },
  });
  await user.click(screen.getByRole("radio", { name: "Last done" }));
  fireEvent.change(dateField("Last done"), { target: { value: "2020-01-01" } });
  const copies = await screen.findAllByText("That day is too long ago.");
  expect(copies).toHaveLength(2);
  expect(copies.filter((copy) => copy.getAttribute("aria-hidden") !== "true")).toHaveLength(1);
  expect(within(screen.getByRole("complementary")).getByText("That day is too long ago.")).toBeVisible();
  expect(dateField("Last done")).toBeInvalid();
  expect(dateField("Last done")).toHaveAccessibleDescription(expect.stringContaining("That day is too long ago."));
  // Changing the date takes the note away.
  fireEvent.change(dateField("Last done"), { target: { value: "2026-11-28" } });
  await waitFor(() => expect(screen.queryByText("That day is too long ago.")).toBeNull());
});

test("a Last done refusal does not outlive Last done: switching to First due drops it from the box and the field", async () => {
  const user = await openRepeating({
    "POST /api/v1/schedule/preview": async (request) => {
      const body = (await request.clone().json()) as { lastDone?: string };
      if (body.lastDone)
        return json(422, {
          code: "invalid_schedule",
          message: "That day is too long ago.",
          field: "afterCompletion.lastDone",
        });
      await new Promise((resolve) => setTimeout(resolve, 400));
      return after();
    },
  });
  await user.click(screen.getByRole("radio", { name: "Last done" }));
  fireEvent.change(dateField("Last done"), { target: { value: "2020-01-01" } });
  await screen.findAllByText("That day is too long ago.");
  await user.click(screen.getByRole("radio", { name: "First due" }));
  fireEvent.change(dateField("First due"), { target: { value: "2026-12-10" } });
  // While the new answer is awaited, the old refusal is not shown anywhere.
  expect(screen.queryByText("That day is too long ago.")).toBeNull();
  expect(dateField("First due")).toBeValid();
  expect(await screen.findByText("Every week after it's done.")).toBeVisible();
});

test("a refused save routes the note to Last done through the field the server names", async () => {
  const user = await openRepeating({
    "POST /api/v1/tasks": () =>
      json(422, {
        code: "invalid_schedule",
        message: "The first due date would be after the end.",
        field: "afterCompletion.end",
      }),
  });
  await user.click(screen.getByRole("radio", { name: "Last done" }));
  fireEvent.change(dateField("Last done"), { target: { value: "2026-11-28" } });
  await user.click(screen.getByRole("switch", { name: "Ends on a date" }));
  fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2026-12-03" } });
  await user.type(screen.getByLabelText("Title"), "Water");
  await user.click(screen.getByRole("button", { name: "Add task" }));
  expect(await screen.findByText("The first due date would be after the end.")).toBeVisible();
  expect(screen.getByLabelText("End date")).toHaveFocus();
  expect(screen.getByLabelText("End date")).toHaveAccessibleDescription(
    expect.stringContaining("The first due date would be after the end."),
  );
});

test("pressing Add task twice with Last done sends one request", async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => (release = resolve));
  const user = await openRepeating({ "POST /api/v1/tasks": async () => (await wait, json(201, task(1, "Saved"))) });
  await user.click(screen.getByRole("radio", { name: "Last done" }));
  fireEvent.change(dateField("Last done"), { target: { value: "2026-11-28" } });
  await user.type(screen.getByLabelText("Title"), "Water");
  const form = screen.getByLabelText("Title").closest("form") as HTMLFormElement;
  fireEvent.submit(form);
  fireEvent.submit(form);
  release();
  await screen.findByRole("heading", { level: 1, name: "Now" });
  expect(count("POST /api/v1/tasks")).toBe(1);
});

test("a Last done that is not before today is noted as soon as it is picked, and the plain words do not ask for a day", async () => {
  const user = await openRepeating();
  await user.click(screen.getByRole("radio", { name: "Last done" }));
  const side = screen.getByRole("complementary");
  expect(within(side).getByText("Pick the day it was last done to see the dates.")).toBeVisible();
  fireEvent.change(dateField("Last done"), { target: { value: today } });
  expect(await screen.findAllByText("Pick a day before today.")).not.toHaveLength(0);
  expect(dateField("Last done")).toBeInvalid();
  expect(dateField("Last done")).toHaveAccessibleDescription(expect.stringContaining("Pick a day before today."));
  expect(within(side).queryByText("Pick the day it was last done to see the dates.")).toBeNull();
  expect(within(side).getByText("In plain words")).toBeVisible();
  expect(count("POST /api/v1/tasks")).toBe(0);
  fireEvent.change(dateField("Last done"), { target: { value: "2026-11-28" } });
  await waitFor(() => expect(screen.queryByText("Pick a day before today.")).toBeNull());
});
