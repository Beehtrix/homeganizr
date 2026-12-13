import { invite, join, waitForInviteMail } from "./invites";
import { chooseLanguageAndSave, expect, newBrowserContext, uniqueEmail, words } from "./support";
import {
  act,
  computer,
  createRepeating,
  createTask,
  editor,
  householdToday,
  observeLive,
  phone,
  signedIn,
  undoOccurrence,
} from "./tasks";

/** "Done before" in the editor of an existing task: the three most recent completions, who did them, and what never shows. */

const rows = (page: import("@playwright/test").Page) => editor.doneBefore(page).getByRole("listitem");

for (const viewport of [phone, computer]) {
  signedIn.describe(`Done before at ${viewport.width}px`, () => {
    signedIn.use({ viewport });

    signedIn("a new task has no Done before panel, a task never done says so plainly", async ({ page, context }) => {
      await page.goto("/tasks/new");
      await expect(editor.title(page)).toBeVisible();
      await expect(page.getByRole("heading", { name: "Done before" })).toHaveCount(0);

      const task = await createRepeating(context.request, { title: "Never done yet", every: 1, unit: "weeks" });
      await page.goto(`/tasks/${task.id}`);
      await expect(editor.doneBefore(page)).toBeVisible();
      await expect(editor.doneBefore(page)).toContainText("Nobody has done this one yet.");
      await expect(rows(page)).toHaveCount(0);
    });

    signedIn(
      "after four completions it lists the newest three with the day and who; Undo removes the row, live, without resetting what was typed",
      async ({ page, context, member }) => {
        const today = await householdToday(context.request);
        const task = await createRepeating(context.request, { title: "Wipe the counters", every: 1, unit: "days" });
        const done: string[] = [];
        for (let time = 0; time < 4; time++) done.push(await act(context.request, task.id, "complete"));

        const live = observeLive(page);
        await page.goto(`/tasks/${task.id}`);
        await expect(editor.doneBefore(page)).toBeVisible();
        // four were completed, three are shown
        await expect(rows(page)).toHaveCount(3);
        for (const row of await rows(page).all()) {
          await expect(row.locator(`time[datetime="${today}"]`)).toBeVisible();
          await expect(row).toContainText(member.name);
        }

        // The editor stays open and the member has typed something: an undo elsewhere changes the panel only.
        await live.connected();
        await editor.title(page).fill("Wipe the counters twice");
        await editor.notes(page).fill("Typed while it was open");
        // the newest goes, the oldest of the four takes its place: still three
        // Three rows before and three after, so the count alone cannot tell the old panel from the new: the answer to the reload says it.
        const reloaded = page.waitForResponse(
          (response) =>
            response.request().method() === "GET" && new URL(response.url()).pathname === `/api/v1/tasks/${task.id}`,
        );
        await undoOccurrence(context.request, done[3]);
        await expect.poll(() => live.count("tasks.changed")).toBeGreaterThan(0);
        expect(((await (await reloaded).json()) as { done_before: unknown[] }).done_before).toHaveLength(3);
        await expect(rows(page)).toHaveCount(3);
        // the next undo leaves two
        await undoOccurrence(context.request, done[2]);
        await expect(rows(page)).toHaveCount(2);
        await expect(editor.title(page)).toHaveValue("Wipe the counters twice");
        await expect(editor.notes(page)).toHaveValue("Typed while it was open");
      },
    );

    signedIn("undoing the only completion empties the panel to its plain line", async ({ page, context }) => {
      const task = await createRepeating(context.request, { title: "Water the ferns", every: 1, unit: "weeks" });
      const occurrence = await act(context.request, task.id, "complete");
      const live = observeLive(page);
      await page.goto(`/tasks/${task.id}`);
      await expect(rows(page)).toHaveCount(1);
      await live.connected();
      await editor.title(page).fill("Water the ferns daily");
      await undoOccurrence(context.request, occurrence);
      await expect(rows(page)).toHaveCount(0);
      await expect(editor.doneBefore(page)).toContainText("Nobody has done this one yet.");
      await expect(editor.title(page)).toHaveValue("Water the ferns daily");
      await page.reload();
      await expect(editor.doneBefore(page)).toContainText("Nobody has done this one yet.");
    });

    signedIn("a discarded occurrence never shows in Done before", async ({ page, context }) => {
      const task = await createRepeating(context.request, { title: "Dust the shelves", every: 1, unit: "days" });
      await act(context.request, task.id, "complete");
      await act(context.request, task.id, "discard");
      await page.goto(`/tasks/${task.id}`);
      await expect(rows(page)).toHaveCount(1);
      // the panel itself (the miss policy choice elsewhere on the form has its own word for it)
      const text = (await editor.doneBefore(page).innerText()).toLowerCase();
      for (const word of ["discard", "missed", "expired", "superseded", "streak"])
        expect(text, word).not.toContain(word);

      // a task only ever discarded has no history at all
      const other = await createRepeating(context.request, { title: "Sweep the porch", every: 1, unit: "days" });
      await act(context.request, other.id, "discard");
      await page.goto(`/tasks/${other.id}`);
      await expect(editor.doneBefore(page)).toContainText("Nobody has done this one yet.");
    });

    signedIn("a completion by a removed member reads Former member", async ({ page, context, browser }) => {
      const task = await createRepeating(context.request, { title: "Take out compost", every: 1, unit: "days" });
      const email = uniqueEmail("former");
      await invite(context.request, "Alex", email);
      const mail = await waitForInviteMail(email);
      const second = await newBrowserContext(browser, { viewport });
      try {
        const peer = await second.newPage();
        await join(peer, mail.link!);
        await act(second.request, task.id, "complete");
        await page.goto(`/tasks/${task.id}`);
        await expect(rows(page)).toHaveCount(1);
        await expect(rows(page).first()).toContainText("Alex");

        const members = (await (await context.request.get("/api/v1/members")).json()) as
          { members?: { id: string; name: string }[] } | { id: string; name: string }[];
        const list = Array.isArray(members) ? members : (members.members ?? []);
        const alex = list.find((one) => one.name === "Alex")!;
        const removed = await context.request.delete(`/api/v1/members/${alex.id}`);
        expect(removed.status()).toBe(204);
        await expect(rows(page).first()).toContainText("Former member");
        await expect(rows(page).first()).not.toContainText("Alex");
        await page.reload();
        await expect(rows(page).first()).toContainText("Former member");
      } finally {
        await second.close();
      }
    });
  });
}

for (const [code, name] of [
  ["fr", "Français"],
  ["es", "Español"],
] as const) {
  signedIn(`Done before is translated in ${name} and fits a 320px screen`, async ({ page, context }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    const task = await createTask(context.request, { title: "Repasser" });
    await page.goto("/house");
    await chooseLanguageAndSave(page, name);
    await page.goto(`/tasks/${task.id}`);
    const panel = page.getByRole("region", { name: words(code, "screens.editor.historyPanel"), exact: true });
    await expect(panel).toContainText(words(code, "screens.editor.historyEmpty"));
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
}
