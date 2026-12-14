import { useCallback, useRef, useSyncExternalStore } from "react";
import {
  mutationOptions,
  queryOptions,
  replaceEqualDeep,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { api } from "../api/client";
import { ensureOk, serverError } from "../api/request";
import { isExpectedRefusal, ServerMessage } from "../api/serverMessage";
import type { components } from "../api/gen/schema";
import { setLanguage, type Language } from "../i18n";
import type { TimeFormat } from "../i18n/format";
import {
  invalidateEntries,
  publicKey,
  refetchFollowingQueries,
  removeMemberQueries,
  sessionKey,
} from "../lib/queryKeys";
import { useSingleShot } from "../lib/useSingleShot";
import { clearPendingLanguage, readPendingLanguage, writePendingLanguage } from "./pendingLanguage";
import { openSiblings, type Siblings } from "./siblings";

export type Me = components["schemas"]["Me"];

export const sessionKeys = {
  /** The one place that knows who is signed in: the member and their household, or null when nobody is. */
  me: sessionKey("me"),
  /** Whether this deployment lets anyone create a household (the operator can close it). Needs no session. */
  householdCreation: publicKey("any", "household-creation"),
  /** Set (to true) when the person chose to sign out, so that signing in again does not send them back to where they were. */
  signedOut: sessionKey("signed-out"),
};

/** Mutation keys, so that a screen can say when a request failed and the language save is one request wherever it starts. */
export const sessionMutationKeys = {
  signOut: ["sign-out"] as const,
  saveLanguage: ["save-language"] as const,
  saveTimeFormat: (memberId: string, epoch: number) => ["save-time-format", memberId, epoch] as const,
};

/**
 * Who is signed in. An answer is kept only if nothing newer reached the entry while the question was on its way (see
 * "The order of what reaches the session" below); otherwise the entry stays as it is.
 */
export const meQuery = () =>
  queryOptions({
    queryKey: sessionKeys.me,
    queryFn: async ({ signal, client }): Promise<Me | null> => {
      const asked = momentOf(client);
      let res = await api.GET("/api/v1/me", { signal });
      // A refusal while "sign out everywhere else" is on its way may be only the old cookie: wait for the answer that
      // brings the new one, then ask again (as `recheck` does), rather than taking it for "nobody is signed in".
      const state = stateOf(client);
      if (res.response.status === 401 && holdingEnd(state)) {
        await untilSettled(state);
        res = await api.GET("/api/v1/me", { signal, cache: "no-store" });
      }
      const answer = res.response.status === 401 ? null : ensureOk(res);
      if (!isCurrent(client, asked)) return client.getQueryData<Me | null>(sessionKeys.me) ?? null;
      const shown = client.getQueryData<Me | null>(sessionKeys.me);
      // Somebody else: the cookie changed hands (another tab signed in). That is a new session, not an update of this one.
      if (answer && shown && shown.member.id !== answer.member.id) replaceSession(client);
      // Older than what this session already holds for the member (a live message or a save's answer got there first).
      if (answer && isOlder(stateOf(client), answer)) {
        confirmFromOlder(client, answer);
        return client.getQueryData<Me | null>(sessionKeys.me) ?? null;
      }
      return answer && commit(client, answer);
    },
    staleTime: 60_000,
    retry: false,
  });

export const householdCreationQuery = () =>
  queryOptions({
    queryKey: sessionKeys.householdCreation,
    queryFn: async () => ensureOk(await api.GET("/api/v1/household-creation")),
    retry: false,
  });

/** Who is signed in. `data` is null when nobody is, undefined while it is being asked. */
export function useMe() {
  return useQuery(meQuery());
}

export function useHouseholdCreation() {
  return useQuery(householdCreationQuery());
}

/** Asks again whether household creation is open (it closed since the screen was drawn). */
export function useRefreshHouseholdCreation() {
  const queryClient = useQueryClient();
  return () => void queryClient.invalidateQueries({ queryKey: sessionKeys.householdCreation });
}

/**
 * The order of what reaches the session (the `me` entry, the pending language choice, the end of a session) follows
 * two levels of rules.
 *
 * A session has an identity, its epoch: a counter, advanced at every sign-in, household creation and end of a session
 * (sign-out, `session.ended`, `not_signed_in`). Everything asynchronous that writes session state (a `me` read, a
 * language save's answer, a sign-out's answer, a live message) notes the epoch when it starts and does nothing if it
 * has changed when it completes: what belonged to one session never reaches the next, even for the same member.
 *
 * Within one epoch:
 * 0. The version decides the order, never the arrival. Each snapshot of the member carries `version`, which the
 *    server counts per member in commit order. A snapshot with a lower version than the one held (`state.server`) for
 *    the same member is dropped, whether it is a live message, a read or a save's answer. Equal versions are the same
 *    snapshot. Versions of two members, or of two epochs, are not compared.
 * 1. Newer wins. Each snapshot of the member the server sends (live message, read, save answer) is applied as it
 *    arrives and counted (`revision`); a read that started before another snapshot was applied is older than it and
 *    is not applied (a save's answer is ordered by its version alone: rule 0).
 * 2. A choice of this device that the server has not confirmed wins, over every snapshot of the member whatever its
 *    source (`reconcile`): the snapshot's language is replaced by the pending one.
 * 3. The server confirms by saying the same language, in any snapshot applied or in the save's answer, applied or
 *    not, and the choice stops being pending at that moment. A lost answer then leaves nothing behind that could hide a
 *    later change made on another device. A dropped older live message or read confirms too, but only if it carries
 *    the pending language and its version is higher than the one the session held when the choice was made (kept
 *    in the pending choice as `after`; none held, every version is higher): the first shows that the server stored
 *    the choice, the second that the snapshot is not from before it. The screen then shows the held snapshot, which
 *    the dropped one does not replace.
 * 4. When a save's answer is applied while a read is on its way, `me` is asked again, so the screen ends on what the
 *    account holds.
 *
 * A snapshot of another member than the one shown is never merged: a save's answer or a live message about somebody
 * else is ignored, and a read that finds somebody else (the cookie changed hands in another tab) starts a new session.
 * A "not signed in" answer ends the session only if the request was sent in it (see `watchSessionEnd`).
 */
type SessionState = {
  epoch: number;
  revision: number;
  /** The last snapshot applied in this epoch, as the server sent it (no pending choice on top). */
  server: Me | undefined;
  /** Counts the language choices made on this device: only the latest may be rolled back. */
  choice: number;
  /** This window's sign-out requests still on their way: a new session is not asked for until they settle. */
  signingOut: Set<Promise<unknown>>;
  /** A request that sets the session cookie (sign-in, household creation) is waiting or on its way: no other is sent. */
  settingCookie: boolean;
  /** A check of the browser's sign-in after `session.ended` is on its way. */
  rechecking: boolean;
  /** The connection of a `session.ended` that arrived while a check was already on its way: it is brought up when that check ends. */
  joined: { stop: () => void; reconnect: () => void } | null;
  /** This window's "sign out everywhere else" requests still on their way, and the line to the browser's other tabs. */
  pressing: Set<object>;
  siblings: Map<string, ReturnType<typeof setTimeout>>;
  line: Siblings | null;
  /** Called when `pressing` or `siblings` changes: what waits for them to empty. */
  waiters: Set<() => void>;
  listeners: Set<() => void>;
};

const states = new WeakMap<QueryClient, SessionState>();

function stateOf(queryClient: QueryClient): SessionState {
  let state = states.get(queryClient);
  if (!state) {
    state = {
      epoch: 0,
      revision: 0,
      server: undefined,
      choice: 0,
      signingOut: new Set(),
      settingCookie: false,
      rechecking: false,
      joined: null,
      pressing: new Set(),
      siblings: new Map(),
      line: null,
      waiters: new Set(),
      listeners: new Set(),
    };
    states.set(queryClient, state);
  }
  return state;
}

type Moment = { epoch: number; revision: number };
const momentOf = (queryClient: QueryClient): Moment => ({
  epoch: stateOf(queryClient).epoch,
  revision: stateOf(queryClient).revision,
});
const sameSession = (queryClient: QueryClient, at: Moment) => stateOf(queryClient).epoch === at.epoch;
const isCurrent = (queryClient: QueryClient, at: Moment) =>
  sameSession(queryClient, at) && stateOf(queryClient).revision === at.revision;

/** The current session's epoch: a live connection belongs to the session it was opened in. */
export function sessionEpoch(queryClient: QueryClient): number {
  return stateOf(queryClient).epoch;
}

/**
 * What a request does to the cache, only while the session it was sent in is the current one: an answer that lands
 * after a sign-out and a sign-in (another household, another member) writes and invalidates nothing. Call it before
 * sending, and wrap each write in the function it returns.
 */
export function inSession(queryClient: QueryClient) {
  const sentIn = sessionEpoch(queryClient);
  return (work: () => void) => {
    if (sessionEpoch(queryClient) === sentIn) work();
  };
}

/** The same, for a component: it changes at every sign-in, household creation and end of a session. */
export function useSessionEpoch(): number {
  const queryClient = useQueryClient();
  const state = stateOf(queryClient);
  return useSyncExternalStore(
    (listener) => (state.listeners.add(listener), () => state.listeners.delete(listener)),
    () => state.epoch,
  );
}

/** Server-made sentences follow the confirmed preferences, including during an optimistic language change. */
export function useConfirmedMember() {
  const state = stateOf(useQueryClient());
  return useSyncExternalStore(
    (listener) => (state.listeners.add(listener), () => state.listeners.delete(listener)),
    () => state.server?.member,
  );
}

/** A new session (or none) begins: one member's unsaved choice never reaches the next account. */
function nextEpoch(queryClient: QueryClient) {
  const state = stateOf(queryClient);
  state.epoch += 1;
  state.server = undefined;
  clearPendingLanguage();
  state.listeners.forEach((listener) => listener());
}

/** The member as this device shows them: the snapshot, with a pending choice of theirs on top or confirmed by it. */
function reconcile(me: Me): Me {
  const pending = readPendingLanguage();
  if (!pending || pending.member !== me.member.id) return me;
  if (pending.language === me.member.language) {
    clearPendingLanguage();
    return me;
  }
  return withPendingLanguage(me, pending.language);
}

/** An unsaved language also changes the default clock; an explicit clock choice belongs to the account. */
function withPendingLanguage(me: Me, language: Language): Me {
  const time_format = me.member.chosen_time_format ?? (language === "en" ? "h12" : "h24");
  return { ...me, member: { ...me.member, language, time_format } };
}

/** Whether a snapshot is older than the one held in this epoch for the same member. */
function isOlder(state: SessionState, me: Me): boolean {
  const held = state.server;
  return !!held && held.member.id === me.member.id && me.version < held.version;
}

/**
 * The snapshot is the one held already, or an older one (a save's answer behind a newer live message): it is not
 * applied, but as the server's word on the language it can still confirm a pending choice, and the screen then shows
 * the held snapshot as reconciled. Returns false when the snapshot is newer and has to be applied.
 */
function heldAlready(queryClient: QueryClient, me: Me): boolean {
  const state = stateOf(queryClient);
  const held = state.server;
  if (!held || held.member.id !== me.member.id || me.version > held.version) return false;
  reconcile(me);
  showHeld(queryClient);
  return true;
}

/** The screen shows the held snapshot as reconciled with the pending choice, if there is one still. */
function showHeld(queryClient: QueryClient) {
  const held = stateOf(queryClient).server;
  const shown = queryClient.getQueryData<Me | null>(sessionKeys.me);
  if (!held || !shown) return;
  const next = reconcile(held);
  if (replaceEqualDeep(shown, next) !== shown) queryClient.setQueryData(sessionKeys.me, next);
}

/**
 * An older snapshot (a live message or a read that came after a newer one) is dropped, but it can still show that the
 * server stored the pending choice: it carries the pending language, and its version is higher than the one held when
 * the choice was made, so it is not from before the choice. The choice then stops being pending and the screen shows
 * the held snapshot. A snapshot from before the choice that happens to carry the same language confirms nothing.
 */
function confirmFromOlder(queryClient: QueryClient, me: Me) {
  const pending = readPendingLanguage();
  if (!pending || pending.member !== me.member.id || pending.language !== me.member.language) return;
  if (pending.after !== undefined && me.version <= pending.after) return;
  clearPendingLanguage();
  showHeld(queryClient);
}

/** A snapshot from the server is applied: counted, remembered, reconciled. The caller puts the result in the entry. */
function commit(queryClient: QueryClient, me: Me): Me {
  const state = stateOf(queryClient);
  const previous = state.server ?? queryClient.getQueryData<Me | null>(sessionKeys.me);
  state.revision += 1;
  state.server = me;
  const shown = reconcile(me);
  state.listeners.forEach((listener) => listener());
  if (
    previous?.member.id === me.member.id &&
    (previous.member.language !== me.member.language || previous.member.time_format !== me.member.time_format)
  ) {
    void refetchFollowingQueries(queryClient);
  }
  return shown;
}

/** Nobody is signed in any more: drop everything the last member could see and remember it. */
export function endSession(queryClient: QueryClient) {
  nextEpoch(queryClient);
  void queryClient.cancelQueries();
  removeMemberQueries(queryClient);
  queryClient.setQueryData(sessionKeys.me, null);
}

/**
 * The server says this window's session ended (the live message `session.ended`). That is not always the browser being
 * signed out: signing in again on a remembered browser replaces its previous session, and another tab of the browser
 * already holds the new one. So, unless this window is the one where "Sign out" was pressed (it ends at once), the
 * browser's sign-in is asked again, straight from the server (never from the cache), once. Still the same member: the
 * window stays where it is, takes the answer as its member and reconnects, which refreshes its data like any
 * reconnect. Signed out, someone else, or the window's session already over: it ends as it always did. No answer
 * leaves it as it is; the reconnect's own check ends it if the session is really gone.
 */
export function handleSessionEnded(queryClient: QueryClient, connection: { stop: () => void; reconnect: () => void }) {
  if (queryClient.getQueryData(sessionKeys.signedOut) === true) {
    connection.stop();
    return endSession(queryClient);
  }
  recheck(queryClient, connection);
}

/**
 * A request that was answered "not signed in" (any request: see `watchSessionEnd`). It ends the session at once, unless
 * "sign out everywhere else" is on its way here or in another tab of this browser: that operation replaces the browser's
 * session, so a request sent just before the browser stored the new cookie is answered "not signed in" for a session
 * that goes on. Then the browser's sign-in is asked again, after the operation has settled, as for `session.ended`.
 */
export function handleNotSignedIn(queryClient: QueryClient) {
  if (!holdingEnd(stateOf(queryClient))) return endSession(queryClient);
  recheck(queryClient, null);
}

/**
 * The check behind `session.ended` and (while a replacement of the session is on its way) behind a "not signed in"
 * answer. Waits for "sign out everywhere else" to settle, here and in the browser's other tabs, only when one is on
 * its way: otherwise it asks at once, with no delay and no retry. What the server answers decides, never what a tab
 * said.
 */
function recheck(queryClient: QueryClient, connection: { stop: () => void; reconnect: () => void } | null) {
  const state = stateOf(queryClient);
  if (state.rechecking) {
    state.joined = connection ?? state.joined; // one check at a time; its answer serves this connection too
    return;
  }
  state.rechecking = true;
  state.joined = null;
  const asked = state.epoch;
  void (async () => {
    if (holdingEnd(state)) await untilSettled(state);
    if (state.epoch !== asked) {
      state.rechecking = false;
      state.joined = null;
      return; // the session changed while waiting (signed out here, signed in again): not this one to end
    }
    let answer: Me | null | undefined; // undefined: no answer
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), sessionCheckTimeout);
    try {
      const res = await api.GET("/api/v1/me", { cache: "no-store", signal: abort.signal });
      answer = res.response.status === 401 ? null : res.response.ok ? res.data : undefined;
    } catch {
      answer = undefined; // no answer, or given up waiting
    } finally {
      clearTimeout(timer);
    }
    state.rechecking = false;
    const via = connection ?? state.joined;
    state.joined = null;
    if (state.epoch !== asked) return; // the session changed meanwhile (signed out here, signed in again): not this one to end
    const shown = queryClient.getQueryData<Me | null>(sessionKeys.me);
    if (answer === undefined) return via?.reconnect();
    if (answer && shown && answer.member.id === shown.member.id) {
      applyMeUpdated(queryClient, answer);
      if (via) return via.reconnect();
      // No connection to bring up to date here: what the refused request wanted is read again, reads still on their way with the old cookie cancelled first.
      return void invalidateEntries(queryClient, {});
    }
    via?.stop();
    endSession(queryClient);
  })();
}

/** Whether a "sign out everywhere else" is on its way, here or in another tab of this browser. */
const holdingEnd = (state: SessionState) => state.pressing.size > 0 || state.siblings.size > 0;

/** Resolves when nothing is on its way any more, or after 10 seconds, whichever comes first. */
function untilSettled(state: SessionState): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      state.waiters.delete(check);
      resolve();
    };
    const check = () => holdingEnd(state) || done();
    const timer = setTimeout(done, sessionHoldTimeout);
    state.waiters.add(check);
  });
}

const changed = (state: SessionState) => [...state.waiters].forEach((check) => check());

/**
 * "Sign out everywhere else" is about to be sent from this window. Until the returned function is called (when its
 * answer has been seen, and so the browser holds the new cookie), a `session.ended` here, and one in any other tab of
 * this browser, waits for it before asking the server who the browser is. Tells the other tabs on the way in and out.
 */
export function holdSessionEnd(queryClient: QueryClient): () => void {
  const state = stateOf(queryClient);
  const token = {};
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`; // not randomUUID: it needs a secure page
  state.pressing.add(token);
  state.line?.post({ kind: "started", id });
  return () => {
    state.pressing.delete(token);
    state.line?.post({ kind: "settled", id });
    changed(state);
  };
}

/**
 * Listens to the browser's other tabs: one that has "sign out everywhere else" on its way. What they say only delays
 * the check after `session.ended`; it signs nobody in or out and skips nothing. A tab that says nothing for 10 seconds is
 * taken to be gone. Returns a function that stops listening. Mount once.
 */
export function watchSiblingTabs(queryClient: QueryClient): () => void {
  const state = stateOf(queryClient);
  const line = openSiblings((message) => {
    const { id } = message;
    clearTimeout(state.siblings.get(id));
    if (message.kind === "started") {
      if (state.siblings.size >= 32 && !state.siblings.has(id)) return; // a bound, whatever is sent
      state.siblings.set(
        id,
        setTimeout(() => {
          state.siblings.delete(id);
          changed(state);
        }, sessionHoldTimeout),
      );
    } else {
      state.siblings.delete(id);
    }
    changed(state);
  });
  state.line = line;
  return () => {
    line.close();
    if (state.line === line) state.line = null;
    state.siblings.forEach((timer) => clearTimeout(timer));
    state.siblings.clear();
    changed(state);
  };
}

/** A `me` read found another member behind the cookie: what the previous member left goes, as at a sign-in. */
function replaceSession(queryClient: QueryClient) {
  nextEpoch(queryClient);
  removeMemberQueries(queryClient);
}

/**
 * Somebody is signed in, by the answer to a sign-in or a creation. A `me` question still on its way is cancelled (its
 * answer belongs to the session before); whatever the previous member left in the cache goes.
 */
function startSession(queryClient: QueryClient, me: Me) {
  nextEpoch(queryClient);
  void queryClient.cancelQueries({ queryKey: sessionKeys.me });
  removeMemberQueries(queryClient);
  queryClient.removeQueries({ queryKey: sessionKeys.signedOut });
  queryClient.setQueryData(sessionKeys.me, commit(queryClient, me));
}

/**
 * The server says this member's own record changed (the live message `me.updated`): it replaces the `me` entry, so
 * the language follows, by the rules above. The message that this device's own change causes carries what the cache
 * already holds, and writes nothing.
 */
export function applyMeUpdated(queryClient: QueryClient, me: Me) {
  const current = queryClient.getQueryData<Me | null>(sessionKeys.me);
  if (!current || current.member.id !== me.member.id) return; // nobody, or somebody else: this message is not for what is shown
  if (isOlder(stateOf(queryClient), me)) return confirmFromOlder(queryClient, me); // arrived late: a newer one is held
  void queryClient.cancelQueries({ queryKey: sessionKeys.me }); // older than this; its answer would not be applied anyway
  const next = commit(queryClient, me);
  if (replaceEqualDeep(current, next) !== current) queryClient.setQueryData(sessionKeys.me, next);
}

/**
 * The server says the household's time zone changed (`household.changed`, a signal with no body): `me`, which holds the
 * household, is read again. A read on its way is cancelled first, since it may predate the change.
 */
export function applyHouseholdChanged(queryClient: QueryClient) {
  void invalidateEntries(queryClient, { queryKey: sessionKeys.me, exact: true });
}

/**
 * Saves the household's time zone (the owner's). Resolves when the server accepted it and the answer is laid in `me`;
 * rejects with the server's refusal. An answer that lands after the session changed writes nothing. Not a `useMutation`:
 * the caller guards the press and shows the refusal itself.
 */
export function useSaveTimeZone() {
  const queryClient = useQueryClient();
  return async (time_zone: string): Promise<void> => {
    const sentIn = sessionEpoch(queryClient);
    const here = (work: () => void) => {
      if (sessionEpoch(queryClient) === sentIn) work();
    };
    try {
      const household = ensureOk(await api.PATCH("/api/v1/household", { body: { time_zone } }));
      here(() =>
        queryClient.setQueryData<Me | null>(sessionKeys.me, (shown) => (shown ? { ...shown, household } : shown)),
      );
    } finally {
      // The live message does the same for the other windows; here the entry is read again whatever the outcome.
      here(() => applyHouseholdChanged(queryClient));
    }
  };
}

/** Whether the last sign-out was the person's own choice. */
export function useSignedOutOnPurpose(): boolean {
  const queryClient = useQueryClient();
  return queryClient.getQueryData(sessionKeys.signedOut) === true;
}

/** No answer reached us: the request may still have arrived, or be sent again later. */
const isLost = (error: unknown) =>
  !(error instanceof Error) || error.name === "TypeError" || error.name === "AbortError";

/**
 * Saves the member's language on their account (updateMe) and applies it at once. Until the server confirms, the
 * choice is remembered on the device as pending; a refusal of the latest choice puts the server's language back and
 * forgets it. The request is sent with `keepalive`, so that closing or reloading the page does not cancel it; with no
 * answer at all (offline) the choice stays pending and is sent again on the next load.
 */
export const saveLanguageMutation = (queryClient: QueryClient) =>
  mutationOptions({
    mutationKey: sessionMutationKeys.saveLanguage,
    mutationFn: async (language: Language) =>
      ensureOk(await api.PATCH("/api/v1/me", { body: { language }, keepalive: true })),
    onMutate: (language: Language) => {
      const state = stateOf(queryClient);
      const previous = queryClient.getQueryData<Me | null>(sessionKeys.me) ?? null;
      if (previous) {
        const held = state.server?.member.id === previous.member.id ? state.server.version : undefined;
        writePendingLanguage({ member: previous.member.id, language, ...(held === undefined ? {} : { after: held }) });
        queryClient.setQueryData(sessionKeys.me, withPendingLanguage(previous, language));
      }
      return { ...momentOf(queryClient), choice: (state.choice += 1), previous };
    },
    onError: (error, language, context) => {
      if (isLost(error) || !context?.previous || !sameSession(queryClient, context)) return;
      if (stateOf(queryClient).choice !== context.choice) return; // a later choice is in charge now
      const pending = readPendingLanguage();
      if (pending?.member !== context.previous.member.id || pending.language !== language) return; // already confirmed
      clearPendingLanguage();
      const back = stateOf(queryClient).server ?? context.previous;
      queryClient.setQueryData(sessionKeys.me, back);
      void setLanguage(back.member.language);
    },
    onSuccess: (me, _language, context) => applyPreferenceSave(queryClient, me, context),
  });

export function useSaveLanguage() {
  const queryClient = useQueryClient();
  return useMutation(saveLanguageMutation(queryClient));
}

/** Save replies and live snapshots both carry the whole member, including preferences changed by another request. */
function applyPreferenceSave(queryClient: QueryClient, me: Me, context: Moment) {
  if (!sameSession(queryClient, context)) return;
  const shown = queryClient.getQueryData<Me | null>(sessionKeys.me);
  if (!shown || shown.member.id !== me.member.id) return;
  // The version orders the answer against what is held. A held snapshot at least as new is kept (the answer can
  // still confirm a pending language choice); a newer answer is applied, whatever arrived while it was on its way.
  if (heldAlready(queryClient, me)) return;
  const overlapped = queryClient.isFetching({ queryKey: sessionKeys.me }) > 0;
  queryClient.setQueryData(sessionKeys.me, commit(queryClient, me));
  if (overlapped) void queryClient.refetchQueries({ queryKey: sessionKeys.me });
}

const saveTimeFormatMutation = (
  queryClient: QueryClient,
  mutationKey: ReturnType<typeof sessionMutationKeys.saveTimeFormat>,
) =>
  mutationOptions({
    mutationKey,
    networkMode: "always",
    retry: false,
    mutationFn: async (time_format: TimeFormat) =>
      ensureOk(await api.PATCH("/api/v1/me", { body: { time_format }, keepalive: true })),
    onMutate: () => momentOf(queryClient),
    onSuccess: (me, _format, context) => applyPreferenceSave(queryClient, me, context),
  });

export function useSaveTimeFormat(memberId: string) {
  const queryClient = useQueryClient();
  const epoch = useSessionEpoch();
  const mutationKey = sessionMutationKeys.saveTimeFormat(memberId, epoch);
  const filters = { mutationKey, exact: true };
  const once = useSingleShot();
  const mutation = useMutation(saveTimeFormatMutation(queryClient, mutationKey));
  // The save belongs to this session even when the House panel unmounts.
  const latest = useMutationState({ filters, select: ({ state }) => state }).at(-1);
  const choose = (value: TimeFormat) =>
    void once(async () => {
      if (queryClient.isMutating(filters)) return;
      await mutation.mutateAsync(value).catch(() => undefined);
    });
  return {
    isPending: latest?.status === "pending",
    isError: latest?.status === "error",
    error: latest?.error,
    choose,
  };
}

/**
 * One slot for the requests that set the session cookie (sign-in, household creation), shared by every form: while one
 * is waiting or on its way, another press, on the same form or another, sends nothing. Returns `once(work)`, which runs
 * `work` unless the slot is taken, like useSingleShot (one press, one request); the slot is taken and freed
 * synchronously, so a second press before the next render is ignored too.
 */
export function useCookieRequest() {
  const queryClient = useQueryClient();
  return useCallback(
    async (work: () => Promise<void>) => {
      const state = stateOf(queryClient);
      if (state.settingCookie) return;
      state.settingCookie = true;
      try {
        await work();
      } finally {
        state.settingCookie = false;
      }
    },
    [queryClient],
  );
}

/** How long this window's sign-out request may take before it is given up (and counts as settled for a new sign-in). */
export const signOutTimeout = 10_000;
/** How long the check after `session.ended` waits for the server before it counts as no answer. */
export const sessionCheckTimeout = 10_000;
/** How long that check waits for a "sign out everywhere else" on its way, here or in another tab, before it goes on. */
export const sessionHoldTimeout = 10_000;

/** A new session is asked for only once this window's sign-out requests have settled: their answer clears the cookie. */
async function afterSignOut(queryClient: QueryClient) {
  const { signingOut } = stateOf(queryClient);
  while (signingOut.size > 0) await Promise.all(signingOut);
}

export const signInMutation = (queryClient: QueryClient) =>
  mutationOptions({
    mutationFn: async (credentials: { email: string; password: string }) => {
      await afterSignOut(queryClient);
      return ensureOk(await api.POST("/api/v1/session", { body: credentials }));
    },
    onSuccess: (me) => startSession(queryClient, me),
  });

export function useSignIn() {
  const queryClient = useQueryClient();
  return useMutation(signInMutation(queryClient));
}

/** Hands credentials to the request without making them mutation variables or reporting unexpected errors verbatim. */
function useHouseholdCredentialMutation<Body, Result>(
  send: (body: Body) => Promise<Result>,
  onSuccess?: (data: Result) => void,
) {
  const credentials = useRef<Body | undefined>(undefined);
  const mutation = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async () => {
      const body = credentials.current;
      credentials.current = undefined;
      if (body === undefined) throw new Error("Household confirmation request has no credentials");
      try {
        return await send(body);
      } catch (error) {
        if (isExpectedRefusal(error)) throw error;
      }
      throw new Error("Household confirmation request failed");
    },
    onSuccess,
  });
  return {
    isPending: mutation.isPending,
    submit: async (body: Body) => {
      credentials.current = body;
      try {
        return await mutation.mutateAsync();
      } finally {
        credentials.current = undefined;
      }
    },
  };
}

/** Acceptance only means the signup request was processed. The member session begins at confirmation. */
export function useRequestHouseholdConfirmation() {
  return useHouseholdCredentialMutation(async (body: components["schemas"]["HouseholdSignup"]) => {
    const res = await api.POST("/api/v1/household-confirmations", { body });
    if (res.response.status !== 202) throw serverError(res.error, res.response.status);
  });
}

/** Confirms the email and starts the owner session through the same barriers as sign-in. */
export function useConfirmHousehold() {
  const queryClient = useQueryClient();
  return useHouseholdCredentialMutation(
    async (body: components["schemas"]["ConfirmHouseholdRequest"]) => {
      await afterSignOut(queryClient);
      if (queryClient.getQueryData<Me | null>(sessionKeys.me)) return;
      const res = await api.POST("/api/v1/household-confirmations/confirm", { body });
      return res.response.status === 410 ? null : ensureOk(res);
    },
    (me) => {
      if (me) startSession(queryClient, me);
    },
  );
}

/**
 * Joins a household with an invite link and starts the new member's session through the same barriers as sign-in. A
 * link the server cannot use answers 410: that is `null` (the screen says so), not an error. A browser that is already
 * signed in is refused as the server would (409, `invite_already_signed_in`) without a request.
 */
export function useAcceptInvite() {
  const queryClient = useQueryClient();
  return useHouseholdCredentialMutation(
    async (body: components["schemas"]["AcceptInviteRequest"]) => {
      await afterSignOut(queryClient);
      if (queryClient.getQueryData<Me | null>(sessionKeys.me))
        throw new ServerMessage("", 409, "invite_already_signed_in");
      const res = await api.POST("/api/v1/invite-acceptances", { body });
      return res.response.status === 410 ? null : ensureOk(res);
    },
    (me) => {
      if (me) startSession(queryClient, me);
    },
  );
}

/**
 * Asks for a password-reset link (requestPasswordReset). The answer is the same whatever the email (202, no body); a
 * refusal (invalid email, wait note) is the server's own words, anything else a plain failure.
 */
export function useRequestPasswordReset() {
  return useHouseholdCredentialMutation(async (body: components["schemas"]["PasswordResetRequest"]) => {
    const res = await api.POST("/api/v1/password-reset-requests", { body });
    if (res.response.status !== 202) throw serverError(res.error, res.response.status);
  });
}

/**
 * Chooses a new password with a reset link (resetPassword) and starts the member's session through the same barriers
 * as sign-in. A link the server cannot use answers 410: that is `null` (the screen says so), not an error. A browser
 * that is already signed in is refused as the server would (409, `password_reset_already_signed_in`) without a request.
 */
export function useResetPassword() {
  const queryClient = useQueryClient();
  return useHouseholdCredentialMutation(
    async (body: components["schemas"]["PasswordResetCompletion"]) => {
      await afterSignOut(queryClient);
      if (queryClient.getQueryData<Me | null>(sessionKeys.me))
        throw new ServerMessage("", 409, "password_reset_already_signed_in");
      const res = await api.POST("/api/v1/password-resets", { body });
      return res.response.status === 410 ? null : ensureOk(res);
    },
    (me) => {
      if (me) startSession(queryClient, me);
    },
  );
}

export const signOutMutation = (queryClient: QueryClient) =>
  mutationOptions({
    mutationKey: sessionMutationKeys.signOut,
    mutationFn: async () => {
      const startedIn = stateOf(queryClient).epoch;
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), signOutTimeout);
      const request = api.DELETE("/api/v1/session", { signal: abort.signal });
      const settled = request.then(
        () => undefined,
        () => undefined,
      );
      const { signingOut } = stateOf(queryClient);
      signingOut.add(settled);
      try {
        const res = await request;
        if (!res.response.ok) throw new Error(`sign-out failed (${res.response.status})`);
      } catch (error) {
        // Given up with no answer: a failure only if the person is still signed in; if the session ended meanwhile, it is done.
        if (!abort.signal.aborted || stateOf(queryClient).epoch === startedIn) throw error;
      } finally {
        clearTimeout(timer);
        signingOut.delete(settled);
      }
    },
    onMutate: () => {
      // The person chose this, and it is known from the start: the server's `session.ended` can reach this tab before
      // the answer to the request, and must not be taken for a session that ran out where the person was. Nothing
      // watches this flag, so it would be collected after five minutes; it lasts until the next sign-in.
      queryClient.setQueryDefaults(sessionKeys.signedOut, { gcTime: Infinity });
      queryClient.setQueryData(sessionKeys.signedOut, true);
      return momentOf(queryClient);
    },
    // Still the same session: the person did not sign out after all. (If it ended meanwhile, they did.)
    onError: (_error, _variables, context) => {
      if (context && sameSession(queryClient, context)) queryClient.removeQueries({ queryKey: sessionKeys.signedOut });
    },
    onSuccess: (_data, _variables, context) => {
      if (sameSession(queryClient, context)) endSession(queryClient);
    },
  });

export function useSignOut() {
  const queryClient = useQueryClient();
  const once = useSingleShot();
  const mutation = useMutation(signOutMutation(queryClient));
  // One press, one request. A failure is shown by useSignOutFailed.
  const mutate = () => void once(() => mutation.mutateAsync().catch(() => undefined));
  return { ...mutation, mutate };
}

/** Whether the last attempt to sign out failed: the person is still signed in and should be told. */
export function useSignOutFailed(): boolean {
  const statuses = useMutationState({
    filters: { mutationKey: sessionMutationKeys.signOut },
    select: (mutation) => mutation.state.status,
  });
  return statuses.at(-1) === "error";
}
