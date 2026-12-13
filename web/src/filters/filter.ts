/**
 * The Who and Room filters of Now, Upcoming and All tasks, and how they live in the address (`?who=me`, `?who=none`,
 * `?who=<member id>`, `?room=<room id>`; nothing at all for "everyone" and "any room"). All of it is plain functions of
 * the address and of what is known about the household, so that a screen only asks "does this row match".
 */

/** `who` is "all" (everyone), "me" (the signed-in member), "none" (tasks given to no one) or a member's id; `room` is "all" or a room's id. */
export type Filter = { who: string; room: string };

export const noFilter: Filter = { who: "all", room: "all" };

export const whoParam = "who";
export const roomParam = "room";

/** What a screen knows of the household: the ids that exist (undefined while that list has not been read), and who is signed in. */
export type Known = { own?: string; members?: readonly string[]; rooms?: readonly string[] };

const idShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An id from the address, or null when it is not one this household has. While the list is not known (loading, or its
 * read failed) an id-shaped value is kept: a filter is never dropped for lack of an answer.
 */
function resolve(raw: string | null, known: readonly string[] | undefined): string | null {
  if (raw === null || !idShape.test(raw)) return null;
  const lower = raw.toLowerCase();
  if (!known) return lower;
  return known.find((id) => id.toLowerCase() === lower) ?? null;
}

/**
 * The filter the address asks for, as it is to be shown: the signed-in member's own id is "me"; an id that is not a member
 * (or room) of the household, once that list is known, is "everyone" ("any room"); anything unreadable is the default.
 */
export function filterFrom(params: URLSearchParams, known: Known): Filter {
  const rawWho = params.get(whoParam);
  let who: string;
  if (rawWho === "me" || rawWho === "none") who = rawWho;
  else if (known.own && rawWho !== null && rawWho.toLowerCase() === known.own.toLowerCase()) who = "me";
  else who = resolve(rawWho, known.members) ?? noFilter.who;
  return { who, room: resolve(params.get(roomParam), known.rooms) ?? noFilter.room };
}

/** The same address with its filter set to this one (the defaults leave nothing); everything else in it is kept. */
export function withFilter(params: URLSearchParams, filter: Filter): URLSearchParams {
  const next = new URLSearchParams(params);
  if (filter.who === noFilter.who) next.delete(whoParam);
  else next.set(whoParam, filter.who);
  if (filter.room === noFilter.room) next.delete(roomParam);
  else next.set(roomParam, filter.room);
  return next;
}

/** Only the filter of an address, as a query string (`?who=me&room=…`, or nothing): what a link to another screen carries. */
export function carriedSearch(params: URLSearchParams): string {
  const next = new URLSearchParams();
  for (const name of [whoParam, roomParam]) {
    const value = params.get(name);
    if (value) next.set(name, value);
  }
  const text = next.toString();
  return text ? `?${text}` : "";
}

/** A path with the filter of an address on it. */
export function pathWithFilter(path: string, params: URLSearchParams): string {
  return path + carriedSearch(params);
}

/** The query of an address given as text ("/now?who=me#top"). */
export function searchOf(address: string): URLSearchParams {
  const at = address.indexOf("?");
  return new URLSearchParams(at < 0 ? "" : address.slice(at + 1).split("#")[0]);
}

export const isFiltered = (filter: Filter) => filter.who !== noFilter.who || filter.room !== noFilter.room;

/** What a filter looks at in a row: who has it and where it is. */
export type Filterable = { assignee?: { id: string } | undefined; room?: { id: string } | undefined };

/** Whether a row passes both parts of the filter. A task given to no one is only "nobody's"; a task without a room only passes "any room". */
export function matches(filter: Filter, row: Filterable, own: string | undefined): boolean {
  const assignee = row.assignee?.id;
  const whoOk =
    filter.who === "all" ||
    (filter.who === "none"
      ? assignee === undefined
      : filter.who === "me"
        ? own !== undefined && assignee === own
        : assignee === filter.who);
  const roomOk = filter.room === "all" || row.room?.id === filter.room;
  return whoOk && roomOk;
}
