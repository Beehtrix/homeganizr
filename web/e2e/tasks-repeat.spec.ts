import { expect } from "./support";
import {
  addDays,
  addMonths,
  answerOf,
  answerOfSave,
  clock,
  computer,
  createRepeating,
  editor,
  householdToday,
  longDay,
  now,
  openNow,
  phone,
  reload,
  foldMs,
  settled,
  shortDay,
  signedIn,
  undoMs,
  writes,
} from "./tasks";

/** Tasks that repeat after completion: the editor, the line on Now, "Next one on", Undo and a later first due date. */

// the key's name carries its description, so it is found by its first words
const kindAfter = (page: import("@playwright/test").Page) =>
  page
    .locator("label")
    .filter({ has: page.getByRole("radio", { name: /^Repeats after completion/ }) })
    .click();

for (const viewport of [phone, computer]) {
  signedIn.describe(`tasks that repeat after completion at ${viewport.width}px`, () => {
    signedIn.use({ viewport });

    signedIn("a new one is made in the editor and shows under Today with its rule", async ({ page, context }) => {
      const today = await householdToday(context.request);
      await page.goto("/tasks/new");
      await editor.title(page).fill("Change AC filter");
      await kindAfter(page);
      // choosing this kind starts it at every 1 month, first due today
      await expect(editor.every(page)).toHaveValue("1");
      await expect(editor.unit(page)).toHaveValue("months");
      await expect(editor.firstDue(page)).toHaveValue(today);
      await expect(editor.plainWords(page)).toContainText("Every month");
      await editor.add(page).click();
      await expect(page).toHaveURL(/\/now$/);
      await expect(now.section(page, "Today").getByRole("link", { name: "Change AC filter" })).toBeVisible();
      await expect(now.row(page, "Change AC filter")).toContainText("Every month after it's done");
    });

    signedIn(
      "completing shows the next date for six seconds, Undo takes it back, and a completion left alone is gone after a reload",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        await createRepeating(context.request, { title: "Filter done", every: 1, unit: "months" });
        await clock.install(page);
        await openNow(page);
        await clock.freeze(page);
        const next = shortDay(addMonths(today, 1), today);

        const completed = answerOf(page, "complete");
        await now.check(page, "Filter done").click();
        expect((await completed).status()).toBe(200);
        await expect(now.undoDone(page, "Filter done")).toBeVisible();
        await expect(now.row(page, "Filter done")).toContainText(`Next one on ${next}`);

        // Undo: back as it was, with the line it had, and still there after a reload
        const undone = answerOf(page, "undo");
        await now.undoDone(page, "Filter done").click();
        expect((await undone).status()).toBe(204);
        await expect(now.discard(page, "Filter done")).toBeVisible();
        await expect(now.row(page, "Filter done")).toContainText("Every month after it's done");
        await expect(now.row(page, "Filter done")).not.toContainText("Next one on");
        await reload(page);
        await expect(now.row(page, "Filter done")).toHaveCount(1);

        // complete again and let the six seconds go by
        await clock.freeze(page);
        const again = answerOf(page, "complete");
        await now.check(page, "Filter done").click();
        expect((await again).status()).toBe(200);
        await expect(now.row(page, "Filter done")).toContainText(`Next one on ${next}`);
        await clock.advance(page, undoMs - 1);
        await expect(now.undoDone(page, "Filter done")).toBeVisible();
        await clock.advance(page, 1 + foldMs);
        await expect(now.row(page, "Filter done")).toHaveCount(0);
        await reload(page);
        await expect(now.row(page, "Filter done")).toHaveCount(0);
        await expect(now.section(page, "Today")).toContainText("Nothing planned for today");
        // nothing says what was done, and nothing counts or blames
        const text = (await page.getByRole("main").innerText()).toLowerCase();
        for (const word of ["discarded", "late", "overdue", "missed", "expired", "streak", "next one"])
          expect(text, word).not.toContain(word);
      },
    );

    signedIn(
      "discarding sets the next one in the same way, and Undo brings the task back",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        await createRepeating(context.request, { title: "Plants discarded", every: 2, unit: "weeks" });
        await clock.install(page);
        await openNow(page);
        await clock.freeze(page);
        await expect(now.row(page, "Plants discarded")).toContainText("Every 2 weeks after it's done");

        const discarded = answerOf(page, "discard");
        await now.discard(page, "Plants discarded").click();
        expect((await discarded).status()).toBe(200);
        await expect(now.undoDiscard(page, "Plants discarded")).toBeVisible();
        await expect(now.row(page, "Plants discarded")).toContainText(
          `Next one on ${shortDay(addDays(today, 14), today)}`,
        );

        const undone = answerOf(page, "undo");
        await now.undoDiscard(page, "Plants discarded").click();
        expect((await undone).status()).toBe(204);
        await expect(now.discard(page, "Plants discarded")).toBeVisible();
        await reload(page);
        await expect(now.row(page, "Plants discarded")).toHaveCount(1);
      },
    );

    signedIn(
      "a first due date next week is saved, is not on Now, and Now says when it will be",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const later = addDays(today, 7);
        await page.goto("/tasks/new");
        await editor.title(page).fill("Clean gutters");
        await kindAfter(page);
        await editor.firstDue(page).fill(later);
        await editor.add(page).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(page.getByText(`Saved. It will show on Now on ${longDay(later)}.`)).toBeVisible();
        await expect(now.row(page, "Clean gutters")).toHaveCount(0);
        await reload(page);
        await expect(now.row(page, "Clean gutters")).toHaveCount(0);
      },
    );

    signedIn(
      "changing only the interval keeps the task where it is and changes its line",
      async ({ page, context }) => {
        await createRepeating(context.request, { title: "Filter swap", every: 1, unit: "months" });
        await openNow(page);
        await now.title(page, "Filter swap").click();
        await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}$/);
        await expect(editor.every(page)).toHaveValue("1");
        await expect(editor.plainWords(page)).toContainText("Every month");
        await editor.every(page).fill("2");
        await expect(editor.plainWords(page)).toContainText("Every 2 months");
        await editor.save(page).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(now.section(page, "Today").getByRole("link", { name: "Filter swap" })).toBeVisible();
        await expect(now.row(page, "Filter swap")).toContainText("Every 2 months after it's done");
      },
    );

    signedIn(
      "an end date before the first due date gets a note at its field; one that leaves fewer than three dates says it ends",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        await createRepeating(context.request, { title: "Ends soon", every: 1, unit: "months" });
        await openNow(page);
        await now.title(page, "Ends soon").click();
        await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}$/);
        await expect(editor.endSwitch(page)).not.toBeChecked();
        await page
          .locator("label")
          .filter({ has: editor.endSwitch(page) })
          .click();
        await expect(editor.endSwitch(page)).toBeChecked();

        const before = addDays(today, -3);
        await editor.endDate(page).fill(before);
        await editor.save(page).click();
        const note = `The end date must not be before ${longDay(today)}.`;
        await expect(page.getByRole("region", { name: "When" }).getByText(note)).toBeVisible();
        await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}$/);

        await editor.endDate(page).fill(addDays(today, 10));
        await expect(editor.plainWords(page)).toContainText("Then it ends.");
        const saved = answerOfSave(page, "PUT");
        await editor.save(page).click();
        expect((await saved).status()).toBe(200);
        await expect(page).toHaveURL(/\/now$/);
        await expect(now.row(page, "Ends soon")).toContainText("Every month after it's done");
      },
    );

    signedIn("a double click on the check of a repeating task sends one request", async ({ page, context }) => {
      await createRepeating(context.request, { title: "Double press" });
      await openNow(page);
      const sent = writes(page);
      const answer = answerOf(page, "complete");
      await now.check(page, "Double press").dblclick();
      expect((await answer).status()).toBe(200);
      await expect(now.undoDone(page, "Double press")).toBeVisible();
      await expect(now.row(page, "Double press")).toContainText("Next one on");
      expect(await settled(page)).toBe(200);
      expect(sent.calls).toEqual(["POST /api/v1/occurrences/:id/complete"]);
    });
  });
}
