import { useEffect, useId, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router";
import { Button } from "../../components/Button/Button";
import { Chip } from "../../components/Chip/Chip";
import { EmptyState } from "../../components/EmptyState/EmptyState";
import { SectionHeader } from "../../components/SectionHeader/SectionHeader";
import { TaskCard } from "../../components/TaskCard/TaskCard";
import { UndoRow } from "../../components/UndoRow/UndoRow";
import { FilterPanel } from "../../filters/FilterPanel";
import { useFilter } from "../../filters/useFilter";
import { useFormat } from "../../i18n/format";
import { useErrorView } from "../../lib/useErrorView";
import { useSingleShot } from "../../lib/useSingleShot";
import { PageHead } from "../../shell/PageHead";
import { savedFor, useEditorLinkState } from "../../tasks/backTarget";
import { useScheduleWords, type AfterCompletion, type Calendar } from "../../tasks/useScheduleWords";
import { useMe } from "../../session/queries";
import { nowSections, taskKeys, useBusyOccurrences, useNow, type NowEntry, type NowSection } from "../../tasks/queries";
import { useFocusRescue } from "./useFocusRescue";
import { useReadFailure, useRowFeedback } from "./useRowFeedback";
import { useUndoWindow, type Item, type Note } from "./useUndoWindow";
import styles from "./NowScreen.module.css";

const sectionKeys = nowSections;
const keyOfEntry = (entry: NowEntry) => entry.occurrence_id;

const housePath = "M8 1l7 6h-2v8H9v-4H7v4H3V7H1z";

function focusOnNow(target: HTMLElement) {
  target.focus({ preventScroll: true });
  target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

/**
 * Now: what the household has to do, in the server's three lists and the server's order. A row can be completed or
 * discarded and stays in place for the undo window (see useUndoWindow); the title opens the task in the editor.
 */
export function NowScreen() {
  const { t } = useTranslation();
  const format = useFormat();
  const words = useScheduleWords();
  const location = useLocation();
  const navigate = useNavigate();
  const me = useMe().data;
  const now = useNow({ householdTimeZone: me?.household.time_zone });
  const filters = useFilter();
  const timeFormat = me?.member.time_format;
  const { region, note, setNote, announce, add, clear, announcedRef } = useRowFeedback<
    Note | { kind: "savedLater"; date: string }
  >();
  const todayId = useId();
  const openId = useId();
  const anyId = useId();

  const busy = useBusyOccurrences();
  const area = useRef<HTMLDivElement>(null);
  useFocusRescue(area, focusOnNow);
  const queryClient = useQueryClient();
  const retry = useSingleShot();
  const readMessage = useReadFailure(now);

  const today = now.data?.today;
  const lists = useMemo(
    () =>
      now.data
        ? { due_today: now.data.due_today, still_open: now.data.still_open, any_time: now.data.any_time }
        : undefined,
    [now.data],
  );
  const rows = useUndoWindow(lists, sectionKeys, keyOfEntry, "now", {
    onActed: (id, kind, title) =>
      announce(
        id,
        kind === "done" ? t("screens.now.doneAnnounce", { title }) : t("screens.now.discardedAnnounce", { title }),
      ),
    onNext: (id, nextDate) => {
      // Only the date is added to what was said at the press. A newer announcement about another row stays: this one is dropped.
      if (announcedRef.current !== id) return;
      add(t("screens.now.nextOne", { date: format.shortDay(nextDate, today) }));
    },
    onBack: (id, title) => announce(id, t("screens.now.backAnnounce", { title })),
    onLeft: (id) => {
      if (announcedRef.current !== id) return; // a more recent announcement about another row stays
      announcedRef.current = null;
      clear();
    },
    onNote: setNote,
  });

  // The editor left a word: the task it saved is on a later day. Said once, and not again on a reload.
  const saved = savedFor(location.state);
  useEffect(() => {
    if (!saved) return;
    setNote({ kind: "savedLater", date: saved });
    navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: null });
    // only the arrival: the state is gone from the location once it has been read
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved]);

  const editorLink = useEditorLinkState();

  /** The schedule in words, with "Since Sat 28 Nov · " before it for a task still open from an earlier day. */
  function repeatMetaOf(section: NowSection, schedule: AfterCompletion, day: string | undefined) {
    return words.afterCompletion(schedule, section === "still_open" && day ? format.shortDay(day, today) : undefined);
  }
  function calendarMetaOf(section: NowSection, schedule: Calendar, day: string | undefined) {
    return words.calendar(schedule, section === "still_open" && day ? format.shortDay(day, today) : undefined);
  }

  function metaOf(section: NowSection, entry: NowEntry) {
    if (entry.schedule.kind === "calendar") return calendarMetaOf(section, entry.schedule, entry.date);
    if (entry.schedule.kind === "afterCompletion") return repeatMetaOf(section, entry.schedule, entry.date);
    if (section === "still_open" && entry.date)
      return t("screens.now.metaSince", { date: format.shortDay(entry.date, today) });
    if (section === "any_time") {
      return entry.date
        ? t("screens.now.metaBy", { date: format.shortDay(entry.date, today) })
        : t("screens.now.metaWhenever");
    }
    return t("screens.now.metaToday");
  }

  function row(section: NowSection, { entry, pending }: Item<NowEntry>) {
    const id = entry.occurrence_id;
    return (
      <TaskCard
        key={id}
        rowId={id}
        title={entry.title}
        time={
          entry.time_of_day && timeFormat
            ? { value: entry.time_of_day, label: format.time(entry.time_of_day, timeFormat) }
            : undefined
        }
        href={`/tasks/${entry.task_id}`}
        linkState={editorLink}
        meta={metaOf(section, entry)}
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
        status={pending ? (pending.kind === "done" ? "done-pending" : "discarded-pending") : "open"}
        leaving={pending?.leaving}
        // Brought back by Undo while its writes are still on their way: shown, but busy until they are answered.
        busy={!pending && busy.has(id)}
        // A pressed check only completes: taking a completion back is the Undo key's job.
        onCheckedChange={(checked) => {
          if (checked && !pending) rows.complete(entry, section);
        }}
        onDiscard={pending ? undefined : () => rows.discard(entry, section)}
        undo={
          pending ? (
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

  /**
   * What a section shows under the filter. A row waiting out its Undo stays whatever the filter says, so that Undo is
   * there until it ends.
   */
  const shown = (name: NowSection) => rows.items[name].filter((item) => item.pending || filters.matches(item.entry));

  // The filter has left the whole of Now with nothing, and took at least one row away somewhere: Today says so in the
  // filtered words, even when Today itself had no rows. When it hid nothing, the ordinary words stay.
  const emptiedByFilter =
    filters.active &&
    sectionKeys.every((name) => shown(name).length === 0) &&
    sectionKeys.some((name) => rows.items[name].length > 0);

  function section(name: NowSection, id: string, title: string, noteText: string, always: boolean) {
    const items = shown(name);
    if (!items.length && !always) return null;
    // Empty because of the filter (and not because there is nothing today): its own words, and a way back.
    const hiddenByFilter = filters.active && (rows.items[name].length > 0 || emptiedByFilter);
    return (
      <section className={styles.sect} aria-labelledby={id}>
        <SectionHeader id={id} title={title} note={noteText} />
        <ul className={styles.list}>
          {items.length ? (
            items.map((item) => row(name, item))
          ) : (
            <EmptyState
              as="li"
              title={hiddenByFilter ? t("screens.now.filteredTitle") : t("screens.now.emptyTitle")}
              iconPath={housePath}
              action={
                hiddenByFilter ? (
                  <Button variant="quiet" size="sm" onClick={() => filters.reset(t("filters.cleared"))}>
                    {t("filters.showEverything")}
                  </Button>
                ) : undefined
              }
            >
              {hiddenByFilter ? t("screens.now.filteredText") : t("screens.now.emptyText")}
            </EmptyState>
          )}
        </ul>
      </section>
    );
  }

  const todaySection = section(
    "due_today",
    todayId,
    t("screens.now.todaySection"),
    today ? format.weekdayOfDay(today) : "",
    true,
  );
  const openSection = section("still_open", openId, t("screens.now.openSection"), t("screens.now.openNote"), false);
  const anySection = section("any_time", anyId, t("screens.now.anySection"), t("screens.now.anyNote"), false);

  const showError = useErrorView(now.isError, Boolean(now.data));
  const tryAgain = (
    <Button
      size="sm"
      aria-disabled={now.isFetching || undefined}
      aria-busy={now.isFetching || undefined}
      onClick={() => {
        // A read on its way, asked for by this key or by a live signal, is answered by itself: the key is announced as busy.
        if (queryClient.isFetching({ queryKey: taskKeys.now, exact: true }) > 0) return;
        void retry(async () => void (await now.refetch()));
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
          : note?.kind === "savedLater"
            ? t("screens.now.savedLater", { date: format.longDay(note.date) })
            : null;

  return (
    <>
      <PageHead
        eyebrow={today ? format.longDay(today) : undefined}
        title={t("screens.now.title")}
        sub={t("screens.now.sub")}
      />
      <div ref={area} className={styles.area}>
        {region}
        <div className={styles.notes} role="status" aria-live="polite">
          {noteText ? <p className={styles.note}>{noteText}</p> : null}
        </div>

        {now.isPending && !showError ? <p className={styles.hint}>{t("screens.now.loading")}</p> : null}
        {showError && !now.data ? (
          <EmptyState title={readMessage ?? t("screens.now.loadFailed")} action={tryAgain} />
        ) : null}
        {/* A refresh the server refused (while the list is being brought up to date): the list stays, and the reason is said. */}
        {now.isError && now.data ? (
          <div className={styles.note} role="status">
            <p>{readMessage ?? t("screens.now.loadFailed")}</p>
            {tryAgain}
          </div>
        ) : null}

        {filters.region}
        {now.data && today ? (
          <FilterPanel
            label={t("filters.labelNow")}
            filter={filters.filter}
            others={filters.others}
            rooms={filters.rooms}
            onChange={filters.choose}
          />
        ) : null}

        {now.data && today ? (
          <div className={styles.board}>
            {todaySection}
            <div className={styles.rest}>
              {openSection}
              {anySection}
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
}
