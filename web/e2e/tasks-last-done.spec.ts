import type { Page } from "@playwright/test";
import { expect } from "./support";
import {
  addDays,
  addMonths,
  computer,
  editor,
  householdToday,
  longDay,
  now,
  phone,
  placement,
  signedIn,
} from "./tasks";

/** Creating a task that repeats after completion from the last time it was done ("Count from"). */

const kindAfter = (page: Page) =>
  page
    .locator("label")
    .filter({ has: page.getByRole("radio", { name: /^Repeats after completion/ }) })
    .click();
const dates = (page: Page) => editor.plainWords(page).locator("ol time");
const lastDoneNote = (page: Page) => page.locator("[id$='-note']").filter({ hasText: /\S/ });

async function startLastDone(page: Page, title: string) {
  await page.goto("/tasks/new");
  await editor.title(page).fill(title);
  await kindAfter(page);
  await editor.countFrom(page, "Last done").click();
  await expect(editor.lastDone(page)).toBeVisible();
}

for (const viewport of [phone, computer]) {
  signedIn.describe(`Last done at ${viewport.width}px`, () => {
    signedIn.use({ viewport });

    signedIn(
      "the choice starts on First due; Last done swaps the field, and the first date is one interval after it",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        await page.goto("/tasks/new");
        await editor.title(page).fill("Mop the floor");
        await kindAfter(page);
        await expect(editor.countFrom(page, "First due").getByRole("radio")).toBeChecked();
        await expect(editor.firstDue(page)).toHaveValue(today);
        await expect(editor.lastDone(page)).toHaveCount(0);

        await editor.countFrom(page, "Last done").click();
        await expect(editor.firstDue(page)).toHaveCount(0);
        await expect(editor.lastDone(page)).toBeVisible();
        // three days ago, every week: first due in four days
        await editor.every(page).fill("1");
        await editor.unit(page).selectOption("weeks");
        await editor.lastDone(page).fill(addDays(today, -3));
        await expect(dates(page).first()).toHaveAttribute("datetime", addDays(today, 4));
        await expect(dates(page)).toHaveCount(3);
        await expect(dates(page).nth(1)).toHaveAttribute("datetime", addDays(today, 11));
      },
    );

    for (const { every, unit, next } of [
      { every: 3, unit: "weeks", next: (day: string) => addDays(day, 21) },
      { every: 3, unit: "months", next: (day: string) => addMonths(day, 3) },
    ] as const) {
      signedIn(
        `the date the preview shows is the date that is saved (every ${every} ${unit}), on Now, Upcoming and when the editor is opened again; no completion history is made`,
        async ({ page, context }) => {
          const today = await householdToday(context.request);
          await startLastDone(page, "Rinse the filter");
          await editor.every(page).fill(String(every));
          await editor.unit(page).selectOption(unit);
          const lastDone = addDays(today, -5);
          await editor.lastDone(page).fill(lastDone);
          const expected = next(lastDone);
          await expect(dates(page).first()).toHaveAttribute("datetime", expected);

          await editor.add(page).click();
          await expect(page).toHaveURL(/\/now$/);
          // not due today: not on Now, and Now says when it will be
          await expect(page.getByText(`Saved. It will show on Now on ${longDay(expected)}.`)).toBeVisible();
          await expect(now.row(page, "Rinse the filter")).toHaveCount(0);

          // the same date is what the server kept, is on Upcoming when it is inside its window, and is in the editor when it is opened again
          const listed = (await (await context.request.get("/api/v1/tasks")).json()) as {
            running: { id: string; title: string; next_date: string; schedule: { firstDue: string } }[];
          };
          const saved = listed.running.find((one) => one.title === "Rinse the filter")!;
          expect(saved.next_date).toBe(expected);
          expect(saved.schedule.firstDue).toBe(expected);
          const upcoming = (await (await context.request.get("/api/v1/upcoming")).json()) as {
            days: { date: string }[];
            to: string;
          };
          if (expected <= upcoming.to) expect(upcoming.days.map((day) => day.date)).toContain(expected);

          await page.goto(`/tasks/${saved.id}`);
          await expect(editor.firstDue(page)).toHaveValue(expected);
          await expect(dates(page).first()).toHaveAttribute("datetime", expected);
          // the earlier day was used once and is not history
          await expect(editor.doneBefore(page)).toContainText("Nobody has done this one yet.");
          // there is no Count from choice for an existing task
          await expect(editor.countFrom(page, "Last done")).toHaveCount(0);
        },
      );
    }

    signedIn(
      "an interval that leaves the first date in the past is refused with a note at the field, and nothing is saved",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        await startLastDone(page, "Too long ago");
        await editor.every(page).fill("1");
        await editor.unit(page).selectOption("weeks");
        await editor.lastDone(page).fill(addDays(today, -40));
        await expect(lastDoneNote(page).first()).toBeVisible();
        await editor.add(page).click();
        await expect(page).toHaveURL(/\/tasks\/new$/);
        await expect(lastDoneNote(page).first()).toBeVisible();
        await page.goto("/now");
        await expect(page.getByRole("link", { name: "Too long ago" })).toHaveCount(0);
      },
    );

    signedIn("picking today or later gets its note as soon as it is picked", async ({ page, context }) => {
      const today = await householdToday(context.request);
      await startLastDone(page, "Wrong day");
      await editor.lastDone(page).fill(addDays(today, -1));
      await expect(page.getByText("Pick a day before today.")).toHaveCount(0);
      await editor.lastDone(page).fill(today);
      await expect(page.getByText("Pick a day before today.").first()).toBeVisible();
      // the note goes with the wrong day, so the one that follows is its own and not the one still on screen
      await editor.lastDone(page).fill(addDays(today, -1));
      await expect(page.getByText("Pick a day before today.")).toHaveCount(0);
      await editor.lastDone(page).fill(addDays(today, 2));
      await expect(page.getByText("Pick a day before today.").first()).toBeVisible();
      await editor.add(page).click();
      await expect(page).toHaveURL(/\/tasks\/new$/);
      await expect(page.getByText("Pick a day before today.").first()).toBeVisible();
      await editor.lastDone(page).fill(addDays(today, -1));
      await expect(page.getByText("Pick a day before today.")).toHaveCount(0);
      await editor.add(page).click();
      await expect(page).toHaveURL(/\/now$/);
    });

    signedIn(
      "clearing and retyping the interval keeps the box in place and does not move the page",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        await startLastDone(page, "Steady box");
        const lastDone = addDays(today, -2);
        await editor.lastDone(page).fill(lastDone);
        // The same interval is typed before and after, so the box holds the same words (a different interval gives different dates and weekday names, which can wrap differently).
        // The dates are counted here, not read off the page: while a changed schedule is being answered the page keeps the
        // previous dates, so only the date of this very interval proves its answer has arrived.
        const firstDate = addMonths(lastDone, 2);
        await editor.every(page).fill("2");
        await expect(dates(page).first()).toHaveAttribute("datetime", firstDate);
        await expect(dates(page)).toHaveCount(3);
        const box = editor.plainWords(page);
        const before = await placement(page, box);
        await editor.every(page).fill("");
        await expect(box).toBeVisible();
        await expect(dates(page)).toHaveCount(0);
        const during = await placement(page, box);
        await editor.every(page).fill("2");
        await expect(dates(page).first()).toHaveAttribute("datetime", firstDate);
        await expect(dates(page)).toHaveCount(3);
        const after = await placement(page, box);
        expect(during.top).toBe(before.top);
        expect(after.top).toBe(before.top);
        expect(after.height).toBe(before.height);
      },
    );
  });
}
