import { act, screen, waitFor, within } from "@testing-library/react";
import { focusManager } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { json, mockSession, renderApp, sam, type Me } from "../../test/server";
import { FakeWebSocket } from "../../test/fakeWebSocket";
import {
  alex,
  emptyNow,
  garage,
  kitchen,
  paused,
  running,
  samMember,
  task,
  taskList,
  type TaskList,
} from "../../test/tasks";

let server: ReturnType<typeof mockSession>;
afterEach(() => server.restore());

const count = (key: string) => server.requests.filter((request) => request === key).length;

// Today is Wednesday 2 December 2026.
const sample: TaskList = taskList(
  [
    running(1, "Water the fiddle-leaf", {
      next: "today",
      time_of_day: "08:00",
      assignee: samMember,
      schedule: {
        kind: "afterCompletion",
        every: 1,
        unit: "weeks",
        firstDue: "2026-12-02",
      },
    }),
    running(2, "Change AC filter", {
      next: "on_list_now",
      room: garage,
      schedule: {
        kind: "afterCompletion",
        every: 1,
        unit: "months",
        firstDue: "2026-11-20",
      },
    }),
    running(3, "Vacuum the stairs", {
      next: "date",
      next_date: "2026-12-03",
      time_of_day: "12:30",
      schedule: {
        kind: "calendar",
        from: "2026-11-19",
        rule: { pattern: "interval", every: 2, unit: "weeks" },
      },
    }),
    running(4, "Put the bins out", {
      next: "date",
      next_date: "2026-12-08",
      assignee: alex,
      room: kitchen,
      schedule: {
        kind: "calendar",
        from: "2026-12-01",
        rule: { pattern: "weekdays", every: 1, weekdays: ["tuesday"] },
      },
    }),
    running(5, "Book the boiler service", {
      next: "deadline",
      next_date: "2026-12-11",
      schedule: {
        kind: "oneOff",
        when: { mode: "deadline", date: "2026-12-11" },
      },
    }),
    running(6, "Renew the passports", {
      next: "date",
      next_date: "2027-01-05",
      schedule: {
        kind: "oneOff",
        when: { mode: "scheduledDay", date: "2027-01-05" },
      },
    }),
    running(7, "Fix the squeaky door", { next: "any_time" }),
  ],
  [
    paused(8, "Water the garden beds", { assignee: samMember, room: kitchen }),
    paused(9, "Mow the lawn", { room: garage }),
  ],
);

type Handlers = NonNullable<Parameters<typeof mockSession>[1]>;
type State = { list: TaskList };
async function open(
  data: TaskList = sample,
  extra: Handlers | ((state: State) => Handlers) = {},
  me: Me = sam,
  at = "/tasks",
) {
  const state: State = { list: structuredClone(data) };
  server = mockSession(me, {
    "GET /api/v1/tasks": () => json(200, state.list),
    ...(typeof extra === "function" ? extra(state) : extra),
  });
  const view = renderApp(at);
  await screen.findByRole("heading", { level: 1, name: "All tasks" });
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
  return { state, user: userEvent.setup(), ...view };
}
const row = (title: string) => screen.getByRole("link", { name: title, hidden: false }).closest("li") as HTMLElement;
/** The titles of a section, in the order shown. */
const titles = (section: string) =>
  within(screen.getByRole("region", { name: section }))
    .getAllByRole("listitem")
    .map((item) => within(item).getAllByRole("link")[0]!.textContent);

describe("the page", () => {
  test("it has the heading, the Find field, Running with its sort, and Paused with its note", async () => {
    await open();
    expect(screen.getByRole("searchbox", { name: "Find" })).toBeVisible();
    expect(screen.getByRole("heading", { level: 2, name: "Running" })).toBeVisible();
    expect(screen.getByRole("heading", { level: 2, name: "Paused" })).toBeVisible();
    expect(screen.getByText("Nothing new until resumed")).toBeVisible();
    const sort = screen.getByRole("group", { name: "Sort tasks" });
    expect(within(sort).getByRole("radio", { name: "Next date" })).toBeChecked();
    expect(within(sort).getByRole("radio", { name: "A to Z" })).not.toBeChecked();
    // Who is always there; Room only when the household has rooms (this one has none).
    expect(screen.getByRole("group", { name: "Who" })).toBeVisible();
    expect(screen.queryByRole("group", { name: "Room" })).toBeNull();
  });

  test("Running is in the server's order, Paused in the server's order", async () => {
    await open();
    expect(titles("Running")).toEqual(sample.running.map((task) => task.title));
    expect(titles("Paused")).toEqual(["Water the garden beds", "Mow the lawn"]);
  });

  test("a row has the title, the schedule in the words of Now, the chips and an Edit key named with the title", async () => {
    await open();
    const bins = row("Put the bins out");
    expect(within(bins).getByText("Tuesday, every week")).toBeVisible();
    expect(within(bins).getByText("Alex")).toBeVisible();
    expect(within(bins).getByText("Kitchen")).toBeVisible();
    expect(within(bins).getByRole("link", { name: "Edit Put the bins out" })).toHaveAttribute(
      "href",
      `/tasks/${sample.running[3]!.id}`,
    );
    expect(within(row("Water the fiddle-leaf")).getByText("Every week after it's done")).toBeVisible();
    expect(within(row("Fix the squeaky door")).getByText("One-off")).toBeVisible();
    expect(within(row("Book the boiler service")).getByText("Deadline · one-off")).toBeVisible();
  });

  test("the title opens the editor, which comes back to All tasks", async () => {
    const { user } = await open(sample, {
      [`GET /api/v1/tasks/${sample.running[6]!.id}`]: () => new Response(null, { status: 404 }),
    });
    await user.click(screen.getByRole("link", { name: "Fix the squeaky door" }));
    expect(await screen.findByRole("link", { name: /Back/ })).toHaveAttribute("href", "/tasks");
  });
});

describe("Next", () => {
  test("says one thing for each kind", async () => {
    await open();
    const next = (title: string) => row(title).querySelectorAll("p")[1]!.textContent;
    expect(next("Water the fiddle-leaf")).toContain("Today");
    expect(next("Change AC filter")).toBe("NextOn the list now");
    expect(next("Vacuum the stairs")).toContain("Tomorrow");
    expect(next("Put the bins out")).toBe("NextTue 8 Dec");
    expect(next("Book the boiler service")).toBe("NextBy Fri 11 Dec");
    expect(next("Fix the squeaky door")).toBe("NextAny time");
  });

  test("a date in another year has its year; one in this year has none", async () => {
    await open();
    expect(within(row("Renew the passports")).getByText("Tue 5 Jan 2027")).toBeVisible();
    expect(within(row("Put the bins out")).queryByText(/2026/)).toBeNull();
  });

  test("'On the list now' gives no date, and nothing says since when", async () => {
    await open();
    const text = row("Change AC filter").textContent!;
    expect(text).not.toMatch(/\d{1,2} (Nov|Dec)/);
    expect(text).not.toMatch(/since/i);
  });

  test("a paused row has a Paused tag, and no date or time", async () => {
    await open();
    const lawn = row("Mow the lawn");
    expect(within(lawn).getByText("Paused")).toBeVisible();
    expect(within(lawn).queryByRole("time")).toBeNull();
    expect(lawn.textContent).not.toMatch(/Today|Tomorrow|Any time|\d{4}/);
  });

  test("the time plate follows the next date, in the member's format", async () => {
    await open();
    const plate = within(row("Water the fiddle-leaf")).getByText("8:00 AM");
    expect(plate.tagName).toBe("TIME");
    expect(plate).toHaveAttribute("datetime", "08:00");
    expect(within(row("Vacuum the stairs")).getByText("12:30 PM")).toBeVisible();
    expect(within(row("Put the bins out")).queryByRole("time")).toBeNull();
  });

  test("the time plate in the 24-hour format", async () => {
    await open(sample, {}, { ...sam, member: { ...sam.member, time_format: "h24" } });
    expect(within(row("Water the fiddle-leaf")).getByText("08:00")).toBeVisible();
    expect(within(row("Vacuum the stairs")).getByText("12:30")).toBeVisible();
  });
});

describe("Find and sort", () => {
  const accents: TaskList = taskList(
    [
      running(1, "Café filter"),
      running(2, "cafetière"),
      running(3, "Mop the floor"),
      running(4, "Élan wash"),
      running(5, "Zebra"),
      running(6, "apple"),
    ],
    [paused(7, "CAFÉ machine"), paused(8, "Bin")],
  );

  test("a row stays when its title contains what was typed, ignoring case and accents, in both sections", async () => {
    const { user } = await open(accents);
    await user.type(screen.getByRole("searchbox", { name: "Find" }), "CAFE");
    expect(titles("Running")).toEqual(["Café filter", "cafetière"]);
    expect(titles("Paused")).toEqual(["CAFÉ machine"]);
    await user.clear(screen.getByRole("searchbox", { name: "Find" }));
    await user.type(screen.getByRole("searchbox", { name: "Find" }), "élan");
    expect(titles("Running")).toEqual(["Élan wash"]);
    expect(screen.queryByRole("region", { name: "Paused" })).toBeNull();
  });

  test("A to Z sorts Running by title ignoring case and accents; Paused keeps the server's order", async () => {
    const { user } = await open(accents);
    await user.click(screen.getByRole("radio", { name: "A to Z" }));
    expect(titles("Running")).toEqual(["apple", "Café filter", "cafetière", "Élan wash", "Mop the floor", "Zebra"]);
    expect(titles("Paused")).toEqual(["CAFÉ machine", "Bin"]);
    await user.click(screen.getByRole("radio", { name: "Next date" }));
    expect(titles("Running")).toEqual(accents.running.map((task) => task.title));
  });

  test("nothing matching says so, and Show every task empties the field and gives the list back", async () => {
    const { user } = await open(accents);
    await user.type(screen.getByRole("searchbox", { name: "Find" }), "zzz");
    expect(screen.getByText("No tasks match")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Running" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show every task" }));
    expect(screen.getByRole("searchbox", { name: "Find" })).toHaveValue("");
    // The key that was pressed is gone: focus goes to the "Everyone" key, as the mockup does.
    expect(screen.getByRole("radio", { name: "Everyone" })).toHaveFocus();
    expect(titles("Running")).toHaveLength(6);
  });
});

describe("Find and sort in the address", () => {
  const accents: TaskList = taskList(
    [running(1, "Café filter"), running(2, "Mop the floor"), running(3, "apple"), running(4, "Zebra")],
    [paused(5, "CAFÉ machine")],
  );

  test("the defaults leave no parameter; typing and sorting write them, and clearing removes them", async () => {
    const { user, location } = await open(accents);
    expect(location()).toBe("/tasks");
    await user.type(screen.getByRole("searchbox", { name: "Find" }), "caf");
    expect(location()).toBe("/tasks?q=caf");
    await user.click(screen.getByRole("radio", { name: "A to Z" }));
    expect(location()).toBe("/tasks?q=caf&sort=az");
    await user.click(screen.getByRole("radio", { name: "Next date" }));
    expect(location()).toBe("/tasks?q=caf");
    await user.clear(screen.getByRole("searchbox", { name: "Find" }));
    expect(location()).toBe("/tasks");
  });

  test("an address with both opens searched and sorted", async () => {
    await open(accents, {}, sam, "/tasks?q=caf&sort=az");
    expect(screen.getByRole("searchbox", { name: "Find" })).toHaveValue("caf");
    expect(screen.getByRole("radio", { name: "A to Z" })).toBeChecked();
    expect(titles("Running")).toEqual(["Café filter"]);
  });

  test("an unknown sort is the default", async () => {
    await open(accents, {}, sam, "/tasks?sort=sideways");
    expect(screen.getByRole("radio", { name: "Next date" })).toBeChecked();
    expect(titles("Running")).toEqual(accents.running.map((task) => task.title));
  });

  test("typing replaces the history entry instead of adding one", async () => {
    const { user, navigate, back, location } = await open(accents);
    act(() => navigate("/tasks?sort=az"));
    await user.type(screen.getByRole("searchbox", { name: "Find" }), "zeb");
    expect(location()).toBe("/tasks?q=zeb&sort=az");
    // One entry for the whole word: going back lands on the address before it, not on a half-typed one.
    act(() => back());
    await waitFor(() => expect(location()).toBe("/tasks"));
  });

  test("Show every task clears q and keeps the sort", async () => {
    const { user, location } = await open(accents, {}, sam, "/tasks?q=zzz&sort=az");
    await user.click(screen.getByRole("button", { name: "Show every task" }));
    expect(location()).toBe("/tasks?sort=az");
    expect(screen.getByRole("searchbox", { name: "Find" })).toHaveValue("");
  });

  test("the address changing by itself (the back key) is taken over by the field", async () => {
    const { navigate, location } = await open(accents);
    act(() => navigate("/tasks?q=zebra"));
    await waitFor(() => expect(screen.getByRole("searchbox", { name: "Find" })).toHaveValue("zebra"));
    expect(titles("Running")).toEqual(["Zebra"]);
    expect(location()).toBe("/tasks?q=zebra");
  });

  test("an editor opened from the searched, sorted list goes back to it", async () => {
    const { user } = await open(
      accents,
      {
        [`GET /api/v1/tasks/${accents.running[0]!.id}`]: () => new Response(null, { status: 404 }),
      },
      sam,
      "/tasks?q=caf&sort=az",
    );
    await user.click(screen.getByRole("link", { name: "Café filter" }));
    expect(await screen.findByRole("link", { name: /Back/ })).toHaveAttribute("href", "/tasks?q=caf&sort=az");
  });
});

describe("empty states", () => {
  test("with no task at all, it says so and offers to add one; no Find field", async () => {
    await open(taskList([], []));
    expect(await screen.findByText("No tasks yet")).toBeVisible();
    const add = screen.getAllByRole("link", { name: /Add task/ });
    expect(add.some((link) => link.getAttribute("href") === "/tasks/new")).toBe(true);
    expect(screen.queryByRole("searchbox", { name: "Find" })).toBeNull();
  });

  test("Paused is hidden while it holds nothing", async () => {
    await open(taskList([running(1, "Only one")], []));
    expect(await screen.findByRole("heading", { level: 2, name: "Running" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Paused" })).toBeNull();
    expect(screen.queryByText("Nothing new until resumed")).toBeNull();
  });

  test("with only paused tasks, there is no Running section", async () => {
    await open(taskList([], [paused(1, "Asleep")]));
    expect(await screen.findByRole("heading", { level: 2, name: "Paused" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Running" })).toBeNull();
  });
});

describe("reading", () => {
  test("a refusal while the household is brought up to date shows the server's words, with a way to try again", async () => {
    let refuse = true;
    server = mockSession(sam, {
      "GET /api/v1/tasks": () =>
        refuse
          ? json(503, {
              code: "unavailable",
              message: "The list is being brought up to date. Try again in a moment.",
            })
          : json(200, sample),
    });
    const user = userEvent.setup();
    renderApp("/tasks");
    expect(await screen.findByText("The list is being brought up to date. Try again in a moment.")).toBeVisible();
    refuse = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: "Fix the squeaky door" })).toBeVisible();
  });

  test("Try again pressed twice sends one request", async () => {
    let answers = 0;
    server = mockSession(sam, {
      "GET /api/v1/tasks": () =>
        answers++ < 3 ? json(503, { code: "unavailable", message: "Busy." }) : json(200, sample),
    });
    renderApp("/tasks");
    const again = await screen.findByRole("button", { name: "Try again" });
    const reads = count("GET /api/v1/tasks");
    act(() => {
      again.click();
      again.click();
    });
    await screen.findByRole("link", { name: "Fix the squeaky door" });
    expect(count("GET /api/v1/tasks")).toBe(reads + 1);
  });
});

describe("trying again", () => {
  test("the initial retry keeps its focused key on screen and busy while its read is on its way, then focus goes to Find", async () => {
    let answers = 0;
    let release: () => void = () => undefined;
    const wait = new Promise<void>((resolve) => (release = resolve));
    server = mockSession(sam, {
      "GET /api/v1/tasks": async () => {
        if (answers++ < 3) return json(503, { code: "unavailable", message: "Busy." });
        await wait;
        return json(200, sample);
      },
    });
    const user = userEvent.setup();
    renderApp("/tasks");
    const again = await screen.findByRole("button", { name: "Try again" });
    again.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(count("GET /api/v1/tasks")).toBe(4));
    expect(screen.getByRole("button", { name: "Try again" })).toBe(again);
    expect(again).toHaveFocus();
    expect(again).toHaveAttribute("aria-busy", "true");
    expect(again).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByText("Loading the tasks...")).toBeNull();
    release();
    expect(await screen.findByRole("link", { name: "Fix the squeaky door" })).toBeVisible();
    expect(screen.getByRole("searchbox", { name: "Find" })).toHaveFocus();
  });

  test("the retry under a list that is shown is busy while its read is on its way", async () => {
    let mode: "ok" | "refuse" | "hold" = "ok";
    let release: () => void = () => undefined;
    const wait = new Promise<void>((resolve) => (release = resolve));
    const { user } = await open(sample, () => ({
      "GET /api/v1/tasks": async () => {
        if (mode === "refuse") return json(503, { code: "unavailable", message: "Busy." });
        if (mode === "hold") {
          await wait;
        }
        return json(200, sample);
      },
    }));
    act(() => FakeWebSocket.all[0]!.open());
    mode = "refuse";
    act(() => FakeWebSocket.all[0]!.receive({ type: "tasks.changed" }));
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(again).not.toHaveAttribute("aria-busy");
    mode = "hold";
    await user.click(again);
    await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toHaveAttribute("aria-busy", "true"));
    expect(screen.getByRole("button", { name: "Try again" })).toHaveAttribute("aria-disabled", "true");
    release();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());
    expect(screen.getByRole("searchbox", { name: "Find" })).toHaveFocus();
  });
});

describe("trying again, further", () => {
  test("Try again does nothing while a read started by a live signal is on its way", async () => {
    let mode: "ok" | "refuse" | "hold" = "ok";
    let release: () => void = () => undefined;
    const wait = new Promise<void>((resolve) => (release = resolve));
    const { user } = await open(sample, () => ({
      "GET /api/v1/tasks": async () => {
        if (mode === "refuse") return json(503, { code: "unavailable", message: "Busy." });
        if (mode === "hold") await wait;
        return json(200, sample);
      },
    }));
    act(() => FakeWebSocket.all[0]!.open());
    mode = "refuse";
    act(() => FakeWebSocket.all[0]!.receive({ type: "tasks.changed" }));
    const again = await screen.findByRole("button", { name: "Try again" });
    again.focus();
    mode = "hold";
    act(() => FakeWebSocket.all[0]!.receive({ type: "tasks.changed" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toHaveAttribute("aria-busy", "true"));
    const reads = count("GET /api/v1/tasks");
    await user.keyboard("{Enter}");
    expect(count("GET /api/v1/tasks")).toBe(reads);
    release();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());
  });

  test("recovering from a failed first read to an empty list puts focus on Add task", async () => {
    let answers = 0;
    server = mockSession(sam, {
      "GET /api/v1/tasks": () =>
        answers++ < 3 ? json(503, { code: "unavailable", message: "Busy." }) : json(200, taskList([], [])),
    });
    const user = userEvent.setup();
    renderApp("/tasks");
    const again = await screen.findByRole("button", { name: "Try again" });
    again.focus();
    await user.keyboard("{Enter}");
    const empty = (await screen.findByText("No tasks yet")).parentElement as HTMLElement;
    await waitFor(() => expect(within(empty).getByRole("link", { name: /Add task/ })).toHaveFocus());
  });
});

describe("the way back from the editor", () => {
  test.each(["/tasks/?q=mow&sort=az", "/Tasks?q=mow&sort=az", "/%74asks?q=mow&sort=az"])(
    "a real link from %s, saved for a later day, returns to that very address",
    async (at) => {
      const mow = task(9, "Mow the lawn", {
        schedule: {
          kind: "afterCompletion",
          every: 2,
          unit: "weeks",
          firstDue: "2026-12-02",
        },
      });
      const list = taskList([running(9, "Mow the lawn", { schedule: mow.schedule }), running(10, "Mop the floor")]);
      const { user, location } = await open(
        list,
        {
          "GET /api/v1/now": () => json(200, emptyNow("2026-12-02")),
          "GET /api/v1/members": () => json(200, [samMember, alex]),
          "GET /api/v1/rooms": () => json(200, [kitchen, garage]),
          "POST /api/v1/schedule/preview": () =>
            json(200, {
              sentence: "Every 2 weeks.",
              note: "",
              nextDates: ["2026-12-16"],
            }),
          [`GET /api/v1/tasks/${mow.id}`]: () => json(200, mow),
          [`PUT /api/v1/tasks/${mow.id}`]: () => json(200, { ...mow, shows_on_now_from: "2026-12-09" }),
        },
        sam,
        at,
      );
      await user.click(screen.getByRole("link", { name: "Edit Mow the lawn" }));
      await user.click(await screen.findByRole("button", { name: "Save task" }));
      expect(await screen.findByRole("heading", { level: 1, name: "All tasks" })).toBeVisible();
      expect(screen.queryByText(/It will show on Now/)).toBeNull();
      expect(location()).toBe(at);
    },
  );
});

describe("live", () => {
  test("tasks.changed and rooms.changed read the list again, and what is typed and the sort stay", async () => {
    const { state, user } = await open();
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    await user.click(screen.getByRole("radio", { name: "A to Z" }));
    await user.type(screen.getByRole("searchbox", { name: "Find" }), "the");
    expect(titles("Running")).toEqual([
      "Book the boiler service",
      "Fix the squeaky door",
      "Put the bins out",
      "Renew the passports",
      "Vacuum the stairs",
      "Water the fiddle-leaf",
    ]);

    state.list = taskList([...sample.running, running(20, "Dust the shelves")], [paused(21, "Prune the roses")]);
    const reads = count("GET /api/v1/tasks");
    act(() => socket.receive({ type: "tasks.changed" }));
    expect(await screen.findByRole("link", { name: "Dust the shelves" })).toBeVisible();
    expect(titles("Running").slice(0, 3)).toEqual([
      "Book the boiler service",
      "Dust the shelves",
      "Fix the squeaky door",
    ]);
    expect(titles("Paused")).toEqual(["Prune the roses"]);
    expect(count("GET /api/v1/tasks")).toBeGreaterThan(reads);
    expect(screen.getByRole("searchbox", { name: "Find" })).toHaveValue("the");
    expect(screen.getByRole("radio", { name: "A to Z" })).toBeChecked();

    state.list = taskList(
      sample.running.map((task) =>
        task.title === "Put the bins out" ? { ...task, room: { ...kitchen, name: "Galley" } } : task,
      ),
      [],
    );
    act(() => socket.receive({ type: "rooms.changed" }));
    expect(await screen.findByText("Galley")).toBeVisible();
    expect(screen.getByRole("searchbox", { name: "Find" })).toHaveValue("the");
  });

  test("a task paused elsewhere moves to Paused, and one deleted elsewhere is gone", async () => {
    const { state } = await open();
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    const [first, ...rest] = sample.running;
    state.list = taskList(rest, [paused(1, first!.title), ...sample.paused]);
    act(() => socket.receive({ type: "tasks.changed" }));
    await waitFor(() => expect(titles("Paused")).toContain("Water the fiddle-leaf"));
    expect(titles("Running")).not.toContain("Water the fiddle-leaf");
    state.list = taskList(rest, []);
    act(() => socket.receive({ type: "tasks.changed" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Paused" })).toBeNull());
  });

  test("it is read again when the window comes back to the front", async () => {
    await open();
    const reads = count("GET /api/v1/tasks");
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await waitFor(() => expect(count("GET /api/v1/tasks")).toBeGreaterThan(reads));
  });
});

test("it shows no missed, discarded or counted wording", async () => {
  await open();
  expect(document.body.textContent).not.toMatch(/missed|discarded|expired|overdue|late|since|streak/i);
});
