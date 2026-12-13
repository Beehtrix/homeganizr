import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockSession, renderApp, sam } from "../../test/server";

const endpoint = "POST /api/v1/password-reset-requests";
const accepted = () => new Response(null, { status: 202 });
const send = () => screen.getByRole("button", { name: "Send the link" });
let server: ReturnType<typeof mockSession>;

afterEach(() => {
  server.restore();
  vi.restoreAllMocks();
});

test("sign-in offers the link; the email typed there is carried over, and is not in the address", async () => {
  const user = userEvent.setup();
  server = mockSession(null);
  const { location } = renderApp("/signin");
  await user.type(await screen.findByLabelText("Email"), "sam@example.com");
  await user.click(screen.getByRole("link", { name: "Forgot your password?" }));
  expect(await screen.findByRole("heading", { name: "Forgot your password?" })).toHaveFocus();
  expect(location()).toBe("/forgot-password");
  expect(window.location.href).not.toContain("sam");
  expect(screen.getByLabelText("Email")).toHaveValue("sam@example.com");
});

test("with nothing typed at sign-in the field starts empty", async () => {
  const user = userEvent.setup();
  server = mockSession(null);
  renderApp("/signin");
  await user.click(await screen.findByRole("link", { name: "Forgot your password?" }));
  expect(await screen.findByLabelText("Email")).toHaveValue("");
});

test("an accepted request shows the same answer, with a way back and a way to ask again with the email kept", async () => {
  const user = userEvent.setup();
  server = mockSession(null, { [endpoint]: accepted });
  const { location } = renderApp("/forgot-password");
  await user.type(await screen.findByLabelText("Email"), "  anyone@example.com ");
  await user.click(send());
  expect(await screen.findByRole("heading", { name: "Check your inbox" })).toHaveFocus();
  expect(screen.getByRole("status")).toHaveTextContent(
    "If that email has an account, a link to choose a new password is on its way. It works for 1 hour.",
  );
  expect(server.bodies[endpoint]).toEqual([{ email: "anyone@example.com" }]);
  await user.click(screen.getByRole("button", { name: "Send it again" }));
  expect(await screen.findByLabelText("Email")).toHaveValue("anyone@example.com");
  await user.click(send());
  await screen.findByRole("heading", { name: "Check your inbox" });
  expect(server.requests.filter((request) => request === endpoint)).toHaveLength(2);
  await user.click(screen.getByRole("link", { name: "Back to sign in" }));
  expect(await screen.findByRole("heading", { name: "Welcome home" })).toBeInTheDocument();
  expect(location()).toBe("/signin");
});

test("the answer has one key, Send it again; Back to sign in is a plain text link", async () => {
  const user = userEvent.setup();
  server = mockSession(null, { [endpoint]: accepted });
  renderApp("/forgot-password");
  await user.type(await screen.findByLabelText("Email"), "anyone@example.com");
  await user.click(send());
  await screen.findByRole("heading", { name: "Check your inbox" });
  const buttons = screen.getAllByRole("button");
  expect(buttons).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Send it again" })).toBe(buttons[0]);
  expect(screen.getByRole("link", { name: "Back to sign in" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Back to sign in" })).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Back to sign in" }).closest("p")).not.toBeNull();
});

test("a modified click on Forgot your password? is left to the browser", async () => {
  const user = userEvent.setup();
  server = mockSession(null);
  const { location } = renderApp("/signin");
  const link = await screen.findByRole("link", { name: "Forgot your password?" });
  await user.keyboard("{Control>}");
  await user.click(link);
  await user.keyboard("{/Control}");
  await user.keyboard("{Shift>}");
  await user.click(link);
  await user.keyboard("{/Shift}");
  await user.pointer({ keys: "[MouseRight]", target: link });
  expect(location()).toBe("/signin");
  expect(screen.queryByRole("heading", { name: "Forgot your password?" })).not.toBeInTheDocument();
  await user.click(link);
  expect(await screen.findByRole("heading", { name: "Forgot your password?" })).toBeInTheDocument();
});

test("an empty email is told so without a request", async () => {
  const user = userEvent.setup();
  server = mockSession(null);
  renderApp("/forgot-password");
  await user.click(await screen.findByRole("button", { name: "Send the link" }));
  expect(await screen.findByText("Enter your email so we know where to send the link.")).toBeInTheDocument();
  expect(screen.getByLabelText("Email")).toHaveFocus();
  expect(server.requests).not.toContain(endpoint);
});

test.each([
  [
    422,
    { code: "invalid_email", message: "That email doesn't look quite right." },
    "That email doesn't look quite right.",
  ],
  [
    429,
    { code: "too_many_requests", message: "Too many tries. Wait a little and try again." },
    "Too many tries. Wait a little and try again.",
  ],
  [503, { code: "unavailable", message: "Server words." }, "We couldn’t send that right now. Try again in a moment."],
])("a %s answer is told in a note and the form stays", async (status, body, text) => {
  const user = userEvent.setup();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  server = mockSession(null, { [endpoint]: () => json(status, body, status === 429 ? { "Retry-After": "30" } : {}) });
  renderApp("/forgot-password");
  const field = await screen.findByLabelText("Email");
  await user.type(field, "a@example.com");
  await user.click(send());
  const note = await screen.findByText(text);
  expect(note.closest('[role="alert"]')).not.toBeNull();
  expect(field).toHaveFocus();
  expect(field).toHaveAttribute("aria-invalid", "true");
  expect(field).toHaveValue("a@example.com");
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

test("one press, one request: a double click and Enter twice send one", async () => {
  const user = userEvent.setup();
  let answer!: (response: Response) => void;
  const first = new Promise<Response>((resolve) => (answer = resolve));
  server = mockSession(null, { [endpoint]: () => first });
  renderApp("/forgot-password");
  await user.type(await screen.findByLabelText("Email"), "a@example.com");
  const button = send();
  act(() => {
    button.click();
    button.click();
  });
  await user.keyboard("{Enter}{Enter}");
  await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "true"));
  answer(accepted());
  await screen.findByRole("heading", { name: "Check your inbox" });
  expect(server.requests.filter((request) => request === endpoint)).toHaveLength(1);
});

test("a signed-in browser is sent to Now", async () => {
  server = mockSession(sam);
  renderApp("/forgot-password");
  await screen.findByRole("heading", { name: "Now" });
});
