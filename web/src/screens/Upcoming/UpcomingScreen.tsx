import { useEffect, useId, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { useEditorLinkState } from "../../tasks/backTarget";
import { Button } from "../../components/Button/Button";
import { Chip } from "../../components/Chip/Chip";
import { EmptyState } from "../../components/EmptyState/EmptyState";
import { Heading, Label } from "../../components/Type/Type";
import { TaskCard } from "../../components/TaskCard/TaskCard";
import { UndoRow } from "../../components/UndoRow/UndoRow";
import { pathWithFilter } from "../../filters/filter";
import { FilterPanel } from "../../filters/FilterPanel";
import { useFilter } from "../../filters/useFilter";
import { useFormat } from "../../i18n/format";
import { addDays, dayOfMonth, weeksAfter } from "../../lib/days";
import { useErrorView } from "../../lib/useErrorView";
import { useSingleShot } from "../../lib/useSingleShot";
import { useMe } from "../../session/queries";
import { PageHead } from "../../shell/PageHead";
import {
  taskKeys,
  upcomingKey,
  useBusyOccurrences,
  useUpcoming,
  type ActionableEntry,
  type UpcomingEntry,
} from "../../tasks/queries";
import { useScheduleWords } from "../../tasks/useScheduleWords";
import { useFocusRescue } from "../Now/useFocusRescue";
import { useReadFailure, useRowFeedback } from "../Now/useRowFeedback";
import { useUndoWindow, type Item, type Note } from "../Now/useUndoWindow";
import { useRowNames } from "./rowNames";
import { UpcomingCalendar } from "./UpcomingCalendar";
import styles from "./UpcomingScreen.module.css";

const nowPath = "/now";
const calendarPath = "M1 2h14v13H1zM3 6v7h10V6zM4 0h2v3H4zM10 0h2v3h-2z";
const noGroups: readonly string[] = [];

const isActionable = (entry: UpcomingEntry): entry is ActionableEntry =>
  entry.actionable && entry.occurrence_id !== undefined;

/**
 * The row's name in the page (`data-row-id`): its name on its date (see `nameRows`: a row keeps it while it is the same
 * thing on screen, and no two rows shown at once share it), with its date, since a task is on several dates.
 */
const rowIdOf = (date: string, key: string) => `${date}/${key}`;

const reducedMotion = () =>
  typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Upcoming: what is planned for the next five weeks, grouped by date, in the server's dates and the server's order. The
 * row that is a task's open occurrence can be completed or discarded early, and stays in place for the undo window as on
 * Now; every other row is a plain projection. The title opens the task in the editor, which returns here.
 */
export function UpcomingScreen() {
  const { t } = useTranslation();
  const format = useFormat();
  const words = useScheduleWords();
  const upcoming = useUpcoming();
  const filters = useFilter();
  const timeFormat = useMe().data?.member.time_format;
  const { region, note, setNote, announce, add, clear, announcedRef } = useRowFeedback<Note>();
  const ids = useId();
  const headingId = (date: string) => `${ids}-h-${date}`;
  const subId = (date: string) => `${ids}-s-${date}`;

  const busy = useBusyOccurrences();
  const area = useRef<HTMLDivElement>(null);
  useFocusRescue(area);
  const queryClient = useQueryClient();
  const retry = useSingleShot();
  const readMessage = useReadFailure(upcoming);

  const data = upcoming.data;
  const today = data?.today;
  const lists = useMemo(
    () => (data ? Object.fromEntries(data.days.map((day) => [day.date, day.entries])) : undefined),
    [data],
  );
  const named = useRef<(date: string, occurrenceId: string) => string | undefined>(() => undefined);
  // Where the undo window finds a row waiting out its window, to focus its Undo: the name its occurrence was drawn with.
  const pendingRowId = (entry: ActionableEntry, date: string) =>
    rowIdOf(date, named.current(date, entry.occurrence_id) ?? entry.task_id);
  const rows = useUndoWindow<UpcomingEntry, string>(
    lists,
    noGroups,
    upcomingKey,
    "upcoming",
    {
      onActed: (id, kind, title) =>
        announce(
          id,
          kind === "done" ? t("screens.now.doneAnnounce", { title }) : t("screens.now.discardedAnnounce", { title }),
        ),
      onNext: (id, nextDate) => {
        if (announcedRef.current !== id) return;
        add(t("screens.now.nextOne", { date: format.shortDay(nextDate, today) }));
      },
      onBack: (id, title) => announce(id, t("screens.now.backAnnounce", { title })),
      onLeft: (id) => {
        if (announcedRef.current !== id) return;
        announcedRef.current = null;
        clear();
      },
      onNote: setNote,
    },
    pendingRowId,
  );
  const { names, occurrenceName } = useRowNames(rows.items);
  useEffect(() => {
    named.current = occurrenceName;
  });

  const editorLink = useEditorLinkState();
  // Only the dates with something on them, the earliest first: a pending row keeps its date listed while its window runs.
  // Under the filter: a date with nothing that matches is not listed, and is not a key of the calendar. A row waiting out
  // its Undo stays whatever the filter says, so that Undo is there until it ends.
  const shown = (date: string) =>
    rows.items[date]!.map((item, at) => ({ item, key: names[date]![at]! })).filter(
      ({ item }) => item.pending || filters.matches(item.entry),
    );
  const planned = Object.keys(rows.items).filter((date) => rows.items[date]!.length > 0);
  const dates = planned.filter((date) => shown(date).length > 0).sort();

  // Empty because of the filter (and not because nothing is planned): its own words, and a way back.
  const filteredOut = filters.active && planned.length > 0 && dates.length === 0;

  const awayWords = (date: string) => {
    if (!today) return null;
    const weeks = weeksAfter(today, date);
    return weeks === 0
      ? t("screens.upcoming.thisWeek")
      : weeks === 1
        ? t("screens.upcoming.nextWeek")
        : weeks === 2
          ? t("screens.upcoming.inTwoWeeks")
          : weeks === 3
            ? t("screens.upcoming.inThreeWeeks")
            : weeks === 4
              ? t("screens.upcoming.inFourWeeks")
              : weeks === 5
                ? t("screens.upcoming.inFiveWeeks")
                : null;
  };

  function metaOf(entry: UpcomingEntry) {
    const { schedule } = entry;
    if (schedule.kind === "calendar") return words.calendar(schedule);
    if (schedule.kind === "afterCompletion") return words.afterCompletion(schedule);
    return entry.deadline ? t("screens.upcoming.metaDeadline") : t("screens.upcoming.metaOneOff");
  }

  function row(date: string, { entry, pending }: Item<UpcomingEntry>, key: string) {
    const actionable = isActionable(entry) ? entry : null;
    const id = actionable?.occurrence_id;
    return (
      <TaskCard
        key={key}
        rowId={rowIdOf(date, key)}
        compact
        title={entry.title}
        time={
          entry.time_of_day && timeFormat
            ? { value: entry.time_of_day, label: format.time(entry.time_of_day, timeFormat) }
            : undefined
        }
        href={`/tasks/${entry.task_id}`}
        linkState={editorLink}
        meta={metaOf(entry)}
        chips={
          entry.assignee || entry.room ? (
            <>
              {entry.assignee ? (
                <Chip variant="person" name={entry.assignee.name} color={entry.assignee.colour} />
              ) : null}
              {entry.room ? <Chip variant="room" name={entry.room.name} /> : null}
            </>
          ) : undefined
        }
        plain={!actionable}
        checkLabel={t("screens.upcoming.doneEarly", { title: entry.title })}
        status={pending ? (pending.kind === "done" ? "done-pending" : "discarded-pending") : "open"}
        leaving={pending?.leaving}
        busy={!!id && !pending && busy.has(id)}
        // A pressed check only completes: taking a completion back is the Undo key's job.
        onCheckedChange={
          actionable
            ? (checked) => {
                if (checked && !pending) rows.complete(actionable, date);
              }
            : undefined
        }
        onDiscard={actionable && !pending ? () => rows.discard(actionable, date) : undefined}
        undo={
          pending && id ? (
            <UndoRow
              kind={pending.kind}
              name={
                pending.kind === "done"
                  ? t("undo.nameDone", { title: entry.title })
                  : t("undo.nameDiscarded", { title: entry.title })
              }
              next={
                pending.nextDate
                  ? t("screens.now.nextOne", { date: format.shortDay(pending.nextDate, today) })
                  : undefined
              }
              onUndo={() => rows.undo(id)}
            />
          ) : null
        }
      />
    );
  }

  function day(date: string) {
    if (!today) return null;
    const tomorrow = date === addDays(today, 1);
    const away = awayWords(date);
    const items = shown(date);
    return (
      <section key={date} className={styles.group} aria-labelledby={`${headingId(date)} ${subId(date)}`}>
        <div className={[styles.head, tomorrow && styles.soon].filter(Boolean).join(" ")}>
          <span className={styles.tile} aria-hidden="true">
            <span className={styles.dow}>{format.weekdayShort(date)}</span>
            <span className={styles.num}>{dayOfMonth(date)}</span>
          </span>
          <span>
            {/* Named by its date too: "Saturday" alone would not tell two Saturdays apart, when jumped to or listed. */}
            <Heading
              look="h3"
              as="h2"
              id={headingId(date)}
              aria-labelledby={`${headingId(date)} ${subId(date)}`}
              className={styles.title}
              tabIndex={-1}
            >
              {tomorrow ? t("screens.upcoming.tomorrow") : format.weekdayOfDay(date)}
            </Heading>
            <Label id={subId(date)} className={styles.sub}>
              {tomorrow || !away
                ? format.weekdayDayMonth(date, today)
                : t("screens.upcoming.dayAway", { date: format.dayMonth(date, today), away })}
            </Label>
          </span>
        </div>
        <ul className={styles.list}>{items.map(({ item, key }) => row(date, item, key))}</ul>
      </section>
    );
  }

  function jump(date: string) {
    const heading = document.getElementById(headingId(date));
    if (!heading) return;
    (heading.closest("section") ?? heading).scrollIntoView?.({
      block: "start",
      behavior: reducedMotion() ? "auto" : "smooth",
    });
    heading.focus({ preventScroll: true });
  }

  const showError = useErrorView(upcoming.isError, Boolean(data));
  const tryAgain = (
    <Button
      size="sm"
      aria-disabled={upcoming.isFetching || undefined}
      aria-busy={upcoming.isFetching || undefined}
      onClick={() => {
        // A read on its way, asked for by this key or by a live signal, is answered by itself: the key is announced as busy.
        if (queryClient.isFetching({ queryKey: taskKeys.upcoming, exact: true }) > 0) return;
        void retry(async () => void (await upcoming.refetch()));
      }}
    >
      {t("screens.now.retry")}
    </Button>
  );

  const noteText =
    note?.kind === "message"
      ? note.text
      : note?.kind === "tooLate"
        ? t("screens.now.tooLate")
        : note?.kind === "failed"
          ? t("screens.now.noteFailed")
          : null;

  return (
    <>
      <PageHead
        eyebrow={data ? t("screens.upcoming.eyebrow", { date: format.longDay(data.from) }) : undefined}
        title={t("screens.upcoming.title")}
        sub={t("screens.upcoming.sub")}
      />
      <div ref={area}>
        {region}
        {filters.region}
        <div className={styles.notes} role="status" aria-live="polite">
          {noteText ? <p className={styles.note}>{noteText}</p> : null}
        </div>

        {upcoming.isPending && !showError ? <p className={styles.hint}>{t("screens.upcoming.loading")}</p> : null}
        {showError && !data ? (
          <EmptyState title={readMessage ?? t("screens.upcoming.loadFailed")} action={tryAgain} />
        ) : null}
        {/* A refresh the server refused (while the list is being brought up to date): the list stays, and the reason is said. */}
        {upcoming.isError && data ? (
          <div className={styles.note} role="status">
            <p>{readMessage ?? t("screens.upcoming.loadFailed")}</p>
            {tryAgain}
          </div>
        ) : null}

        {data && today ? (
          <div className={styles.upc}>
            <aside className={styles.aside} aria-label={t("screens.upcoming.asideLabel")}>
              <FilterPanel
                stacked
                label={t("filters.labelUpcoming")}
                filter={filters.filter}
                others={filters.others}
                rooms={filters.rooms}
                onChange={filters.choose}
              />
              <UpcomingCalendar
                today={today}
                to={data.to}
                planned={new Set(dates)}
                onJump={jump}
                todayTo={pathWithFilter(nowPath, filters.params)}
              />
            </aside>
            <div className={styles.listArea}>
              {dates.length ? (
                <>
                  {dates.map(day)}
                  <p className={styles.end}>
                    <Label>{t("screens.upcoming.end", { date: format.dayMonth(data.to, today) })}</Label>
                  </p>
                </>
              ) : (
                <EmptyState
                  page
                  title={filteredOut ? t("screens.upcoming.filteredTitle") : t("screens.upcoming.emptyTitle")}
                  iconPath={calendarPath}
                  action={
                    filteredOut ? (
                      <Button size="sm" onClick={() => filters.reset(t("filters.cleared"))}>
                        {t("filters.showEverything")}
                      </Button>
                    ) : undefined
                  }
                >
                  {filteredOut ? t("screens.upcoming.filteredText") : t("screens.upcoming.emptyText")}
                </EmptyState>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
}
