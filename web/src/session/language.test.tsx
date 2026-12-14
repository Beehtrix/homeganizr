import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { currentLanguage } from "../i18n";
import { FakeWebSocket } from "../test/fakeWebSocket";
import { memberKey } from "../lib/queryKeys";
import { json, mockSession, notSignedIn, renderApp, sam, type Me } from "../test/server";
import { task } from "../test/tasks";
import { readPendingLanguage, writePendingLanguage } from "./pendingLanguage";
import { sessionEpoch, sessionKeys } from "./queries";

let server: ReturnType<typeof mockSession>;
afterEach(() => {
  server.restore();
  window.localStorage.removeItem("homeganizr.pending-language");
});

const spanishSam: Me = { ...sam, version: 2, member: { ...sam.member, language: "es" } };
const patched = () => server.requests.filter((key) => key === "PATCH /api/v1/me").length;
const chooseSpanish = (user: ReturnType<typeof userEvent.setup>) =>
  user.click(screen.getByRole("radio", { name: "Español" }));

test("the save is sent with keepalive, so that closing or reloading the page does not cancel it", async () => {
  const user = userEvent.setup();
  const seen: boolean[] = [];
  server = mockSession(sam, {
    "PATCH /api/v1/me": (request) => {
      seen.push(request.keepalive);
      return json(200, spanishSam);
    },
  });
  renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await chooseSpanish(user);
  await waitFor(() => expect(seen).toEqual([true]));
});

test("a choice not yet confirmed is remembered as pending, and cleared when the server confirms", async () => {
  const user = userEvent.setup();
  let confirm!: () => void;
  server = mockSession(sam, {
    "PATCH /api/v1/me": () => new Promise<Response>((resolve) => (confirm = () => resolve(json(200, spanishSam)))),
  });
  renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await chooseSpanish(user);
  await waitFor(() => expect(readPendingLanguage()).toEqual({ member: sam.member.id, language: "es", after: 1 }));
  confirm();
  await waitFor(() => expect(readPendingLanguage()).toBeNull());
});

test("leaving the screen inside the app does not cancel the save", async () => {
  const user = userEvent.setup();
  let aborted = false;
  server = mockSession(sam, {
    "PATCH /api/v1/me": async (request) => {
      request.signal.addEventListener("abort", () => (aborted = true));
      await new Promise((resolve) => setTimeout(resolve, 30));
      return json(200, spanishSam);
    },
  });
  renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await chooseSpanish(user);
  await user.click(document.querySelector<HTMLElement>('a[href="/now"]')!);
  await waitFor(() => expect(readPendingLanguage()).toBeNull());
  expect(aborted).toBe(false);
});

test("confirming a language choice refreshes a timed preview even when the clock format stays the same", async () => {
  const user = userEvent.setup();
  const timed = task(1, "Put out the bins", {
    time_of_day: "20:00",
    schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: "2026-12-02" } },
  });
  const english = "Once, on Wednesday 2 December 2026, at 8:00 PM.";
  const french = "Une fois, le mercredi 2 décembre 2026 à 8:00 PM.";
  let saved: Me = { ...sam, version: 2, member: { ...sam.member, chosen_time_format: "h12" } };
  let confirm!: () => void;
  server = mockSession(saved, {
    "PATCH /api/v1/me": () =>
      new Promise<Response>(
        (resolve) =>
          (confirm = () => {
            saved = { ...saved, member: { ...saved.member, language: "fr" } };
            resolve(json(200, saved));
          }),
      ),
    [`GET /api/v1/tasks/${timed.id}`]: () => json(200, timed),
    "POST /api/v1/schedule/preview": () =>
      json(200, { sentence: saved.member.language === "fr" ? french : english, nextDates: [] }),
  });
  const { navigate } = renderApp("/house");
  await user.click(await screen.findByRole("radio", { name: "Français" }));
  await waitFor(() => expect(currentLanguage()).toBe("fr"));
  await act(async () => navigate(`/tasks/${timed.id}`));
  // Sentences follow the confirmed language: until the server confirms French, no preview is asked for.
  await screen.findByDisplayValue("Put out the bins");
  expect(screen.queryByText(english)).toBeNull();
  expect(server.bodies["POST /api/v1/schedule/preview"] ?? []).toEqual([]);
  confirm();
  expect(await screen.findByText(french)).toBeVisible();
  expect(screen.queryByText(english)).toBeNull();
});

test("on the next load a pending choice wins over the account's language, and is saved again", async () => {
  writePendingLanguage({ member: sam.member.id, language: "es" });
  server = mockSession(sam, { "PATCH /api/v1/me": () => json(200, spanishSam) });
  const { client } = renderApp("/house");
  await waitFor(() => expect(currentLanguage()).toBe("es"));
  await waitFor(() => expect(patched()).toBe(1));
  expect(server.bodies["PATCH /api/v1/me"]).toEqual([{ language: "es" }]);
  await waitFor(() => expect(readPendingLanguage()).toBeNull());
  expect(currentLanguage()).toBe("es");
  expect(client.getQueryData<Me>(sessionKeys.me)?.member.language).toBe("es");
});

test("with nothing pending the account's language is still the app's language", async () => {
  server = mockSession(spanishSam);
  renderApp("/house");
  await waitFor(() => expect(currentLanguage()).toBe("es"));
  expect(patched()).toBe(0);
});

test("a pending choice the account already has is just cleared", async () => {
  writePendingLanguage({ member: sam.member.id, language: "es" });
  server = mockSession(spanishSam);
  renderApp("/house");
  await waitFor(() => expect(readPendingLanguage()).toBeNull());
  expect(patched()).toBe(0);
});

test("a choice the server refuses is rolled back and no longer pending", async () => {
  const user = userEvent.setup();
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  server = mockSession(sam, { "PATCH /api/v1/me": () => json(500, { code: "unavailable", message: "Boom." }) });
  renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await chooseSpanish(user);
  await waitFor(() => expect(currentLanguage()).toBe("en"));
  expect(readPendingLanguage()).toBeNull();
  error.mockRestore();
});

test("a pending choice of another member is never applied, and is dropped", async () => {
  writePendingLanguage({ member: "someone-else", language: "es" });
  server = mockSession(sam);
  renderApp("/house");
  await waitFor(() => expect(readPendingLanguage()).toBeNull());
  expect(currentLanguage()).toBe("en");
  expect(patched()).toBe(0);
});

test("signing out clears a pending choice", async () => {
  const user = userEvent.setup();
  server = mockSession(sam, {
    "PATCH /api/v1/me": () => new Promise<Response>(() => undefined),
    "DELETE /api/v1/session": () => new Response(null, { status: 204 }),
  });
  renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await chooseSpanish(user);
  await waitFor(() => expect(readPendingLanguage()).not.toBeNull());
  await user.click(screen.getAllByRole("button", { name: /sign out|cerrar sesión/i })[0]);
  await waitFor(() => expect(readPendingLanguage()).toBeNull());
});

test("signing in as someone else clears a pending choice", async () => {
  const user = userEvent.setup();
  writePendingLanguage({ member: "someone-else", language: "es" });
  server = mockSession(null, { "POST /api/v1/session": () => json(200, sam) });
  renderApp("/signin");
  await user.type(await screen.findByLabelText("Email"), "sam@example.com");
  await user.type(screen.getByLabelText("Password"), "correct horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("heading", { level: 1, name: "Now" });
  expect(readPendingLanguage()).toBeNull();
  expect(currentLanguage()).toBe("en");
});

/** A save the server answers only when the test says so. */
function deferredSave(answer: Me) {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  return { release, handler: async () => (await held, json(200, answer)) };
}

test("a save answered after signing out does not bring the member back", async () => {
  const user = userEvent.setup();
  const save = deferredSave(spanishSam);
  server = mockSession(sam, {
    "PATCH /api/v1/me": save.handler,
    "DELETE /api/v1/session": () => new Response(null, { status: 204 }),
  });
  const { client } = renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await chooseSpanish(user);
  await user.click(screen.getAllByRole("button", { name: /sign out|cerrar sesión/i })[0]);
  await screen.findByRole("heading", { level: 1, name: "Te damos la bienvenida" });
  expect(client.getQueryData(sessionKeys.me)).toBeNull();
  save.release();
  await waitFor(() => expect(patched()).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(client.getQueryData(sessionKeys.me)).toBeNull();
});

test("a save answered after another member signed in leaves the new member as they are", async () => {
  const user = userEvent.setup();
  const save = deferredSave(spanishSam);
  const alex: Me = { ...sam, member: { ...sam.member, id: "alex-id", name: "Alex" } };
  server = mockSession(sam, {
    "PATCH /api/v1/me": save.handler,
    "DELETE /api/v1/session": () => new Response(null, { status: 204 }),
    "POST /api/v1/session": () => json(200, alex),
  });
  const { client } = renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await chooseSpanish(user);
  await user.click(screen.getAllByRole("button", { name: /sign out|cerrar sesión/i })[0]);
  await user.type(await screen.findByLabelText("Correo electrónico"), "alex@example.com");
  await user.type(screen.getByLabelText("Contraseña", { selector: "input" }), "correct horse");
  await user.click(screen.getByRole("button", { name: "Iniciar sesión" }));
  await waitFor(() => expect(client.getQueryData<Me>(sessionKeys.me)?.member.id).toBe("alex-id"));
  save.release();
  await waitFor(() => expect(patched()).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(client.getQueryData<Me>(sessionKeys.me)?.member.id).toBe("alex-id");
  expect(client.getQueryData<Me>(sessionKeys.me)?.member.language).toBe("en");
});

describe("a save's answer belongs to the session it was made in", () => {
  const alex: Me = { ...sam, member: { ...sam.member, id: "alex-id", name: "Alex" } };

  /** What the server says about the browser's sign-in: it ends with the session, and is back with the next sign-in. */
  let signedOut = false;
  const meNow = () => (signedOut ? notSignedIn() : json(200, sam));
  beforeEach(() => (signedOut = false));

  /** House open with its live socket; the member chooses Spanish, then the server ends the session and they sign in again. */
  async function chooseThenSignInAgain(user: ReturnType<typeof userEvent.setup>) {
    const view = renderApp("/house");
    await screen.findByRole("heading", { level: 1, name: "House" });
    await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
    act(() => FakeWebSocket.all[0]!.open());
    await chooseSpanish(user);
    signedOut = true;
    act(() => FakeWebSocket.all[0]!.receive({ type: "session.ended" }));
    await screen.findByRole("heading", { level: 1, name: "Te damos la bienvenida" });
    await user.type(await screen.findByLabelText("Correo electrónico"), "x@example.com");
    await user.type(screen.getByLabelText("Contraseña", { selector: "input" }), "correct horse");
    signedOut = false;
    await user.click(screen.getByRole("button", { name: "Iniciar sesión" }));
    await screen.findByRole("heading", { level: 1, name: "House" });
    return view;
  }

  test("a refusal that comes after another member signed in leaves that member, and their own pending choice, alone", async () => {
    const user = userEvent.setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let refuse: () => void = () => undefined;
    let saves = 0;
    server = mockSession(sam, {
      "GET /api/v1/me": meNow,
      "PATCH /api/v1/me": () =>
        ++saves === 1
          ? new Promise<Response>(
              (resolve) => (refuse = () => resolve(json(500, { code: "unavailable", message: "Boom." }))),
            )
          : new Promise<Response>(() => undefined),
      "POST /api/v1/session": () => json(200, alex),
    });
    const { client } = await chooseThenSignInAgain(user);
    await user.click(screen.getByRole("radio", { name: "Français" }));
    await waitFor(() => expect(readPendingLanguage()).toEqual({ member: "alex-id", language: "fr", after: 1 }));
    await act(async () => refuse());
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(client.getQueryData<Me>(sessionKeys.me)?.member).toMatchObject({ id: "alex-id", language: "fr" });
    expect(readPendingLanguage()).toEqual({ member: "alex-id", language: "fr", after: 1 });
    error.mockRestore();
  });

  test("a success that comes after the same member signed in again does not change the new session", async () => {
    const user = userEvent.setup();
    let confirm: () => void = () => undefined;
    server = mockSession(sam, {
      "GET /api/v1/me": meNow,
      "PATCH /api/v1/me": () => new Promise<Response>((resolve) => (confirm = () => resolve(json(200, spanishSam)))),
      "POST /api/v1/session": () => json(200, sam),
    });
    const { client } = await chooseThenSignInAgain(user);
    await act(async () => confirm());
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(client.getQueryData<Me>(sessionKeys.me)).toEqual(sam);
    expect(readPendingLanguage()).toBeNull();
    expect(currentLanguage()).toBe("en");
  });

  test("a 'not signed in' answer to the old session's save, after another member signed in, does not end the new session", async () => {
    const user = userEvent.setup();
    let answer: () => void = () => undefined;
    server = mockSession(sam, {
      "GET /api/v1/me": meNow,
      "PATCH /api/v1/me": () => new Promise<Response>((resolve) => (answer = () => resolve(notSignedIn()))),
      "POST /api/v1/session": () => json(200, alex),
    });
    const { client } = await chooseThenSignInAgain(user);
    expect(client.getQueryData<Me>(sessionKeys.me)?.member.id).toBe("alex-id");
    await act(async () => answer());
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(client.getQueryData<Me>(sessionKeys.me)?.member.id).toBe("alex-id");
    expect(screen.getByRole("heading", { level: 1, name: "House" })).toBeInTheDocument();
  });
});

describe("a snapshot of another member is never merged into this one", () => {
  const alex: Me = { ...sam, member: { ...sam.member, id: "alex-id", name: "Alex" } };

  test("a save's answer about another member (the cookie changed hands in another tab) is ignored", async () => {
    const user = userEvent.setup();
    server = mockSession(sam, {
      "PATCH /api/v1/me": () => json(200, { ...alex, member: { ...alex.member, language: "es" } }),
    });
    const { client } = renderApp("/house");
    await screen.findByRole("heading", { level: 1, name: "House" });
    await chooseSpanish(user);
    await waitFor(() => expect(patched()).toBe(1));
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(client.getQueryData<Me>(sessionKeys.me)?.member.id).toBe(sam.member.id);
  });

  test("a read that finds another member starts a new session: the previous member's data and pending choice go", async () => {
    let who = sam;
    server = mockSession(sam, { "GET /api/v1/me": () => json(200, who) });
    const { client } = renderApp("/house");
    await screen.findByRole("heading", { level: 1, name: "House" });
    const tasks = memberKey("any", "tasks");
    client.setQueryData(tasks, ["Sam's"]);
    writePendingLanguage({ member: sam.member.id, language: "fr" });
    const before = sessionEpoch(client);
    who = alex; // another tab signed in as Alex; this tab's live connection was away and heard nothing
    await act(() => client.refetchQueries({ queryKey: sessionKeys.me }));
    expect(client.getQueryData<Me>(sessionKeys.me)).toEqual(alex);
    expect(client.getQueryData(tasks)).toBeUndefined();
    expect(readPendingLanguage()).toBeNull();
    expect(sessionEpoch(client)).toBeGreaterThan(before);
  });
});
