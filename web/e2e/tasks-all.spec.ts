import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { calmTimeZone } from "./tasks";
import { chooseLanguageAndSave, createMember, expect, newBrowserContext, words } from "./support";
import {
  addDays,
  computer,
  createRepeating,
  createRoom,
  createTask,
  householdToday,
  letDaysPass,
  now,
  observeLive,
  openNow,
  phone,
  shortDay,
  signedIn,
  signInAs,
} from "./tasks";

/**
 * The All tasks screen: Running and Paused, when each task is next, Find, Sort, and pausing, resuming and deleting from
 * the editor. Every date is counted from the household's day, read from the server (the zone is one in which it is far
 * from midnight), so nothing depends on the machine's clock, zone or locale.
 */

const weekdayNames = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const weekdayOf = (day: string) => weekdayNames[new Date(`${day}T00:00:00Z`).getUTCDay()]!;

/** Words that would say a day was missed, that something was dropped, or since when a task is paused. None may appear. */
const blame =
  /missed|\blate\b|overdue|expired|superseded|replaced|dropped|streak|you didn't|not done|discarded|\bsince\b|paused (on|since|by)/i;

async function createCalendar(
  request: APIRequestContext,
  task: { title: string; rule: object; from?: string; time?: string },
) {
  const today = await householdToday(request);
  const response = await request.post("/api/v1/tasks", {
    data: {
      title: task.title,
      schedule: { kind: "calendar", from: task.from ?? today, rule: task.rule },
      ...(task.time ? { time_of_day: task.time } : {}),
    },
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as { id: string; title: string };
}

async function createTimedOneOff(request: APIRequestContext, title: string, date: string, time: string) {
  const response = await request.post("/api/v1/tasks", {
    data: { title, schedule: { kind: "oneOff", when: { mode: "scheduledDay", date } }, time_of_day: time },
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as { id: string };
}

const weekly = (day: string) => ({ pattern: "weekdays", every: 1, weekdays: [weekdayOf(day)] });
const daily = { pattern: "interval", every: 1, unit: "days" };

async function pause(request: APIRequestContext, id: string) {
  const response = await request.post(`/api/v1/tasks/${id}/pause`);
  expect(response.status(), await response.text()).toBe(200);
}

/** The All tasks screen's parts. */
const all = {
  running: (page: Page) => page.getByRole("region", { name: "Running", exact: true }),
  paused: (page: Page) => page.getByRole("region", { name: "Paused", exact: true }),
  row: (page: Page, title: string) =>
    page.locator("main li").filter({ has: page.getByRole("link", { name: title, exact: true }) }),
  titles: (section: Locator) =>
    section.locator("li").evaluateAll((items) => items.map((item) => item.querySelector("a")?.textContent ?? "")),
  find: (page: Page) => page.getByRole("searchbox", { name: "Find" }),
  sort: (page: Page, name: "Next date" | "A to Z") =>
    page.locator("label").filter({ has: page.getByRole("radio", { name, exact: true }) }),
  edit: (page: Page, title: string) => page.getByRole("link", { name: `Edit ${title}`, exact: true }),
  time: (row: Locator) => row.locator("time[datetime*=':']"),
};

async function open(page: Page) {
  await page.goto("/tasks");
  await expect(page.getByRole("heading", { level: 1, name: "All tasks", exact: true })).toBeVisible();
  await expect(page.getByText("Loading the tasks…")).toHaveCount(0);
}

const lifeSwitch = (page: Page) => page.getByRole("switch", { name: "Paused", exact: true });
const pressSwitch = (page: Page) =>
  page
    .locator("label")
    .filter({ has: lifeSwitch(page) })
    .click();
const answerOfLife = (page: Page, action: "pause" | "resume") =>
  page.waitForResponse(
    (response) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith(`/${action}`),
  );

async function setTimeFormat(request: APIRequestContext, format: "h12" | "h24") {
  const response = await request.patch("/api/v1/me", { data: { time_format: format } });
  expect(response.status(), await response.text()).toBe(200);
}

const noSideScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

for (const viewport of [phone, computer]) {
  signedIn.describe(`All tasks at ${viewport.width}px`, () => {
    signedIn.use({ viewport });

    signedIn("says plainly that there are no tasks yet, and offers to add one", async ({ page }) => {
      await open(page);
      await expect(page.getByText("No tasks yet", { exact: true })).toBeVisible();
      await expect(all.find(page)).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Add task" }).filter({ visible: true }).first()).toBeVisible();
      await page.getByRole("main").getByRole("link", { name: "Add task" }).first().click();
      await expect(page).toHaveURL(/\/tasks\/new$/);
      // reached from the navigation too
      await page.goto("/now");
      await page.locator('nav a[href="/tasks"]:visible').click();
      await expect(page.getByRole("heading", { level: 1, name: "All tasks", exact: true })).toBeVisible();
      await expect(page.getByRole("main")).not.toContainText(blame);
    });

    signedIn(
      "shows each kind of task with its schedule and when it is next, and the paused ones apart",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const kitchen = await createRoom(context.request, "Kitchen");
        const tomorrow = addDays(today, 1);
        const later = addDays(today, 9);
        const deadline = addDays(today, 20);

        await createTask(context.request, { title: "Today oneoff" });
        const stale = await createTask(context.request, {
          title: "Earlier oneoff",
          when: { mode: "scheduledDay", date: addDays(today, 0) },
        });
        await letDaysPass(context.request, stale.id, 2);
        await createTask(context.request, { title: "Tomorrow oneoff", when: { mode: "scheduledDay", date: tomorrow } });
        await createTask(context.request, {
          title: "Later oneoff",
          when: { mode: "scheduledDay", date: later },
          roomId: kitchen.id,
        });
        await createTask(context.request, { title: "Deadline oneoff", when: { mode: "deadline", date: deadline } });
        await createTask(context.request, { title: "Anytime oneoff", when: { mode: "noDate" } });
        await createRepeating(context.request, {
          title: "Fortnightly after",
          every: 2,
          unit: "weeks",
          firstDue: today,
        });
        await createCalendar(context.request, { title: "Weekly calendar", rule: weekly(addDays(today, 3)) });
        const resting = await createRepeating(context.request, { title: "Resting after", every: 1, unit: "months" });
        await pause(context.request, resting.id);
        const restingCal = await createCalendar(context.request, { title: "Resting calendar", rule: daily });
        await pause(context.request, restingCal.id);
        // a finished one-off (completed from Now) and a discarded one are not listed anywhere
        const done = await createTask(context.request, { title: "Completed oneoff" });
        const occurrences = await (await context.request.get("/api/v1/now")).json();
        const occ = (occurrences.due_today as { task_id: string; occurrence_id: string }[]).find(
          (one) => one.task_id === done.id,
        )!;
        expect((await context.request.post(`/api/v1/occurrences/${occ.occurrence_id}/complete`)).status()).toBeLessThan(
          300,
        );

        await open(page);
        const running = all.running(page);
        await expect(running).toBeVisible();

        const next = (title: string) => all.row(page, title);
        await expect(next("Today oneoff")).toContainText("Today");
        await expect(next("Today oneoff")).toContainText("One-off");
        await expect(next("Earlier oneoff")).toContainText("On the list now");
        await expect(next("Tomorrow oneoff")).toContainText("Tomorrow");
        await expect(next("Later oneoff")).toContainText(shortDay(later, today));
        await expect(next("Later oneoff")).toContainText("Kitchen");
        await expect(next("Deadline oneoff")).toContainText(`By ${shortDay(deadline, today)}`);
        await expect(next("Anytime oneoff")).toContainText("Any time");
        await expect(next("Fortnightly after")).toContainText("Every 2 weeks after it's done");
        await expect(next("Fortnightly after")).toContainText("Today");
        await expect(next("Weekly calendar")).toContainText(shortDay(addDays(today, 3), today));

        // the order is the server's: today, then the list from earlier days, then dates, then no date last
        const order = await all.titles(running);
        expect(order.indexOf("Earlier oneoff")).toBeGreaterThan(
          Math.max(order.indexOf("Today oneoff"), order.indexOf("Fortnightly after")),
        );
        expect(order.indexOf("Tomorrow oneoff")).toBeGreaterThan(order.indexOf("Earlier oneoff"));
        expect(order.indexOf("Weekly calendar")).toBeGreaterThan(order.indexOf("Tomorrow oneoff"));
        expect(order.indexOf("Later oneoff")).toBeGreaterThan(order.indexOf("Weekly calendar"));
        expect(order.indexOf("Deadline oneoff")).toBeGreaterThan(order.indexOf("Later oneoff"));
        expect(order[order.length - 1]).toBe("Anytime oneoff");
        expect(order).toHaveLength(8);

        // Paused: apart, A to Z, with the tag and nothing else
        const paused = all.paused(page);
        await expect(paused).toBeVisible();
        await expect(paused).toContainText("Nothing new until resumed");
        expect(await all.titles(paused)).toEqual(["Resting after", "Resting calendar"]);
        await expect(all.row(page, "Resting after")).toContainText("Paused");
        await expect(all.row(page, "Resting after")).not.toContainText(/Today|Tomorrow|Any time|On the list/);
        await expect(all.time(all.row(page, "Resting calendar"))).toHaveCount(0);

        // finished tasks are nowhere, and nothing speaks of misses or of since when
        await expect(page.getByText("Completed oneoff")).toHaveCount(0);
        await expect(page.getByRole("main")).not.toContainText(blame);
        expect(await noSideScroll(page)).toBe(true);
      },
    );

    signedIn("writes the time of day in the member's format, 12-hour and 24-hour", async ({ page, context }) => {
      const today = await householdToday(context.request);
      const day = addDays(today, 2);
      await createTimedOneOff(context.request, "Early timed", day, "07:30");
      await createTimedOneOff(context.request, "Evening timed", day, "18:00");
      await createTimedOneOff(context.request, "Past midnight", day, "00:05");
      await createTask(context.request, { title: "Untimed", when: { mode: "scheduledDay", date: day } });
      await createCalendar(context.request, {
        title: "Timed calendar",
        rule: weekly(addDays(today, 4)),
        time: "12:00",
      });
      const rest = await createCalendar(context.request, { title: "Timed resting", rule: daily, time: "09:00" });
      await pause(context.request, rest.id);

      await open(page);
      await expect(all.time(all.row(page, "Early timed"))).toHaveText("7:30 AM");
      await expect(all.time(all.row(page, "Evening timed"))).toHaveText("6:00 PM");
      await expect(all.time(all.row(page, "Past midnight"))).toHaveText("12:05 AM");
      await expect(all.time(all.row(page, "Timed calendar"))).toHaveText("12:00 PM");
      await expect(all.time(all.row(page, "Untimed"))).toHaveCount(0);
      // a paused row shows no time
      await expect(all.time(all.row(page, "Timed resting"))).toHaveCount(0);
      // inside one date: the earliest time first, then those without one
      const order = await all.titles(all.running(page));
      expect(order.indexOf("Past midnight")).toBeLessThan(order.indexOf("Early timed"));
      expect(order.indexOf("Early timed")).toBeLessThan(order.indexOf("Evening timed"));
      expect(order.indexOf("Evening timed")).toBeLessThan(order.indexOf("Untimed"));

      await setTimeFormat(context.request, "h24");
      await open(page);
      await expect(all.time(all.row(page, "Early timed"))).toHaveText("07:30");
      await expect(all.time(all.row(page, "Evening timed"))).toHaveText("18:00");
      await expect(all.time(all.row(page, "Past midnight"))).toHaveText("00:05");
      await expect(all.time(all.row(page, "Timed calendar"))).toHaveText("12:00");
    });

    signedIn(
      "finds by name ignoring case and accents, in both sections, and says so when nothing matches",
      async ({ page, context }) => {
        await createTask(context.request, { title: "Éplucher les légumes" });
        await createTask(context.request, { title: "Take out the bins" });
        const resting = await createRepeating(context.request, {
          title: "Épousseter les cadres",
          every: 1,
          unit: "weeks",
        });
        await pause(context.request, resting.id);
        await open(page);
        await expect(all.row(page, "Éplucher les légumes")).toBeVisible();

        await all.find(page).fill("epluch");
        await expect(all.row(page, "Éplucher les légumes")).toBeVisible();
        await expect(all.row(page, "Take out the bins")).toHaveCount(0);
        await expect(all.row(page, "Épousseter les cadres")).toHaveCount(0);
        // the section with no match is hidden, not left empty
        await expect(all.paused(page)).toHaveCount(0);

        await all.find(page).fill("LÉGUMES");
        await expect(all.row(page, "Éplucher les légumes")).toBeVisible();
        await all.find(page).fill("EPOUS");
        await expect(all.row(page, "Épousseter les cadres")).toBeVisible();
        await expect(all.running(page)).toHaveCount(0);
        await all.find(page).fill("  bins ");
        await expect(all.row(page, "Take out the bins")).toBeVisible();

        await all.find(page).fill("zzz");
        await expect(page.getByText("No tasks match", { exact: true })).toBeVisible();
        await expect(page.getByRole("main").getByRole("listitem")).toHaveCount(0);
        await page.getByRole("button", { name: "Show every task" }).click();
        await expect(all.find(page)).toHaveValue("");
        // the key that was pressed is gone: focus goes to the "Everyone" key of the same panel
        await expect(page.getByRole("radio", { name: "Everyone", exact: true })).toBeFocused();
        await expect(all.row(page, "Take out the bins")).toBeVisible();
        await expect(all.row(page, "Épousseter les cadres")).toBeVisible();
      },
    );

    signedIn(
      "sorts Running by next date or A to Z, Paused always A to Z, and keeps the choice in the address",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        await createTask(context.request, { title: "Zebra today" });
        await createTask(context.request, {
          title: "Mango tomorrow",
          when: { mode: "scheduledDay", date: addDays(today, 1) },
        });
        await createTask(context.request, {
          title: "Émile later",
          when: { mode: "scheduledDay", date: addDays(today, 5) },
        });
        await createTask(context.request, { title: "apple anytime", when: { mode: "noDate" } });
        for (const name of ["Yarn rest", "Bobbin rest"])
          await pause(context.request, (await createRepeating(context.request, { title: name })).id);
        await open(page);
        expect(await all.titles(all.running(page))).toEqual([
          "Zebra today",
          "Mango tomorrow",
          "Émile later",
          "apple anytime",
        ]);
        expect(await all.titles(all.paused(page))).toEqual(["Bobbin rest", "Yarn rest"]);

        await all.sort(page, "A to Z").click();
        await expect(page.getByRole("radio", { name: "A to Z", exact: true })).toBeChecked();
        expect(await all.titles(all.running(page))).toEqual([
          "apple anytime",
          "Émile later",
          "Mango tomorrow",
          "Zebra today",
        ]);
        expect(await all.titles(all.paused(page))).toEqual(["Bobbin rest", "Yarn rest"]);

        // by keyboard: the arrow keys move between the two choices
        await page.getByRole("radio", { name: "A to Z", exact: true }).focus();
        await page.keyboard.press("ArrowLeft");
        await expect(page.getByRole("radio", { name: "Next date", exact: true })).toBeChecked();
        expect(await all.titles(all.running(page))).toEqual([
          "Zebra today",
          "Mango tomorrow",
          "Émile later",
          "apple anytime",
        ]);

        // The default leaves no parameter; A to Z is in the address and survives a reload.
        await expect(page).toHaveURL(/\/tasks$/);
        await all.sort(page, "A to Z").click();
        await expect(page).toHaveURL(/\/tasks\?sort=az$/);
        await page.reload();
        await expect(page.getByRole("radio", { name: "A to Z", exact: true })).toBeChecked();
        expect(await all.titles(all.running(page))).toEqual([
          "apple anytime",
          "Émile later",
          "Mango tomorrow",
          "Zebra today",
        ]);
        // an unknown value is the default
        await page.goto("/tasks?sort=sideways");
        await expect(page.getByRole("radio", { name: "Next date", exact: true })).toBeChecked();
      },
    );

    signedIn(
      "keeps Find and Sort through the editor: Edit, cancel, and the same list is back; a reload keeps them",
      async ({ page, context }) => {
        await createTask(context.request, { title: "Bins zebra" });
        await createTask(context.request, { title: "Bins apple" });
        await createTask(context.request, { title: "Mop the floor" });
        await open(page);
        await all.find(page).fill("bins");
        await all.sort(page, "A to Z").click();
        await expect(page).toHaveURL(/\/tasks\?q=bins&sort=az$/);
        await expect.poll(() => all.titles(all.running(page))).toEqual(["Bins apple", "Bins zebra"]);

        await all.edit(page, "Bins zebra").click();
        await expect(page.getByLabel("Title")).toHaveValue("Bins zebra");
        await page.getByRole("link", { name: "Cancel", exact: true }).click();
        await expect(page.getByRole("heading", { level: 1, name: "All tasks", exact: true })).toBeVisible();
        await expect(all.find(page)).toHaveValue("bins");
        await expect(page.getByRole("radio", { name: "A to Z", exact: true })).toBeChecked();
        await expect.poll(() => all.titles(all.running(page))).toEqual(["Bins apple", "Bins zebra"]);
        await expect(all.row(page, "Mop the floor")).toHaveCount(0);

        await page.reload();
        await expect(all.find(page)).toHaveValue("bins");
        await expect(page.getByRole("radio", { name: "A to Z", exact: true })).toBeChecked();
        expect(await all.titles(all.running(page))).toEqual(["Bins apple", "Bins zebra"]);
      },
    );

    signedIn(
      "a long title does not break the row, and a second household sees none of it",
      async ({ page, context, browser }) => {
        const long =
          "Descale the kettle and the coffee machine and the iron and wipe down every single shelf in the pantry";
        await createTask(context.request, { title: long });
        await open(page);
        await expect(all.row(page, long)).toBeVisible();
        expect(await noSideScroll(page)).toBe(true);

        const stranger = await newBrowserContext(browser, { viewport });
        try {
          await createMember(stranger.request, { name: "Robin", timeZone: calmTimeZone() });
          await createTask(stranger.request, { title: "Robin's own job" });
          const theirs = await stranger.newPage();
          await open(theirs);
          await expect(all.row(theirs, "Robin's own job")).toBeVisible();
          await expect(theirs.getByText(long)).toHaveCount(0);
          await expect(all.row(page, "Robin's own job")).toHaveCount(0);
          // a task of another household cannot be reached by its address either
          const mine = (await (await context.request.get("/api/v1/tasks")).json()) as { running: { id: string }[] };
          expect((await stranger.request.get(`/api/v1/tasks/${mine.running[0]!.id}`)).status()).toBe(404);
          expect((await stranger.request.delete(`/api/v1/tasks/${mine.running[0]!.id}`)).status()).toBe(404);
          expect((await stranger.request.post(`/api/v1/tasks/${mine.running[0]!.id}/pause`)).status()).toBe(404);
        } finally {
          await stranger.close();
        }
      },
    );

    signedIn(
      "how to try it: pause a task and see it leave Now and Upcoming and sit under Paused, resume it, delete another after confirming",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const target = addDays(today, 3);
        await createCalendar(context.request, { title: "Wipe the hob", rule: weekly(target) });
        await createRepeating(context.request, { title: "Descale kettle", every: 1, unit: "days", firstDue: today });
        await createTask(context.request, { title: "Fix the shelf" });
        await createRepeating(context.request, {
          title: "Sweep the porch",
          every: 1,
          unit: "months",
          firstDue: addDays(today, 6),
        });

        // pause the calendar task: it is on Upcoming now
        await page.goto("/upcoming");
        await expect(page.locator(`li[data-row-id^="${target}/"]`).filter({ hasText: "Wipe the hob" })).toBeVisible();
        await open(page);
        await all.edit(page, "Wipe the hob").click();
        await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}$/);
        await expect(page.getByRole("heading", { name: "Pause or delete" })).toBeVisible();
        await expect(lifeSwitch(page)).not.toBeChecked();
        let answered = answerOfLife(page, "pause");
        await pressSwitch(page);
        expect((await answered).status()).toBe(200);
        await expect(lifeSwitch(page)).toBeChecked();
        await expect(page.getByText("While it is paused, it is off Now and Upcoming")).toBeVisible();
        // no Undo and nothing said about it
        await expect(page.getByRole("button", { name: /^Undo/ })).toHaveCount(0);
        await expect(page.getByRole("region", { name: "Pause or delete", exact: true })).not.toContainText(blame);

        await page.goto("/upcoming");
        await expect(page.getByRole("heading", { level: 1, name: "Upcoming", exact: true })).toBeVisible();
        await expect(page.getByText("Loading what is coming up…")).toHaveCount(0);
        await expect(page.locator("li[data-row-id]").filter({ hasText: "Wipe the hob" })).toHaveCount(0);
        await expect(page.locator("li[data-row-id]").filter({ hasText: "Sweep the porch" })).toHaveCount(1);
        await open(page);
        expect(await all.titles(all.paused(page))).toEqual(["Wipe the hob"]);
        await expect(all.running(page).getByRole("link", { name: "Wipe the hob" })).toHaveCount(0);
        await expect(all.row(page, "Wipe the hob")).toContainText("Paused");

        // a task due today leaves Now when paused
        await openNow(page);
        await expect(now.row(page, "Descale kettle")).toBeVisible();
        await page.goto("/tasks");
        await all.edit(page, "Descale kettle").click();
        answered = answerOfLife(page, "pause");
        await pressSwitch(page);
        expect((await answered).status()).toBe(200);
        await openNow(page);
        await expect(now.row(page, "Descale kettle")).toHaveCount(0);
        await expect(page.getByRole("main")).not.toContainText(/Undo/);

        // resume the calendar task: its next rule date from today, back under Running and on Upcoming
        await open(page);
        await all.edit(page, "Wipe the hob").click();
        await expect(lifeSwitch(page)).toBeChecked();
        answered = answerOfLife(page, "resume");
        await pressSwitch(page);
        expect((await answered).status()).toBe(200);
        await expect(lifeSwitch(page)).not.toBeChecked();
        await open(page);
        await expect(all.running(page).getByRole("link", { name: "Wipe the hob", exact: true })).toBeVisible();
        await expect(all.row(page, "Wipe the hob")).toContainText(shortDay(target, today));
        await expect(all.row(page, "Wipe the hob")).not.toContainText("Paused");
        await page.goto("/upcoming");
        await expect(page.locator(`li[data-row-id^="${target}/"]`).filter({ hasText: "Wipe the hob" })).toBeVisible();

        // resume the after-completion task: due today, on Now
        await open(page);
        await all.edit(page, "Descale kettle").click();
        answered = answerOfLife(page, "resume");
        await pressSwitch(page);
        expect((await answered).status()).toBe(200);
        await open(page);
        await expect(all.row(page, "Descale kettle")).toContainText("Today");
        await expect(all.paused(page)).toHaveCount(0);
        await openNow(page);
        await expect(now.row(page, "Descale kettle")).toBeVisible();

        // delete another: keep it first, then delete
        await open(page);
        await all.edit(page, "Fix the shelf").click();
        await expect(lifeSwitch(page)).toHaveCount(0);
        await page.getByRole("button", { name: "Delete task", exact: true }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();
        await expect(dialog).toContainText("Fix the shelf");
        await expect(dialog).toContainText("This cannot be undone");
        await expect(dialog.getByRole("button", { name: "Keep it" })).toBeFocused();
        await dialog.getByRole("button", { name: "Keep it" }).click();
        await expect(dialog).toHaveCount(0);
        await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}$/);
        await openNow(page);
        await expect(now.row(page, "Fix the shelf")).toBeVisible();

        await open(page);
        await all.edit(page, "Fix the shelf").click();
        await page.getByRole("button", { name: "Delete task", exact: true }).click();
        await expect(page.getByRole("dialog")).toBeVisible();
        await page.getByRole("dialog").getByRole("button", { name: "Delete task", exact: true }).click();
        // the editor returns to the screen it was opened from
        await expect(page).toHaveURL(/\/tasks$/);
        await expect(page.getByRole("link", { name: "Fix the shelf" })).toHaveCount(0);
        await openNow(page);
        await expect(now.row(page, "Fix the shelf")).toHaveCount(0);
        await page.goto("/upcoming");
        await expect(page.getByRole("heading", { level: 1, name: "Upcoming", exact: true })).toBeVisible();
        await expect(page.getByText("Fix the shelf")).toHaveCount(0);
        // its address is gone too
        await page.goto("/tasks");
        await expect(page.getByText("Fix the shelf")).toHaveCount(0);
      },
    );

    signedIn(
      "a one-off task and a new task have no pause switch, and a paused task can be deleted",
      async ({ page, context }) => {
        const oneOff = await createTask(context.request, { title: "Single job" });
        await page.goto(`/tasks/${oneOff.id}`);
        await expect(page.getByRole("heading", { name: "Pause or delete" })).toBeVisible();
        await expect(lifeSwitch(page)).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Delete task", exact: true })).toBeVisible();
        await page.goto("/tasks/new");
        await expect(
          page.getByRole("heading", { name: "Title", exact: false }).or(page.getByLabel("Title")),
        ).toBeVisible();
        await expect(page.getByRole("heading", { name: "Pause or delete" })).toHaveCount(0);
        await expect(lifeSwitch(page)).toHaveCount(0);
        expect((await context.request.post(`/api/v1/tasks/${oneOff.id}/pause`)).status()).toBe(422);

        const rest = await createRepeating(context.request, { title: "Rest then go" });
        await pause(context.request, rest.id);
        await page.goto(`/tasks/${rest.id}`);
        await expect(lifeSwitch(page)).toBeChecked();
        await page.getByRole("button", { name: "Delete task", exact: true }).click();
        await page.getByRole("dialog").getByRole("button", { name: "Delete task", exact: true }).click();
        await expect(page).toHaveURL(/\/now$/);
        await open(page);
        await expect(page.getByText("Rest then go")).toHaveCount(0);
        await expect(all.paused(page)).toHaveCount(0);
      },
    );

    signedIn(
      "another window follows pausing, resuming, editing and deleting live, keeping what is typed and the sort",
      async ({ page, context, browser, member }) => {
        const today = await householdToday(context.request);
        const target = addDays(today, 2);
        const calendar = await createCalendar(context.request, { title: "Live calendar", rule: weekly(target) });
        await createTask(context.request, { title: "Live keeper" });
        const other = await newBrowserContext(browser, { viewport });
        try {
          const peer = await other.newPage();
          const live = observeLive(peer);
          await signInAs(peer, member);
          await peer.locator('nav a[href="/tasks"]:visible').click();
          await expect(all.running(peer)).toBeVisible();
          await live.connected();
          // what the second window has typed and chosen stays
          await all.sort(peer, "A to Z").click();
          await all.find(peer).fill("live");

          await page.goto(`/tasks/${calendar.id}`);
          await pressSwitch(page);
          await expect(lifeSwitch(page)).toBeChecked();
          await expect(all.paused(peer)).toBeVisible();
          expect(await all.titles(all.paused(peer))).toEqual(["Live calendar"]);
          await expect(all.running(peer).getByRole("link", { name: "Live calendar", exact: true })).toHaveCount(0);
          await expect(all.find(peer)).toHaveValue("live");
          await expect(peer.getByRole("radio", { name: "A to Z", exact: true })).toBeChecked();

          await pressSwitch(page);
          await expect(lifeSwitch(page)).not.toBeChecked();
          await expect(all.running(peer).getByRole("link", { name: "Live calendar", exact: true })).toBeVisible();
          await expect(all.paused(peer)).toHaveCount(0);
          await expect(all.row(peer, "Live calendar")).toContainText(shortDay(target, today));

          // a task created and one renamed arrive; one deleted leaves
          await createTask(context.request, { title: "Live newcomer" });
          await expect(all.row(peer, "Live newcomer")).toBeVisible();
          const renamed = await context.request.put(`/api/v1/tasks/${calendar.id}`, {
            data: { title: "Live renamed", schedule: { kind: "calendar", from: today, rule: weekly(target) } },
          });
          expect(renamed.status(), await renamed.text()).toBe(200);
          await expect(all.row(peer, "Live renamed")).toBeVisible();
          await expect(all.row(peer, "Live calendar")).toHaveCount(0);

          await page.getByRole("button", { name: "Delete task", exact: true }).click();
          await page.getByRole("dialog").getByRole("button", { name: "Delete task", exact: true }).click();
          await expect(page).toHaveURL(/\/(now|tasks)$/);
          await expect(all.row(peer, "Live renamed")).toHaveCount(0);
          await expect(all.row(peer, "Live keeper")).toBeVisible();
          await expect(peer.getByRole("main")).not.toContainText(blame);
        } finally {
          await other.close();
        }
      },
    );

    signedIn(
      "one press, one request: a real double click on the switch, the delete confirmation and Try again each send one request",
      async ({ page, context }) => {
        const created = await createRepeating(context.request, { title: "Double press" });
        const lifePath = `/api/v1/tasks/${created.id}`;
        /** Holds the answer to the matching requests, counts them, and says when the first has been caught. */
        async function hold(method: string, match: (path: string) => boolean) {
          let release: () => void = () => undefined;
          const open = new Promise<void>((resolve) => (release = resolve));
          let caught: () => void = () => undefined;
          const first = new Promise<void>((resolve) => (caught = resolve));
          const seen: string[] = [];
          await page.route("**/api/v1/**", async (route) => {
            const request = route.request();
            if (request.method() !== method || !match(new URL(request.url()).pathname)) return route.fallback();
            seen.push(request.url());
            caught();
            await open;
            await route.fallback();
          });
          return { caught: first, release: () => release(), sent: () => seen.length };
        }

        // Every request to either lifecycle endpoint, so an unintended opposite action fails the count too.
        const lifecycle: string[] = [];
        page.on("request", (request) => {
          const path = new URL(request.url()).pathname;
          if (request.method() === "POST" && (path === `${lifePath}/pause` || path === `${lifePath}/resume`))
            lifecycle.push(path.split("/").pop() ?? "");
        });

        await page.goto(`/tasks/${created.id}`);
        await expect(page.getByLabel("Title")).toHaveValue("Double press");

        // pause
        let held = await hold("POST", (path) => path === `${lifePath}/pause`);
        await page
          .locator("label")
          .filter({ has: lifeSwitch(page) })
          .dblclick();
        await held.caught;
        await expect(lifeSwitch(page)).toHaveAttribute("aria-disabled", "true");
        let answered = answerOfLife(page, "pause");
        held.release();
        expect((await answered).status()).toBe(200);
        // Settled is the switch enabled again; its checked state alone is what was asked for, and is there from the start.
        await expect(lifeSwitch(page)).toBeEnabled();
        await expect(lifeSwitch(page)).not.toHaveAttribute("aria-disabled", "true");
        await expect(lifeSwitch(page)).toBeChecked();
        expect(held.sent()).toBe(1);
        expect(lifecycle).toEqual(["pause"]);
        await page.unroute("**/api/v1/**");

        // resume
        held = await hold("POST", (path) => path === `${lifePath}/resume`);
        await page
          .locator("label")
          .filter({ has: lifeSwitch(page) })
          .dblclick();
        await held.caught;
        answered = answerOfLife(page, "resume");
        held.release();
        expect((await answered).status()).toBe(200);
        await expect(lifeSwitch(page)).toBeEnabled();
        await expect(lifeSwitch(page)).not.toHaveAttribute("aria-disabled", "true");
        await expect(lifeSwitch(page)).not.toBeChecked();
        expect(held.sent()).toBe(1);
        expect(lifecycle).toEqual(["pause", "resume"]);
        await page.unroute("**/api/v1/**");

        // the delete confirmation
        held = await hold("DELETE", (path) => path === lifePath);
        await page.getByRole("button", { name: "Delete task", exact: true }).click();
        await page.getByRole("dialog").getByRole("button", { name: "Delete task", exact: true }).dblclick();
        await held.caught;
        const deleted = page.waitForResponse(
          (response) => response.request().method() === "DELETE" && new URL(response.url()).pathname === lifePath,
        );
        held.release();
        expect((await deleted).status()).toBe(204);
        await expect(page.getByRole("heading", { level: 1, name: "Now", exact: true })).toBeVisible();
        expect(held.sent()).toBe(1);
        await page.unroute("**/api/v1/**");

        // Try again on a list that failed to load
        await createRepeating(context.request, { title: "Still here" });
        let failing = true;
        await page.route("**/api/v1/tasks", async (route) => {
          if (route.request().method() !== "GET" || !failing) return route.fallback();
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ code: "unavailable", message: "Busy." }),
          });
        });
        await page.goto("/tasks");
        const again = page.getByRole("button", { name: "Try again", exact: true });
        await expect(again).toBeVisible();
        failing = false;
        await page.unroute("**/api/v1/tasks");
        held = await hold("GET", (path) => path === "/api/v1/tasks");
        await again.dblclick();
        await held.caught;
        await expect(again).toBeVisible();
        await expect(again).toHaveAttribute("aria-busy", "true");
        held.release();
        await expect(page.getByRole("link", { name: "Still here", exact: true })).toBeVisible();
        expect(held.sent()).toBe(1);
      },
    );

    signedIn("a window on a task's editor learns at once that it was deleted elsewhere", async ({ page, context }) => {
      const created = await createRepeating(context.request, { title: "Vanishing job" });
      await page.goto(`/tasks/${created.id}`);
      await expect(page.getByLabel("Title")).toHaveValue("Vanishing job");
      expect((await context.request.delete(`/api/v1/tasks/${created.id}`)).status()).toBe(204);
      await expect(page.getByText("This task isn't here any more.")).toBeVisible();
    });
  });
}

for (const [code, name] of [
  ["fr", "Français"],
  ["es", "Español"],
] as const) {
  signedIn.describe(`All tasks in ${name}`, () => {
    signedIn.use({ viewport: { width: 320, height: 700 } });

    signedIn(`reads in ${name} at 320px without scrolling sideways`, async ({ page, context }) => {
      const today = await householdToday(context.request);
      await createTask(context.request, { title: "Éplucher" });
      await createCalendar(context.request, { title: "Arroser", rule: weekly(addDays(today, 3)) });
      await pause(context.request, (await createRepeating(context.request, { title: "Repos" })).id);
      await page.goto("/house");
      await chooseLanguageAndSave(page, name);
      await expect(page.locator("html")).toHaveAttribute("lang", code);
      await page.locator('nav a[href="/tasks"]:visible').click();
      await expect(
        page.getByRole("heading", { level: 1, name: words(code, "screens.tasks.title"), exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", { level: 2, name: words(code, "screens.tasks.running"), exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", { level: 2, name: words(code, "screens.tasks.paused"), exact: true }),
      ).toBeVisible();
      await expect(page.getByText(words(code, "screens.tasks.pausedNote"))).toBeVisible();
      await expect(page.getByRole("searchbox", { name: words(code, "screens.tasks.findLabel") })).toBeVisible();
      // no English left on the screen
      await expect(page.getByRole("main")).not.toContainText(
        /All tasks|Running|Nothing new|Next date|A to Z|Tomorrow|Any time/,
      );
      expect(await noSideScroll(page)).toBe(true);
      // the editor's panel is translated too
      await page.getByRole("link", { name: "Repos", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: words(code, "screens.editor.lifePanel"), exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("switch", { name: words(code, "screens.editor.pausedSwitch"), exact: true }),
      ).toBeChecked();
      await expect(
        page.getByRole("button", { name: words(code, "screens.editor.deleteKey"), exact: true }),
      ).toBeVisible();
      await expect(page.getByRole("main")).not.toContainText(/Pause or delete|Delete task|While it is paused/);
    });
  });
}
