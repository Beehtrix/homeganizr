import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

/**
 * A polite announcement, for what changed without the person moving focus ("Kitchen added."). Returns `say` and the
 * region to draw once on the screen. The region is emptied first, so that the same sentence said twice is read twice.
 *
 * `scope` names what the announcements belong to (Now passes the session epoch): when it changes, the region is empty
 * at once and an announcement still waiting is never made, so nothing said in one scope is heard in the next.
 */
export function useAnnouncer(scope: unknown = null): {
  say: (text: string) => void;
  add: (text: string) => void;
  clear: () => void;
  region: ReactNode;
} {
  const [said, setSaid] = useState<{ scope: unknown; text: string }>({ scope, text: "" });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scopeNow = useRef(scope);
  // What is waiting for its 40 ms, so that a second sentence can join it instead of replacing it.
  const queued = useRef<string | null>(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (scopeNow.current === scope) return;
    scopeNow.current = scope;
    clearTimeout(timer.current);
    queued.current = null;
  }, [scope]);
  const say = useCallback((next: string) => {
    clearTimeout(timer.current);
    const at = scopeNow.current;
    setSaid({ scope: at, text: "" });
    queued.current = next;
    timer.current = setTimeout(() => {
      queued.current = null;
      if (scopeNow.current === at) setSaid({ scope: at, text: next });
    }, 40);
  }, []);
  /**
   * Says one more sentence about what was just said: joined to it if it has not been spoken yet, otherwise said alone, so
   * that what was already heard is not read again.
   */
  const add = useCallback(
    (more: string) => {
      if (queued.current === null) return say(more);
      queued.current = `${queued.current} ${more}`;
      const at = scopeNow.current;
      const next = queued.current;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        queued.current = null;
        if (scopeNow.current === at) setSaid({ scope: at, text: next });
      }, 40);
    },
    [say],
  );
  /** Empties the region, so that what was said leaves no trace (a discarded task's name, once its Undo is over). */
  const clear = useCallback(() => {
    clearTimeout(timer.current);
    queued.current = null;
    setSaid({ scope: scopeNow.current, text: "" });
  }, []);
  return {
    say,
    add,
    clear,
    region: (
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {said.scope === scope ? said.text : ""}
      </div>
    ),
  };
}
