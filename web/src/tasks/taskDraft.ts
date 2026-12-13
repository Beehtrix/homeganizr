import type { components } from "../api/gen/schema";
import type { Task, TaskInput } from "./queries";

type Schedule = components["schemas"]["Schedule"];
export type IntervalUnit = components["schemas"]["IntervalUnit"];
export type MissPolicy = components["schemas"]["MissPolicy"];
export type Weekday = components["schemas"]["Weekday"];
type CalendarRule = components["schemas"]["CalendarRule"];
export type Pattern = CalendarRule["pattern"];
export type Ordinal = Extract<CalendarRule, { pattern: "nthWeekday" }>["ordinal"];

/** The week as the contract lists it and the editor shows it: Monday first. */
export const weekdays: readonly Weekday[] = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
];
export const ordinals: readonly Ordinal[] = ["first", "second", "third", "fourth", "last"];
export const patterns: readonly Pattern[] = ["interval", "weekdays", "dayOfMonth", "nthWeekday"];

export type DateMode = "scheduledDay" | "deadline" | "noDate";
export type AfterStart = "firstDue" | "lastDone";
/** The kinds of schedule the editor offers. */
export type Kind = "oneOff" | "afterCompletion" | "calendar";

/**
 * What the editor's form holds while it is open: strings, as typed. Local to the form until saved. The fields of the
 * kind that is not chosen are kept, so that choosing it again finds what was typed there.
 */
export type Draft = {
  title: string;
  notes: string;
  kind: Kind;
  mode: DateMode;
  /** One-off: "2026-12-12". Kept while "No date" is chosen, so that choosing a day again finds it. */
  date: string;
  hasTime: boolean;
  timeOfDay: string;
  /** Repeats after completion: the N of "every N", as typed ("" while empty). */
  every: string;
  unit: IntervalUnit;
  /** The first due date. */
  firstDue: string;
  afterStart: AfterStart;
  lastDone: string;
  /** The "Ends on a date" switch. */
  hasEnd: boolean;
  /** The end date, kept while the switch is off. */
  endDate: string;
  /** Repeats on the calendar: which pattern, and its fields (each kept while another pattern is chosen). */
  pattern: Pattern;
  /** The N of "every N", as typed, for every pattern ("" while empty). Days, weeks, months or years for the interval pattern; weeks for weekdays; months for the others. */
  calEvery: string;
  calUnit: IntervalUnit;
  weekdays: Weekday[];
  /** The day of the month, as typed. */
  day: string;
  ordinal: Ordinal;
  weekday: Weekday;
  /** The date the rule is counted from; it may be in the past. */
  calFrom: string;
  /** What happens when the day passes. Used only while it is shown (see `policyShown`). */
  missPolicy: MissPolicy;
  /** Whether the member has chosen it: until then it follows the default of the kind. */
  policyTouched: boolean;
  /** A member's id, or "" for nobody. */
  assigneeId: string;
  /** A room's id, or "" for no room. */
  roomId: string;
};

export const isDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);

/** What "every N" may be: a whole number from 1 to 999, as the contract says. */
export const everyMin = 1;
export const everyMax = 999;
export const isEvery = (value: string) =>
  /^\d{1,3}$/.test(value) && Number(value) >= everyMin && Number(value) <= everyMax;

/** What a task of this kind does when its day passes, until the member says otherwise. */
export const defaultPolicyOf = (kind: Kind): MissPolicy => (kind === "calendar" ? "autoDiscard" : "staysUntilHandled");

/** Whether a day of the month is a whole number from 1 to 31. */
export const isDayOfMonth = (value: string) => /^\d{1,2}$/.test(value) && Number(value) >= 1 && Number(value) <= 31;

/**
 * A new task starts as: nothing typed, one-off, on a day, today (the household's), nobody, no room. Should it be made
 * to repeat after completion, it starts at every 1 month, first due today, with no end; on the calendar, at every 1
 * week counted from today.
 */
export const newDraft = (today: string): Draft => ({
  title: "",
  notes: "",
  kind: "oneOff",
  mode: "scheduledDay",
  date: today,
  hasTime: false,
  timeOfDay: "",
  every: "1",
  unit: "months",
  firstDue: today,
  afterStart: "firstDue",
  lastDone: "",
  hasEnd: false,
  endDate: "",
  pattern: "interval",
  calEvery: "1",
  calUnit: "weeks",
  weekdays: [],
  day: "1",
  ordinal: "first",
  weekday: "monday",
  calFrom: today,
  missPolicy: defaultPolicyOf("oneOff"),
  policyTouched: false,
  assigneeId: "",
  roomId: "",
});

/** A task opens as itself: its schedule fills the fields of its kind, the other kind's fields start as for a new task. */
export function draftOf(task: Task, today: string): Draft {
  const base = {
    ...newDraft(today),
    title: task.title,
    notes: task.notes ?? "",
    hasTime: task.time_of_day !== undefined,
    timeOfDay: task.time_of_day ?? "",
    assigneeId: task.assignee_id ?? "",
    roomId: task.room_id ?? "",
    // A task shows the policy it has, and changing its kind does not silently change it.
    missPolicy: task.miss_policy,
    policyTouched: true,
  };
  const schedule = task.schedule;
  if (schedule.kind === "calendar") {
    const { rule } = schedule;
    return {
      ...base,
      kind: "calendar",
      calFrom: schedule.from,
      hasEnd: schedule.end !== undefined,
      endDate: schedule.end ?? "",
      pattern: rule.pattern,
      calEvery: String(rule.every),
      ...(rule.pattern === "interval" ? { calUnit: rule.unit } : {}),
      ...(rule.pattern === "weekdays" ? { weekdays: weekdays.filter((day) => rule.weekdays.includes(day)) } : {}),
      ...(rule.pattern === "dayOfMonth" ? { day: String(rule.day) } : {}),
      ...(rule.pattern === "nthWeekday" ? { ordinal: rule.ordinal, weekday: rule.weekday } : {}),
    };
  }
  if (schedule.kind === "afterCompletion") {
    return {
      ...base,
      kind: "afterCompletion",
      every: String(schedule.every),
      unit: schedule.unit,
      firstDue: schedule.firstDue,
      hasEnd: schedule.end !== undefined,
      endDate: schedule.end ?? "",
    };
  }
  const when = schedule.when;
  return { ...base, mode: when.mode, date: when.mode === "noDate" ? today : when.date };
}

/** The part of a schedule that is missing or unusable, for the note that says so; null when the schedule can be sent. */
export type ScheduleProblem = "date" | "every" | "firstDue" | "lastDone" | "end" | "weekdays" | "day" | "from";

export function problemOf(draft: Draft, today?: string): ScheduleProblem | null {
  if (draft.kind === "oneOff") return draft.mode !== "noDate" && !isDay(draft.date) ? "date" : null;
  if (draft.kind === "calendar") {
    // In the order the form reads: the pattern's own fields, then how often, then the dates.
    if (draft.pattern === "weekdays" && draft.weekdays.length === 0) return "weekdays";
    if (draft.pattern === "dayOfMonth" && !isDayOfMonth(draft.day)) return "day";
    if (!isEvery(draft.calEvery)) return "every";
    if (!isDay(draft.calFrom)) return "from";
    if (draft.hasEnd && !isDay(draft.endDate)) return "end";
    return null;
  }
  if (!isEvery(draft.every)) return "every";
  if (draft.afterStart === "lastDone") {
    if (!isDay(draft.lastDone) || (today !== undefined && draft.lastDone >= today)) return "lastDone";
  } else if (!isDay(draft.firstDue)) return "firstDue";
  if (draft.hasEnd && !isDay(draft.endDate)) return "end";
  return null;
}

/** The schedule the draft describes, or null while something it needs is missing (see `problemOf`). */
export function scheduleOf(draft: Draft, today?: string): Schedule | null {
  if (problemOf(draft, today)) return null;
  if (draft.kind === "calendar") {
    const every = Number(draft.calEvery);
    const rule: CalendarRule =
      draft.pattern === "interval"
        ? { pattern: "interval", every, unit: draft.calUnit }
        : draft.pattern === "weekdays"
          ? { pattern: "weekdays", every, weekdays: weekdays.filter((day) => draft.weekdays.includes(day)) }
          : draft.pattern === "dayOfMonth"
            ? { pattern: "dayOfMonth", every, day: Number(draft.day) }
            : { pattern: "nthWeekday", every, ordinal: draft.ordinal, weekday: draft.weekday };
    return { kind: "calendar", from: draft.calFrom, ...(draft.hasEnd ? { end: draft.endDate } : {}), rule };
  }
  if (draft.kind === "afterCompletion") {
    return {
      kind: "afterCompletion",
      every: Number(draft.every),
      unit: draft.unit,
      ...(draft.afterStart === "lastDone" ? { lastDone: draft.lastDone } : { firstDue: draft.firstDue }),
      ...(draft.hasEnd ? { end: draft.endDate } : {}),
    };
  }
  if (draft.mode === "noDate") return { kind: "oneOff", when: { mode: "noDate" } };
  return { kind: "oneOff", when: { mode: draft.mode, date: draft.date } };
}

/**
 * Which field of a repeating schedule the server's refusal (a date in the past, an end before the first due date, a
 * rule that never occurs) is about. The server identifies the field for a seeded start and validates its calculated
 * first due date against the end. Older refusals without a field use the dates already in the form.
 */
export function refusedFieldOf(draft: Draft, today: string, field?: string): "date" | AfterStart | "end" | "rule" {
  if (draft.kind === "oneOff") return "date";
  if (draft.kind === "calendar") return draft.hasEnd ? "end" : "rule";
  if (draft.hasEnd && field === "afterCompletion.end") return "end";
  if (field === "afterCompletion.firstDue" || field === "afterCompletion.lastDone" || draft.afterStart === "lastDone")
    return draft.afterStart;
  return draft.hasEnd && isDay(draft.endDate) && (draft.endDate < draft.firstDue || draft.endDate < today)
    ? "end"
    : "firstDue";
}

/** A one-off task with no date has neither a time nor a miss policy. */
export const hasDay = (draft: Draft) => !(draft.kind === "oneOff" && draft.mode === "noDate");
export const policyShown = hasDay;

export const timeOf = (draft: Draft) =>
  hasDay(draft) && draft.hasTime && draft.timeOfDay ? draft.timeOfDay : undefined;

/** The policy the task is saved with: the chosen one while it is shown, else the default of a task with no date. */
export const policyOf = (draft: Draft): MissPolicy => (policyShown(draft) ? draft.missPolicy : "staysUntilHandled");

/**
 * The draft with a change applied. Until the member has chosen a policy, it follows the kind; once chosen (or when the
 * task already has one), it stays as it is.
 */
export function withChange(draft: Draft, patch: Partial<Draft>): Draft {
  const next = { ...draft, ...patch };
  if (!hasDay(next)) {
    next.hasTime = false;
    next.timeOfDay = "";
  }
  if ("missPolicy" in patch) return { ...next, policyTouched: true };
  if ("kind" in patch && !draft.policyTouched) return { ...next, missPolicy: defaultPolicyOf(next.kind) };
  return next;
}

/**
 * Notes that hold nothing at all: only spaces and line breaks. A tab, a vertical tab or any other control character
 * is not blank here, even though `trim()` would drop it; the server refuses those notes, so they must be sent.
 */
const BLANK_NOTES = /^[\p{Zs}\n\r]*$/u;

/** The body of the request: every field, since a PUT empties what it leaves out. Nothing is cut or cleaned here. */
export function inputOf(draft: Draft, today?: string): TaskInput | null {
  const schedule = scheduleOf(draft, today);
  if (!schedule) return null;
  const time = timeOf(draft);
  return {
    title: draft.title,
    ...(BLANK_NOTES.test(draft.notes) ? {} : { notes: draft.notes }),
    schedule,
    ...(time ? { time_of_day: time } : {}),
    miss_policy: policyOf(draft),
    ...(draft.assigneeId ? { assignee_id: draft.assigneeId } : {}),
    ...(draft.roomId ? { room_id: draft.roomId } : {}),
  };
}
