import type { QueryClient } from "@tanstack/react-query";
import { zWsMessage } from "../api/gen/zod.gen";
import { reportError } from "../lib/report-error";
import { sessionEpoch, sessionKeys } from "../session/queries";
import { applyMessage, type WSMessage } from "./applyMessage";

/** The wait before the next try starts at `baseDelay` and doubles, up to `maxDelay`; each wait is drawn between half and all of it. */
export const baseDelay = 1_000;
export const maxDelay = 30_000;

/** A try that has not opened and received `hello` by then is closed, and counts as a failed try. */
export const handshakeTimeout = 10_000;

/** The waits start over only once a connection has stayed open this long after its `hello`. */
export const stableAfter = 30_000;

export function retryDelay(failures: number, random: () => number = Math.random): number {
  const full = Math.min(maxDelay, baseDelay * 2 ** failures);
  return Math.round(full / 2 + (random() * full) / 2);
}

/** The live endpoint on this origin: the page's own host and port, with ws or wss to match http or https. */
export function liveUrl(location: Pick<Location, "protocol" | "host"> = window.location): string {
  return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/api/v1/live`;
}

/** The message, if it is one of the contract's. Only the check's verdict is reported, never the message itself (it may carry what a member wrote). */
function parse(data: unknown): WSMessage | null {
  let value: unknown;
  try {
    value = typeof data === "string" ? JSON.parse(data) : undefined;
  } catch {
    value = undefined;
  }
  const parsed = zWsMessage.safeParse(value);
  if (parsed.success) return parsed.data;
  reportError(parsed.error, "live message");
  return null;
}

/**
 * Opens the one live connection of this session and keeps it open until `close()`. Messages are hints on top of the
 * HTTP API:
 * - a try has succeeded once it has opened and received `hello`; one that closes before, or has not by
 *   `handshakeTimeout`, has failed, and refetches `me`: a browser cannot see why a handshake was refused, and an
 *   answer "not signed in" there ends the session, which closes this connection;
 * - after a socket ended or a try failed, the next `hello` refetches every query, once (what was missed while away).
 *   Tries are spaced by growing waits that start over only after `stableAfter`, so a server that accepts and drops
 *   cannot cause refetches more often than those waits;
 * - `close()` closes the socket at once, whatever its state, and nothing of it is heard again;
 * - a message that is not in the contract is reported and otherwise ignored, and none is applied once the session
 *   the connection was opened in is over.
 * Nothing here tells the person about the connection.
 */
export function openLiveConnection(queryClient: QueryClient, url: string = liveUrl()): { close: () => void } {
  const epoch = sessionEpoch(queryClient);
  let socket: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let stable: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let failures = 0;
  let behind = false; // a socket ended or a try failed since every query was last refetched

  function release(ws: WebSocket) {
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    if (ws.readyState !== WebSocket.CLOSED) ws.close();
    socket = null;
    clearTimeout(deadline);
    clearTimeout(stable);
  }

  function stop() {
    stopped = true;
    clearTimeout(retry);
    if (socket) release(socket);
  }

  /** The socket closed, or its handshake ran out of time: try again after the next wait. */
  function ended(ws: WebSocket, greeted: boolean) {
    if (stopped || ws !== socket) return;
    release(ws);
    behind = true;
    if (!greeted) void queryClient.refetchQueries({ queryKey: sessionKeys.me });
    retry = setTimeout(connect, retryDelay(failures));
    failures += 1;
  }

  function connect() {
    if (stopped) return;
    const ws = new WebSocket(url);
    socket = ws;
    let greeted = false;
    deadline = setTimeout(() => ended(ws, false), handshakeTimeout);
    ws.onclose = () => ended(ws, greeted);
    ws.onmessage = (event: MessageEvent) => {
      const message = parse(event.data);
      if (!message || sessionEpoch(queryClient) !== epoch) return;
      applyMessage(queryClient, message, { stop, reconnect });
      if (message.type !== "hello" || greeted || stopped) return;
      greeted = true;
      clearTimeout(deadline);
      stable = setTimeout(() => (failures = 0), stableAfter);
      if (behind) {
        behind = false;
        // A first read still on its way (no data yet) would be reused by the refetch below, and may predate what was
        // missed while away: cancel it so that the refetch asks again.
        for (const query of queryClient.getQueryCache().findAll({ type: "active", fetchStatus: "fetching" })) {
          if (query.state.data === undefined) void query.cancel({ silent: true });
        }
        void queryClient.invalidateQueries();
      }
    };
  }

  /** Closes the socket and opens another now, as the next one would after a drop: its `hello` refetches every query. */
  function reconnect() {
    if (stopped) return;
    clearTimeout(retry);
    if (socket) release(socket);
    behind = true;
    connect();
  }

  connect();
  return { close: stop };
}
