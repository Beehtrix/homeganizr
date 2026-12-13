import { id, task, type Task } from "../test/tasks";
import { backTarget, savedFor } from "./backTarget";
import {
  defaultPolicyOf,
  draftOf,
  inputOf,
  isDay,
  isDayOfMonth,
  isEvery,
  newDraft,
  policyOf,
  policyShown,
  problemOf,
  refusedFieldOf,
  scheduleOf,
  withChange,
} from "./taskDraft";

const today = "2026-12-02";

test("a new task: nothing typed, on a day, today, nobody, no room", () => {
  expect(newDraft(today)).toMatchObject({
    title: "",
    notes: "",
    kind: "oneOff",
    mode: "scheduledDay",
    date: today,
    assigneeId: "",
    roomId: "",
  });
});

test("made to repeat, a new task starts at every 1 month, first due today, with no end", () => {
  expect(newDraft(today)).toMatchObject({ every: "1", unit: "months", firstDue: today, hasEnd: false, endDate: "" });
});

test("a task becomes a draft and back, whatever its date", () => {
  const dated = task(1, "A", {
    notes: "n",
    schedule: { kind: "oneOff", when: { mode: "deadline", date: "2026-12-20" } },
    assignee_id: id("a", 1),
    room_id: id("b", 1),
  });
  expect(draftOf(dated, today)).toMatchObject({
    title: "A",
    notes: "n",
    kind: "oneOff",
    mode: "deadline",
    date: "2026-12-20",
    assigneeId: id("a", 1),
    roomId: id("b", 1),
  });
  expect(inputOf(draftOf(dated, today))).toEqual({
    title: "A",
    notes: "n",
    schedule: { kind: "oneOff", when: { mode: "deadline", date: "2026-12-20" } },
    miss_policy: "staysUntilHandled",
    assignee_id: id("a", 1),
    room_id: id("b", 1),
  });
  expect(draftOf(task(2, "B"), today)).toMatchObject({
    mode: "noDate",
    date: today,
    notes: "",
    assigneeId: "",
    roomId: "",
  });
});

test("the body leaves out what is empty, and never cuts or cleans what was typed", () => {
  const draft = { ...newDraft(today), title: "  spaced title  ", notes: "   ", mode: "noDate" as const };
  expect(inputOf(draft)).toEqual({
    title: "  spaced title  ",
    schedule: { kind: "oneOff", when: { mode: "noDate" } },
    miss_policy: "staysUntilHandled",
  });
  expect(inputOf({ ...draft, notes: " a\n\nb " })?.notes).toBe(" a\n\nb ");
});

test("notes of nothing but invalid whitespace are still sent, so the server refuses them", () => {
  const draft = { ...newDraft(today), title: "x", mode: "noDate" as const };
  for (const notes of ["\t", " \t ", "\u000b", "\u000c", "\t\n\t"]) {
    expect(inputOf({ ...draft, notes })?.notes, JSON.stringify(notes)).toBe(notes);
  }
});

test("a day mode without a valid day has no schedule", () => {
  expect(scheduleOf({ ...newDraft(today), date: "" })).toBeNull();
  expect(inputOf({ ...newDraft(today), title: "x", date: "2026-1-2" })).toBeNull();
  expect(isDay("2026-12-02")).toBe(true);
});

test("the editor comes back to a path of this app, and to Now otherwise", () => {
  expect(backTarget({ from: "/house" })).toBe("/house");
  expect(backTarget({ from: "/now?x=1" })).toBe("/now?x=1");
  for (const bad of [
    undefined,
    null,
    {},
    { from: 3 },
    { from: "https://evil.example" },
    { from: "//evil.example" },
    { from: "/tasks/abc" },
  ]) {
    expect(backTarget(bad)).toBe("/now");
  }
});

test("what the editor leaves for Now is a day, or nothing", () => {
  expect(savedFor({ saved: { date: "2026-12-12" } })).toBe("2026-12-12");
  expect(savedFor(null)).toBeNull();
  expect(savedFor({ saved: {} })).toBeNull();
});

describe("a task that repeats after completion", () => {
  const repeating = task(3, "Change AC filter", {
    notes: "n",
    schedule: { kind: "afterCompletion", every: 2, unit: "weeks", firstDue: "2026-11-20", end: "2027-06-30" },
    assignee_id: id("a", 1),
  });

  test("opens as itself and saves back unchanged when untouched, even with a first due date in the past", () => {
    const draft = draftOf(repeating, today);
    expect(draft).toMatchObject({
      kind: "afterCompletion",
      every: "2",
      unit: "weeks",
      firstDue: "2026-11-20",
      hasEnd: true,
      endDate: "2027-06-30",
    });
    expect(inputOf(draft)).toEqual({
      title: "Change AC filter",
      notes: "n",
      schedule: { kind: "afterCompletion", every: 2, unit: "weeks", firstDue: "2026-11-20", end: "2027-06-30" },
      miss_policy: "staysUntilHandled",
      assignee_id: id("a", 1),
    });
  });

  test("a task without an end opens with the switch off and sends no end", () => {
    const open = task(4, "B", { schedule: { kind: "afterCompletion", every: 1, unit: "months", firstDue: today } });
    const draft = draftOf(open, today);
    expect(draft).toMatchObject({ hasEnd: false, endDate: "" });
    expect(inputOf(draft)?.schedule).toEqual({ kind: "afterCompletion", every: 1, unit: "months", firstDue: today });
  });

  test("the other kind's fields start as for a new task, and are kept when the kind changes and changes back", () => {
    const draft = draftOf(repeating, today);
    expect(draft).toMatchObject({ mode: "scheduledDay", date: today });
    const asOneOff = { ...draft, kind: "oneOff" as const };
    expect(inputOf(asOneOff)?.schedule).toEqual({ kind: "oneOff", when: { mode: "scheduledDay", date: today } });
    expect(inputOf({ ...asOneOff, kind: "afterCompletion" })?.schedule).toMatchObject({ every: 2, unit: "weeks" });
  });

  test("the end date is left out while the switch is off, and kept for when it is on again", () => {
    const draft = { ...draftOf(repeating, today), hasEnd: false };
    expect(draft.endDate).toBe("2027-06-30");
    expect(scheduleOf(draft)).toEqual({ kind: "afterCompletion", every: 2, unit: "weeks", firstDue: "2026-11-20" });
  });

  test("an interval is a whole number from 1 to 999", () => {
    for (const bad of ["", "0", "1000", "-1", "1.5", "abc", " 2"]) expect(isEvery(bad), bad).toBe(false);
    for (const good of ["1", "12", "999"]) expect(isEvery(good), good).toBe(true);
  });

  test("what is missing is told, in the order the form reads", () => {
    const base = { ...newDraft(today), kind: "afterCompletion" as const };
    expect(problemOf(base)).toBeNull();
    expect(problemOf({ ...base, every: "" })).toBe("every");
    expect(problemOf({ ...base, every: "", firstDue: "" })).toBe("every");
    expect(problemOf({ ...base, firstDue: "" })).toBe("firstDue");
    expect(problemOf({ ...base, hasEnd: true })).toBe("end");
    expect(problemOf({ ...base, hasEnd: true, endDate: "2027-01-01" })).toBeNull();
    expect(scheduleOf({ ...base, hasEnd: true })).toBeNull();
    expect(inputOf({ ...base, title: "x", every: "0" })).toBeNull();
    // a one-off's own fields do not count while it repeats, and the other way round
    expect(problemOf({ ...base, date: "" })).toBeNull();
    expect(problemOf({ ...newDraft(today), firstDue: "", every: "" })).toBeNull();
  });

  test("a refusal of the server is put at the end date when that is the date at fault, else at the first due date", () => {
    const base = { ...newDraft(today), kind: "afterCompletion" as const, hasEnd: true };
    expect(refusedFieldOf({ ...base, endDate: "2026-12-01" }, today)).toBe("end"); // before today
    expect(refusedFieldOf({ ...base, firstDue: "2026-12-10", endDate: "2026-12-05" }, today)).toBe("end"); // before the first due date
    expect(refusedFieldOf({ ...base, firstDue: "2026-12-01", endDate: "2027-01-01" }, today)).toBe("firstDue"); // in the past
    expect(refusedFieldOf({ ...base, hasEnd: false, firstDue: "2026-12-01" }, today)).toBe("firstDue");
    expect(refusedFieldOf(newDraft(today), today)).toBe("date");
  });
});

describe("a task that repeats on the calendar", () => {
  const calendar = { ...newDraft(today), kind: "calendar" as const };

  test("made to repeat on the calendar, a new task starts at every 1 week counted from today, with no end", () => {
    expect(calendar).toMatchObject({
      pattern: "interval",
      calEvery: "1",
      calUnit: "weeks",
      calFrom: today,
      hasEnd: false,
      weekdays: [],
    });
    expect(scheduleOf(calendar)).toEqual({
      kind: "calendar",
      from: today,
      rule: { pattern: "interval", every: 1, unit: "weeks" },
    });
  });

  test("each pattern becomes the contract's rule, the weekdays Monday first and the end only while the switch is on", () => {
    expect(
      scheduleOf({ ...calendar, pattern: "weekdays", weekdays: ["sunday", "monday", "thursday"], calEvery: "2" }),
    ).toEqual({
      kind: "calendar",
      from: today,
      rule: { pattern: "weekdays", every: 2, weekdays: ["monday", "thursday", "sunday"] },
    });
    expect(
      scheduleOf({ ...calendar, pattern: "dayOfMonth", day: "31", calEvery: "6" })?.kind === "calendar" &&
        scheduleOf({ ...calendar, pattern: "dayOfMonth", day: "31", calEvery: "6" }),
    ).toMatchObject({
      rule: { pattern: "dayOfMonth", every: 6, day: 31 },
    });
    expect(
      scheduleOf({
        ...calendar,
        pattern: "nthWeekday",
        ordinal: "last",
        weekday: "friday",
        calEvery: "1",
        hasEnd: true,
        endDate: "2027-01-01",
      }),
    ).toEqual({
      kind: "calendar",
      from: today,
      end: "2027-01-01",
      rule: { pattern: "nthWeekday", every: 1, ordinal: "last", weekday: "friday" },
    });
    expect(scheduleOf({ ...calendar, hasEnd: false, endDate: "2027-01-01" })).not.toHaveProperty("end");
  });

  test("what is missing is told, in the order the form reads, and only for the pattern chosen", () => {
    expect(problemOf(calendar)).toBeNull();
    expect(problemOf({ ...calendar, pattern: "weekdays" })).toBe("weekdays");
    expect(problemOf({ ...calendar, pattern: "weekdays", calEvery: "" })).toBe("weekdays");
    expect(problemOf({ ...calendar, pattern: "weekdays", weekdays: ["monday"], calEvery: "" })).toBe("every");
    expect(problemOf({ ...calendar, pattern: "dayOfMonth", day: "32" })).toBe("day");
    expect(problemOf({ ...calendar, pattern: "dayOfMonth", day: "0" })).toBe("day");
    expect(problemOf({ ...calendar, pattern: "dayOfMonth", day: "15", calEvery: "0" })).toBe("every");
    expect(problemOf({ ...calendar, day: "99", weekdays: [] })).toBeNull(); // another pattern's fields do not count
    expect(problemOf({ ...calendar, calEvery: "1000" })).toBe("every");
    expect(problemOf({ ...calendar, calFrom: "" })).toBe("from");
    expect(problemOf({ ...calendar, hasEnd: true })).toBe("end");
    expect(inputOf({ ...calendar, title: "x", pattern: "weekdays" })).toBeNull();
    expect(
      ["1", "31", "15"].every(isDayOfMonth) && ["", "0", "32", "1.5", "abc"].every((day) => !isDayOfMonth(day)),
    ).toBe(true);
  });

  test("a past counted-from date is a date like any other", () => {
    expect(problemOf({ ...calendar, calFrom: "2020-01-01" })).toBeNull();
  });

  test("opens as itself, every pattern, and saves back unchanged", () => {
    const rules: Array<NonNullable<Extract<Task["schedule"], { kind: "calendar" }>["rule"]>> = [
      { pattern: "interval", every: 2, unit: "days" },
      { pattern: "weekdays", every: 1, weekdays: ["monday", "thursday"] },
      { pattern: "dayOfMonth", every: 6, day: 2 },
      { pattern: "nthWeekday", every: 3, ordinal: "first", weekday: "wednesday" },
    ];
    for (const rule of rules) {
      const stored = task(5, "Bulk", {
        schedule: { kind: "calendar", from: "2026-03-01", end: "2028-12-31", rule },
        miss_policy: "staysUntilHandled",
      });
      const draft = draftOf(stored, today);
      expect(draft).toMatchObject({
        kind: "calendar",
        pattern: rule.pattern,
        calFrom: "2026-03-01",
        hasEnd: true,
        endDate: "2028-12-31",
      });
      expect(inputOf(draft)).toEqual({ title: "Bulk", schedule: stored.schedule, miss_policy: "staysUntilHandled" });
    }
  });

  test("a refusal of the server is put at the end date when there is one, else at the rule", () => {
    expect(refusedFieldOf({ ...calendar, hasEnd: true, endDate: "2026-01-01" }, today)).toBe("end");
    expect(refusedFieldOf(calendar, today)).toBe("rule");
  });
});

describe("what happens if the day passes", () => {
  test("a new task follows the default of its kind until the member chooses", () => {
    expect(defaultPolicyOf("oneOff")).toBe("staysUntilHandled");
    expect(defaultPolicyOf("afterCompletion")).toBe("staysUntilHandled");
    expect(defaultPolicyOf("calendar")).toBe("autoDiscard");
    let draft = newDraft(today);
    expect(draft.missPolicy).toBe("staysUntilHandled");
    draft = withChange(draft, { kind: "calendar" });
    expect(draft.missPolicy).toBe("autoDiscard");
    draft = withChange(draft, { kind: "afterCompletion" });
    expect(draft.missPolicy).toBe("staysUntilHandled");
    draft = withChange(draft, { missPolicy: "autoDiscard" });
    expect(draft).toMatchObject({ missPolicy: "autoDiscard", policyTouched: true });
    expect(withChange(draft, { kind: "oneOff" }).missPolicy).toBe("autoDiscard");
    expect(withChange(draft, { kind: "calendar" }).missPolicy).toBe("autoDiscard");
  });

  test("choosing the policy the kind already has is still a choice", () => {
    const draft = withChange(withChange(newDraft(today), { kind: "calendar" }), { missPolicy: "autoDiscard" });
    expect(withChange(draft, { kind: "oneOff" }).missPolicy).toBe("autoDiscard");
  });

  test("an existing task shows its stored policy and changing its kind does not change it", () => {
    for (const stored of ["autoDiscard", "staysUntilHandled"] as const) {
      const draft = draftOf(task(6, "T", { miss_policy: stored }), today);
      expect(draft).toMatchObject({ missPolicy: stored, policyTouched: true });
      for (const kind of ["calendar", "afterCompletion", "oneOff"] as const)
        expect(withChange(draft, { kind }).missPolicy).toBe(stored);
    }
  });

  test("it is asked for every kind but a one-off task with no date, which is sent as stays until handled", () => {
    const draft = withChange(newDraft(today), { missPolicy: "autoDiscard" });
    expect(policyShown(draft)).toBe(true);
    expect(policyShown({ ...draft, mode: "deadline" })).toBe(true);
    expect(policyShown({ ...draft, kind: "afterCompletion", mode: "noDate" })).toBe(true);
    expect(policyShown({ ...draft, kind: "calendar", mode: "noDate" })).toBe(true);
    expect(policyShown({ ...draft, mode: "noDate" })).toBe(false);
    expect(policyOf(draft)).toBe("autoDiscard");
    expect(policyOf({ ...draft, mode: "noDate" })).toBe("staysUntilHandled");
    expect(inputOf({ ...draft, title: "x", mode: "noDate" })?.miss_policy).toBe("staysUntilHandled");
  });
});
