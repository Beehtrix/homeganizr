import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { Button, ButtonLink, ButtonPlus } from "../../components/Button/Button";
import { Chip } from "../../components/Chip/Chip";
import { EmptyState } from "../../components/EmptyState/EmptyState";
import { SegmentedControl } from "../../components/SegmentedControl/SegmentedControl";
import { TextInput } from "../../components/TextInput/TextInput";
import { TimePlate } from "../../components/TimePlate/TimePlate";
import { Heading, Label } from "../../components/Type/Type";
import { FilterPanel } from "../../filters/FilterPanel";
import { noFilter, withFilter, type Filter } from "../../filters/filter";
import { useFilter } from "../../filters/useFilter";
import { useFormat } from "../../i18n/format";
import { useLanguage } from "../../i18n";
import { addDays } from "../../lib/days";
import { useSingleShot } from "../../lib/useSingleShot";
import { useMe } from "../../session/queries";
import { PageHead } from "../../shell/PageHead";
import { useEditorLinkState } from "../../tasks/backTarget";
import { taskKeys, useTaskList, type PausedTask, type RunningTask } from "../../tasks/queries";
import { useScheduleWords } from "../../tasks/useScheduleWords";
import { useReadFailure } from "../Now/useRowFeedback";
import { byTitle, titleMatches } from "./taskRows";
import styles from "./TasksScreen.module.css";

type Sort = "next" | "az";

/** The sort in the address; anything else (or nothing) is the default, next date. */
const searchParam = "q";
const sortParam = "sort";
const defaultSort: Sort = "next";
const sortOf = (value: string | null): Sort => (value === "az" ? "az" : defaultSort);

const listPath = "M1 2h2v2H1zM5 2h10v2H5zM1 7h2v2H1zM5 7h10v2H5zM1 12h2v2H1zM5 12h10v2H5z";
const searchPath = "M2 2h8v2H4v6H2zM4 10h6v2H4zM10 4h2v6h-2zM12 12h2v2h-2zM10 10h2v2h-2z";

/**
 * All tasks: every task of the household that has something to do (Running) and the paused ones (Paused), each with its
 * schedule in words and when it is next. The server orders both lists; this screen only finds (by title) and, for
 * Running, sorts by title when asked. Both are in the address (`?q=` and `?sort=az`; the defaults leave no parameter), so
 * back, reload and a return from the editor keep them. A live read changes neither.
 */
export function TasksScreen() {
  const { t } = useTranslation();
  const format = useFormat();
  const language = useLanguage();
  const words = useScheduleWords();
  const list = useTaskList();
  const timeFormat = useMe().data?.member.time_format;
  const editorLink = useEditorLinkState();
  const retry = useSingleShot();
  const queryClient = useQueryClient();
  const readMessage = useReadFailure(list);
  const [params, setParams] = useSearchParams();
  const filters = useFilter();
  const urlSearch = params.get(searchParam) ?? "";
  const urlSort = sortOf(params.get(sortParam));
  // What is typed and chosen is shown at once (so the caret never lags behind the router) and written to the address
  // by replacing the entry, so typing leaves no trail in the history. Both are written together from this screen's own
  // state, since the router's view of the address can be a render behind a second change made at once. An address that
  // changes by itself (back, a link) is taken over.
  const [search, setSearch] = useState(urlSearch);
  const [sort, setSort] = useState(urlSort);
  const pending = useRef<string[]>([]);
  const key = params.toString();
  useEffect(() => {
    const own = pending.current.indexOf(key);
    // An address this screen wrote itself (possibly one behind the latest) changes nothing; any other is taken over.
    if (own >= 0) {
      pending.current.splice(0, own + 1);
      return;
    }
    pending.current = [];
    setSearch(urlSearch);
    setSort(urlSort);
  }, [key, urlSearch, urlSort]);
  // The filter is written with them (Who and Room are in the same address), from the filter the screen is showing.
  function write(nextSearch: string, nextSort: Sort, nextFilter: Filter = filters.filter, replace = true) {
    setSearch(nextSearch);
    setSort(nextSort);
    const next = new URLSearchParams();
    if (nextSearch !== "") next.set(searchParam, nextSearch);
    if (nextSort !== defaultSort) next.set(sortParam, nextSort);
    const written = withFilter(next, nextFilter);
    pending.current.push(written.toString());
    setParams(written, { replace });
  }
  const find = (value: string) => write(value, sort);
  const searchRef = useRef<HTMLInputElement>(null);
  const addRef = useRef<HTMLAnchorElement>(null);
  const ids = useId();

  const data = list.data;
  // The error view stays while the retry's read is on its way (a first read that failed is "pending" again meanwhile), so
  // the focused key is not removed under the member; once the read lands and the view goes, focus is put somewhere that stays.
  const [failedBefore, setFailedBefore] = useState(false);
  if (list.isError && !failedBefore) setFailedBefore(true);
  if (data && !list.isError && failedBefore) setFailedBefore(false);
  const showError = list.isError || (failedBefore && !data);
  const hadError = useRef(false);
  useEffect(() => {
    if (showError) {
      hadError.current = true;
      return;
    }
    if (!hadError.current || !data) return;
    hadError.current = false;
    const active = document.activeElement;
    // Find when the list has tasks; when it is empty, Find is not there, and the way to add one is.
    if (!active || active === document.body) (searchRef.current ?? addRef.current)?.focus();
  }, [showError, data]);
  const today = data?.today;
  const total = data ? data.running.length + data.paused.length : 0;
  // Find, Who and Room all apply, to both sections.
  const passes = (task: RunningTask | PausedTask) =>
    titleMatches(task.title, search, language) && filters.matches(task);
  const shownRunning = data ? data.running.filter(passes) : [];
  const shownPaused = data ? data.paused.filter(passes) : [];
  const runningRows = sort === "az" ? byTitle(shownRunning, language) : shownRunning;

  function scheduleOf(task: RunningTask | PausedTask) {
    const { schedule } = task;
    if (schedule.kind === "calendar") return words.calendar(schedule);
    if (schedule.kind === "afterCompletion") return words.afterCompletion(schedule);
    return schedule.when.mode === "deadline" ? t("screens.upcoming.metaDeadline") : t("screens.upcoming.metaOneOff");
  }

  /** The "Next" cell of a running task: one sentence from the server's `next`, never a date for "On the list now". */
  function nextOf(task: RunningTask): { text: string; lit: boolean } {
    if (task.next === "today") return { text: t("screens.tasks.nextToday"), lit: true };
    if (task.next === "on_list_now") return { text: t("screens.tasks.nextListNow"), lit: true };
    if (task.next === "any_time") return { text: t("screens.tasks.nextAnyTime"), lit: false };
    const date = task.next_date;
    if (!date || !today) return { text: t("screens.tasks.nextAnyTime"), lit: false };
    if (task.next === "deadline")
      return { text: t("screens.tasks.nextBy", { date: format.shortDay(date, today) }), lit: false };
    return {
      text: date === addDays(today, 1) ? t("screens.tasks.nextTomorrow") : format.shortDay(date, today),
      lit: false,
    };
  }

  function row(task: RunningTask | PausedTask, next: ReactNode) {
    return (
      <li key={task.id} className={[styles.row, !("next" in task) && styles.paused].filter(Boolean).join(" ")}>
        <Link className={styles.title} to={`/tasks/${task.id}`} state={editorLink}>
          {task.title}
        </Link>
        <p className={styles.sched}>{scheduleOf(task)}</p>
        <p className={styles.next}>
          <Label className={styles.nextLabel}>{t("screens.tasks.colNext")}</Label>
          {next}
        </p>
        <div className={styles.chips}>
          {task.assignee ? <Chip variant="person" name={task.assignee.name} color={task.assignee.colour} /> : null}
          {task.room ? <Chip variant="room" name={task.room.name} /> : null}
        </div>
        <ButtonLink
          className={styles.edit}
          variant="secondary"
          size="sm"
          to={`/tasks/${task.id}`}
          state={editorLink}
          aria-label={t("screens.tasks.editName", { title: task.title })}
        >
          {t("screens.tasks.edit")}
        </ButtonLink>
      </li>
    );
  }

  function runningRow(task: RunningTask) {
    const next = nextOf(task);
    return row(
      task,
      <>
        <span className={next.lit ? styles.soon : undefined}>{next.text}</span>
        {task.time_of_day && timeFormat ? (
          <TimePlate value={task.time_of_day} label={format.time(task.time_of_day, timeFormat)} />
        ) : null}
      </>,
    );
  }
  const pausedRow = (task: PausedTask) => row(task, <span className={styles.tag}>{t("screens.tasks.pausedTag")}</span>);

  const tryAgain = (
    <Button
      size="sm"
      aria-disabled={list.isFetching || undefined}
      aria-busy={list.isFetching || undefined}
      onClick={() => {
        // A read on its way, asked for by this key or by a live signal, is answered by itself: the key is announced as busy.
        if (queryClient.isFetching({ queryKey: taskKeys.list, exact: true }) > 0) return;
        void retry(async () => void (await list.refetch()));
      }}
    >
      {t("screens.now.retry")}
    </Button>
  );

  const runningId = `${ids}-running`;
  const pausedId = `${ids}-paused`;
  const nothingMatches = data && total > 0 && shownRunning.length === 0 && shownPaused.length === 0;

  return (
    <>
      <PageHead title={t("screens.tasks.title")} sub={t("screens.tasks.sub")} />

      {filters.region}
      {list.isPending && !showError ? <p className={styles.hint}>{t("screens.tasks.loading")}</p> : null}
      {showError && !data ? (
        <EmptyState title={readMessage ?? t("screens.tasks.loadFailed")} action={tryAgain} />
      ) : null}
      {/* A refresh the server refused (while the household is being brought up to date): the list stays, and the reason is said. */}
      {list.isError && data ? (
        <div className={styles.note} role="status">
          <p>{readMessage ?? t("screens.tasks.loadFailed")}</p>
          {tryAgain}
        </div>
      ) : null}

      {data ? (
        <>
          <FilterPanel
            label={t("filters.labelTasks")}
            filter={filters.filter}
            others={filters.others}
            rooms={filters.rooms}
            onChange={(next) => write(search, sort, { ...filters.filter, ...next }, false)}
          >
            {total > 0 ? (
              <div className={styles.find}>
                <Label>
                  <span aria-hidden="true">{t("screens.tasks.findLabel")}</span>
                </Label>
                <div className={styles.search}>
                  <svg className={styles.searchIcon} viewBox="0 0 16 16" aria-hidden="true">
                    <path d={searchPath} />
                  </svg>
                  <TextInput
                    ref={searchRef}
                    type="search"
                    label={t("screens.tasks.findLabel")}
                    hideLabel
                    placeholder={t("screens.tasks.findPlaceholder")}
                    autoComplete="off"
                    value={search}
                    onChange={(event) => find(event.target.value)}
                  />
                </div>
              </div>
            ) : null}
          </FilterPanel>

          {data && total === 0 ? (
            <EmptyState
              page
              title={t("screens.tasks.emptyTitle")}
              iconPath={listPath}
              action={
                <ButtonLink ref={addRef} to="/tasks/new" state={editorLink} variant="primary" size="sm">
                  <ButtonPlus /> {t("shell.addTask")}
                </ButtonLink>
              }
            >
              {t("screens.tasks.emptyText")}
            </EmptyState>
          ) : null}

          {nothingMatches ? (
            <EmptyState
              page
              title={t("screens.tasks.noMatchTitle")}
              iconPath={listPath}
              action={
                <Button
                  size="sm"
                  onClick={() => {
                    // Find, Who and Room are cleared (Sort stays): a new history entry, so that back brings them back.
                    write("", sort, noFilter, false);
                    filters.cleared(t("filters.cleared"));
                  }}
                >
                  {t("screens.tasks.showAll")}
                </Button>
              }
            >
              {t("screens.tasks.noMatchText")}
            </EmptyState>
          ) : null}

          {shownRunning.length > 0 ? (
            <section className={styles.sect} aria-labelledby={runningId}>
              <div className={styles.toolbar}>
                <Heading look="h2" tint="cyan" id={runningId}>
                  {t("screens.tasks.running")}
                </Heading>
                <div className={styles.sort}>
                  <Label className={styles.sortLabel}>
                    <span aria-hidden="true">{t("screens.tasks.sortLabel")}</span>
                  </Label>
                  <SegmentedControl
                    hideLegend
                    legend={t("screens.tasks.sortLegend")}
                    name="sort"
                    size="sm"
                    value={sort}
                    options={[
                      { value: "next", label: t("screens.tasks.sortNext") },
                      { value: "az", label: t("screens.tasks.sortAz") },
                    ]}
                    onChange={(value) => write(search, sortOf(value))}
                  />
                </div>
              </div>
              <div className={styles.table}>
                <div className={styles.head} aria-hidden="true">
                  <Label>{t("screens.tasks.colTask")}</Label>
                  <Label>{t("screens.tasks.colSchedule")}</Label>
                  <Label>{t("screens.tasks.colNext")}</Label>
                  <Label>{t("screens.tasks.colWho")}</Label>
                  <span />
                </div>
                <ul className={styles.list}>{runningRows.map(runningRow)}</ul>
              </div>
            </section>
          ) : null}

          {shownPaused.length > 0 ? (
            <section className={styles.sect} aria-labelledby={pausedId}>
              <div className={styles.pausedHead}>
                <Heading look="h2" tint="cyan" id={pausedId}>
                  {t("screens.tasks.paused")}
                </Heading>
                <Label>{t("screens.tasks.pausedNote")}</Label>
              </div>
              <div className={styles.table}>
                <ul className={styles.list}>{shownPaused.map(pausedRow)}</ul>
              </div>
            </section>
          ) : null}
        </>
      ) : null}
    </>
  );
}
