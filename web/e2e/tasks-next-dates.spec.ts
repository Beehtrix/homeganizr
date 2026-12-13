import type { Page, Route } from "@playwright/test";
import { chooseLanguageAndSave, expect } from "./support";
import { addDays, computer, editor, householdToday, phone, placement, signedIn } from "./tasks";

/** The "In plain words" next dates: weekday tag, today's highlight, the member's clock, and how a changing preview is shown. */

const kindAfter = (page: Page) =>
  page
    .locator("label")
    .filter({ has: page.getByRole("radio", { name: /^Repeats after completion/ }) })
    .click();
// the kind's key is found by its value, which no language changes
const kindAfterAnyLanguage = (page: Page) =>
  page.locator('label:has(input[name="schedule-kind"][value="afterCompletion"])').click();
const items = (page: Page) => editor.plainWords(page).locator("ol li");
const times = (page: Page) => editor.plainWords(page).locator("ol time");
const timeSwitch = (page: Page) => page.getByRole("switch", { name: "At a set time" });

async function newRepeating(page: Page, title: string) {
  await page.goto("/tasks/new");
  await editor.title(page).fill(title);
  await kindAfter(page);
  await expect(editor.every(page)).toHaveValue("1");
}

type Asked = { kind: string; every?: number; unit?: string };

/** Answers every preview at the network level with dates `every` days apart from `from`, so the specs prove what the app does with the answers. */
async function answer(route: Route, from: string) {
  const body = route.request().postDataJSON() as Asked;
  const every = body.every ?? 1;
  await route.fulfill({
    json: {
      sentence: `Every ${every} days after it's done.`,
      nextDates: [0, 1, 2].map((index) => addDays(from, every * (index + 1))),
    },
  });
}

for (const viewport of [phone, computer]) {
  signedIn.describe(`next dates at ${viewport.width}px`, () => {
    signedIn.use({ viewport });

    signedIn("each date has a weekday tag in the language of the screen", async ({ page }) => {
      // Monday 7 December 2026 and the two days after it
      await page.route("**/api/v1/schedule/preview*", (route) =>
        route.fulfill({ json: { sentence: "Sentence.", nextDates: ["2026-12-07", "2026-12-08", "2026-12-09"] } }),
      );
      const tags = { en: ["Mon", "Tue", "Wed"], fr: ["lun", "mar", "mer"], es: ["lun", "mar", "mié"] } as const;
      for (const [code, name] of [
        ["en", "English"],
        ["fr", "Français"],
        ["es", "Español"],
      ] as const) {
        await page.goto("/house");
        // English is the language it starts in
        if (code !== "en") await chooseLanguageAndSave(page, name);
        await page.goto("/tasks/new");
        await kindAfterAnyLanguage(page);
        await expect(items(page)).toHaveCount(3);
        for (const [index, tag] of tags[code].entries()) {
          await expect(items(page).nth(index).locator("span").first()).toHaveText(tag);
        }
        // the tag is a visual short form: the date itself is still read in full
        await expect(items(page).first().locator("time .sr-only")).toContainText(/2026/);
      }
    });

    signedIn("today is highlighted and labelled; other days are not", async ({ page, context }) => {
      const today = await householdToday(context.request);
      await newRepeating(page, "Starts today");
      // the first due date starts as today: the first date is today
      await expect(times(page).first()).toHaveAttribute("datetime", today);
      await expect(items(page).first()).toHaveAttribute("aria-current", "date");
      await expect(items(page).first()).toContainText("Today");
      await expect(items(page).nth(1)).not.toHaveAttribute("aria-current", "date");
      await expect(editor.plainWords(page).getByText("Today", { exact: true })).toHaveCount(1);

      // a first date after today: nothing is highlighted
      await editor.firstDue(page).fill(addDays(today, 3));
      await expect(times(page).first()).toHaveAttribute("datetime", addDays(today, 3));
      await expect(editor.plainWords(page).locator("[aria-current]")).toHaveCount(0);
      await expect(editor.plainWords(page).getByText("Today", { exact: true })).toHaveCount(0);
    });

    signedIn("today's label is in the language of the screen", async ({ page }) => {
      for (const [name, label] of [
        ["Français", "Aujourd'hui"],
        ["Español", "Hoy"],
      ] as const) {
        await page.goto("/house");
        await chooseLanguageAndSave(page, name);
        await page.goto("/tasks/new");
        await kindAfterAnyLanguage(page);
        await expect(items(page).first()).toHaveAttribute("aria-current", "date");
        await expect(items(page).first()).toContainText(label);
      }
    });

    signedIn("the time of day follows the member's clock: 12-hour, then 24-hour", async ({ page, context }) => {
      await newRepeating(page, "Take the bins out");
      await page
        .locator("label")
        .filter({ has: timeSwitch(page) })
        .click();
      await page.getByLabel("Time of day", { exact: true }).fill("18:05");
      await expect(editor.plainWords(page)).toContainText("6:05 PM");
      await expect(editor.plainWords(page)).not.toContainText("18:05");

      const changed = await context.request.patch("/api/v1/me", { data: { time_format: "h24" } });
      expect(changed.status()).toBe(200);
      await page.reload();
      await page
        .locator("label")
        .filter({ has: page.getByRole("radio", { name: /^Repeats after completion/ }) })
        .click();
      await page
        .locator("label")
        .filter({ has: timeSwitch(page) })
        .click();
      await page.getByLabel("Time of day", { exact: true }).fill("18:05");
      await expect(editor.plainWords(page)).toContainText("18:05");
      await expect(editor.plainWords(page)).not.toContainText("6:05 PM");
    });

    signedIn(
      "the previous preview stays visible while a changed schedule is being answered, then the new one replaces it",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const held: { release: () => void }[] = [];
        let asked = 0;
        await page.route("**/api/v1/schedule/preview*", async (route) => {
          asked++;
          const every = (route.request().postDataJSON() as Asked).every ?? 1;
          if (every === 2) {
            await new Promise<void>((release) => held.push({ release }));
          }
          await answer(route, today);
        });
        await newRepeating(page, "Slow answers");
        await expect(times(page).first()).toHaveAttribute("datetime", addDays(today, 1));
        const box = editor.plainWords(page);
        const before = await placement(page, box);

        await editor.every(page).fill("2");
        // the request for the new schedule is out and unanswered; the earlier dates and sentence are still there
        await expect.poll(() => held.length).toBe(1);
        await expect(times(page).first()).toHaveAttribute("datetime", addDays(today, 1));
        await expect(box).toContainText("Every 1 days after it's done.");
        await expect(box).not.toContainText("Working out the schedule");
        const during = await placement(page, box);
        expect(during).toEqual(before);

        held[0].release();
        await expect(times(page).first()).toHaveAttribute("datetime", addDays(today, 2));
        await expect(box).toContainText("Every 2 days after it's done.");
        expect(asked).toBeGreaterThanOrEqual(2);
      },
    );

    signedIn("an older answer that arrives late does not replace a newer one", async ({ page, context }) => {
      const today = await householdToday(context.request);
      const held: (() => void)[] = [];
      let answeredOlder: Promise<void> = Promise.resolve();
      await page.route("**/api/v1/schedule/preview*", async (route) => {
        const every = (route.request().postDataJSON() as Asked).every ?? 1;
        if (every === 2) {
          answeredOlder = new Promise<void>((resolve) => held.push(resolve)).then(() => answer(route, today));
          return answeredOlder;
        }
        return answer(route, today);
      });
      await newRepeating(page, "Out of order");
      await expect(times(page).first()).toHaveAttribute("datetime", addDays(today, 1));

      await editor.every(page).fill("2");
      await expect.poll(() => held.length).toBe(1);
      // the member goes on: a newer schedule is asked and answered first
      await editor.every(page).fill("3");
      await expect(times(page).first()).toHaveAttribute("datetime", addDays(today, 3));
      await expect(editor.plainWords(page)).toContainText("Every 3 days after it's done.");

      // now the older answer arrives
      held[0]();
      await answeredOlder;
      // let the page take the late answer in (a round trip, then two frames) before saying it was not shown
      await page.evaluate(() =>
        fetch("/api/v1/me").then(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))),
      );
      await expect(times(page).first()).toHaveAttribute("datetime", addDays(today, 3));
      await expect(editor.plainWords(page)).toContainText("Every 3 days after it's done.");
      await expect(editor.plainWords(page)).not.toContainText("Every 2 days after it's done.");
    });

    signedIn(
      "an incomplete rule keeps the box in place with a hint, and the dates come back when the rule is whole",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        await newRepeating(page, "Cleared interval");
        await expect(times(page)).toHaveCount(3);
        const box = editor.plainWords(page);
        const before = await placement(page, box);
        await editor.every(page).fill("");
        await expect(times(page)).toHaveCount(0);
        await expect(box).toBeVisible();
        await expect(box).toContainText("Fill in how often to see it in plain words.");
        expect((await placement(page, box)).top).toBe(before.top);
        await editor.every(page).fill("1");
        await expect(times(page)).toHaveCount(3);
        await expect(times(page).first()).toHaveAttribute("datetime", today);
      },
    );
  });
}
