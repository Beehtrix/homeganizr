/**
 * The line between the tabs of one browser, for one thing only: "sign out everywhere else" is on its way from one of them.
 * The server replaces the browser's session in its answer and tells every window of the old one that it ended; another
 * tab can hear that before the browser has stored the new cookie, and must not ask the server who the browser is until
 * then. A message here only delays that question. It is never taken for who is signed in, and never skips the question.
 */
export type SiblingMessage = { kind: "started" | "settled"; id: string };

export type Siblings = { post: (message: SiblingMessage) => void; close: () => void };

const channelName = "homeganizr-session-others";
const storageKey = "homeganizr.session-others";

/** What a message must look like to be believed: anything else, from any script, is dropped. */
function parse(data: unknown): SiblingMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const { kind, id } = data as Record<string, unknown>;
  if (kind !== "started" && kind !== "settled") return null;
  if (typeof id !== "string" || id.length === 0 || id.length > 64) return null;
  return { kind, id };
}

/**
 * Opens the line. A BroadcastChannel where the browser has one; otherwise `storage` events, which every other tab
 * of the origin receives; and where neither works, nothing is sent or heard and the tabs do not wait for each other.
 */
export function openSiblings(listen: (message: SiblingMessage) => void): Siblings {
  try {
    if (typeof BroadcastChannel === "function") {
      const channel = new BroadcastChannel(channelName);
      channel.onmessage = (event: MessageEvent) => {
        const message = parse(event.data);
        if (message) listen(message);
      };
      return {
        post: (message) => {
          try {
            channel.postMessage(message);
          } catch {
            // a closed or refused channel: the other tabs just do not wait
          }
        },
        close: () => channel.close(),
      };
    }
  } catch {
    // fall through to the storage events
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key !== storageKey || !event.newValue) return;
    try {
      const message = parse(JSON.parse(event.newValue));
      if (message) listen(message);
    } catch {
      // not ours
    }
  };
  try {
    window.addEventListener("storage", onStorage);
  } catch {
    return { post: () => undefined, close: () => undefined };
  }
  return {
    post: (message) => {
      try {
        // A new value each time, so that two equal messages in a row are both heard; removed at once, so nothing stays.
        window.localStorage.setItem(storageKey, JSON.stringify({ ...message, at: Date.now(), n: Math.random() }));
        window.localStorage.removeItem(storageKey);
      } catch {
        // storage refused: the other tabs just do not wait
      }
    },
    close: () => window.removeEventListener("storage", onStorage),
  };
}
