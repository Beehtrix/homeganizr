import { useLocation, useMatch } from "react-router";

/**
 * Where the editor was opened from, and what it leaves for the screen it returns to. Both travel in the router's
 * location state, so a link opened by hand simply has none. `from` is the address as it was, to go back to;
 * `upcoming` and `tasks` say the router had matched that address to Upcoming or to All tasks.
 */
export type EditorState = { from?: string; upcoming?: boolean; tasks?: boolean };
export type ReturnState = { saved?: { date: string } };

const nowPath = "/now";

/** The path the editor came from, or Now when that is unknown (or not a path of this app). */
export function backTarget(state: unknown): string {
  const from = typeof state === "object" && state !== null && "from" in state ? (state as EditorState).from : undefined;
  return typeof from === "string" && from.startsWith("/") && !from.startsWith("//") && !isEditorPath(from)
    ? from
    : nowPath;
}

/** Whether an address is the editor (`/tasks/new`, `/tasks/<id>`, in any case, with or without a trailing slash): never a way back. */
function isEditorPath(address: string): boolean {
  const path = address.split(/[?#]/)[0] ?? "";
  return /^\/tasks\/[^/]+\/?$/i.test(path);
}

/** The route of All tasks, where a task opened from it returns after save, cancel or delete (`App.tsx` declares it with this pattern). */
export const tasksRoute = "/tasks";

/** The route of Upcoming (`App.tsx` declares it with this pattern). */
export const upcomingRoute = "/upcoming";

/**
 * What a link to the editor carries, from the screen it is on: the address to go back to, as it is, and whether it is
 * Upcoming. That is asked of the router, with the location it matched the screen's route against, decoded as it decodes
 * it, so that no spelling of the address that opens Upcoming (another case, a trailing slash, an encoded letter) is
 * mistaken for another screen.
 */
export function useEditorLinkState(): EditorState {
  const { pathname, search } = useLocation();
  const upcoming = useMatch({ path: upcomingRoute, caseSensitive: false, end: true }) !== null;
  const tasks = useMatch({ path: tasksRoute, caseSensitive: false, end: true }) !== null;
  return { from: pathname + search, ...(upcoming ? { upcoming } : {}), ...(tasks ? { tasks } : {}) };
}

/** Whether the editor was opened from All tasks, which a task saved for a later day returns to: what its link said. */
export function openedFromTasks(state: unknown): boolean {
  return typeof state === "object" && state !== null && "tasks" in state && (state as EditorState).tasks === true;
}

/** Whether the editor was opened from Upcoming, where a task saved for a later day shows: what its link said. */
export function openedFromUpcoming(state: unknown): boolean {
  return typeof state === "object" && state !== null && "upcoming" in state && (state as EditorState).upcoming === true;
}

/** The day a saved task will show on Now, when it is not on Now yet, said to the screen the editor returns to. */
export function savedFor(state: unknown): string | null {
  const saved =
    typeof state === "object" && state !== null && "saved" in state ? (state as ReturnState).saved : undefined;
  return typeof saved?.date === "string" ? saved.date : null;
}
