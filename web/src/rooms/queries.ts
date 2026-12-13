import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { queryOptions, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { sessionEpoch, useSessionEpoch } from "../session/queries";
import { api } from "../api/client";
import { ensureOk, serverError } from "../api/request";
import { ServerMessage } from "../api/serverMessage";
import type { components } from "../api/gen/schema";
import { memberKey } from "../lib/queryKeys";

export type Room = components["schemas"]["Room"];

export const roomKeys = {
  /**
   * The household's rooms, in the household's order. Room names are what members typed, not text the server made, so
   * the entry does not depend on the language ("any").
   */
  list: memberKey("any", "rooms"),
};

/**
 * Each read of the list is numbered when it starts, and the list it returns remembers its number, so that the screen can
 * tell whether what the entry holds was read before or after this device sent an order (see useRooms). The entry turns
 * off structural sharing for this: a read that returns the same rooms still stores its own list.
 */
let readsStarted = 0;
const readNumber = new WeakMap<Room[], number>();

export const roomsQuery = () =>
  queryOptions({
    queryKey: roomKeys.list,
    queryFn: async ({ signal }): Promise<Room[]> => {
      const number = (readsStarted += 1);
      const rooms = ensureOk(await api.GET("/api/v1/rooms", { signal }));
      readNumber.set(rooms, number);
      return rooms;
    },
    structuralSharing: false,
    // The live connection keeps it current, and a reconnect refetches it.
    staleTime: 60_000,
  });

/**
 * The household's rooms: the server's list, as GET /rooms returned it, with this device's order laid over it while that
 * order is newer than the list (the entry itself is never written: see Overlay).
 */
export function useRooms() {
  const queryClient = useQueryClient();
  useSessionEpoch(); // the order of a session that ended is not shown to the next
  const overlay = useSyncExternalStore(
    (listener) => subscribe(queryClient, listener),
    () => overlayOf(queryClient),
  );
  const select = useCallback(
    (rooms: Room[]) => {
      const order =
        overlay.pending ??
        (overlay.saved && (readNumber.get(rooms) ?? 0) <= overlay.saved.after ? overlay.saved.ids : null);
      return order ? inOrder(rooms, order) : rooms;
    },
    [overlay],
  );
  return useQuery({ ...roomsQuery(), select });
}

/** Why a request about a room was refused, in the contract's terms; "failed" is anything else. */
export type RoomRefusal =
  "invalid_name" | "room_name_taken" | "too_many_rooms" | "room_not_found" | "rooms_changed" | "failed";

const refusals: readonly string[] = [
  "invalid_name",
  "room_name_taken",
  "too_many_rooms",
  "room_not_found",
  "rooms_changed",
];

export function refusalOf(error: unknown): RoomRefusal {
  if (error instanceof ServerMessage && error.code && refusals.includes(error.code)) return error.code as RoomRefusal;
  return "failed";
}

/** The rooms in the order of `ids`; a room missing from `ids` goes last, an id with no room is dropped. */
function inOrder(rooms: Room[], ids: string[]): Room[] {
  const byId = new Map(rooms.map((room) => [room.id, room]));
  const ordered = ids.flatMap((id) => byId.get(id) ?? []);
  const placed = new Set(ids);
  return [...ordered, ...rooms.filter((room) => !placed.has(room.id))];
}

/**
 * The server's list is the truth, and the browser never writes it into the entry: after a live signal, and after every
 * request about rooms settles (whatever its outcome), the entry is invalidated and read again, by a read that starts
 * now. TanStack Query (5.x) replaces a read on its way only when the entry already holds data; with none yet (the first
 * read) it would let the old read stand in for the new one, and that read can predate the signal. So a read on its way
 * is cancelled here first, the way the library cancels it when there is data, and the one that follows starts after.
 * The read is asked for even when no screen shows the list, since an older read landing would otherwise mark the entry
 * fresh.
 */
function invalidateRooms(queryClient: QueryClient) {
  const query = queryClient.getQueryCache().find({ queryKey: roomKeys.list, exact: true });
  if (query && query.state.fetchStatus !== "idle") {
    void query.cancel({ silent: true });
    return queryClient.invalidateQueries({ queryKey: roomKeys.list, exact: true, refetchType: "all" });
  }
  return queryClient.invalidateQueries({ queryKey: roomKeys.list, exact: true });
}

/** The live message `rooms.changed` carries no list: it only says that the entry is out of date. */
export function applyRoomsChanged(queryClient: QueryClient) {
  void invalidateRooms(queryClient);
}

/**
 * What this device's reorders lay over the server's list. Replaced, never changed in place, so that it can be a
 * snapshot for useSyncExternalStore.
 */
type Overlay = {
  /** The latest order asked for while a request is on its way or waiting: shown whatever the list says. */
  pending: string[] | null;
  /**
   * The last order the server confirmed, and `after`, how many reads had started when the request carrying it was
   * sent. It is shown only over a list read no later than that: a read started after the request went out is the
   * server's word on what came next (another device may have moved the rooms since), so the list wins from then on. A
   * failed read never takes it away, so a failure never shows an order older than one the server gave.
   */
  saved: { ids: string[]; after: number } | null;
};
const noOverlay: Overlay = { pending: null, saved: null };

/**
 * The reorders of this device, one queue per query client and session (not per screen): leaving House and coming back
 * finds the same queue, and a new session starts with an empty one.
 */
type Reorders = {
  epoch: number;
  running: boolean;
  /** The latest order wanted, not sent yet. */
  wanted: string[] | null;
  /** Waits for the quiet period after the latest move before the wanted order is sent. */
  timer: ReturnType<typeof setTimeout> | null;
  overlay: Overlay;
  failed: Set<(reason: "rooms_changed" | "failed") => void>;
};
const reorders = new WeakMap<QueryClient, Reorders>();
const listeners = new WeakMap<QueryClient, Set<() => void>>();

function subscribe(queryClient: QueryClient, listener: () => void) {
  const set = listeners.get(queryClient) ?? new Set();
  listeners.set(queryClient, set);
  set.add(listener);
  return () => void set.delete(listener);
}
function show(queryClient: QueryClient, state: Reorders, overlay: Overlay) {
  state.overlay = overlay;
  listeners.get(queryClient)?.forEach((listener) => listener());
}

function reordersOf(queryClient: QueryClient): Reorders {
  const epoch = sessionEpoch(queryClient);
  let state = reorders.get(queryClient);
  if (!state || state.epoch !== epoch) {
    // A drain of the session before sees its epoch has gone and does nothing more.
    state = { epoch, running: false, wanted: null, timer: null, overlay: noOverlay, failed: new Set() };
    reorders.set(queryClient, state);
    show(queryClient, state, noOverlay);
  }
  return state;
}

function overlayOf(queryClient: QueryClient): Overlay {
  const state = reorders.get(queryClient);
  return state && state.epoch === sessionEpoch(queryClient) ? state.overlay : noOverlay;
}

/** Sends the wanted orders one at a time, the latest only, until nothing is wanted; then reads the list again. */
async function drain(queryClient: QueryClient, state: Reorders) {
  const alive = () => sessionEpoch(queryClient) === state.epoch && reorders.get(queryClient) === state;
  state.running = true;
  let saved = state.overlay.saved;
  let failure: "rooms_changed" | "failed" | null = null;
  try {
    while (state.wanted && !state.timer && alive()) {
      const ids = state.wanted;
      state.wanted = null;
      const after = readsStarted;
      const rooms = ensureOk(await api.PUT("/api/v1/room-order", { body: { roomIds: ids } }));
      saved = { ids: rooms.map((room) => room.id), after };
    }
  } catch (error) {
    failure = refusalOf(error) === "rooms_changed" ? "rooms_changed" : "failed";
  }
  if (!alive()) return; // the session this belonged to is over: nothing of it reaches the next
  state.running = false;
  if (failure) {
    state.wanted = null;
    clearTimeout(state.timer ?? undefined);
    state.timer = null;
  }
  // An order that came in during the quiet period is still waiting, and still shown.
  show(queryClient, state, { pending: state.wanted, saved });
  void invalidateRooms(queryClient);
  if (failure) state.failed.forEach((tell) => tell(failure));
}

/** How long the member must stop moving rooms before the order is sent (the server limits room writes). */
export const reorderQuietMs = 300;

/** Sends the wanted order now, without waiting for the quiet period; a request on its way takes it when it ends. */
function flush(queryClient: QueryClient, state: Reorders) {
  clearTimeout(state.timer ?? undefined);
  state.timer = null;
  if (state.epoch !== sessionEpoch(queryClient) || reorders.get(queryClient) !== state) return;
  if (state.wanted && !state.running) void drain(queryClient, state);
}

/**
 * Moves rooms. The new order is shown at once, but only as an overlay on the server's list (see useRooms), and sent once the member has paused
 * for a short while (reorderQuietMs), so that a held key is one request and not a flood. A press that comes while a
 * request is on its way is folded into one next request with the latest order, so the server never sees two orders
 * race; a waiting order is sent at once when the screen is left or the page is hidden; the queue belongs to the session, not to the screen. A request that fails, whatever the
 * reason, takes its order away (the list is the server's last known one, and is read again) and `onFailed` is told why.
 */
export function useReorderRooms(onFailed: (reason: "rooms_changed" | "failed") => void) {
  const queryClient = useQueryClient();
  const callback = useRef(onFailed);
  useEffect(() => {
    callback.current = onFailed;
  });
  useEffect(() => {
    const tell = (reason: "rooms_changed" | "failed") => callback.current(reason);
    const state = reordersOf(queryClient);
    state.failed.add(tell);
    const leaving = () => {
      if (document.visibilityState === "hidden") flush(queryClient, state);
    };
    const gone = () => flush(queryClient, state);
    document.addEventListener("visibilitychange", leaving);
    window.addEventListener("pagehide", gone);
    return () => {
      document.removeEventListener("visibilitychange", leaving);
      window.removeEventListener("pagehide", gone);
      state.failed.delete(tell);
      gone(); // leaving the screen must not lose an order that is waiting
    };
  }, [queryClient]);

  return (ids: string[]) => {
    const state = reordersOf(queryClient);
    state.wanted = ids;
    show(queryClient, state, { ...state.overlay, pending: ids });
    clearTimeout(state.timer ?? undefined);
    state.timer = setTimeout(() => flush(queryClient, state), reorderQuietMs);
  };
}

/**
 * The list is read again after a write settles, but the write is over when the server has answered it: the callback
 * returns nothing, so the mutation (and the controls busy with it) does not wait for the read.
 */
const reconcile = (queryClient: QueryClient) => () => {
  void invalidateRooms(queryClient);
};

/**
 * The room writes use networkMode "always": offline, the request is attempted and fails at once into the screen's note,
 * rather than waiting in the library's paused queue with the controls busy and firing later on its own.
 */

/** Adds a room. Throws a ServerMessage with the contract's code when the server refuses. */
export function useAddRoom() {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (name: string) => ensureOk(await api.POST("/api/v1/rooms", { body: { name } })),
    onSettled: reconcile(queryClient),
    networkMode: "always",
  });
  return mutation.mutateAsync;
}

export function useRenameRoom(roomId: string) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (name: string) =>
      ensureOk(await api.PATCH("/api/v1/rooms/{roomId}", { params: { path: { roomId } }, body: { name } })),
    onSettled: reconcile(queryClient),
    networkMode: "always",
  });
  return mutation.mutateAsync;
}

export function useRemoveRoom() {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (roomId: string) => {
      const res = await api.DELETE("/api/v1/rooms/{roomId}", { params: { path: { roomId } } });
      if (res.error !== undefined) throw serverError(res.error, res.response.status);
    },
    onSettled: reconcile(queryClient),
    networkMode: "always",
  });
  return mutation.mutateAsync;
}
