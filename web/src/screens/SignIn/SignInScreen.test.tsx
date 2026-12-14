import { act, screen, waitFor, within } from "@testing-library/react";
import { i18n } from "../../i18n";
import userEvent from "@testing-library/user-event";
import { json, mockSession, renderApp, sam } from "../../test/server";

let server: ReturnType<typeof mockSession>;
afterEach(() => server.restore());

async function fillIn(user: ReturnType<typeof userEvent.setup>, email = "sam@example.com", password = "correct horse") {
  if (email) await user.type(screen.getByLabelText("Email"), email);
  if (password) await user.type(screen.getByLabelText("Password"), password);
  await user.click(screen.getByRole("button", { name: "Sign in" }));
}

test("the form has the right autocomplete so a password manager can fill it", async () => {
  server = mockSession(null);
  renderApp("/signin");
  expect(await screen.findByLabelText("Email")).toHaveAttribute("autocomplete", "username");
  expect(screen.getByLabelText("Password")).toHaveAttribute("autocomplete", "current-password");
});

test("Show and Hide reveal the password; the key names the field and is not also a toggle", async () => {
  const user = userEvent.setup();
  server = mockSession(null);
  renderApp("/signin");
  const password = await screen.findByLabelText("Password");
  expect(password).toHaveAttribute("type", "password");
  const key = screen.getByRole("button", { name: "Show password" });
  expect(key).toHaveTextContent("Show");
  expect(key).not.toHaveAttribute("aria-pressed");
  await user.click(key);
  expect(password).toHaveAttribute("type", "text");
  const hide = screen.getByRole("button", { name: "Hide password" });
  expect(hide).toHaveTextContent("Hide");
  expect(hide).not.toHaveAttribute("aria-pressed");
});

test("wrong credentials: the server's neutral note appears in the live region and focus returns to the email", async () => {
  const user = userEvent.setup();
  const message = "That email and password don't go together. Check them and try again.";
  server = mockSession(null, { "POST /api/v1/session": () => json(401, { code: "invalid_credentials", message }) });
  renderApp("/signin");
  await screen.findByLabelText("Email");
  await fillIn(user);
  const note = await screen.findByText(message);
  expect(note.closest('[role="alert"]')).not.toBeNull();
  expect(screen.getByLabelText("Email")).toHaveFocus();
  expect(server.bodies["POST /api/v1/session"]).toEqual([{ email: "sam@example.com", password: "correct horse" }]);
});

test("too many tries: the server's note is shown", async () => {
  const user = userEvent.setup();
  const message = "Too many tries. Wait a few minutes and try again.";
  server = mockSession(null, {
    "POST /api/v1/session": () => json(429, { code: "too_many_attempts", message }, { "Retry-After": "300" }),
  });
  renderApp("/signin");
  await screen.findByLabelText("Email");
  await fillIn(user);
  expect(await screen.findByText(message, { exact: false })).toBeInTheDocument();
});

test("an email the server refuses as an address (invalid_email): its note, and focus on the email", async () => {
  const user = userEvent.setup();
  const message = "That email doesn't look like an email address.";
  server = mockSession(null, { "POST /api/v1/session": () => json(422, { code: "invalid_email", message }) });
  renderApp("/signin");
  await screen.findByLabelText("Email");
  await fillIn(user);
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(screen.getByLabelText("Email")).toHaveFocus();
});

test("a missing email or password is asked for without calling the server", async () => {
  const user = userEvent.setup();
  server = mockSession(null);
  renderApp("/signin");
  await screen.findByLabelText("Email");
  await fillIn(user, "sam@example.com", "");
  expect(await screen.findByText("Enter your email and your password.")).toBeInTheDocument();
  expect(screen.getByLabelText("Password")).toHaveFocus();
  expect(server.requests).not.toContain("POST /api/v1/session");
});

test("a server failure shows a plain line, not the browser's error text", async () => {
  const user = userEvent.setup();
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  server = mockSession(null, { "POST /api/v1/session": () => json(500, { code: "unavailable", message: "Boom." }) });
  renderApp("/signin");
  await screen.findByLabelText("Email");
  await fillIn(user);
  expect(await screen.findByText("Sign-in is not available right now. Try again in a moment.")).toBeInTheDocument();
  error.mockRestore();
});

test("the line to start a household is shown only when creation is open, and goes to /create", async () => {
  server = mockSession(null, {}, true);
  renderApp("/signin");
  expect(await screen.findByRole("link", { name: "Start a new household" })).toHaveAttribute("href", "/create");
});

test("the line to start a household is hidden when creation is closed", async () => {
  server = mockSession(null, {}, false);
  renderApp("/signin");
  await screen.findByLabelText("Email");
  await waitFor(() => expect(server.requests).toContain("GET /api/v1/household-creation"));
  expect(screen.queryByRole("link", { name: "Start a new household" })).not.toBeInTheDocument();
});

test("the line to start a household is hidden when the server cannot say", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  server = mockSession(null, {
    "GET /api/v1/household-creation": () => json(500, { code: "unavailable", message: "Boom." }),
  });
  renderApp("/signin");
  await screen.findByLabelText("Email");
  expect(screen.queryByRole("link", { name: "Start a new household" })).not.toBeInTheDocument();
  error.mockRestore();
});

test("signed in already, the sign-in screen sends the person to Now", async () => {
  server = mockSession(sam);
  renderApp("/signin");
  expect(await screen.findByRole("heading", { level: 1, name: "Now" })).toBeInTheDocument();
});

test("a missing email or password is said again when it is repeated, and the field says why it is wrong", async () => {
  const user = userEvent.setup();
  server = mockSession(null);
  renderApp("/signin");
  await screen.findByLabelText("Email");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  const first = screen.getByText("Enter your email and your password.");
  const email = screen.getByLabelText("Email");
  expect(email).toHaveAttribute("aria-invalid", "true");
  expect(email).toHaveAccessibleDescription("Enter your email and your password.");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  expect(screen.getByText("Enter your email and your password.")).not.toBe(first);
  expect(first).not.toBeInTheDocument();
});

test("there are no language keys on the sign-in screen", async () => {
  server = mockSession(null);
  renderApp("/signin");
  await screen.findByLabelText("Email");
  expect(screen.queryByRole("radio")).not.toBeInTheDocument();
  expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
  expect(screen.queryByText("Français")).not.toBeInTheDocument();
});

test("a refusal and a missing field are announced as alerts, not as polite statuses", async () => {
  const user = userEvent.setup();
  const message = "Too many tries. Wait a few minutes and try again.";
  server = mockSession(null, { "POST /api/v1/session": () => json(429, { code: "too_many_attempts", message }) });
  renderApp("/signin");
  await screen.findByLabelText("Email");
  const region = screen.getByRole("alert");
  expect(region).toBeEmptyDOMElement();
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  expect(within(screen.getByRole("alert")).getByText("Enter your email and your password.")).toBeInTheDocument();
  await fillIn(user);
  expect(await within(screen.getByRole("alert")).findByText(message, { exact: false })).toBeInTheDocument();
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

describe("a note follows the language", () => {
  afterEach(async () => {
    await i18n.changeLanguage("en");
    window.localStorage.removeItem("homeganizr.language");
  });

  test("the missing-field note is shown again in the new language", async () => {
    const user = userEvent.setup();
    server = mockSession(null);
    renderApp("/signin");
    await screen.findByLabelText("Email");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getByText("Enter your email and your password.")).toBeInTheDocument();
    await act(() => i18n.changeLanguage("fr"));
    const french = i18n.t("screens.signIn.incomplete", { lng: "fr" });
    expect(await screen.findByText(french)).toBeInTheDocument();
    expect(screen.queryByText("Enter your email and your password.")).not.toBeInTheDocument();
  });

  test("a sentence the server wrote is dropped when the language changes", async () => {
    const user = userEvent.setup();
    const message = "That email and password don't go together. Check them and try again.";
    server = mockSession(null, { "POST /api/v1/session": () => json(401, { code: "invalid_credentials", message }) });
    renderApp("/signin");
    await screen.findByLabelText("Email");
    await fillIn(user);
    expect(await screen.findByText(message)).toBeInTheDocument();
    await act(() => i18n.changeLanguage("es"));
    await waitFor(() => expect(screen.queryByText(message)).not.toBeInTheDocument());
  });
});

test("while the request is pending the key keeps keyboard focus, says it is unavailable, and a second press asks nothing more", async () => {
  const user = userEvent.setup();
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  server = mockSession(null, { "POST /api/v1/session": async () => (await held, json(200, sam)) });
  renderApp("/signin");
  await user.type(await screen.findByLabelText("Email"), "sam@example.com");
  await user.type(screen.getByLabelText("Password"), "correct horse");
  const key = screen.getByRole("button", { name: "Sign in" });
  key.focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(key).toHaveAttribute("aria-disabled", "true"));
  expect(key).not.toBeDisabled();
  expect(key).toHaveFocus();
  await user.keyboard("{Enter}");
  await user.click(key);
  release();
  await waitFor(() => expect(server.bodies["POST /api/v1/session"]).toHaveLength(1));
});

describe("a paused sign-in offers the way out by email", () => {
  const paused = "Too many tries. Wait a little and try again.";
  const wayOut = "Or get a link by email to choose a new password: it signs you in without waiting.";
  // Judges like the server: the answer is the same for any email, there is no notion of membership here.
  const pausedAnswer = () => json(429, { code: "too_many_attempts", message: paused }, { "Retry-After": "300" });

  test("the note carries a link to the forgotten-password screen, with the typed email", async () => {
    const user = userEvent.setup();
    server = mockSession(null, { "POST /api/v1/session": pausedAnswer });
    const { location } = renderApp("/signin");
    await screen.findByLabelText("Email");
    await fillIn(user);
    const note = await screen.findByRole("alert");
    await waitFor(() => expect(note).toHaveTextContent(`${paused} ${wayOut}`));
    const link = within(note).getByRole("link", { name: "get a link by email to choose a new password" });
    expect(link).toHaveAttribute("href", "/forgot-password");
    await user.click(link);
    expect(await screen.findByRole("heading", { name: "Forgot your password?" })).toBeInTheDocument();
    expect(location()).toBe("/forgot-password");
    expect(window.location.href).not.toContain("sam");
    expect(screen.getByLabelText("Email")).toHaveValue("sam@example.com");
  });

  test("the screen does not look at the email to decide whether to show the link", async () => {
    const user = userEvent.setup();
    server = mockSession(null, { "POST /api/v1/session": pausedAnswer });
    renderApp("/signin");
    await screen.findByLabelText("Email");
    const texts: string[] = [];
    for (const email of ["sam@example.com", "nobody-here@example.org"]) {
      await user.clear(screen.getByLabelText("Email"));
      await fillIn(user, email, "x");
      const note = await screen.findByRole("alert");
      await waitFor(() =>
        expect(
          within(note).getByRole("link", { name: "get a link by email to choose a new password" }),
        ).toBeInTheDocument(),
      );
      texts.push(note.textContent ?? "");
      await user.clear(screen.getByLabelText("Password"));
    }
    expect(texts[0]).toBe(texts[1]);
  });

  test("the link can be reached and used with the keyboard", async () => {
    const user = userEvent.setup();
    server = mockSession(null, { "POST /api/v1/session": pausedAnswer });
    renderApp("/signin");
    await screen.findByLabelText("Email");
    await fillIn(user);
    const link = await screen.findByRole("link", { name: "get a link by email to choose a new password" });
    await user.tab({ shift: true });
    expect(link).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("heading", { name: "Forgot your password?" })).toBeInTheDocument();
    expect(screen.getByLabelText("Email")).toHaveValue("sam@example.com");
  });

  test("another refusal shows no such link", async () => {
    const user = userEvent.setup();
    const message = "That email and password don't go together. Check them and try again.";
    server = mockSession(null, { "POST /api/v1/session": () => json(401, { code: "invalid_credentials", message }) });
    renderApp("/signin");
    await screen.findByLabelText("Email");
    await fillIn(user);
    const note = await screen.findByRole("alert");
    await waitFor(() => expect(note).toHaveTextContent(message));
    expect(within(note).queryByRole("link")).not.toBeInTheDocument();
    expect(note).not.toHaveTextContent("choose a new password");
  });
});
