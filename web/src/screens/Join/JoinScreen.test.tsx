import { StrictMode } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter } from "react-router";
import { App } from "../../App";
import { setLanguage } from "../../i18n";
import { createQueryClient } from "../../lib/query-client";
import { sessionKeys } from "../../session/queries";
import { json, mockSession, renderApp, sam } from "../../test/server";

const endpoint = "POST /api/v1/invite-acceptances";
const link = "/join#token=invite-token";
const password = " correct horse ";
const unusable = {
  code: "invite_link_unusable",
  message: "This link can't be used. Ask the person who invited you to send it again.",
};
const join = () => screen.getByRole("button", { name: "Join" });
const kim = {
  ...sam,
  member: {
    ...sam.member,
    id: "0198a000-0000-7000-8000-000000000031",
    name: "Kim",
    email: "kim@example.com",
    owner: false,
  },
};
let server: ReturnType<typeof mockSession>;

afterEach(() => {
  server.restore();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

test("the token is taken off the address, held in memory, and sent only in the body; success opens Now", async () => {
  const user = userEvent.setup();
  let requestUrl: string | undefined;
  server = mockSession(null, {
    [endpoint]: (request) => {
      requestUrl = request.url;
      return json(201, kim);
    },
  });
  window.history.pushState(null, "", link);
  const historyLength = window.history.length;
  const client = createQueryClient();
  render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </QueryClientProvider>
    </StrictMode>,
  );
  expect(await screen.findByRole("heading", { name: "Join your household" })).toHaveFocus();
  expect(document.title).toContain("Join your household");
  expect(window.location.hash).toBe("");
  expect(window.history.length).toBe(historyLength);
  expect(server.requests).not.toContain(endpoint);
  const field = screen.getByLabelText("Password");
  expect(field).toHaveAccessibleDescription("Use 10 to 256 characters. Spaces and words are fine.");
  await user.type(field, password);
  await user.keyboard("{Enter}");
  await screen.findByRole("heading", { name: "Now" });
  expect(requestUrl).toBe(`${window.location.origin}/api/v1/invite-acceptances`);
  expect(server.bodies[endpoint]).toEqual([{ token: "invite-token", password }]);
  expect(client.getQueryData(sessionKeys.me)).toEqual(kim);
  expect(JSON.stringify(window.history.state)).not.toContain("invite-token");
  expect(
    JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map(({ state }) => state.data),
    ),
  ).not.toContain("invite-token");
  for (const storage of [localStorage, sessionStorage]) {
    expect(JSON.stringify(storage)).not.toContain("invite-token");
    expect(JSON.stringify(storage)).not.toContain(password);
  }
});

test("the device's language is sent, so that it becomes the member's language", async () => {
  const user = userEvent.setup();
  await setLanguage("fr");
  let language: string | null = null;
  server = mockSession(null, {
    [endpoint]: (request) => {
      language = request.headers.get("Accept-Language");
      return json(201, kim);
    },
  });
  renderApp(link);
  await user.type(await screen.findByLabelText("Mot de passe"), password);
  await user.click(screen.getByRole("button", { name: "Rejoindre" }));
  await waitFor(() => expect(language).toBe("fr"));
  await setLanguage("en");
});

test("a short password is told so without a request; a refused one by the server's words", async () => {
  const user = userEvent.setup();
  server = mockSession(null, {
    [endpoint]: () => json(422, { code: "password_too_short", message: "Server words about length." }),
  });
  renderApp(link);
  const field = await screen.findByLabelText("Password");
  await user.type(field, "short");
  await user.click(join());
  expect(await screen.findByText("That password is a bit short. Use at least 10 characters.")).toBeInTheDocument();
  expect(field).toHaveFocus();
  expect(field).toHaveAttribute("aria-invalid", "true");
  expect(server.requests).not.toContain(endpoint);
  await user.clear(field);
  await user.type(field, "long enough password");
  await user.click(join());
  expect(await screen.findByText("Server words about length.")).toBeInTheDocument();
  expect(field).toHaveFocus();
  expect(field).toHaveAttribute("aria-invalid", "true");
});

test("a password over 256 characters stays to edit and is marked", async () => {
  const user = userEvent.setup();
  server = mockSession(null, { [endpoint]: () => json(201, kim) });
  renderApp(link);
  const field = await screen.findByLabelText("Password");
  await user.type(field, "😀".repeat(257));
  await user.click(join());
  expect(field).toHaveAttribute("aria-invalid", "true");
  expect(field).toHaveAccessibleDescription(expect.stringContaining("Use at most 256 characters."));
  expect(server.requests).not.toContain(endpoint);
});

test("one press, one request: a double click and Enter twice send one", async () => {
  const user = userEvent.setup();
  let answer!: (response: Response) => void;
  const first = new Promise<Response>((resolve) => (answer = resolve));
  server = mockSession(null, { [endpoint]: () => first });
  renderApp(link);
  await user.type(await screen.findByLabelText("Password"), password);
  const button = join();
  act(() => {
    button.click();
    button.click();
  });
  await user.keyboard("{Enter}{Enter}");
  await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "true"));
  expect(server.requests.filter((request) => request === endpoint)).toHaveLength(1);
  answer(json(201, kim));
  await screen.findByRole("heading", { name: "Now" });
  expect(server.requests.filter((request) => request === endpoint)).toHaveLength(1);
});

test.each(["missing", "unusable"])("a %s link shows the one plain screen, with a way to sign in", async (kind) => {
  const user = userEvent.setup();
  server = mockSession(null, { [endpoint]: () => json(410, unusable) });
  const { client } = renderApp(kind === "missing" ? "/join" : link);
  if (kind === "unusable") {
    await user.type(await screen.findByLabelText("Password"), password);
    await user.click(join());
  }
  expect(await screen.findByRole("heading", { name: "This link can’t be used" })).toHaveFocus();
  expect(screen.getByText("Ask the person who invited you to send it again.")).toBeVisible();
  expect(document.title).toContain("This link can’t be used");
  expect(client.getQueryData(sessionKeys.me)).toBeNull();
  expect(server.requests.filter((request) => request === endpoint)).toHaveLength(kind === "missing" ? 0 : 1);
  await user.click(screen.getByRole("link", { name: "Sign in" }));
  expect(await screen.findByRole("heading", { name: "Welcome home" })).toBeInTheDocument();
});

test("a browser already signed in is not joined: the link stays usable and the person can open that account", async () => {
  const user = userEvent.setup();
  const message = "You're already signed in. Sign out and reopen the same link to join.";
  let signedInElsewhere = false;
  server = mockSession(null, {
    "GET /api/v1/me": () =>
      signedInElsewhere ? json(200, sam) : json(401, { code: "not_signed_in", message: "Sign in first." }),
    [endpoint]: () => json(409, { code: "invite_already_signed_in", message: "Server words." }),
  });
  const { client } = renderApp(link);
  await user.type(await screen.findByLabelText("Password"), password);
  signedInElsewhere = true;
  await user.click(join());
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(screen.getByLabelText("Password")).toHaveValue("");
  expect(client.getQueryData(sessionKeys.me)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Open signed-in account" }));
  await screen.findByRole("heading", { name: "Now" });
  expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
});

test("opening the link in a browser that is already signed in explains it, sends nothing, and offers the account", async () => {
  const user = userEvent.setup();
  server = mockSession(sam);
  const { client } = renderApp(link);
  expect(await screen.findByRole("heading", { name: "Join your household" })).toBeInTheDocument();
  expect(screen.getByText("You're already signed in. Sign out and reopen the same link to join.")).toBeVisible();
  expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
  expect(window.location.hash).toBe("");
  expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
  expect(server.requests).not.toContain(endpoint);
  await user.click(screen.getByRole("link", { name: "Open signed-in account" }));
  await screen.findByRole("heading", { name: "Now" });
  expect(server.requests).not.toContain(endpoint);
});

test("a wait note (429) and an unexpected failure keep the form usable", async () => {
  const user = userEvent.setup();
  let attempts = 0;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  server = mockSession(null, {
    [endpoint]: () =>
      ++attempts === 1
        ? json(
            429,
            { code: "too_many_requests", message: "Too many tries. Wait a little and try again." },
            { "Retry-After": "30" },
          )
        : json(503, { code: "unavailable", message: "Busy." }),
  });
  renderApp(link);
  const field = await screen.findByLabelText("Password");
  await user.type(field, password);
  await user.click(join());
  expect(await screen.findByText("Too many tries. Wait a little and try again.")).toBeInTheDocument();
  await user.type(field, password);
  await user.click(join());
  expect(await screen.findByText("We couldn’t add you right now. Try again in a moment.")).toBeInTheDocument();
  expect(join()).not.toHaveAttribute("aria-disabled");
});

test("a session found later by the session read explains itself instead of opening Now, and sends nothing", async () => {
  let signedInElsewhere = false;
  server = mockSession(null, {
    "GET /api/v1/me": () =>
      signedInElsewhere ? json(200, sam) : json(401, { code: "not_signed_in", message: "Sign in first." }),
  });
  const { client } = renderApp(link);
  await screen.findByLabelText("Password");
  signedInElsewhere = true;
  await act(() => client.refetchQueries({ queryKey: sessionKeys.me }));
  expect(await screen.findByText("You're already signed in. Sign out and reopen the same link to join.")).toBeVisible();
  expect(screen.queryByRole("heading", { name: "Now" })).not.toBeInTheDocument();
  expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
  expect(server.requests).not.toContain(endpoint);
});

test("a session found by a passive read while Join is pending stays on the conflict screen when the 409 comes", async () => {
  const user = userEvent.setup();
  let signedInElsewhere = false;
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => (release = resolve));
  server = mockSession(null, {
    "GET /api/v1/me": () =>
      signedInElsewhere ? json(200, sam) : json(401, { code: "not_signed_in", message: "Sign in first." }),
    [endpoint]: async () => {
      await wait;
      return json(409, { code: "invite_already_signed_in", message: "Server words." });
    },
  });
  const { client } = renderApp(link);
  await user.type(await screen.findByLabelText("Password"), password);
  await user.click(join());
  await waitFor(() => expect(server.requests).toContain(endpoint));
  signedInElsewhere = true;
  await act(() => client.refetchQueries({ queryKey: sessionKeys.me }));
  expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
  // Let the query observers deliver the session to the screen (they batch their notices on a timer).
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(screen.queryByRole("heading", { name: "Now" })).not.toBeInTheDocument();
  release();
  expect(await screen.findByText("You're already signed in. Sign out and reopen the same link to join.")).toBeVisible();
  expect(screen.queryByRole("heading", { name: "Now" })).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open signed-in account" })).toBeVisible();
});
