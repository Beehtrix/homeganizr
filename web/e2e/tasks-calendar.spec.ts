import { type APIRequestContext, type Page } from "@playwright/test";
import { expect } from "./support";
import {
  addDays,
  answerOf,
  answerOfSave,
  clock,
  computer,
  createTask,
  editor,
  foldMs,
  householdToday,
  longDay,
  now,
  openNow,
  phone,
  reload,
  shortDay,
  signedIn,
  undoMs,
} from "./tasks";

/**
 * Tasks that repeat on the calendar, and the choice of what happens if the day passes: the editor, the line on Now,
 * "Next one on", Undo, a later first date, and the rule that nothing ever says a day was missed. The specs never read
 * the machine's clock and never wait for a midnight: every date is counted from the household's own day, and a spec
 * that depends on where that day falls in its month or week works the expectation out from it.
 */

const kindCalendar = (page: Page) =>
  page
    .locator("label")
    .filter({ has: page.getByRole("radio", { name: /^Repeats on the calendar/ }) })
    .click();
const kindAfter = (page: Page) =>
  page
    .locator("label")
    .filter({ has: page.getByRole("radio", { name: /^Repeats after completion/ }) })
    .click();
const kindOneOff = (page: Page) =>
  page
    .locator("label")
    .filter({ has: page.getByRole("radio", { name: /^One-off/ }) })
    .click();
const policyKey = (page: Page, name: "Auto-discard" | "Stays until handled") =>
  page.locator("label").filter({ has: page.getByRole("radio", { name: new RegExp(`^${name}`) }) });
const policyRadio = (page: Page, name: "Auto-discard" | "Stays until handled") =>
  page.getByRole("radio", { name: new RegExp(`^${name}`) });
const policyPanel = (page: Page) => page.getByText("What happens if the day passes", { exact: true });
const pattern = (page: Page) => page.locator("select").first();
const countedFrom = (page: Page) => page.getByLabel("Counted from");

const weekdayNames = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const weekdayOf = (day: string) => weekdayNames[new Date(`${day}T00:00:00Z`).getUTCDay()];
const dayOfMonth = (day: string) => Number(day.slice(8));

/** Words that would say a day was missed. None may appear anywhere a person or an agent can read. */
const blame = /missed|\blate\b|overdue|expired|superseded|replaced|dropped off|fell off|streak|you didn't|not done/i;
const blameWords = (text: string) => text.match(blame)?.[0];

type Calendar = {
  title: string;
  from?: string;
  rule?: object;
  end?: string;
  missPolicy?: "autoDiscard" | "staysUntilHandled";
};
const daily = { pattern: "interval", every: 1, unit: "days" };

/** A task that repeats on the calendar, made through the API. It counts from the household's day unless told otherwise. */
async function createCalendar(request: APIRequestContext, task: Calendar): Promise<{ id: string }> {
  const today = await householdToday(request);
  const response = await request.post("/api/v1/tasks", {
    data: {
      title: task.title,
      schedule: {
        kind: "calendar",
        from: task.from ?? today,
        rule: task.rule ?? daily,
        ...(task.end ? { end: task.end } : {}),
      },
      ...(task.missPolicy ? { miss_policy: task.missPolicy } : {}),
    },
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as { id: string };
}

async function missPolicyOf(request: APIRequestContext, id: string): Promise<string> {
  const response = await request.get(`/api/v1/tasks/${id}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { miss_policy: string }).miss_policy;
}

/** The first Wednesday of every third month counted from `from`: the next three dates on or after `from`, worked out here, not read from the app. */
function firstWednesdayEveryThreeMonths(from: string, count: number): string[] {
  const [year, month] = from.split("-").map(Number);
  const found: string[] = [];
  for (let step = 0; found.length < count; step++) {
    const first = new Date(Date.UTC(year, month - 1 + 3 * step, 1));
    const offset = (3 - first.getUTCDay() + 7) % 7;
    const day = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), 1 + offset)).toISOString().slice(0, 10);
    if (day >= from) found.push(day);
  }
  return found;
}

for (const viewport of [phone, computer]) {
  signedIn.describe(`tasks that repeat on the calendar at ${viewport.width}px`, () => {
    signedIn.use({ viewport });

    signedIn(
      "Bulk trash, the first Wednesday every 3 months with auto-discard, is made in the editor and saved for its day",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const dates = firstWednesdayEveryThreeMonths(today, 3);
        await page.goto("/tasks/new");
        await editor.title(page).fill("Bulk trash");
        await kindCalendar(page);
        // a new calendar task starts at every 1 week, counted from today, on auto-discard
        await expect(pattern(page)).toHaveValue("interval");
        await expect(editor.every(page)).toHaveValue("1");
        await expect(countedFrom(page)).toHaveValue(today);
        await expect(policyRadio(page, "Auto-discard")).toBeChecked();
        await expect(editor.plainWords(page)).toContainText("Drops off");

        await pattern(page).selectOption("nthWeekday");
        await page.getByLabel("Which one").selectOption("first");
        await page.getByLabel("Weekday", { exact: true }).selectOption("wednesday");
        await page.getByLabel("Every how many months").fill("3");
        await expect(editor.plainWords(page)).toContainText("The first Wednesday of the month, every 3 months.");
        await expect(editor.plainWords(page)).toContainText(
          "Fixed to the calendar: doing it early or late never moves the next one.",
        );
        for (const date of dates) await expect(editor.plainWords(page)).toContainText(longDay(date));
        await expect(editor.plainWords(page)).toContainText("Drops off");

        const saved = answerOfSave(page, "POST");
        await editor.add(page).click();
        const response = await saved;
        expect(response.status()).toBe(201);
        const id = ((await response.json()) as { id: string }).id;
        expect(await missPolicyOf(context.request, id)).toBe("autoDiscard");
        await expect(page).toHaveURL(/\/now$/);
        if (dates[0] === today) {
          await expect(now.row(page, "Bulk trash")).toContainText("First Wednesday, every 3 months");
        } else {
          await expect(page.getByText(`Saved. It will show on Now on ${longDay(dates[0])}.`)).toBeVisible();
          await expect(now.row(page, "Bulk trash")).toHaveCount(0);
        }
      },
    );

    signedIn(
      "each pattern of a calendar rule is restated, and a first date later than today is saved for later",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const later = addDays(today, 7);
        const week = Math.ceil(dayOfMonth(later) / 7);
        const ordinal =
          dayOfMonth(later) + 7 >
          new Date(Date.UTC(Number(later.slice(0, 4)), Number(later.slice(5, 7)), 0)).getUTCDate()
            ? "last"
            : (["first", "second", "third", "fourth"] as const)[week - 1];

        const patterns: { title: string; choose: (page: Page) => Promise<void>; sentence: RegExp }[] = [
          {
            title: "Every other day",
            choose: async (p) => void (await editor.every(p).fill("2"), await editor.unit(p).selectOption("days")),
            sentence: /Every 2 days/,
          },
          {
            title: "Chosen weekday",
            choose: async (p) => {
              await pattern(p).selectOption("weekdays");
              await p.locator(`input[name=weekdays][value=${weekdayOf(later)}]`).check({ force: true });
            },
            sentence: /every week/i,
          },
          {
            title: "Day of month",
            choose: async (p) => {
              await pattern(p).selectOption("dayOfMonth");
              await p.getByLabel("Day of the month").fill(String(dayOfMonth(later)));
            },
            sentence: /of the month, every month/,
          },
          {
            title: "Nth weekday",
            choose: async (p) => {
              await pattern(p).selectOption("nthWeekday");
              await p.getByLabel("Which one").selectOption(ordinal);
              await p.getByLabel("Weekday", { exact: true }).selectOption(weekdayOf(later));
            },
            sentence: /of the month, every month/,
          },
        ];
        for (const one of patterns) {
          await page.goto("/tasks/new");
          await editor.title(page).fill(one.title);
          await kindCalendar(page);
          await countedFrom(page).fill(later);
          await one.choose(page);
          await expect(editor.plainWords(page)).toContainText(one.sentence);
          // counted from a later day, the first date is that day: it matches by construction
          await expect(editor.plainWords(page)).toContainText(longDay(later));
          await editor.add(page).click();
          await expect(page).toHaveURL(/\/now$/);
          await expect(page.getByText(`Saved. It will show on Now on ${longDay(later)}.`)).toBeVisible();
          await expect(now.row(page, one.title)).toHaveCount(0);
        }
      },
    );

    signedIn(
      "a calendar task due today is under Today with its rule, and completing it early shows the next date, and Undo takes it back",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        await createCalendar(context.request, { title: "Daily sweep", rule: daily });
        await clock.install(page);
        await openNow(page);
        await clock.freeze(page);
        await expect(now.section(page, "Today").getByRole("link", { name: "Daily sweep" })).toBeVisible();
        await expect(now.row(page, "Daily sweep")).toContainText("Every day");
        // it is never under Any time
        await expect(now.section(page, "Any time")).toHaveCount(0);

        const completed = answerOf(page, "complete");
        await now.check(page, "Daily sweep").click();
        expect((await completed).status()).toBe(200);
        await expect(now.undoDone(page, "Daily sweep")).toBeVisible();
        await expect(now.row(page, "Daily sweep")).toContainText(`Next one on ${shortDay(addDays(today, 1), today)}`);

        const undone = answerOf(page, "undo");
        await now.undoDone(page, "Daily sweep").click();
        expect((await undone).status()).toBe(204);
        await expect(now.discard(page, "Daily sweep")).toBeVisible();
        await expect(now.row(page, "Daily sweep")).toContainText("Every day");
        await expect(now.row(page, "Daily sweep")).not.toContainText("Next one on");
        await reload(page);
        await expect(now.row(page, "Daily sweep")).toHaveCount(1);

        // discarded by hand it says the same, and Undo is the same
        await clock.freeze(page);
        const discarded = answerOf(page, "discard");
        await now.discard(page, "Daily sweep").click();
        expect((await discarded).status()).toBe(200);
        await expect(now.row(page, "Daily sweep")).toContainText(`Next one on ${shortDay(addDays(today, 1), today)}`);
        const undoneAgain = answerOf(page, "undo");
        await now.undoDiscard(page, "Daily sweep").click();
        expect((await undoneAgain).status()).toBe(204);
        await expect(now.discard(page, "Daily sweep")).toBeVisible();

        // completed and left alone: gone after its six seconds, and nothing says what became of it
        await clock.freeze(page);
        const again = answerOf(page, "complete");
        await now.check(page, "Daily sweep").click();
        expect((await again).status()).toBe(200);
        await clock.advance(page, undoMs - 1);
        await expect(now.undoDone(page, "Daily sweep")).toBeVisible();
        await clock.advance(page, 1 + foldMs);
        await expect(now.row(page, "Daily sweep")).toHaveCount(0);
        await expect(now.section(page, "Today")).toContainText("Nothing planned for today");
      },
    );

    signedIn(
      "the choice of what happens if the day passes follows the kind until it is touched, and is absent for a one-off with no date",
      async ({ page }) => {
        await page.goto("/tasks/new");
        await editor.title(page).fill("Policy default");
        // one-off, other kinds, calendar: each kind's default
        await expect(policyRadio(page, "Stays until handled")).toBeChecked();
        await kindAfter(page);
        await expect(policyRadio(page, "Stays until handled")).toBeChecked();
        await kindCalendar(page);
        await expect(policyRadio(page, "Auto-discard")).toBeChecked();
        await kindOneOff(page);
        await expect(policyRadio(page, "Stays until handled")).toBeChecked();
        await kindCalendar(page);
        await expect(policyRadio(page, "Auto-discard")).toBeChecked();

        // a one-off with no date has no day that could pass: nothing to choose
        await kindOneOff(page);
        await editor.choose(page, "No date");
        await expect(policyPanel(page)).toHaveCount(0);
        await expect(page.getByRole("radio", { name: /^Auto-discard/ })).toHaveCount(0);
        await editor.choose(page, "On a day");
        await expect(policyPanel(page)).toBeVisible();

        // touched once, it stays as chosen when the kind changes
        await policyKey(page, "Auto-discard").click();
        await expect(policyRadio(page, "Auto-discard")).toBeChecked();
        await kindAfter(page);
        await expect(policyRadio(page, "Auto-discard")).toBeChecked();
        await kindCalendar(page);
        await policyKey(page, "Stays until handled").click();
        await kindOneOff(page);
        await expect(policyRadio(page, "Stays until handled")).toBeChecked();
        await expect(editor.plainWords(page)).toContainText("Stays");
      },
    );

    signedIn(
      "an edit that changes only the policy keeps the task and its place on Now, and changing the kind does not change the policy",
      async ({ page, context }) => {
        const created = await createCalendar(context.request, { title: "Keeps its place", rule: daily });
        expect(await missPolicyOf(context.request, created.id)).toBe("autoDiscard");
        await openNow(page);
        const before = await page
          .locator("li[data-row-id]")
          .filter({ hasText: "Keeps its place" })
          .getAttribute("data-row-id");

        await now.title(page, "Keeps its place").click();
        await expect(policyRadio(page, "Auto-discard")).toBeChecked();
        // the kind changes, the policy does not
        await kindAfter(page);
        await expect(policyRadio(page, "Auto-discard")).toBeChecked();
        await kindCalendar(page);
        await expect(policyRadio(page, "Auto-discard")).toBeChecked();

        await policyKey(page, "Stays until handled").click();
        const saved = answerOfSave(page, "PUT");
        await editor.save(page).click();
        expect((await saved).status()).toBe(200);
        await expect(page).toHaveURL(/\/now$/);
        expect(await missPolicyOf(context.request, created.id)).toBe("staysUntilHandled");
        // the occurrence on the list is the same one: nothing was replaced
        await expect(page.locator("li[data-row-id]").filter({ hasText: "Keeps its place" })).toHaveAttribute(
          "data-row-id",
          before ?? "",
        );
        await expect(now.row(page, "Keeps its place")).toContainText("Every day");

        // an edit to the kind alone saves what the editor shows: the policy stays as it was saved
        await now.title(page, "Keeps its place").click();
        await expect(policyRadio(page, "Stays until handled")).toBeChecked();
        await kindAfter(page);
        await expect(policyRadio(page, "Stays until handled")).toBeChecked();
        await editor.save(page).click();
        await expect(page).toHaveURL(/\/now$/);
        expect(await missPolicyOf(context.request, created.id)).toBe("staysUntilHandled");
      },
    );

    signedIn("taking the date off a one-off leaves it on Now to stay until handled", async ({ page, context }) => {
      const task = await createTask(context.request, { title: "Date comes off" });
      const response = await context.request.put(`/api/v1/tasks/${task.id}`, {
        data: {
          title: "Date comes off",
          schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: await householdToday(context.request) } },
          miss_policy: "autoDiscard",
        },
      });
      expect(response.status(), await response.text()).toBe(200);
      await openNow(page);
      await now.title(page, "Date comes off").click();
      await expect(policyRadio(page, "Auto-discard")).toBeChecked();
      await editor.choose(page, "No date");
      await expect(policyPanel(page)).toHaveCount(0);
      await editor.save(page).click();
      await expect(page).toHaveURL(/\/now$/);
      expect(await missPolicyOf(context.request, task.id)).toBe("staysUntilHandled");
      await expect(now.section(page, "Any time").getByRole("link", { name: "Date comes off" })).toBeVisible();
    });

    signedIn(
      "the editor's notes name no day as missed, and a rule with nothing to show says what is wrong in plain words",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        await page.goto("/tasks/new");
        await editor.title(page).fill("Needs a weekday");
        await kindCalendar(page);
        await pattern(page).selectOption("weekdays");
        await expect(editor.plainWords(page)).toContainText("Pick at least one weekday.");
        await expect(editor.plainWords(page)).toContainText("Pick a weekday to see the dates.");
        await editor.add(page).click();
        await expect(page).toHaveURL(/\/tasks\/new$/);

        await page.locator("input[name=weekdays][value=monday]").check({ force: true });
        await editor.endSwitch(page).check({ force: true });
        await editor.endDate(page).fill(addDays(today, -1));
        await expect(editor.plainWords(page)).toContainText("The end date must not be before");
        await editor.add(page).click();
        await expect(page).toHaveURL(/\/tasks\/new$/);

        // an end date with no date of the rule before it
        await pattern(page).selectOption("dayOfMonth");
        await page.getByLabel("Every how many months").fill("999");
        await editor.endDate(page).fill(today);
        const day = dayOfMonth(today) === 1 ? 2 : 1;
        await page.getByLabel("Day of the month").fill(String(day));
        await countedFrom(page).fill(today);
        await expect(editor.plainWords(page)).toContainText(/falls between today and the end date|No dates left/);
        await editor.add(page).click();
        await expect(page).toHaveURL(/\/tasks\/new$/);
        expect(blameWords(await page.locator("main").innerText())).toBeUndefined();
      },
    );

    signedIn(
      "nothing on any screen, in the answer for Now or in a live message says a day was missed",
      async ({ page, context }) => {
        await createCalendar(context.request, { title: "Auto one", missPolicy: "autoDiscard" });
        await createCalendar(context.request, { title: "Stays one", missPolicy: "staysUntilHandled" });
        await createTask(context.request, { title: "Plain one-off" });
        const messages: string[] = [];
        page.on("websocket", (socket) =>
          socket.on("framereceived", ({ payload }) => messages.push(payload.toString())),
        );
        await openNow(page);
        const answer = await context.request.get("/api/v1/now");
        const body = await answer.text();
        expect(blameWords(body)).toBeUndefined();
        // the answer names no policy: what happens at midnight is not something Now says
        expect(body).not.toMatch(/miss_policy|autoDiscard|staysUntilHandled|expired|superseded/);

        // another window changes the list: the live message only says the list changed
        await context.request.post("/api/v1/tasks", {
          data: { title: "Elsewhere", schedule: { kind: "oneOff", when: { mode: "noDate" } } },
        });
        await expect(now.row(page, "Elsewhere")).toBeVisible();
        expect(messages.length).toBeGreaterThan(0);
        for (const message of messages) expect(blameWords(message), message).toBeUndefined();

        const text = await page.locator("body").innerText();
        expect(blameWords(text)).toBeUndefined();
        // and no accessible name or tooltip says it either
        const names = await page
          .locator("[aria-label], [title]")
          .evaluateAll((all) =>
            all.map((one) => `${one.getAttribute("aria-label") ?? ""} ${one.getAttribute("title") ?? ""}`),
          );
        for (const name of names) expect(blameWords(name), name).toBeUndefined();
      },
    );
  });
}
