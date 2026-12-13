import { QueryClient } from "@tanstack/react-query";
import { vi } from "vitest";
import { api } from "../api/client";
import { openLiveConnection } from "../live/connection";
import { FakeBroadcastChannel } from "../test/fakeBroadcastChannel";
import { FakeWebSocket } from "../test/fakeWebSocket";
import { sam, type Me } from "../test/server";
import { holdSessionEnd, meQuery, sessionKeys } from "./queries";
import { watchSessionEnd } from "./session";
import { watchSiblingTabs } from "./queries";

/**
 * Every order of what can reach a window while "sign out everywhere else" is on its way from it or from another tab of
 * its browser. The server's side: it ends the old session when it receives the request, and the browser stores the new
 * cookie when it has the answer. Then, in every order:
 *
 * - E: the live `session.ended` of the old session reaches this window
 * - A: the answer reaches the browser (the new cookie is stored, the operation is settled)
 * - X: another request this window had sent with the old cookie is refused, "not signed in"
 *
 * once with the operation pressed in this window and once in a sibling tab (which says "started" first and "settled" after
 * the answer). The member is the same behind the new cookie. Invariants: the window is never sent to sign-in; it asks the
 * server who the browser is only once the answer is in; and it ends on its member, reconnected.
 *
 * The same events with nothing on its way (no key pressed anywhere) end the session at once, with no question first.
 */

type Where = "here" | "sibling" | "nowhere";
const events = ["E", "A", "X"] as const;
type Event = (typeof events)[number];

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
  );
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

async function run(order: Event[], where: Where) {
  const server = { oldEnded: where === "nowhere", cookie: "old" as "old" | "new" };
  const checks: boolean[] = []; // for each question asked of /me: whether the answer was signed in
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const request = input as Request;
    const signedIn = server.cookie === "new" || !server.oldEnded;
    if (request.cache === "no-store") checks.push(signedIn);
    return signedIn ? json(200, sam) : json(401, { code: "not_signed_in", message: "Sign in first." });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const stopSession = watchSessionEnd(client);
  const stopSiblings = watchSiblingTabs(client);
  const sibling = new FakeBroadcastChannel("homeganizr-session-others");
  await client.fetchQuery(meQuery());
  const connection = openLiveConnection(client, "ws://test/live");
  const socket = FakeWebSocket.all[FakeWebSocket.all.length - 1]!;
  socket.open();
  socket.receive({ type: "hello", version: "dev" });

  // The request is received: the server ends the old session. The window or its sibling holds until the answer.
  let release = () => {};
  if (where === "here") release = holdSessionEnd(client);
  if (where === "sibling") sibling.postMessage({ kind: "started", id: "tab-2" });
  server.oldEnded = true;
  await settle();
  const before = checks.length;
  let askedBeforeAnswer = false;
  let answered = false;
  for (const event of order) {
    if (event === "E") socket.receive({ type: "session.ended" });
    if (event === "X") void api.GET("/api/v1/devices").catch(() => undefined); // sent with the old cookie, refused
    if (event === "A") {
      answered = true;
      server.cookie = "new";
      if (where === "here") release();
      if (where === "sibling") sibling.postMessage({ kind: "settled", id: "tab-2" });
    }
    await settle();
    if (!answered && where !== "nowhere" && checks.length > before) askedBeforeAnswer = true;
  }
  if (!answered) {
    server.cookie = "new"; // however it ends, the answer comes
    if (where === "here") release();
    if (where === "sibling") sibling.postMessage({ kind: "settled", id: "tab-2" });
    await settle();
  }
  await settle();
  const result = {
    me: client.getQueryData<Me | null>(sessionKeys.me),
    sockets: FakeWebSocket.all.length,
    checks,
    askedBeforeAnswer,
  };
  connection.close();
  stopSiblings();
  stopSession();
  fetch.mockRestore();
  return result;
}

afterEach(() => {
  FakeBroadcastChannel.reset();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
});

const sets = (subset: readonly Event[]) => permutations(subset);
const needsSomething = (order: Event[]) => order.includes("E") || order.includes("X");

test.each([
  ...["here", "sibling"].flatMap((where) =>
    [events, ["E", "A"], ["A", "E"], ["X", "A"], ["A", "X"]].flatMap((subset) =>
      sets(subset as Event[]).map((order) => [where as Where, order.join(" ")] as const),
    ),
  ),
])("pressed %s, in the order %s: stays signed in", async (where, text) => {
  const order = text.split(" ") as Event[];
  if (!needsSomething(order)) return;
  const result = await run(order, where);
  expect(result.me?.member.id).toBe(sam.member.id); // never sent to sign-in
  expect(result.askedBeforeAnswer).toBe(false);
  expect(result.checks.every(Boolean)).toBe(true); // whatever it asked, it asked after the new cookie
  // A `session.ended` is answered by bringing the connection up again, even when a refused request's check was already on its way.
  if (order.includes("E")) expect(result.sockets).toBeGreaterThan(1);
});

test.each(permutations<Event>(["E", "X"]).map((order) => [order.join(" ")]))(
  "with nothing on its way, %s ends the session at once",
  async (text) => {
    const result = await run(text.split(" ") as Event[], "nowhere");
    expect(result.me).toBeNull();
  },
);

/** A `me` read made with the old cookie while the key is on its way is refused: that is not "nobody is signed in". */
test.each(["here", "sibling"] as const)(
  "a stale read of who is signed in, refused while it is pressed %s, waits and asks again",
  async (where) => {
    const server = { cookie: "old" as "old" | "new" };
    const asked: string[] = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const request = input as Request;
      asked.push(`${server.cookie}${request.cache === "no-store" ? " fresh" : ""}`);
      return server.cookie === "new" ? json(200, sam) : json(401, { code: "not_signed_in", message: "Sign in first." });
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const stopSession = watchSessionEnd(client);
    const stopSiblings = watchSiblingTabs(client);
    const sibling = new FakeBroadcastChannel("homeganizr-session-others");
    server.cookie = "new";
    await client.fetchQuery(meQuery());
    server.cookie = "old"; // the server has replaced the session; the browser has not stored the new cookie yet
    asked.length = 0;
    let release = () => {};
    if (where === "here") release = holdSessionEnd(client);
    else sibling.postMessage({ kind: "started", id: "tab-2" });
    await settle();

    const read = client.fetchQuery({ ...meQuery(), staleTime: 0 });
    await settle();
    expect(client.getQueryData<Me | null>(sessionKeys.me)?.member.id).toBe(sam.member.id); // not turned into nobody
    expect(asked).toEqual(["old"]); // nothing more is asked before the answer is in

    server.cookie = "new";
    if (where === "here") release();
    else sibling.postMessage({ kind: "settled", id: "tab-2" });
    await read;
    await settle();
    expect(client.getQueryData<Me | null>(sessionKeys.me)?.member.id).toBe(sam.member.id);
    expect(asked.slice(1).every((line) => line.startsWith("new"))).toBe(true);

    stopSiblings();
    stopSession();
    fetch.mockRestore();
  },
);

/**
 * The accepted limit. A sibling's "started" can reach this window after `session.ended` (a message between tabs is
 * delivered later than a socket's). Nothing is held yet then, so the check is made at once, with the old cookie: the
 * window ends. The hold narrows the race, it does not remove it; this states what is left.
 */
test("a sibling's 'started' that arrives after session.ended is too late: the check is made at once", async () => {
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => json(401, { code: "not_signed_in", message: "Sign in." }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const stopSession = watchSessionEnd(client);
  const stopSiblings = watchSiblingTabs(client);
  const sibling = new FakeBroadcastChannel("homeganizr-session-others");
  client.setQueryData(sessionKeys.me, sam);
  const connection = openLiveConnection(client, "ws://test/live");
  const socket = FakeWebSocket.all[FakeWebSocket.all.length - 1]!;
  socket.open();
  socket.receive({ type: "hello", version: "dev" });
  socket.receive({ type: "session.ended" });
  sibling.postMessage({ kind: "started", id: "tab-2" }); // too late
  await settle();
  sibling.postMessage({ kind: "settled", id: "tab-2" });
  await settle();
  expect(client.getQueryData<Me | null>(sessionKeys.me)).toBeNull();
  connection.close();
  stopSiblings();
  stopSession();
  fetch.mockRestore();
});
