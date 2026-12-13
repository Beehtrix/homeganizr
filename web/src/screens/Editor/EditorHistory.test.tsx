import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockSession, renderApp, sam } from "../../test/server";
import { FakeWebSocket } from "../../test/fakeWebSocket";
import { alex, emptyNow, kitchen, samMember, task } from "../../test/tasks";

let server: ReturnType<typeof mockSession>;
afterEach(() => server.restore());

const today = "2026-12-02";
const preview = () => json(200, { sentence: "Every month.", note: "", nextDates: ["2026-12-12"] });
const repeating = task(7, "Water the plants", {
  schedule: { kind: "afterCompletion", every: 1, unit: "weeks", firstDue: "2026-12-10" },
});
const path = `/api/v1/tasks/${repeating.id}`;

async function openTask(detail: object, extra: Record<string, () => Response> = {}) {
  server = mockSession(sam, {
    "GET /api/v1/now": () => json(200, emptyNow(today)),
    "GET /api/v1/members": () => json(200, [samMember, alex]),
    "GET /api/v1/rooms": () => json(200, [kitchen]),
    "POST /api/v1/schedule/preview": preview,
    [`GET ${path}`]: () => json(200, detail),
    ...extra,
  });
  const view = renderApp(`/tasks/${repeating.id}`);
  await screen.findByLabelText("Title");
  return { user: userEvent.setup(), ...view };
}
const panel = () => screen.getByRole("region", { name: "Done before" });

test("lists the completions, newest first, with the day and who did it", async () => {
  await openTask({
    ...repeating,
    done_before: [
      { date: "2026-12-01", member_id: alex.id },
      { date: "2026-11-24", member_id: samMember.id },
      { date: "2026-11-17", member_id: alex.id },
    ],
  });
  const rows = within(panel()).getAllByRole("listitem");
  expect(rows).toHaveLength(3);
  expect(rows[0]).toHaveTextContent("Alex");
  expect(rows[1]).toHaveTextContent("Sam");
  expect(within(rows[0]!).getByText("Tuesday 1 December 2026")).toBeInTheDocument();
  expect(rows[0]!.querySelector("time")).toHaveAttribute("datetime", "2026-12-01");
});

test("a completion by someone who is no longer a member says so, and never shows an id", async () => {
  await openTask({ ...repeating, done_before: [{ date: "2026-12-01" }] });
  expect(within(panel()).getByText("Former member")).toBeVisible();
  expect(panel()).not.toHaveTextContent(/0198/);
});

test("an empty history says so plainly, with no count anywhere", async () => {
  await openTask({ ...repeating, done_before: [] });
  expect(within(panel()).getByText("Nobody has done this one yet.")).toBeVisible();
  expect(within(panel()).queryAllByRole("listitem")).toHaveLength(0);
});

test("a paused task has its history too", async () => {
  await openTask({ ...repeating, paused: true, done_before: [{ date: "2026-12-01", member_id: alex.id }] });
  expect(within(panel()).getAllByRole("listitem")).toHaveLength(1);
});

test("the panel comes after Who and where and before Pause or delete", async () => {
  await openTask({ ...repeating, done_before: [] });
  const headings = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
  expect(headings.slice(-3)).toEqual(["Who and where", "Done before", "Pause or delete"]);
});

test("a new task has no history panel", async () => {
  server = mockSession(sam, {
    "GET /api/v1/now": () => json(200, emptyNow(today)),
    "POST /api/v1/schedule/preview": preview,
  });
  renderApp("/tasks/new");
  await screen.findByLabelText("Title");
  expect(screen.queryByRole("region", { name: "Done before" })).toBeNull();
});

test("a live change brings a new completion and takes an undone one away, without touching what was typed", async () => {
  let detail: object = { ...repeating, done_before: [{ date: "2026-11-24", member_id: samMember.id }] };
  const { user } = await openTask(detail, { [`GET ${path}`]: () => json(200, detail) });
  await user.type(screen.getByLabelText("Title"), " (mine)");
  fireEvent.change(screen.getByLabelText("Notes (optional)"), { target: { value: "My own notes" } });
  const socket = FakeWebSocket.all[0]!;
  act(() => socket.open());

  detail = {
    ...repeating,
    done_before: [
      { date: "2026-12-01", member_id: alex.id },
      { date: "2026-11-24", member_id: samMember.id },
    ],
  };
  act(() => socket.receive({ type: "tasks.changed" }));
  await within(panel()).findByText("Alex");
  expect(within(panel()).getAllByRole("listitem")).toHaveLength(2);
  expect(screen.getByLabelText("Title")).toHaveValue("Water the plants (mine)");
  expect(screen.getByLabelText("Notes (optional)")).toHaveValue("My own notes");

  detail = { ...repeating, done_before: [{ date: "2026-11-24", member_id: samMember.id }] };
  act(() => socket.receive({ type: "tasks.changed" }));
  await vi.waitFor(() => expect(within(panel()).getAllByRole("listitem")).toHaveLength(1));
  expect(screen.getByLabelText("Title")).toHaveValue("Water the plants (mine)");
});

test("a row that was there keeps its element when a newer completion arrives above it", async () => {
  let detail: object = { ...repeating, done_before: [{ date: "2026-11-24", member_id: samMember.id }] };
  await openTask(detail, { [`GET ${path}`]: () => json(200, detail) });
  const row = within(panel()).getAllByRole("listitem")[0]!;
  act(() => FakeWebSocket.all[0]!.open());
  detail = {
    ...repeating,
    done_before: [
      { date: "2026-12-01", member_id: alex.id },
      { date: "2026-11-24", member_id: samMember.id },
    ],
  };
  act(() => FakeWebSocket.all[0]!.receive({ type: "tasks.changed" }));
  await within(panel()).findByText("Alex");
  expect(within(panel()).getAllByRole("listitem")[1]).toBe(row);
});
