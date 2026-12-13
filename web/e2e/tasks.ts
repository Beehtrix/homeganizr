import { spawnSync } from "node:child_process";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { createMember, expect, fillSignIn, submitSignIn, test, type Member } from "./support";

/** Helpers for the specs about one-off tasks on Now and in the editor. */

export const phone = { width: 375, height: 812 };
export const computer = { width: 1280, height: 800 };

export type When = { mode: "scheduledDay"; date: string } | { mode: "deadline"; date: string } | { mode: "noDate" };
export type NewTask = { title: string; notes?: string; when?: When; assigneeId?: string; roomId?: string };
export type Created = { id: string; title: string };

const zones = [
  "Europe/Paris",
  "America/New_York",
  "Asia/Tokyo",
  "Pacific/Auckland",
  "America/Los_Angeles",
  "Asia/Kolkata",
  "Africa/Johannesburg",
  "America/Sao_Paulo",
];

/**
 * A time zone in which it is now between 03:00 and 18:00, so that the household's day cannot turn over (midnight) while
 * a test runs, and so that every date a spec counts from the household's `today` stays valid for the whole test. The
 * server's clock is not touched: the zone is chosen at run time instead.
 */
export function calmTimeZone(at = new Date()): string {
  const hourIn = (zone: string) =>
    Number(new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", hourCycle: "h23" }).format(at));
  const zone = zones.find((candidate) => hourIn(candidate) >= 3 && hourIn(candidate) <= 18);
  if (!zone) throw new Error("no calm time zone found");
  return zone;
}

/** A test that starts signed in, as the owner of a household in a time zone where it is far from midnight. */
export const signedIn = test.extend<{ member: Member }>({
  member: [
    async ({ context }, provide) => {
      await provide(await createMember(context.request, { timeZone: calmTimeZone() }));
    },
    { auto: true },
  ],
});

/** The household's day, as the server says it. Specs never read the machine's clock: every date is counted from this. */
export async function householdToday(request: APIRequestContext): Promise<string> {
  const response = await request.get("/api/v1/now");
  expect(response.status()).toBe(200);
  return ((await response.json()) as { today: string }).today;
}

/** "2026-12-31" plus `days` (negative for earlier), month and year ends included. */
export function addDays(day: string, days: number): string {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date + days)).toISOString().slice(0, 10);
}

const local = (day: string) => {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year, month - 1, date);
};
const parts = (day: string, options: Intl.DateTimeFormatOptions) =>
  Object.fromEntries(
    new Intl.DateTimeFormat("en-US", options).formatToParts(local(day)).map((part) => [part.type, part.value]),
  );

/** "Thu 31 Dec", or "Fri 1 Jan 2027" when the day is not in the year of `today` (the household's day): how the app writes a day on a task's line, in English. */
export function shortDay(day: string, today: string): string {
  const p = parts(day, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  const base = `${p.weekday} ${p.day} ${p.month}`;
  return day.slice(0, 4) === today.slice(0, 4) ? base : `${base} ${p.year}`;
}

/** "Thursday 31 December 2026": how the app writes a day in full, in English. */
export function longDay(day: string): string {
  const p = parts(day, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  return `${p.weekday} ${p.day} ${p.month} ${p.year}`;
}

export async function createTask(request: APIRequestContext, task: NewTask): Promise<Created> {
  const today = await householdToday(request);
  const response = await request.post("/api/v1/tasks", {
    data: {
      title: task.title,
      ...(task.notes ? { notes: task.notes } : {}),
      schedule: { kind: "oneOff", when: task.when ?? { mode: "scheduledDay", date: today } },
      ...(task.assigneeId ? { assignee_id: task.assigneeId } : {}),
      ...(task.roomId ? { room_id: task.roomId } : {}),
    },
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as Created;
}

export type Interval = { every: number; unit: "days" | "weeks" | "months" | "years" };

/** A task that repeats after completion, made through the API. `firstDue` starts as the household's day. */
export async function createRepeating(
  request: APIRequestContext,
  task: { title: string; every?: number; unit?: Interval["unit"]; firstDue?: string; end?: string },
): Promise<Created> {
  const today = await householdToday(request);
  const response = await request.post("/api/v1/tasks", {
    data: {
      title: task.title,
      schedule: {
        kind: "afterCompletion",
        every: task.every ?? 1,
        unit: task.unit ?? "months",
        firstDue: task.firstDue ?? today,
        ...(task.end ? { end: task.end } : {}),
      },
    },
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as Created;
}

/** "2026-01-31" plus `months`: the day of the month stays, or becomes the last day of a shorter month. */
export function addMonths(day: string, months: number): string {
  const [year, month, date] = day.split("-").map(Number);
  const first = new Date(Date.UTC(year, month - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(date, last)))
    .toISOString()
    .slice(0, 10);
}

export async function createRoom(request: APIRequestContext, name: string): Promise<{ id: string; name: string }> {
  const response = await request.post("/api/v1/rooms", { data: { name } });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as { id: string; name: string };
}

/**
 * Runs SQL as the bootstrap superuser (on purpose: the owner role is bound by row-level security) in this run's own
 * scratch database, after the guards `letDaysPass` describes: the database
 * is the scratch one the application backend is connected to, never the development database, and lives in this
 * checkout's Compose PostgreSQL. `statements` gets the database's name so the SQL can check it again. Returns psql's stdout.
 */
export function inScratchDatabase(statements: (database: string) => string): string {
  const migrate = process.env.HOMEGANIZR_MIGRATE_DATABASE_URL;
  const application = process.env.HOMEGANIZR_DATABASE_URL;
  if (!migrate || !application)
    throw new Error("the scratch database is not set: run the specs through `mise run e2e`");
  const database = new URL(migrate).pathname.slice(1);
  const served = new URL(application).pathname.slice(1);
  const development = process.env.POSTGRES_DB ?? "homeganizr";
  if (!/^homeganizr_e2e(_[0-9a-f]{8})?$/.test(database) || database !== served || database === development) {
    throw new Error(`refusing to write to ${database}: it is not this run's scratch database`);
  }
  // the database is in the Compose PostgreSQL this helper writes to: both URLs point at the port Compose publishes for it
  const published = spawnSync("docker", ["compose", "port", "postgres", "5432"], {
    cwd: new URL("../../", import.meta.url).pathname,
    encoding: "utf8",
  });
  const port = /:(\d+)\s*$/.exec(published.stdout.trim())?.[1];
  for (const url of [migrate, application]) {
    const target = new URL(url);
    if (!port || target.port !== port || !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)) {
      throw new Error(
        `refusing to write: ${target.host} is not this checkout's Compose PostgreSQL (port ${port ?? "unknown"})`,
      );
    }
  }
  const sql = statements(database);
  const result = spawnSync(
    "docker",
    [
      "compose",
      "exec",
      "-T",
      "postgres",
      "sh",
      "-c",
      `psql -v ON_ERROR_STOP=1 -q --username "$POSTGRES_USER" --dbname ${database}`,
    ],
    {
      cwd: new URL("../../", import.meta.url).pathname,
      input: sql,
      encoding: "utf8",
    },
  );
  if (result.status !== 0) throw new Error(`the scratch database refused the change: ${result.stderr}`);
  return result.stdout;
}

/**
 * Moves a task's day (and its single open occurrence's) `days` earlier, in the test database, so that its day has
 * passed. The app refuses a day in the past and the specs do not move the server's clock, so this is the one honest way
 * to get a task into "Still open": the state a task is in after its day goes by. It writes into the scratch database
 * that `scripts/e2e.mjs` made, through the same Compose PostgreSQL, as the bootstrap superuser, and only
 * - when that database is the run's own scratch one (its name has the scratch form, is the one the application backend
 *   is connected to, and is not the development database);
 * - for the signed-in member's own household and the given task;
 * - in one transaction that fails, changing nothing, unless exactly one task row and one open occurrence row change.
 * Nothing in the app is involved.
 */
export async function letDaysPass(request: APIRequestContext, taskId: string, days: number) {
  if (!/^[0-9a-f-]{36}$/.test(taskId)) throw new Error("not a task id");
  if (!Number.isInteger(days) || days < 0) throw new Error("not a number of days");
  const me = await request.get("/api/v1/me");
  expect(me.status()).toBe(200);
  const household = ((await me.json()) as { household: { id: string } }).household.id;
  if (!/^[0-9a-f-]{36}$/.test(household)) throw new Error("not a household id");
  inScratchDatabase(
    (database) => `BEGIN;
DO $$
DECLARE changed integer;
BEGIN
  IF current_database() <> '${database}' THEN RAISE EXCEPTION 'wrong database %', current_database(); END IF;
  UPDATE tasks SET one_off_date = one_off_date - ${days} WHERE id = '${taskId}' AND household_id = '${household}' AND one_off_date IS NOT NULL;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN RAISE EXCEPTION 'expected one task, changed %', changed; END IF;
  UPDATE occurrences SET due = due - ${days} WHERE task_id = '${taskId}' AND household_id = '${household}' AND state = 'open';
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN RAISE EXCEPTION 'expected one open occurrence, changed %', changed; END IF;
END $$;
COMMIT;
`,
  );
}

/** Whole days from `from` to `to` (both "YYYY-MM-DD"). */
export const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** Signs an existing member in, in another browser context's page. */
export async function signInAs(page: Page, member: Member) {
  await page.goto("/signin");
  await fillSignIn(page, member.email, member.password);
  await submitSignIn(page).click();
  await expect(page).toHaveURL(/\/now$/);
}

/** Every request that changes something about tasks, as "METHOD /path" with ids replaced: what one press sent. */
export function writes(page: Page) {
  const calls: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    // the plain-words preview is a read, sent while typing
    if (request.method() === "GET" || !path.startsWith("/api/v1/") || path.endsWith("/schedule/preview")) return;
    calls.push(
      `${request.method()} ${path.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, ":id")}`,
    );
  });
  return {
    calls,
    /** Forgets what has been sent so far. */
    clear: () => void calls.splice(0),
  };
}

/** The Now screen's parts. Titles in specs are chosen so that none contains another. */
export const now = {
  section: (page: Page, name: "Today" | "Still open" | "Any time") => page.getByRole("region", { name, exact: true }),
  row: (page: Page, title: string) => page.locator("li[data-row-id]").filter({ hasText: title }),
  check: (page: Page, title: string) => page.getByRole("checkbox", { name: `Done: ${title}`, exact: true }),
  discard: (page: Page, title: string) => page.getByRole("button", { name: `Discard: ${title}`, exact: true }),
  undoDone: (page: Page, title: string) => page.getByRole("button", { name: `Undo done: ${title}`, exact: true }),
  undoDiscard: (page: Page, title: string) => page.getByRole("button", { name: `Undo discard: ${title}`, exact: true }),
  title: (page: Page, title: string) => page.getByRole("link", { name: title, exact: true }),
};

/**
 * The 6 seconds a done or discarded row waits for Undo are the browser's own timers, so a spec holds them with the
 * browser clock instead of sleeping: install it before the page is opened, freeze it once Now has drawn, then advance it
 * by hand. The server's 10-second undo window is real time and is never faked: a frozen browser clock only makes the
 * seconds the member sees stand still.
 */
export const clock = {
  /** Before the first `goto`. */
  install: (page: Page) => page.clock.install(),
  /**
   * Stops the page's time. The target is read from the page's own (fake) clock and set well ahead, so that a stalled
   * runner cannot make it a time already gone by. Call it only when no Undo countdown is running: the jump runs every
   * timer that falls due on the way.
   */
  freeze: async (page: Page) => page.clock.pauseAt((await page.evaluate(() => Date.now())) + 30_000),
  /** Lets `ms` of the page's time go by, running every timer that falls due. */
  advance: (page: Page, ms: number) => page.clock.runFor(ms),
};

/** Reloads a page whose clock is frozen. The new document inherits the paused clock, so its time is set running again. */
export async function reload(page: Page) {
  await page.reload();
  await page.clock.resume();
}

/** The 6 seconds a row waits (see `--motion-undo`) and the time its fold takes, at most. */
export const undoMs = 6_000;
export const foldMs = 300;

/** Live messages a page's sockets have received, by type. Attach before the page is opened. */
export function observeLive(page: Page) {
  const types: string[] = [];
  const sockets: { greeted: boolean; closed: boolean }[] = [];
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname !== "/api/v1/live") return;
    const mine = { greeted: false, closed: false };
    sockets.push(mine);
    socket.on("close", () => (mine.closed = true));
    socket.on("framereceived", ({ payload }) => {
      const type = (JSON.parse(payload.toString()) as { type: string }).type;
      if (type === "hello") mine.greeted = true;
      types.push(type);
    });
  });
  return {
    types: () => [...types],
    count: (type: string) => types.filter((one) => one === type).length,
    /** A socket that is still open has greeted: the page now showing is subscribed to what follows (an earlier document's socket does not count). */
    connected: () => expect.poll(() => sockets.some((one) => one.greeted && !one.closed)).toBe(true),
    received: (type: string, times: number) =>
      expect.poll(() => types.filter((one) => one === type).length).toBeGreaterThanOrEqual(times),
  };
}

/** An independent round trip made by the page, awaited: by the time it is answered the page has long since sent what a press just queued. It orders nothing; the specs also wait on the specific answers. */
export const settled = (page: Page) => page.evaluate(() => fetch("/api/v1/me").then((response) => response.status));

const occurrence = (action: string) => (response: { url: () => string; request: () => { method: () => string } }) =>
  response.request().method() === "POST" && new URL(response.url()).pathname.endsWith(`/${action}`);
/** Waits, from now on, for the answer to the next complete, discard or undo (start it before the press). */
export const answerOf = (page: Page, action: "complete" | "discard" | "undo") =>
  page.waitForResponse(occurrence(action));
export const answerOfSave = (page: Page, method: "POST" | "PUT") =>
  page.waitForResponse(
    (response) =>
      response.request().method() === method &&
      new URL(response.url()).pathname.startsWith("/api/v1/tasks") &&
      !response.url().includes("preview"),
  );

/** The editor's fields, by their labels. */
export const editor = {
  title: (page: Page) => page.getByLabel("Title"),
  notes: (page: Page) => page.getByLabel("Notes (optional)"),
  date: (page: Page) => page.locator("input[type=date]"),
  room: (page: Page) => page.getByLabel("Room"),
  add: (page: Page) => page.getByRole("button", { name: "Add task", exact: true }),
  save: (page: Page) => page.getByRole("button", { name: "Save task", exact: true }),
  every: (page: Page) => page.getByLabel("Interval"),
  unit: (page: Page) => page.getByLabel("Unit"),
  // "First due" is also a key of the Count from choice: only the date field is a textbox
  firstDue: (page: Page) => page.getByRole("textbox", { name: "First due" }),
  lastDone: (page: Page) => page.getByRole("textbox", { name: "Last done" }),
  countFrom: (page: Page, name: "First due" | "Last done") =>
    page.locator("label").filter({ has: page.getByRole("radio", { name, exact: true }) }),
  doneBefore: (page: Page) => page.getByRole("region", { name: "Done before" }),
  endSwitch: (page: Page) => page.getByRole("switch", { name: "Ends on a date" }),
  endDate: (page: Page) => page.getByLabel("End date"),
  /** The "In plain words" box beside (or below) the form. */
  plainWords: (page: Page) => page.locator("aside"),
  /** A choice of the keys (the date kind, the person): pressed by its label, as a finger does. */
  choose: (page: Page, name: string) =>
    page
      .locator("label")
      .filter({ has: page.getByRole("radio", { name, exact: true }) })
      .click(),
};

/** Opens Now and waits for its heading. */
export async function openNow(page: Page) {
  await page.goto("/now");
  await expect(page.getByRole("heading", { level: 1, name: "Now", exact: true })).toBeVisible();
  await expect(now.section(page, "Today")).toBeVisible();
}

/** Titles of the rows of a section, top to bottom. */
export const titles = (page: Page, name: "Today" | "Still open" | "Any time") =>
  now.section(page, name).locator("li[data-row-id] a");

/** A day in the same calendar year as `today` that is not today, and how to put a task on it. */
export function sameYearDay(today: string): { day: string; passed: boolean } {
  return today.slice(5) === "01-01"
    ? { day: addDays(today, 1), passed: false }
    : { day: addDays(today, -1), passed: true };
}

/** The id of a task's open occurrence, on Now or (when it is due later) on Upcoming. */
export async function openOccurrence(request: APIRequestContext, taskId: string): Promise<string> {
  for (const path of ["/api/v1/now", "/api/v1/upcoming"]) {
    const response = await request.get(path);
    expect(response.status()).toBe(200);
    const found = findOccurrence(await response.json(), taskId);
    if (found) return found;
  }
  throw new Error(`no open occurrence for ${taskId}`);
}

function findOccurrence(node: unknown, taskId: string): string | undefined {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findOccurrence(item, taskId);
      if (found) return found;
    }
  } else if (node && typeof node === "object") {
    const record = node as Record<string, unknown>;
    if (record.task_id === taskId && typeof record.occurrence_id === "string") return record.occurrence_id;
    for (const value of Object.values(record)) {
      const found = findOccurrence(value, taskId);
      if (found) return found;
    }
  }
  return undefined;
}

/** Completes or discards a task's open occurrence through the API; returns its id (what Undo needs). */
export async function act(request: APIRequestContext, taskId: string, action: "complete" | "discard"): Promise<string> {
  const id = await openOccurrence(request, taskId);
  const response = await request.post(`/api/v1/occurrences/${id}/${action}`);
  expect(response.status(), await response.text()).toBe(200);
  return id;
}

export async function undoOccurrence(request: APIRequestContext, occurrenceId: string) {
  const response = await request.post(`/api/v1/occurrences/${occurrenceId}/undo`);
  expect(response.status(), await response.text()).toBe(204);
}

/**
 * Where a box is on the page and how tall: its top is counted from the top of the document, so scrolling a field into
 * view does not count as a move. At computer size the box is pinned beside the form (sticky), so only its height says
 * whether it jumped there.
 */
export async function placement(page: Page, box: Locator) {
  const rect = (await box.boundingBox())!;
  const scrolled = await page.evaluate(() => window.scrollY);
  const pinned = (page.viewportSize()?.width ?? 0) >= 1000;
  return { top: pinned ? 0 : Math.round(rect.y + scrolled), height: Math.round(rect.height) };
}
