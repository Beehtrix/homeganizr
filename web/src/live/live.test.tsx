import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { vi } from "vitest";
import { currentLanguage } from "../i18n";
import { reportError } from "../lib/report-error";
import { reloadPage } from "../lib/reload";
import { emptyNow, entry, task } from "../test/tasks";
import { FakeWebSocket } from "../test/fakeWebSocket";
import { json, mockSession, notSignedIn, renderApp, sam, type Me } from "../test/server";
import { QueryClient } from "@tanstack/react-query";
import { readPendingLanguage } from "../session/pendingLanguage";
import { sessionCheckTimeout, sessionKeys } from "../session/queries";
import { handshakeTimeout, liveUrl, maxDelay, openLiveConnection, retryDelay, stableAfter } from "./connection";
import { isNewVersion, releaseOf } from "./version";

vi.mock("../lib/report-error", async (original) => ({
  ...(await original<typeof import("../lib/report-error")>()),
  reportError: vi.fn(),
}));
vi.mock("../lib/reload", () => ({ reloadPage: vi.fn() }));

let server: ReturnType<typeof mockSession>;
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  server.restore();
  window.localStorage.removeItem("homeganizr.pending-language");
  vi.mocked(reportError).mockClear();
  vi.mocked(reloadPage).mockClear();
});

const spanishSam: Me = { ...sam, version: 2, member: { ...sam.member, language: "es", time_format: "h24" } };
const meRequests = () => server.requests.filter((key) => key === "GET /api/v1/me").length;
const lastSocket = () => FakeWebSocket.all[FakeWebSocket.all.length - 1]!;
const hello = { type: "hello", version: "dev" } as const;

/** Advances the clock in steps until the next socket is made, and says how long that took. */
async function waitForNextSocket(limit = 2 * maxDelay) {
  const made = FakeWebSocket.all.length;
  let waited = 0;
  while (FakeWebSocket.all.length === made && waited < limit) {
    await act(() => vi.advanceTimersByTimeAsync(250));
    waited += 250;
  }
  return waited;
}

/** Signed-in app on House, its live socket open. */
async function openApp(extra: Parameters<typeof mockSession>[1] = {}) {
  server = mockSession(sam, extra);
  const view = renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
  const socket = lastSocket();
  act(() => socket.open());
  return { socket, ...view };
}

test("it opens one connection to the live endpoint on this origin, and only while a member is signed in", async () => {
  server = mockSession(null);
  renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "Welcome home" });
  expect(FakeWebSocket.all).toHaveLength(0);
});

test("the address is the page's own origin, with ws or wss", () => {
  expect(liveUrl({ protocol: "http:", host: "localhost:5173" })).toBe("ws://localhost:5173/api/v1/live");
  expect(liveUrl({ protocol: "https:", host: "home.example" })).toBe("wss://home.example/api/v1/live");
});

test("signing out closes the connection and none is opened again", async () => {
  const user = userEvent.setup();
  server = mockSession(sam, { "DELETE /api/v1/session": () => new Response(null, { status: 204 }) });
  renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
  act(() => FakeWebSocket.all[0]!.open());
  await user.click(screen.getAllByRole("button", { name: "Sign out" })[0]!);
  await screen.findByRole("heading", { level: 1, name: "Welcome home" });
  expect(FakeWebSocket.all[0]!.closedByApp).toBe(true);
  expect(FakeWebSocket.all).toHaveLength(1);
});

test("me.updated replaces the member, and the language follows without a reload", async () => {
  const { socket } = await openApp();
  expect(currentLanguage()).toBe("en");
  act(() => socket.receive({ type: "me.updated", me: spanishSam }));
  await waitFor(() => expect(currentLanguage()).toBe("es"));
  expect(screen.getByRole("heading", { level: 1 })).not.toHaveTextContent("House");
});

test("a choice of this device that the server has not confirmed wins over a message that says otherwise", async () => {
  const user = userEvent.setup();
  let confirm!: () => void;
  let saved = false; // once the save is answered, the account holds Spanish, and a read says so
  const { socket } = await openApp({
    "GET /api/v1/me": () => json(200, saved ? spanishSam : sam),
    "PATCH /api/v1/me": () =>
      new Promise<Response>((resolve) => (confirm = () => ((saved = true), resolve(json(200, spanishSam))))),
  });
  await user.click(screen.getByRole("radio", { name: "Español" }));
  await waitFor(() => expect(currentLanguage()).toBe("es"));
  act(() => socket.receive({ type: "me.updated", me: sam })); // another device's older state
  await act(async () => {});
  expect(currentLanguage()).toBe("es");
  confirm();
  await waitFor(() => expect(window.localStorage.getItem("homeganizr.pending-language")).toBeNull());
  expect(currentLanguage()).toBe("es");
  expect(server.requests.filter((key) => key === "PATCH /api/v1/me")).toHaveLength(1);
});

test("the message this device's own change causes changes nothing: one save, no flicker", async () => {
  const user = userEvent.setup();
  const { socket } = await openApp({ "PATCH /api/v1/me": () => json(200, spanishSam) });
  await user.click(screen.getByRole("radio", { name: "Español" }));
  act(() => socket.receive({ type: "me.updated", me: spanishSam }));
  await act(async () => {});
  expect(currentLanguage()).toBe("es");
  expect(server.requests.filter((key) => key === "PATCH /api/v1/me")).toHaveLength(1);
});

/** A server whose `me` answer can change: the browser's sign-in as other tabs left it. */
function changingMe(first: Me | null = sam) {
  const state: { me: Me | null; caches: string[] } = { me: first, caches: [] };
  const handler = (request: Request) => {
    state.caches.push(request.cache);
    return state.me ? json(200, state.me) : notSignedIn();
  };
  return { state, handler };
}

test("session.ended with the browser signed out shows sign-in, asking the server rather than the cache, and the connection does not come back", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const me = changingMe();
  const { socket } = await openApp({ "GET /api/v1/me": me.handler });
  me.state.me = null;
  act(() => socket.receive({ type: "session.ended" }));
  expect(await screen.findByRole("heading", { level: 1, name: "Welcome home" })).toBeInTheDocument();
  expect(me.state.caches.at(-1)).toBe("no-store");
  await act(() => vi.advanceTimersByTimeAsync(5 * maxDelay));
  expect(FakeWebSocket.all).toHaveLength(1);
  expect(socket.closedByApp).toBe(true);
});

test("session.ended while the browser holds a new session of the same member stays where it is and reconnects", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const me = changingMe();
  const { socket, client } = await openApp({
    "GET /api/v1/me": me.handler,
    "GET /api/v1/devices": () => json(200, []),
  });
  const refetchAll = vi.spyOn(client, "invalidateQueries");
  const before = meRequests();
  act(() => socket.receive({ type: "session.ended" }));
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(2));
  expect(meRequests()).toBe(before + 1);
  expect(screen.getByRole("heading", { level: 1, name: "House" })).toBeInTheDocument();
  expect(me.state.caches.at(-1)).toBe("no-store");
  act(() => lastSocket().open());
  act(() => lastSocket().receive(hello));
  expect(refetchAll).toHaveBeenCalledTimes(1); // the data is brought up to date, as after any reconnect
  await act(() => vi.advanceTimersByTimeAsync(5 * maxDelay));
  expect(FakeWebSocket.all).toHaveLength(2); // and it stays: no loop
  expect(screen.getByRole("heading", { level: 1, name: "House" })).toBeInTheDocument();
});

test("two session.ended messages in a row ask the server once", async () => {
  const me = changingMe();
  const { socket } = await openApp({ "GET /api/v1/me": me.handler });
  const before = meRequests();
  act(() => {
    socket.receive({ type: "session.ended" });
    socket.receive({ type: "session.ended" });
  });
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(2));
  expect(meRequests()).toBe(before + 1);
});

test("session.ended while the browser is signed in as somebody else shows sign-in", async () => {
  const me = changingMe();
  const { socket } = await openApp({ "GET /api/v1/me": me.handler });
  me.state.me = { ...sam, member: { ...sam.member, id: "someone-else", name: "Someone else" } };
  act(() => socket.receive({ type: "session.ended" }));
  expect(await screen.findByRole("heading", { level: 1, name: "Welcome home" })).toBeInTheDocument();
  expect(socket.closedByApp).toBe(true);
  expect(FakeWebSocket.all).toHaveLength(1);
});

test("session.ended in the window where Sign out was pressed shows sign-in at once, without asking", async () => {
  const user = userEvent.setup();
  const me = changingMe();
  let answer!: () => void;
  const { socket } = await openApp({
    "GET /api/v1/me": me.handler,
    "DELETE /api/v1/session": () =>
      new Promise<Response>((resolve) => (answer = () => resolve(new Response(null, { status: 204 })))),
  });
  const before = meRequests();
  await user.click(screen.getAllByRole("button", { name: "Sign out" })[0]!);
  act(() => socket.receive({ type: "session.ended" })); // the server's message beats the answer to the request
  expect(await screen.findByRole("heading", { level: 1, name: "Welcome home" })).toBeInTheDocument();
  expect(meRequests()).toBe(before);
  answer();
  expect(FakeWebSocket.all).toHaveLength(1);
});

test("session.ended when the check gets no answer leaves the window as it is and reconnects once", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { socket } = await openApp({ "GET /api/v1/me": () => json(200, sam) });
  server.restore();
  server = mockSession(sam, { "GET /api/v1/me": () => json(503, { code: "unavailable", message: "Try later." }) });
  act(() => socket.receive({ type: "session.ended" }));
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(2));
  await act(() => vi.advanceTimersByTimeAsync(5 * handshakeTimeout));
  expect(screen.getByRole("heading", { level: 1, name: "House" })).toBeInTheDocument();
});

test("a check that is never answered is given up after the timeout, and a later session.ended asks again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let silent = false;
  let checks = 0; // the checks, told from the ordinary reads by their cache mode
  const { socket } = await openApp({
    "GET /api/v1/me": (request) => {
      if (request.cache === "no-store") checks += 1;
      return silent ? new Promise<Response>(() => undefined) : json(200, sam);
    },
  });
  silent = true;
  act(() => socket.receive({ type: "session.ended" }));
  await waitFor(() => expect(checks).toBe(1));
  act(() => socket.receive({ type: "session.ended" })); // still waiting: nothing is asked twice
  expect(checks).toBe(1);
  await act(() => vi.advanceTimersByTimeAsync(sessionCheckTimeout));
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(2)); // no answer: left as it is, and reconnected
  expect(screen.getByRole("heading", { level: 1, name: "House" })).toBeInTheDocument();
  silent = false;
  act(() => lastSocket().open());
  act(() => lastSocket().receive({ type: "session.ended" }));
  await waitFor(() => expect(checks).toBe(2));
});

test("a check answered after the member signed out and somebody else signed in ends nothing", async () => {
  const user = userEvent.setup();
  const other: Me = { ...sam, member: { ...sam.member, id: "someone-else", name: "Olive" } };
  let held = false;
  let answer!: () => void;
  let signedInAs: Me | null = sam;
  const { socket } = await openApp({
    "GET /api/v1/me": () => {
      if (!held) return signedInAs ? json(200, signedInAs) : notSignedIn();
      held = false;
      return new Promise<Response>((resolve) => (answer = () => resolve(notSignedIn())));
    },
    "DELETE /api/v1/session": () => ((signedInAs = null), new Response(null, { status: 204 })),
    "POST /api/v1/session": () => ((signedInAs = other), json(200, other)),
  });
  held = true;
  act(() => socket.receive({ type: "session.ended" }));
  await waitFor(() => expect(answer).toBeDefined());
  await user.click(screen.getAllByRole("button", { name: "Sign out" })[0]!);
  await user.type(await screen.findByLabelText("Email"), "olive@example.com");
  await user.type(screen.getByLabelText("Password"), "correct horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  expect(await screen.findByRole("heading", { level: 1, name: "Now" })).toBeInTheDocument();
  const sockets = FakeWebSocket.all.length;
  answer(); // the old session's check says "signed out": not the new member's session
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 50)));
  expect(screen.getByRole("heading", { level: 1, name: "Now" })).toBeInTheDocument();
  expect(FakeWebSocket.all).toHaveLength(sockets);
  expect(lastSocket().closedByApp).toBe(false);
});

test("a check answered after the window is closed opens no connection", async () => {
  let answer!: () => void;
  let held = false;
  const { socket, unmount } = await openApp({
    "GET /api/v1/me": () => {
      if (!held) return json(200, sam);
      return new Promise<Response>((resolve) => (answer = () => resolve(json(200, sam))));
    },
  });
  held = true;
  act(() => socket.receive({ type: "session.ended" }));
  await waitFor(() => expect(answer).toBeDefined());
  unmount();
  answer();
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 50)));
  expect(FakeWebSocket.all).toHaveLength(1);
});

test("after a drop it reconnects with a growing delay, and refetches every query once it is back", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.spyOn(Math, "random").mockReturnValue(1); // each wait is the whole of its step
  const { socket, client } = await openApp();
  const refetchAll = vi.spyOn(client, "invalidateQueries");
  const before = meRequests();
  act(() => socket.drop());
  await act(() => vi.advanceTimersByTimeAsync(999));
  expect(FakeWebSocket.all).toHaveLength(1);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(FakeWebSocket.all).toHaveLength(2);
  expect(refetchAll).not.toHaveBeenCalled(); // not before it is back
  act(() => lastSocket().open());
  expect(refetchAll).not.toHaveBeenCalled(); // not before the server has said hello
  act(() => lastSocket().receive(hello));
  expect(refetchAll).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(meRequests()).toBeGreaterThan(before));
});

test("a server that accepts and drops, at any rhythm, gets growing waits, and refetches no more often than those waits", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.spyOn(Math, "random").mockReturnValue(1); // each wait is the whole of its step
  const { socket, client } = await openApp();
  act(() => socket.receive(hello));
  const invalidate = client.invalidateQueries.bind(client);
  const refetchedAt: number[] = [];
  vi.spyOn(client, "invalidateQueries").mockImplementation(
    (...args) => (refetchedAt.push(Date.now()), invalidate(...args)),
  );
  act(() => socket.drop());
  const waits: number[] = [];
  // Each one is accepted, says hello, and is dropped after a while that never reaches stableAfter.
  for (const stay of [50, 5_000, 9_000, 50, 29_000, 100]) {
    waits.push(await waitForNextSocket());
    act(() => lastSocket().open());
    act(() => lastSocket().receive(hello));
    await act(() => vi.advanceTimersByTimeAsync(stay));
    act(() => lastSocket().drop());
  }
  expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 30000]);
  // Each reconnect caught up once, at its hello, and never sooner after the last refetch than the wait before it.
  expect(refetchedAt).toHaveLength(6);
  refetchedAt.slice(1).forEach((at, i) => expect(at - refetchedAt[i]!).toBeGreaterThanOrEqual(waits[i + 1]!));
  // A real reconnect still catches up at once, and once it has stayed open 30s the waits start over.
  expect(await waitForNextSocket()).toBe(30000);
  act(() => lastSocket().open());
  act(() => lastSocket().receive(hello));
  expect(refetchedAt).toHaveLength(7);
  await act(() => vi.advanceTimersByTimeAsync(stableAfter));
  act(() => lastSocket().drop());
  expect(await waitForNextSocket()).toBe(1000);
});

test("a try that has not opened, or has opened without hello, within 10s is closed and counts as failed", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.spyOn(Math, "random").mockReturnValue(1);
  const { socket, client } = await openApp();
  act(() => socket.receive(hello));
  const invalidate = vi.spyOn(client, "invalidateQueries");
  act(() => socket.drop());
  expect(await waitForNextSocket()).toBe(1000);
  const silent = lastSocket(); // the handshake hangs
  let before = meRequests();
  await act(() => vi.advanceTimersByTimeAsync(handshakeTimeout - 1));
  expect(silent.closedByApp).toBe(false);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(silent.closedByApp).toBe(true);
  await waitFor(() => expect(meRequests()).toBe(before + 1)); // a failed try asks who is signed in
  expect(await waitForNextSocket()).toBe(2000); // and the waits grow
  const mute = lastSocket();
  act(() => mute.open()); // opened, but no valid hello comes
  act(() => mute.receive({ type: "hello" }));
  before = meRequests();
  await act(() => vi.advanceTimersByTimeAsync(handshakeTimeout));
  expect(mute.closedByApp).toBe(true);
  await waitFor(() => expect(meRequests()).toBe(before + 1));
  expect(invalidate).not.toHaveBeenCalled();
  expect(await waitForNextSocket()).toBe(4000);
  act(() => lastSocket().open());
  act(() => lastSocket().receive(hello)); // the first good one catches up, once
  expect(invalidate).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(handshakeTimeout));
  expect(FakeWebSocket.live).toEqual([lastSocket()]);
});

test("failed tries wait longer each time, up to a cap, and each failure asks who is signed in", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.spyOn(Math, "random").mockReturnValue(1);
  const { socket } = await openApp();
  act(() => socket.drop());
  const waits: number[] = [];
  for (let i = 0; i < 7; i++) {
    const made = FakeWebSocket.all.length;
    const meBefore = meRequests();
    let waited = 0;
    while (FakeWebSocket.all.length === made && waited < 2 * maxDelay) {
      await act(() => vi.advanceTimersByTimeAsync(250));
      waited += 250;
    }
    waits.push(waited);
    act(() => lastSocket().refuse());
    await waitFor(() => expect(meRequests()).toBe(meBefore + 1));
  }
  expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
});

test("a try that fails and finds the session gone shows sign-in and stops trying", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let signedIn = true;
  const { socket } = await openApp();
  server.restore();
  server = mockSession(null, { "GET /api/v1/me": () => (signedIn ? json(200, sam) : notSignedIn()) });
  signedIn = false;
  act(() => socket.drop());
  await act(() => vi.advanceTimersByTimeAsync(2000));
  act(() => lastSocket().refuse());
  expect(await screen.findByRole("heading", { level: 1, name: "Welcome home" })).toBeInTheDocument();
  const made = FakeWebSocket.all.length;
  await act(() => vi.advanceTimersByTimeAsync(5 * maxDelay));
  expect(FakeWebSocket.all).toHaveLength(made);
});

test.each([
  ["a message that is not in the contract", { type: "me.updated", me: { member: 1 } }],
  ["a type this build does not know", { type: "household.renamed", name: "x" }],
  ["something that is not JSON", "not json {"],
])("%s is ignored and reported, and never reaches the screen", async (_name, message) => {
  const { socket } = await openApp();
  act(() => socket.receive(message));
  await act(async () => {});
  expect(reportError).toHaveBeenCalledTimes(1);
  expect(vi.mocked(reportError).mock.calls[0]![1]).toBe("live message");
  expect(currentLanguage()).toBe("en");
  expect(screen.getByRole("heading", { level: 1, name: "House" })).toBeInTheDocument();
});

describe("the new version note", () => {
  async function helloWith(own: string, server: string) {
    vi.stubGlobal("__APP_VERSION__", own);
    const { socket } = await openApp();
    act(() => socket.receive({ type: "hello", version: server }));
    await act(async () => {});
  }

  test("is shown, politely and with a Refresh key, when both are releases and they differ", async () => {
    await helloWith("v1.0.0", "v1.1.0");
    expect(await screen.findByText("A new version is ready.")).toBeInTheDocument();
    expect(screen.getByText("A new version is ready.").closest("[role=status]")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /dismiss|close/i })).toBeNull();
  });

  test.each([
    ["the same release", "v1.0.0", "v1.0.0"],
    ["a development build", "dev", "v1.1.0"],
    ["a build between releases", "v1.0.0-3-gabc123", "v1.1.0"],
    ["a server without a release", "v1.0.0", "dev"],
    ["a dirty server build", "v1.0.0", "v1.1.0-dirty"],
  ])("is not shown for %s", async (_name, own, theirs) => {
    await helloWith(own, theirs);
    expect(screen.queryByText("A new version is ready.")).toBeNull();
  });

  test("pressing Refresh twice reloads once", async () => {
    const user = userEvent.setup();
    await helloWith("v1.0.0", "v1.1.0");
    const key = await screen.findByRole("button", { name: "Refresh" });
    await user.dblClick(key);
    await user.click(key);
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  test("it goes away on its own only by a reload: a new hello with the same version keeps it", async () => {
    await helloWith("v1.0.0", "v1.1.0");
    act(() => lastSocket().receive({ type: "hello", version: "v1.1.0" }));
    expect(screen.getByText("A new version is ready.")).toBeInTheDocument();
  });
});

test("the note, once shown, stays until a reload, whatever a later hello says", async () => {
  vi.stubGlobal("__APP_VERSION__", "v1.0.0");
  const { socket } = await openApp();
  act(() => socket.receive({ type: "hello", version: "v1.1.0" }));
  expect(await screen.findByText("A new version is ready.")).toBeInTheDocument();
  act(() => socket.receive({ type: "hello", version: "v1.0.0" })); // the server rolled back
  act(() => socket.receive({ type: "hello", version: "dev" }));
  expect(screen.getByText("A new version is ready.")).toBeInTheDocument();
  act(() => socket.drop());
  expect(screen.getByText("A new version is ready.")).toBeInTheDocument();
});

test("version rules", () => {
  expect(releaseOf("v0.1.0")).toBe("0.1.0");
  expect(releaseOf("0.1.0")).toBe("0.1.0");
  expect(releaseOf("dev")).toBeNull();
  expect(releaseOf("v0.1.0-2-gabc")).toBeNull();
  expect(isNewVersion("0.2.0", "v0.1.0")).toBe(true);
  expect(isNewVersion("v0.1.0", "0.1.0")).toBe(false);
  expect(isNewVersion(null, "v0.1.0")).toBe(false);
});

test("the wait grows, is jittered and is capped", () => {
  expect(retryDelay(0, () => 0)).toBe(500);
  expect(retryDelay(0, () => 1)).toBe(1000);
  expect(retryDelay(3, () => 1)).toBe(8000);
  expect(retryDelay(40, () => 1)).toBe(maxDelay);
  expect(retryDelay(40, () => 0)).toBe(maxDelay / 2);
});

describe("a connection stopped during its handshake", () => {
  test("closes its socket at once, hears nothing more of it, and the next connection does not wait for it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server = mockSession(sam);
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const refetch = vi.spyOn(queryClient, "refetchQueries");
    const first = openLiveConnection(queryClient, "ws://x/live");
    const old = lastSocket();
    first.close(); // the effect's cleanup, with the handshake still going
    expect(old.closedByApp).toBe(true);
    const second = openLiveConnection(queryClient, "ws://x/live"); // the remount
    expect(FakeWebSocket.all).toHaveLength(2);
    expect(FakeWebSocket.live).toEqual([lastSocket()]);
    // Whatever the old one would still do, nothing of it is heard.
    old.receive({ type: "session.ended" });
    old.open();
    old.drop();
    await act(() => vi.advanceTimersByTimeAsync(handshakeTimeout - 1)); // short of the second's own deadline
    expect(FakeWebSocket.all).toHaveLength(2); // no reconnect
    expect(queryClient.getQueryData(sessionKeys.me)).toBeUndefined(); // nothing delivered
    expect(invalidate).not.toHaveBeenCalled();
    expect(refetch).not.toHaveBeenCalled();
    second.close();
    expect(FakeWebSocket.live).toEqual([]);
  });

  test("signing out during a slow handshake, then signing in, leaves one live socket, the new one, without waiting for the old", async () => {
    const user = userEvent.setup();
    server = mockSession(sam, {
      "DELETE /api/v1/session": () => new Response(null, { status: 204 }),
      "POST /api/v1/session": () => json(200, sam),
    });
    renderApp("/house");
    await screen.findByRole("heading", { level: 1, name: "House" });
    await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
    const slow = lastSocket(); // still connecting, and it never will
    await user.click(screen.getAllByRole("button", { name: "Sign out" })[0]!);
    await screen.findByRole("heading", { level: 1, name: "Welcome home" });
    expect(slow.closedByApp).toBe(true);
    await user.type(screen.getByLabelText("Email"), "sam@example.com");
    await user.type(screen.getByLabelText("Password"), "correct horse");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    await waitFor(() => expect(FakeWebSocket.all).toHaveLength(2));
    expect(FakeWebSocket.live).toEqual([lastSocket()]);
  });
});

test("the first try that opens after a refused one still catches up", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  server = mockSession(sam);
  const { client } = renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
  const invalidate = vi.spyOn(client, "invalidateQueries");
  act(() => lastSocket().refuse()); // the handshake was refused: this socket never opened
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(FakeWebSocket.all).toHaveLength(2);
  act(() => lastSocket().open());
  act(() => lastSocket().receive(hello));
  expect(invalidate).toHaveBeenCalledTimes(1);
});

describe("the order in which the language reaches the screen", () => {
  const frenchSam: Me = { ...sam, version: 3, member: { ...sam.member, language: "fr", time_format: "h24" } };
  const patches = () => server.requests.filter((key) => key === "PATCH /api/v1/me").length;

  /** `GET /me` answers at once, until `hold()` says the next answer waits for `release()`. */
  function slowMe(answer: Me) {
    let held = false;
    let release: () => void = () => undefined;
    return {
      hold: () => (held = true),
      release: () => release(),
      handler: () =>
        held ? new Promise<Response>((resolve) => (release = () => resolve(json(200, answer)))) : json(200, sam),
    };
  }

  test("a reconnect's older answer does not undo a newer live message", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const me = slowMe(sam);
    const { socket } = await openApp({ "GET /api/v1/me": me.handler });
    act(() => socket.drop());
    await act(() => vi.advanceTimersByTimeAsync(2000));
    me.hold();
    const before = meRequests();
    act(() => lastSocket().open());
    act(() => lastSocket().receive(hello)); // everything is asked again; the answer for me is held
    await waitFor(() => expect(meRequests()).toBeGreaterThan(before));
    act(() => lastSocket().receive({ type: "me.updated", me: spanishSam }));
    await waitFor(() => expect(currentLanguage()).toBe("es"));
    me.release(); // the older, English answer comes late
    await act(async () => {});
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(currentLanguage()).toBe("es");
  });

  test("a choice of this device stays in force when a reconnect's answer still says the old language", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const { socket, client } = await openApp({ "PATCH /api/v1/me": () => new Promise<Response>(() => undefined) });
    await user.click(screen.getByRole("radio", { name: "Español" }));
    await waitFor(() => expect(currentLanguage()).toBe("es"));
    act(() => socket.drop());
    await act(() => vi.advanceTimersByTimeAsync(2000));
    const before = meRequests();
    act(() => lastSocket().open());
    act(() => lastSocket().receive(hello)); // the account still says English, as the save has not been answered
    await waitFor(() => expect(meRequests()).toBeGreaterThan(before));
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(currentLanguage()).toBe("es");
    expect(client.getQueryData<Me>(sessionKeys.me)?.member.language).toBe("es");
  });

  test.each([
    ["the save's answer comes first", true],
    ["the read's answer comes first", false],
  ])(
    "a confirmed save is not undone by a reconnect's read that started before the save was answered: %s",
    async (_name, saveFirst) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      let answerSave: () => void = () => undefined;
      let saved = false; // a read made once the save is answered finds Spanish
      const me = slowMe(sam); // the read finds English: it is made just before the save is written
      const { socket, client } = await openApp({
        "GET /api/v1/me": () => (saved ? json(200, spanishSam) : me.handler()),
        "PATCH /api/v1/me": () =>
          new Promise<Response>((resolve) => (answerSave = () => ((saved = true), resolve(json(200, spanishSam))))),
      });
      act(() => socket.receive({ type: "hello", version: "dev" }));
      await user.click(screen.getByRole("radio", { name: "Español" }));
      await waitFor(() => expect(currentLanguage()).toBe("es"));
      act(() => socket.drop()); // the save's live echo is missed while away
      await act(() => vi.advanceTimersByTimeAsync(2000));
      me.hold();
      const before = meRequests();
      act(() => lastSocket().open());
      act(() => lastSocket().receive({ type: "hello", version: "dev" }));
      await waitFor(() => expect(meRequests()).toBeGreaterThan(before));
      if (saveFirst) answerSave();
      else me.release();
      await act(() => vi.advanceTimersByTimeAsync(20));
      if (saveFirst) me.release();
      else answerSave();
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(client.getQueryData<Me>(sessionKeys.me)?.member.language).toBe("es");
      expect(currentLanguage()).toBe("es");
      expect(readPendingLanguage()).toBeNull();
    },
  );

  test("a confirmation by live message ends the pending choice even if the save's answer is lost", async () => {
    const user = userEvent.setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let lose: () => void = () => undefined;
    const { socket } = await openApp({
      "PATCH /api/v1/me": () =>
        new Promise<Response>((_resolve, reject) => (lose = () => reject(new TypeError("Failed to fetch")))),
    });
    await user.click(screen.getByRole("radio", { name: "Español" }));
    await waitFor(() => expect(currentLanguage()).toBe("es"));
    act(() => socket.receive({ type: "me.updated", me: spanishSam })); // the server's echo
    expect(window.localStorage.getItem("homeganizr.pending-language")).toBeNull();
    lose(); // the answer never arrives
    await act(async () => {});
    act(() => socket.receive({ type: "me.updated", me: frenchSam })); // another device
    await waitFor(() => expect(currentLanguage()).toBe("fr"));
    expect(patches()).toBe(1);
    error.mockRestore();
  });

  test("a save's answer that comes after a newer live message does not undo it", async () => {
    const user = userEvent.setup();
    let confirm!: () => void;
    let holds = sam;
    const { socket } = await openApp({
      "GET /api/v1/me": () => json(200, holds),
      "PATCH /api/v1/me": () => new Promise<Response>((resolve) => (confirm = () => resolve(json(200, spanishSam)))),
    });
    await user.click(screen.getByRole("radio", { name: "Español" }));
    act(() => socket.receive({ type: "me.updated", me: spanishSam }));
    holds = frenchSam;
    act(() => socket.receive({ type: "me.updated", me: frenchSam }));
    await waitFor(() => expect(currentLanguage()).toBe("fr"));
    confirm();
    await act(async () => {});
    await act(async () => {});
    expect(currentLanguage()).toBe("fr");
  });

  test.each([
    ["the save's answer comes first", true],
    ["the read's answer comes first", false],
  ])(
    "a save's answer and a reconnect's read of a newer change from another device end on what the account holds: %s",
    async (_name, saveFirst) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      let holds: Me = sam; // what the account holds
      let releaseRead: () => void = () => undefined;
      let holdReads = false;
      let answerSave: () => void = () => undefined;
      const { socket, client } = await openApp({
        "GET /api/v1/me": () => {
          if (!holdReads) return json(200, holds);
          holdReads = false; // only the reconnect's read is held
          const answer = holds;
          return new Promise<Response>((resolve) => (releaseRead = () => resolve(json(200, answer))));
        },
        "PATCH /api/v1/me": () =>
          new Promise<Response>((resolve) => (answerSave = () => resolve(json(200, spanishSam)))),
      });
      act(() => socket.receive(hello));
      await user.click(screen.getByRole("radio", { name: "Español" }));
      await waitFor(() => expect(currentLanguage()).toBe("es"));
      act(() => socket.drop()); // away: the save is written (Spanish), then another device chooses French; no echo is heard
      holds = frenchSam;
      await act(() => vi.advanceTimersByTimeAsync(2000));
      holdReads = true;
      const before = meRequests();
      act(() => lastSocket().open());
      act(() => lastSocket().receive(hello)); // the reconnect's read finds French, and is held
      await waitFor(() => expect(meRequests()).toBeGreaterThan(before));
      if (saveFirst) answerSave();
      else releaseRead();
      await act(() => vi.advanceTimersByTimeAsync(20));
      if (saveFirst) releaseRead();
      else answerSave();
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(client.getQueryData<Me>(sessionKeys.me)?.member.language).toBe("fr");
      expect(currentLanguage()).toBe("fr");
      expect(readPendingLanguage()).toBeNull();
    },
  );
});

test("me.updated refreshes an open preview and updates Now and House without saving the preference again", async () => {
  const timed = task(1, "Put out the bins", {
    time_of_day: "20:00",
    schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: "2026-12-02" } },
  });
  let sentence = "Once, on Wednesday 2 December 2026, at 8:00 PM.";
  const { socket, navigate } = await openApp({
    "GET /api/v1/now": () =>
      json(200, {
        ...emptyNow(),
        due_today: [entry(1, timed.title, { time_of_day: timed.time_of_day, schedule: timed.schedule })],
      }),
    [`GET /api/v1/tasks/${timed.id}`]: () => json(200, timed),
    "POST /api/v1/schedule/preview": () => json(200, { sentence, nextDates: [] }),
  });
  expect(screen.getByRole("radio", { name: /^12-hour/ })).toBeChecked();
  await act(async () => navigate(`/tasks/${timed.id}`));
  expect(await screen.findByText(sentence)).toBeVisible();
  const changed = { ...sam, version: 2, member: { ...sam.member, time_format: "h24", chosen_time_format: "h24" } };
  sentence = "Once, on Wednesday 2 December 2026, at 20:00.";
  act(() => socket.receive({ type: "me.updated", me: changed }));
  expect(await screen.findByText(sentence)).toBeVisible();
  expect(server.requests.filter((request) => request === "POST /api/v1/schedule/preview")).toHaveLength(2);
  await act(async () => navigate("/now"));
  expect(await screen.findByText("20:00")).toHaveAttribute("datetime", "20:00");
  await act(async () => navigate("/house"));
  expect(await screen.findByRole("radio", { name: /^24-hour/ })).toBeChecked();
  expect(server.requests).not.toContain("PATCH /api/v1/me");
});
