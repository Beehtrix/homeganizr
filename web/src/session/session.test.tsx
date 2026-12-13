import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { i18n } from "../i18n";
import { json, mockSession, notSignedIn, renderApp, sam } from "../test/server";
import { memberKey } from "../lib/queryKeys";
import { FakeWebSocket } from "../test/fakeWebSocket";
import { sessionKeys, signOutTimeout } from "./queries";

const tasksKey = memberKey("any", "tasks");

let server: ReturnType<typeof mockSession>;
afterEach(() => server.restore());

const signInAnswer = { "POST /api/v1/session": () => json(200, sam) };

test("not signed in: a member-only screen shows sign-in, and signing in brings the person back to it", async () => {
  const user = userEvent.setup();
  server = mockSession(null, signInAnswer);
  renderApp("/tasks?room=garage");
  expect(await screen.findByRole("heading", { level: 1, name: "Welcome home" })).toBeInTheDocument();
  await user.type(screen.getByLabelText("Email"), "sam@example.com");
  await user.type(screen.getByLabelText("Password"), "correct horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  expect(await screen.findByRole("heading", { level: 1, name: "All tasks" })).toBeInTheDocument();
});

test("signing in from the sign-in screen itself lands on Now", async () => {
  const user = userEvent.setup();
  server = mockSession(null, signInAnswer);
  renderApp("/signin");
  await user.type(await screen.findByLabelText("Email"), "sam@example.com");
  await user.type(screen.getByLabelText("Password"), "correct horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  expect(await screen.findByRole("heading", { level: 1, name: "Now" })).toBeInTheDocument();
});

test("the component sheet is behind sign-in too", async () => {
  server = mockSession(null);
  renderApp("/components");
  expect(await screen.findByRole("heading", { level: 1, name: "Welcome home" })).toBeInTheDocument();
});

test("the rail shows the signed-in member's name and colour marker", async () => {
  server = mockSession(sam);
  renderApp("/now");
  expect(await screen.findByText("Signed in as Sam")).toBeInTheDocument();
  const marker = screen.getByText("S");
  expect(marker).toHaveAttribute("data-colour", "yellow");
  expect(screen.getAllByText("Sam").length).toBeGreaterThan(0);
});

test("Sign out in the rail ends the session, shows sign-in and forgets the member's data", async () => {
  const user = userEvent.setup();
  server = mockSession(sam, { "DELETE /api/v1/session": () => new Response(null, { status: 204 }) });
  const { client } = renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  client.setQueryData(tasksKey, ["private"]);
  const rail = screen.getByRole("banner");
  await user.click(await (async () => rail.querySelector("button") as HTMLElement)());
  expect(await screen.findByRole("heading", { level: 1, name: "Welcome home" })).toBeInTheDocument();
  expect(server.requests).toContain("DELETE /api/v1/session");
  expect(client.getQueryData(tasksKey)).toBeUndefined();
  expect(client.getQueryData(sessionKeys.me)).toBeNull();
});

test("Sign out on the House screen works too, and signing in again does not return to House", async () => {
  const user = userEvent.setup();
  server = mockSession(sam, { "DELETE /api/v1/session": () => new Response(null, { status: 204 }), ...signInAnswer });
  renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  const foot = screen.getByText(/Signed in as/, { selector: "span:not(.sr-only)" });
  await user.click(foot.parentElement!.querySelector("button")!);
  await screen.findByRole("heading", { level: 1, name: "Welcome home" });
  await user.type(screen.getByLabelText("Email"), "sam@example.com");
  await user.type(screen.getByLabelText("Password"), "correct horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  expect(await screen.findByRole("heading", { level: 1, name: "Now" })).toBeInTheDocument();
});

test.each([
  ["before", true],
  ["after", false],
])(
  "signing out, with the server's session.ended arriving %s the answer, does not send the next sign-in back to House",
  async (_when, endedFirst) => {
    const user = userEvent.setup();
    let answer: () => void = () => undefined;
    server = mockSession(sam, {
      "DELETE /api/v1/session": () =>
        new Promise<Response>((resolve) => (answer = () => resolve(new Response(null, { status: 204 })))),
      ...signInAnswer,
    });
    renderApp("/house");
    await screen.findByRole("heading", { level: 1, name: "House" });
    await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    await user.click(screen.getAllByRole("button", { name: "Sign out" })[0]!);
    await waitFor(() => expect(server.requests).toContain("DELETE /api/v1/session"));
    if (endedFirst) act(() => socket.receive({ type: "session.ended" }));
    else act(() => answer());
    await screen.findByRole("heading", { level: 1, name: "Welcome home" });
    if (endedFirst) act(() => answer());
    else act(() => socket.receive({ type: "session.ended" }));
    await act(async () => {});
    await user.type(screen.getByLabelText("Email"), "sam@example.com");
    await user.type(screen.getByLabelText("Password"), "correct horse");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Now" })).toBeInTheDocument();
  },
);

test("a sign-out that fails leaves no memory that the person signed out on purpose", async () => {
  const user = userEvent.setup();
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  server = mockSession(sam, { "DELETE /api/v1/session": () => json(500, { code: "unavailable", message: "Boom." }) });
  const { client } = renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await user.click(screen.getAllByRole("button", { name: "Sign out" })[0]!);
  await screen.findByText("We couldn't sign you out, so you're still signed in. Try again in a moment.");
  expect(client.getQueryData(sessionKeys.signedOut)).toBeUndefined();
  error.mockRestore();
});

test("a request answered 'not signed in' mid-session returns the person to sign-in without reporting an error", async () => {
  const user = userEvent.setup();
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  server = mockSession(sam, { "PATCH /api/v1/me": notSignedIn });
  const { client } = renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await user.click(screen.getByRole("radio", { name: "Español" }));
  // the heading is in whichever of the two languages the catalogues have it in; either way it is the sign-in screen
  const welcome = [i18n.t("screens.signIn.welcome", { lng: "en" }), i18n.t("screens.signIn.welcome", { lng: "es" })];
  expect(await screen.findByRole("heading", { level: 1, name: (name) => welcome.includes(name) })).toBeInTheDocument();
  // the report, if there were one, would come when the failed save settles: wait for that, then look
  await waitFor(() =>
    expect(
      client
        .getMutationCache()
        .getAll()
        .every((mutation) => mutation.state.status !== "pending"),
    ).toBe(true),
  );
  expect(
    client
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state.status),
  ).toEqual(["error"]);
  expect(server.requests).toContain("PATCH /api/v1/me");
  expect(error).not.toHaveBeenCalled();
  error.mockRestore();
});

test("an older question about who is signed in, answered 'not signed in' after a sign-in, does not undo it", async () => {
  const user = userEvent.setup();
  let asked = 0;
  let late!: (answer: Response) => void;
  server = mockSession(null, {
    // the first question is the page loading; the second, a refetch (the tab regaining focus), is still on its way when the person signs in
    "GET /api/v1/me": () => (++asked === 1 ? notSignedIn() : new Promise<Response>((resolve) => (late = resolve))),
    ...signInAnswer,
  });
  const { client } = renderApp("/signin");
  await screen.findByLabelText("Email");
  void client.refetchQueries({ queryKey: sessionKeys.me });
  await waitFor(() => expect(asked).toBe(2));
  await user.type(screen.getByLabelText("Email"), "sam@example.com");
  await user.type(screen.getByLabelText("Password"), "correct horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  expect(await screen.findByRole("heading", { level: 1, name: "Now" })).toBeInTheDocument();
  await act(async () => {
    late(notSignedIn());
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(screen.getByRole("heading", { level: 1, name: "Now" })).toBeInTheDocument();
  expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
});

test("signing in clears what a previous member left in the cache, and keeps what is public", async () => {
  const user = userEvent.setup();
  server = mockSession(null, signInAnswer);
  const { client } = renderApp("/signin");
  await screen.findByLabelText("Email");
  await waitFor(() => expect(client.getQueryData(sessionKeys.householdCreation)).toEqual({ open: true }));
  client.setQueryData(tasksKey, ["the previous member's"]);
  await user.type(screen.getByLabelText("Email"), "sam@example.com");
  await user.type(screen.getByLabelText("Password"), "correct horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("heading", { level: 1, name: "Now" });
  expect(client.getQueryData(tasksKey)).toBeUndefined();
  expect(client.getQueryData(sessionKeys.householdCreation)).toEqual({ open: true });
  expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
});

test("confirming a household clears what a previous member left in the cache too", async () => {
  const user = userEvent.setup();
  server = mockSession(null, { "POST /api/v1/household-confirmations/confirm": () => json(201, sam) });
  const { client } = renderApp("/confirm#token=email-token");
  const password = await screen.findByLabelText("Password");
  client.setQueryData(tasksKey, ["the previous member's"]);
  await user.type(password, "correct horse");
  await user.click(screen.getByRole("button", { name: "Confirm email" }));
  await screen.findByRole("heading", { level: 1, name: "Now" });
  expect(client.getQueryData(tasksKey)).toBeUndefined();
  expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
});

test("the memory that the person signed out on purpose is not collected while they stay on the sign-in screen", async () => {
  const user = userEvent.setup();
  server = mockSession(sam, { "DELETE /api/v1/session": () => new Response(null, { status: 204 }) });
  const { client } = renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await user.click(screen.getAllByRole("button", { name: "Sign out" })[0]);
  await screen.findByRole("heading", { level: 1, name: "Welcome home" });
  const flag = client.getQueryCache().find({ queryKey: sessionKeys.signedOut });
  expect(flag?.state.data).toBe(true);
  expect(flag?.gcTime).toBe(Infinity);
});

test("a sign-out that fails says so, the person stays signed in, and trying again works", async () => {
  const user = userEvent.setup();
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  let tries = 0;
  server = mockSession(sam, {
    "DELETE /api/v1/session": () =>
      ++tries === 1 ? json(500, { code: "unavailable", message: "Boom." }) : new Response(null, { status: 204 }),
  });
  renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  const key = screen.getAllByRole("button", { name: "Sign out" })[0];
  await user.click(key);
  const note = await screen.findByText("We couldn't sign you out, so you're still signed in. Try again in a moment.");
  expect(note.closest('[role="status"]')).not.toBeNull();
  expect(screen.getByRole("heading", { level: 1, name: "House" })).toBeInTheDocument();
  expect(key).toBeEnabled();
  expect(error).toHaveBeenCalled();
  await user.click(key);
  expect(await screen.findByRole("heading", { level: 1, name: "Welcome home" })).toBeInTheDocument();
  error.mockRestore();
});

describe("where signing in leads", () => {
  test.each([
    ["a path inside the app", "/tasks", "All tasks"],
    ["another site's address", "https://evil.example/tasks", "Now"],
    ["a protocol-relative address", "//evil.example", "Now"],
    ["a relative address", "tasks", "Now"],
    ["something that is not text", 42, "Now"],
  ])("a member who is signed in already is sent to %s", async (_label, from, heading) => {
    server = mockSession(sam);
    renderApp({ pathname: "/signin", state: { from } });
    expect(await screen.findByRole("heading", { level: 1, name: heading })).toBeInTheDocument();
  });
});

test("if the server cannot say who is signed in, the app says so and offers to try again", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  server = mockSession(sam, { "GET /api/v1/me": () => json(500, { code: "unavailable", message: "Boom." }) });
  renderApp("/now");
  expect(await screen.findByText("Could not reach the server to check who is signed in.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  error.mockRestore();
});

describe("a new session waits for this window's sign-out to settle", () => {
  /** House with its live socket; Sign out is pressed and its request held; the server's session.ended shows the sign-in screen. */
  async function signOutHeld(extra: Parameters<typeof mockSession>[1], order: string[]) {
    let answer: () => void = () => undefined;
    server = mockSession(sam, {
      "DELETE /api/v1/session": () =>
        new Promise<Response>(
          (resolve) => (answer = () => (order.push("sign-out answered"), resolve(new Response(null, { status: 204 })))),
        ),
      ...extra,
    });
    const user = userEvent.setup();
    const view = renderApp("/house");
    await screen.findByRole("heading", { level: 1, name: "House" });
    await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
    act(() => FakeWebSocket.all[0]!.open());
    await user.click(screen.getAllByRole("button", { name: "Sign out" })[0]!);
    await waitFor(() => expect(server.requests).toContain("DELETE /api/v1/session"));
    act(() => FakeWebSocket.all[0]!.receive({ type: "session.ended" }));
    await screen.findByRole("heading", { level: 1, name: "Welcome home" });
    return { user, answer: () => answer(), ...view };
  }

  test("signing in: the request goes out once the sign-out is answered, and that late answer does not end the new session", async () => {
    const order: string[] = [];
    const { user, answer, client } = await signOutHeld(
      { "POST /api/v1/session": () => (order.push("sign-in sent"), json(200, sam)) },
      order,
    );
    await user.type(screen.getByLabelText("Email"), "sam@example.com");
    await user.type(screen.getByLabelText("Password"), "correct horse");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(order).toEqual([]);
    act(() => answer());
    expect(await screen.findByRole("heading", { level: 1, name: "Now" })).toBeInTheDocument();
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(order).toEqual(["sign-out answered", "sign-in sent"]);
    expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
    expect(screen.getByRole("heading", { level: 1, name: "Now" })).toBeInTheDocument();
  });

  test("confirming a household waits for sign-out too", async () => {
    const order: string[] = [];
    const { user, answer, client, navigate } = await signOutHeld(
      { "POST /api/v1/household-confirmations/confirm": () => (order.push("confirmation sent"), json(201, sam)) },
      order,
    );
    await act(() => navigate("/confirm#token=email-token"));
    await user.type(await screen.findByLabelText("Password"), "correct horse");
    await user.click(screen.getByRole("button", { name: "Confirm email" }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(order).toEqual([]);
    act(() => answer());
    expect(await screen.findByRole("heading", { level: 1, name: "Now" })).toBeInTheDocument();
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(order).toEqual(["sign-out answered", "confirmation sent"]);
    expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
  });

  test("both forms: while a sign-in waits, a household confirmation is not sent, nor a second sign-in from a new visit to the form", async () => {
    const order: string[] = [];
    const { user, answer, navigate } = await signOutHeld(
      {
        "POST /api/v1/session": () => (order.push("sign-in sent"), json(200, sam)),
        "POST /api/v1/household-confirmations/confirm": () => (order.push("confirmation sent"), json(201, sam)),
      },
      order,
    );
    const signIn = async () => {
      await user.type(await screen.findByLabelText("Email"), "sam@example.com");
      await user.type(screen.getByLabelText("Password"), "correct horse");
      await user.click(screen.getByRole("button", { name: "Sign in" }));
    };
    await signIn();
    await act(() => navigate("/confirm#token=email-token"));
    await user.type(await screen.findByLabelText("Password"), "correct horse");
    await user.click(screen.getByRole("button", { name: "Confirm email" }));
    await act(() => navigate("/signin"));
    await signIn();
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(order).toEqual([]);
    act(() => answer());
    expect(await screen.findByRole("heading", { level: 1, name: "Now" })).toBeInTheDocument();
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(order).toEqual(["sign-out answered", "sign-in sent"]);
  });
});

describe("a sign-out with no answer is given up after a while", () => {
  afterEach(() => vi.useRealTimers());

  test("once the session has ended, signing in goes ahead when the sign-out is given up", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const sent: string[] = [];
    server = mockSession(sam, {
      "DELETE /api/v1/session": () => new Promise<Response>(() => undefined), // the answer never comes
      "POST /api/v1/session": () => (sent.push("sign-in"), json(200, sam)),
    });
    renderApp("/house");
    await screen.findByRole("heading", { level: 1, name: "House" });
    await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
    act(() => FakeWebSocket.all[0]!.open());
    await user.click(screen.getAllByRole("button", { name: "Sign out" })[0]!);
    await waitFor(() => expect(server.requests).toContain("DELETE /api/v1/session"));
    act(() => FakeWebSocket.all[0]!.receive({ type: "session.ended" }));
    await user.type(await screen.findByLabelText("Email"), "sam@example.com");
    await user.type(screen.getByLabelText("Password"), "correct horse");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(sent).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(signOutTimeout));
    expect(await screen.findByRole("heading", { level: 1, name: "Now" })).toBeInTheDocument();
    expect(sent).toEqual(["sign-in"]);
    expect(
      screen.queryByText("We couldn't sign you out, so you're still signed in. Try again in a moment."),
    ).toBeNull();
  });

  test("while the person is still signed in, a sign-out given up counts as failed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    server = mockSession(sam, { "DELETE /api/v1/session": () => new Promise<Response>(() => undefined) });
    const { client } = renderApp("/house");
    await screen.findByRole("heading", { level: 1, name: "House" });
    await user.click(screen.getAllByRole("button", { name: "Sign out" })[0]!);
    await act(() => vi.advanceTimersByTimeAsync(signOutTimeout));
    expect(
      await screen.findByText("We couldn't sign you out, so you're still signed in. Try again in a moment."),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "House" })).toBeInTheDocument();
    expect(client.getQueryData(sessionKeys.signedOut)).toBeUndefined();
    error.mockRestore();
  });
});
