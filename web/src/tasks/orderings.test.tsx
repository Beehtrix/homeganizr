import { useMemo, type ReactNode } from "react";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { vi } from "vitest";
import { applyMessage } from "../live/applyMessage";
import { useUndoWindow } from "../screens/Now/useUndoWindow";
import { entry, emptyNow, type Now, type NowEntry } from "../test/tasks";
import {
  intentsOf,
  nowQuery,
  nowSections,
  occurrenceWrites,
  taskKeys,
  useBusyOccurrences,
  useNow,
  withIntents,
} from "./queries";

/**
 * The orders in which what reaches Now can arrive while one occurrence is completed and undone. Now holds X, A and B
 * (Any time); the member completes A. Two layers:
 *
 * 1. Every order, at the level of the writes and the cache (no screen): the completion is written on the server (Cw)
 *    and, separately, answered (Ca); the member presses Undo (U); the undo is written and answered (V, as soon as it is
 *    sent if V comes first: an undo waits for the completion's answer); a live `tasks.changed` goes through
 *    `applyMessage` (L), and the read it starts is held and lands later (Q) with what the server held when it started.
 *    The completion is carried out, refused because A was handled elsewhere (written by someone else), or refused by
 *    the limit (nothing written); the undo is carried out, refused as too late, or not carried out by a busy server.
 *    Orders whose effect is the same (an event that changes nothing in that case) are run once.
 * 2. A few cases through the screen's hooks (the undo window, the busy controls), on the same live path.
 *
 * Invariants: while an undo is pressed and not answered, A is on the list, open, in its place; while the completion is
 * on its way and no undo is pressed, A is not shown as open; and once nothing is in flight, what is shown is exactly
 * what a fresh read returns, in the server's order, and no intent is left behind.
 */

type Complete = "ok" | "taken" | "limited";
type Undo = "ok" | "late" | "busy";
type Event = "Cw" | "Ca" | "U" | "V" | "L" | "Q";

const x = entry(1, "X");
const a = entry(2, "A");
const b = entry(3, "B");
const start: Now = { ...emptyNow(), any_time: [x, a, b] };
const order = [x, a, b].map((one) => one.occurrence_id);

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const noContent = () => new Response(null, { status: 204 });
const titles = (now: Now | undefined) => (now?.any_time ?? []).map((one) => one.title).join(" ");

/**
 * The server (a completion answers 200, with the date of the next occurrence when `next` is given, as for a repeating
 * task; an undo answers 204): A's state, the completion and the undo held until told, and the first read a live signal starts held
 * too. Every other read is answered at once with what the server holds.
 */
function fakeServer(complete: Complete, undo: Undo, next?: string) {
  const server = { open: true, holdNextRead: false };
  const held: Partial<Record<"Ca" | "V" | "Q", () => void>> = {};
  let undoDue = false;
  const state = { undoAnswered: false };
  const fresh = (): Now => ({ ...start, any_time: server.open ? [x, a, b] : [x, b] });
  const answerUndo = (resolve: (response: Response) => void) => () => {
    state.undoAnswered = true;
    if (undo === "ok") server.open = true;
    resolve(
      undo === "ok"
        ? noContent()
        : undo === "late"
          ? json(409, { code: "cannot_undo", message: "Too late." })
          : json(503, { code: "unavailable", message: "Busy." }),
    );
  };
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const request = input as Request;
    const path = new URL(request.url).pathname;
    const answer = new Promise<Response>((resolve) => {
      if (path === "/api/v1/now") {
        const then = fresh();
        if (!server.holdNextRead) return resolve(json(200, then));
        server.holdNextRead = false;
        return void (held.Q = () => resolve(json(200, then)));
      }
      if (path.endsWith("/complete")) {
        return void (held.Ca = () =>
          resolve(
            complete === "ok"
              ? json(200, next ? { next_date: next } : {})
              : complete === "taken"
                ? json(409, { code: "occurrence_not_open", message: "Handled." })
                : json(429, { code: "too_many_requests", message: "Slow down." }),
          ));
      }
      if (path.endsWith("/undo")) {
        held.V = answerUndo(resolve);
        if (undoDue) held.V();
        return;
      }
      throw new Error(`unexpected ${path}`);
    });
    return new Promise<Response>((resolve, reject) => {
      const abort = () => reject(new DOMException("The operation was aborted.", "AbortError"));
      if (request.signal.aborted) return abort();
      request.signal.addEventListener("abort", abort, { once: true });
      answer.then(resolve, reject);
    });
  });
  return {
    fresh,
    /** The completion is written (by this request, or by someone else a moment before when it is refused as taken). */
    write: () => void (complete !== "limited" && (server.open = false)),
    answer: (event: "Ca" | "Q") => held[event]?.(),
    answerUndo: () => (held.V ? held.V() : void (undoDue = true)),
    /** Whether the undo's answer has been sent back (it may still be on its way to the cache). */
    undoAnswered: () => state.undoAnswered,
    holdNextRead: () => void (server.holdNextRead = true),
    restore: () => fetch.mockRestore(),
  };
}

const live = (client: QueryClient) =>
  applyMessage(client, { type: "tasks.changed" }, { stop: () => undefined, reconnect: () => undefined });
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
};

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
  );
}

/** The orders worth running for one pair of answers: an event that changes nothing there is left out, and repeats are dropped. */
function orders(complete: Complete): Event[][] {
  const seen = new Map<string, Event[]>();
  for (const events of permutations<Event>(["Cw", "Ca", "U", "V", "L", "Q"])) {
    const at = (event: Event) => events.indexOf(event);
    if (at("Cw") > at("Ca") || at("U") > at("V") || at("L") > at("Q")) continue;
    // Nothing is written for a refusal by the limit; an Undo pressed after a refusal has no row to press.
    const refusedFirst = complete !== "ok" && at("U") > at("Ca");
    const effective = events.filter(
      (event) => !(event === "Cw" && complete === "limited") && !(refusedFirst && (event === "U" || event === "V")),
    );
    seen.set(effective.join(" "), effective);
  }
  return [...seen.values()];
}

async function runWrites(events: Event[], complete: Complete, undo: Undo): Promise<string[]> {
  const server = fakeServer(complete, undo);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const watching = new QueryObserver(client, nowQuery()).subscribe(() => undefined); // a screen showing Now
  await settle();
  const shown = () =>
    titles(
      client.getQueryData<Now>(taskKeys.now) && withIntents(client.getQueryData<Now>(taskKeys.now)!, intentsOf(client)),
    );
  const broken: string[] = [];
  const delivered = { completion: false, undo: false, pressed: false };
  /**
   * What must be shown at any moment, from what has reached this window: A is open, in its place, exactly when the
   * last word this window has (its own request, or the answer to it) says so.
   */
  const shouldShowA = (got: { completion: boolean; undo: boolean }) => {
    if (got.completion && complete !== "ok") return complete === "limited"; // the refusal says what is true
    if (!delivered.pressed) return false;
    return got.undo ? undo === "ok" : true;
  };
  let step = "the start";
  const answered = { completion: false };
  const check = () => {
    const now = shown();
    // An answer the server has sent may already be in the cache before this test hears of it: either side of it is right.
    const wants = new Set<string>();
    for (const completion of answered.completion && !delivered.completion ? [false, true] : [delivered.completion])
      for (const undone of server.undoAnswered() && !delivered.undo ? [false, true] : [delivered.undo])
        wants.add(shouldShowA({ completion, undo: undone }) ? "X A B" : "X B");
    if (!wants.has(now) && !broken.some((line) => line.startsWith(`after ${step}`)))
      broken.push(`after ${step}: shown ${now}, should be ${[...wants].join(" or ")}`);
  };
  // Checked at every change of the cache, not only between steps: a moment of an older state counts too.
  const unwatch = client.getQueryCache().subscribe(check);
  const writes = occurrenceWrites(client);
  void writes.act("complete", a, "any_time", order).then(() => void (delivered.completion = true));
  await settle();
  check();
  for (const event of events) {
    step = event;
    if (event === "Cw") server.write();
    if (event === "Ca") {
      server.answer("Ca");
      answered.completion = true;
    }
    if (event === "U") {
      delivered.pressed = true;
      void writes.undo(a, "any_time", order).then(() => void (delivered.undo = true));
    }
    if (event === "V") server.answerUndo();
    if (event === "L") {
      server.holdNextRead();
      live(client);
    }
    if (event === "Q") server.answer("Q");
    await settle();
    check();
  }
  step = "the end";
  await settle();
  const expected = titles(server.fresh());
  if (client.isFetching()) broken.push("a read was still on its way");
  if (shown() !== expected) broken.push(`at rest: shown ${shown()}, a fresh read says ${expected}`);
  if (intentsOf(client).size) broken.push("an intent was left behind");
  unwatch();
  watching();
  client.clear();
  server.restore();
  return broken;
}

test("every order of the writes, a live signal and its delayed read ends on what the server holds", async () => {
  const broken: string[] = [];
  let count = 0;
  for (const complete of ["ok", "taken", "limited"] as const) {
    for (const undo of ["ok", "late", "busy"] as const) {
      for (const events of orders(complete)) {
        count += 1;
        for (const why of await runWrites(events, complete, undo))
          broken.push(`${events.join(" ")} | complete ${complete}, undo ${undo}: ${why}`);
      }
    }
  }
  expect(broken.slice(0, 20)).toEqual([]);
  expect(count).toBe(582); // so that a change to the events is seen
});

describe("through the screen's hooks", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  /** Lets every answer, and the query cache's notices (sent on a zero timeout), reach the hooks. */
  const flush = async () => {
    for (let i = 0; i < 4; i++) {
      await act(() => new Promise((resolve) => setImmediate(resolve)));
      await act(() => vi.advanceTimersByTimeAsync(0));
    }
  };

  async function mount(complete: Complete, undo: Undo, next?: string) {
    const server = fakeServer(complete, undo, next);
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const told: string[] = [];
    const quiet = {
      onActed: () => undefined,
      onNext: (_id: string, date: string) => void told.push(date),
      onBack: () => undefined,
      onLeft: () => undefined,
      onNote: () => undefined,
    };
    const view = renderHook(
      () => {
        const now = useNow();
        const lists = useMemo(
          () =>
            now.data
              ? { due_today: now.data.due_today, still_open: now.data.still_open, any_time: now.data.any_time }
              : undefined,
          [now.data],
        );
        return {
          window: useUndoWindow(lists, nowSections, (entry: NowEntry) => entry.occurrence_id, "now", quiet),
          busy: useBusyOccurrences(),
        };
      },
      { wrapper },
    );
    while (!client.getQueryData(taskKeys.now)) await flush();
    await flush();
    const shown = () =>
      view.result.current.window.items.any_time
        .map(
          (item) =>
            `${item.entry.title}${item.pending ? "*" : view.result.current.busy.has(item.entry.occurrence_id) ? "~" : ""}`,
        )
        .join(" ");
    const done = async () => {
      for (let i = 0; i < 3; i++) await act(() => vi.advanceTimersByTimeAsync(10_000));
      await flush();
      expect(client.isFetching()).toBe(0);
      expect(shown()).toBe(titles(server.fresh()));
      view.unmount();
      server.restore();
    };
    return { server, client, view, shown, done, told };
  }

  test("a live read of a completion already written, while its answer is held, leaves the row in its window", async () => {
    const { server, client, view, shown, done } = await mount("ok", "ok");
    act(() => view.result.current.window.complete(a, "any_time"));
    await flush();
    server.write();
    live(client); // the read it starts lands at once, without A
    await flush();
    expect(shown()).toBe("X A* B");
    server.answer("Ca");
    await flush();
    expect(shown()).toBe("X A* B");
    await act(() => vi.advanceTimersByTimeAsync(7000)); // the window ends
    await flush();
    expect(shown()).toBe("X B");
    await done();
  });

  test("Undo pressed after that live read, with the completion's answer still held: back in place, busy, then free", async () => {
    const { server, client, view, shown, done } = await mount("ok", "ok");
    act(() => view.result.current.window.complete(a, "any_time"));
    await flush();
    server.write();
    live(client);
    await flush();
    act(() => view.result.current.window.undo(a.occurrence_id));
    await flush();
    expect(shown()).toBe("X A~ B");
    // a press on the busy row does nothing
    act(() => view.result.current.window.complete(a, "any_time"));
    await flush();
    expect(shown()).toBe("X A~ B");
    server.answer("Ca");
    await flush();
    expect(shown()).toBe("X A~ B"); // the undo is sent now, and waits for its answer
    server.answerUndo();
    await flush();
    expect(shown()).toBe("X A B");
    await done();
  });

  test("a read started before the completion was written, landing after the window ended, does not bring the row back", async () => {
    const { server, client, view, shown, done } = await mount("ok", "ok");
    server.holdNextRead();
    void client.refetchQueries({ queryKey: taskKeys.now }); // on its way before anything is written
    await flush();
    act(() => view.result.current.window.complete(a, "any_time"));
    await flush();
    await act(() => vi.advanceTimersByTimeAsync(7000));
    server.answer("Q");
    await flush();
    expect(shown()).toBe("X B");
    server.write();
    server.answer("Ca");
    await flush();
    expect(shown()).toBe("X B");
    await done();
  });

  test("a completion refused by the limit after its window ended puts the row back where it was", async () => {
    const { server, view, shown, done } = await mount("limited", "ok");
    act(() => view.result.current.window.complete(a, "any_time"));
    await flush();
    await act(() => vi.advanceTimersByTimeAsync(7000));
    await flush();
    expect(shown()).toBe("X B");
    server.answer("Ca");
    await flush();
    expect(shown()).toBe("X A B");
    await done();
  });

  test("an undo the server is too busy for, after a live read, ends with the task done", async () => {
    const { server, client, view, shown, done } = await mount("ok", "busy");
    act(() => view.result.current.window.complete(a, "any_time"));
    await flush();
    server.write();
    server.answer("Ca");
    await flush();
    act(() => view.result.current.window.undo(a.occurrence_id));
    await flush();
    expect(shown()).toBe("X A~ B");
    live(client);
    await flush();
    expect(shown()).toBe("X A~ B");
    server.answerUndo();
    await flush();
    expect(shown()).toBe("X B");
    await done();
  });

  test("the next date a completion answers with joins the row in its window, and is told once", async () => {
    const { server, view, shown, told, done } = await mount("ok", "ok", "2027-01-04");
    act(() => view.result.current.window.complete(a, "any_time"));
    await flush();
    expect(view.result.current.window.items.any_time[1]?.pending?.nextDate).toBeUndefined(); // not answered yet
    server.write();
    server.answer("Ca");
    await flush();
    expect(view.result.current.window.items.any_time[1]?.pending?.nextDate).toBe("2027-01-04");
    expect(told).toEqual(["2027-01-04"]);
    expect(shown()).toBe("X A* B");
    await done();
  });

  test("a completion answered without a next date adds nothing to the row", async () => {
    const { server, view, told, done } = await mount("ok", "ok");
    act(() => view.result.current.window.complete(a, "any_time"));
    await flush();
    server.write();
    server.answer("Ca");
    await flush();
    expect(view.result.current.window.items.any_time[1]?.pending?.nextDate).toBeUndefined();
    expect(told).toEqual([]);
    await done();
  });

  test("an answer that comes after Undo was pressed tells nothing and shows nothing of the next date", async () => {
    const { server, view, shown, told, done } = await mount("ok", "ok", "2027-01-04");
    act(() => view.result.current.window.complete(a, "any_time"));
    await flush();
    act(() => view.result.current.window.undo(a.occurrence_id));
    await flush();
    server.write();
    server.answer("Ca");
    await flush();
    server.answerUndo();
    await flush();
    expect(told).toEqual([]);
    expect(shown()).toBe("X A B");
    await done();
  });
});
