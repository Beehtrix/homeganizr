import type { components } from "../api/gen/schema";

type Schemas = components["schemas"];
export type NowEntry = Schemas["NowEntry"];
export type Now = Schemas["Now"];
export type Task = Schemas["Task"];

/** Fixed ids: the same shape as the server's. */
export const id = (kind: string, n: number) => `0198${kind}000-0000-7000-8000-${String(n).padStart(12, "0")}`;

export const alex: Schemas["HouseholdMember"] = { id: id("a", 2), name: "Alex", colour: "lime" };
export const samMember: Schemas["HouseholdMember"] = { id: id("a", 1), name: "Sam", colour: "yellow" };
export const kitchen: Schemas["Room"] = { id: id("b", 1), name: "Kitchen" };
export const garage: Schemas["Room"] = { id: id("b", 2), name: "Garage" };

/** An entry of Now, with a title of its own and no date unless given. */
export function entry(n: number, title: string, over: Partial<NowEntry> = {}): NowEntry {
  return {
    occurrence_id: id("c", n),
    task_id: id("d", n),
    title,
    schedule: { kind: "oneOff", when: { mode: "noDate" } },
    ...over,
  };
}

export const emptyNow = (today = "2026-12-02"): Now => ({ today, due_today: [], still_open: [], any_time: [] });

export function task(n: number, title: string, over: Partial<Task> = {}): Task {
  return {
    id: id("d", n),
    title,
    schedule: { kind: "oneOff", when: { mode: "noDate" } },
    miss_policy: "staysUntilHandled",
    paused: false,
    ...over,
  };
}

/** What GET /upcoming answers: each task once, the days referring to them. */
export type Upcoming = Schemas["Upcoming"];
/**
 * A row of Upcoming as a test writes it: the entry with what its task shows. `upcoming` below splits the rows into the
 * answer's tasks and entries, as the server sends them.
 */
export type UpcomingEntry = Schemas["UpcomingEntry"] & Omit<Schemas["UpcomingTask"], "id">;

/** The task's open occurrence on Upcoming: it can be completed or discarded early. */
export function upcomingEntry(n: number, title: string, over: Partial<UpcomingEntry> = {}): UpcomingEntry {
  return {
    occurrence_id: id("c", n),
    actionable: true,
    deadline: false,
    task_id: id("d", n),
    title,
    schedule: { kind: "oneOff", when: { mode: "noDate" } },
    ...over,
  };
}
/** A later date of a calendar task: it has no occurrence and cannot be acted on. */
export function projection(n: number, title: string, over: Partial<UpcomingEntry> = {}): UpcomingEntry {
  return {
    actionable: false,
    deadline: false,
    task_id: id("d", n),
    title,
    schedule: { kind: "oneOff", when: { mode: "noDate" } },
    ...over,
  };
}

/**
 * The window that starts the day after `today` and ends 35 days after it, as the server answers it: each task once in
 * `tasks` (as its first row has it), and entries that refer to it.
 */
export function upcoming(
  days: { date: string; entries: UpcomingEntry[] }[],
  today = "2026-12-02",
  from = "2026-12-03",
  to = "2027-01-06",
): Upcoming {
  const tasks = new Map<string, Schemas["UpcomingTask"]>();
  for (const day of days) {
    for (const row of day.entries) {
      if (tasks.has(row.task_id)) continue;
      tasks.set(row.task_id, {
        id: row.task_id,
        title: row.title,
        schedule: row.schedule,
        ...(row.time_of_day !== undefined ? { time_of_day: row.time_of_day } : {}),
        ...(row.assignee !== undefined ? { assignee: row.assignee } : {}),
        ...(row.room !== undefined ? { room: row.room } : {}),
      });
    }
  }
  return {
    today,
    from,
    to,
    tasks: [...tasks.values()],
    days: days.map((day) => ({
      date: day.date,
      entries: day.entries.map((row) => ({
        task_id: row.task_id,
        actionable: row.actionable,
        deadline: row.deadline,
        ...(row.occurrence_id !== undefined ? { occurrence_id: row.occurrence_id } : {}),
      })),
    })),
  };
}

export type TaskList = Schemas["TaskList"];
export type RunningTask = Schemas["RunningTask"];
export type PausedTask = Schemas["PausedTask"];

/** A running task of All tasks: today by default, no date unless given. */
export function running(n: number, title: string, over: Partial<RunningTask> = {}): RunningTask {
  return { id: id("d", n), title, schedule: { kind: "oneOff", when: { mode: "noDate" } }, next: "today", ...over };
}
/** A paused task of All tasks: it repeats. */
export function paused(n: number, title: string, over: Partial<PausedTask> = {}): PausedTask {
  return {
    id: id("d", n),
    title,
    schedule: { kind: "afterCompletion", every: 2, unit: "weeks", firstDue: "2026-12-01" },
    ...over,
  };
}
export const taskList = (
  runningTasks: RunningTask[],
  pausedTasks: PausedTask[] = [],
  today = "2026-12-02",
): TaskList => ({ today, running: runningTasks, paused: pausedTasks });
