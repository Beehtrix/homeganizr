import type { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockSession, renderApp, sam } from "../../test/server";
import { FakeWebSocket } from "../../test/fakeWebSocket";
import { i18n } from "../../i18n";
import { sessionKeys } from "../../session/queries";
import { taskKeys } from "../../tasks/queries";
import { alex, emptyNow, entry, garage, kitchen, samMember, type Now, type NowEntry } from "../../test/tasks";

let server: ReturnType<typeof mockSession>;
afterEach(() => {
  server.restore();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const count = (key: string) => server.requests.filter((request) => request === key).length;
const pressTwice = (element: HTMLElement) =>
  act(() => {
    element.click();
    element.click();
  });
/** Answers only when told to, so that the first request is still pending at the second press. */
function held(answer: () => Response) {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { release, handler: async () => (await wait, answer()) };
}
const noContent = () => new Response(null, { status: 204 });
const refusal = (status: number, code: string, message = "Server words.") => json(status, { code, message });
/** The server's side of a complete or a discard that is carried out: the entry is no longer on Now. */
const handled = (state: State, entry: { occurrence_id: string }) => () => {
  state.now = withoutEntry(state.now, entry.occurrence_id);
  return noContent();
};
const withoutEntry = (now: Now, id: string): Now => ({
  ...now,
  due_today: now.due_today.filter((e) => e.occurrence_id !== id),
  still_open: now.still_open.filter((e) => e.occurrence_id !== id),
  any_time: now.any_time.filter((e) => e.occurrence_id !== id),
});

const wiring = entry(1, "Take the recycling out", { assignee: samMember, room: kitchen });
const filter = entry(2, "Change the AC filter", { date: "2026-11-28" });
const gutters = entry(3, "Clean the gutters", { date: "2026-11-29", room: garage });
const boiler = entry(4, "Book the boiler service", { date: "2026-12-11", assignee: alex });
const plants = entry(5, "Water the plants");

const sample: Now = {
  today: "2026-12-02",
  due_today: [wiring],
  still_open: [filter, gutters],
  any_time: [boiler, plants],
};

type Handlers = NonNullable<Parameters<typeof mockSession>[1]>;
type State = { now: Now };
async function open(
  now: Now = sample,
  extra: Handlers | ((state: State) => Handlers) = {},
  path: string | { pathname: string; state: unknown } = "/now",
) {
  const state: State = { now: structuredClone(now) };
  server = mockSession(sam, {
    "GET /api/v1/now": () => json(200, state.now),
    ...(typeof extra === "function" ? extra(state) : extra),
  });
  const view = renderApp(path);
  await screen.findByRole("heading", { level: 1, name: "Now" });
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
  return { state, user: userEvent.setup(), ...view };
}
const row = (title: string) => screen.getByRole("link", { name: title }).closest("li") as HTMLElement;
const check = (title: string) => screen.getByRole("checkbox", { name: `Done: ${title}` });
const discard = (title: string) => screen.getByRole("button", { name: `Discard: ${title}` });
const section = (name: string) => screen.getByRole("region", { name });
const titles = (name: string) =>
  within(section(name))
    .getAllByRole("link")
    .map((link) => link.textContent);

test("it shows the household's day, the three sections, and the server's order", async () => {
  await open();
  expect(await screen.findByText("Wednesday 2 December 2026")).toBeVisible();
  expect(screen.getByRole("heading", { level: 2, name: "Today" })).toBeVisible();
  expect(titles("Today")).toEqual(["Take the recycling out"]);
  expect(titles("Still open")).toEqual(["Change the AC filter", "Clean the gutters"]);
  expect(titles("Any time")).toEqual(["Book the boiler service", "Water the plants"]);
  expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
    "Today",
    "Still open",
    "Any time",
  ]);
});

test("the eyebrow is the household's day from the answer, not the device's", async () => {
  await open({ ...emptyNow("2027-03-01") });
  expect(await screen.findByText("Monday 1 March 2027")).toBeVisible();
});

test.each([
  { scenario: "at the device boundary", start: "2026-12-02T22:59:00Z", untilBoundaryRead: 61_000 },
  {
    scenario: "on a headerless startup after the device boundary",
    start: "2026-12-02T23:01:00Z",
    untilBoundaryRead: 0,
  },
])("a stale snapshot $scenario gets four follow-ups, then waits", async ({ start, untilBoundaryRead }) => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date(start) });
  const { state } = await open(emptyNow("2026-12-02"));
  expect(await screen.findByText("Wednesday 2 December 2026")).toBeVisible();
  const reads = () => count("GET /api/v1/now");
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  const readsBeforeCatchUp = untilBoundaryRead ? 2 : 1;
  await advance(untilBoundaryRead);
  expect(reads()).toBe(readsBeforeCatchUp);
  for (const [index, delay] of [15_000, 60_000, 120_000, 300_000].entries()) {
    await advance(delay);
    expect(reads()).toBe(readsBeforeCatchUp + index + 1);
  }
  await advance(60 * 60_000);
  expect(reads()).toBe(readsBeforeCatchUp + 4);
  expect(screen.getByText("Wednesday 2 December 2026")).toBeVisible();

  state.now = emptyNow("2026-12-04");
  await advance(Date.parse("2026-12-03T23:00:01Z") - Date.now());
  expect(reads()).toBe(readsBeforeCatchUp + 5);
  expect(screen.getByText("Friday 4 December 2026")).toBeVisible();
});

test("a row says when, in plain words, with no count of days and nothing like late or overdue", async () => {
  await open();
  await screen.findByRole("link", { name: "Take the recycling out" });
  expect(within(row("Take the recycling out")).getByText("One-off")).toBeVisible();
  expect(within(row("Change the AC filter")).getByText("Since Sat 28 Nov · one-off")).toBeVisible();
  expect(within(row("Book the boiler service")).getByText("By Fri 11 Dec · one-off")).toBeVisible();
  expect(within(row("Water the plants")).getByText("Whenever · one-off")).toBeVisible();
  expect(document.body.textContent).not.toMatch(/late|overdue|missed|expired|days? ago|\d+ days/i);
});

test("a row has its check, its title linking to the task, its chips and a Discard key", async () => {
  await open();
  await screen.findByRole("link", { name: "Take the recycling out" });
  const first = row("Take the recycling out");
  expect(within(first).getByRole("checkbox", { name: "Done: Take the recycling out" })).not.toBeChecked();
  expect(within(first).getByRole("link", { name: "Take the recycling out" })).toHaveAttribute(
    "href",
    `/tasks/${wiring.task_id}`,
  );
  expect(within(first).getByText("Sam")).toBeVisible();
  expect(within(first).getByText("Kitchen")).toBeVisible();
  expect(within(first).getByRole("button", { name: "Discard: Take the recycling out" })).toBeVisible();
  // a row with neither person nor room shows no chip
  expect(within(row("Water the plants")).queryByText("Nobody")).toBeNull();
  expect(within(row("Water the plants")).queryByText("No room")).toBeNull();
});

test("Today always shows, with a plain line when it holds nothing; the other two hide while empty", async () => {
  await open(emptyNow());
  expect(await screen.findByText("Nothing planned for today")).toBeVisible();
  expect(screen.getByText("The house can look after itself for a bit.")).toBeVisible();
  expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Today"]);
});

test("a date in another year than the household's says its year", async () => {
  await open({
    ...emptyNow("2026-12-02"),
    still_open: [entry(8, "Old one", { date: "2025-12-30" })],
    any_time: [entry(9, "Next one", { date: "2027-01-01" })],
  });
  await screen.findByRole("link", { name: "Next one" });
  expect(within(row("Next one")).getByText("By Fri 1 Jan 2027 · one-off")).toBeVisible();
  expect(within(row("Old one")).getByText("Since Tue 30 Dec 2025 · one-off")).toBeVisible();
});

test("a task that arrived late in the day order is never re-sorted in the browser", async () => {
  await open({ ...emptyNow(), any_time: [entry(9, "Zebra"), entry(8, "Apple"), entry(7, "Mango")] });
  await screen.findByRole("link", { name: "Zebra" });
  expect(titles("Any time")).toEqual(["Zebra", "Apple", "Mango"]);
});

describe("completing, discarding and undoing", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  test("the check sends the request at once and the row stays in place with Undo until 6 seconds have gone", async () => {
    const { state } = await open(sample, (s) => ({
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: () => {
        s.now = { ...s.now, due_today: [] };
        return noContent();
      },
    }));
    await screen.findByRole("link", { name: "Take the recycling out" });
    act(() => check("Take the recycling out").click());
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`)).toBe(1));
    const kept = row("Take the recycling out");
    expect(within(kept).getByRole("button", { name: "Undo done: Take the recycling out" })).toBeVisible();
    expect(within(kept).getByText("Done")).toBeVisible();
    expect(within(kept).queryByRole("button", { name: /^Discard/ })).toBeNull();
    // still in place after a live signal and a read that no longer holds it
    await advance(3000);
    expect(screen.getByRole("link", { name: "Take the recycling out" })).toBeVisible();
    expect(state.now.due_today).toEqual([]);
    await advance(3100);
    await waitFor(() => expect(screen.queryByRole("link", { name: "Take the recycling out" })).toBeNull());
    expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`)).toBe(0);
  });

  test("Discard works the same way, names what happened, and moves focus to Undo", async () => {
    await open(sample, (s) => ({ [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: handled(s, filter) }));
    await screen.findByRole("link", { name: "Change the AC filter" });
    discard("Change the AC filter").focus();
    act(() => discard("Change the AC filter").click());
    const undo = await screen.findByRole("button", { name: "Undo discard: Change the AC filter" });
    expect(within(row("Change the AC filter")).getByText("Discarded")).toBeVisible();
    expect(undo).toHaveFocus();
    await advance(6500);
    await waitFor(() => expect(screen.queryByRole("link", { name: "Change the AC filter" })).toBeNull());
    expect(count(`POST /api/v1/occurrences/${filter.occurrence_id}/discard`)).toBe(1);
  });

  test("a row that leaves hands focus to the next row's check, and a last row of a section that goes to the page heading", async () => {
    await open(sample, (s) => ({
      [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: handled(s, filter),
      [`POST /api/v1/occurrences/${gutters.occurrence_id}/discard`]: handled(s, gutters),
    }));
    await screen.findByRole("link", { name: "Change the AC filter" });
    act(() => discard("Change the AC filter").click());
    const undo = await screen.findByRole("button", { name: "Undo discard: Change the AC filter" });
    expect(undo).toHaveFocus();
    await advance(6500);
    await waitFor(() => expect(screen.queryByRole("link", { name: "Change the AC filter" })).toBeNull());
    expect(check("Clean the gutters")).toHaveFocus();
    act(() => discard("Clean the gutters").click());
    await screen.findByRole("button", { name: "Undo discard: Clean the gutters" });
    await advance(6500);
    await waitFor(() => expect(screen.queryByRole("link", { name: "Clean the gutters" })).toBeNull());
    expect(screen.queryByRole("heading", { level: 2, name: "Still open" })).toBeNull(); // nothing left, so the section is gone
    expect(screen.getByRole("heading", { level: 1, name: "Now" })).toHaveFocus();
  });

  test("a pressed Undo puts the row back at once, sends the undo, and the row never leaves", async () => {
    const { state } = await open(sample, (s) => ({
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: () => {
        s.now = { ...s.now, due_today: [] };
        return noContent();
      },
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`]: () => {
        s.now = { ...s.now, due_today: [wiring] };
        return noContent();
      },
    }));
    await screen.findByRole("link", { name: "Take the recycling out" });
    act(() => check("Take the recycling out").click());
    const undo = await screen.findByRole("button", { name: "Undo done: Take the recycling out" });
    undo.focus();
    act(() => undo.click());
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`)).toBe(1));
    expect(state.now.due_today).toHaveLength(1);
    const back = row("Take the recycling out");
    expect(within(back).queryByText("Done")).toBeNull();
    expect(within(back).getByRole("button", { name: "Discard: Take the recycling out" })).toBeVisible();
    expect(check("Take the recycling out")).not.toBeChecked();
    expect(check("Take the recycling out")).toHaveFocus();
    await advance(10_000);
    expect(screen.getByRole("link", { name: "Take the recycling out" })).toBeVisible();
  });

  test("undoing a discard from the keyboard puts focus back on its Discard key", async () => {
    await open(sample, {
      [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: noContent,
      [`POST /api/v1/occurrences/${filter.occurrence_id}/undo`]: noContent,
    });
    await screen.findByRole("link", { name: "Change the AC filter" });
    act(() => discard("Change the AC filter").click());
    const undo = await screen.findByRole("button", { name: "Undo discard: Change the AC filter" });
    act(() => undo.click());
    await waitFor(() => expect(discard("Change the AC filter")).toHaveFocus());
    expect(titles("Still open")).toEqual(["Change the AC filter", "Clean the gutters"]);
  });

  test("a row waiting out its window keeps its place among the others", async () => {
    await open(sample, { [`POST /api/v1/occurrences/${boiler.occurrence_id}/discard`]: noContent });
    await screen.findByRole("link", { name: "Book the boiler service" });
    act(() => discard("Book the boiler service").click());
    await screen.findByRole("button", { name: "Undo discard: Book the boiler service" });
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${boiler.occurrence_id}/discard`)).toBe(1));
    expect(titles("Any time")).toEqual(["Book the boiler service", "Water the plants"]);
  });

  test("Undo pressed while the first request is still on its way is sent when that one settles", async () => {
    const answer = held(noContent);
    await open(sample, {
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: answer.handler,
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`]: noContent,
    });
    await screen.findByRole("link", { name: "Take the recycling out" });
    act(() => check("Take the recycling out").click());
    const undo = await screen.findByRole("button", { name: "Undo done: Take the recycling out" });
    act(() => undo.click());
    await advance(200);
    expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`)).toBe(0);
    answer.release();
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`)).toBe(1));
    expect(server.requests.indexOf(`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`)).toBeLessThan(
      server.requests.indexOf(`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`),
    );
  });

  test("the check: two presses send one request", async () => {
    const answer = held(noContent);
    await open(sample, { [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: answer.handler });
    await screen.findByRole("link", { name: "Take the recycling out" });
    pressTwice(check("Take the recycling out"));
    answer.release();
    await screen.findByRole("button", { name: "Undo done: Take the recycling out" });
    await advance(200);
    expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`)).toBe(1);
    expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`)).toBe(0);
  });

  test("Discard: two presses send one request", async () => {
    const answer = held(noContent);
    await open(sample, { [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: answer.handler });
    await screen.findByRole("link", { name: "Change the AC filter" });
    pressTwice(discard("Change the AC filter"));
    answer.release();
    await screen.findByRole("button", { name: "Undo discard: Change the AC filter" });
    await advance(200);
    expect(count(`POST /api/v1/occurrences/${filter.occurrence_id}/discard`)).toBe(1);
  });

  test("Undo: two presses send one request", async () => {
    await open(sample, {
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: noContent,
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`]: noContent,
    });
    await screen.findByRole("link", { name: "Take the recycling out" });
    act(() => check("Take the recycling out").click());
    const undo = await screen.findByRole("button", { name: "Undo done: Take the recycling out" });
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`)).toBe(1));
    pressTwice(undo);
    await advance(300);
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`)).toBe(1));
    expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`)).toBe(1);
  });

  test("a completion refused as already handled puts nothing back by hand: Now is read again, with no note", async () => {
    const { state } = await open(sample, (s) => ({
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: () => {
        s.now = { ...s.now, due_today: [] }; // somebody else got there first
        return refusal(409, "occurrence_not_open", "It was already handled.");
      },
    }));
    await screen.findByRole("link", { name: "Take the recycling out" });
    const reads = count("GET /api/v1/now");
    act(() => check("Take the recycling out").click());
    await waitFor(() => expect(count("GET /api/v1/now")).toBeGreaterThan(reads));
    await waitFor(() => expect(screen.queryByRole("link", { name: "Take the recycling out" })).toBeNull());
    expect(screen.queryByText("It was already handled.")).toBeNull();
    expect(screen.queryByRole("button", { name: /Undo/ })).toBeNull();
    expect(state.now.due_today).toEqual([]);
  });

  test("a refusal of 404 is the same: Now is read again", async () => {
    await open(sample, {
      [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: () => refusal(404, "occurrence_not_found"),
    });
    await screen.findByRole("link", { name: "Change the AC filter" });
    const reads = count("GET /api/v1/now");
    act(() => discard("Change the AC filter").click());
    await waitFor(() => expect(count("GET /api/v1/now")).toBeGreaterThan(reads));
    // the server still lists it in this test, so Now shows what is true
    expect(await screen.findByRole("link", { name: "Change the AC filter" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Undo/ })).toBeNull();
  });

  test("a request limit shows the server's own words as a plain note, and the row is read again", async () => {
    await open(sample, {
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: () =>
        refusal(429, "too_many_requests", "Slow down for a moment."),
    });
    await screen.findByRole("link", { name: "Take the recycling out" });
    act(() => check("Take the recycling out").click());
    expect(await screen.findByText("Slow down for a moment.")).toBeVisible();
    expect(await screen.findByRole("link", { name: "Take the recycling out" })).toBeVisible();
  });

  test("an undo that comes too late says so in one plain line and reads Now again", async () => {
    await open(sample, {
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: noContent,
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`]: () => refusal(409, "cannot_undo", "Too late."),
    });
    await screen.findByRole("link", { name: "Take the recycling out" });
    act(() => check("Take the recycling out").click());
    const undo = await screen.findByRole("button", { name: "Undo done: Take the recycling out" });
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`)).toBe(1));
    const reads = count("GET /api/v1/now");
    act(() => undo.click());
    expect(await screen.findByText("It is too late to undo that now.")).toBeVisible();
    await waitFor(() => expect(count("GET /api/v1/now")).toBeGreaterThan(reads));
  });

  test("an undo the server is too busy to carry out shows its own words, takes the row away and reads Now again", async () => {
    let failReads = false;
    await open(sample, (s) => ({
      "GET /api/v1/now": () => (failReads ? json(503, { code: "unavailable", message: "Busy." }) : json(200, s.now)),
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: handled(s, wiring),
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`]: () => {
        failReads = true;
        return refusal(503, "unavailable", "The server is busy. Try again in a moment.");
      },
    }));
    await screen.findByRole("link", { name: "Take the recycling out" });
    act(() => check("Take the recycling out").click());
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`)).toBe(1));
    const reads = count("GET /api/v1/now");
    act(() => screen.getByRole("button", { name: "Undo done: Take the recycling out" }).click());
    expect(await screen.findByText("The server is busy. Try again in a moment.")).toBeVisible();
    await waitFor(() => expect(count("GET /api/v1/now")).toBeGreaterThan(reads));
    // not undone: the task stays done, whatever the failed read could not say
    await waitFor(() => expect(screen.queryByRole("link", { name: "Take the recycling out" })).toBeNull());
    expect(screen.queryByText("That did not work. Try again in a moment.")).toBeNull();
  });

  test("with reduced motion the countdown bar is hidden by the stylesheet and the row still leaves after 6 seconds, at once", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("reduce"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }));
    await open(sample, (s) => ({ [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: handled(s, wiring) }));
    await screen.findByRole("link", { name: "Take the recycling out" });
    act(() => check("Take the recycling out").click());
    await screen.findByRole("button", { name: "Undo done: Take the recycling out" });
    await advance(5900);
    expect(screen.getByRole("link", { name: "Take the recycling out" })).toBeVisible();
    await advance(200);
    // no folding step in between: the row is gone as soon as the 6 seconds are
    expect(screen.queryByRole("link", { name: "Take the recycling out" })).toBeNull();
  });

  test("it says what happened to a reader, and says nothing of a discarded task once it has gone", async () => {
    await open(sample, (s) => ({ [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: handled(s, filter) }));
    await screen.findByRole("link", { name: "Change the AC filter" });
    act(() => discard("Change the AC filter").click());
    const announcer = () => document.querySelector("[role=status].sr-only")!;
    await waitFor(() =>
      expect(announcer()).toHaveTextContent("Change the AC filter discarded. Undo is available for a few seconds."),
    );
    await advance(6500);
    await waitFor(() => expect(screen.queryByRole("link", { name: "Change the AC filter" })).toBeNull());
    expect(announcer()).toHaveTextContent("");
  });

  test("a read that lands while an undo waits for its completion does not take the row away", async () => {
    // The server has written the completion, but its answer is slow; the live signal it sent reads Now without the row.
    const answer = held(noContent);
    const { state } = await open(sample, (s) => ({
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: async () => {
        s.now = withoutEntry(s.now, wiring.occurrence_id);
        return answer.handler();
      },
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`]: () => {
        s.now = sample;
        return noContent();
      },
    }));
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    await screen.findByRole("link", { name: "Take the recycling out" });
    act(() => check("Take the recycling out").click());
    act(() => screen.getByRole("button", { name: "Undo done: Take the recycling out" }).click());
    await waitFor(() => expect(state.now.due_today).toEqual([]));
    const reads = count("GET /api/v1/now");
    act(() => socket.receive({ type: "tasks.changed" }));
    await waitFor(() => expect(count("GET /api/v1/now")).toBeGreaterThan(reads));
    await advance(100);
    expect(screen.getByRole("link", { name: "Take the recycling out" })).toBeVisible();
    answer.release();
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`)).toBe(1));
    await advance(100);
    expect(titles("Today")).toEqual(["Take the recycling out"]);
  });

  test("a read that started before a slow discard was written never brings the row back when its window ends", async () => {
    const answer = held(noContent);
    const stale = held(() => json(200, sample));
    let holdReads = false;
    await open(sample, (s) => ({
      "GET /api/v1/now": () => (holdReads ? stale.handler() : json(200, s.now)),
      [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: async () => {
        await answer.handler();
        s.now = withoutEntry(s.now, filter.occurrence_id);
        return noContent();
      },
    }));
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    await screen.findByRole("link", { name: "Change the AC filter" });
    act(() => discard("Change the AC filter").click());
    holdReads = true;
    act(() => socket.receive({ type: "tasks.changed" })); // a read starts, from before the discard is written
    holdReads = false;
    stale.release();
    await advance(6500); // the window ends while the discard is still on its way
    expect(screen.queryByRole("link", { name: "Change the AC filter" })).toBeNull();
    answer.release();
    await advance(200);
    expect(screen.queryByRole("link", { name: "Change the AC filter" })).toBeNull();
    expect(titles("Still open")).toEqual(["Clean the gutters"]);
  });

  test("a refused undo takes the row away at once, even when the read after it fails", async () => {
    let failReads = false;
    await open(sample, (s) => ({
      "GET /api/v1/now": () => (failReads ? json(503, { code: "unavailable", message: "Busy." }) : json(200, s.now)),
      [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: handled(s, filter),
      [`POST /api/v1/occurrences/${filter.occurrence_id}/undo`]: () => {
        failReads = true;
        return refusal(409, "cannot_undo", "Too late.");
      },
    }));
    await screen.findByRole("link", { name: "Change the AC filter" });
    act(() => discard("Change the AC filter").click());
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${filter.occurrence_id}/discard`)).toBe(1));
    act(() => screen.getByRole("button", { name: "Undo discard: Change the AC filter" }).click());
    expect(await screen.findByText("It is too late to undo that now.")).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("link", { name: "Change the AC filter" })).toBeNull());
    expect(titles("Still open")).toEqual(["Clean the gutters"]);
  });

  test("two rows in their windows keep the server's order, and so do they when one is undone or leaves", async () => {
    const three = { ...sample, still_open: [], any_time: [boiler, plants, entry(6, "Sweep the porch")] };
    await open(three, (s) => ({
      [`POST /api/v1/occurrences/${boiler.occurrence_id}/discard`]: handled(s, boiler),
      [`POST /api/v1/occurrences/${plants.occurrence_id}/discard`]: handled(s, plants),
      [`POST /api/v1/occurrences/${plants.occurrence_id}/undo`]: () => {
        s.now = { ...s.now, any_time: [plants, ...s.now.any_time] };
        return noContent();
      },
    }));
    await screen.findByRole("link", { name: "Book the boiler service" });
    act(() => discard("Book the boiler service").click());
    await screen.findByRole("button", { name: "Undo discard: Book the boiler service" });
    await advance(1000);
    act(() => discard("Water the plants").click());
    await screen.findByRole("button", { name: "Undo discard: Water the plants" });
    await advance(200);
    expect(titles("Any time")).toEqual(["Book the boiler service", "Water the plants", "Sweep the porch"]);
    act(() => screen.getByRole("button", { name: "Undo discard: Water the plants" }).click());
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${plants.occurrence_id}/undo`)).toBe(1));
    await advance(200);
    expect(titles("Any time")).toEqual(["Book the boiler service", "Water the plants", "Sweep the porch"]);
    await advance(6000); // the boiler's window ends
    await waitFor(() => expect(screen.queryByRole("link", { name: "Book the boiler service" })).toBeNull());
    expect(titles("Any time")).toEqual(["Water the plants", "Sweep the porch"]);
  });

  test("a row leaving does not take focus from where the member has gone meanwhile", async () => {
    await open(sample, (s) => ({ [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: handled(s, filter) }));
    await screen.findByRole("link", { name: "Change the AC filter" });
    act(() => discard("Change the AC filter").click());
    expect(await screen.findByRole("button", { name: "Undo discard: Change the AC filter" })).toHaveFocus();
    await advance(6050); // the row starts to fold
    act(() => check("Book the boiler service").focus());
    await advance(500);
    await waitFor(() => expect(screen.queryByRole("link", { name: "Change the AC filter" })).toBeNull());
    expect(check("Book the boiler service")).toHaveFocus();
  });

  test("a refusal that takes the focused Undo key away hands focus to the row's own Discard key", async () => {
    const answer = held(() => refusal(429, "too_many_requests", "Slow down for a moment."));
    await open(sample, { [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: answer.handler });
    await screen.findByRole("link", { name: "Change the AC filter" });
    act(() => discard("Change the AC filter").click());
    expect(await screen.findByRole("button", { name: "Undo discard: Change the AC filter" })).toHaveFocus();
    answer.release();
    expect(await screen.findByText("Slow down for a moment.")).toBeVisible();
    await waitFor(() => expect(discard("Change the AC filter")).toHaveFocus());
  });

  test("a refused discard takes its announcement away", async () => {
    const answer = held(() => refusal(409, "occurrence_not_open", "Already handled."));
    await open(sample, { [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: answer.handler });
    const announcer = () => document.querySelector("[role=status].sr-only")!;
    await screen.findByRole("link", { name: "Change the AC filter" });
    act(() => discard("Change the AC filter").click());
    await waitFor(() => expect(announcer()).toHaveTextContent("Change the AC filter discarded."));
    answer.release();
    await waitFor(() => expect(screen.queryByRole("button", { name: /Undo discard: Change/ })).toBeNull());
    await advance(100);
    expect(announcer()).toHaveTextContent("");
  });

  test("a refused discard leaves alone a later announcement about another row", async () => {
    const answer = held(() => refusal(409, "occurrence_not_open", "Already handled."));
    await open(sample, (s) => ({
      [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: answer.handler,
      [`POST /api/v1/occurrences/${gutters.occurrence_id}/discard`]: handled(s, gutters),
    }));
    const announcer = () => document.querySelector("[role=status].sr-only")!;
    await screen.findByRole("link", { name: "Change the AC filter" });
    act(() => discard("Change the AC filter").click());
    act(() => discard("Clean the gutters").click());
    await waitFor(() => expect(announcer()).toHaveTextContent("Clean the gutters discarded."));
    answer.release();
    await waitFor(() => expect(screen.queryByRole("button", { name: /Undo discard: Change/ })).toBeNull());
    await advance(100);
    expect(announcer()).toHaveTextContent("Clean the gutters discarded.");
  });

  test("a row brought back by Undo is busy until its writes are answered, also after leaving Now and coming back", async () => {
    const answer = held(noContent);
    const { user } = await open(sample, (s) => ({
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: handled(s, wiring),
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`]: async () => {
        const res = await answer.handler();
        s.now = { ...s.now, due_today: [wiring] };
        return res;
      },
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/discard`]: handled(s, wiring),
      "GET /api/v1/rooms": () => json(200, []),
    }));
    await screen.findByRole("link", { name: "Take the recycling out" });
    act(() => check("Take the recycling out").click());
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`)).toBe(1));
    act(() => screen.getByRole("button", { name: "Undo done: Take the recycling out" }).click());
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`)).toBe(1));
    // Back on the list, visibly busy, and a press sends nothing.
    expect(discard("Take the recycling out")).toHaveAttribute("aria-disabled", "true");
    expect(check("Take the recycling out")).toHaveAttribute("aria-disabled", "true");
    act(() => discard("Take the recycling out").click());
    act(() => check("Take the recycling out").click());
    // Leaving Now and coming back does not make it free.
    await user.click(screen.getAllByRole("link", { name: /House/ })[0]!);
    await screen.findByRole("heading", { level: 1, name: "House" });
    await user.click(screen.getAllByRole("link", { name: /^Now/ })[0]!);
    await screen.findByRole("link", { name: "Take the recycling out" });
    expect(discard("Take the recycling out")).toHaveAttribute("aria-disabled", "true");
    act(() => discard("Take the recycling out").click());
    act(() => check("Take the recycling out").click());
    await advance(200);
    expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/discard`)).toBe(0);
    expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`)).toBe(1);
    // Once the undo is answered, the row is free again.
    answer.release();
    await waitFor(() => expect(discard("Take the recycling out")).not.toHaveAttribute("aria-disabled"));
    act(() => discard("Take the recycling out").click());
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/discard`)).toBe(1));
  });

  test("an undo refused after leaving Now and coming back is told on the Now screen drawn then", async () => {
    const answer = held(() => refusal(503, "unavailable", "The server is busy. Try again in a moment."));
    const { user } = await open(sample, (s) => ({
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: handled(s, wiring),
      [`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`]: answer.handler,
    }));
    await screen.findByRole("link", { name: "Take the recycling out" });
    act(() => check("Take the recycling out").click());
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`)).toBe(1));
    act(() => screen.getByRole("button", { name: "Undo done: Take the recycling out" }).click());
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`)).toBe(1));
    await user.click(screen.getAllByRole("link", { name: /House/ })[0]!);
    await screen.findByRole("heading", { level: 1, name: "House" });
    await user.click(screen.getAllByRole("link", { name: /^Now/ })[0]!);
    expect(await screen.findByRole("link", { name: "Take the recycling out" })).toBeVisible(); // back, and busy
    answer.release();
    expect(await screen.findByText("The server is busy. Try again in a moment.")).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("link", { name: "Take the recycling out" })).toBeNull()); // not undone
  });

  describe("the second click of a double click", () => {
    const secondClick = (element: HTMLElement) => fireEvent.click(element, { detail: 2 });

    test("never presses the Undo key that has appeared under the pointer; a single click or a key press on it does", async () => {
      await open(sample, (s) => ({
        [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: handled(s, filter),
        [`POST /api/v1/occurrences/${filter.occurrence_id}/undo`]: () => {
          s.now = sample;
          return noContent();
        },
      }));
      await screen.findByRole("link", { name: "Change the AC filter" });
      fireEvent.click(discard("Change the AC filter"), { detail: 1 });
      const undo = await screen.findByRole("button", { name: "Undo discard: Change the AC filter" });
      secondClick(undo);
      await advance(200);
      expect(count(`POST /api/v1/occurrences/${filter.occurrence_id}/undo`)).toBe(0);
      expect(screen.getByRole("button", { name: "Undo discard: Change the AC filter" })).toBeVisible();
      fireEvent.click(undo, { detail: 1 }); // a deliberate click right after
      await waitFor(() => expect(count(`POST /api/v1/occurrences/${filter.occurrence_id}/undo`)).toBe(1));
    });

    test("never presses the Discard key or the check that come back under the pointer after Undo", async () => {
      await open(sample, (s) => ({
        [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: handled(s, filter),
        [`POST /api/v1/occurrences/${filter.occurrence_id}/undo`]: () => {
          s.now = sample;
          return noContent();
        },
      }));
      await screen.findByRole("link", { name: "Change the AC filter" });
      act(() => discard("Change the AC filter").click());
      const undo = await screen.findByRole("button", { name: "Undo discard: Change the AC filter" });
      await waitFor(() => expect(count(`POST /api/v1/occurrences/${filter.occurrence_id}/discard`)).toBe(1));
      fireEvent.click(undo, { detail: 1 });
      await waitFor(() => expect(count(`POST /api/v1/occurrences/${filter.occurrence_id}/undo`)).toBe(1));
      await waitFor(() => expect(discard("Change the AC filter")).not.toHaveAttribute("aria-disabled"));
      secondClick(discard("Change the AC filter"));
      secondClick(check("Change the AC filter"));
      await advance(200);
      expect(count(`POST /api/v1/occurrences/${filter.occurrence_id}/discard`)).toBe(1);
      expect(count(`POST /api/v1/occurrences/${filter.occurrence_id}/complete`)).toBe(0);
      // the keyboard still works: a key press is a click with no count
      act(() => discard("Change the AC filter").click());
      await waitFor(() => expect(count(`POST /api/v1/occurrences/${filter.occurrence_id}/discard`)).toBe(2));
    });
  });

  describe("when the session changes while a write is on its way", () => {
    const other = { ...sam, member: { ...sam.member, id: "0198a000-0000-7000-8000-000000000009", name: "Alex" } };
    const theirs: Now = { ...emptyNow(), due_today: [entry(7, "Feed the cat")] };
    const announcer = () => document.querySelector("[role=status].sr-only")!;
    /** Another tab signs in as somebody else on the shared cookie: this window's next read of `me` finds them. */
    async function changeHands(client: QueryClient, who: { me: typeof sam }) {
      who.me = other;
      await act(() => client.refetchQueries({ queryKey: sessionKeys.me }));
      await screen.findByRole("link", { name: "Feed the cat" });
    }

    test("a late failure of the last session's discard puts nothing into the next session's Now", async () => {
      const answer = held((): Response => {
        throw new TypeError("Failed to fetch");
      });
      const who = { me: sam };
      const { client } = await open(sample, (s) => ({
        "GET /api/v1/me": () => json(200, who.me),
        "GET /api/v1/now": () => json(200, who.me === sam ? s.now : theirs),
        [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: answer.handler,
      }));
      await screen.findByRole("link", { name: "Change the AC filter" });
      act(() => discard("Change the AC filter").click());
      await waitFor(() => expect(announcer()).toHaveTextContent("Change the AC filter discarded."));
      await changeHands(client, who);
      expect(announcer().textContent).not.toMatch(/AC filter/);
      answer.release();
      await advance(300);
      expect(announcer().textContent).not.toMatch(/AC filter/);
      expect(document.body.textContent).not.toMatch(/AC filter/);
      expect(screen.queryByText("That did not work. Try again in a moment.")).toBeNull();
      expect(titles("Today")).toEqual(["Feed the cat"]);
    });

    test("an announcement still waiting when the session changes is never made, and no note of the last session stays", async () => {
      const who = { me: sam };
      const { client } = await open(sample, (s) => ({
        "GET /api/v1/me": () => json(200, who.me),
        "GET /api/v1/now": () => json(200, who.me === sam ? s.now : theirs),
        [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: () =>
          refusal(429, "too_many_requests", "Slow down, Take the recycling out."),
        [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: handled(s, filter),
      }));
      await screen.findByRole("link", { name: "Change the AC filter" });
      act(() => check("Take the recycling out").click());
      expect(await screen.findByText("Slow down, Take the recycling out.")).toBeVisible();
      // Discarded, and the session changes before the announcement is made (it waits a moment, so a repeat is heard).
      act(() => discard("Change the AC filter").click());
      who.me = other;
      await act(() => client.refetchQueries({ queryKey: sessionKeys.me }));
      await screen.findByRole("link", { name: "Feed the cat" });
      await advance(500);
      expect(announcer().textContent).not.toMatch(/AC filter|recycling/);
      expect(document.body.textContent).not.toMatch(/AC filter|recycling/);
    });

    test("a note shown in the last session is gone in the next", async () => {
      const who = { me: sam };
      const { client } = await open(sample, (s) => ({
        "GET /api/v1/me": () => json(200, who.me),
        "GET /api/v1/now": () => json(200, who.me === sam ? s.now : theirs),
        [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: () =>
          refusal(429, "too_many_requests", "Slow down for a moment."),
      }));
      await screen.findByRole("link", { name: "Take the recycling out" });
      act(() => check("Take the recycling out").click());
      expect(await screen.findByText("Slow down for a moment.")).toBeVisible();
      await changeHands(client, who); // the note is still on screen when the session changes
      expect(screen.queryByText("Slow down for a moment.")).toBeNull();
    });

    test("an undo pressed in the last session is never sent in the next", async () => {
      const answer = held(noContent);
      const who = { me: sam };
      const { client } = await open(sample, (s) => ({
        "GET /api/v1/me": () => json(200, who.me),
        "GET /api/v1/now": () => json(200, who.me === sam ? s.now : theirs),
        [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: answer.handler,
        [`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`]: noContent,
      }));
      await screen.findByRole("link", { name: "Take the recycling out" });
      act(() => check("Take the recycling out").click());
      act(() => screen.getByRole("button", { name: "Undo done: Take the recycling out" }).click());
      await changeHands(client, who);
      answer.release();
      await advance(300);
      expect(count(`POST /api/v1/occurrences/${wiring.occurrence_id}/undo`)).toBe(0);
      expect(titles("Today")).toEqual(["Feed the cat"]);
    });
  });

  test("the undo row shows nothing of missed, expired or superseded occurrences", async () => {
    await open(sample, { [`POST /api/v1/occurrences/${filter.occurrence_id}/discard`]: noContent });
    await screen.findByRole("link", { name: "Change the AC filter" });
    act(() => discard("Change the AC filter").click());
    await screen.findByRole("button", { name: "Undo discard: Change the AC filter" });
    expect(document.body.textContent).not.toMatch(/missed|expired|superseded|overdue/i);
  });
});

test("keyboard: the check, the title and Discard are reached by Tab and the check works with Space", async () => {
  const { user } = await open(
    { ...emptyNow(), due_today: [wiring] },
    { [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: noContent },
  );
  await screen.findByRole("link", { name: "Take the recycling out" });
  const box = check("Take the recycling out");
  box.focus();
  await user.keyboard(" ");
  expect(await screen.findByRole("button", { name: "Undo done: Take the recycling out" })).toBeVisible();
});

test("the editor is told where it was opened from", async () => {
  await open();
  await screen.findByRole("link", { name: "Take the recycling out" });
  // the title is a link into the editor of that task, and its router state names Now
  expect(screen.getByRole("link", { name: "Take the recycling out" })).toHaveAttribute(
    "href",
    `/tasks/${wiring.task_id}`,
  );
});

test("a saved task on a later day is told once, plainly, and not again after a reload of the location", async () => {
  await open(emptyNow(), {}, { pathname: "/now", state: { saved: { date: "2026-12-12" } } });
  expect(await screen.findByText("Saved. It will show on Now on Saturday 12 December 2026.")).toBeVisible();
});

test("the next action takes the saved line away", async () => {
  await open(
    { ...emptyNow(), due_today: [wiring] },
    { [`POST /api/v1/occurrences/${wiring.occurrence_id}/complete`]: noContent },
    { pathname: "/now", state: { saved: { date: "2026-12-12" } } },
  );
  expect(await screen.findByText(/Saved\. It will show on Now/)).toBeVisible();
  act(() => check("Take the recycling out").click());
  await waitFor(() => expect(screen.queryByText(/Saved\. It will show on Now/)).toBeNull());
});

test("the Try again key stays on the page while its retry is on its way", async () => {
  // A retry puts the read back to "pending", which used to swap the error view for the
  // loading line and drop the keyboard's place on Try again.
  const retry = held(() => json(200, sample));
  let fail = true;
  server = mockSession(sam, {
    "GET /api/v1/now": () => (fail ? json(404, { code: "not_found", message: "Nothing." }) : retry.handler()),
  });
  renderApp("/now");
  expect(await screen.findByText("Nothing.")).toBeVisible();
  const key = screen.getByRole("button", { name: "Try again" });
  key.focus();
  expect(document.activeElement).toBe(key);
  fail = false;
  await userEvent.setup().click(key);
  // The retry's read is still on its way: the key is still there, still focused, and says it is busy.
  const busy = screen.getByRole("button", { name: "Try again" });
  expect(busy).toBeVisible();
  expect(busy).toHaveAttribute("aria-busy", "true");
  expect(document.activeElement).toBe(key);
  act(() => retry.release());
  expect(await screen.findByRole("link", { name: "Take the recycling out" })).toBeVisible();
  await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Now" })).toHaveFocus());
});

test("Enter on the focused Try again key sends one read for two presses, keeps focus through a second failure, and hands it to the heading on success", async () => {
  let answers = 0;
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => (release = resolve));
  server = mockSession(sam, {
    "GET /api/v1/now": async () => {
      answers += 1;
      if (answers === 1) return json(404, { code: "not_found", message: "Nothing." });
      if (answers === 2) {
        await wait;
        return json(404, { code: "not_found", message: "Still nothing." });
      }
      return json(200, sample);
    },
  });
  const user = userEvent.setup();
  renderApp("/now");
  expect(await screen.findByText("Nothing.")).toBeVisible();
  const key = screen.getByRole("button", { name: "Try again" });
  key.focus();
  const reads = count("GET /api/v1/now");
  await user.keyboard("{Enter}{Enter}");
  await waitFor(() => expect(count("GET /api/v1/now")).toBe(reads + 1));
  expect(screen.getByRole("button", { name: "Try again" })).toHaveAttribute("aria-busy", "true");
  expect(key).toHaveFocus();
  release();
  expect(await screen.findByText("Still nothing.")).toBeVisible();
  await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).not.toHaveAttribute("aria-busy"));
  expect(key).toHaveFocus();
  expect(count("GET /api/v1/now")).toBe(reads + 1);
  await user.keyboard("{Enter}");
  expect(await screen.findByRole("link", { name: "Take the recycling out" })).toBeVisible();
  await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Now" })).toHaveFocus());
  expect(count("GET /api/v1/now")).toBe(reads + 2);
});

test("with a list shown, a refused refresh keeps Try again focused while its retry is on its way, then hands focus to the heading", async () => {
  let mode: "ok" | "refuse" | "hold" = "ok";
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => (release = resolve));
  const { user } = await open(sample, (s) => ({
    "GET /api/v1/now": async () => {
      if (mode === "refuse") return json(503, { code: "unavailable", message: "Busy." });
      if (mode === "hold") await wait;
      return json(200, s.now);
    },
  }));
  const socket = FakeWebSocket.all[0]!;
  act(() => socket.open());
  mode = "refuse";
  act(() => socket.receive({ type: "tasks.changed" }));
  const key = await screen.findByRole("button", { name: "Try again" });
  expect(screen.getByRole("link", { name: "Take the recycling out" })).toBeVisible();
  key.focus();
  mode = "hold";
  await user.click(key);
  await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toHaveAttribute("aria-busy", "true"));
  expect(key).toHaveFocus();
  const reads = count("GET /api/v1/now");
  await user.keyboard("{Enter}");
  expect(count("GET /api/v1/now")).toBe(reads);
  release();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());
  expect(screen.getByRole("link", { name: "Take the recycling out" })).toBeVisible();
  await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Now" })).toHaveFocus());
});

test("a failed read says so, with a way to try again", async () => {
  const state: State = { now: sample };
  let fail = true;
  server = mockSession(sam, {
    "GET /api/v1/now": () => (fail ? json(404, { code: "not_found", message: "Nothing." }) : json(200, state.now)),
  });
  renderApp("/now");
  expect(await screen.findByText("Nothing.")).toBeVisible(); // the server's own words for a read it refused
  fail = false;
  await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("link", { name: "Take the recycling out" })).toBeVisible();
});

describe("a read the server refuses while the list is being brought up to date", () => {
  const busy = () => refusal(503, "unavailable", "The list is being brought up to date. Try again in a moment.");

  test("with no list yet, Now says the server's words and reads again twice at most, then waits for Try again", async () => {
    server = mockSession(sam, { "GET /api/v1/now": busy });
    renderApp("/now");
    expect(await screen.findByText("The list is being brought up to date. Try again in a moment.")).toBeVisible();
    expect(screen.queryByText("Now could not be loaded.")).toBeNull();
    expect(count("GET /api/v1/now")).toBe(3); // the read and two more, and no more
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(count("GET /api/v1/now")).toBe(3);
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
  });

  test("with a list already shown, a refused refresh keeps the list and says the server's words, with Try again", async () => {
    let refuse = false;
    server = mockSession(sam, { "GET /api/v1/now": () => (refuse ? busy() : json(200, sample)) });
    renderApp("/now");
    await screen.findByRole("link", { name: "Take the recycling out" });
    const socket = await waitFor(() => {
      expect(FakeWebSocket.all).toHaveLength(1);
      return FakeWebSocket.all[0]!;
    });
    act(() => socket.open());
    refuse = true;
    act(() => socket.receive({ type: "tasks.changed" }));
    expect(await screen.findByText("The list is being brought up to date. Try again in a moment.")).toBeVisible();
    expect(screen.getByRole("link", { name: "Take the recycling out" })).toBeVisible();
    refuse = false;
    await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(screen.queryByText("The list is being brought up to date. Try again in a moment.")).toBeNull(),
    );
    expect(screen.getByRole("link", { name: "Take the recycling out" })).toBeVisible();
  });

  test("a refused refresh with rows shown and no server words says ours, with Try again", async () => {
    let refuse = false;
    server = mockSession(sam, {
      "GET /api/v1/now": () => (refuse ? new Response("<html>Bad gateway</html>", { status: 502 }) : json(200, sample)),
    });
    renderApp("/now");
    await screen.findByRole("link", { name: "Take the recycling out" });
    const socket = await waitFor(() => {
      expect(FakeWebSocket.all).toHaveLength(1);
      return FakeWebSocket.all[0]!;
    });
    act(() => socket.open());
    refuse = true;
    act(() => socket.receive({ type: "tasks.changed" }));
    expect(await screen.findByText("Now could not be loaded.")).toBeVisible();
    expect(screen.getByRole("link", { name: "Take the recycling out" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
  });

  test.each([403, 404])("a %i is never read again, with the server's words or without", async (status) => {
    server = mockSession(sam, { "GET /api/v1/now": () => new Response("<html>No</html>", { status }) });
    renderApp("/now");
    expect(await screen.findByText("Now could not be loaded.")).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(count("GET /api/v1/now")).toBe(1);
  });

  test("the server's words of a failed read do not outlive a change of language: the read is made again", async () => {
    server = mockSession(sam, {
      "GET /api/v1/now": (request) =>
        request.headers.get("Accept-Language")?.startsWith("fr")
          ? refusal(404, "not_found", "La liste est en cours de mise à jour.")
          : refusal(404, "not_found", "The list is being brought up to date."),
    });
    renderApp("/now");
    expect(await screen.findByText("The list is being brought up to date.")).toBeVisible();
    await act(async () => {
      await i18n.changeLanguage("fr");
    });
    expect(screen.queryByText("The list is being brought up to date.")).toBeNull();
    expect(await screen.findByText("La liste est en cours de mise à jour.")).toBeVisible();
  });

  test("Try again presses twice, one read", async () => {
    let refuse = true;
    const answer = held(() => json(200, sample));
    server = mockSession(sam, { "GET /api/v1/now": () => (refuse ? busy() : answer.handler()) });
    renderApp("/now");
    await screen.findByText("The list is being brought up to date. Try again in a moment.");
    refuse = false;
    const reads = count("GET /api/v1/now");
    pressTwice(screen.getByRole("button", { name: "Try again" }));
    answer.release();
    expect(await screen.findByRole("link", { name: "Take the recycling out" })).toBeVisible();
    expect(count("GET /api/v1/now")).toBe(reads + 1);
  });
});

test("a read that failed without the server's words says ours", async () => {
  server = mockSession(sam, { "GET /api/v1/now": () => new Response("<html>Bad gateway</html>", { status: 502 }) });
  renderApp("/now");
  expect(await screen.findByText("Now could not be loaded.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
});

test("Try again: two presses send one read", async () => {
  let fail = true;
  const answer = held(() => json(200, sample));
  server = mockSession(sam, {
    "GET /api/v1/now": () => (fail ? json(404, { code: "not_found", message: "Nothing." }) : answer.handler()),
  });
  const { client } = renderApp("/now");
  expect(await screen.findByText("Nothing.")).toBeVisible(); // the server's own words for a read it refused
  fail = false;
  const reads = count("GET /api/v1/now");
  // With no data yet the library shares a read on its way, so the requests alone cannot tell: count the reads asked for.
  const asked = vi.spyOn(client.getQueryCache().find({ queryKey: taskKeys.now, exact: true })!, "fetch");
  pressTwice(screen.getByRole("button", { name: "Try again" }));
  answer.release();
  expect(await screen.findByRole("link", { name: "Take the recycling out" })).toBeVisible();
  expect(count("GET /api/v1/now")).toBe(reads + 1);
  expect(asked).toHaveBeenCalledTimes(1);
});

test("a live signal reads Now again, and a room signal does too", async () => {
  const { state } = await open();
  await screen.findByRole("link", { name: "Take the recycling out" });
  const socket = FakeWebSocket.all[0]!;
  act(() => socket.open());
  state.now = { ...state.now, due_today: [wiring, entry(6, "Sweep the porch")] };
  act(() => socket.receive({ type: "tasks.changed" }));
  expect(await screen.findByRole("link", { name: "Sweep the porch" })).toBeVisible();
  state.now = { ...state.now, due_today: [{ ...wiring, room: { ...kitchen, name: "Galley" } }] };
  act(() => socket.receive({ type: "rooms.changed" }));
  expect(await screen.findByText("Galley")).toBeVisible();
});

describe("tasks that repeat after completion", () => {
  const every = (
    n: number,
    title: string,
    count: number,
    unit: "days" | "weeks" | "months" | "years",
    over: Partial<Parameters<typeof entry>[2]> = {},
  ) => entry(n, title, { schedule: { kind: "afterCompletion", every: count, unit, firstDue: "2026-11-01" }, ...over });
  const monthly = every(10, "Change the AC filter monthly", 1, "months", { date: "2026-12-02" });
  const biweekly = every(11, "Vacuum the stairs", 2, "weeks", { date: "2026-12-02" });
  const kettle = every(12, "Descale the kettle", 1, "months", { date: "2026-11-28" });
  const now: Now = { today: "2026-12-02", due_today: [monthly, biweekly], still_open: [kettle], any_time: [] };
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const completePath = (e: { occurrence_id: string }) => `POST /api/v1/occurrences/${e.occurrence_id}/complete`;
  const discardPath = (e: { occurrence_id: string }) => `POST /api/v1/occurrences/${e.occurrence_id}/discard`;
  const undoPath = (e: { occurrence_id: string }) => `POST /api/v1/occurrences/${e.occurrence_id}/undo`;
  const announcer = () => document.querySelector("[role=status].sr-only")!;

  test("the line under the title says how often, and since when once it is still open", async () => {
    await open_(now);
    expect(within(row("Change the AC filter monthly")).getByText("Every month after it's done")).toBeVisible();
    expect(within(row("Vacuum the stairs")).getByText("Every 2 weeks after it's done")).toBeVisible();
    expect(within(row("Descale the kettle")).getByText("Since Sat 28 Nov · every month after it's done")).toBeVisible();
    expect(screen.queryByRole("heading", { level: 2, name: "Any time" })).toBeNull(); // never under Any time
  });

  test("every unit is said in the singular for 1 and the plural for more, and a date of another year says its year", async () => {
    await open_({
      today: "2026-12-02",
      due_today: [
        every(20, "A", 1, "days"),
        every(21, "B", 3, "days"),
        every(22, "C", 1, "weeks"),
        every(23, "D", 1, "years"),
        every(24, "E", 5, "years"),
      ],
      still_open: [every(25, "Old", 1, "years", { date: "2025-12-30" })],
      any_time: [],
    });
    const meta = (title: string) => within(row(title)).getByText(/after it's done/).textContent;
    expect(["A", "B", "C", "D", "E"].map(meta)).toEqual([
      "Every day after it's done",
      "Every 3 days after it's done",
      "Every week after it's done",
      "Every year after it's done",
      "Every 5 years after it's done",
    ]);
    expect(meta("Old")).toBe("Since Tue 30 Dec 2025 · every year after it's done");
    expect(document.body.textContent).not.toMatch(/late|overdue|missed|expired|days? ago/i);
  });

  describe("the undo window", () => {
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });

    test("a completion adds the day the next one is on, once the server has said it", async () => {
      const answer = held(() => json(200, { next_date: "2026-12-30" }));
      await open_(now, { [completePath(monthly)]: answer.handler });
      act(() => check("Change the AC filter monthly").click());
      const kept = await waitFor(() => {
        const found = row("Change the AC filter monthly");
        expect(within(found).getByText("Done")).toBeVisible();
        return found;
      });
      expect(within(kept).queryByText(/Next one/)).toBeNull(); // not answered yet
      answer.release();
      expect(await within(kept).findByText("Next one on Wed 30 Dec.")).toBeVisible();
      expect(within(kept).getByRole("button", { name: "Undo done: Change the AC filter monthly" })).toBeVisible();
    });

    test("a discard adds it too, with the year when it is not this year", async () => {
      await open_(now, { [discardPath(biweekly)]: () => json(200, { next_date: "2027-01-04" }) });
      act(() => discard("Vacuum the stairs").click());
      const kept = row("Vacuum the stairs");
      expect(await within(kept).findByText("Next one on Mon 4 Jan 2027.")).toBeVisible();
      expect(within(kept).getByText("Discarded")).toBeVisible();
    });

    test("it says nothing more when nothing follows, and for a one-off task", async () => {
      await open_(
        { ...now, any_time: [plants] },
        {
          [completePath(monthly)]: () => json(200, {}),
          [completePath(plants)]: () => noContent(),
        },
      );
      act(() => check("Change the AC filter monthly").click());
      act(() => check("Water the plants").click());
      await within(row("Change the AC filter monthly")).findByText("Done");
      await within(row("Water the plants")).findByText("Done");
      await advance(500);
      expect(screen.queryByText(/Next one/)).toBeNull();
    });

    test("the reader is told the next date once, without hearing the action again", async () => {
      const done = held(() => json(200, { next_date: "2026-12-30" }));
      await open_(now, {
        [completePath(monthly)]: done.handler,
        [discardPath(biweekly)]: () => json(200, { next_date: "2027-01-04" }),
      });
      act(() => check("Change the AC filter monthly").click());
      await waitFor(() =>
        expect(announcer()).toHaveTextContent(
          "Change the AC filter monthly marked done. Undo is available for a few seconds.",
        ),
      );
      done.release();
      await waitFor(() => expect(announcer()).toHaveTextContent(/^Next one on Wed 30 Dec\.$/));
      expect(announcer()).not.toHaveTextContent(/marked done/);
    });

    test("an answer that comes before the action was spoken is spoken with it, in one go", async () => {
      await open_(now, { [discardPath(biweekly)]: () => json(200, { next_date: "2027-01-04" }) });
      act(() => discard("Vacuum the stairs").click());
      await waitFor(() =>
        expect(announcer()).toHaveTextContent(
          "Vacuum the stairs discarded. Undo is available for a few seconds. Next one on Mon 4 Jan 2027.",
        ),
      );
    });

    test("an answer for one row never takes away what was just said about another", async () => {
      const done = held(() => json(200, { next_date: "2026-12-30" }));
      await open_(now, {
        [completePath(monthly)]: done.handler,
        [discardPath(biweekly)]: () => json(200, { next_date: "2027-01-04" }),
      });
      act(() => check("Change the AC filter monthly").click());
      await waitFor(() => expect(announcer()).toHaveTextContent("marked done"));
      act(() => {
        discard("Vacuum the stairs").click();
        done.release();
      });
      await advance(300);
      await waitFor(() => expect(announcer()).toHaveTextContent("Vacuum the stairs discarded."));
      expect(announcer()).not.toHaveTextContent(/Wed 30 Dec/);
      // the row itself still shows its date
      expect(await within(row("Change the AC filter monthly")).findByText("Next one on Wed 30 Dec.")).toBeVisible();
    });

    test("an answer that comes after the six seconds, while the row folds away, shows and tells nothing", async () => {
      const done = held(() => json(200, { next_date: "2026-12-30" }));
      await open_(now, { [completePath(monthly)]: done.handler });
      act(() => check("Change the AC filter monthly").click());
      await screen.findByRole("button", { name: "Undo done: Change the AC filter monthly" });
      await advance(6100); // the window is over, the row is folding
      done.release();
      await advance(100);
      expect(screen.queryByText(/Next one/)).toBeNull();
      await advance(100);
      expect(announcer()).not.toHaveTextContent(/Next one/);
      expect(announcer()).not.toHaveTextContent(/Undo is available/);
    });

    test("Undo pressed after the six seconds, before the fold is drawn, sends nothing", async () => {
      await open_(now, {
        [completePath(monthly)]: () => json(200, { next_date: "2026-12-30" }),
        [undoPath(monthly)]: () => noContent(),
      });
      act(() => check("Change the AC filter monthly").click());
      const undo = await screen.findByRole("button", { name: "Undo done: Change the AC filter monthly" });
      await within(row("Change the AC filter monthly")).findByText("Next one on Wed 30 Dec.");
      // The timer fires and the press follows in the same turn, before React has committed the fold.
      act(() => {
        vi.advanceTimersByTime(6100);
        undo.click();
      });
      await advance(1000);
      expect(count(undoPath(monthly))).toBe(0);
    });

    test("Undo takes the line away with the row, sends the undo once, and the row is back as it was", async () => {
      const { state } = await open_(now, (s) => ({
        [completePath(monthly)]: () => {
          s.now = { ...s.now, due_today: [biweekly] };
          return json(200, { next_date: "2026-12-30" });
        },
        [undoPath(monthly)]: () => {
          s.now = { ...s.now, due_today: [monthly, biweekly] };
          return noContent();
        },
      }));
      act(() => check("Change the AC filter monthly").click());
      const kept = row("Change the AC filter monthly");
      await within(kept).findByText("Next one on Wed 30 Dec.");
      act(() => within(kept).getByRole("button", { name: "Undo done: Change the AC filter monthly" }).click());
      await waitFor(() => expect(count(undoPath(monthly))).toBe(1));
      expect(screen.queryByText(/Next one/)).toBeNull();
      expect(within(row("Change the AC filter monthly")).getByText("Every month after it's done")).toBeVisible();
      expect(
        within(row("Change the AC filter monthly")).getByRole("button", {
          name: "Discard: Change the AC filter monthly",
        }),
      ).toBeVisible();
      expect(state.now.due_today).toHaveLength(2);
    });

    test("an answer that comes after Undo was pressed shows nothing and tells nothing", async () => {
      const answer = held(() => json(200, { next_date: "2026-12-30" }));
      await open_(now, { [completePath(monthly)]: answer.handler, [undoPath(monthly)]: () => noContent() });
      act(() => check("Change the AC filter monthly").click());
      const undo = await screen.findByRole("button", { name: "Undo done: Change the AC filter monthly" });
      act(() => undo.click());
      answer.release();
      await waitFor(() => expect(count(undoPath(monthly))).toBe(1));
      await advance(500);
      expect(screen.queryByText(/Next one/)).toBeNull();
      expect(announcer()).not.toHaveTextContent(/Next one/);
    });

    test("an undo that is too late says so, as for any task", async () => {
      await open_(now, {
        [completePath(monthly)]: () => json(200, { next_date: "2026-12-30" }),
        [undoPath(monthly)]: () => refusal(409, "cannot_undo", "Too late."),
      });
      act(() => check("Change the AC filter monthly").click());
      const kept = row("Change the AC filter monthly");
      await within(kept).findByText("Next one on Wed 30 Dec.");
      act(() => within(kept).getByRole("button", { name: "Undo done: Change the AC filter monthly" }).click());
      expect(await screen.findByText("It is too late to undo that now.")).toBeVisible();
    });

    test("the row folds away with the line after 6 seconds, as any row", async () => {
      await open_(now, (s) => ({
        [completePath(monthly)]: () => {
          s.now = { ...s.now, due_today: [biweekly] };
          return json(200, { next_date: "2026-12-30" });
        },
      }));
      act(() => check("Change the AC filter monthly").click());
      await within(row("Change the AC filter monthly")).findByText("Next one on Wed 30 Dec.");
      await advance(6500);
      await waitFor(() => expect(screen.queryByRole("link", { name: "Change the AC filter monthly" })).toBeNull());
      expect(screen.queryByText(/Next one/)).toBeNull();
    });
  });

  describe.each([
    [
      "fr",
      "La prochaine, le dim. 20 déc.",
      "terminée. Tu peux annuler pendant quelques secondes. La prochaine, le dim. 20 déc.",
    ],
    [
      "es",
      "La siguiente, el dom 20 dic",
      "hecha. Puedes deshacerlo durante unos segundos. La siguiente, el dom 20 dic",
    ],
  ] as const)("the next date in %s", (language, line, announced) => {
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });
    test("is one sentence ending as the date does, in the row and in what the reader is told", async () => {
      server = mockSession(
        { ...sam, member: { ...sam.member, language } },
        {
          "GET /api/v1/now": () => json(200, { ...now, due_today: [monthly] }),
          [completePath(monthly)]: () => json(200, { next_date: "2026-12-20" }),
        },
      );
      renderApp("/now");
      await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
      await screen.findByRole("link", { name: monthly.title });
      const box = within(row(monthly.title)).getByRole("checkbox");
      act(() => box.click());
      const text = await waitFor(() => {
        const found = screen.getByText(line, { exact: true });
        return found.textContent;
      });
      expect(text).toBe(line);
      expect(text).not.toMatch(/\.\.|\s\.$/);
      await waitFor(() => expect(announcer().textContent).toContain(announced));
      expect(announcer().textContent).toMatch(new RegExp(`${announced.replace(/[.]/g, "\\.")}$`));
      expect(announcer().textContent).not.toContain("..");
    });
  });

  /** `open` of the tests above, given a name that does not hide the Now row helper of the same name. */
  function open_(now: Now, extra: Handlers | ((state: State) => Handlers) = {}) {
    return open(now, extra).then(async (view) => {
      await screen.findAllByRole("link");
      return view;
    });
  }
});

describe("tasks that repeat on the calendar", () => {
  type Rule = Extract<NowEntry["schedule"], { kind: "calendar" }>["rule"];
  const onCalendar = (n: number, title: string, rule: Rule, over: Partial<NowEntry> = {}) =>
    entry(n, title, { schedule: { kind: "calendar", from: "2026-03-01", rule }, date: "2026-12-02", ...over });
  const bulk = onCalendar(30, "Bulk trash", {
    pattern: "nthWeekday",
    every: 3,
    ordinal: "first",
    weekday: "wednesday",
  });
  const bills = onCalendar(31, "Pay the water bill", { pattern: "dayOfMonth", every: 6, day: 2 });
  const gym = onCalendar(32, "Gym bag", { pattern: "weekdays", every: 1, weekdays: ["thursday", "monday"] });
  const vacuum = onCalendar(33, "Vacuum the stairs", { pattern: "interval", every: 2, unit: "weeks" });
  const bins = onCalendar(34, "Bins out", { pattern: "interval", every: 1, unit: "days" }, { date: "2026-11-28" });
  const now: Now = { today: "2026-12-02", due_today: [bulk, bills, gym, vacuum], still_open: [bins], any_time: [] };
  const completePath = (e: { occurrence_id: string }) => `POST /api/v1/occurrences/${e.occurrence_id}/complete`;
  const discardPath = (e: { occurrence_id: string }) => `POST /api/v1/occurrences/${e.occurrence_id}/discard`;
  const undoPath = (e: { occurrence_id: string }) => `POST /api/v1/occurrences/${e.occurrence_id}/undo`;
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  async function openCalendar(shown: Now = now, extra: Handlers | ((state: State) => Handlers) = {}) {
    const view = await open(shown, extra);
    await screen.findAllByRole("link");
    return view;
  }

  test("the line under the title is the rule in plain words, and since when once it is still open", async () => {
    await openCalendar();
    expect(within(row("Bulk trash")).getByText("First Wednesday, every 3 months")).toBeVisible();
    expect(within(row("Pay the water bill")).getByText("The 2nd, every 6 months")).toBeVisible();
    expect(within(row("Gym bag")).getByText("Monday and Thursday, every week")).toBeVisible();
    expect(within(row("Vacuum the stairs")).getByText("Every 2 weeks")).toBeVisible();
    expect(within(row("Bins out")).getByText("Since Sat 28 Nov · every day")).toBeVisible();
    expect(screen.queryByRole("heading", { level: 2, name: "Any time" })).toBeNull();
    expect(document.body.textContent).not.toMatch(/late|overdue|missed|expired|discarded|replaced|days? ago/i);
  });

  test("a number never stands apart from its unit: a non-breaking space joins them", async () => {
    await openCalendar();
    for (const [title, line] of [
      ["Bulk trash", "First Wednesday, every 3\u00a0months"],
      ["Pay the water bill", "The 2nd, every 6\u00a0months"],
      ["Vacuum the stairs", "Every 2\u00a0weeks"],
    ] as const) {
      expect(
        within(row(title)).getByText((_content, element) => element?.tagName === "P" && element.textContent === line),
      ).toBeVisible();
    }
  });

  test("each pattern agrees with its number, and the weekdays follow the week from Monday", async () => {
    await openCalendar({
      today: "2026-12-02",
      due_today: [
        onCalendar(40, "A", { pattern: "dayOfMonth", every: 1, day: 1 }),
        onCalendar(41, "B", { pattern: "dayOfMonth", every: 1, day: 23 }),
        onCalendar(42, "C", { pattern: "dayOfMonth", every: 1, day: 12 }),
        onCalendar(43, "D", { pattern: "nthWeekday", every: 1, ordinal: "last", weekday: "friday" }),
        onCalendar(44, "E", { pattern: "weekdays", every: 3, weekdays: ["sunday", "monday", "wednesday"] }),
        onCalendar(45, "F", { pattern: "interval", every: 1, unit: "years" }),
      ],
      still_open: [],
      any_time: [],
    });
    const meta = (title: string) =>
      within(row(title))
        .getByText(/every|Every/)
        .textContent!.replace(/\u00a0/g, " ");
    expect(["A", "B", "C", "D", "E", "F"].map(meta)).toEqual([
      "The 1st, every month",
      "The 23rd, every month",
      "The 12th, every month",
      "Last Friday, every month",
      "Monday, Wednesday, and Sunday, every 3 weeks",
      "Every year",
    ]);
  });

  describe.each([
    [
      "fr",
      "Le premier mercredi, tous les 3 mois",
      "Le 2, tous les 6 mois",
      "Lundi et jeudi, chaque semaine",
      "Depuis le sam. 28 nov. · chaque jour",
    ],
    [
      "es",
      "El primer miércoles, cada 3 meses",
      "El día 2, cada 6 meses",
      "Lunes y jueves, cada semana",
      "Desde el sáb 28 nov · cada día",
    ],
  ] as const)("in %s", (language, bulkLine, billsLine, gymLine, sinceLine) => {
    test("the line is a whole sentence of the language, and a task still open says since when", async () => {
      server = mockSession(
        { ...sam, member: { ...sam.member, language } },
        { "GET /api/v1/now": () => json(200, now) },
      );
      renderApp("/now");
      await screen.findByRole("link", { name: "Bulk trash" });
      expect(within(row("Bulk trash")).getByText(bulkLine)).toBeVisible();
      expect(within(row("Pay the water bill")).getByText(billsLine)).toBeVisible();
      expect(within(row("Gym bag")).getByText(gymLine)).toBeVisible();
      expect(within(row("Bins out")).getByText(sinceLine)).toBeVisible();
    });
  });

  describe("the undo window", () => {
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });

    test("completing or discarding early says the date of the next one, as for any repeating task", async () => {
      await openCalendar(now, {
        [completePath(bulk)]: () => json(200, { next_date: "2027-03-03" }),
        [discardPath(gym)]: () => json(200, { next_date: "2026-12-07" }),
      });
      act(() => check("Bulk trash").click());
      expect(await within(row("Bulk trash")).findByText("Next one on Wed 3 Mar 2027.")).toBeVisible();
      act(() => discard("Gym bag").click());
      expect(await within(row("Gym bag")).findByText("Next one on Mon 7 Dec.")).toBeVisible();
    });

    test("Undo puts the row back as it was, with its line, and sends the undo once", async () => {
      await openCalendar(now, (s) => ({
        [completePath(bulk)]: () => {
          s.now = { ...s.now, due_today: s.now.due_today.filter((e) => e.occurrence_id !== bulk.occurrence_id) };
          return json(200, { next_date: "2027-03-03" });
        },
        [undoPath(bulk)]: () => {
          s.now = { ...s.now, due_today: [bulk, ...s.now.due_today] };
          return noContent();
        },
      }));
      act(() => check("Bulk trash").click());
      const kept = row("Bulk trash");
      await within(kept).findByText("Next one on Wed 3 Mar 2027.");
      act(() => within(kept).getByRole("button", { name: "Undo done: Bulk trash" }).click());
      await waitFor(() => expect(count(undoPath(bulk))).toBe(1));
      expect(screen.queryByText(/Next one/)).toBeNull();
      expect(within(row("Bulk trash")).getByText("First Wednesday, every 3 months")).toBeVisible();
      await advance(500);
      expect(count(undoPath(bulk))).toBe(1);
    });
  });

  test("a task whose day has passed and that drops off simply leaves the list when Now is read again, saying nothing", async () => {
    const { state } = await openCalendar();
    expect(row("Bins out")).toBeVisible();
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    state.now = { ...state.now, still_open: [] };
    act(() => socket.receive({ type: "tasks.changed" }));
    await waitFor(() => expect(screen.queryByRole("link", { name: "Bins out" })).toBeNull());
    expect(screen.queryByRole("heading", { level: 2, name: "Still open" })).toBeNull();
    for (const region of screen.getAllByRole("status")) expect(region).toHaveTextContent(/^$/);
    expect(document.body.textContent).not.toMatch(/Bins out/);
  });
});

test("Now shows time plates above the title in server order, with the same markup before and after their time", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-02T11:00:00Z")); // Noon in the fixture household, Europe/Paris.
  const early = { ...wiring, time_of_day: "08:00" };
  const late = { ...filter, time_of_day: "18:00", date: sample.today };
  await open({ ...emptyNow(), due_today: [late, early, plants] });
  expect(await screen.findByText("8:00 AM")).toBeVisible();
  const plate = within(row(early.title)).getByText("8:00 AM").closest("p")!;
  const laterPlate = within(row(late.title)).getByText("6:00 PM").closest("p")!;
  expect(plate.nextElementSibling).toBe(within(row(early.title)).getByRole("link"));
  expect(plate.textContent).toBe("At 8:00 AM");
  expect(plate.querySelector("time")).toHaveAttribute("datetime", "08:00");
  expect(laterPlate.outerHTML.replace("18:00", "08:00").replace("6:00 PM", "8:00 AM")).toBe(plate.outerHTML);
  expect(row(plants.title).querySelector("time")).toBeNull();
  expect(titles("Today")).toEqual([late.title, early.title, plants.title]);
});

test.each(["complete", "discard"] as const)("the plate stays the same while %s can be undone", async (action) => {
  const timed = { ...wiring, time_of_day: "08:00" };
  const { user } = await open({ ...sample, due_today: [timed] }, (state) => ({
    [`POST /api/v1/occurrences/${timed.occurrence_id}/${action}`]: handled(state, timed),
  }));
  const plate = (await screen.findByText("8:00 AM")).closest("p")!;
  const before = plate.outerHTML;
  await user.click(action === "complete" ? check(timed.title) : discard(timed.title));
  expect(await screen.findByRole("button", { name: /^Undo/ })).toBeVisible();
  expect(plate).toBeVisible();
  expect(plate.outerHTML).toBe(before);
});
