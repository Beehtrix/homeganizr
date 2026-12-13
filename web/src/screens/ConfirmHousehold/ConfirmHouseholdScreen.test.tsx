import { StrictMode } from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter } from "react-router";
import { App } from "../../App";
import { createQueryClient } from "../../lib/query-client";
import { sessionKeys } from "../../session/queries";
import { json, mockSession, notSignedIn, renderApp, sam } from "../../test/server";

const endpoint = "POST /api/v1/household-confirmations/confirm";
const link = "/confirm#token=email-token";
const password = " correct horse ";
const mismatch = {
  code: "confirmation_password_mismatch",
  message: "Use the password you chose when you filled out the household form.",
};
const confirm = () => screen.getByRole("button", { name: "Confirm email" });
let server: ReturnType<typeof mockSession>;

afterEach(() => {
  server.restore();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

test("a link is stripped by replacement in StrictMode and submits secrets only in the body", async () => {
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
  expect(await screen.findByRole("heading", { name: "Confirm your email" })).toHaveFocus();
  expect(document.title).toContain("Confirm your email");
  expect(window.location.hash).toBe("");
  expect(window.history.length).toBe(historyLength);
  expect(server.requests).not.toContain(endpoint);
  const field = screen.getByLabelText("Password");
  expect(field).toHaveAccessibleDescription("Enter the password you chose when you filled out the household form.");
  await user.type(field, password);
  await user.keyboard("{Enter}");
  await screen.findByRole("heading", { name: "Now" });
  expect(requestUrl).toBe(`${window.location.origin}/api/v1/household-confirmations/confirm`);
  expect(server.bodies[endpoint]).toEqual([{ token: "email-token", password }]);
  expect(JSON.stringify(window.history.state)).not.toContain("email-token");
  expect(
    JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map(({ state }) => state.data),
    ),
  ).not.toContain("email-token");
  expect(
    client
      .getMutationCache()
      .getAll()
      .map(({ state }) => state.variables),
  ).toEqual([undefined]);
  for (const storage of [localStorage, sessionStorage]) {
    expect(JSON.stringify(storage)).not.toContain("email-token");
    expect(JSON.stringify(storage)).not.toContain(password);
  }
});

test("same-tab email fragments get separate scrubbed entries and Back restores only the first token", async () => {
  const user = userEvent.setup();
  server = mockSession(null, { [endpoint]: () => json(422, mismatch) });
  window.history.pushState(null, "", link);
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
  await screen.findByLabelText("Password");
  const firstEntry = window.history.state;
  act(() => {
    window.location.hash = "token=second-email-token";
  });
  await waitFor(() => expect(window.location.hash).toBe(""));
  expect(window.history.state).not.toEqual(firstEntry);
  expect(JSON.stringify(window.history.state)).not.toContain("second-email-token");
  await user.type(await screen.findByLabelText("Password"), password);
  await user.click(confirm());
  await screen.findByText(mismatch.message);
  expect(server.bodies[endpoint]).toEqual([{ token: "second-email-token", password }]);

  act(() => window.history.back());
  await waitFor(() => expect(window.history.state).toEqual(firstEntry));
  await waitFor(() => expect(screen.queryByText(mismatch.message)).not.toBeInTheDocument());
  expect(window.location.hash).toBe("");
  await user.type(await screen.findByLabelText("Password"), password);
  await user.click(confirm());
  await screen.findByText(mismatch.message);
  expect(server.bodies[endpoint]).toEqual([
    { token: "second-email-token", password },
    { token: "email-token", password },
  ]);
});

test("confirmation keeps a password over 256 code points visible to edit and marks the field", async () => {
  const user = userEvent.setup();
  server = mockSession(null, { [endpoint]: () => json(201, sam) });
  renderApp(link);
  const field = await screen.findByLabelText("Password");
  const tooLong = "😀".repeat(257);
  await user.type(field, tooLong);
  await user.click(confirm());
  expect(field).toHaveValue(tooLong);
  expect(field).toHaveFocus();
  expect(field).toHaveAttribute("aria-invalid", "true");
  expect(field).toHaveAccessibleDescription(expect.stringContaining("Use at most 256 characters."));
  expect(server.requests).not.toContain(endpoint);
});

test("a cross-tab conflict opens the current account and the original email link works after signing out", async () => {
  const user = userEvent.setup();
  const message = "You're already signed in. Sign out and reopen the same link to confirm your email.";
  const owner = { ...sam, member: { ...sam.member, id: "new-owner", name: "New owner", email: "new@example.com" } };
  let signedInElsewhere = false;
  let accountCheckFails = false;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  server = mockSession(null, {
    "GET /api/v1/me": () =>
      accountCheckFails
        ? json(503, { code: "unavailable", message: "Try again." })
        : signedInElsewhere
          ? json(200, sam)
          : notSignedIn(),
    "DELETE /api/v1/session": () => {
      signedInElsewhere = false;
      return new Response(null, { status: 204 });
    },
    [endpoint]: () =>
      signedInElsewhere
        ? json(409, { code: "confirmation_already_signed_in", message: sam.member.email })
        : json(201, owner),
  });
  const { client, navigate } = renderApp(link);
  await user.type(await screen.findByLabelText("Password"), password);
  signedInElsewhere = true;
  await user.click(confirm());
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(screen.getByRole("alert")).not.toHaveTextContent(sam.member.email);
  expect(client.getQueryData(sessionKeys.me)).toBeNull();
  const openAccount = screen.getByRole("button", { name: "Open signed-in account" });
  accountCheckFails = true;
  await user.click(openAccount);
  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent("Could not reach the server to check who is signed in."),
  );
  expect(client.getQueryData(sessionKeys.me)).toBeNull();
  accountCheckFails = false;
  act(() => {
    openAccount.click();
    openAccount.click();
  });
  await screen.findByRole("heading", { name: "Now" });
  expect(server.requests.filter((request) => request === "GET /api/v1/me")).toHaveLength(3);
  expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
  act(() => void navigate("/house"));
  await user.click(await within(screen.getByRole("main")).findByRole("button", { name: "Sign out" }));
  await screen.findByRole("heading", { name: "Welcome home" });
  act(() => void navigate(link));
  await user.type(await screen.findByLabelText("Password"), password);
  await user.click(confirm());
  await screen.findByRole("heading", { name: "Now" });
  expect(client.getQueryData(sessionKeys.me)).toEqual(owner);
  expect(server.bodies[endpoint]).toEqual([
    { token: "email-token", password },
    { token: "email-token", password },
  ]);
});

test("a wrong password leaves the form usable and only one request is sent for consecutive submits", async () => {
  const user = userEvent.setup();
  const message = "Use the password you chose when you filled out the household form.";
  let refuse!: (response: Response) => void;
  const first = new Promise<Response>((resolve) => (refuse = resolve));
  let attempts = 0;
  server = mockSession(null, { [endpoint]: () => (++attempts === 1 ? first : json(201, sam)) });
  const { client } = renderApp(link);
  const field = (await screen.findByLabelText("Password")) as HTMLInputElement;
  await user.type(field, "wrong password");
  const button = confirm();
  act(() => {
    button.click();
    button.click();
  });
  await waitFor(() => expect(confirm()).toHaveAttribute("aria-disabled", "true"));
  await waitFor(() => expect(attempts).toBe(1));
  expect(
    client
      .getMutationCache()
      .getAll()
      .map(({ state }) => state.variables),
  ).toEqual([undefined]);
  refuse(json(422, { code: "confirmation_password_mismatch", message }));
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(field).toHaveFocus();
  expect(field).toHaveValue("");
  expect(field).toHaveAttribute("aria-invalid", "true");
  expect(client.getQueryData(sessionKeys.me)).toBeNull();
  await user.type(field, password);
  await user.click(confirm());
  await screen.findByRole("heading", { name: "Now" });
  expect(server.bodies[endpoint]).toEqual([
    { token: "email-token", password: "wrong password" },
    { token: "email-token", password },
  ]);
});

test.each(["missing", "replayed"])("a %s link shows the same recovery screen", async (kind) => {
  const user = userEvent.setup();
  server = mockSession(null, {
    [endpoint]: () => json(410, { code: "confirmation_link_unusable", message: "The link cannot be used." }),
  });
  const { client } = renderApp(kind === "missing" ? "/confirm" : link);
  if (kind === "replayed") {
    await user.type(await screen.findByLabelText("Password"), password);
    await user.click(confirm());
  }
  expect(await screen.findByRole("heading", { name: "This link can’t be used" })).toHaveFocus();
  expect(document.title).toContain("This link can’t be used");
  expect(client.getQueryData(sessionKeys.me)).toBeNull();
  expect(server.requests.filter((request) => request === endpoint)).toHaveLength(kind === "missing" ? 0 : 1);
  await user.click(screen.getByRole("link", { name: "Send a new link" }));
  expect(await screen.findByRole("heading", { name: "Set up your household" })).toHaveFocus();
  expect(screen.getByLabelText("Password")).toHaveValue("");
});

test.each(["before", "after"])(
  "a session read finishing %s a 410 requires an explicit account choice",
  async (order) => {
    const user = userEvent.setup();
    const recoveryHeading = { name: "This link can’t be used" };
    const accountLink = { name: "Open signed-in account" };
    let rejectLink!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      rejectLink = resolve;
    });
    let signedInElsewhere = false;
    server = mockSession(null, {
      "GET /api/v1/me": () => (signedInElsewhere ? json(200, sam) : notSignedIn()),
      [endpoint]: () => pending,
    });
    const { client, location, back } = renderApp(link);
    await user.type(await screen.findByLabelText("Password"), password);
    await user.click(confirm());
    await waitFor(() => expect(server.requests).toContain(endpoint));

    signedInElsewhere = true;
    async function readSession() {
      await act(() => client.refetchQueries({ queryKey: sessionKeys.me }));
      expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
    }

    if (order === "before") {
      await readSession();
      expect(confirm()).toHaveAttribute("aria-disabled", "true");
    }
    rejectLink(json(410, { code: "confirmation_link_unusable", message: "The link cannot be used." }));
    expect(await screen.findByRole("heading", recoveryHeading)).toHaveFocus();
    if (order === "after") {
      expect(screen.getByRole("link", { name: "Send a new link" })).toBeVisible();
      await readSession();
    }

    const openAccount = await screen.findByRole("link", accountLink);
    expect(location()).toBe("/confirm");
    expect(screen.getByRole("heading", recoveryHeading)).toHaveFocus();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.queryByText(/reopen the same link/i)).not.toBeInTheDocument();
    await user.click(openAccount);
    await screen.findByRole("heading", { name: "Now" });

    act(() => void back());
    expect(await screen.findByRole("link", accountLink)).toBeVisible();
    expect(location()).toBe("/confirm");
    expect(screen.getByRole("heading", recoveryHeading)).toHaveFocus();
    expect(server.requests.filter((request) => request === endpoint)).toHaveLength(1);
  },
);

test("opening the link while signed in keeps the existing member session", async () => {
  const user = userEvent.setup();
  server = mockSession(sam);
  const { client } = renderApp(link);
  expect(await screen.findByRole("heading", { name: "Confirm your email" })).toBeVisible();
  expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
  expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
  expect(server.requests).not.toContain(endpoint);
  await user.click(screen.getByRole("link", { name: "Open signed-in account" }));
  await screen.findByRole("heading", { name: "Now" });
  expect(server.requests).not.toContain(endpoint);
});

test("a later session read replaces the idle password form with the signed-in notice", async () => {
  let signedInElsewhere = false;
  server = mockSession(null, {
    "GET /api/v1/me": () => (signedInElsewhere ? json(200, sam) : notSignedIn()),
  });
  const { client } = renderApp(link);
  await screen.findByLabelText("Password");
  signedInElsewhere = true;
  await act(() => client.refetchQueries({ queryKey: sessionKeys.me }));
  expect(await screen.findByRole("link", { name: "Open signed-in account" })).toBeVisible();
  expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Now" })).not.toBeInTheDocument();
  expect(server.requests).not.toContain(endpoint);
});

test("unexpected errors report a generic error without secrets", async () => {
  const user = userEvent.setup();
  const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
  server = mockSession(null, {
    [endpoint]: () => json(503, { code: "unavailable", message: `email-token ${password}` }),
  });
  renderApp(link);
  await user.type(await screen.findByLabelText("Password"), password);
  await user.click(confirm());
  expect(await screen.findByRole("alert")).toHaveTextContent(/try again in a moment/i);
  expect(report).toHaveBeenCalledWith("[mutation error]", new Error("Household confirmation request failed"));
});
