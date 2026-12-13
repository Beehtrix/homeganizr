import type { QueryClient, QueryFilters, QueryKey } from "@tanstack/react-query";
import type { Language } from "../i18n/languages";

/**
 * Every query key has the same first two parts, and they state what the entry is:
 *
 * 1. Who it belongs to (`scope`):
 *    - "member": what a signed-in member can see. Dropped at sign-out, so the next person never inherits it.
 *    - "public": needs no session. Survives sign-out.
 *    - "session": the record of who is signed in, and the flags about it. Survives sign-out; the session code
 *      sets it by hand.
 * 2. Whether it depends on the language (`language`):
 *    - a language code: the server made text in that language, so the language is part of the key and a new
 *      language is a new question, which needs no help.
 *    - "follows": refetched when the language or time format changes.
 *    - "any": it holds no server-made text; a language change leaves it alone. (`me` is one: its answer carries the
 *      member's saved language, and asking again while that is being saved would undo the change.)
 *
 * The rest is the feature's own name and parameters. Nobody writes a key by hand: each feature has a key factory in
 * its queries file, made with the three builders below, and sign-out and a language change select by this shape
 * through `removeMemberQueries` and `refetchOnLanguageChange`.
 *
 *   ["public", "fr", "health"]                       health, in French
 *   ["member", "follows", "schedule-preview", ...]    a member's schedule preview
 *   ["session", "any", "me"]                         who is signed in
 */
export type Scope = "member" | "public" | "session";
export type LanguageDependence = Language | "follows" | "any";
export type ScopedKey<Name extends string = string> = readonly [Scope, LanguageDependence, Name, ...unknown[]];

export function memberKey<const Name extends string, const Rest extends unknown[]>(
  language: LanguageDependence,
  name: Name,
  ...rest: Rest
) {
  return ["member", language, name, ...rest] as const;
}

export function publicKey<const Name extends string, const Rest extends unknown[]>(
  language: LanguageDependence,
  name: Name,
  ...rest: Rest
) {
  return ["public", language, name, ...rest] as const;
}

export function sessionKey<const Name extends string, const Rest extends unknown[]>(name: Name, ...rest: Rest) {
  return ["session", "any", name, ...rest] as const;
}

const scopeOf = (key: QueryKey) => key[0];
const languageOf = (key: QueryKey) => key[1];

/** Sign-out and sign-in: removes everything a member could see. Public and session entries stay. */
export function removeMemberQueries(queryClient: QueryClient) {
  queryClient.removeQueries({ predicate: (query) => scopeOf(query.queryKey) === "member" });
}

/** A language or time format change: refreshes active entries marked as following a member preference. */
export function refetchFollowingQueries(queryClient: QueryClient) {
  return invalidateEntries(queryClient, {
    predicate: (query) => languageOf(query.queryKey) === "follows",
  });
}

/**
 * Marks the entries out of date and reads them again. Invalidating does not start a new read when one is already on
 * its way and holds no data yet (TanStack Query 5), and that read can predate the change; so a read on its way is
 * cancelled first, and the one that follows starts after.
 */
export function invalidateEntries(queryClient: QueryClient, filters: QueryFilters): Promise<void> {
  const entries = queryClient.getQueryCache().findAll(filters);
  const reading = entries.filter((entry) => entry.state.fetchStatus !== "idle");
  // Nothing on its way: mark them out of date at once.
  if (reading.length === 0) return queryClient.invalidateQueries(filters);
  return (async () => {
    await Promise.all(reading.map((entry) => entry.cancel({ silent: true, revert: true })));
    // Only the entries someone is watching are read again; the rest are marked out of date and read when next shown. Reading
    // every cached entry would send one request per entry nobody sees (a draft preview per typed change, say).
    await queryClient.invalidateQueries(filters);
  })();
}
