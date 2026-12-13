import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockSession, renderApp, sam } from "../../test/server";
import { FakeWebSocket } from "../../test/fakeWebSocket";
import { alex, emptyNow, garage, kitchen, samMember, task, taskList, type Task } from "../../test/tasks";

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

const repeating = task(1, "Mow the lawn", {
  schedule: { kind: "afterCompletion", every: 2, unit: "weeks", firstDue: "2026-12-02" },
});
const oneOff = task(2, "Fix the door", {
  schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: "2026-12-12" } },
});
const url = (stored: Task) => `/api/v1/tasks/${stored.id}`;

type Handlers = NonNullable<Parameters<typeof mockSession>[1]>;
async function open(stored: Task, extra: Handlers = {}, from?: string) {
  server = mockSession(sam, {
    "GET /api/v1/now": () => json(200, emptyNow("2026-12-02")),
    "GET /api/v1/members": () => json(200, [samMember, alex]),
    "GET /api/v1/rooms": () => json(200, [kitchen, garage]),
    "POST /api/v1/schedule/preview": () =>
      json(200, { sentence: "Every 2 weeks.", note: "", nextDates: ["2026-12-16"] }),
    [`GET ${url(stored)}`]: () => json(200, stored),
    ...extra,
  });
  const view = renderApp(
    from
      ? {
          pathname: `/tasks/${stored.id}`,
          state: { from, ...(/^\/tasks\/?(\?|$)/i.test(from) ? { tasks: true } : {}) },
        }
      : `/tasks/${stored.id}`,
  );
  await screen.findByLabelText("Title");
  return { user: userEvent.setup(), ...view };
}
const life = () => screen.getByRole("region", { name: "Pause or delete" });
const pausedSwitch = () => within(life()).getByRole("switch", { name: "Paused" });

describe("the panel", () => {
  test("it is the last, after the history, with the switch, its hint and the delete key", async () => {
    await open(repeating);
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toContain("Pause or delete");
    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    // The mockup's order: What, When, If the day passes, Who and where, Done before, Pause or delete.
    expect(headings.slice(headings.indexOf("What"), headings.indexOf("Pause or delete") + 1)).toEqual([
      "What",
      "When",
      "If the day passes",
      "Who and where",
      "Done before",
      "Pause or delete",
    ]);
    expect(pausedSwitch()).not.toBeChecked();
    expect(pausedSwitch()).toHaveAccessibleDescription(
      /While it is paused, it is off Now and Upcoming and nothing new turns up\. Turn the switch off to pick it up again\./,
    );
    expect(within(life()).getByRole("button", { name: "Delete task" })).toBeVisible();
  });

  test("a one-off task has no switch, only Delete", async () => {
    await open(oneOff);
    expect(within(life()).queryByRole("switch")).toBeNull();
    expect(within(life()).getByRole("button", { name: "Delete task" })).toBeVisible();
  });

  test("a new task has no such panel", async () => {
    server = mockSession(sam, {
      "GET /api/v1/now": () => json(200, emptyNow("2026-12-02")),
      "POST /api/v1/schedule/preview": () => json(200, { sentence: "x", note: "", nextDates: [] }),
    });
    renderApp("/tasks/new");
    await screen.findByLabelText("Title");
    expect(screen.queryByRole("region", { name: "Pause or delete" })).toBeNull();
  });

  test("the switch is decided by the saved task, not by an unsaved change of kind", async () => {
    const { user } = await open(repeating);
    await user.click(screen.getByRole("radio", { name: /One-off/ }));
    expect(pausedSwitch()).toBeVisible();
  });
});

describe("pausing and resuming", () => {
  test("the switch pauses at once, keeps what was typed, sends nothing else, and shows paused", async () => {
    let stored: Task = repeating;
    const { user } = await open(repeating, {
      [`GET ${url(repeating)}`]: () => json(200, stored),
      [`POST ${url(repeating)}/pause`]: () => json(200, (stored = { ...repeating, paused: true })),
    });
    await user.type(screen.getByLabelText("Title"), " now");
    await user.click(pausedSwitch());
    await waitFor(() => expect(count(`POST ${url(repeating)}/pause`)).toBe(1));
    expect(await screen.findByRole("switch", { name: "Paused", checked: true })).toBeVisible();
    expect(screen.getByLabelText("Title")).toHaveValue("Mow the lawn now");
    expect(count(`PUT ${url(repeating)}`)).toBe(0);
    expect(screen.getByRole("heading", { level: 1, name: "Mow the lawn" })).toBeVisible();
  });

  test("pressing the switch twice sends one request", async () => {
    const wait = held(() => json(200, { ...repeating, paused: true }));
    await open(repeating, { [`POST ${url(repeating)}/pause`]: wait.handler });
    pressTwice(pausedSwitch());
    wait.release();
    await screen.findByRole("switch", { name: "Paused", checked: true });
    expect(count(`POST ${url(repeating)}/pause`)).toBe(1);
  });

  test("a paused task shows the switch on and resuming switches it off", async () => {
    const stored = { ...repeating, paused: true };
    let now: Task = stored;
    const { user } = await open(stored, {
      [`GET ${url(stored)}`]: () => json(200, now),
      [`POST ${url(stored)}/resume`]: () => json(200, (now = { ...stored, paused: false })),
    });
    expect(pausedSwitch()).toBeChecked();
    await user.click(pausedSwitch());
    await screen.findByRole("switch", { name: "Paused", checked: false });
    expect(count(`POST ${url(stored)}/resume`)).toBe(1);
  });

  test.each([
    ["task_ended", "It has ended. Give it a later end date to pick it up again."],
    ["too_many_tasks", "The household has as many tasks as it can hold."],
  ])(
    "a resume refused with %s shows the server's note at the switch, and the switch goes back to paused",
    async (code, message) => {
      const stored = { ...repeating, paused: true };
      const { user } = await open(stored, { [`POST ${url(stored)}/resume`]: () => refusal(409, code, message) });
      await user.type(screen.getByLabelText("Title"), "!");
      await user.click(pausedSwitch());
      expect(await screen.findByText(message)).toBeVisible();
      expect(pausedSwitch()).toBeChecked();
      expect(pausedSwitch()).toHaveAccessibleDescription(new RegExp(message.slice(0, 20)));
      expect(screen.getByLabelText("Title")).toHaveValue("Mow the lawn!");
      // the next try clears the note
      await user.click(pausedSwitch());
      await waitFor(() => expect(count(`POST ${url(stored)}/resume`)).toBe(2));
    },
  );

  test("a pause refused because the household has too many paused tasks says so, and the switch goes back off", async () => {
    const { user } = await open(repeating, {
      [`POST ${url(repeating)}/pause`]: () => refusal(409, "too_many_paused_tasks", "Too many paused tasks."),
    });
    await user.click(pausedSwitch());
    expect(await screen.findByText("Too many paused tasks.")).toBeVisible();
    expect(pausedSwitch()).not.toBeChecked();
  });

  test("a pause refused because the task has ended shows the server's note and puts the switch back off", async () => {
    const { user } = await open(repeating, {
      [`POST ${url(repeating)}/pause`]: () => refusal(409, "task_ended", "It has ended."),
    });
    await user.click(pausedSwitch());
    expect(await screen.findByText("It has ended.")).toBeVisible();
    expect(pausedSwitch()).not.toBeChecked();
  });

  test("a read that started before the pause answer and lands after it does not turn the switch back", async () => {
    let stored: Task = repeating;
    let reads = 0;
    const stale = held(() => json(200, repeating));
    const { user } = await open(repeating, {
      [`GET ${url(repeating)}`]: () => (++reads === 2 ? stale.handler() : json(200, stored)),
      [`POST ${url(repeating)}/pause`]: () => {
        stored = { ...repeating, paused: true };
        return json(200, stored);
      },
    });
    await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    act(() => socket.receive({ type: "tasks.changed" }));
    await waitFor(() => expect(reads).toBe(2)); // held: it captured the task before the pause
    await user.click(pausedSwitch());
    await waitFor(() => expect(count(`POST ${url(repeating)}/pause`)).toBe(1));
    await screen.findByRole("switch", { name: "Paused", checked: true });
    stale.release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pausedSwitch()).toBeChecked();
  });

  test("a pause answered late does not overwrite a newer read of another member's resume", async () => {
    let stored: Task = repeating;
    const pauseAnswer = held(() => json(200, { ...repeating, paused: true }));
    const { user } = await open(repeating, {
      [`GET ${url(repeating)}`]: () => json(200, stored),
      [`POST ${url(repeating)}/pause`]: pauseAnswer.handler,
    });
    await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    await user.click(pausedSwitch());
    await waitFor(() => expect(count(`POST ${url(repeating)}/pause`)).toBe(1));
    // Meanwhile another member resumed it: the read that follows sees it running, and lands before our answer.
    stored = { ...repeating, paused: false };
    act(() => socket.receive({ type: "tasks.changed" }));
    await waitFor(() => expect(count(`GET ${url(repeating)}`)).toBe(2));
    pauseAnswer.release();
    await waitFor(() => expect(pausedSwitch()).not.toBeChecked());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pausedSwitch()).not.toBeChecked();
  });

  test.each([
    ["pause", false, true],
    ["resume", true, false],
  ])(
    "a %s answered late, with the read that follows failing, keeps the newer snapshot of what another member did",
    async (action, startsPaused, answerPaused) => {
      const first: Task = { ...repeating, paused: startsPaused };
      let stored: Task = first;
      let failing = false;
      const answer = held(() => json(200, { ...first, paused: answerPaused }));
      const { user } = await open(first, {
        [`GET ${url(first)}`]: () => (failing ? refusal(503, "unavailable", "Try later.") : json(200, stored)),
        [`POST ${url(first)}/${action}`]: answer.handler,
      });
      await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
      const socket = FakeWebSocket.all[0]!;
      act(() => socket.open());
      await user.click(pausedSwitch());
      await waitFor(() => expect(count(`POST ${url(first)}/${action}`)).toBe(1));
      // Another member undid it meanwhile: the live read lands with that, before our answer does.
      stored = { ...first, paused: startsPaused };
      act(() => socket.receive({ type: "tasks.changed" }));
      await waitFor(() => expect(count(`GET ${url(first)}`)).toBe(2));
      failing = true;
      answer.release();
      await waitFor(() => expect(pausedSwitch()).not.toBeDisabled());
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (startsPaused) expect(pausedSwitch()).toBeChecked();
      else expect(pausedSwitch()).not.toBeChecked();
    },
  );

  test("a pause or resume made elsewhere shows in the open editor without losing typed text", async () => {
    let stored: Task = repeating;
    const { user } = await open(repeating, { [`GET ${url(repeating)}`]: () => json(200, stored) });
    await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    await user.type(screen.getByLabelText("Title"), " typed");
    stored = { ...repeating, paused: true };
    act(() => socket.receive({ type: "tasks.changed" }));
    await screen.findByRole("switch", { name: "Paused", checked: true });
    expect(screen.getByLabelText("Title")).toHaveValue("Mow the lawn typed");
    stored = { ...repeating, paused: false };
    act(() => socket.receive({ type: "tasks.changed" }));
    await screen.findByRole("switch", { name: "Paused", checked: false });
    expect(screen.getByLabelText("Title")).toHaveValue("Mow the lawn typed");
  });
});

describe("deleting", () => {
  test("the dialog names the task and suggests pausing; Keep it closes it and sends nothing", async () => {
    const { user } = await open(repeating);
    await user.click(within(life()).getByRole("button", { name: "Delete task" }));
    const dialog = screen.getByRole("dialog", { name: "Delete this task?" });
    expect(within(dialog).getByText("Mow the lawn")).toBeVisible();
    expect(dialog).toHaveTextContent(
      "leaves every list for good. This cannot be undone. If you only need a break from it, pause it instead.",
    );
    expect(within(dialog).getByRole("button", { name: "Keep it" })).toHaveFocus();
    await user.click(within(dialog).getByRole("button", { name: "Keep it" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(count(`DELETE ${url(repeating)}`)).toBe(0);
  });

  test("a task that is already paused is not told to pause it", async () => {
    const stored = { ...repeating, paused: true };
    const { user } = await open(stored);
    await user.click(within(life()).getByRole("button", { name: "Delete task" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("leaves every list for good. This cannot be undone.");
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/pause/i);
  });

  test("a one-off task's dialog does not suggest pausing", async () => {
    const { user } = await open(oneOff);
    await user.click(within(life()).getByRole("button", { name: "Delete task" }));
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/pause/i);
  });

  test("Delete task deletes once, even pressed twice, and the editor returns to Now when opened from nowhere", async () => {
    const wait = held(() => new Response(null, { status: 204 }));
    const { user } = await open(repeating, { [`DELETE ${url(repeating)}`]: wait.handler });
    await user.click(within(life()).getByRole("button", { name: "Delete task" }));
    const confirm = within(screen.getByRole("dialog")).getByRole("button", { name: "Delete task" });
    pressTwice(confirm);
    wait.release();
    expect(await screen.findByRole("heading", { level: 1, name: "Now" })).toBeVisible();
    expect(count(`DELETE ${url(repeating)}`)).toBe(1);
  });

  test("an editor opened from All tasks returns to All tasks after a delete, a cancel and a save", async () => {
    const list = () => json(200, taskList([]));
    const del = { [`DELETE ${url(repeating)}`]: () => new Response(null, { status: 204 }), "GET /api/v1/tasks": list };
    const first = await open(repeating, del, "/tasks");
    await first.user.click(within(life()).getByRole("button", { name: "Delete task" }));
    await first.user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete task" }));
    expect(await screen.findByRole("heading", { level: 1, name: "All tasks" })).toBeVisible();
    first.unmount();
    server.restore();

    const second = await open(repeating, { "GET /api/v1/tasks": list }, "/tasks");
    expect(screen.getByRole("link", { name: "Cancel" })).toHaveAttribute("href", "/tasks");
    await second.user.click(screen.getByRole("link", { name: "Cancel" }));
    expect(await screen.findByRole("heading", { level: 1, name: "All tasks" })).toBeVisible();
    second.unmount();
    server.restore();

    // A save for a later day stays here too: that is where the task shows.
    const third = await open(
      repeating,
      {
        [`PUT ${url(repeating)}`]: () => json(200, { ...repeating, shows_on_now_from: "2026-12-09" }),
        "GET /api/v1/tasks": list,
      },
      "/tasks",
    );
    await third.user.click(screen.getByRole("button", { name: "Save task" }));
    expect(await screen.findByRole("heading", { level: 1, name: "All tasks" })).toBeVisible();
    expect(screen.queryByText(/It will show on Now/)).toBeNull();
  });

  test("an editor opened from a searched, sorted All tasks returns to that address after a delete, a cancel and a save", async () => {
    const at = "/tasks?q=mow&sort=az";
    const list = () => json(200, taskList([]));
    const del = { [`DELETE ${url(repeating)}`]: () => new Response(null, { status: 204 }), "GET /api/v1/tasks": list };
    const first = await open(repeating, del, at);
    await first.user.click(within(life()).getByRole("button", { name: "Delete task" }));
    await first.user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete task" }));
    expect(await screen.findByRole("heading", { level: 1, name: "All tasks" })).toBeVisible();
    expect(first.location()).toBe(at);
    first.unmount();
    server.restore();

    const second = await open(repeating, { "GET /api/v1/tasks": list }, at);
    expect(screen.getByRole("link", { name: "Cancel" })).toHaveAttribute("href", at);
    await second.user.click(screen.getByRole("link", { name: "Cancel" }));
    expect(await screen.findByRole("heading", { level: 1, name: "All tasks" })).toBeVisible();
    expect(second.location()).toBe(at);
    second.unmount();
    server.restore();

    const third = await open(
      repeating,
      {
        [`PUT ${url(repeating)}`]: () => json(200, { ...repeating, shows_on_now_from: "2026-12-09" }),
        "GET /api/v1/tasks": list,
      },
      at,
    );
    await third.user.click(screen.getByRole("button", { name: "Save task" }));
    expect(await screen.findByRole("heading", { level: 1, name: "All tasks" })).toBeVisible();
    expect(third.location()).toBe(at);
  });

  test("a live read that says the task is gone before the delete has answered still returns to the list it was opened from", async () => {
    const at = "/tasks?q=mow&sort=az";
    let deleted = false;
    const wait = held(() => new Response(null, { status: 204 }));
    const { user } = await open(
      repeating,
      {
        [`DELETE ${url(repeating)}`]: async () => {
          deleted = true;
          return wait.handler();
        },
        [`GET ${url(repeating)}`]: () =>
          deleted ? refusal(404, "task_not_found", "No such task.") : json(200, repeating),
        "GET /api/v1/tasks": () => json(200, taskList([])),
      },
      at,
    );
    await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    await user.click(within(life()).getByRole("button", { name: "Delete task" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete task" }));
    await waitFor(() => expect(deleted).toBe(true));
    // The server publishes the change before it answers the delete: the read it brings on finds nothing.
    const reads = count(`GET ${url(repeating)}`);
    act(() => socket.receive({ type: "tasks.changed" }));
    await waitFor(() => expect(count(`GET ${url(repeating)}`)).toBe(reads + 1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("This task isn't here any more.")).toBeNull();
    expect(screen.getByRole("dialog")).toBeVisible();
    wait.release();
    expect(await screen.findByRole("heading", { level: 1, name: "All tasks" })).toBeVisible();
    expect(screen.queryByText("This task isn't here any more.")).toBeNull();
  });

  test("a task already deleted elsewhere is as good as deleted", async () => {
    const { user } = await open(repeating, { [`DELETE ${url(repeating)}`]: () => refusal(404, "task_not_found") });
    await user.click(within(life()).getByRole("button", { name: "Delete task" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete task" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Now" })).toBeVisible();
  });

  test("a failed delete keeps the dialog open with a plain note", async () => {
    const { user } = await open(repeating, { [`DELETE ${url(repeating)}`]: () => refusal(500, "internal", "Broke.") });
    await user.click(within(life()).getByRole("button", { name: "Delete task" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete task" }));
    expect(
      await within(screen.getByRole("dialog")).findByText("That did not work. Try again in a moment."),
    ).toBeVisible();
  });

  test("a task deleted elsewhere shows that it isn't here any more", async () => {
    let gone = false;
    await open(repeating, {
      [`GET ${url(repeating)}`]: () => (gone ? refusal(404, "task_not_found", "No such task.") : json(200, repeating)),
    });
    await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    gone = true;
    act(() => socket.receive({ type: "tasks.changed" }));
    expect(await screen.findByText("This task isn't here any more.")).toBeVisible();
  });
});
