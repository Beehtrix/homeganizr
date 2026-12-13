import type { Route } from "@playwright/test";
import { expect } from "./support";
import {
  answerOf,
  answerOfSave,
  clock,
  computer,
  createTask,
  editor,
  now,
  openNow,
  phone,
  reload,
  settled,
  signedIn,
  writes,
} from "./tasks";

/**
 * One press, one request (the architecture's rule for the frontend's data): a real double click on a key, the second
 * click arriving before the screen has been drawn again, sends one request. Each spec waits for the answer to that
 * request, and then for a request of its own made after it, before counting: nothing is slept.
 */

/** Holds the answer to every request matching `pattern` until `release()`, and says when the first has been caught. */
async function holdRequests(page: import("@playwright/test").Page, pattern: string, method: string) {
  let release: () => void = () => undefined;
  const open = new Promise<void>((resolve) => (release = resolve));
  let caught: () => void = () => undefined;
  const first = new Promise<void>((resolve) => (caught = resolve));
  const held: Route[] = [];
  await page.route(pattern, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    held.push(route);
    caught();
    await open;
    await route.continue();
  });
  return { caught: first, release: () => release(), held: () => held.length };
}

for (const viewport of [phone, computer]) {
  signedIn.describe(`one press, one request at ${viewport.width}px`, () => {
    signedIn.use({ viewport });

    signedIn("a double click on the 24-hour key saves the time format once", async ({ page }) => {
      await page.goto("/house");
      const panel = page.getByRole("region", { name: "Time format" });
      const radio = panel.getByRole("radio", { name: /^24-hour/ });
      const key = panel.locator("label").filter({ has: page.getByRole("radio", { name: /^24-hour/ }) });
      await expect(key).toBeVisible();
      const hold = await holdRequests(page, "**/api/v1/me", "PATCH");
      const sent = writes(page);
      await key.dblclick();
      await hold.caught;
      await expect(radio).toHaveAttribute("aria-disabled", "true");
      expect(await settled(page)).toBe(200);
      expect(hold.held()).toBe(1);
      const saved = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/api/v1/me" && response.request().method() === "PATCH",
      );
      hold.release();
      expect((await saved).status()).toBe(200);
      await expect(radio).toBeChecked();
      expect(sent.calls).toEqual(["PATCH /api/v1/me"]);
    });

    signedIn("a double click on the check completes once", async ({ page, context }) => {
      await createTask(context.request, { title: "Papa check" });
      await createTask(context.request, { title: "Quebec companion" });
      await openNow(page);
      const sent = writes(page);
      const answer = answerOf(page, "complete");
      await now.check(page, "Papa check").dblclick();
      expect((await answer).status()).toBe(200);
      await expect(now.undoDone(page, "Papa check")).toBeVisible();
      expect(await settled(page)).toBe(200);
      expect(sent.calls).toEqual(["POST /api/v1/occurrences/:id/complete"]);
    });

    signedIn(
      "a double click on Discard discards once and leaves the task discarded, with its Undo key still offered",
      async ({ page, context }) => {
        await createTask(context.request, { title: "Romeo discard" });
        await openNow(page);
        const sent = writes(page);
        const answer = answerOf(page, "discard");
        await now.discard(page, "Romeo discard").dblclick();
        expect((await answer).status()).toBe(200);
        // The Undo key takes the Discard key's place under the pointer: the second click must not land on it.
        await expect(now.undoDiscard(page, "Romeo discard")).toBeVisible();
        expect(await settled(page)).toBe(200);
        expect(sent.calls).toEqual(["POST /api/v1/occurrences/:id/discard"]);
        expect((await (await page.request.get("/api/v1/now")).json()).due_today).toHaveLength(0);
      },
    );

    signedIn("a double click on Undo after a completion undoes once", async ({ page, context }) => {
      await createTask(context.request, { title: "Tango undo" });
      await clock.install(page);
      await openNow(page);
      await clock.freeze(page);
      await now.check(page, "Tango undo").click();
      await expect(now.undoDone(page, "Tango undo")).toBeVisible();
      const sent = writes(page);
      const answer = answerOf(page, "undo");
      await now.undoDone(page, "Tango undo").dblclick();
      expect((await answer).status()).toBe(204);
      await expect(now.discard(page, "Tango undo")).toBeVisible();
      expect(await settled(page)).toBe(200);
      expect(sent.calls).toEqual(["POST /api/v1/occurrences/:id/undo"]);
      await reload(page);
      await expect(now.row(page, "Tango undo")).toHaveCount(1);
    });

    signedIn("a double click on Undo after a discard undoes once", async ({ page, context }) => {
      await createTask(context.request, { title: "Uniform undo" });
      await clock.install(page);
      await openNow(page);
      await clock.freeze(page);
      await now.discard(page, "Uniform undo").click();
      await expect(now.undoDiscard(page, "Uniform undo")).toBeVisible();
      const sent = writes(page);
      const answer = answerOf(page, "undo");
      await now.undoDiscard(page, "Uniform undo").dblclick();
      expect((await answer).status()).toBe(204);
      await expect(now.row(page, "Uniform undo")).toHaveCount(1);
      expect(await settled(page)).toBe(200);
      expect(sent.calls).toEqual(["POST /api/v1/occurrences/:id/undo"]);
    });

    signedIn("a double click on the save key of a new task and of an edit sends one save each", async ({ page }) => {
      // The save is held until both clicks have been delivered: the first answer cannot change the screen under the second.
      await page.goto("/tasks/new");
      await editor.title(page).fill("Victor new");
      const sent = writes(page);
      const holdCreate = await holdRequests(page, "**/api/v1/tasks", "POST");
      await editor.add(page).dblclick();
      await holdCreate.caught;
      expect(holdCreate.held()).toBe(1);
      const created = answerOfSave(page, "POST");
      holdCreate.release();
      expect((await created).status()).toBe(201);
      await expect(page).toHaveURL(/\/now$/);
      await expect(now.row(page, "Victor new")).toHaveCount(1);
      expect(await settled(page)).toBe(200);
      expect(sent.calls).toEqual(["POST /api/v1/tasks"]);

      await now.title(page, "Victor new").click();
      await editor.title(page).fill("Victor new edited");
      sent.clear();
      const holdSave = await holdRequests(page, "**/api/v1/tasks/*", "PUT");
      await editor.save(page).dblclick();
      await holdSave.caught;
      expect(holdSave.held()).toBe(1);
      const saved = answerOfSave(page, "PUT");
      holdSave.release();
      expect((await saved).status()).toBe(200);
      await expect(page).toHaveURL(/\/now$/);
      await expect(now.row(page, "Victor new edited")).toHaveCount(1);
      expect(await settled(page)).toBe(200);
      expect(sent.calls).toEqual(["PUT /api/v1/tasks/:id"]);
    });

    signedIn(
      "Enter pressed twice in a field of the editor sends one save, and both presses reach the field",
      async ({ page, context }) => {
        const task = await createTask(context.request, { title: "Yankee enter" });
        await page.goto(`/tasks/${task.id}`);
        await expect(editor.title(page)).toHaveValue("Yankee enter");
        await editor.title(page).fill("Yankee enter edited");
        await expect(editor.title(page)).toBeFocused();
        const titleId = await editor.title(page).getAttribute("id");
        // every Enter that reaches the page is recorded with its target, so that a press lost on the way, or sent elsewhere, cannot pass for one ignored
        await page.evaluate(() => {
          const log: string[] = [];
          (window as unknown as { enters: string[] }).enters = log;
          document.addEventListener(
            "keydown",
            (event) => event.key === "Enter" && log.push((event.target as HTMLElement).id),
            true,
          );
        });
        const hold = await holdRequests(page, "**/api/v1/tasks/*", "PUT");
        const sent = writes(page);
        await page.keyboard.press("Enter");
        await hold.caught;
        await page.keyboard.press("Enter");
        await expect
          .poll(() => page.evaluate(() => (window as unknown as { enters: string[] }).enters))
          .toEqual([titleId, titleId]);
        expect(await settled(page)).toBe(200);
        expect(sent.calls).toEqual(["PUT /api/v1/tasks/:id"]);
        expect(hold.held()).toBe(1);
        const saved = answerOfSave(page, "PUT");
        hold.release();
        expect((await saved).status()).toBe(200);
        await expect(page).toHaveURL(/\/now$/);
        await expect(now.row(page, "Yankee enter edited")).toHaveCount(1);
        expect(sent.calls).toEqual(["PUT /api/v1/tasks/:id"]);
      },
    );

    signedIn("a key still busy with an earlier request does nothing when pressed", async ({ page, context }) => {
      await createTask(context.request, { title: "Whiskey busy" });
      await clock.install(page);
      await openNow(page);
      await clock.freeze(page);
      const hold = await holdRequests(page, "**/api/v1/occurrences/*/complete", "POST");
      const sent = writes(page);
      await now.check(page, "Whiskey busy").click();
      await hold.caught;
      // Undo is pressed while the completion is still on its way: the row is back at once, and busy until it is answered
      await now.undoDone(page, "Whiskey busy").click();
      await expect(now.discard(page, "Whiskey busy")).toHaveAttribute("aria-disabled", "true");
      // A press on the busy Discard key (forced: a busy key is still pressable, and must do nothing). The click is recorded
      // with its target, so that a press that landed elsewhere cannot pass for one the key ignored.
      await page.evaluate(() => {
        const log: string[] = [];
        (window as unknown as { clicks: string[] }).clicks = log;
        document.addEventListener(
          "click",
          (event) => log.push((event.target as HTMLElement).closest("button")?.getAttribute("aria-label") ?? ""),
          true,
        );
      });
      await now.discard(page, "Whiskey busy").click({ force: true });
      expect(await page.evaluate(() => (window as unknown as { clicks: string[] }).clicks)).toEqual([
        "Discard: Whiskey busy",
      ]);
      await expect(now.discard(page, "Whiskey busy")).toBeVisible();
      expect(await settled(page)).toBe(200);
      expect(sent.calls).toEqual(["POST /api/v1/occurrences/:id/complete"]);
      const undone = answerOf(page, "undo");
      hold.release();
      expect((await undone).status()).toBe(204);
      await expect(now.discard(page, "Whiskey busy")).not.toHaveAttribute("aria-disabled", "true");
      expect(await settled(page)).toBe(200);
      expect(sent.calls).toEqual(["POST /api/v1/occurrences/:id/complete", "POST /api/v1/occurrences/:id/undo"]);
      await expect(now.row(page, "Whiskey busy")).toHaveCount(1);
    });
  });
}
