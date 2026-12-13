import type { Locator, Page } from "@playwright/test";
import { invite, join, waitForInviteMail } from "./invites";
import { chooseLanguageAndSave, expect, newBrowserContext, uniqueEmail, words } from "./support";
import {
  addMonths,
  answerOf,
  answerOfSave,
  clock,
  computer,
  editor,
  foldMs,
  householdToday,
  now,
  observeLive,
  openNow,
  phone,
  settled,
  shortDay,
  signedIn,
  signInAs,
  titles,
  undoMs,
  writes,
} from "./tasks";

const timeSwitch = (page: Page) => page.getByRole("switch", { name: "At a set time" });
const toggleTime = (page: Page) =>
  page
    .locator("label")
    .filter({ has: timeSwitch(page) })
    .click();
const timeField = (page: Page) => page.getByLabel("Time of day", { exact: true });
const rowTime = (page: Page, title: string) => now.row(page, title).locator("time[datetime*=':']");
const house = (page: Page) => page.locator('a[href="/house"]:visible').click();
const goToNow = (page: Page) => page.locator('nav a[href="/now"]:visible').click();

async function setTime(page: Page, value: string) {
  await toggleTime(page);
  await timeField(page).fill(value);
}

async function newTask(page: Page, title: string, time?: string) {
  await page.goto("/tasks/new");
  await editor.title(page).fill(title);
  if (time) await setTime(page, time);
  await editor.add(page).click();
  await expect(page).toHaveURL(/\/now$/);
  await expect(now.title(page, title)).toBeVisible();
}

async function save(page: Page) {
  const saved = answerOfSave(page, "PUT");
  await editor.save(page).click();
  const response = await saved;
  expect(response.status(), await response.text()).toBe(200);
  await expect(page).toHaveURL(/\/now$/);
}

async function plateStyle(time: Locator) {
  return time.evaluate((element) => {
    const plate = element.parentElement!;
    const row = plate.closest("li")!;
    const appearance = (node: Element) => {
      const css = getComputedStyle(node);
      return {
        className: node.className,
        color: css.color,
        background: css.background,
        border: css.border,
        opacity: css.opacity,
        font: css.font,
        boxShadow: css.boxShadow,
        textDecoration: css.textDecoration,
      };
    };
    const label = element.textContent ?? "";
    return {
      plate: appearance(plate),
      time: appearance(element),
      row: appearance(row),
      plateText: plate.textContent?.replace(label, "{time}"),
      plateTitle: plate.getAttribute("title"),
      plateLabel: plate.getAttribute("aria-label"),
    };
  });
}

const languages = [
  { code: "en", name: "English", twelve: "6:00 PM" },
  { code: "fr", name: "Français", twelve: "6:00 PM" },
  { code: "es", name: "Español", twelve: "6:00 p. m." },
] as const;

async function chooseFormat(page: Page, label: string) {
  const saved = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/v1/me" && response.request().method() === "PATCH",
  );
  const radio = page.getByRole("radio", { name: new RegExp(`^${label.replace(/\s+/g, " ")} `) });
  await page.locator("label").filter({ has: radio }).click();
  const response = await saved;
  expect(response.status(), await response.text()).toBe(200);
  await expect(radio).toBeChecked();
}

for (const viewport of [phone, computer]) {
  signedIn.describe(`task times at ${viewport.width}px`, () => {
    signedIn.use({ viewport });

    signedIn(
      "Today orders timed tasks first and keeps the same occurrence through a time-only edit",
      async ({ page }) => {
        await newTask(page, "Tidy the desk");
        await newTask(page, "Take the bins out", "18:00");
        await newTask(page, "Water the herbs", "08:00");
        await expect(titles(page, "Today")).toHaveText(["Water the herbs", "Take the bins out", "Tidy the desk"]);
        await expect(rowTime(page, "Water the herbs")).toHaveText("8:00 AM");
        await expect(rowTime(page, "Take the bins out")).toHaveText("6:00 PM");
        await expect(rowTime(page, "Tidy the desk")).toHaveCount(0);
        const occurrence = await now.row(page, "Take the bins out").getAttribute("data-row-id");

        await now.title(page, "Water the herbs").click();
        await toggleTime(page);
        await save(page);
        await expect(titles(page, "Today")).toHaveText(["Take the bins out", "Tidy the desk", "Water the herbs"]);
        await expect(rowTime(page, "Water the herbs")).toHaveCount(0);

        await now.title(page, "Tidy the desk").click();
        await setTime(page, "07:30");
        await save(page);
        await expect(titles(page, "Today")).toHaveText(["Tidy the desk", "Take the bins out", "Water the herbs"]);

        await now.title(page, "Take the bins out").click();
        await timeField(page).fill("06:45");
        await expect(editor.plainWords(page)).toContainText("at 6:45 AM.");
        await save(page);
        await expect(titles(page, "Today")).toHaveText(["Take the bins out", "Tidy the desk", "Water the herbs"]);
        await expect(rowTime(page, "Take the bins out")).toHaveText("6:45 AM");
        await expect(now.row(page, "Take the bins out")).toHaveAttribute("data-row-id", occurrence!);
      },
    );

    signedIn("past and future times have identical plates and survive complete, discard and Undo", async ({ page }) => {
      // The signed-in fixture picks a household zone where it is between 03:00 and 18:59.
      // Both times are on today and straddle the household clock whatever the runner's time or zone.
      await clock.install(page);
      await newTask(page, "Close the gate", "23:58");
      await newTask(page, "Open the blinds", "00:01");
      const past = rowTime(page, "Open the blinds");
      const future = rowTime(page, "Close the gate");
      await expect(past).toHaveText("12:01 AM");
      await expect(future).toHaveText("11:58 PM");
      expect(await plateStyle(past)).toEqual(await plateStyle(future));
      await expect(page.getByRole("main")).not.toContainText(/\b(overdue|late|missed|expired)\b/i);

      await clock.freeze(page);
      for (const [action, press, undo] of [
        ["complete", now.check, now.undoDone],
        ["discard", now.discard, now.undoDiscard],
      ] as const) {
        const title = "Open the blinds";
        const answered = answerOf(page, action);
        await press(page, title).click();
        expect((await answered).status()).toBe(200);
        await expect(undo(page, title)).toBeVisible();
        await expect(past).toHaveText("12:01 AM");
        const undone = answerOf(page, "undo");
        await undo(page, title).click();
        expect((await undone).status()).toBe(204);
        await expect(titles(page, "Today")).toHaveText([title, "Close the gate"]);
        await expect(past).toHaveText("12:01 AM");
      }
    });

    signedIn("a deadline accepts a time, No date clears it, and a blank time sends no write", async ({ page }) => {
      await page.goto("/tasks/new");
      await editor.title(page).fill("Return library books");
      await editor.choose(page, "No date");
      await expect(timeSwitch(page)).toHaveCount(0);
      await expect(timeField(page)).toHaveCount(0);
      await editor.choose(page, "By a deadline");
      await toggleTime(page);
      const requests = writes(page);
      await editor.add(page).click();
      // the note at the field; the "In plain words" box repeats it as its hint
      await expect(page.locator("[id$='-note']").getByText("Enter a time of day.", { exact: true })).toBeVisible();
      expect(await settled(page)).toBe(200);
      expect(requests.calls).toEqual([]);
      await expect(page).toHaveURL(/\/tasks\/new$/);

      await timeField(page).fill("18:00");
      await expect(editor.plainWords(page)).toContainText("6:00 PM");
      await editor.add(page).click();
      await expect(page).toHaveURL(/\/now$/);
      await expect(rowTime(page, "Return library books")).toHaveText("6:00 PM");

      await now.title(page, "Return library books").click();
      await expect(timeField(page)).toHaveValue("18:00");
      await editor.choose(page, "No date");
      await expect(timeSwitch(page)).toHaveCount(0);
      await editor.choose(page, "On a day");
      await expect(timeSwitch(page)).not.toBeChecked();
      await toggleTime(page);
      await expect(timeField(page)).toHaveValue("");
      await editor.choose(page, "No date");
      await save(page);
      await expect(titles(page, "Any time")).toHaveText(["Return library books"]);
      await expect(rowTime(page, "Return library books")).toHaveCount(0);
      await now.title(page, "Return library books").click();
      await expect(timeSwitch(page)).toHaveCount(0);
    });

    signedIn(
      "time format follows the same account live in Now and an already open editor",
      async ({ page, member, browser }) => {
        await newTask(page, "Feed the cat", "18:00");
        const second = await newBrowserContext(browser, { viewport });
        try {
          const peer = await second.newPage();
          const live = observeLive(peer);
          await signInAs(peer, member);
          await expect(rowTime(peer, "Feed the cat")).toHaveText("6:00 PM");
          await now.title(peer, "Feed the cat").click();
          await expect(editor.plainWords(peer)).toContainText("6:00 PM");
          await live.connected();
          const document = await peer.evaluate(() => performance.timeOrigin);

          for (const { code, name, twelve } of languages) {
            await house(page);
            if (code !== "en") await chooseLanguageAndSave(page, name);
            await expect(peer.locator("html")).toHaveAttribute("lang", code);
            for (const [key, time] of [
              ["h24", "18:00"],
              ["h12", twelve],
            ] as const) {
              await chooseFormat(page, words(code, `timeFormat.${key}`));
              await expect(editor.plainWords(peer)).toContainText(time);
              await goToNow(page);
              await expect(rowTime(page, "Feed the cat")).toHaveText(time);
              await peer.getByRole("link", { name: words(code, "screens.editor.cancelKey"), exact: true }).click();
              await expect(rowTime(peer, "Feed the cat")).toHaveText(time);
              await now.title(peer, "Feed the cat").click();
              await expect(editor.plainWords(peer)).toContainText(time);
              await house(page);
            }
            await goToNow(page);
          }
          expect(await peer.evaluate(() => performance.timeOrigin)).toBe(document);
        } finally {
          await second.close();
        }
      },
    );

    signedIn(
      "a time-only change reaches a second member without changing their time format",
      async ({ page, context, browser }) => {
        await newTask(page, "Lock the shed", "18:00");
        const email = uniqueEmail("task-time");
        await invite(context.request, "Alex", email);
        const mail = await waitForInviteMail(email);
        const second = await newBrowserContext(browser, { viewport });
        try {
          const peer = await second.newPage();
          const live = observeLive(peer);
          await join(peer, mail.link!);
          await expect(rowTime(peer, "Lock the shed")).toHaveText("6:00 PM");
          await live.connected();
          const document = await peer.evaluate(() => performance.timeOrigin);

          await house(page);
          await chooseFormat(page, "24-hour");
          await goToNow(page);
          await expect(rowTime(page, "Lock the shed")).toHaveText("18:00");

          await now.title(page, "Lock the shed").click();
          await timeField(page).fill("20:15");
          await save(page);
          await expect(rowTime(page, "Lock the shed")).toHaveText("20:15");
          await live.received("tasks.changed", 1);
          await expect(rowTime(peer, "Lock the shed")).toHaveText("8:15 PM");
          expect(await peer.evaluate(() => performance.timeOrigin)).toBe(document);
        } finally {
          await second.close();
        }
      },
    );

    signedIn(
      "both repeating kinds show their time and the next after-completion date keeps the rule's time",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        await clock.install(page);
        await page.goto("/tasks/new");
        await editor.title(page).fill("Change the filter");
        await page
          .locator("label")
          .filter({ has: page.getByRole("radio", { name: /^Repeats after completion/ }) })
          .click();
        await setTime(page, "08:00");
        await expect(editor.plainWords(page)).toContainText("8:00 AM");
        await editor.add(page).click();
        await expect(page).toHaveURL(/\/now$/);
        const taskHref = await now.title(page, "Change the filter").getAttribute("href");

        await page.goto("/tasks/new");
        await editor.title(page).fill("Put recycling out");
        await page
          .locator("label")
          .filter({ has: page.getByRole("radio", { name: /^Repeats on the calendar/ }) })
          .click();
        await setTime(page, "18:00");
        await expect(editor.plainWords(page)).toContainText("6:00 PM");
        await editor.add(page).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(rowTime(page, "Put recycling out")).toHaveText("6:00 PM");

        await openNow(page);
        await clock.freeze(page);
        const completed = answerOf(page, "complete");
        await now.check(page, "Change the filter").click();
        expect((await completed).status()).toBe(200);
        const next = addMonths(today, 1);
        await expect(now.row(page, "Change the filter")).toContainText(`Next one on ${shortDay(next, today)}`);
        await expect(rowTime(page, "Change the filter")).toHaveText("8:00 AM");
        await clock.advance(page, undoMs + foldMs);
        await expect(now.row(page, "Change the filter")).toHaveCount(0);

        // Upcoming lists the next one on its date, with the rule's time; so does the task's editor.
        await page.clock.resume();
        await page.goto("/upcoming");
        await expect(page.getByRole("heading", { level: 1, name: "Upcoming", exact: true })).toBeVisible();
        const upcomingRow = page.locator(`li[data-row-id^="${next}/"]`).filter({ hasText: "Change the filter" });
        await expect(upcomingRow.locator("time[datetime*=':']")).toHaveText("8:00 AM");
        await page.goto(taskHref!);
        await expect(timeField(page)).toHaveValue("08:00");
        await expect(editor.plainWords(page)).toContainText("8:00 AM");
        await expect(editor.plainWords(page).locator(`time[datetime="${next}"]`)).toBeVisible();
      },
    );
  });
}
