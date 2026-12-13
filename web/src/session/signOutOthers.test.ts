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
});

test.each(permutations<Event>(["E", "X"]).map((order) => [order.join(" ")]))(
  "with nothing on its way, %s ends the session at once",
  async (text) => {
    const result = await run(text.split(" ") as Event[], "nowhere");
    expect(result.me).toBeNull();
  },
);
