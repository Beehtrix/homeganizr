import { calmTimeZone } from "./tasks";
import { createMember, expect, newBrowserContext, test } from "./support";
import {
  addDays,
  answerOf,
  clock,
  computer,
  createRoom,
  createTask,
  editor,
  householdToday,
  now,
  observeLive,
  openNow,
  phone,
  signedIn,
  signInAs,
  titles,
  undoMs,
} from "./tasks";

type Lists = { due_today: { task_id: string; occurrence_id: string; title: string }[]; any_time: { title: string }[] };

for (const viewport of [phone, computer]) {
  signedIn.describe(`tasks arrive live at ${viewport.width}px`, () => {
    signedIn.use({ viewport });

    signedIn(
      "every change made in one window arrives in a second window of the household without a reload",
      async ({ page, context, browser, member }) => {
        const kitchen = await createRoom(context.request, "Kitchen");
        const other = await newBrowserContext(browser, { viewport });
        try {
          const peer = await other.newPage();
          // the receiving window is subscribed before anything is changed in the other
          const live = observeLive(peer);
          // signing in leaves the sign-in screen for Now within the same document: its socket is the one that counts
          await signInAs(peer, member);
          await expect(now.section(peer, "Today")).toBeVisible();
          await live.connected();
          const document = await peer.evaluate(() => performance.timeOrigin);

          // the acting window's own 6 seconds stand still, so that every Undo below is offered for as long as it takes
          await clock.install(page);
          await page.goto("/tasks/new");
          await editor.title(page).fill("Polish the taps");
          await editor.room(page).selectOption({ label: "Kitchen" });
          await editor.add(page).click();
          await expect(page).toHaveURL(/\/now$/);
          await expect(now.row(page, "Polish the taps")).toBeVisible();
          await clock.freeze(page);
          await expect(now.row(peer, "Polish the taps")).toContainText("Kitchen");
          await live.received("tasks.changed", 1);

          // a room renamed shows on the task of the other window's Now
          const renamed = await context.request.patch(`/api/v1/rooms/${kitchen.id}`, { data: { name: "Scullery" } });
          expect(renamed.status()).toBe(200);
          await expect(now.row(peer, "Polish the taps")).toContainText("Scullery");
          await expect(now.row(peer, "Polish the taps")).not.toContainText("Kitchen");

          // completed here: it leaves there at once (no row stays over there), and comes back with Undo, still offered here
          await now.check(page, "Polish the taps").click();
          await expect(now.undoDone(page, "Polish the taps")).toBeVisible();
          await expect(now.row(peer, "Polish the taps")).toHaveCount(0);
          const undone = answerOf(page, "undo");
          await now.undoDone(page, "Polish the taps").click();
          expect((await undone).status()).toBe(204);
          await expect(now.row(peer, "Polish the taps")).toHaveCount(1);

          // discarded here: gone there; nothing is said there about it
          await now.discard(page, "Polish the taps").click();
          await expect(now.undoDiscard(page, "Polish the taps")).toBeVisible();
          await expect(now.row(peer, "Polish the taps")).toHaveCount(0);
          await expect(peer.getByRole("main")).not.toContainText(/discard(ed)?\b/i);
          const undoneAgain = answerOf(page, "undo");
          await now.undoDiscard(page, "Polish the taps").click();
          expect((await undoneAgain).status()).toBe(204);
          await expect(now.row(peer, "Polish the taps")).toHaveCount(1);
          await clock.advance(page, undoMs / 2);

          // edited here, keeping its room: it moves there, without a reload, and keeps its room
          const lists = (await (await context.request.get("/api/v1/now")).json()) as Lists;
          const taskId = lists.due_today[0].task_id;
          const edit = await context.request.put(`/api/v1/tasks/${taskId}`, {
            data: {
              title: "Polish the taps and sink",
              schedule: { kind: "oneOff", when: { mode: "noDate" } },
              room_id: kitchen.id,
            },
          });
          expect(edit.status()).toBe(200);
          await expect(titles(peer, "Any time")).toHaveText(["Polish the taps and sink"]);
          await expect(now.section(peer, "Today")).toContainText("Nothing planned for today");
          await expect(now.row(peer, "Polish the taps and sink")).toContainText("Scullery");

          // the room removed: the same row there loses its room at once, and House there shows it gone
          const removed = await context.request.delete(`/api/v1/rooms/${kitchen.id}`);
          expect(removed.status()).toBe(204);
          await expect(now.row(peer, "Polish the taps and sink")).not.toContainText("Scullery");
          await expect(now.row(peer, "Polish the taps and sink")).toHaveCount(1);

          await peer.getByRole("link", { name: "House", exact: true }).first().click();
          await expect(peer.getByRole("heading", { level: 1, name: "House" })).toBeVisible();
          await expect(peer.getByText("No rooms yet")).toBeVisible();
          await createRoom(context.request, "Attic");
          await expect(peer.getByRole("button", { name: "Move Attic", exact: true })).toBeVisible();

          // it was one document the whole time: nothing reloaded
          expect(await peer.evaluate(() => performance.timeOrigin)).toBe(document);
        } finally {
          await other.close();
        }
      },
    );

    signedIn(
      "what is typed in an open editor is not replaced by a change made elsewhere",
      async ({ page, context }) => {
        const task = await createTask(context.request, { title: "Wash the windows" });
        const live = observeLive(page);
        await page.goto(`/tasks/${task.id}`);
        await expect(editor.title(page)).toHaveValue("Wash the windows");
        await live.connected();
        await editor.title(page).fill("Wash the windows, all of them");

        // the editor reads the task and Now again when the change arrives: wait for both reads to be answered
        const taskRead = page.waitForResponse(
          (response) =>
            response.request().method() === "GET" && new URL(response.url()).pathname === `/api/v1/tasks/${task.id}`,
        );
        const nowRead = page.waitForResponse(
          (response) => response.request().method() === "GET" && new URL(response.url()).pathname === "/api/v1/now",
        );
        const response = await context.request.put(`/api/v1/tasks/${task.id}`, {
          data: { title: "Changed elsewhere", schedule: { kind: "oneOff", when: { mode: "noDate" } } },
        });
        expect(response.status()).toBe(200);
        await live.received("tasks.changed", 1);
        expect((await taskRead).status()).toBe(200);
        expect((await nowRead).status()).toBe(200);
        await expect(page.getByRole("heading", { level: 1 })).toHaveText("Changed elsewhere");
        // the typed text stands, after the new reading has been drawn
        await expect(editor.title(page)).toHaveValue("Wash the windows, all of them");
        await editor.save(page).click();
        await expect(page).toHaveURL(/\/now$/);
        // the draft carried its own day (today): the save is the last one, so the task is on Today under its typed title
        await expect(titles(page, "Today")).toHaveText(["Wash the windows, all of them"]);
      },
    );

    signedIn(
      "an action on something that changed meanwhile is refused by the server, and the screen quietly shows what is true",
      async ({ page, context }) => {
        await createTask(context.request, { title: "Race the clock" });
        // The window does not hear that the task was completed elsewhere: its live notifications are held back.
        let held = 0;
        await page.routeWebSocket("**/api/v1/live", (client) => {
          const server = client.connectToServer();
          client.onMessage((frame) => server.send(frame));
          server.onMessage((frame) => {
            if ((JSON.parse(frame.toString()) as { type: string }).type === "tasks.changed") held += 1;
            else client.send(frame);
          });
        });
        const live = observeLive(page);
        await openNow(page);
        await live.connected();
        await expect(now.row(page, "Race the clock")).toBeVisible();
        const lists = (await (await context.request.get("/api/v1/now")).json()) as Lists;
        const done = await context.request.post(`/api/v1/occurrences/${lists.due_today[0].occurrence_id}/complete`);
        expect(done.status()).toBe(200);
        // the server told the window (the frame was caught on its way), and the window has not heard: the row is still shown
        await expect.poll(() => held).toBe(1);
        await expect(now.row(page, "Race the clock")).toBeVisible();

        // the refusal makes the window read Now again: that read is the one that is waited for
        const refused = answerOf(page, "discard");
        const read = page.waitForResponse(
          (response) => response.request().method() === "GET" && new URL(response.url()).pathname === "/api/v1/now",
        );
        await now.discard(page, "Race the clock").click();
        expect((await refused).status()).toBe(409);
        const fresh = await read;
        expect(fresh.status()).toBe(200);
        expect(((await fresh.json()) as Lists).due_today).toEqual([]);
        await expect(now.row(page, "Race the clock")).toHaveCount(0);
        await expect(now.section(page, "Today")).toContainText("Nothing planned for today");
        // nothing is said about it: no note, no announcement left behind
        await expect(page.getByRole("main")).not.toContainText(/did not work|too late|just changed|Race the clock/);
        await expect(page.locator("[role=status] p")).toHaveCount(0);
      },
    );
  });
}

test("a second household sees nothing of the first: not its tasks, not its changes, not by their ids", async ({
  page,
  context,
  browser,
}) => {
  const first = await createMember(context.request, { name: "Ann", timeZone: calmTimeZone() });
  const room = await createRoom(context.request, "Private room");
  const task = await createTask(context.request, { title: "Ann's own job", roomId: room.id });
  const today = await householdToday(context.request);
  const later = await createTask(context.request, {
    title: "Ann's deadline job",
    when: { mode: "deadline", date: addDays(today, 7) },
  });

  const otherContext = await newBrowserContext(browser, { viewport: computer });
  try {
    const other = await otherContext.newPage();
    const annLive = observeLive(page);
    const benLive = observeLive(other);
    await createMember(otherContext.request, { name: "Ben", timeZone: calmTimeZone() });
    await openNow(other);
    await openNow(page);
    await annLive.connected();
    await benLive.connected();
    await expect(now.row(page, "Ann's own job")).toHaveCount(1);
    await expect(other.getByRole("main")).not.toContainText("Ann");
    await expect(now.section(other, "Today")).toContainText("Nothing planned for today");

    // Ann's changes reach Ann's window, and none of them reaches Ben's socket
    await createTask(context.request, { title: "Ann adds another" });
    await annLive.received("tasks.changed", 1);
    await expect(now.row(page, "Ann adds another")).toHaveCount(1);
    const occurrence = ((await (await context.request.get("/api/v1/now")).json()) as Lists).due_today[0];
    const completed = await context.request.post(`/api/v1/occurrences/${occurrence.occurrence_id}/complete`);
    expect(completed.status()).toBe(200);
    await annLive.received("tasks.changed", 2);

    // Ben's own change is the point of synchronisation: when his frame has come, any frame of Ann's meant for him has too
    await createTask(otherContext.request, { title: "Ben's own job" });
    await benLive.received("tasks.changed", 1);
    await expect(now.row(other, "Ben's own job")).toHaveCount(1);
    expect(benLive.count("tasks.changed")).toBe(1);
    expect(benLive.types().filter((type) => type !== "hello" && type !== "tasks.changed")).toEqual([]);
    await expect(other.getByRole("main")).not.toContainText("Ann");
    await expect(now.row(page, "Ben's own job")).toHaveCount(0);

    // by id: nothing is read, edited, completed, discarded or undone across households
    const reads = await otherContext.request.get(`/api/v1/tasks/${task.id}`);
    expect(reads.status()).toBe(404);
    const edits = await otherContext.request.put(`/api/v1/tasks/${later.id}`, {
      data: { title: "Hijacked", schedule: { kind: "oneOff", when: { mode: "noDate" } } },
    });
    expect(edits.status()).toBe(404);
    for (const action of ["complete", "discard", "undo"]) {
      const refused = await otherContext.request.post(`/api/v1/occurrences/${occurrence.occurrence_id}/${action}`);
      expect(refused.status(), action).toBe(404);
    }
    // and another household's room or member cannot be attached to a task
    const stolen = await otherContext.request.post("/api/v1/tasks", {
      data: { title: "Cross", schedule: { kind: "oneOff", when: { mode: "noDate" } }, room_id: room.id },
    });
    expect(stolen.status()).toBe(422);
    const assigned = await otherContext.request.post("/api/v1/tasks", {
      data: { title: "Cross", schedule: { kind: "oneOff", when: { mode: "noDate" } }, assignee_id: first.id },
    });
    expect(assigned.status()).toBe(422);
  } finally {
    await otherContext.close();
  }
});
