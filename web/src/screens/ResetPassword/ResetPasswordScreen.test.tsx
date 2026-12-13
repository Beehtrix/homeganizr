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
import fr from "../../locales/fr.json";

const endpoint = "POST /api/v1/password-resets";
const link = "/reset-password#token=reset-token";
const password = " correct horse ";
const unusable = { code: "password_reset_link_unusable", message: "Server words." };
const save = () => screen.getByRole("button", { name: "Save and sign in" });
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
      return json(201, sam);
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
  expect(await screen.findByRole("heading", { name: "Choose a new password" })).toHaveFocus();
  expect(document.title).toContain("Choose a new password");
  expect(window.location.hash).toBe("");
  expect(window.location.search).toBe("");
  expect(window.history.length).toBe(historyLength);
  expect(server.requests).not.toContain(endpoint);
  const field = screen.getByLabelText("New password");
  expect(field).toHaveAccessibleDescription("Use 10 to 256 characters. Spaces and words are fine.");
  await user.type(field, password);
  await user.keyboard("{Enter}");
  await screen.findByRole("heading", { name: "Now" });
  expect(requestUrl).toBe(`${window.location.origin}/api/v1/password-resets`);
  expect(server.bodies[endpoint]).toEqual([{ token: "reset-token", password }]);
  expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
  expect(JSON.stringify(window.history.state)).not.toContain("reset-token");
  expect(
    JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map(({ state }) => state.data),
    ),
  ).not.toContain("reset-token");
  for (const storage of [localStorage, sessionStorage]) {
    expect(JSON.stringify(storage)).not.toContain("reset-token");
    expect(JSON.stringify(storage)).not.toContain(password);
  }
});

test("the device's language is sent", async () => {
  const user = userEvent.setup();
  await setLanguage("fr");
  let language: string | null = null;
  server = mockSession(null, {
    [endpoint]: (request) => {
      language = request.headers.get("Accept-Language");
      return json(201, sam);
    },
  });
  renderApp(link);
  await user.type(await screen.findByLabelText(fr.screens.reset.password), password);
  await user.click(screen.getByRole("button", { name: fr.screens.reset.submit }));
  await waitFor(() => expect(language).toBe("fr"));
  await setLanguage("en");
});

test("a short password is told so without a request; a refused one by the server's words", async () => {
  const user = userEvent.setup();
  server = mockSession(null, {
    [endpoint]: () => json(422, { code: "password_too_short", message: "Server words about length." }),
  });
  renderApp(link);
  const field = await screen.findByLabelText("New password");
  await user.type(field, "short");
  await user.click(save());
  expect(await screen.findByText("That password is a bit short. Use at least 10 characters.")).toBeInTheDocument();
  expect(field).toHaveFocus();
  expect(field).toHaveAttribute("aria-invalid", "true");
  expect(server.requests).not.toContain(endpoint);
  await user.clear(field);
  await user.type(field, "long enough password");
  await user.click(save());
  expect(await screen.findByText("Server words about length.")).toBeInTheDocument();
  expect(field).toHaveFocus();
  expect(field).toHaveAttribute("aria-invalid", "true");
});

test("one press, one request: a double click and Enter twice send one", async () => {
  const user = userEvent.setup();
  let answer!: (response: Response) => void;
  const first = new Promise<Response>((resolve) => (answer = resolve));
  server = mockSession(null, { [endpoint]: () => first });
  renderApp(link);
  await user.type(await screen.findByLabelText("New password"), password);
  const button = save();
  act(() => {
    button.click();
    button.click();
  });
  await user.keyboard("{Enter}{Enter}");
  await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "true"));
  answer(json(201, sam));
  await screen.findByRole("heading", { name: "Now" });
  expect(server.requests.filter((request) => request === endpoint)).toHaveLength(1);
});

test.each(["missing", "unusable"])(
  "a %s link shows the one plain screen, with a way to ask for a new one",
  async (kind) => {
    const user = userEvent.setup();
    server = mockSession(null, { [endpoint]: () => json(410, unusable) });
    const { client } = renderApp(kind === "missing" ? "/reset-password" : link);
    if (kind === "unusable") {
      await user.type(await screen.findByLabelText("New password"), password);
      await user.click(save());
    }
    expect(await screen.findByRole("heading", { name: "This link can’t be used any more." })).toHaveFocus();
    expect(
      screen.getByText("A link works once, and for 1 hour. Ask for a new one and it will be on its way."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open signed-in account" })).not.toBeInTheDocument();
    expect(client.getQueryData(sessionKeys.me)).toBeNull();
    expect(server.requests.filter((request) => request === endpoint)).toHaveLength(kind === "missing" ? 0 : 1);
    await user.click(screen.getByRole("link", { name: "Ask for a new link" }));
    expect(await screen.findByRole("heading", { name: "Forgot your password?" })).toBeInTheDocument();
  },
);

test("a link that cannot be used, in a browser that is signed in, also offers the account", async () => {
  const user = userEvent.setup();
  server = mockSession(sam);
  renderApp("/reset-password");
  expect(await screen.findByRole("heading", { name: "This link can’t be used any more." })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Ask for a new link" })).toBeVisible();
  await user.click(screen.getByRole("link", { name: "Open signed-in account" }));
  await screen.findByRole("heading", { name: "Now" });
  expect(server.requests).not.toContain(endpoint);
});

test("a browser already signed in is not changed: the link stays usable and the person can open that account", async () => {
  const user = userEvent.setup();
  let signedInElsewhere = false;
  server = mockSession(null, {
    "GET /api/v1/me": () =>
      signedInElsewhere ? json(200, sam) : json(401, { code: "not_signed_in", message: "Sign in first." }),
    [endpoint]: () => json(409, { code: "password_reset_already_signed_in", message: "Server words." }),
  });
  const { client } = renderApp(link);
  await user.type(await screen.findByLabelText("New password"), password);
  signedInElsewhere = true;
  await user.click(save());
  expect(await screen.findByText(/You’re already signed in\. Sign out and reopen the same link/)).toBeInTheDocument();
  expect(screen.getByLabelText("New password")).toHaveValue("");
  expect(client.getQueryData(sessionKeys.me)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Open signed-in account" }));
  await screen.findByRole("heading", { name: "Now" });
  expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
});

test("opening the link in a browser that is already signed in explains it, sends nothing, and offers the account", async () => {
  const user = userEvent.setup();
  server = mockSession(sam);
  const { client } = renderApp(link);
  expect(await screen.findByRole("heading", { name: "Choose a new password" })).toBeInTheDocument();
  expect(screen.getByText(/You’re already signed in\. Sign out and reopen the same link/)).toBeVisible();
  expect(screen.queryByLabelText("New password")).not.toBeInTheDocument();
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
  const field = await screen.findByLabelText("New password");
  await user.type(field, password);
  await user.click(save());
  expect(await screen.findByText("Too many tries. Wait a little and try again.")).toBeInTheDocument();
  await user.type(field, password);
  await user.click(save());
  expect(
    await screen.findByText("We couldn’t save your password right now. Try again in a moment."),
  ).toBeInTheDocument();
  expect(save()).not.toHaveAttribute("aria-disabled");
});
