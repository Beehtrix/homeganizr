import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { hashKey, queryOptions, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { sessionEpoch, useSessionEpoch } from "../session/queries";
import { api } from "../api/client";
import { ensureOk, serverError } from "../api/request";
import { ServerMessage } from "../api/serverMessage";
import type { components } from "../api/gen/schema";
import { invalidateEntries, memberKey } from "../lib/queryKeys";
import { invalidateSchedulePreviewsOfTasks } from "../schedule/queries";
import { householdClock } from "./dayBoundary";

export type Now = components["schemas"]["Now"];
export type NowEntry = components["schemas"]["NowEntry"];
/** What GET /upcoming answers: each task once, and the days, whose entries refer to the tasks by id. */
export type Upcoming = components["schemas"]["Upcoming"];
export type UpcomingTask = components["schemas"]["UpcomingTask"];
type UpcomingEntryRef = components["schemas"]["UpcomingEntry"];
/** One task on one date of Upcoming, joined to its task in the browser: what a row shows. */
export type UpcomingEntry = UpcomingEntryRef & Omit<UpcomingTask, "id">;
export type UpcomingDay = { date: string; entries: UpcomingEntry[] };
/** Upcoming as the screen reads it: the server's days and order, each entry joined to its task. */
export type UpcomingView = Omit<Upcoming, "tasks" | "days"> & { days: UpcomingDay[] };
/** An entry of Upcoming that is its task's open occurrence: the one that can be completed, discarded or undone. */
export type ActionableEntry = UpcomingEntry & { occurrence_id: string };

/**
 * What names an entry in the order of its date, on the screen and in the intents alike: its occurrence, or for a
 * projection its task (a task is on a date once, but for a row in its undo window beside the one that followed it).
 */
export const upcomingKey = (entry: UpcomingEntryRef) => entry.occurrence_id ?? entry.task_id;

/** Each snapshot is joined once (a snapshot is never changed), so that every read of it gives the same rows. */
const joined = new WeakMap<Upcoming, UpcomingView>();
export function joinUpcoming(upcoming: Upcoming): UpcomingView {
  const known = joined.get(upcoming);
  if (known) return known;
  const tasks = new Map(upcoming.tasks.map((task) => [task.id, task]));
  const view: UpcomingView = {
    today: upcoming.today,
    from: upcoming.from,
    to: upcoming.to,
    days: upcoming.days
      .map((day) => ({
        date: day.date,
        entries: day.entries.flatMap((entry): UpcomingEntry[] => {
          const task = tasks.get(entry.task_id);
          // The contract says it is always there; a row without its title cannot be drawn.
          if (!task) return [];
          const row: UpcomingEntry = { ...entry, title: task.title, schedule: task.schedule };
          if (task.time_of_day !== undefined) row.time_of_day = task.time_of_day;
          if (task.assignee !== undefined) row.assignee = task.assignee;
          if (task.room !== undefined) row.room = task.room;
          return [row];
        }),
      }))
      .filter((day) => day.entries.length > 0),
  };
  joined.set(upcoming, view);
  return view;
}
/** What GET /tasks answers, for the All tasks screen: the household's day, the running tasks and the paused ones. */
export type TaskList = components["schemas"]["TaskList"];
export type RunningTask = components["schemas"]["RunningTask"];
export type PausedTask = components["schemas"]["PausedTask"];
export type Task = components["schemas"]["Task"];
type TaskDetail = components["schemas"]["TaskDetail"];
/** What saving answers: the task, and the day it first shows on Now when that is a later day. */
export type SavedTask = components["schemas"]["SavedTask"];
export type TaskInput = components["schemas"]["TaskInput"];

/** The three lists of Now, in the order the screen shows them. */
export const nowSections = ["due_today", "still_open", "any_time"] as const;
export type NowSection = (typeof nowSections)[number];

export const taskKeys = {
  /**
   * What is on Now. It holds what members typed (titles, names) and dates, never text the server made, so it does not
   * depend on the language ("any").
   */
  now: memberKey("any", "now"),
  /** What is coming up: typed text and dates only, like Now. */
  upcoming: memberKey("any", "upcoming"),
  /**
   * The list of All tasks. Its name is not "task", so that the prefix of `one` (`tasks`) does not reach it: a live signal
   * asks for it by name.
   */
  list: memberKey("any", "task-list"),
  /** Every task entry: the prefix of `one`, to find them all. */
  tasks: memberKey("any", "task"),
  /** One task, as the editor reads it. */
  one: (taskId: string) => memberKey("any", "task", taskId),
};

/** A refusal the server made on purpose (a 4xx) will not change by asking again. */
function retryUnlessRefused(failures: number, error: unknown) {
  // The status is on every error that came from an answer, with the server's words or without (a gateway's page).
  const status =
    typeof error === "object" && error !== null && "status" in error && typeof error.status === "number"
      ? error.status
      : 0;
  if (status >= 400 && status < 500) return false;
  return failures < 2;
}

/**
 * Each read of Now is numbered when it starts, and the snapshot it returns remembers its number, so that what this
 * window has asked for can be told apart from what a read says (see the writes below). The entry turns off structural
 * sharing for this: a read that returns the same lists still stores its own snapshot.
 */
let readsStarted = 0;
const readNumber = new WeakMap<object, number>();
const nowClockSample = new WeakMap<Now, { serverTime: number; observedAt: number }>();

export const nowQuery = () =>
  queryOptions({
    queryKey: taskKeys.now,
    queryFn: async ({ signal }): Promise<Now> => {
      const number = (readsStarted += 1);
      const response = await api.GET("/api/v1/now", { signal });
      const now = ensureOk(response);
      const serverTime = Date.parse(response.response.headers.get("Date") ?? "");
      if (Number.isFinite(serverTime)) nowClockSample.set(now, { serverTime, observedAt: performance.now() });
      readNumber.set(now, number);
      return now;
    },
    structuralSharing: false,
    // Read again when the window comes back to the front (the day may have turned), and after any live signal.
    staleTime: 0,
    retry: retryUnlessRefused,
  });

export const upcomingQuery = () =>
  queryOptions({
    queryKey: taskKeys.upcoming,
    queryFn: async ({ signal }): Promise<Upcoming> => {
      const number = (readsStarted += 1);
      const upcoming = ensureOk(await api.GET("/api/v1/upcoming", { signal }));
      readNumber.set(upcoming, number);
      return upcoming;
    },
    structuralSharing: false,
    staleTime: 0,
    // Not kept once the screen is left: a snapshot shown again later could predate what this window did meanwhile.
    gcTime: 0,
    retry: retryUnlessRefused,
  });

/** What is coming up: the server's snapshot, with what this window has asked for laid over it, as for Now. */
export function useUpcoming() {
  const queryClient = useQueryClient();
  useSessionEpoch();
  const intents = useSyncExternalStore(
    (listener) => subscribe(queryClient, listener),
    () => intentsOf(queryClient),
  );
  const select = useCallback((upcoming: Upcoming): UpcomingView => withUpcomingIntents(upcoming, intents), [intents]);
  return useQuery({ ...upcomingQuery(), select });
}

// One boundary read, then at most four follow-ups while the returned day stays the same.
const rolloverRetryDelays = [15_000, 60_000, 120_000, 300_000];

/** A quiet change of day can regroup Now without any task change to send over live. */
function useNowDayRefresh(queryClient: QueryClient, timeZone: string | undefined, epoch: number) {
  useEffect(() => {
    if (!timeZone) return;
    const sameSession = () => sessionEpoch(queryClient) === epoch;
    let boundaryFor: ReturnType<typeof householdClock>;
    try {
      boundaryFor = householdClock(timeZone);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      // The server may know a zone the browser does not. Let the server detect the day in that case.
      const interval = setInterval(() => {
        if (sameSession()) void invalidateNow(queryClient);
      }, 60_000);
      return () => clearInterval(interval);
    }

    let snapshot = queryClient.getQueryData<Now>(taskKeys.now);
    let sample = snapshot && nowClockSample.get(snapshot);
    let attempts = 0;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    function schedule(starting = false) {
      clearTimeout(timer);
      if (stopped || !sameSession()) return;
      // HTTP Date has whole-second precision. Count elapsed time from receipt so a device clock change
      // cannot shift a boundary that was already estimated from the server.
      const now = sample ? sample.serverTime + (performance.now() - sample.observedAt) : Date.now();
      // If the device is already past the first headerless snapshot's boundary, that read starts the catch-up.
      if (starting && !sample && snapshot && boundaryFor(now, snapshot.today) <= now) attempts = 1;
      const exhausted = attempts > rolloverRetryDelays.length;
      const retryDelay = rolloverRetryDelays[attempts - 1] ?? 0;
      let delay = retryDelay;
      if (!exhausted && sample) {
        delay = Math.max(retryDelay, boundaryFor(now, snapshot?.today) - now);
      } else if (!retryDelay) {
        delay = boundaryFor(now) - now;
      }
      timer = setTimeout(
        async () => {
          if (!sameSession()) return;
          attempts = exhausted ? 1 : attempts + 1;
          const beforeRead = snapshot;
          await invalidateNow(queryClient);
          // Successful reads reschedule through the cache. A failed or paused read still leaves a timer.
          if (snapshot === beforeRead) schedule();
        },
        Math.max(1, Math.min(delay, 36 * 60 * 60_000)),
      );
    }

    const stopListening = queryClient.getQueryCache().subscribe((event) => {
      if (
        event.type !== "updated" ||
        event.action.type !== "success" ||
        event.query.queryHash !== hashKey(taskKeys.now)
      )
        return;
      const fresh = queryClient.getQueryData<Now>(taskKeys.now);
      if (!fresh || fresh === snapshot) return;
      const first = !snapshot;
      if (fresh.today !== snapshot?.today) attempts = 0;
      snapshot = fresh;
      sample = nowClockSample.get(fresh) ?? sample;
      schedule(first);
    });
    schedule(true);
    return () => {
      stopped = true;
      stopListening();
      clearTimeout(timer);
    };
  }, [epoch, queryClient, timeZone]);
}

/**
 * What is on Now: the server's snapshot, as GET /now returned it, with what this window has asked for laid over it
 * while that is newer than the snapshot (the entry itself is never written: see Intent). Only the Now screen opts
 * into refreshing at the household's day boundary.
 */
export function useNow({ householdTimeZone }: { householdTimeZone?: string } = {}) {
  const queryClient = useQueryClient();
  const epoch = useSessionEpoch(); // what a session that ended asked for is not shown to the next
  useNowDayRefresh(queryClient, householdTimeZone, epoch);
  const intents = useSyncExternalStore(
    (listener) => subscribe(queryClient, listener),
    () => intentsOf(queryClient),
  );
  const select = useCallback((now: Now) => withIntents(now, intents), [intents]);
  return useQuery({ ...nowQuery(), select });
}

/**
 * One task for the editor. Read afresh each time the editor opens (not kept once it closes), so that the form starts
 * from what is true now; once open, the form never takes anything from a later read.
 */
export const taskQuery = (taskId: string | undefined) =>
  queryOptions({
    queryKey: taskKeys.one(taskId ?? ""),
    enabled: taskId !== undefined,
    queryFn: async ({ signal }): Promise<TaskDetail> => {
      const number = (readsStarted += 1);
      const task = ensureOk(
        await api.GET("/api/v1/tasks/{taskId}", { params: { path: { taskId: taskId ?? "" } }, signal }),
      );
      readNumber.set(task, number);
      return task;
    },
    // A read that returns the same task still stores its own snapshot, which remembers its number (see `keepPaused`).
    structuralSharing: false,
    gcTime: 0,
    staleTime: 0,
    retry: retryUnlessRefused,
    refetchOnWindowFocus: false,
  });

/** The task being edited; nothing is asked for when there is none (a new task). */
export const useTask = (taskId: string | undefined) => useQuery(taskQuery(taskId));

export const taskListQuery = () =>
  queryOptions({
    queryKey: taskKeys.list,
    queryFn: async ({ signal }): Promise<TaskList> => ensureOk(await api.GET("/api/v1/tasks", { signal })),
    // Read again when the window comes back to the front (the day may have turned), and after any live signal.
    staleTime: 0,
    // Not kept once the screen is left: a copy shown again later could predate a pause or a delete made meanwhile.
    gcTime: 0,
    retry: retryUnlessRefused,
  });

/** Every task of the household, for All tasks: the server's lists, in the server's order. */
export const useTaskList = () => useQuery(taskListQuery());

export const invalidateTaskList = (queryClient: QueryClient) =>
  invalidateEntries(queryClient, { queryKey: taskKeys.list, exact: true });
export const invalidateNow = (queryClient: QueryClient) =>
  invalidateEntries(queryClient, { queryKey: taskKeys.now, exact: true });
export const invalidateUpcoming = (queryClient: QueryClient) =>
  invalidateEntries(queryClient, { queryKey: taskKeys.upcoming, exact: true });

/** The live message `tasks.changed` carries nothing: Now, Upcoming and the open tasks are read again. */
export function applyTasksChanged(queryClient: QueryClient) {
  void invalidateNow(queryClient);
  void invalidateUpcoming(queryClient);
  void invalidateTaskList(queryClient);
  void invalidateEntries(queryClient, { queryKey: taskKeys.tasks });
  void invalidateSchedulePreviewsOfTasks(queryClient);
}

/**
 * Lays `extra` rows into `list` near where each was shown: after the nearest row that came before it in `order` and is
 * still in the list, else before the nearest one that came after it, else at the end it was nearest to. The order of
 * the rest is never changed, so the server's order stands.
 */
export function laidIn<T>(
  list: T[],
  idOf: (item: T) => string,
  extra: { id: string; item: T; order: readonly string[] }[],
): T[] {
  let out = list.filter((item) => !extra.some((one) => one.id === idOf(item)));
  for (const { id, item, order } of extra) {
    const at = order.indexOf(id);
    const ids = out.map(idOf);
    const before = order
      .slice(0, Math.max(at, 0))
      .reverse()
      .map((other) => ids.indexOf(other))
      .find((j) => j >= 0);
    const after = order
      .slice(at + 1)
      .map((other) => ids.indexOf(other))
      .find((j) => j >= 0);
    const j = before !== undefined ? before + 1 : after !== undefined ? after : at <= 0 ? 0 : out.length;
    out = [...out.slice(0, j), item, ...out.slice(j)];
  }
  return out;
}

export type OccurrenceAction = "complete" | "discard";

/** The screens that list occurrences. */
export type Surface = "now" | "upcoming";

/**
 * What this window has asked the server to do with one occurrence, laid over every snapshot of Now while it is newer
 * than the snapshot (the rooms' order follows the same rule, see `web/src/rooms/queries.ts`):
 *
 * - while a complete, a discard or an undo of it is waiting or on its way, the intent wins, whatever snapshot lands;
 * - once the last of them has settled, it still wins over a snapshot read no later than that (`after`, how many reads
 *   had started when it settled): a read that started before the server answered cannot tell the end of the story;
 * - a read that started after is the server's word, and the intent stops counting; a failed read never takes it away.
 *
 * A refusal turns the intent into what the refusal says is true (an undo refused: the task stays done; an action
 * refused because the task was handled elsewhere: it is gone; refused for any other reason: it is still open), so the
 * screen is right even before Now has been read again.
 */
type Intent = {
  /** The entry as it was shown, and where: to lay it back when the snapshot lacks it. */
  entry: NowEntry | ActionableEntry;
  /** The screen it was acted on from: it is only laid back on that one. */
  surface: Surface;
  /** Where on that screen: a section of Now, or a date of Upcoming. */
  group: string;
  order: readonly string[];
  want: "gone" | "open";
  /** Writes about it waiting or on their way. */
  inFlight: number;
  /** How many reads had started when the last write about it settled; null until one has. */
  after: number | null;
  /**
   * The date of the occurrence the complete or discard opened after it, as the server's answer named it; absent until
   * that answer, and when nothing followed (a one-off task, a series at its end). An undo takes back that occurrence and
   * no other.
   */
  next?: string;
  /** Whether the action it records has been answered, so that `next` is known (absent or not). */
  answered: boolean;
};

/** The intents of this window, one store per query client and session (not per screen: a write outlives its screen). */
type Writes = {
  epoch: number;
  /** Replaced, never changed in place, so that it can be a snapshot for useSyncExternalStore. */
  intents: ReadonlyMap<string, Intent>;
  /** The writes about each occurrence, one after the other: whether the last one was carried out. */
  tails: Map<string, Promise<boolean>>;
  /**
   * The Now screens of this session that want to hear of a refusal, to say so: whichever is drawn when the answer comes,
   * not only the one that sent the request (the member may have left Now and come back meanwhile).
   */
  refused: Set<(occurrenceId: string, error: unknown) => void>;
};
const writes = new WeakMap<QueryClient, Writes>();
const listeners = new WeakMap<QueryClient, Set<() => void>>();
const noIntents: ReadonlyMap<string, Intent> = new Map();

function subscribe(queryClient: QueryClient, listener: () => void) {
  const set = listeners.get(queryClient) ?? new Set();
  listeners.set(queryClient, set);
  set.add(listener);
  return () => void set.delete(listener);
}
const notify = (queryClient: QueryClient) => listeners.get(queryClient)?.forEach((listener) => listener());

/**
 * An intent that has stopped counting is forgotten, with its chain of writes, once every snapshot this window keeps that
 * could show its occurrence (Now's, and Upcoming's while its screen is open) comes from a read that started after its
 * last write: what it said is in each of them, and nothing waits on it any more. One fresh snapshot is not enough: Now's
 * stays in the cache while the member is on Upcoming, and its next read may be held or fail; shown again without the
 * intent, it would bring back a row already handled, with its controls live.
 */
const pruning = new WeakSet<QueryClient>();
const shownHashes = () => [nowHash, upcomingHash];
function prune(queryClient: QueryClient) {
  const state = writes.get(queryClient);
  if (!state || state.epoch !== sessionEpoch(queryClient)) return;
  const cache = queryClient.getQueryCache();
  const kept = shownHashes().flatMap((hash) => {
    const data = cache.get(hash)?.state.data;
    return data === undefined ? [] : [readNumber.get(data as object) ?? 0];
  });
  const done = [...state.intents]
    .filter(
      ([, intent]) => intent.inFlight === 0 && intent.after !== null && kept.every((number) => number > intent.after!),
    )
    .map(([id]) => id);
  if (done.length === 0) return;
  const intents = new Map(state.intents);
  for (const id of done) {
    intents.delete(id);
    state.tails.delete(id);
  }
  state.intents = intents;
  notify(queryClient);
}
function watchReads(queryClient: QueryClient) {
  if (pruning.has(queryClient)) return;
  pruning.add(queryClient);
  queryClient.getQueryCache().subscribe((event) => {
    if (!shownHashes().includes(event.query.queryHash)) return;
    // A snapshot replaced by a read, or one dropped (Upcoming's, when its screen is left): either may be the last that needed an intent.
    if ((event.type === "updated" && event.action.type === "success") || event.type === "removed") prune(queryClient);
  });
}
const nowHash = hashKey(taskKeys.now);
const upcomingHash = hashKey(taskKeys.upcoming);

function writesOf(queryClient: QueryClient): Writes {
  watchReads(queryClient);
  const epoch = sessionEpoch(queryClient);
  let state = writes.get(queryClient);
  if (!state || state.epoch !== epoch) {
    // The writes of the session before see their epoch has gone and do nothing more.
    state = { epoch, intents: noIntents, tails: new Map(), refused: new Set() };
    writes.set(queryClient, state);
    notify(queryClient);
  }
  return state;
}

export function intentsOf(queryClient: QueryClient): ReadonlyMap<string, Intent> {
  const state = writes.get(queryClient);
  return state && state.epoch === sessionEpoch(queryClient) ? state.intents : noIntents;
}

function change(queryClient: QueryClient, state: Writes, id: string, patch: (intent: Intent) => Partial<Intent>) {
  const intent = state.intents.get(id);
  if (!intent) return;
  state.intents = new Map(state.intents).set(id, { ...intent, ...patch(intent) });
  notify(queryClient);
}

/** Whether an intent still counts over this snapshot. */
const counts = (intent: Intent, now: object) =>
  intent.inFlight > 0 || intent.after === null || (readNumber.get(now) ?? 0) <= intent.after;

/**
 * For each task with an occurrence that an intent that counts wants open after its action was carried out (an undo),
 * the occurrence the action opened after it, as the server's answer named it: its task and its date. Only that one is
 * taken back while the undo applies; an occurrence the action did not create (a replacement made by an edit elsewhere,
 * say) is left as the snapshot shows it, and nothing is taken back after an action that opened nothing.
 */
type Followers = Map<string, { id: string; date: string }>;
function followersOf(live: [string, Intent][]): Followers {
  return new Map(
    live.flatMap(([id, intent]): [string, { id: string; date: string }][] =>
      intent.want === "open" && intent.next !== undefined ? [[intent.entry.task_id, { id, date: intent.next }]] : [],
    ),
  );
}
const isFollower = (
  followers: Followers,
  entry: { task_id: string; occurrence_id?: string },
  date: string | undefined,
) => {
  const follower = followers.get(entry.task_id);
  return (
    follower !== undefined &&
    entry.occurrence_id !== undefined &&
    entry.occurrence_id !== follower.id &&
    date === follower.date
  );
};

/**
 * Whether an occurrence brought back by an undo can be laid back on the screen it was acted on from. Not when what is
 * shown already has another occurrence of its task that can be acted on, once its action has been answered: the one
 * that action opened is taken back already (`isFollower`), so that one is unrelated (a replacement made by an edit
 * elsewhere, say), and it stays alone, so that a task never shows two rows that can be acted on. Before that answer the
 * occurrence it opened cannot be told apart, and the row is laid back as before.
 */
const canLayBack = (id: string, intent: Intent, shown: readonly { task_id: string; occurrence_id?: string }[]) =>
  !intent.answered ||
  !shown.some(
    (entry) =>
      entry.task_id === intent.entry.task_id && entry.occurrence_id !== undefined && entry.occurrence_id !== id,
  );

/** The snapshot with the intents that still count laid over it. */
export function withIntents(now: Now, intents: ReadonlyMap<string, Intent>): Now {
  const live = [...intents].filter(([, intent]) => counts(intent, now));
  if (live.length === 0) return now;
  const out: Now = { ...now };
  const inServer = new Set(nowSections.flatMap((section) => now[section].map((entry) => entry.occurrence_id)));
  const followers = followersOf(live);
  const lists = Object.fromEntries(
    nowSections.map((section) => [
      section,
      now[section].filter(
        (entry) =>
          !isFollower(followers, entry, entry.date) &&
          (intents.get(entry.occurrence_id)?.want !== "gone" || !counts(intents.get(entry.occurrence_id)!, now)),
      ),
    ]),
  ) as Record<NowSection, NowEntry[]>;
  const shown = nowSections.flatMap((section) => lists[section]);
  for (const section of nowSections) {
    const list = lists[section];
    const back = live
      .filter(
        ([id, intent]) =>
          intent.want === "open" &&
          intent.surface === "now" &&
          intent.group === section &&
          !inServer.has(id) &&
          canLayBack(id, intent, shown),
      )
      .map(([id, intent]) => ({ id, item: intent.entry as NowEntry, order: intent.order }));
    out[section] = back.length ? laidIn(list, (entry) => entry.occurrence_id, back) : list;
  }
  return out;
}

/**
 * The snapshot of Upcoming with the intents that still count laid over it: an entry being completed or discarded is
 * gone, and one brought back by an undo, acted on from Upcoming, is laid back on its date where it was, among the rows
 * named as the screen names them (`upcomingKey`). The occurrence its action opened is taken back with it, so that a task
 * never has two rows that can be acted on: for a calendar task its date stays on the calendar as a plain projection;
 * for a task that repeats after completion its date depended on that completion, and it leaves.
 */
export function withUpcomingIntents(snapshot: Upcoming, intents: ReadonlyMap<string, Intent>): UpcomingView {
  const upcoming = joinUpcoming(snapshot);
  const live = [...intents].filter(([, intent]) => counts(intent, snapshot));
  if (live.length === 0) return upcoming;
  const gone = new Set(live.filter(([, intent]) => intent.want === "gone").map(([id]) => id));
  const inServer = new Set(upcoming.days.flatMap((day) => day.entries.map((entry) => entry.occurrence_id)));
  const followers = followersOf(live);
  const shownDays = upcoming.days.map((day) => ({
    date: day.date,
    entries: day.entries.flatMap((entry): UpcomingEntry[] => {
      if (entry.occurrence_id && gone.has(entry.occurrence_id)) return [];
      if (!isFollower(followers, entry, day.date)) return [entry];
      if (entry.schedule.kind !== "calendar") return [];
      const projection: UpcomingEntry = { ...entry, actionable: false };
      delete projection.occurrence_id;
      return [projection];
    }),
  }));
  const shown = shownDays.flatMap((day) => day.entries);
  const back = live.filter(
    ([id, intent]) =>
      intent.want === "open" && intent.surface === "upcoming" && !inServer.has(id) && canLayBack(id, intent, shown),
  );
  const dates = new Set([...upcoming.days.map((day) => day.date), ...back.map(([, intent]) => intent.group)]);
  const days = [...dates]
    .sort()
    .map((date): UpcomingDay => {
      const entries = shownDays.find((day) => day.date === date)?.entries ?? [];
      const mine = back
        .filter(([, intent]) => intent.group === date)
        .map(([id, intent]) => ({ id, item: intent.entry as ActionableEntry, order: intent.order }));
      return { date, entries: mine.length ? laidIn<UpcomingEntry>(entries, upcomingKey, mine) : entries };
    })
    .filter((day) => day.entries.length > 0);
  return { ...upcoming, days };
}

/** How a write ended, for the screen: carried out, refused (with why), not sent (the write it followed was refused), or its session is over. */
export type Outcome =
  | {
      kind: "ok";
      /** The date of the next occurrence a complete or a discard of a repeating task set, when one follows. */ nextDate?: string;
    }
  | { kind: "refused"; error: unknown }
  | { kind: "skipped" }
  | { kind: "ended" };

/** Sends it; for a complete or a discard, answers with the date of the next occurrence it set, if one follows. */
async function post(path: "complete" | "discard" | "undo", occurrenceId: string): Promise<string | undefined> {
  const params = { params: { path: { occurrenceId } } };
  if (path === "undo") {
    const res = await api.POST("/api/v1/occurrences/{occurrenceId}/undo", params);
    if (res.error !== undefined) throw serverError(res.error, res.response.status);
    return undefined;
  }
  const res =
    path === "complete"
      ? await api.POST("/api/v1/occurrences/{occurrenceId}/complete", params)
      : await api.POST("/api/v1/occurrences/{occurrenceId}/discard", params);
  if (res.error !== undefined) throw serverError(res.error, res.response.status);
  return res.data?.next_date;
}

/**
 * Sends one write after the ones before it about the same occurrence, and when it settles: counts it out, turns a
 * refusal into what it says is true, and reads Now again. Nothing happens if the session has changed meanwhile, before
 * the request is sent or after it is answered.
 */
function enqueue(
  queryClient: QueryClient,
  id: string,
  send: (previousCarriedOut: boolean) => Promise<{ sent: false } | { sent: true; nextDate?: string }>,
  onRefused: (error: unknown) => Intent["want"] | null,
): Promise<Outcome> {
  const state = writesOf(queryClient);
  const alive = () => sessionEpoch(queryClient) === state.epoch && writes.get(queryClient) === state;
  const before = state.tails.get(id) ?? Promise.resolve(true);
  const outcome = before
    .then(async (carriedOut): Promise<Outcome> => {
      if (!alive()) return { kind: "ended" };
      try {
        const done = await send(carriedOut);
        return done.sent ? { kind: "ok", ...(done.nextDate ? { nextDate: done.nextDate } : {}) } : { kind: "skipped" };
      } catch (error) {
        return { kind: "refused", error };
      }
    })
    .then((outcome): Outcome => {
      if (!alive()) return { kind: "ended" }; // the session this belonged to is over: nothing of it reaches the next
      const want = outcome.kind === "refused" ? onRefused(outcome.error) : null;
      const next = outcome.kind === "ok" && outcome.nextDate ? { next: outcome.nextDate } : {};
      change(queryClient, state, id, (intent) => ({
        inFlight: intent.inFlight - 1,
        after: readsStarted,
        answered: true,
        ...(want ? { want } : {}),
        ...next,
      }));
      void invalidateNow(queryClient);
      void invalidateUpcoming(queryClient);
      void invalidateTaskList(queryClient);
      // The snapshots that needed it may have been dropped while it was on its way (Upcoming's, its screen left): with
      // none kept, nothing else would retire it. A read still on its way was cancelled just above, so whatever lands
      // next started after this.
      prune(queryClient);
      if (outcome.kind === "refused") state.refused.forEach((tell) => tell(id, outcome.error));
      return outcome;
    });
  state.tails.set(
    id,
    outcome.then((done) => done.kind === "ok"),
  );
  return outcome;
}

/**
 * Complete, discard and undo. Each is one request, sent at once (an undo waits for the write it reverses, so that the
 * server never sees them out of order). The screen shows what was asked for at once, through the intents above; the
 * cache only ever holds what the server said. Writes are attempted even when the browser says it is offline, so that
 * a failure is told at once.
 *
 * One press, one request, across screens: an occurrence with a write waiting or on its way is busy (`isBusy`), read
 * from this session's writes, not from a screen, so that leaving Now and coming back cannot queue a second action.
 */
export function occurrenceWrites(queryClient: QueryClient) {
  return {
    isBusy: (occurrenceId: string) => (intentsOf(queryClient).get(occurrenceId)?.inFlight ?? 0) > 0,
    /** Hears of every refusal of a write of the current session, until the returned function is called. */
    onRefused(tell: (occurrenceId: string, error: unknown) => void): () => void {
      const { refused } = writesOf(queryClient);
      refused.add(tell);
      return () => void refused.delete(tell);
    },
    /** Completes or discards: the entry leaves Now at once. `order` is the ids of its section as shown, to lay it back in place. */
    act(
      action: OccurrenceAction,
      entry: NowEntry | ActionableEntry,
      group: string,
      order: readonly string[],
      surface: Surface = "now",
    ): Promise<Outcome> {
      const state = writesOf(queryClient);
      const id = entry.occurrence_id;
      const inFlight = state.intents.get(id)?.inFlight ?? 0;
      state.intents = new Map(state.intents).set(id, {
        entry,
        surface,
        group,
        order,
        want: "gone",
        inFlight: inFlight + 1,
        after: null,
        answered: false,
      });
      notify(queryClient);
      return enqueue(
        queryClient,
        id,
        async () => ({ sent: true, nextDate: await post(action, id) }),
        // Handled elsewhere a moment before: it is not open. Anything else: it was not done, so it is still open.
        (error) => (["occurrence_not_open", "occurrence_not_found"].includes(refusalOf(error)) ? "gone" : "open"),
      );
    },
    /**
     * Undoes the last action on it: the entry is back on Now at once (where it was shown: `section`, `order`), and the
     * undo is sent once that action is answered. A refused action leaves no row to undo, so an action already
     * forgotten (see `prune`) was carried out. `next` is the date of the occurrence that action opened, when its answer
     * has named it: the intent may have been forgotten since, and only that occurrence is taken back.
     */
    undo(
      entry: NowEntry | ActionableEntry,
      group: string,
      order: readonly string[],
      surface: Surface = "now",
      next?: string,
    ): Promise<Outcome> {
      const state = writesOf(queryClient);
      const id = entry.occurrence_id;
      const intent = state.intents.get(id);
      const follower = next ?? intent?.next;
      state.intents = new Map(state.intents).set(id, {
        // No intent left: the action was answered, and carried out, before it was forgotten.
        ...(intent ?? { entry, surface, group, order, after: null, answered: true }),
        want: "open",
        inFlight: (intent?.inFlight ?? 0) + 1,
        ...(follower !== undefined ? { next: follower } : {}),
      });
      notify(queryClient);
      return enqueue(
        queryClient,
        id,
        // The action it reverses was refused: there is nothing to undo, and that refusal has said what is true.
        async (carriedOut) => (carriedOut ? (await post("undo", id), { sent: true }) : { sent: false }),
        () => "gone", // not undone: it stays done or discarded
      );
    },
  };
}

export function useOccurrenceWrites() {
  const queryClient = useQueryClient();
  return useMemo(() => occurrenceWrites(queryClient), [queryClient]);
}

/** The occurrences with a write waiting or on their way in this session: their controls are busy. */
export function useBusyOccurrences(): ReadonlySet<string> {
  const queryClient = useQueryClient();
  useSessionEpoch();
  const intents = useSyncExternalStore(
    (listener) => subscribe(queryClient, listener),
    () => intentsOf(queryClient),
  );
  return useMemo(() => new Set([...intents].filter(([, intent]) => intent.inFlight > 0).map(([id]) => id)), [intents]);
}

/** Why a request about a task or an occurrence was refused, in the contract's terms; "failed" is anything else. */
export type TaskRefusal =
  | "invalid_title"
  | "invalid_notes"
  | "invalid_schedule"
  | "invalid_time_of_day"
  | "member_not_found"
  | "room_not_found"
  | "too_many_tasks"
  | "too_many_paused_tasks"
  | "task_not_repeating"
  | "task_ended"
  | "too_many_requests"
  | "task_not_found"
  | "occurrence_not_open"
  | "occurrence_not_found"
  | "cannot_undo"
  | "unavailable"
  | "failed";

const refusals: readonly string[] = [
  "invalid_title",
  "invalid_notes",
  "invalid_schedule",
  "invalid_time_of_day",
  "member_not_found",
  "room_not_found",
  "too_many_tasks",
  "too_many_paused_tasks",
  "task_not_repeating",
  "task_ended",
  "too_many_requests",
  "task_not_found",
  "occurrence_not_open",
  "occurrence_not_found",
  "cannot_undo",
  "unavailable",
];

export function refusalOf(error: unknown): TaskRefusal {
  if (error instanceof ServerMessage && error.code && refusals.includes(error.code)) return error.code as TaskRefusal;
  // A limit may answer without the code this client knows: the status says enough.
  if (error instanceof ServerMessage && error.status === 429) return "too_many_requests";
  return "failed";
}

/**
 * Creates the task (no `taskId`) or replaces it (a PUT: every field is sent, a field left out is emptied). Throws a
 * ServerMessage when the server refuses. Now and the task are read again once it is saved.
 */
export function useSaveTask(taskId: string | undefined) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (body: TaskInput): Promise<SavedTask> =>
      taskId
        ? ensureOk(await api.PUT("/api/v1/tasks/{taskId}", { params: { path: { taskId } }, body }))
        : ensureOk(await api.POST("/api/v1/tasks", { body })),
    onMutate: () => ({ epoch: sessionEpoch(queryClient) }),
    onSuccess: (_task, _body, context) => {
      if (context.epoch !== sessionEpoch(queryClient)) return; // a session's late answer touches nothing of the next
      void invalidateNow(queryClient);
      void invalidateUpcoming(queryClient);
      void invalidateTaskList(queryClient);
      if (taskId) void invalidateEntries(queryClient, { queryKey: taskKeys.one(taskId), exact: true });
    },
    networkMode: "always",
  });
  return mutation.mutateAsync;
}

/**
 * Pause, resume and delete one task: each is its own request, not part of a save. Throws a ServerMessage when the server
 * refuses. Once one is carried out, Now, Upcoming and the list of tasks are read again; a pause or a resume also puts the
 * answer in the task the editor shows (the one thing it says), a delete does not read the task again (it is gone).
 */
export function useTaskLife(taskId: string) {
  const queryClient = useQueryClient();
  const settle = async (epoch: number, then?: () => Promise<void>) => {
    if (epoch !== sessionEpoch(queryClient)) return; // a session's late answer touches nothing of the next
    void invalidateNow(queryClient);
    void invalidateUpcoming(queryClient);
    void invalidateTaskList(queryClient);
    await then?.();
  };
  const params = { params: { path: { taskId } } };
  /**
   * The answer says whether the task is paused, and a read on its way can predate it (and a late answer can predate a read
   * that has landed since). So the answer is only a stop-gap: reads on their way are cancelled, the answer is laid into the
   * entry unless a read that started after the request was sent has landed (that snapshot is newer than the answer may be,
   * and it stays if the read below fails), and the entry is read again, so the last word is a read that started after the
   * answer. The write waits for that read, so the switch keeps what was asked until the entry can say it.
   */
  const keepPaused = async (saved: SavedTask, sentAfter: number) => {
    const entry = taskKeys.one(taskId);
    await queryClient.cancelQueries({ queryKey: entry, exact: true });
    queryClient.setQueryData<TaskDetail>(entry, (was) =>
      was && (readNumber.get(was) ?? 0) <= sentAfter ? { ...was, paused: saved.paused } : was,
    );
    await invalidateEntries(queryClient, { queryKey: entry, exact: true });
  };
  const pause = useMutation({
    mutationFn: async (): Promise<SavedTask> => ensureOk(await api.POST("/api/v1/tasks/{taskId}/pause", params)),
    onMutate: () => ({ epoch: sessionEpoch(queryClient), sent: readsStarted }),
    onSuccess: (saved, _v, context) => settle(context.epoch, () => keepPaused(saved, context.sent)),
    networkMode: "always",
  });
  const resume = useMutation({
    mutationFn: async (): Promise<SavedTask> => ensureOk(await api.POST("/api/v1/tasks/{taskId}/resume", params)),
    onMutate: () => ({ epoch: sessionEpoch(queryClient), sent: readsStarted }),
    onSuccess: (saved, _v, context) => settle(context.epoch, () => keepPaused(saved, context.sent)),
    networkMode: "always",
  });
  const remove = useMutation({
    mutationFn: async (): Promise<void> => {
      const res = await api.DELETE("/api/v1/tasks/{taskId}", params);
      if (res.error !== undefined) throw serverError(res.error, res.response.status);
    },
    onMutate: () => ({ epoch: sessionEpoch(queryClient) }),
    onSuccess: (_v, _w, context) => void settle(context.epoch),
    networkMode: "always",
  });
  return { pause: pause.mutateAsync, resume: resume.mutateAsync, remove: remove.mutateAsync };
}
