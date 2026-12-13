import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import { useLocation, useNavigate } from "react-router";
import { ServerMessage } from "../../api/serverMessage";
import { useCookieRequest, useMe } from "../../session/queries";
import { maxPasswordLength } from "./password";

/**
 * What every page an email link opens (`/join`, `/confirm`, `/reset-password`) shares: the token is read from the
 * fragment, taken off the visible address at once, kept in memory only, in an entry of its own that the browser history
 * points to, and forgotten when it is no longer needed.
 */

/** The password must have at least this many characters (counted as characters, as the server does). */
export const minPasswordLength = 10;

export function readToken(hash: string) {
  const [token, duplicate] = new URLSearchParams(hash.slice(1)).getAll("token");
  return token && duplicate === undefined && [...token].length <= 256 ? token : null;
}

/** The links held in memory, by the id of the history entry they were opened in. */
export type LinkMap<Value = string> = Map<string, Value>;

/**
 * Takes the token off the address: reads it from the fragment, keeps it in `setLinks` under a fresh id and replaces the
 * entry with one that carries only that id (in router state, under `stateKey`). Returns `cleaning` (the fragment is
 * still there: render nothing, so nothing mounts, or redirects, before the address is clean) and the entry's id.
 */
export function useLinkEntry<Value extends string | null>(
  stateKey: string,
  setLinks: Dispatch<SetStateAction<LinkMap<Value>>>,
) {
  const location = useLocation();
  const { hash, pathname, search, state } = location;
  const navigate = useNavigate();
  const scrubbed = useRef<typeof location | null>(null);

  useEffect(() => {
    if (!hash || scrubbed.current === location) return;
    scrubbed.current = location;
    // Native fragment navigation can reuse a router key: give each replacement its own id and keep the token in memory.
    const entry = crypto.getRandomValues(new Uint32Array(4)).join("-");
    const token = readToken(hash);
    if (token) setLinks((current) => new Map(current).set(entry, token as Value));
    void navigate({ pathname, search }, { replace: true, state: { ...state, [stateKey]: entry } });
  }, [hash, location, navigate, pathname, search, setLinks, state, stateKey]);

  const entry = (state as Record<string, unknown> | null)?.[stateKey];
  return { cleaning: Boolean(hash), entry: typeof entry === "string" ? entry : undefined };
}

/** Forgets the link of one history entry. */
export function forgetLink<Value>(setLinks: Dispatch<SetStateAction<LinkMap<Value>>>, entry: string) {
  setLinks((current) => {
    const remaining = new Map(current);
    remaining.delete(entry);
    return remaining;
  });
}

/** The reasons a new password is refused before any request is sent. */
export function newPasswordProblem(password: string) {
  const length = [...password].length;
  if (length < minPasswordLength) return "passwordShort" as const;
  return length > maxPasswordLength ? ("passwordLong" as const) : null;
}

/**
 * What a refused or failed request to use a link says: a conflict (a session appeared meanwhile), the server's own
 * words (in the person's language; `fieldCode` is the code that is about the password field, which then gets focus),
 * or a plain "unavailable".
 */
export function linkFailure(error: unknown, fieldCode: string) {
  if (error instanceof ServerMessage && error.status === 409)
    return { note: { kind: "conflict" as const }, inLanguage: false, focusPassword: false };
  if (error instanceof ServerMessage) {
    const focusPassword = error.code === fieldCode;
    const note = {
      kind: "server" as const,
      message: error.message,
      field: focusPassword ? ("password" as const) : undefined,
    };
    return { note, inLanguage: true, focusPassword };
  }
  return { note: { kind: "unavailable" as const }, inLanguage: false, focusPassword: false };
}

/**
 * "Open signed-in account", offered after a conflict: reads the session again and lets the screen's gate redirect only
 * when that read itself found a member. One press, one request, in the slot every cookie-setting request shares.
 */
export function useOpenAccount(setPhase: (phase: "idle" | "working" | "entered") => void, clear: () => void) {
  const me = useMe();
  const once = useCookieRequest();
  return function openAccount() {
    setPhase("working");
    void once(async () => {
      const refreshed = await me.refetch();
      if (refreshed.isSuccess && refreshed.data) setPhase("entered");
      else {
        setPhase("idle");
        if (refreshed.isSuccess) clear();
      }
    });
  };
}
