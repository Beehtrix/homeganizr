import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { invite, join, waitForInviteMail } from "./invites";
import { chooseLanguageAndSave, expect, newBrowserContext, uniqueEmail, words } from "./support";
import {
  addDays,
  answerOf,
  answerOfSave,
  clock,
  computer,
  createRepeating,
  createRoom,
  createTask,
  editor,
  foldMs,
  householdToday,
  longDay,
  now,
  observeLive,
  openNow,
  phone,
  reload,
  settled,
  shortDay,
  signedIn,
  signInAs,
  undoMs,
  writes,
} from "./tasks";

/**
 * The Upcoming screen: five weeks from tomorrow, grouped by date; the nearest occurrence of each task open to being
 * completed or discarded early, every later date a plain row. The household's day is read from the server and every
 * date below is counted from it (the zone is one in which it is far from midnight), so nothing depends on the machine's
 * clock, zone or locale, nor on where the day falls in its week or month.
 */

const weekdayNames = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const weekdayOf = (day: string) => weekdayNames[new Date(`${day}T00:00:00Z`).getUTCDay()]!;
const mondayOf = (day: string) => addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
const weeksAfter = (today: string, day: string) =>
  Math.round((Date.parse(mondayOf(day)) - Date.parse(mondayOf(today))) / (7 * 86_400_000));

/** Words that would say a day was missed or that something is behind. None may appear on Upcoming. */
const longDayMonth = (day: string) =>
  `${Number(day.slice(8))} ${new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`))}`;
const blame =
  /missed|\blate\b|overdue|expired|superseded|replaced|dropped off|fell off|streak|you didn't|not done|discarded|since\b/i;

type Entry = { task_id: string; title: string; actionable: boolean; occurrence_id?: string };
type Window = {
  today: string;
  from: string;
  to: string;
  days: { date: string; entries: Entry[] }[];
  tasks: { id: string; title: string }[];
};

async function readUpcoming(request: APIRequestContext): Promise<Window> {
  const response = await request.get("/api/v1/upcoming");
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as Window;
}

async function createCalendar(
  request: APIRequestContext,
  task: { title: string; rule: object; from?: string; end?: string; time?: string },
) {
  const today = await householdToday(request);
  const response = await request.post("/api/v1/tasks", {
    data: {
      title: task.title,
      schedule: { kind: "calendar", from: task.from ?? today, rule: task.rule, ...(task.end ? { end: task.end } : {}) },
      ...(task.time ? { time_of_day: task.time } : {}),
    },
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as { id: string };
}

async function createTimed(request: APIRequestContext, title: string, date: string, time?: string) {
  const response = await request.post("/api/v1/tasks", {
    data: {
      title,
      schedule: { kind: "oneOff", when: { mode: "scheduledDay", date } },
      ...(time ? { time_of_day: time } : {}),
    },
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as { id: string };
}

const weekly = (day: string) => ({ pattern: "weekdays", every: 1, weekdays: [weekdayOf(day)] });
const daily = { pattern: "interval", every: 1, unit: "days" };

/** The Upcoming screen's parts. Rows are found by their date: a task is on several dates. */
const up = {
  row: (page: Page, date: string, title: string) =>
    page.locator(`li[data-row-id^="${date}/"]`).filter({ hasText: title }),
  rowsOf: (page: Page, date: string) => page.locator(`li[data-row-id^="${date}/"]`),
  check: (page: Page, date: string, title: string) =>
    up.row(page, date, title).getByRole("checkbox", { name: `Done early: ${title}`, exact: true }),
  discard: (page: Page, date: string, title: string) =>
    up.row(page, date, title).getByRole("button", { name: `Discard: ${title}`, exact: true }),
  undoDone: (page: Page, date: string, title: string) =>
    up.row(page, date, title).getByRole("button", { name: `Undo done: ${title}`, exact: true }),
  undoDiscard: (page: Page, date: string, title: string) =>
    up.row(page, date, title).getByRole("button", { name: `Undo discard: ${title}`, exact: true }),
  title: (page: Page, date: string, title: string) =>
    up.row(page, date, title).getByRole("link", { name: title, exact: true }),
  time: (row: Locator) => row.locator("time[datetime*=':']"),
  /** Every title on the screen, by date, in the order drawn. */
  listed: (page: Page) =>
    page.evaluate(() => {
      const out: Record<string, string[]> = {};
      for (const li of document.querySelectorAll("li[data-row-id]")) {
        const date = li.getAttribute("data-row-id")!.split("/")[0]!;
        (out[date] ??= []).push(li.querySelector("a")?.textContent ?? "");
      }
      return out;
    }),
  calendarKey: (page: Page, day: string) =>
    page.getByRole("navigation", { name: "Calendar" }).getByRole("button", { name: longDay(day), exact: true }),
};

async function open(page: Page) {
  await page.goto("/upcoming");
  await expect(page.getByRole("heading", { level: 1, name: "Upcoming", exact: true })).toBeVisible();
  await expect(page.getByText("Loading what is coming up…")).toHaveCount(0);
}

/** Opens Upcoming with the 6 seconds of Undo held still. */
async function openFrozen(page: Page) {
  await clock.install(page);
  await open(page);
  await clock.freeze(page);
}

const house = (page: Page) => page.locator('a[href="/house"]:visible').click();
const goToUpcoming = (page: Page) => page.locator('nav a[href="/upcoming"]:visible').click();

async function chooseFormat(page: Page, label: string) {
  const saved = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/v1/me" && response.request().method() === "PATCH",
  );
  const radio = page.getByRole("radio", { name: new RegExp(`^${label.replace(/\s+/g, " ")} `) });
  await page.locator("label").filter({ has: radio }).click();
  expect((await saved).status()).toBe(200);
  await expect(radio).toBeChecked();
}

for (const viewport of [phone, computer]) {
  signedIn.describe(`Upcoming at ${viewport.width}px`, () => {
    signedIn.use({ viewport });

    signedIn(
      "says plainly that nothing is coming up, and lists nothing from today or past five weeks",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        await open(page);
        await expect(page.getByText("Nothing coming up", { exact: true })).toBeVisible();
        await expect(page.getByText("Nothing is planned for the next five weeks.")).toBeVisible();
        await expect(page.locator("li[data-row-id]")).toHaveCount(0);

        // a task for today, one with no date, and one the day after the window: none of them is here
        await createTask(context.request, { title: "Today only" });
        await createTask(context.request, { title: "No date at all", when: { mode: "noDate" } });
        await createTask(context.request, {
          title: "Too far ahead",
          when: { mode: "scheduledDay", date: addDays(today, 36) },
        });
        await createTask(context.request, {
          title: "Deadline too far",
          when: { mode: "deadline", date: addDays(today, 36) },
        });
        await open(page);
        await expect(page.getByText("Nothing coming up", { exact: true })).toBeVisible();
        await expect(page.locator("li[data-row-id]")).toHaveCount(0);
        await expect(page.getByRole("main")).not.toContainText(blame);
      },
    );

    signedIn("each kind of task lands on the dates the product says, and only on those", async ({ page, context }) => {
      const today = await householdToday(context.request);
      const day = (days: number) => addDays(today, days);
      const request = context.request;
      await createTask(request, { title: "One-off tomorrow", when: { mode: "scheduledDay", date: day(1) } });
      await createTask(request, { title: "Last day of the window", when: { mode: "scheduledDay", date: day(35) } });
      await createTask(request, { title: "A day too far", when: { mode: "scheduledDay", date: day(36) } });
      await createTask(request, { title: "Passport deadline", when: { mode: "deadline", date: day(12) } });
      await createTask(request, { title: "Due today", when: { mode: "scheduledDay", date: today } });
      await createTask(request, { title: "Never dated", when: { mode: "noDate" } });
      await createRepeating(request, { title: "Descale the kettle", every: 2, unit: "weeks", firstDue: day(3) });
      await createRepeating(request, { title: "Wash the curtains", every: 1, unit: "days", firstDue: today });
      await createCalendar(request, { title: "Water the plants", rule: weekly(day(2)) });
      await createCalendar(request, { title: "Short run", rule: daily, end: day(3) });

      const expected: Record<string, string[]> = {};
      const put = (date: string, title: string) => (expected[date] ??= []).push(title);
      put(day(1), "One-off tomorrow");
      put(day(35), "Last day of the window");
      put(day(12), "Passport deadline");
      put(day(3), "Descale the kettle");
      for (let at = 2; at <= 35; at += 7) put(day(at), "Water the plants");
      // today's occurrence is on Now: the daily task with an end date is here for its later days only
      for (let at = 1; at <= 3; at++) put(day(at), "Short run");

      await open(page);
      const listed = await up.listed(page);
      const sorted = (value: Record<string, string[]>) =>
        Object.fromEntries(
          Object.entries(value)
            .map(([date, list]) => [date, [...list].sort()])
            .sort(),
        );
      expect(sorted(listed)).toEqual(sorted(expected));
      expect(Object.keys(listed).sort()).toEqual(Object.keys(listed));

      // the deadline day says "Deadline", then "one-off"; no row says "Since" or "By"
      await expect(up.row(page, day(12), "Passport deadline")).toContainText("Deadline · one-off");
      await expect(up.row(page, day(1), "One-off tomorrow")).toContainText("One-off");
      await expect(page.getByRole("main")).not.toContainText(/\bSince\b|\bBy\b/);
      await expect(page.getByRole("main")).not.toContainText(blame);

      // the same deadline task is on Now under Any time, and its row there is the same occurrence
      await openNow(page);
      await expect(
        now.section(page, "Any time").getByRole("link", { name: "Passport deadline", exact: true }),
      ).toBeVisible();
      await expect(now.section(page, "Today").getByRole("link", { name: "Due today", exact: true })).toBeVisible();
    });

    signedIn(
      "shows the heading of each date, how far it is, and 'Tomorrow' for the first",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const dates = [1, 2, 9, 16, 23, 35].map((days) => addDays(today, days));
        for (const date of dates)
          await createTask(context.request, { title: `Job ${date}`, when: { mode: "scheduledDay", date } });
        await open(page);
        const away = ["this week", "next week", "in two weeks", "in three weeks", "in four weeks", "in five weeks"];
        await expect(page.getByRole("heading", { level: 2, name: /^Tomorrow/ })).toHaveCount(1);
        for (const date of dates) {
          const section = page.locator("section").filter({ has: up.rowsOf(page, date) });
          const heading = section.getByRole("heading", { level: 2 });
          const first = date === dates[0];
          await expect(heading).toContainText(first ? "Tomorrow" : new RegExp(`^${weekdayOf(date)}`, "i"));
          const weeks = weeksAfter(today, date);
          // under the weekday, the date and how far it is (a Monday to Sunday week, not seven days)
          await expect(section.locator(":scope > div").first()).toContainText(
            first ? longDayMonth(date) : away[weeks]!,
            { ignoreCase: true },
          );
        }
        await expect(page.getByText(/That is everything planned to/)).toBeVisible();
      },
    );

    signedIn(
      "orders a date by time of day, then by creation, in 12-hour and in 24-hour format",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const date = addDays(today, 2);
        await createTimed(context.request, "Zulu no time", date);
        await createTimed(context.request, "Yankee evening", date, "18:00");
        await createTimed(context.request, "X-ray early", date, "07:30");
        await createTimed(context.request, "Whiskey no time", date);
        await createTimed(context.request, "Victor noon", date, "12:00");
        await createTimed(context.request, "Uniform noon", date, "12:00");
        await createTimed(context.request, "Tango past midnight", date, "00:05");
        const order = [
          "Tango past midnight",
          "X-ray early",
          "Victor noon",
          "Uniform noon",
          "Yankee evening",
          "Zulu no time",
          "Whiskey no time",
        ];
        await open(page);
        expect((await up.listed(page))[date]).toEqual(order);
        await expect(up.time(up.row(page, date, "Tango past midnight"))).toHaveText("12:05 AM");
        await expect(up.time(up.row(page, date, "X-ray early"))).toHaveText("7:30 AM");
        await expect(up.time(up.row(page, date, "Victor noon"))).toHaveText("12:00 PM");
        await expect(up.time(up.row(page, date, "Yankee evening"))).toHaveText("6:00 PM");
        await expect(up.time(up.row(page, date, "Zulu no time"))).toHaveCount(0);

        await house(page);
        await chooseFormat(page, "24-hour");
        await goToUpcoming(page);
        await expect(page.getByRole("heading", { level: 1, name: "Upcoming", exact: true })).toBeVisible();
        await expect(up.time(up.row(page, date, "Tango past midnight"))).toHaveText("00:05");
        await expect(up.time(up.row(page, date, "X-ray early"))).toHaveText("07:30");
        await expect(up.time(up.row(page, date, "Victor noon"))).toHaveText("12:00");
        await expect(up.time(up.row(page, date, "Yankee evening"))).toHaveText("18:00");
        expect((await up.listed(page))[date]).toEqual(order);
      },
    );

    signedIn(
      "a task that is on Now today has only plain rows here; the nearest date of a later one can be acted on",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const day = (days: number) => addDays(today, days);
        await createCalendar(context.request, { title: "Sweep daily", rule: daily });
        await createCalendar(context.request, { title: "Water weekly", rule: weekly(day(2)) });
        await open(page);
        for (let at = 1; at <= 35; at++) await expect(up.row(page, day(at), "Sweep daily")).toHaveCount(1);
        await expect(page.getByRole("checkbox", { name: "Done early: Sweep daily" })).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Discard: Sweep daily" })).toHaveCount(0);

        await expect(up.check(page, day(2), "Water weekly")).toBeVisible();
        await expect(up.discard(page, day(2), "Water weekly")).toBeVisible();
        for (let at = 9; at <= 30; at += 7) {
          await expect(up.row(page, day(at), "Water weekly")).toHaveCount(1);
          await expect(up.row(page, day(at), "Water weekly").getByRole("checkbox")).toHaveCount(0);
          await expect(up.row(page, day(at), "Water weekly").getByRole("button", { name: /^Discard/ })).toHaveCount(0);
        }
        await expect(page.getByRole("checkbox", { name: "Done early: Water weekly" })).toHaveCount(1);
        // the title opens the editor
        await up.title(page, day(9), "Water weekly").click();
        await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}$/);
      },
    );

    signedIn(
      "completed early, a calendar task shows 'Next one on', its following date becomes the one to act on, and Undo puts both back",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const day = (days: number) => addDays(today, days);
        await createCalendar(context.request, { title: "Water weekly", rule: weekly(day(2)) });
        await openFrozen(page);
        const first = day(2);
        const second = day(9);

        const completed = answerOf(page, "complete");
        await up.check(page, first, "Water weekly").click();
        expect((await completed).status()).toBe(200);
        await expect(up.row(page, first, "Water weekly")).toContainText(`Next one on ${shortDay(second, today)}`);
        await expect(up.undoDone(page, first, "Water weekly")).toBeVisible();
        // the following date, already listed, can now be acted on
        await expect(up.check(page, second, "Water weekly")).toBeVisible();
        await expect(up.discard(page, second, "Water weekly")).toBeVisible();

        const undone = answerOf(page, "undo");
        await up.undoDone(page, first, "Water weekly").click();
        expect((await undone).status()).toBe(204);
        await expect(up.check(page, first, "Water weekly")).toBeVisible();
        await expect(up.row(page, first, "Water weekly")).not.toContainText("Next one on");
        await expect(up.row(page, second, "Water weekly").getByRole("checkbox")).toHaveCount(0);
        await expect(up.row(page, second, "Water weekly").getByRole("button", { name: /^Discard/ })).toHaveCount(0);

        // done again, and left alone: the row leaves after its 6 seconds and the next date stays, now acted on
        const again = answerOf(page, "complete");
        await up.check(page, first, "Water weekly").click();
        expect((await again).status()).toBe(200);
        await clock.advance(page, undoMs + foldMs);
        await expect(up.row(page, first, "Water weekly")).toHaveCount(0);
        await expect(up.check(page, second, "Water weekly")).toBeVisible();
        await reload(page);
        await expect(up.row(page, first, "Water weekly")).toHaveCount(0);
        await expect(up.check(page, second, "Water weekly")).toBeVisible();
        await expect(page.getByRole("main")).not.toContainText(blame);
      },
    );

    signedIn(
      "discarded early, a calendar task keeps its following date, which Undo takes back",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const day = (days: number) => addDays(today, days);
        await createCalendar(context.request, { title: "Water weekly", rule: weekly(day(3)) });
        await createTask(context.request, { title: "Solo errand", when: { mode: "scheduledDay", date: day(1) } });
        await openFrozen(page);
        const first = day(3);
        const second = day(10);

        const discarded = answerOf(page, "discard");
        await up.discard(page, first, "Water weekly").click();
        expect((await discarded).status()).toBe(200);
        await expect(up.undoDiscard(page, first, "Water weekly")).toBeVisible();
        await expect(up.row(page, first, "Water weekly")).toContainText(`Next one on ${shortDay(second, today)}`);
        await expect(up.check(page, second, "Water weekly")).toBeVisible();
        const undone = answerOf(page, "undo");
        await up.undoDiscard(page, first, "Water weekly").click();
        expect((await undone).status()).toBe(204);
        await expect(up.discard(page, first, "Water weekly")).toBeVisible();
        await expect(up.row(page, second, "Water weekly").getByRole("checkbox")).toHaveCount(0);

        // a one-off simply leaves, without a "Next one on"
        await up.check(page, day(1), "Solo errand").click();
        await expect(up.undoDone(page, day(1), "Solo errand")).toBeVisible();
        await expect(up.row(page, day(1), "Solo errand")).not.toContainText("Next one on");
        await clock.advance(page, undoMs + foldMs);
        await expect(up.row(page, day(1), "Solo errand")).toHaveCount(0);
        await expect(page.getByRole("main")).not.toContainText(blame);
      },
    );

    signedIn(
      "a task that repeats after completion, done early, comes back one interval after today and Undo takes it back",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const day = (days: number) => addDays(today, days);
        await createRepeating(context.request, {
          title: "Descale the kettle",
          every: 2,
          unit: "weeks",
          firstDue: day(3),
        });
        await openFrozen(page);
        await expect(up.rowsOf(page, day(3))).toHaveCount(1);
        await expect(up.row(page, day(3), "Descale the kettle")).toContainText("Every 2 weeks after it's done");

        await up.check(page, day(3), "Descale the kettle").click();
        await expect(up.row(page, day(3), "Descale the kettle")).toContainText(
          `Next one on ${shortDay(day(14), today)}`,
        );
        // listed on its new date at once, as the one that can be acted on, while its old row waits for Undo
        await expect(up.check(page, day(14), "Descale the kettle")).toBeVisible();
        const undone = answerOf(page, "undo");
        await up.undoDone(page, day(3), "Descale the kettle").click();
        expect((await undone).status()).toBe(204);
        await expect(up.check(page, day(3), "Descale the kettle")).toBeVisible();
        await expect(up.row(page, day(14), "Descale the kettle")).toHaveCount(0);

        await up.check(page, day(3), "Descale the kettle").click();
        await clock.advance(page, undoMs + foldMs);
        await expect(up.row(page, day(3), "Descale the kettle")).toHaveCount(0);
        await expect(up.check(page, day(14), "Descale the kettle")).toBeVisible();
        await expect(up.rowsOf(page, day(14))).toHaveCount(1);
      },
    );

    signedIn(
      "a deadline task is on Now and on Upcoming, and acting on either is the same occurrence",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const deadline = addDays(today, 6);
        await createTask(context.request, { title: "File the form", when: { mode: "deadline", date: deadline } });
        await openFrozen(page);
        await expect(up.row(page, deadline, "File the form")).toContainText("Deadline");
        await up.check(page, deadline, "File the form").click();
        await expect(up.undoDone(page, deadline, "File the form")).toBeVisible();
        await clock.advance(page, undoMs + foldMs);
        await expect(up.row(page, deadline, "File the form")).toHaveCount(0);
        await page.clock.resume();
        await openNow(page);
        await expect(now.row(page, "File the form")).toHaveCount(0);
      },
    );

    signedIn(
      "a double click on an Upcoming checkbox sends one request, and so does a double press of Space on it",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        await createTask(context.request, {
          title: "Hotel double",
          when: { mode: "scheduledDay", date: addDays(today, 2) },
        });
        await createTask(context.request, {
          title: "India double",
          when: { mode: "scheduledDay", date: addDays(today, 3) },
        });
        await createTask(context.request, {
          title: "Juliet bystander",
          when: { mode: "scheduledDay", date: addDays(today, 3) },
        });
        await clock.install(page);
        await open(page);
        await clock.freeze(page);
        const sent = writes(page);
        const answer = answerOf(page, "complete");
        await up.check(page, addDays(today, 2), "Hotel double").dblclick();
        expect((await answer).status()).toBe(200);
        await expect(up.undoDone(page, addDays(today, 2), "Hotel double")).toBeVisible();
        expect(await settled(page)).toBe(200);
        expect(sent.calls).toEqual(["POST /api/v1/occurrences/:id/complete"]);

        sent.clear();
        const completed = answerOf(page, "complete");
        await up.check(page, addDays(today, 3), "India double").focus();
        await page.keyboard.press("Space");
        await page.keyboard.press("Space");
        expect((await completed).status()).toBe(200);
        await expect(up.undoDone(page, addDays(today, 3), "India double")).toBeVisible();
        expect(await settled(page)).toBe(200);
        expect(sent.calls).toEqual(["POST /api/v1/occurrences/:id/complete"]);
        await expect(up.check(page, addDays(today, 3), "Juliet bystander")).toBeVisible();
      },
    );

    signedIn(
      "pressing Enter on Discard discards once, and Undo takes the keyboard's place",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const date = addDays(today, 2);
        await createTask(context.request, { title: "Kilo discard", when: { mode: "scheduledDay", date } });
        await clock.install(page);
        await open(page);
        await clock.freeze(page);
        const sent = writes(page);
        const discarded = answerOf(page, "discard");
        await up.discard(page, date, "Kilo discard").focus();
        await page.keyboard.press("Enter");
        expect((await discarded).status()).toBe(200);
        await expect(up.undoDiscard(page, date, "Kilo discard")).toBeFocused();
        expect(await settled(page)).toBe(200);
        expect(sent.calls).toEqual(["POST /api/v1/occurrences/:id/discard"]);
      },
    );

    signedIn(
      "every screen is quiet about missed work: nothing late, no alarm words, after acting and after days pass",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        await createCalendar(context.request, { title: "Water weekly", rule: weekly(addDays(today, 2)) });
        await createTask(context.request, {
          title: "One errand",
          when: { mode: "scheduledDay", date: addDays(today, 4) },
        });
        await openFrozen(page);
        await up.discard(page, addDays(today, 4), "One errand").click();
        await expect(up.undoDiscard(page, addDays(today, 4), "One errand")).toBeVisible();
        await up.check(page, addDays(today, 2), "Water weekly").click();
        await expect(up.undoDone(page, addDays(today, 2), "Water weekly")).toBeVisible();
        // "discarded" is said for the member's own press, as on Now: the announcement is for a screen reader only
        const visible = await page.getByRole("main").innerText();
        expect(visible).not.toMatch(/missed|\blate\b|overdue|expired|superseded|replaced|streak|you didn't/i);
        await clock.advance(page, undoMs + foldMs);
        expect(await page.getByRole("main").innerText()).not.toMatch(blame);
      },
    );
  });
}

signedIn.describe("Upcoming on a computer", () => {
  signedIn.use({ viewport: computer });

  signedIn(
    "the how-to-try-it path: repeating tasks, jump by the calendar, complete one early and the next date stays",
    async ({ page, context }) => {
      const today = await householdToday(context.request);
      const day = (days: number) => addDays(today, days);
      await createCalendar(context.request, { title: "Take the bins out", rule: weekly(day(2)) });
      await createCalendar(context.request, {
        title: "Clean the oven",
        rule: { pattern: "interval", every: 3, unit: "weeks" },
        from: day(5),
      });
      await createRepeating(context.request, {
        title: "Change the filter",
        every: 1,
        unit: "months",
        firstDue: day(11),
      });
      await createTask(context.request, { title: "Pay the plumber", when: { mode: "scheduledDay", date: day(34) } });
      await openFrozen(page);

      // the calendar: raised days for dates with something planned, plain for the rest, today lit and opening Now
      const calendar = page.getByRole("navigation", { name: "Calendar" });
      await expect(calendar).toBeVisible();
      await expect(up.calendarKey(page, day(2))).toBeVisible();
      await expect(up.calendarKey(page, day(34))).toBeVisible();
      await expect(up.calendarKey(page, day(3))).toHaveCount(0);
      await expect(calendar.getByText(`${longDay(day(3))}, nothing planned`)).toBeAttached();
      await expect(calendar.getByRole("link", { name: /^Today,/ })).toHaveAttribute("href", "/now");

      // pressing a key moves the list, and the keyboard, to that date
      await up.calendarKey(page, day(34)).click();
      const heading = page
        .locator("section")
        .filter({ has: up.rowsOf(page, day(34)) })
        .getByRole("heading", { level: 2 });
      await expect(heading).toBeFocused();
      await expect(heading).toBeInViewport();
      // and by keyboard alone
      await up.calendarKey(page, day(11)).focus();
      await page.keyboard.press("Enter");
      await expect(
        page
          .locator("section")
          .filter({ has: up.rowsOf(page, day(11)) })
          .getByRole("heading", { level: 2 }),
      ).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(up.row(page, day(11), "Change the filter").locator(":focus")).toHaveCount(1);

      // completed early: the following date stays on its calendar and becomes the one to act on
      const first = day(2);
      const second = day(9);
      await up.check(page, first, "Take the bins out").click();
      await expect(up.row(page, first, "Take the bins out")).toContainText(`Next one on ${shortDay(second, today)}`);
      await expect(up.check(page, second, "Take the bins out")).toBeVisible();
      await clock.advance(page, undoMs + foldMs);
      await expect(up.row(page, first, "Take the bins out")).toHaveCount(0);
      await expect(up.row(page, second, "Take the bins out")).toHaveCount(1);
      await expect(up.calendarKey(page, second)).toBeVisible();
    },
  );

  signedIn(
    "the calendar covers the weeks of the window, Monday to Sunday, and a day with nothing is not a key",
    async ({ page, context }) => {
      const today = await householdToday(context.request);
      await createTask(context.request, {
        title: "Only job",
        when: { mode: "scheduledDay", date: addDays(today, 10) },
      });
      await open(page);
      const calendar = page.getByRole("navigation", { name: "Calendar" });
      await expect(calendar.getByRole("button")).toHaveCount(1);
      await expect(calendar.getByRole("link")).toHaveCount(1);
      for (const letters of ["MO", "TU", "WE", "TH", "FR", "SA", "SU"])
        await expect(calendar.getByText(new RegExp(`^${letters}$`, "i"))).toBeVisible();
      // every day of the window is named for a screen reader, and none beyond it
      for (let at = 1; at <= 35; at++) {
        const date = addDays(today, at);
        await expect(
          at === 10 ? up.calendarKey(page, date) : calendar.getByText(`${longDay(date)}, nothing planned`),
        ).toBeAttached();
      }
      await expect(calendar.getByText(longDay(addDays(today, 36)))).toHaveCount(0);
      await calendar.getByRole("link", { name: /^Today,/ }).click();
      await expect(page).toHaveURL(/\/now$/);
    },
  );
});

signedIn.describe("Upcoming on a phone", () => {
  signedIn.use({ viewport: phone });

  signedIn(
    "has no calendar, and a date's heading stays at the top while its rows are read",
    async ({ page, context }) => {
      const today = await householdToday(context.request);
      const date = addDays(today, 3);
      for (let at = 1; at <= 14; at++)
        await createTask(context.request, {
          title: `Chore ${String(at).padStart(2, "0")}`,
          when: { mode: "scheduledDay", date },
        });
      await createTask(context.request, {
        title: "Later chore",
        when: { mode: "scheduledDay", date: addDays(today, 9) },
      });
      await open(page);
      await expect(page.getByRole("navigation", { name: "Calendar" })).toBeHidden();
      const section = page.locator("section").filter({ has: up.rowsOf(page, date) });
      const head = section.locator(":scope > div").first();
      await expect(head).toHaveCSS("position", "sticky");
      await up.row(page, date, "Chore 12").scrollIntoViewIfNeeded();
      await page.mouse.wheel(0, 300);
      await expect.poll(async () => (await head.boundingBox())?.y ?? 9999).toBeLessThan(80);
      await expect(head).toBeInViewport();
    },
  );

  signedIn("fits at 320px without scrolling sideways, with a long title", async ({ page, context }) => {
    const today = await householdToday(context.request);
    const room = await createRoom(context.request, "A rather long room name for the scullery");
    await createTask(context.request, {
      title: "Mm ".repeat(20) + "w".repeat(60),
      when: { mode: "scheduledDay", date: addDays(today, 2) },
      roomId: room.id,
    });
    await page.setViewportSize({ width: 320, height: 700 });
    await open(page);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
    ).toBe(true);
  });
});

signedIn.describe("Upcoming is read from the editor and back", () => {
  signedIn.use({ viewport: computer });

  signedIn(
    "a task opened from Upcoming returns there after saving for a later day and after cancelling; from Now it goes to Now",
    async ({ page, context }) => {
      const today = await householdToday(context.request);
      const day = (days: number) => addDays(today, days);
      await createTask(context.request, { title: "Move me", when: { mode: "scheduledDay", date: day(3) } });
      await createTask(context.request, { title: "From now", when: { mode: "scheduledDay", date: today } });
      await open(page);
      await up.title(page, day(3), "Move me").click();
      await editor.date(page).fill(day(20));
      const saved = answerOfSave(page, "PUT");
      await editor.save(page).click();
      expect((await saved).status()).toBe(200);
      await expect(page).toHaveURL(/\/upcoming$/);
      await expect(page.getByText(/Saved\. It will show on Now on/)).toHaveCount(0);
      await expect(up.row(page, day(20), "Move me")).toBeVisible();
      await expect(up.row(page, day(3), "Move me")).toHaveCount(0);

      await up.title(page, day(20), "Move me").click();
      await page.getByRole("link", { name: "Cancel" }).click();
      await expect(page).toHaveURL(/\/upcoming$/);
      await expect(up.row(page, day(20), "Move me")).toBeVisible();

      // from Now, a task saved for a later day still goes to Now, with the note
      await openNow(page);
      await now.title(page, "From now").click();
      await editor.date(page).fill(day(5));
      await editor.save(page).click();
      await expect(page).toHaveURL(/\/now$/);
      await expect(page.getByText(`Saved. It will show on Now on ${longDay(day(5))}.`)).toBeVisible();
    },
  );
});

signedIn.describe("Upcoming stays current", () => {
  signedIn.use({ viewport: computer });

  signedIn(
    "every change made in one window reaches a second window without a reload",
    async ({ context, browser, member }) => {
      const today = await householdToday(context.request);
      const day = (days: number) => addDays(today, days);
      const request = context.request;
      const kitchen = await createRoom(request, "Kitchen");
      const other = await newBrowserContext(browser, { viewport: computer });
      try {
        const peer = await other.newPage();
        const live = observeLive(peer);
        await signInAs(peer, member);
        await open(peer);
        await live.connected();
        const document = await peer.evaluate(() => performance.timeOrigin);

        // created
        const created = await request.post("/api/v1/tasks", {
          data: {
            title: "Polish the taps",
            schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: day(4) } },
            room_id: kitchen.id,
          },
        });
        expect(created.status(), await created.text()).toBe(201);
        const task = (await created.json()) as { id: string };
        await expect(up.row(peer, day(4), "Polish the taps")).toContainText("Kitchen");

        // a room renamed
        expect((await request.patch(`/api/v1/rooms/${kitchen.id}`, { data: { name: "Scullery" } })).status()).toBe(200);
        await expect(up.row(peer, day(4), "Polish the taps")).toContainText("Scullery");
        await expect(up.row(peer, day(4), "Polish the taps")).not.toContainText("Kitchen");

        // edited, moved to another date
        const edited = await request.put(`/api/v1/tasks/${task.id}`, {
          data: {
            title: "Polish the taps well",
            schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: day(6) } },
            room_id: kitchen.id,
          },
        });
        expect(edited.status(), await edited.text()).toBe(200);
        await expect(up.row(peer, day(6), "Polish the taps well")).toBeVisible();
        await expect(up.row(peer, day(4), "Polish the taps")).toHaveCount(0);

        // completed: the row leaves the other window; undone: it comes back
        const occurrence = async () =>
          (await readUpcoming(request)).days.flatMap((one) => one.entries).find((entry) => entry.task_id === task.id)!
            .occurrence_id!;
        let id = await occurrence();
        expect((await request.post(`/api/v1/occurrences/${id}/complete`)).status()).toBe(200);
        await expect(up.row(peer, day(6), "Polish the taps well")).toHaveCount(0);
        expect((await request.post(`/api/v1/occurrences/${id}/undo`)).status()).toBe(204);
        await expect(up.row(peer, day(6), "Polish the taps well")).toHaveCount(1);

        // discarded: gone; nothing is said about it
        id = await occurrence();
        expect((await request.post(`/api/v1/occurrences/${id}/discard`)).status()).toBe(200);
        await expect(up.row(peer, day(6), "Polish the taps well")).toHaveCount(0);
        await expect(peer.getByRole("main")).not.toContainText(/discard/i);
        expect((await request.post(`/api/v1/occurrences/${id}/undo`)).status()).toBe(204);
        await expect(up.row(peer, day(6), "Polish the taps well")).toHaveCount(1);

        // a calendar task completed in the first window: the second one sees its following date become the one to act on
        await createCalendar(request, { title: "Water weekly", rule: weekly(day(2)) });
        await expect(up.check(peer, day(2), "Water weekly")).toBeVisible();
        const window = await readUpcoming(request);
        const waterId = window.tasks.find((one) => one.title === "Water weekly")!.id;
        const water = window.days
          .flatMap((one) => one.entries)
          .find((entry) => entry.task_id === waterId && entry.actionable)!;
        expect((await request.post(`/api/v1/occurrences/${water.occurrence_id}/complete`)).status()).toBe(200);
        await expect(up.row(peer, day(2), "Water weekly")).toHaveCount(0);
        await expect(up.check(peer, day(9), "Water weekly")).toBeVisible();

        expect(await peer.evaluate(() => performance.timeOrigin)).toBe(document);
      } finally {
        await other.close();
      }
    },
  );

  signedIn(
    "a second household sees none of it, and a member who joins sees the household's rows",
    async ({ page, context, browser }) => {
      const today = await householdToday(context.request);
      await createTask(context.request, {
        title: "Ours alone",
        when: { mode: "scheduledDay", date: addDays(today, 2) },
      });
      const email = uniqueEmail("upcoming-join");
      await invite(context.request, "Alex", email);
      const mail = await waitForInviteMail(email);
      const other = await newBrowserContext(browser, { viewport: computer });
      try {
        const joined = await other.newPage();
        await join(joined, mail.link!);
        await open(joined);
        await expect(up.row(joined, addDays(today, 2), "Ours alone")).toBeVisible();
      } finally {
        await other.close();
      }
      // a household of its own, in the same time zone
      const stranger = await newBrowserContext(browser, { viewport: computer });
      try {
        const { createMember } = await import("./support");
        const { calmTimeZone } = await import("./tasks");
        await createMember(stranger.request, { name: "Robin", timeZone: calmTimeZone() });
        const alien = await stranger.newPage();
        await open(alien);
        await expect(alien.getByText("Nothing coming up", { exact: true })).toBeVisible();
        await expect(alien.getByText("Ours alone")).toHaveCount(0);
      } finally {
        await stranger.close();
      }
      await open(page);
      await expect(up.row(page, addDays(today, 2), "Ours alone")).toBeVisible();
    },
  );
});

for (const [code, name] of [
  ["fr", "Français"],
  ["es", "Español"],
] as const) {
  signedIn.describe(`Upcoming in ${name}`, () => {
    signedIn.use({ viewport: { width: 320, height: 700 } });

    signedIn(`reads in ${name} at 320px without scrolling sideways`, async ({ page, context }) => {
      const today = await householdToday(context.request);
      await createCalendar(context.request, { title: "Water weekly", rule: weekly(addDays(today, 2)) });
      await createTask(context.request, { title: "Passport", when: { mode: "deadline", date: addDays(today, 12) } });
      await page.goto("/house");
      await chooseLanguageAndSave(page, name);
      await expect(page.locator("html")).toHaveAttribute("lang", code);
      await page.locator('nav a[href="/upcoming"]:visible').click();
      await expect(
        page.getByRole("heading", { level: 1, name: words(code, "screens.upcoming.title"), exact: true }),
      ).toBeVisible();
      await expect(up.rowsOf(page, addDays(today, 2))).toHaveCount(1);
      await expect(
        page.getByRole("checkbox", {
          name: words(code, "screens.upcoming.doneEarly").replace("{{title}}", "Water weekly"),
        }),
      ).toBeVisible();
      await expect(page.getByText(words(code, "screens.upcoming.metaDeadline"))).toBeVisible();
      await expect(page.getByText(words(code, "screens.upcoming.tomorrow"), { exact: true })).toHaveCount(0);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
      ).toBe(true);
      // the text is translated: no English key left on the screen
      await expect(page.getByRole("main")).not.toContainText(/Upcoming|Nothing coming up|Done early|Deadline/);
    });
  });
}
