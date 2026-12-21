import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockSession, renderApp, sam, type Me } from "../../test/server";
import { FakeWebSocket } from "../../test/fakeWebSocket";
import {
  alex,
  garage,
  kitchen,
  projection,
  samMember,
  task,
  upcoming,
  upcomingEntry,
  type Upcoming,
} from "../../test/tasks";

let server: ReturnType<typeof mockSession>;
afterEach(() => {
  server.restore();
  vi.useRealTimers();
});

const count = (key: string) => server.requests.filter((request) => request === key).length;
const noContent = () => new Response(null, { status: 204 });
const refusal = (status: number, code: string, message = "Server words.") => json(status, { code, message });
const pressTwice = (element: HTMLElement) =>
  act(() => {
    element.click();
    element.click();
  });
function held(answer: () => Response) {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { release, handler: async () => (await wait, answer()) };
}

const vacuum = upcomingEntry(1, "Vacuum the stairs", {
  time_of_day: "12:30",
  schedule: { kind: "calendar", from: "2026-12-03", rule: { pattern: "interval", every: 2, unit: "weeks" } },
});
const recycling = projection(2, "Take out the recycling", {
  assignee: samMember,
  room: kitchen,
  time_of_day: "18:00",
  schedule: {
    kind: "calendar",
    from: "2026-12-07",
    rule: { pattern: "weekdays", every: 1, weekdays: ["monday", "wednesday"] },
  },
});
const boiler = upcomingEntry(3, "Book the boiler service", { deadline: true, assignee: alex });
const lights = upcomingEntry(4, "Put up the lights", { room: garage });
const oven = upcomingEntry(5, "Clean the oven", {
  schedule: { kind: "afterCompletion", every: 3, unit: "months", firstDue: "2026-12-19" },
});
const salt = projection(6, "Top up the softener salt");

// Today is Wednesday 2 December 2026: the window is Thursday 3 December to Wednesday 6 January.
const sample: Upcoming = upcoming([
  { date: "2026-12-03", entries: [vacuum] },
  { date: "2026-12-05", entries: [lights] },
  { date: "2026-12-07", entries: [recycling] },
  { date: "2026-12-11", entries: [boiler] },
  { date: "2026-12-14", entries: [salt] },
  { date: "2026-12-19", entries: [oven] },
  { date: "2027-01-06", entries: [projection(7, "Water the plants")] },
]);

type Handlers = NonNullable<Parameters<typeof mockSession>[1]>;
type State = { upcoming: Upcoming };
async function open(
  data: Upcoming = sample,
  extra: Handlers | ((state: State) => Handlers) = {},
  me: Me = sam,
  path: string | { pathname: string; state: unknown } = "/upcoming",
) {
  const state: State = { upcoming: structuredClone(data) };
  server = mockSession(me, {
    "GET /api/v1/upcoming": () => json(200, state.upcoming),
    ...(typeof extra === "function" ? extra(state) : extra),
  });
  const view = renderApp(path);
  await screen.findByRole("heading", { level: 1, name: "Upcoming" });
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
  return { state, user: userEvent.setup(), ...view };
}
const row = (title: string, at = 0) => screen.getAllByRole("link", { name: title })[at]!.closest("li") as HTMLElement;
const day = (name: string) => screen.getByRole("region", { name });
/** The visible text of the date headings, in the order of the list (the calendar's own heading is not one of them). */
const dateHeadings = () =>
  screen
    .getAllByRole("region")
    .map((region) => region.querySelector("h2")?.textContent)
    .filter(Boolean);
/** The rows of a task whose check can be pressed (a row waiting out its undo window has its check ticked): a task has one open occurrence, so never more than one. */
const checks = (title: string) => screen.queryAllByRole("checkbox", { name: `Done early: ${title}`, checked: false });
const check = (title: string) => screen.getByRole("checkbox", { name: `Done early: ${title}` });
const discard = (title: string) => screen.getByRole("button", { name: `Discard: ${title}` });

describe("the dates", () => {
  test("it shows the eyebrow, the dates with something on them in the server's order, and a closing line", async () => {
    await open();
    expect(await screen.findByText("From Thursday 3 December 2026")).toBeVisible();
    expect(dateHeadings()).toEqual(["Tomorrow", "Saturday", "Monday", "Friday", "Monday", "Saturday", "Wednesday"]);
    expect(screen.getByText("That is everything planned to 6 January 2027.")).toBeVisible();
  });

  test("Tomorrow has its full date, the others the date and how far they are, counted in weeks from Monday to Sunday", async () => {
    await open();
    await screen.findByText("Tomorrow");
    expect(screen.getByText("Thursday 3 December")).toBeVisible();
    expect(screen.getByText("5 December · this week")).toBeVisible(); // Saturday, the same week as Wednesday
    expect(screen.getByText("7 December · next week")).toBeVisible(); // Monday: the week turned
    expect(screen.getByText("14 December · in two weeks")).toBeVisible();
    expect(screen.getByText("19 December · in two weeks")).toBeVisible();
    expect(screen.getByText("6 January 2027 · in five weeks")).toBeVisible(); // another year says its year
  });

  test("the words follow the language and every day is a plain date, not the device's", async () => {
    await open(
      upcoming(
        [
          { date: "2026-12-14", entries: [salt] },
          { date: "2026-12-15", entries: [lights] },
        ],
        "2026-12-13",
        "2026-12-14",
        "2027-01-17",
      ),
    );
    expect(await screen.findByText("Monday 14 December")).toBeVisible(); // tomorrow, a Monday, the day after a Sunday
    expect(screen.getByText("15 December · next week")).toBeVisible();
  });

  test("a day heading names its region by the day and how far it is", async () => {
    await open();
    await screen.findByText("Tomorrow");
    expect(screen.getByRole("region", { name: "Tomorrow Thursday 3 December" })).toBeVisible();
    expect(screen.getByRole("region", { name: "Saturday 5 December · this week" })).toBeVisible();
  });

  test("each date heading's own name has its date, so two Saturdays or two Mondays differ", async () => {
    await open();
    await screen.findByText("Tomorrow");
    expect(screen.getByRole("heading", { level: 2, name: "Tomorrow Thursday 3 December" })).toBeVisible();
    expect(screen.getByRole("heading", { level: 2, name: "Saturday 5 December · this week" })).toBeVisible();
    expect(screen.getByRole("heading", { level: 2, name: "Saturday 19 December · in two weeks" })).toBeVisible();
    expect(screen.getByRole("heading", { level: 2, name: "Monday 7 December · next week" })).toBeVisible();
    expect(screen.getByRole("heading", { level: 2, name: "Monday 14 December · in two weeks" })).toBeVisible();
  });

  test("the tile gives the weekday and day number but is hidden from a reader", async () => {
    await open();
    await screen.findByText("Tomorrow");
    const tile = day("Tomorrow Thursday 3 December").querySelector("[aria-hidden]")!;
    expect(tile).toHaveTextContent("Thu3");
  });
});

describe("the rows", () => {
  test("the row that is the open occurrence has a check named 'Done early' and Discard; a projection has neither, and nothing in their place", async () => {
    await open();
    await screen.findByText("Tomorrow");
    const live = row("Vacuum the stairs");
    expect(within(live).getByRole("checkbox", { name: "Done early: Vacuum the stairs" })).not.toBeChecked();
    expect(within(live).getByRole("button", { name: "Discard: Vacuum the stairs" })).toBeVisible();
    const plain = row("Take out the recycling");
    expect(within(plain).queryByRole("checkbox")).toBeNull();
    expect(within(plain).queryByRole("button")).toBeNull();
    expect(plain.querySelector("[aria-disabled], [disabled]")).toBeNull();
    // still readable and the title opens the editor
    expect(within(plain).getByRole("link", { name: "Take out the recycling" })).toHaveAttribute(
      "href",
      `/tasks/${recycling.task_id}`,
    );
    expect(within(plain).getByText("Sam")).toBeVisible();
    expect(within(plain).getByText("Kitchen")).toBeVisible();
  });

  test("the title of both kinds of row starts at the same place", async () => {
    await open();
    await screen.findByText("Tomorrow");
    const first = row("Vacuum the stairs");
    const second = row("Take out the recycling");
    // a projection keeps the room of the check, so the titles line up
    expect(first.querySelector("input[type=checkbox]")).not.toBeNull();
    expect(second.className).toContain("plain");
    expect(second.firstElementChild!.className).toContain("check");
    expect(second.firstElementChild!.children).toHaveLength(0);
  });

  test("the line under the title is the schedule in the words of Now; a deadline says Deadline, then one-off", async () => {
    await open();
    await screen.findByText("Tomorrow");
    expect(within(row("Vacuum the stairs")).getByText("Every 2 weeks")).toBeVisible();
    expect(within(row("Take out the recycling")).getByText("Monday and Wednesday, every week")).toBeVisible();
    expect(within(row("Put up the lights")).getByText("One-off")).toBeVisible();
    expect(within(row("Book the boiler service")).getByText("Deadline · one-off")).toBeVisible();
    expect(within(row("Clean the oven")).getByText("Every 3 months after it's done")).toBeVisible();
    expect(document.body.textContent).not.toMatch(/\bSince\b|\bBy\b|late|overdue|missed|expired|discarded|superseded/i);
  });

  test("the time plate is in the member's time format, in both formats", async () => {
    await open();
    await screen.findByText("Tomorrow");
    expect(within(row("Vacuum the stairs")).getByText("12:30 PM")).toBeVisible();
    expect(within(row("Take out the recycling")).getByText("6:00 PM")).toBeVisible();
    expect(within(row("Put up the lights")).queryByText(/AM|PM/)).toBeNull();
  });

  test("with a 24-hour member the time reads 12:30 and 18:00", async () => {
    await open(sample, {}, { ...sam, member: { ...sam.member, time_format: "h24" } });
    await screen.findByText("Tomorrow");
    expect(within(row("Vacuum the stairs")).getByText("12:30")).toBeVisible();
    expect(within(row("Take out the recycling")).getByText("18:00")).toBeVisible();
  });

  test("a deadline row on Now's list and here are the same occurrence: it can be acted on here", async () => {
    await open();
    await screen.findByText("Tomorrow");
    expect(
      within(row("Book the boiler service")).getByRole("checkbox", { name: "Done early: Book the boiler service" }),
    ).toBeVisible();
  });
});

describe("empty, and a read the server cannot answer", () => {
  test("nothing planned says so plainly, with the calendar still beside it", async () => {
    await open(upcoming([]));
    expect(await screen.findByText("Nothing coming up")).toBeVisible();
    expect(screen.getByText("Nothing is planned for the next five weeks.")).toBeVisible();
    expect(screen.queryByText(/everything planned/)).toBeNull();
    expect(screen.getByRole("navigation", { name: "Calendar" })).toBeInTheDocument();
  });

  const busy = () => refusal(503, "unavailable", "The list is being brought up to date. Try again in a moment.");

  test("a 503 says the server's words, reads again twice at most, then waits for Try again", async () => {
    server = mockSession(sam, { "GET /api/v1/upcoming": busy });
    renderApp("/upcoming");
    expect(await screen.findByText("The list is being brought up to date. Try again in a moment.")).toBeVisible();
    expect(count("GET /api/v1/upcoming")).toBe(3);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(count("GET /api/v1/upcoming")).toBe(3);
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
  });

  test("Try again: two presses, one read; and it brings the list", async () => {
    let refuse = true;
    const answer = held(() => json(200, sample));
    server = mockSession(sam, { "GET /api/v1/upcoming": () => (refuse ? busy() : answer.handler()) });
    renderApp("/upcoming");
    await screen.findByText("The list is being brought up to date. Try again in a moment.");
    refuse = false;
    const reads = count("GET /api/v1/upcoming");
    pressTwice(screen.getByRole("button", { name: "Try again" }));
    answer.release();
    expect(await screen.findByText("Tomorrow")).toBeVisible();
    expect(count("GET /api/v1/upcoming")).toBe(reads + 1);
  });

  test("a refused refresh keeps the list and says the words, with Try again", async () => {
    let refuse = false;
    server = mockSession(sam, { "GET /api/v1/upcoming": () => (refuse ? busy() : json(200, sample)) });
    renderApp("/upcoming");
    await screen.findByText("Tomorrow");
    const socket = await waitFor(() => {
      expect(FakeWebSocket.all).toHaveLength(1);
      return FakeWebSocket.all[0]!;
    });
    act(() => socket.open());
    refuse = true;
    act(() => socket.receive({ type: "tasks.changed" }));
    expect(await screen.findByText("The list is being brought up to date. Try again in a moment.")).toBeVisible();
    expect(screen.getByText("Tomorrow")).toBeVisible();
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
  });

  test("the Try again key stays on the page while its retry is on its way", async () => {
    // A retry puts the read back to "pending", which used to swap the error view for the
    // loading line and drop the keyboard's place on Try again.
    const retry = held(() => json(200, sample));
    let fail = true;
    server = mockSession(sam, {
      "GET /api/v1/upcoming": () => (fail ? refusal(404, "not_found", "Nothing.") : retry.handler()),
    });
    renderApp("/upcoming");
    expect(await screen.findByText("Nothing.")).toBeVisible();
    const key = screen.getByRole("button", { name: "Try again" });
    key.focus();
    expect(document.activeElement).toBe(key);
    fail = false;
    await userEvent.setup().click(key);
    const busy = screen.getByRole("button", { name: "Try again" });
    expect(busy).toBeVisible();
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(document.activeElement).toBe(key);
    act(() => retry.release());
    expect(await screen.findByRole("link", { name: "Vacuum the stairs" })).toBeVisible();
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Upcoming" })).toHaveFocus());
  });

  test("a read that failed without the server's words says ours", async () => {
    server = mockSession(sam, {
      "GET /api/v1/upcoming": () => new Response("<html>Bad gateway</html>", { status: 502 }),
    });
    renderApp("/upcoming");
    expect(await screen.findByText("Upcoming could not be loaded.")).toBeVisible();
  });
});

describe("acting early", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const completePath = (e: { occurrence_id?: string }) => `POST /api/v1/occurrences/${e.occurrence_id}/complete`;
  const undoPath = (e: { occurrence_id?: string }) => `POST /api/v1/occurrences/${e.occurrence_id}/undo`;
  /** What the server holds once the one-off has been handled: its date is gone. */
  const without = (data: Upcoming, ids: string[]): Upcoming => ({
    ...data,
    days: data.days
      .map((d) => ({ ...d, entries: d.entries.filter((e) => !e.occurrence_id || !ids.includes(e.occurrence_id)) }))
      .filter((d) => d.entries.length),
  });

  test("a check completes the one-off: the row stays 6 seconds with Undo, then leaves, with no Next one", async () => {
    const { state } = await open(sample, (s) => ({
      [completePath(lights)]: () => {
        s.upcoming = without(s.upcoming, [lights.occurrence_id!]);
        return noContent();
      },
    }));
    await screen.findByText("Tomorrow");
    act(() => check("Put up the lights").click());
    await waitFor(() => expect(count(completePath(lights))).toBe(1));
    const kept = row("Put up the lights");
    expect(within(kept).getByRole("button", { name: "Undo done: Put up the lights" })).toBeVisible();
    expect(within(kept).queryByText(/Next one/)).toBeNull();
    await advance(3000);
    expect(state.upcoming.days.some((d) => d.date === "2026-12-05")).toBe(false);
    expect(screen.getByRole("link", { name: "Put up the lights" })).toBeVisible();
    await advance(3500);
    await waitFor(() => expect(screen.queryByRole("link", { name: "Put up the lights" })).toBeNull());
    expect(screen.queryByRole("region", { name: /5 December/ })).toBeNull(); // a date with nothing left is not listed
  });

  test("a task that repeats: the row says Next one on, and the server's fresh answer makes the following row actionable", async () => {
    const next = upcomingEntry(11, "Vacuum the stairs", {
      task_id: vacuum.task_id,
      time_of_day: "12:30",
      schedule: vacuum.schedule,
    });
    const later = projection(1, "Vacuum the stairs", {
      task_id: vacuum.task_id,
      time_of_day: "12:30",
      schedule: vacuum.schedule,
    });
    const data = upcoming([
      { date: "2026-12-03", entries: [vacuum] },
      { date: "2026-12-17", entries: [later] },
    ]);
    await open(data, (s) => ({
      [completePath(vacuum)]: () => {
        s.upcoming = upcoming([{ date: "2026-12-17", entries: [next] }]);
        return json(200, { next_date: "2026-12-17" });
      },
    }));
    await screen.findByText("Tomorrow");
    expect(within(row("Vacuum the stairs", 1)).queryByRole("checkbox")).toBeNull();
    act(() => check("Vacuum the stairs").click());
    expect(await screen.findByText("Next one on Thu 17 Dec.")).toBeVisible();
    await waitFor(() =>
      expect(
        within(row("Vacuum the stairs", 1)).getByRole("checkbox", { name: "Done early: Vacuum the stairs" }),
      ).toBeVisible(),
    );
    await advance(6500);
    await waitFor(() => expect(screen.getAllByRole("link", { name: "Vacuum the stairs" })).toHaveLength(1));
  });

  test("Discard works the same way, and Undo brings the row back in its place", async () => {
    let handled = false;
    const { user } = await open(sample, (s) => ({
      [`POST /api/v1/occurrences/${lights.occurrence_id}/discard`]: () => {
        handled = true;
        s.upcoming = without(s.upcoming, [lights.occurrence_id!]);
        return noContent();
      },
      [undoPath(lights)]: () => {
        handled = false;
        s.upcoming = structuredClone(sample);
        return noContent();
      },
    }));
    await screen.findByText("Tomorrow");
    act(() => discard("Put up the lights").click());
    await waitFor(() => expect(handled).toBe(true));
    expect(within(row("Put up the lights")).getByText("Discarded")).toBeVisible();
    await user.click(within(row("Put up the lights")).getByRole("button", { name: "Undo discard: Put up the lights" }));
    await waitFor(() => expect(count(undoPath(lights))).toBe(1));
    expect(
      within(row("Put up the lights")).getByRole("checkbox", { name: "Done early: Put up the lights" }),
    ).toBeVisible();
    expect(dateHeadings().slice(0, 3)).toEqual(["Tomorrow", "Saturday", "Monday"]);
  });

  test("Undo held: the restored row is laid back between the projections it sat between, in the server's order", async () => {
    const early = projection(21, "Feed the cat", {
      time_of_day: "08:00",
      schedule: { kind: "calendar", from: "2026-12-01", rule: { pattern: "interval", every: 1, unit: "days" } },
    });
    const middle = upcomingEntry(22, "Water the fern", { time_of_day: "09:00" });
    const late = projection(23, "Wind the clock", {
      time_of_day: "10:00",
      schedule: { kind: "calendar", from: "2026-12-01", rule: { pattern: "interval", every: 1, unit: "days" } },
    });
    const data = upcoming([{ date: "2026-12-03", entries: [early, middle, late] }]);
    const answer = held(noContent);
    const { user } = await open(data, (s) => ({
      [completePath(middle)]: () => {
        s.upcoming = upcoming([{ date: "2026-12-03", entries: [early, late] }]);
        return noContent();
      },
      [undoPath(middle)]: () => {
        s.upcoming = structuredClone(data);
        return answer.handler();
      },
    }));
    await screen.findByText("Tomorrow");
    const reads = count("GET /api/v1/upcoming");
    act(() => check("Water the fern").click());
    await waitFor(() => expect(count("GET /api/v1/upcoming")).toBeGreaterThan(reads)); // the read after the answer, without it
    await user.click(within(row("Water the fern")).getByRole("button", { name: "Undo done: Water the fern" }));
    await waitFor(() => expect(count(undoPath(middle))).toBe(1));
    const titles = () =>
      within(day("Tomorrow Thursday 3 December"))
        .getAllByRole("link")
        .map((link) => link.textContent);
    expect(titles()).toEqual(["Feed the cat", "Water the fern", "Wind the clock"]);
    answer.release();
    await waitFor(() => expect(count("GET /api/v1/upcoming")).toBeGreaterThan(reads + 1));
    expect(titles()).toEqual(["Feed the cat", "Water the fern", "Wind the clock"]);
  });

  describe("Undo of an early completion takes back the occurrence that followed", () => {
    const every2 = vacuum.schedule;
    const later = projection(1, "Vacuum the stairs", {
      task_id: vacuum.task_id,
      time_of_day: "12:30",
      schedule: every2,
    });
    const next = upcomingEntry(11, "Vacuum the stairs", {
      task_id: vacuum.task_id,
      time_of_day: "12:30",
      schedule: every2,
    });

    test("a calendar task: while the undo is held, and once it is answered with the next read failing, one row can be acted on", async () => {
      const before = upcoming([
        { date: "2026-12-03", entries: [vacuum] },
        { date: "2026-12-17", entries: [later] },
      ]);
      const answer = held(noContent);
      let failReads = false;
      const { user } = await open(before, (s) => ({
        "GET /api/v1/upcoming": () => (failReads ? refusal(503, "unavailable", "Busy.") : json(200, s.upcoming)),
        [completePath(vacuum)]: () => {
          s.upcoming = upcoming([{ date: "2026-12-17", entries: [next] }]);
          return json(200, { next_date: "2026-12-17" });
        },
        [undoPath(vacuum)]: () => {
          s.upcoming = structuredClone(before);
          failReads = true;
          return answer.handler();
        },
      }));
      await screen.findByText("Tomorrow");
      act(() => check("Vacuum the stairs").click());
      // the fresh read made the following date the open one; the first row waits out its window
      await waitFor(() => expect(within(row("Vacuum the stairs", 1)).getByRole("checkbox")).toBeVisible());
      expect(checks("Vacuum the stairs")).toHaveLength(1);
      await user.click(within(row("Vacuum the stairs")).getByRole("button", { name: "Undo done: Vacuum the stairs" }));
      await waitFor(() => expect(count(undoPath(vacuum))).toBe(1));
      expect(checks("Vacuum the stairs")).toHaveLength(1);
      expect(within(row("Vacuum the stairs")).getByRole("checkbox")).toBeVisible(); // the first date, back
      expect(within(row("Vacuum the stairs", 1)).queryByRole("checkbox")).toBeNull(); // the following date, a projection again
      expect(within(row("Vacuum the stairs", 1)).queryByRole("button")).toBeNull();
      answer.release();
      await advance(10_000); // the undo is answered; every read after it fails
      expect(checks("Vacuum the stairs")).toHaveLength(1);
      expect(within(row("Vacuum the stairs", 1)).queryByRole("checkbox")).toBeNull();
    });

    test("a task that repeats after completion: the next one leaves while the undo is held", async () => {
      const weekly = { kind: "afterCompletion", every: 1, unit: "weeks", firstDue: "2026-12-19" } as const;
      const first = upcomingEntry(5, "Clean the oven", { schedule: weekly });
      const following = upcomingEntry(15, "Clean the oven", { task_id: first.task_id, schedule: weekly });
      const before = upcoming([{ date: "2026-12-19", entries: [first] }]);
      const answer = held(noContent);
      const { user } = await open(before, (s) => ({
        [completePath(first)]: () => {
          s.upcoming = upcoming([{ date: "2026-12-09", entries: [following] }]);
          return json(200, { next_date: "2026-12-09" });
        },
        [undoPath(first)]: () => {
          s.upcoming = structuredClone(before);
          return answer.handler();
        },
      }));
      await screen.findByText("Saturday");
      act(() => check("Clean the oven").click());
      await waitFor(() => expect(screen.getAllByRole("link", { name: "Clean the oven" })).toHaveLength(2));
      await user.click(screen.getByRole("button", { name: "Undo done: Clean the oven" }));
      await waitFor(() => expect(count(undoPath(first))).toBe(1));
      expect(screen.getAllByRole("link", { name: "Clean the oven" })).toHaveLength(1);
      expect(checks("Clean the oven")).toHaveLength(1);
      expect(screen.queryByRole("region", { name: /^Wednesday 9 December/ })).toBeNull();
      answer.release();
      await advance(100);
      await waitFor(() => expect(screen.getByRole("region", { name: /^Saturday 19 December/ })).toBeVisible());
      expect(checks("Clean the oven")).toHaveLength(1);
    });
  });

  describe("two rows of one task on one date (repeats weekly after completion, done a week early)", () => {
    // Today is Wednesday 2 December: done today, the next one is a week from today, Wednesday 9 December, the same date.
    const weekly = { kind: "afterCompletion", every: 1, unit: "weeks", firstDue: "2026-12-09" } as const;
    const first = upcomingEntry(5, "Clean the oven", { schedule: weekly });
    const following = upcomingEntry(15, "Clean the oven", { task_id: first.task_id, schedule: weekly });
    const onTheNinth = (entries: (typeof first)[]) => upcoming([{ date: "2026-12-09", entries }]);
    const rowIds = () => [...document.querySelectorAll<HTMLElement>("[data-row-id]")].map((el) => el.dataset.rowId);
    const handlers = (s: State) => ({
      [completePath(first)]: () => {
        s.upcoming = onTheNinth([following]);
        return json(200, { next_date: "2026-12-09" });
      },
      [`POST /api/v1/occurrences/${following.occurrence_id}/discard`]: () => {
        s.upcoming = onTheNinth([]);
        return json(200, { next_date: "2026-12-09" });
      },
    });

    test("both waiting out their windows: each row has its own name, and Discard's Undo takes focus in its own row", async () => {
      await open(onTheNinth([first]), handlers);
      await screen.findByText("Wednesday");
      act(() => check("Clean the oven").click());
      await waitFor(() => expect(checks("Clean the oven")).toHaveLength(1)); // the next one, beside the waiting row
      act(() => discard("Clean the oven").click());
      await waitFor(() => expect(screen.getByRole("button", { name: "Undo discard: Clean the oven" })).toBeVisible());
      expect(screen.getByRole("button", { name: "Undo done: Clean the oven" })).toBeVisible();
      const ids = rowIds();
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Undo discard: Clean the oven" }));
    });

    test("focus on the next one stays on it when the first row's window ends", async () => {
      await open(onTheNinth([first]), handlers);
      await screen.findByText("Wednesday");
      act(() => check("Clean the oven").click());
      await waitFor(() => expect(checks("Clean the oven")).toHaveLength(1));
      const next = checks("Clean the oven")[0]!;
      const title = within(next.closest("li")!).getByRole("link", { name: "Clean the oven" });
      act(() => title.focus());
      await advance(6500); // the first row's window ends, and it folds away
      await waitFor(() => expect(screen.getAllByRole("link", { name: "Clean the oven" })).toHaveLength(1));
      expect(title.isConnected).toBe(true);
      expect(document.activeElement).toBe(title);
    });
  });

  test("too late to undo: a plain note, and the list is what the server says", async () => {
    const { user } = await open(sample, (s) => ({
      [completePath(lights)]: () => {
        s.upcoming = without(s.upcoming, [lights.occurrence_id!]);
        return noContent();
      },
      [undoPath(lights)]: () => refusal(409, "cannot_undo", "Too late."),
    }));
    await screen.findByText("Tomorrow");
    act(() => check("Put up the lights").click());
    await waitFor(() => expect(count(completePath(lights))).toBe(1));
    await user.click(within(row("Put up the lights")).getByRole("button", { name: "Undo done: Put up the lights" }));
    expect(await screen.findByText("It is too late to undo that now.")).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("link", { name: "Put up the lights" })).toBeNull());
  });

  test("acting on something that was handled elsewhere: the row goes and the list is read again", async () => {
    await open(sample, (s) => ({
      [completePath(lights)]: () => {
        s.upcoming = without(s.upcoming, [lights.occurrence_id!]);
        return refusal(409, "occurrence_not_open", "Not open.");
      },
    }));
    await screen.findByText("Tomorrow");
    const reads = count("GET /api/v1/upcoming");
    act(() => check("Put up the lights").click());
    await waitFor(() => expect(count("GET /api/v1/upcoming")).toBeGreaterThan(reads));
    await waitFor(() => expect(screen.queryByRole("link", { name: "Put up the lights" })).toBeNull());
  });

  test("a server that cannot answer: the note says so in its words, and the row is as the server has it", async () => {
    await open(sample, {
      [completePath(lights)]: () => refusal(503, "unavailable", "The server is busy. Try again in a moment."),
    });
    await screen.findByText("Tomorrow");
    act(() => check("Put up the lights").click());
    expect(await screen.findByText("The server is busy. Try again in a moment.")).toBeVisible();
    await waitFor(() =>
      expect(
        within(row("Put up the lights")).getByRole("checkbox", { name: "Done early: Put up the lights" }),
      ).toBeVisible(),
    );
  });

  test("one press, one request: two presses of the check, of Discard and of Undo send one each", async () => {
    const answer = held(noContent);
    await open(sample, {
      [completePath(lights)]: answer.handler,
      [`POST /api/v1/occurrences/${boiler.occurrence_id}/discard`]: noContent,
      [undoPath(lights)]: noContent,
    });
    await screen.findByText("Tomorrow");
    pressTwice(check("Put up the lights"));
    pressTwice(discard("Book the boiler service"));
    await waitFor(() => expect(count(`POST /api/v1/occurrences/${boiler.occurrence_id}/discard`)).toBe(1));
    expect(count(completePath(lights))).toBe(1);
    answer.release();
    await waitFor(() => expect(screen.getByRole("button", { name: "Undo done: Put up the lights" })).toBeVisible());
    pressTwice(screen.getByRole("button", { name: "Undo done: Put up the lights" }));
    await waitFor(() => expect(count(undoPath(lights))).toBe(1));
    await advance(100);
    expect(count(undoPath(lights))).toBe(1);
  });
});

describe("live", () => {
  test("tasks.changed and rooms.changed read Upcoming again", async () => {
    const { state } = await open();
    await screen.findByText("Tomorrow");
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    state.upcoming = upcoming([{ date: "2026-12-03", entries: [vacuum, upcomingEntry(9, "Sweep the porch")] }]);
    act(() => socket.receive({ type: "tasks.changed" }));
    expect(await screen.findByRole("link", { name: "Sweep the porch" })).toBeVisible();
    state.upcoming = upcoming([{ date: "2026-12-03", entries: [{ ...vacuum, room: { ...kitchen, name: "Galley" } }] }]);
    act(() => socket.receive({ type: "rooms.changed" }));
    expect(await screen.findByText("Galley")).toBeVisible();
  });

  describe("a row keeps its place, and the keyboard its focus", () => {
    const later = projection(1, "Vacuum the stairs", {
      task_id: vacuum.task_id,
      time_of_day: "12:30",
      schedule: vacuum.schedule,
    });
    const next = upcomingEntry(11, "Vacuum the stairs", {
      task_id: vacuum.task_id,
      time_of_day: "12:30",
      schedule: vacuum.schedule,
    });
    const twoDates = upcoming([
      { date: "2026-12-03", entries: [vacuum] },
      { date: "2026-12-17", entries: [later] },
    ]);
    const nextOnly = upcoming([{ date: "2026-12-17", entries: [next] }]);
    async function liveRead(state: State, data: Upcoming) {
      const socket = FakeWebSocket.all[0]!;
      act(() => socket.open());
      state.upcoming = data;
      const reads = count("GET /api/v1/upcoming");
      act(() => socket.receive({ type: "tasks.changed" }));
      await waitFor(() => expect(count("GET /api/v1/upcoming")).toBeGreaterThan(reads));
    }

    test("a projection that becomes the open occurrence is the same row: focus stays on its title", async () => {
      const { state } = await open(twoDates);
      await screen.findByText("Tomorrow");
      const title = within(row("Vacuum the stairs", 1)).getByRole("link");
      act(() => title.focus());
      await liveRead(state, nextOnly); // done in another window
      await waitFor(() => expect(check("Vacuum the stairs")).toBeVisible());
      expect(title.isConnected).toBe(true);
      expect(document.activeElement).toBe(title);
    });

    test("an open occurrence that becomes a projection again (an undo elsewhere) keeps focus in its row, on its title", async () => {
      const { state } = await open(nextOnly);
      await screen.findByText("Thursday");
      const title = screen.getByRole("link", { name: "Vacuum the stairs" });
      act(() => check("Vacuum the stairs").focus());
      await liveRead(state, twoDates);
      await waitFor(() => expect(screen.getAllByRole("link", { name: "Vacuum the stairs" })).toHaveLength(2));
      expect(within(row("Vacuum the stairs", 1)).queryByRole("checkbox")).toBeNull();
      expect(title.isConnected).toBe(true);
      expect(document.activeElement).toBe(title);
    });

    test("a focused row that leaves gives focus to its neighbour, as on Now, a projection included", async () => {
      const both = upcoming([
        { date: "2026-12-05", entries: [lights, boiler] },
        { date: "2026-12-14", entries: [salt, projection(8, "Descale the kettle")] },
      ]);
      const { state } = await open(both);
      await screen.findByText("Saturday");
      act(() => check("Put up the lights").focus());
      await liveRead(
        state,
        upcoming([
          { date: "2026-12-05", entries: [boiler] },
          { date: "2026-12-14", entries: [salt, projection(8, "Descale the kettle")] },
        ]),
      );
      await waitFor(() => expect(screen.queryByRole("link", { name: "Put up the lights" })).toBeNull());
      expect(document.activeElement).toBe(check("Book the boiler service"));
      act(() => screen.getByRole("link", { name: "Top up the softener salt" }).focus());
      await liveRead(
        state,
        upcoming([
          { date: "2026-12-05", entries: [boiler] },
          { date: "2026-12-14", entries: [projection(8, "Descale the kettle")] },
        ]),
      );
      await waitFor(() => expect(screen.queryByRole("link", { name: "Top up the softener salt" })).toBeNull());
      expect(document.activeElement).toBe(screen.getByRole("link", { name: "Descale the kettle" }));
    });
  });
});

describe("the calendar", () => {
  test("its title is a heading of the same level as the dates, under the page's", async () => {
    await open();
    const calendar = await screen.findByRole("navigation", { name: "Calendar" });
    expect(within(calendar).getByRole("heading", { level: 2, name: "Calendar" })).toBeInTheDocument();
  });

  test("it covers whole weeks, Monday to Sunday, from the week of today to the week of the last day, with a range and no month title", async () => {
    await open();
    const calendar = await screen.findByRole("navigation", { name: "Calendar" });
    expect(within(calendar).getByText("30 Nov to 10 Jan")).toBeInTheDocument();
    // 6 weeks of 7 days: 30 Nov .. 10 Jan
    expect(calendar.querySelectorAll("[class*=day]").length).toBe(42);
    // the first of a month carries its month
    expect(within(calendar).getAllByText("Dec")).toHaveLength(1);
    expect(within(calendar).getAllByText("Jan")).toHaveLength(1);
  });

  test("raised keys have full-date names; today opens Now; other days say nothing is planned; days outside are silent", async () => {
    await open();
    const calendar = await screen.findByRole("navigation", { name: "Calendar" });
    expect(within(calendar).getByRole("button", { name: "Thursday 3 December 2026" })).toBeVisible();
    expect(within(calendar).getByRole("button", { name: "Wednesday 6 January 2027" })).toBeVisible();
    const today = within(calendar).getByRole("link", { name: "Today, Wednesday 2 December: open Now" });
    expect(today).toHaveAttribute("href", "/now");
    expect(within(calendar).getByText("Friday 4 December 2026, nothing planned")).toBeInTheDocument();
    expect(within(calendar).queryByRole("button", { name: /^Friday 4 December/ })).toBeNull();
    // 1 December is before today and 7 January after the window: neither is a key nor read out
    expect(within(calendar).queryByRole("button", { name: /^Tuesday 1 December/ })).toBeNull();
    expect(within(calendar).queryByText(/^Tuesday 1 December/)).toBeNull();
    expect(within(calendar).queryByRole("button", { name: /^Thursday 7 January/ })).toBeNull();
    expect(within(calendar).getByText("Raised days have something planned. Press one to jump to it.")).toBeVisible();
  });

  test("pressing a key moves focus to that date's heading", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const { user } = await open();
    const calendar = await screen.findByRole("navigation", { name: "Calendar" });
    await user.click(within(calendar).getByRole("button", { name: "Monday 14 December 2026" }));
    expect(document.activeElement!.tagName).toBe("H2");
    expect(document.activeElement).toHaveTextContent("Monday");
    expect(day("Monday 14 December · in two weeks").contains(document.activeElement)).toBe(true);
    // what a reader hears on arriving: the day and its date, not "Monday" alone
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { level: 2, name: "Monday 14 December · in two weeks" }),
    );
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ block: "start", behavior: "smooth" }));
  });

  test("with reduced motion the list jumps without scrolling smoothly", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("reduce"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
    const { user } = await open();
    const calendar = await screen.findByRole("navigation", { name: "Calendar" });
    await user.click(within(calendar).getByRole("button", { name: "Saturday 5 December 2026" }));
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ behavior: "auto" }));
    vi.unstubAllGlobals();
  });
});

describe("the editor", () => {
  const preview = () =>
    json(200, { sentence: "Once, on Saturday 12 December 2026.", note: "", nextDates: ["2026-12-12"] });
  const later = (date: string) => ({
    ...task(30, "Sweep", { schedule: { kind: "oneOff", when: { mode: "scheduledDay", date } } }),
    shows_on_now_from: date,
  });

  test("a title opens the editor and Cancel returns to Upcoming", async () => {
    const { user } = await open(sample, {
      [`GET /api/v1/tasks/${vacuum.task_id}`]: () => json(200, task(1, "Vacuum the stairs")),
      "POST /api/v1/schedule/preview": preview,
    });
    await user.click((await screen.findAllByRole("link", { name: "Vacuum the stairs" }))[0]!);
    await user.click(await screen.findByRole("link", { name: "Cancel" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Upcoming" })).toBeVisible();
  });

  test.each([
    "/upcoming",
    "/upcoming/",
    "/Upcoming",
    "/upcoming?from=calendar",
    "/%75pcoming?view=all",
    "/UP%43OMING/",
  ])("Add task from %s returns there after saving a task for a later day, with no word about Now", async (path) => {
    const { user } = await open(
      sample,
      { "POST /api/v1/tasks": () => json(201, later("2026-12-12")), "POST /api/v1/schedule/preview": preview },
      sam,
      path,
    );
    await user.click(screen.getAllByRole("link", { name: "Add task" })[0]!);
    fireEvent.change(await screen.findByLabelText("Scheduled day"), { target: { value: "2026-12-12" } });
    await user.type(screen.getByLabelText("Title"), "Sweep");
    await user.click(screen.getByRole("button", { name: "Add task" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Upcoming" })).toBeVisible();
    expect(screen.queryByText(/It will show on Now/)).toBeNull();
  });

  test("an encoded spelling of Upcoming, which the router opens, is gone back to as it was written, search included", async () => {
    const path = "/%75pcoming?view=all";
    const { user } = await open(sample, { "POST /api/v1/schedule/preview": preview }, sam, path);
    await user.click(screen.getAllByRole("link", { name: "Add task" })[0]!);
    expect(await screen.findByRole("link", { name: "Cancel" })).toHaveAttribute("href", path);
  });
});

describe("no blame", () => {
  test("nothing on the screen speaks of missed, discarded, expired or superseded, or counts them", async () => {
    await open();
    await screen.findByText("Tomorrow");
    expect(document.body.textContent).not.toMatch(/missed|expired|superseded|overdue|\blate\b|\bdiscarded\b|streak/i);
  });
});
