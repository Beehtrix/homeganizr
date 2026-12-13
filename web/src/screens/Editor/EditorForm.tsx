import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { ServerMessage } from "../../api/serverMessage";
import { pathWithFilter, searchOf } from "../../filters/filter";
import { Button, ButtonLink } from "../../components/Button/Button";
import { Chip } from "../../components/Chip/Chip";
import {
  SchedulePlainHint,
  SchedulePlainResult,
  SchedulePlainWaiting,
} from "../../components/SchedulePlain/SchedulePlain";
import { OptionCards } from "../../components/OptionCards/OptionCards";
import { SegmentedControl } from "../../components/SegmentedControl/SegmentedControl";
import { Select } from "../../components/Select/Select";
import { TextInput } from "../../components/TextInput/TextInput";
import { Toggle } from "../../components/Toggle/Toggle";
import { Label } from "../../components/Type/Type";
import { useFormat } from "../../i18n/format";
import { useSingleShot } from "../../lib/useSingleShot";
import type { HouseholdMember } from "../../members/queries";
import type { Room } from "../../rooms/queries";
import { useSchedulePreview } from "../../schedule/queries";
import { refusalOf, useSaveTask } from "../../tasks/queries";
import {
  everyMax,
  everyMin,
  hasDay,
  inputOf,
  isDay,
  isEvery,
  ordinals,
  patterns,
  policyOf,
  policyShown,
  problemOf,
  refusedFieldOf,
  scheduleOf,
  timeOf,
  weekdays,
  withChange,
  type AfterStart,
  type DateMode,
  type Draft,
  type IntervalUnit,
  type Kind,
  type MissPolicy,
  type Ordinal,
  type Pattern,
  type Weekday,
} from "../../tasks/taskDraft";
import { Panel } from "../House/Panel";
import { EditorHistory, type TaskCompletion } from "./EditorHistory";
import { EditorNote } from "./EditorNote";
import { LifePanel } from "./LifePanel";
import styles from "./EditorScreen.module.css";

type Field =
  | "title"
  | "notes"
  | "date"
  | "time"
  | "every"
  | AfterStart
  | "end"
  | "weekdays"
  | "day"
  | "from"
  | "rule"
  | "person"
  | "room"
  | "save";
type Problems = Partial<Record<Field, string>>;

export type EditorFormProps = {
  /** The task being edited; none for a new one. */
  taskId: string | undefined;
  /** What the form starts with. Taken once: nothing read later (a refetch, a live message) replaces what is typed. */
  initial: Draft;
  members: HouseholdMember[];
  rooms: Room[];
  /** The household's day. */
  today: string;
  /** Where Cancel goes, and where a save returns to (Now instead, for a task saved for a later day). */
  from: string;
  /** Opened from Upcoming or All tasks: a save returns there, even for a later day (that is where such a task shows). */
  returnsHere: boolean;
  /** Tells the screen that this member's own delete is on its way (true) or has been refused (false). */
  onDeleting: (active: boolean) => void;
  completions?: TaskCompletion[];
  /** For a task that exists: what the server says of it now (read again after a live signal, never copied into the form). */
  current?: { title: string; paused: boolean; repeats: boolean };
};

/**
 * The editor of a task, one-off or repeating (after completion or on the calendar): what, when, what if the day passes, who and where. Its fields belong to the form until it is saved. One press, one
 * request: Enter twice, or Enter then a click, sends one save.
 */
export function EditorForm({
  taskId,
  initial,
  members,
  rooms,
  today,
  from,
  returnsHere,
  onDeleting,
  completions,
  current,
}: EditorFormProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const save = useSaveTask(taskId);
  const once = useSingleShot();
  const form = useRef<HTMLFormElement>(null);
  const format = useFormat();
  const [typed, setDraft] = useState(initial);
  const [problems, setProblems] = useState<Problems>({});
  const [saving, setSaving] = useState(false);
  const ids = {
    title: useId(),
    notes: useId(),
    date: useId(),
    time: useId(),
    every: useId(),
    firstDue: useId(),
    lastDone: useId(),
    end: useId(),
    day: useId(),
    from: useId(),
    pattern: useId(),
    person: useId(),
    room: useId(),
    save: useId(),
    roomField: useId(),
  };
  // While a save is on its way the form is busy: the request carries what is on screen, and nothing typed is lost.
  const savingNow = useRef(false);
  const change = (patch: Partial<Draft>) => {
    if (savingNow.current) return;
    setDraft((was) => withChange(was, patch));
    // A note belongs to what was typed: changing the field it sits on takes it away. The first due date and the end date
    // are read together by the server, so a note on one goes when either changes.
    const gone = new Set<Field>();
    if ("title" in patch) gone.add("title");
    if ("notes" in patch) gone.add("notes");
    if ("date" in patch || "mode" in patch) gone.add("date");
    if ("timeOfDay" in patch || "hasTime" in patch || "mode" in patch || "kind" in patch) gone.add("time");
    if ("every" in patch || "unit" in patch) {
      gone.add("every");
      if (typed.kind === "afterCompletion" && typed.afterStart === "lastDone") {
        gone.add("lastDone");
        gone.add("end");
      }
    }
    if ("firstDue" in patch || "endDate" in patch) (["firstDue", "end"] as const).forEach((field) => gone.add(field));
    if ("afterStart" in patch || "lastDone" in patch)
      (["firstDue", "lastDone", "end"] as const).forEach((field) => gone.add(field));
    // A calendar rule is read as a whole by the server: a note on the rule or its dates goes when any part of them changes.
    if (
      "calEvery" in patch ||
      "calUnit" in patch ||
      "pattern" in patch ||
      "weekdays" in patch ||
      "day" in patch ||
      "ordinal" in patch ||
      "weekday" in patch
    )
      (["every", "weekdays", "day", "rule", "end"] as const).forEach((field) => gone.add(field));
    if ("calFrom" in patch || "endDate" in patch)
      (["from", "end", "rule"] as const).forEach((field) => gone.add(field));
    if ("kind" in patch)
      (["date", "every", "firstDue", "lastDone", "end", "weekdays", "day", "from", "rule"] as const).forEach((field) =>
        gone.add(field),
      );
    if ("assigneeId" in patch) gone.add("person");
    if ("roomId" in patch) gone.add("room");
    if (gone.size > 0)
      setProblems((was) =>
        Object.keys(was).some((field) => gone.has(field as Field))
          ? Object.fromEntries(Object.entries(was).filter(([field]) => !gone.has(field as Field)))
          : was,
      );
  };
  // The answer belongs to this editor: once the member has left it, the answer moves nobody and fills nothing.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);
  // A person or a room removed elsewhere while the form is open falls back, visibly, to Nobody or No room, and that is
  // what is saved.
  const draft: Draft = {
    ...typed,
    assigneeId: members.some((member) => member.id === typed.assigneeId) ? typed.assigneeId : "",
    roomId: rooms.some((room) => room.id === typed.roomId) ? typed.roomId : "",
  };
  const missing = problemOf(draft, today);
  const missingTime = hasDay(draft) && draft.hasTime && !draft.timeOfDay;
  const schedule = missingTime ? null : scheduleOf(draft, today);
  const preview = useSchedulePreview(schedule, taskId, policyOf(draft), timeOf(draft), today);
  const usesLastDone = draft.kind === "afterCompletion" && draft.afterStart === "lastDone";
  const seedRefusal =
    usesLastDone && preview.error instanceof ServerMessage && preview.error.code === "invalid_schedule"
      ? preview.error
      : undefined;
  // A day that is today or later is noted as soon as it is picked, as the interval is, not only on saving.
  const lastDoneLate = usesLastDone && isDay(draft.lastDone) && today !== undefined && draft.lastDone >= today;
  const lastDoneProblem =
    problems.lastDone ??
    (lastDoneLate ? t("screens.editor.noteLastDone") : undefined) ??
    (seedRefusal?.field === "afterCompletion.lastDone" ? seedRefusal.message : undefined);
  const endProblem = problems.end ?? (seedRefusal?.field === "afterCompletion.end" ? seedRefusal.message : undefined);

  const focus = (field: Exclude<Field, "save">) => {
    const target = {
      title: () => document.getElementById(ids.title),
      notes: () => document.getElementById(ids.notes),
      date: () => document.getElementById(ids.date),
      time: () => document.getElementById(ids.time),
      every: () => document.getElementById(ids.every),
      firstDue: () => document.getElementById(ids.firstDue),
      lastDone: () => document.getElementById(ids.lastDone),
      end: () => document.getElementById(ids.end),
      weekdays: () => form.current?.querySelector<HTMLElement>("input[name=weekdays]"),
      day: () => document.getElementById(ids.day),
      from: () => document.getElementById(ids.from),
      rule: () => document.getElementById(ids.pattern),
      person: () => form.current?.querySelector<HTMLElement>("input[name=person]:checked"),
      room: () => document.getElementById(ids.roomField),
    }[field]();
    target?.focus();
  };

  function submit(event: FormEvent) {
    event.preventDefault();
    void once(async () => {
      setProblems({});
      const body = inputOf(draft, today);
      if (draft.title.trim() === "") {
        setProblems({ title: t("screens.editor.noteTitle") });
        return focus("title");
      }
      if (!body || missing) {
        const field = missing ?? "date";
        setProblems({
          [field]:
            field === "every"
              ? t("screens.editor.noteEvery", { min: everyMin, max: everyMax })
              : field === "firstDue"
                ? t("screens.editor.noteFirstDue")
                : field === "lastDone"
                  ? t("screens.editor.noteLastDone")
                  : field === "end"
                    ? t("screens.editor.noteEnd")
                    : field === "weekdays"
                      ? t("screens.editor.noteWeekdays")
                      : field === "day"
                        ? t("screens.editor.noteDay", { min: 1, max: 31 })
                        : field === "from"
                          ? t("screens.editor.noteFrom")
                          : t("screens.editor.noteDate"),
        });
        return focus(field);
      }
      if (missingTime) {
        setProblems({ time: t("screens.editor.noteTime") });
        return focus("time");
      }
      savingNow.current = true;
      setSaving(true);
      try {
        const saved = await save(body);
        if (!mounted.current) return;
        // A task on a later day is not on Now yet, and nothing else shows it: the editor goes to Now, which says so,
        // once. The server says which day, in its answer to the save: nothing else is asked. Opened from Upcoming, it
        // returns there instead: that is where such a task shows.
        const later = returnsHere ? undefined : saved.shows_on_now_from;
        // Back on Now it keeps the filter it was opened through.
        void navigate(later ? pathWithFilter("/now", searchOf(from)) : from, {
          state: later ? { saved: { date: later } } : null,
        });
      } catch (error) {
        if (!mounted.current) return;
        const refusal = refusalOf(error);
        const field: Field =
          refusal === "invalid_title"
            ? "title"
            : refusal === "invalid_notes"
              ? "notes"
              : refusal === "invalid_time_of_day"
                ? "time"
                : refusal === "invalid_schedule"
                  ? refusedFieldOf(draft, today, error instanceof ServerMessage ? error.field : undefined)
                  : refusal === "member_not_found"
                    ? "person"
                    : refusal === "room_not_found"
                      ? "room"
                      : "save";
        // The server's words when it gave them, for the refusals it makes on purpose; ours for anything else.
        const text =
          refusal !== "failed" && error instanceof ServerMessage ? error.message : t("screens.editor.noteFailed");
        setProblems({ [field]: text });
        if (field !== "save") focus(field);
      } finally {
        savingNow.current = false;
        if (mounted.current) setSaving(false);
      }
    });
  }

  const person = members.find((member) => member.id === draft.assigneeId);
  const room = rooms.find((other) => other.id === draft.roomId);
  const dateLabel = draft.mode === "deadline" ? t("screens.editor.deadline") : t("screens.editor.scheduledDay");
  const noteIds = {
    title: `${ids.title}-note`,
    notes: `${ids.notes}-note`,
    date: `${ids.date}-note`,
    time: `${ids.time}-note`,
    every: `${ids.every}-note`,
    firstDue: `${ids.firstDue}-note`,
    lastDone: `${ids.lastDone}-note`,
    end: `${ids.end}-note`,
    weekdays: `${ids.every}-weekdays-note`,
    day: `${ids.day}-note`,
    from: `${ids.from}-note`,
    rule: `${ids.pattern}-note`,
    person: `${ids.person}-note`,
    room: `${ids.room}-note`,
    save: `${ids.save}-note`,
  };
  /** What a field says about its note: marked invalid, and described by it, while there is one. */
  const aboutNote = (field: Field, problem = problems[field]) => ({
    "aria-invalid": problem ? true : undefined,
    "aria-describedby": problem ? noteIds[field] : undefined,
  });
  const about = {
    title: aboutNote("title"),
    notes: aboutNote("notes"),
    date: aboutNote("date"),
    time: aboutNote("time"),
    every: aboutNote("every"),
    firstDue: aboutNote("firstDue"),
    lastDone: aboutNote("lastDone", lastDoneProblem),
    end: aboutNote("end", endProblem),
    day: aboutNote("day"),
    from: aboutNote("from"),
    rule: aboutNote("rule"),
    room: aboutNote("room"),
  };
  /** What a field says while a save is on its way: read-only, and busy for a reader. */
  const busy = { readOnly: saving, "aria-disabled": saving || undefined };

  const modeOptions: { value: DateMode; label: string }[] = [
    { value: "scheduledDay", label: t("screens.editor.onDay") },
    { value: "deadline", label: t("screens.editor.byDeadline") },
    { value: "noDate", label: t("screens.editor.noDate") },
  ];
  const kindOptions: { value: Kind; title: string; text: string }[] = [
    { value: "oneOff", title: t("screens.editor.kindOneOff"), text: t("screens.editor.kindOneOffText") },
    { value: "afterCompletion", title: t("screens.editor.kindAfter"), text: t("screens.editor.kindAfterText") },
    { value: "calendar", title: t("screens.editor.kindCalendar"), text: t("screens.editor.kindCalendarText") },
  ];
  // The unit's name agrees with the number where the language needs it ("1 month", "2 months"); an empty number reads as many.
  const count = isEvery(draft.every) ? Number(draft.every) : 2;
  const unitOptions: { value: IntervalUnit; label: string }[] = [
    { value: "days", label: t("screens.editor.unitDays", { count }) },
    { value: "weeks", label: t("screens.editor.unitWeeks", { count }) },
    { value: "months", label: t("screens.editor.unitMonths", { count }) },
    { value: "years", label: t("screens.editor.unitYears", { count }) },
  ];
  // The same for the calendar's own count, which also names weeks and months on their own.
  const calCount = isEvery(draft.calEvery) ? Number(draft.calEvery) : 2;
  const calUnitOptions: { value: IntervalUnit; label: string }[] = [
    { value: "days", label: t("screens.editor.unitDays", { count: calCount }) },
    { value: "weeks", label: t("screens.editor.unitWeeks", { count: calCount }) },
    { value: "months", label: t("screens.editor.unitMonths", { count: calCount }) },
    { value: "years", label: t("screens.editor.unitYears", { count: calCount }) },
  ];
  const patternLabels: Record<Pattern, string> = {
    interval: t("screens.editor.patternInterval"),
    weekdays: t("screens.editor.patternWeekdays"),
    dayOfMonth: t("screens.editor.patternDayOfMonth"),
    nthWeekday: t("screens.editor.patternNth"),
  };
  const ordinalLabels: Record<Ordinal, string> = {
    first: t("calendar.ordinalFirst"),
    second: t("calendar.ordinalSecond"),
    third: t("calendar.ordinalThird"),
    fourth: t("calendar.ordinalFourth"),
    last: t("calendar.ordinalLast"),
  };
  const countedFromHint =
    draft.pattern === "interval"
      ? draft.calUnit === "days"
        ? t("screens.editor.countedFromHintDays")
        : draft.calUnit === "weeks"
          ? t("screens.editor.countedFromHintWeeks")
          : draft.calUnit === "months"
            ? t("screens.editor.countedFromHintMonths")
            : t("screens.editor.countedFromHintYears")
      : draft.pattern === "weekdays"
        ? t("screens.editor.countedFromHintWeeks")
        : t("screens.editor.countedFromHintMonths");
  const policyOptions: { value: MissPolicy; title: string; text: string }[] = [
    { value: "autoDiscard", title: t("screens.editor.policyAuto"), text: t("screens.editor.policyAutoText") },
    { value: "staysUntilHandled", title: t("screens.editor.policyStays"), text: t("screens.editor.policyStaysText") },
  ];
  const personOptions = [
    { value: "", label: t("chip.nobody") },
    ...members.map((member) => ({ value: member.id, label: member.name })),
  ];

  const whatId = useId();
  const whenId = useId();
  const policyId = useId();
  const whoId = useId();

  /** The N of "every N" of the calendar's patterns. */
  const everyInput = (label: string) => (
    <TextInput
      id={ids.every}
      type="number"
      look="num"
      hideLabel
      label={label}
      min={everyMin}
      max={everyMax}
      value={draft.calEvery}
      {...busy}
      {...about.every}
      onChange={(event) => change({ calEvery: event.target.value })}
    />
  );

  const ending = (
    <div className={styles.sub}>
      <div className={styles.field}>
        <div className={styles.rule}>
          <Toggle
            label={t("screens.editor.endsOnDate")}
            checked={draft.hasEnd}
            aria-disabled={saving || undefined}
            onChange={(event) => {
              // Switched off, the date is not part of the schedule any more: what was said about it goes.
              if (!event.target.checked && !savingNow.current) setProblems((was) => ({ ...was, end: undefined }));
              change({ hasEnd: event.target.checked });
            }}
          />
          {draft.hasEnd ? (
            <TextInput
              id={ids.end}
              type="date"
              look="date"
              hideLabel
              label={t("screens.editor.endDate")}
              value={draft.endDate}
              {...busy}
              {...about.end}
              onChange={(event) => change({ endDate: event.target.value })}
            />
          ) : null}
        </div>
        <EditorNote id={noteIds.end} text={endProblem} />
      </div>
    </div>
  );

  const facts = (
    <div className={styles.facts}>
      {policyShown(draft) ? (
        <div className={styles.fact}>
          <Label>{t("screens.editor.policyPanel")}</Label>
          <b>{draft.missPolicy === "autoDiscard" ? t("screens.editor.factDrops") : t("screens.editor.factStays")}</b>
        </div>
      ) : null}
      <div className={styles.fact}>
        <Label>{t("screens.editor.factPerson")}</Label>
        {person ? <Chip variant="person" name={person.name} color={person.colour} /> : <Chip variant="nobody" />}
      </div>
      <div className={styles.fact}>
        <Label>{t("screens.editor.factRoom")}</Label>
        {room ? <Chip variant="room" name={room.name} /> : <Chip variant="noRoom" />}
      </div>
    </div>
  );

  return (
    <form
      className={taskId && !policyShown(draft) ? `${styles.editor} ${styles.withoutPolicy}` : styles.editor}
      ref={form}
      onSubmit={submit}
      noValidate
    >
      <Panel id={whatId} title={t("screens.editor.whatPanel")}>
        <div className={styles.fields}>
          <div className={styles.field}>
            <TextInput
              id={ids.title}
              label={t("screens.editor.titleLabel")}
              look="title"
              value={draft.title}
              placeholder={t("screens.editor.titlePlaceholder")}
              autoComplete="off"
              {...busy}
              {...about.title}
              onChange={(event) => change({ title: event.target.value })}
            />
            <EditorNote id={noteIds.title} text={problems.title} />
          </div>
          <div className={styles.field}>
            <TextInput
              multiline
              id={ids.notes}
              label={t("screens.editor.notesLabel")}
              value={draft.notes}
              {...busy}
              {...about.notes}
              onChange={(event) => change({ notes: event.target.value })}
            />
            <EditorNote id={noteIds.notes} text={problems.notes} />
          </div>
        </div>
      </Panel>

      <Panel id={whenId} title={t("screens.editor.whenPanel")}>
        <div className={styles.fields}>
          <OptionCards
            legend={t("screens.editor.kindLegend")}
            name="schedule-kind"
            busy={saving}
            value={draft.kind}
            options={kindOptions}
            onChange={(kind) => change({ kind: kind as Kind })}
          />
          {draft.kind === "oneOff" ? (
            <div className={styles.sub}>
              <div className={styles.field}>
                <span className={styles.fieldLabel} aria-hidden="true">
                  {t("screens.editor.dateChoice")}
                </span>
                <SegmentedControl
                  hideLegend
                  legend={t("screens.editor.dateChoice")}
                  name="date-mode"
                  busy={saving}
                  value={draft.mode}
                  options={modeOptions}
                  onChange={(mode) => change({ mode: mode as DateMode })}
                />
              </div>
              {draft.mode === "noDate" ? null : (
                <div className={styles.field}>
                  <TextInput
                    id={ids.date}
                    type="date"
                    look="date"
                    label={dateLabel}
                    value={draft.date}
                    {...busy}
                    {...about.date}
                    onChange={(event) => change({ date: event.target.value })}
                  />
                  <EditorNote id={noteIds.date} text={problems.date} />
                </div>
              )}
            </div>
          ) : draft.kind === "calendar" ? (
            <>
              <div className={styles.sub}>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor={ids.pattern}>
                    {t("screens.editor.patternLabel")}
                  </label>
                  <Select
                    block
                    id={ids.pattern}
                    value={draft.pattern}
                    aria-disabled={saving || undefined}
                    {...about.rule}
                    onChange={(event) => change({ pattern: event.target.value as Pattern })}
                  >
                    {patterns.map((pattern) => (
                      <option key={pattern} value={pattern}>
                        {patternLabels[pattern]}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className={styles.field}>
                  {draft.pattern === "interval" ? (
                    <div className={styles.rule} role="group" aria-label={t("screens.editor.ruleLegend")}>
                      <span>
                        {draft.calUnit === "weeks"
                          ? t("screens.editor.everyCalendarWeeks", { count: calCount })
                          : t("screens.editor.everyCalendar", { count: calCount })}
                      </span>
                      {everyInput(t("screens.editor.everyLabel"))}
                      <Select
                        aria-label={t("screens.editor.unitLabel")}
                        value={draft.calUnit}
                        aria-disabled={saving || undefined}
                        onChange={(event) => change({ calUnit: event.target.value as IntervalUnit })}
                      >
                        {calUnitOptions.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </Select>
                    </div>
                  ) : draft.pattern === "weekdays" ? (
                    <>
                      <SegmentedControl
                        multiple
                        days
                        hideLegend
                        legend={t("screens.editor.weekdaysLegend")}
                        name="weekdays"
                        busy={saving}
                        describedBy={problems.weekdays ? noteIds.weekdays : undefined}
                        value={draft.weekdays}
                        options={weekdays.map((day, index) => ({
                          value: day,
                          label: format.weekdayKey(index),
                          accessibleName: format.weekdayAt(index),
                        }))}
                        onChange={(chosen) => change({ weekdays: chosen as Weekday[] })}
                      />
                      <EditorNote id={noteIds.weekdays} text={problems.weekdays} />
                      <div className={styles.rule} role="group" aria-label={t("screens.editor.ruleLegend")}>
                        <span>{t("screens.editor.everyCalendarWeeks", { count: calCount })}</span>
                        {everyInput(t("screens.editor.everyWeeksLabel"))}
                        <span>{t("screens.editor.unitWeeks", { count: calCount })}</span>
                      </div>
                    </>
                  ) : draft.pattern === "dayOfMonth" ? (
                    <div className={styles.rule} role="group" aria-label={t("screens.editor.ruleLegend")}>
                      <span>{t("screens.editor.dayOfMonthLead")}</span>
                      <TextInput
                        id={ids.day}
                        type="number"
                        look="num"
                        hideLabel
                        label={t("screens.editor.dayLabel")}
                        min={1}
                        max={31}
                        value={draft.day}
                        {...busy}
                        {...about.day}
                        onChange={(event) => change({ day: event.target.value })}
                      />
                      <span>{t("screens.editor.ofTheMonthEvery", { count: calCount })}</span>
                      {everyInput(t("screens.editor.everyMonthsLabel"))}
                      <span>{t("screens.editor.unitMonths", { count: calCount })}</span>
                    </div>
                  ) : (
                    <div className={styles.rule} role="group" aria-label={t("screens.editor.ruleLegend")}>
                      <span>{t("screens.editor.theWord")}</span>
                      <Select
                        aria-label={t("screens.editor.ordinalLabel")}
                        value={draft.ordinal}
                        aria-disabled={saving || undefined}
                        onChange={(event) => change({ ordinal: event.target.value as Ordinal })}
                      >
                        {ordinals.map((ordinal) => (
                          <option key={ordinal} value={ordinal}>
                            {ordinalLabels[ordinal]}
                          </option>
                        ))}
                      </Select>
                      <Select
                        aria-label={t("screens.editor.weekdayLabel")}
                        value={draft.weekday}
                        aria-disabled={saving || undefined}
                        onChange={(event) => change({ weekday: event.target.value as Weekday })}
                      >
                        {weekdays.map((day, index) => (
                          <option key={day} value={day}>
                            {format.weekdayAt(index)}
                          </option>
                        ))}
                      </Select>
                      <span>{t("screens.editor.ofTheMonthEvery", { count: calCount })}</span>
                      {everyInput(t("screens.editor.everyMonthsLabel"))}
                      <span>{t("screens.editor.unitMonths", { count: calCount })}</span>
                    </div>
                  )}
                  <EditorNote id={noteIds.every} text={problems.every} />
                  <EditorNote id={noteIds.day} text={problems.day} />
                  <EditorNote id={noteIds.rule} text={problems.rule} />
                </div>
                <div className={styles.field}>
                  <TextInput
                    id={ids.from}
                    type="date"
                    look="date"
                    label={t("screens.editor.countedFrom")}
                    hint={countedFromHint}
                    value={draft.calFrom}
                    {...busy}
                    {...about.from}
                    onChange={(event) => change({ calFrom: event.target.value })}
                  />
                  <EditorNote id={noteIds.from} text={problems.from} />
                </div>
              </div>
            </>
          ) : (
            <>
              <div className={styles.sub}>
                <div className={styles.field}>
                  <div className={styles.rule} role="group" aria-label={t("screens.editor.ruleLegend")}>
                    <span>{t("screens.editor.every")}</span>
                    <TextInput
                      id={ids.every}
                      type="number"
                      look="num"
                      hideLabel
                      label={t("screens.editor.everyLabel")}
                      min={everyMin}
                      max={everyMax}
                      value={draft.every}
                      {...busy}
                      {...about.every}
                      onChange={(event) => change({ every: event.target.value })}
                    />
                    <Select
                      aria-label={t("screens.editor.unitLabel")}
                      value={draft.unit}
                      aria-disabled={saving || undefined}
                      onChange={(event) => change({ unit: event.target.value as IntervalUnit })}
                    >
                      {unitOptions.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </Select>
                    <span>{t("screens.editor.afterDone")}</span>
                  </div>
                  <EditorNote id={noteIds.every} text={problems.every} />
                </div>
                {!taskId ? (
                  <SegmentedControl
                    legend={t("screens.editor.afterStart")}
                    name="after-start"
                    size="sm"
                    busy={saving}
                    value={draft.afterStart}
                    options={[
                      { value: "firstDue", label: t("screens.editor.firstDue") },
                      { value: "lastDone", label: t("screens.editor.lastDone") },
                    ]}
                    onChange={(afterStart) => change({ afterStart: afterStart as AfterStart })}
                  />
                ) : null}
                <div className={styles.field}>
                  {usesLastDone ? (
                    <TextInput
                      key="lastDone"
                      id={ids.lastDone}
                      type="date"
                      look="date"
                      label={t("screens.editor.lastDone")}
                      hint={t("screens.editor.lastDoneHint")}
                      value={draft.lastDone}
                      {...busy}
                      {...about.lastDone}
                      onChange={(event) => change({ lastDone: event.target.value })}
                    />
                  ) : (
                    <TextInput
                      key="firstDue"
                      id={ids.firstDue}
                      type="date"
                      look="date"
                      label={t("screens.editor.firstDue")}
                      hint={t("screens.editor.firstDueHint")}
                      value={draft.firstDue}
                      {...busy}
                      {...about.firstDue}
                      onChange={(event) => change({ firstDue: event.target.value })}
                    />
                  )}
                  <EditorNote id={noteIds.firstDue} text={problems.firstDue} />
                  <EditorNote id={noteIds.lastDone} text={lastDoneProblem} />
                </div>
              </div>
            </>
          )}
          {hasDay(draft) ? (
            <div className={styles.sub}>
              <div className={styles.timeRule}>
                <Toggle
                  label={t("screens.editor.atSetTime")}
                  aria-describedby={`${ids.time}-hint`}
                  checked={draft.hasTime}
                  aria-disabled={saving || undefined}
                  onChange={(event) => change({ hasTime: event.target.checked })}
                />
                {draft.hasTime ? (
                  <TextInput
                    id={ids.time}
                    type="time"
                    look="time"
                    hideLabel
                    label={t("screens.editor.timeOfDay")}
                    value={draft.timeOfDay}
                    {...busy}
                    {...about.time}
                    onChange={(event) => change({ timeOfDay: event.target.value })}
                  />
                ) : null}
              </div>
              <p id={`${ids.time}-hint`} className={styles.policyHint}>
                {t("screens.editor.timeHint")}
              </p>
              <EditorNote id={noteIds.time} text={problems.time} />
            </div>
          ) : null}
          {draft.kind !== "oneOff" ? ending : null}
        </div>
      </Panel>

      {policyShown(draft) ? (
        <Panel id={policyId} title={t("screens.editor.policyPanel")}>
          <div className={styles.fields}>
            <OptionCards
              legend={t("screens.editor.policyLegend")}
              name="miss-policy"
              busy={saving}
              reselect
              value={draft.missPolicy}
              options={policyOptions}
              onChange={(missPolicy) => change({ missPolicy: missPolicy as MissPolicy })}
            />
            <p className={styles.policyHint}>
              {draft.kind === "calendar" ? t("screens.editor.policyHintCalendar") : t("screens.editor.policyHintOther")}
            </p>
          </div>
        </Panel>
      ) : null}

      <Panel id={whoId} title={t("screens.editor.whoPanel")}>
        <div className={styles.cols}>
          <div className={styles.field}>
            <span className={styles.fieldLabel} aria-hidden="true">
              {t("screens.editor.person")}
            </span>
            <SegmentedControl
              hideLegend
              legend={t("screens.editor.person")}
              name="person"
              busy={saving}
              value={draft.assigneeId}
              options={personOptions}
              onChange={(assigneeId) => change({ assigneeId })}
            />
            <EditorNote id={noteIds.person} text={problems.person} />
          </div>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor={ids.roomField}>
              {t("screens.editor.room")}
            </label>
            <Select
              block
              id={ids.roomField}
              value={draft.roomId}
              aria-disabled={saving || undefined}
              {...about.room}
              onChange={(event) => change({ roomId: event.target.value })}
            >
              <option value="">{t("chip.noRoom")}</option>
              {rooms.map((other) => (
                <option key={other.id} value={other.id}>
                  {other.name}
                </option>
              ))}
            </Select>
            <EditorNote id={noteIds.room} text={problems.room} />
          </div>
        </div>
      </Panel>

      {taskId ? <EditorHistory completions={completions ?? []} members={members} /> : null}
      {taskId && current ? (
        <LifePanel
          taskId={taskId}
          title={current.title}
          paused={current.paused}
          repeats={current.repeats}
          from={from}
          onDeleting={onDeleting}
        />
      ) : null}

      <aside className={styles.side}>
        <div>
          {schedule ? (
            <SchedulePlainResult
              preview={preview}
              today={today}
              fieldRefusal={
                seedRefusal?.field === "afterCompletion.lastDone" || seedRefusal?.field === "afterCompletion.end"
              }
            >
              {facts}
            </SchedulePlainResult>
          ) : missing === "weekdays" ? (
            <SchedulePlainWaiting
              sentence={t("screens.editor.noteWeekdays")}
              dates={t("screens.editor.pickWeekdayDates")}
            >
              {facts}
            </SchedulePlainWaiting>
          ) : (
            <SchedulePlainHint
              echo={lastDoneLate}
              hint={
                missingTime
                  ? t("screens.editor.noteTime")
                  : lastDoneLate
                    ? t("screens.editor.noteLastDone")
                    : missing === "lastDone"
                      ? t("screens.editor.pickLastDone")
                      : draft.kind === "oneOff"
                        ? t("screens.editor.pickDay")
                        : missing === "end"
                          ? t("screens.editor.noteEnd")
                          : t("screens.editor.pickRule")
              }
            >
              {facts}
            </SchedulePlainHint>
          )}
        </div>
        <EditorNote id={noteIds.save} text={problems.save} />
        <div className={styles.actions}>
          <Button
            type="submit"
            variant="primary"
            size="lg"
            className={styles.saveKey}
            aria-disabled={saving || undefined}
          >
            {taskId ? t("screens.editor.saveKey") : t("screens.editor.addKey")}
          </Button>
          <ButtonLink to={from} variant="quiet" size="lg">
            {t("screens.editor.cancelKey")}
          </ButtonLink>
        </div>
      </aside>
    </form>
  );
}
