import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { components } from "../../api/gen/schema";
import { FakeWebSocket } from "../../test/fakeWebSocket";
import { json, mockSession, notSignedIn, renderApp, sam, type Me } from "../../test/server";
import { reportError } from "../../lib/report-error";

vi.mock("../../lib/report-error", async (original) => ({
  ...(await original<typeof import("../../lib/report-error")>()),
  reportError: vi.fn(),
}));
beforeEach(() => vi.mocked(reportError).mockClear());

type Member = components["schemas"]["ListedMember"];
type Invite = components["schemas"]["Invite"];

const samRow: Member = { id: sam.member.id, name: "Sam", colour: "yellow", owner: true };
const noor: Member = { id: "0198a000-0000-7000-8000-000000000011", name: "Noor", colour: "lime", owner: false };
const lee: Member = { id: "0198a000-0000-7000-8000-000000000012", name: "Lee", colour: "sky", owner: false };
const kim: Invite = {
  id: "0198c000-0000-7000-8000-000000000021",
  name: "Kim",
  email: "kim@example.com",
  expires_at: "2099-01-10T12:00:00Z",
};
const robin: Invite = {
  id: "0198c000-0000-7000-8000-000000000022",
  name: "Robin",
  email: "robin@example.com",
  expires_at: "2020-01-01T00:00:00Z",
};

const refusal = (status: number, code: string, message = "Server words.") => json(status, { code, message });
const noContent = () => new Response(null, { status: 204 });

let server: ReturnType<typeof mockSession>;
afterEach(() => server.restore());

const count = (key: string) => server.requests.filter((request) => request === key).length;
const pressTwice = (element: HTMLElement) =>
  act(() => {
    element.click();
    element.click();
  });
/** Answers only when told to, so that the first request is still pending at the second press. */
function held(answer: () => Response) {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { release, handler: async () => (await wait, answer()) };
}

type Handlers = NonNullable<Parameters<typeof mockSession>[1]>;
type State = { members: Member[]; invites: Invite[] };
/** The House screen as `me` sees it, with `members` and `invites` on the server, its live socket open. */
async function open(initial: Partial<State> = {}, extra: Handlers | ((state: State) => Handlers) = {}, me: Me = sam) {
  const state: State = { members: [samRow, noor], invites: [], ...initial };
  server = mockSession(me, {
    "GET /api/v1/members": () => json(200, state.members),
    "GET /api/v1/invites": () => (me.member.owner ? json(200, state.invites) : refusal(403, "not_household_owner")),
    ...(typeof extra === "function" ? extra(state) : extra),
  });
  const view = renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
  const socket = FakeWebSocket.all[0]!;
  act(() => socket.open());
  await within(panel()).findByText("Noor");
  return { state, socket, user: userEvent.setup(), ...view };
}
const panel = () => screen.getByRole("region", { name: "Members" });
const rows = () => within(panel()).getAllByRole("listitem");
const nameField = () => within(panel()).getByLabelText("Name");
const emailField = () => within(panel()).getByLabelText("Email");
const password = "correct horse";
const passwordField = () => within(panel()).getByLabelText("Your password");
const addKey = () => within(panel()).getByRole("button", { name: "Add member" });
const fill = async (user: ReturnType<typeof userEvent.setup>, name: string, email: string) => {
  await user.type(nameField(), name);
  await user.type(emailField(), email);
  await user.type(passwordField(), password);
};
const signal = (socket: FakeWebSocket, type: string) => act(() => socket.receive({ type }));
const notSam: Me = {
  ...sam,
  member: { ...noor, email: "noor@example.com", language: "en", time_format: "h12", owner: false },
};

test("the owner sees every member with a marker, their own row tagged You, no emails, and Remove on every other row", async () => {
  await open({ members: [samRow, noor, lee] });
  expect(rows().map((row) => row.querySelector("[class*=name]")?.textContent)).toEqual(["Sam", "Noor", "Lee"]);
  const own = rows()[0]!;
  expect(within(own).getByText("You")).toBeVisible();
  expect(within(own).queryByRole("button")).toBeNull();
  expect(own.querySelector("[class*=mark]")).toHaveTextContent("S");
  expect(own.querySelector("[class*=mark]")).toHaveAttribute("aria-hidden", "true");
  expect(within(panel()).getByRole("button", { name: "Remove Noor" })).toBeVisible();
  expect(within(panel()).getByRole("button", { name: "Remove Lee" })).toBeVisible();
  expect(within(panel()).queryByRole("button", { name: /Edit|Copy invite link/ })).toBeNull();
  expect(panel().textContent).not.toMatch(/@/);
});

test("the owner's row says Owner after You, for the owner; Remove is still on the others only", async () => {
  await open({ members: [samRow, noor] });
  const own = rows()[0]!;
  const tags = Array.from(own.querySelectorAll("[class*=tag]")).map((tag) => tag.textContent);
  expect(tags).toEqual(["You", "Owner"]);
  expect(within(rows()[1]!).queryByText("Owner")).toBeNull();
  expect(within(rows()[1]!).queryByText("You")).toBeNull();
});

test("an ordinary member sees Owner on the owner's row and You on their own, and nothing else on the rows", async () => {
  // Noor is the viewer; Sam, who created the household, is the owner.
  await open({ members: [samRow, noor] }, {}, notSam);
  expect(within(rows()[0]!).getByText("Owner")).toBeVisible();
  expect(within(rows()[0]!).queryByText("You")).toBeNull();
  expect(within(rows()[1]!).getByText("You")).toBeVisible();
  expect(within(rows()[1]!).queryByText("Owner")).toBeNull();
  expect(within(panel()).queryByRole("button", { name: /^Remove / })).toBeNull();
  // The accessible name of the row reads the tag as text, after the name.
  expect(rows()[0]!.textContent).toBe("SSamOwner");
});

test("the panel is the second, before Household and Language", async () => {
  await open();
  expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
    "Rooms",
    "Members",
    "Household",
    "Language",
    "Time format",
    "Agents",
    "Devices",
  ]);
});

test("a member who is not the owner sees the list only, and no invites are even asked for", async () => {
  await open({ members: [samRow, noor] }, {}, notSam);
  expect(rows()).toHaveLength(2);
  expect(within(panel()).getByText("You")).toBeVisible();
  expect(within(panel()).queryByRole("button")).toBeNull();
  expect(within(panel()).queryByLabelText("Name")).toBeNull();
  expect(within(panel()).queryByText("Add a member")).toBeNull();
  await act(async () => {});
  expect(count("GET /api/v1/invites")).toBe(0);
});

test("a waiting invite is listed after the members, with its email, when its link stops working, and its two keys", async () => {
  await open({ invites: [kim, robin] });
  expect(rows()).toHaveLength(4);
  const row = rows()[2]!;
  expect(within(row).getByText("Kim")).toBeVisible();
  expect(within(row).getByText("Invited")).toBeVisible();
  expect(within(row).getByText("kim@example.com")).toBeVisible();
  expect(within(row).getByText(/Link good until .*10 January 2099/)).toBeVisible();
  expect(within(row).getByRole("button", { name: "Send again to Kim" })).toHaveTextContent("Send again");
  expect(within(row).getByRole("button", { name: "Withdraw the invite for Kim" })).toHaveTextContent("Withdraw");
  expect(within(rows()[3]!).getByText("The link has run out.")).toBeVisible();
  expect(within(rows()[3]!).queryByText(/Link good until/)).toBeNull();
});

test("adding a member sends the trimmed name and email, empties the form, puts focus back on the name and says it", async () => {
  const { user } = await open({}, (state) => ({
    "POST /api/v1/invites": async (request) => {
      const body = (await request.json()) as { name: string; email: string };
      const invite = { ...kim, name: body.name, email: body.email };
      state.invites.push(invite);
      return json(201, invite);
    },
  }));
  expect(within(panel()).getByText("They will get an email with a link to join.")).toBeVisible();
  await fill(user, "  Kim ", " kim@example.com ");
  await user.click(addKey());
  expect(await within(panel()).findByText("kim@example.com")).toBeVisible();
  expect(server.bodies["POST /api/v1/invites"]).toEqual([{ name: "Kim", email: "kim@example.com", password }]);
  expect(nameField()).toHaveValue("");
  expect(emailField()).toHaveValue("");
  expect(passwordField()).toHaveValue("");
  expect(nameField()).toHaveFocus();
  expect(await within(panel()).findByText("Kim invited. An email with a link is on its way.")).toBeInTheDocument();
});

test.each([
  ["invalid_name", 422, "A name needs at least one visible character, up to 80.", "name"],
  ["invalid_email", 422, "That does not look like an email address.", "email"],
  ["already_invited", 409, "Already invited. Use Send again on their invite.", "email"],
  ["household_full", 409, "A household holds up to five people for now.", "email"],
  ["too_many_requests", 429, "Too many invites sent just now. Wait a little and try again.", "email"],
  ["invite_daily_limit", 429, "No more invites can be sent from this household today. Try again tomorrow.", "email"],
  ["invite_mail_paused", 429, "Invite emails are paused for a little while. Try again in an hour.", "email"],
  ["a_new_limit", 429, "Too many invites sent just now. Wait a little and try again.", "email"],
  ["unavailable", 503, "Mail cannot go out right now, said the server.", "email"],
  ["internal", 500, "That did not work. Try again in a moment.", "email"],
])("adding: %s shows its note at the field, keeps what was typed and the focus", async (code, status, note, field) => {
  const { user } = await open(
    {},
    { "POST /api/v1/invites": () => refusal(status, code, "Mail cannot go out right now, said the server.") },
  );
  await fill(user, "Kim", "kim@example.com");
  await user.click(addKey());
  expect(await within(panel()).findByText(note)).toBeInTheDocument();
  expect(nameField()).toHaveValue("Kim");
  expect(emailField()).toHaveValue("kim@example.com");
  expect(field === "name" ? nameField() : emailField()).toHaveFocus();
  if (code === "invalid_name") expect(nameField()).toHaveAccessibleDescription(note);
  if (code === "invalid_email" || code === "already_invited") {
    expect(emailField()).toBeInvalid();
    expect(emailField()).toHaveAccessibleDescription(expect.stringContaining(note));
  }
  await user.type(code === "invalid_name" ? nameField() : emailField(), "m"); // typing again takes the note away
  expect(within(panel()).queryByText(note)).toBeNull();
});

test("adding with a field left empty says so without a request", async () => {
  const { user } = await open();
  await user.click(addKey());
  expect(
    await within(panel()).findByText("A name needs at least one visible character, up to 80."),
  ).toBeInTheDocument();
  expect(nameField()).toHaveFocus();
  await user.type(nameField(), "Kim");
  await user.click(addKey());
  expect(await within(panel()).findByText("That does not look like an email address.")).toBeInTheDocument();
  expect(emailField()).toHaveFocus();
  expect(count("POST /api/v1/invites")).toBe(0);
});

describe("the password, asked again", () => {
  const note = "That password isn't right. Check it and try again.";
  const wrong = () => refusal(422, "wrong_password", note);

  test("the form has a required password field, last before the key, with the line under it", async () => {
    await open();
    const field = passwordField();
    expect(field).toHaveAttribute("type", "password");
    expect(field).toHaveAttribute("autocomplete", "current-password");
    expect(field).toHaveAccessibleDescription("Asked again because this opens a new way into your household.");
    expect(emailField().compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(field.compareDocumentPosition(addKey()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test("left empty it is asked for at the field with nothing sent; too long it is refused the way the other screens do", async () => {
    const { user } = await open();
    await user.type(nameField(), "Kim");
    await user.type(emailField(), "kim@example.com");
    await user.click(addKey());
    expect(await within(panel()).findByText("Type your password to go on.")).toBeVisible();
    expect(passwordField()).toHaveFocus();
    expect(passwordField()).toBeInvalid();
    await user.type(passwordField(), "x".repeat(257));
    await user.click(addKey());
    expect(await within(panel()).findByText("That password is too long. Use at most 256 characters.")).toBeVisible();
    expect(count("POST /api/v1/invites")).toBe(0);
  });

  test("a wrong password shows the plain note at the field, empties it, focuses it, keeps the rest and adds nothing", async () => {
    const { user, state, socket } = await open({}, { "POST /api/v1/invites": wrong });
    await user.type(nameField(), "Kim");
    await user.type(emailField(), "kim@example.com");
    await user.type(passwordField(), "not it");
    await user.click(addKey());
    expect(await within(panel()).findByText(note)).toBeVisible();
    expect(passwordField()).toHaveValue("");
    expect(passwordField()).toHaveFocus();
    expect(passwordField()).toHaveAccessibleDescription(expect.stringContaining(note));
    expect(nameField()).toHaveValue("Kim");
    expect(emailField()).toHaveValue("kim@example.com");
    expect(state.invites).toEqual([]);
    expect(within(panel()).queryByText("Kim invited. An email with a link is on its way.")).toBeNull();
    // Still signed in: the screen stays and the live connection stays.
    expect(screen.getByRole("heading", { level: 1, name: "House" })).toBeVisible();
    expect(socket.closedByApp).toBe(false);
    await user.type(passwordField(), "p");
    expect(within(panel()).queryByText(note)).toBeNull();
  });

  test("a wait answer shows the usual wait note at the field, no count, no way to a forgotten password", async () => {
    const wait = "Too many tries. Wait a little and try again.";
    const { user } = await open({}, { "POST /api/v1/invites": () => refusal(429, "too_many_attempts", wait) });
    await fill(user, "Kim", "kim@example.com");
    await user.click(addKey());
    expect(await within(panel()).findByText(wait)).toBeVisible();
    expect(passwordField()).toHaveFocus();
    expect(passwordField()).toHaveValue("");
    expect(nameField()).toHaveValue("Kim");
    expect(within(panel()).queryByRole("link")).toBeNull();
    expect(panel().textContent).not.toMatch(/\d+ tries|attempt/i);
    expect(screen.getByRole("heading", { level: 1, name: "House" })).toBeVisible();
  });

  test("the right password after a wrong one sends the invite, and the password is emptied and in no cache", async () => {
    let answers = 0;
    const { user, client } = await open({}, (state) => ({
      "POST /api/v1/invites": () => {
        if (++answers === 1) return wrong();
        state.invites.push(kim);
        return json(201, kim);
      },
    }));
    await user.type(nameField(), "Kim");
    await user.type(emailField(), "kim@example.com");
    await user.type(passwordField(), "not it");
    await user.click(addKey());
    await within(panel()).findByText(note);
    await user.type(passwordField(), password);
    await user.click(addKey());
    expect(await within(panel()).findByText("Kim invited. An email with a link is on its way.")).toBeInTheDocument();
    expect(passwordField()).toHaveValue("");
    expect(server.bodies["POST /api/v1/invites"]!.map((body) => (body as { password: string }).password)).toEqual([
      "not it",
      password,
    ]);
    const caches = JSON.stringify([
      client
        .getQueryCache()
        .getAll()
        .map((query) => [query.queryKey, query.state.data, query.state.error]),
      client
        .getMutationCache()
        .getAll()
        .map((mutation) => [mutation.options.mutationKey, mutation.state]),
    ]);
    expect(caches).not.toContain(password);
    expect(caches).not.toContain("not it");
    expect(window.location.href).not.toContain(password);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(password);
  });

  test("an unexpected failure is reported once, as the error alone; a refusal the server meant is not reported", async () => {
    let answers = 0;
    const { user } = await open(
      {},
      { "POST /api/v1/invites": () => (++answers === 1 ? refusal(500, "internal") : wrong()) },
    );
    await fill(user, "Kim", "kim@example.com");
    await user.click(addKey());
    expect(await within(panel()).findByText("That did not work. Try again in a moment.")).toBeVisible();
    expect(reportError).toHaveBeenCalledTimes(1);
    const [error, context] = vi.mocked(reportError).mock.calls[0]!;
    expect(context).toBe("invite");
    expect(JSON.stringify([error, context, String(error)])).not.toContain(password);
    await user.type(passwordField(), password);
    await user.click(addKey());
    expect(await within(panel()).findByText(note)).toBeVisible();
    expect(reportError).toHaveBeenCalledTimes(1);
  });

  test("the lists are read again after a refused invite as well as after one that went through", async () => {
    const { user } = await open({}, { "POST /api/v1/invites": () => refusal(409, "already_invited") });
    expect(count("GET /api/v1/members")).toBe(1);
    expect(count("GET /api/v1/invites")).toBe(1);
    await fill(user, "Kim", "kim@example.com");
    await user.click(addKey());
    await within(panel()).findByText(/already/i);
    await waitFor(() => expect(count("GET /api/v1/members")).toBe(2));
    expect(count("GET /api/v1/invites")).toBe(2);
  });

  test("an answer that arrives after the browser signed in as someone else reads nothing again for them", async () => {
    const bea: Me = {
      ...sam,
      member: { ...sam.member, id: "0198a000-0000-7000-8000-0000000000b1", name: "Bea", email: "bea@example.com" },
    };
    const wait = held(() => json(201, kim));
    let current: Me | null = sam;
    const { user } = await open(
      {},
      {
        "GET /api/v1/me": () => (current ? json(200, current) : notSignedIn()),
        "POST /api/v1/invites": wait.handler,
        "DELETE /api/v1/session": () => {
          current = null;
          return noContent();
        },
        "POST /api/v1/session": () => {
          current = bea;
          return json(200, bea);
        },
      },
    );
    await fill(user, "Kim", "kim@example.com");
    await user.click(addKey());
    await waitFor(() => expect(count("POST /api/v1/invites")).toBe(1));
    await user.click(screen.getAllByRole("button", { name: "Sign out" })[0]!);
    await screen.findByRole("heading", { level: 1, name: "Welcome home" });
    await user.type(screen.getByLabelText("Email"), "bea@example.com");
    await user.type(screen.getByLabelText("Password"), "correct horse");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    await user.click(screen.getAllByRole("link", { name: "House" })[0]!);
    await within(await screen.findByRole("region", { name: "Members" })).findByText("Noor");
    await waitFor(() => expect(count("GET /api/v1/invites")).toBeGreaterThanOrEqual(2));
    const members = count("GET /api/v1/members");
    const invites = count("GET /api/v1/invites");
    wait.release();
    await act(async () => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(count("GET /api/v1/members")).toBe(members);
    expect(count("GET /api/v1/invites")).toBe(invites);
  });

  test("Send again sends no password, and the form does not ask for one", async () => {
    const { user } = await open(
      { invites: [kim] },
      { [`POST /api/v1/invites/${kim.id}/resend`]: () => json(200, kim) },
    );
    await user.click(within(panel()).getByRole("button", { name: "Send again to Kim" }));
    await waitFor(() => expect(count(`POST /api/v1/invites/${kim.id}/resend`)).toBe(1));
    expect(server.bodies[`POST /api/v1/invites/${kim.id}/resend`]).toEqual([undefined]);
  });
});

test("one press, one request: a double click on Add member, and Enter twice, send one invite while it is busy", async () => {
  const wait = held(() => json(201, kim));
  const { user } = await open({}, { "POST /api/v1/invites": wait.handler });
  await fill(user, "Kim", "kim@example.com");
  pressTwice(addKey());
  expect(addKey()).toHaveAttribute("aria-disabled", "true");
  expect(emailField()).toHaveAttribute("readonly");
  await user.click(addKey());
  await user.keyboard("{Enter}{Enter}");
  expect(count("POST /api/v1/invites")).toBe(1);
  wait.release();
  await waitFor(() => expect(addKey()).not.toHaveAttribute("aria-disabled"));
  expect(count("POST /api/v1/invites")).toBe(1);
});

test("Send again sends once however often it is pressed, keeps focus on the key, and says it was sent", async () => {
  const wait = held(() => json(200, { ...kim, expires_at: "2099-02-01T12:00:00Z" }));
  const { user, state } = await open({ invites: [kim] }, { [`POST /api/v1/invites/${kim.id}/resend`]: wait.handler });
  const key = await within(panel()).findByRole("button", { name: "Send again to Kim" });
  key.focus();
  pressTwice(key);
  expect(key).toHaveAttribute("aria-disabled", "true");
  expect(key).toHaveFocus();
  await user.keyboard("{Enter}");
  state.invites = [{ ...kim, expires_at: "2099-02-01T12:00:00Z" }];
  wait.release();
  expect(await within(panel()).findByText("Invite sent again to Kim.")).toBeInTheDocument();
  await within(panel()).findByText(/1 February 2099/);
  expect(count(`POST /api/v1/invites/${kim.id}/resend`)).toBe(1);
  expect(key).toHaveFocus();
  expect(key).not.toHaveAttribute("aria-disabled");
});

test.each([
  [429, "too_many_requests", "Too many invites sent just now. Wait a little and try again."],
  [429, "invite_daily_limit", "No more invites can be sent from this household today. Try again tomorrow."],
  [429, "invite_mail_paused", "Invite emails are paused for a little while. Try again in an hour."],
  [429, "a_new_limit", "Too many invites sent just now. Wait a little and try again."],
  [404, "invite_not_found", "That invite isn't waiting anymore."],
  [503, "unavailable", "Server words."],
  [500, "internal", "That did not work. Try again in a moment."],
])("Send again refused (%i %s) says so plainly", async (status, code, note) => {
  await open({ invites: [kim] }, { [`POST /api/v1/invites/${kim.id}/resend`]: () => refusal(status, code) });
  await user_click("Send again to Kim");
  expect(await within(panel()).findByText(note)).toBeInTheDocument();
});
async function user_click(name: string) {
  await userEvent.click(await within(panel()).findByRole("button", { name }));
}

test("Withdraw is immediate, without a dialog, sends once, and puts focus on the next invite's key", async () => {
  const wait = held(noContent);
  const { state } = await open({ invites: [kim, robin] }, { [`DELETE /api/v1/invites/${kim.id}`]: wait.handler });
  const key = await within(panel()).findByRole("button", { name: "Withdraw the invite for Kim" });
  pressTwice(key);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(key).toHaveAttribute("aria-disabled", "true");
  state.invites = [robin];
  wait.release();
  await waitFor(() => expect(within(panel()).queryByText("Kim")).toBeNull());
  expect(count(`DELETE /api/v1/invites/${kim.id}`)).toBe(1);
  expect(within(panel()).getByRole("button", { name: "Send again to Robin" })).toHaveFocus();
  expect(await within(panel()).findByText("Invite for Kim withdrawn.")).toBeInTheDocument();
});

test("withdrawing the last invite puts focus on the name field", async () => {
  const { user, state } = await open({ invites: [kim] }, { [`DELETE /api/v1/invites/${kim.id}`]: noContent });
  state.invites = [];
  await user.click(await within(panel()).findByRole("button", { name: "Withdraw the invite for Kim" }));
  await waitFor(() => expect(within(panel()).queryByText("Kim")).toBeNull());
  await waitFor(() => expect(nameField()).toHaveFocus());
});

test("Remove asks first, naming the member, and says what happens to them and to their tasks", async () => {
  const { user } = await open({}, { [`DELETE /api/v1/members/${noor.id}`]: noContent });
  await user.click(within(panel()).getByRole("button", { name: "Remove Noor" }));
  const dialog = screen.getByRole("dialog", { name: "Remove Noor?" });
  expect(dialog).toHaveTextContent(
    "Noor will no longer be able to sign in. Their tasks stay, with nobody on them. This cannot be undone.",
  );
  expect(within(dialog).getByRole("button", { name: "Keep member" })).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(count(`DELETE /api/v1/members/${noor.id}`)).toBe(0);
  expect(within(panel()).getByRole("button", { name: "Remove Noor" })).toHaveFocus();
});

test("confirming removes the member with one request however often it is pressed, then focus goes to the next Remove key", async () => {
  const wait = held(noContent);
  const { user, state } = await open(
    { members: [samRow, noor, lee] },
    { [`DELETE /api/v1/members/${noor.id}`]: wait.handler },
  );
  await user.click(within(panel()).getByRole("button", { name: "Remove Noor" }));
  const confirm = within(screen.getByRole("dialog")).getByRole("button", { name: "Remove member" });
  pressTwice(confirm);
  await user.keyboard("{Escape}"); // not while the request is on its way
  expect(screen.getByRole("dialog")).toBeVisible();
  state.members = [samRow, lee];
  wait.release();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(within(panel()).queryByText("Noor")).toBeNull());
  expect(count(`DELETE /api/v1/members/${noor.id}`)).toBe(1);
  expect(within(panel()).getByRole("button", { name: "Remove Lee" })).toHaveFocus();
  expect(await within(panel()).findByText("Noor removed.")).toBeInTheDocument();
});

test.each([
  [409, "owner_cannot_be_removed", "That did not work. Try again in a moment."],
  [403, "not_household_owner", "That did not work. Try again in a moment."],
  [503, "unavailable", "Server words."],
  [500, "internal", "That did not work. Try again in a moment."],
])("a refused removal (%i %s) keeps the dialog open with a plain note", async (status, code, note) => {
  const { user } = await open({}, { [`DELETE /api/v1/members/${noor.id}`]: () => refusal(status, code) });
  await user.click(within(panel()).getByRole("button", { name: "Remove Noor" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove member" }));
  expect(await within(screen.getByRole("dialog")).findByText(note)).toBeInTheDocument();
  expect(within(panel()).getByText("Noor")).toBeInTheDocument();
});

test("a member already gone counts as removed", async () => {
  const { user, state } = await open(
    {},
    { [`DELETE /api/v1/members/${noor.id}`]: () => refusal(404, "member_not_found") },
  );
  state.members = [samRow];
  await user.click(within(panel()).getByRole("button", { name: "Remove Noor" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove member" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(within(panel()).queryByText("Noor")).toBeNull());
});

test("members.changed reads the members again, and what was typed in the add form is kept", async () => {
  const { user, state, socket } = await open();
  await fill(user, "Ki", "ki@exa");
  state.members = [samRow, noor, lee];
  signal(socket, "members.changed");
  expect(await within(panel()).findByText("Lee")).toBeVisible();
  expect(nameField()).toHaveValue("Ki");
  expect(emailField()).toHaveValue("ki@exa");
  expect(count("GET /api/v1/members")).toBe(2);
});

test("a member removed elsewhere leaves the list, and an open dialog about them closes by itself", async () => {
  const { user, state, socket } = await open();
  await user.click(within(panel()).getByRole("button", { name: "Remove Noor" }));
  state.members = [samRow];
  signal(socket, "members.changed");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(within(panel()).queryByText("Noor")).toBeNull();
  expect(nameField()).toHaveFocus();
});

test("invites.changed reads the waiting invites again, and an invite used to join moves to the members", async () => {
  const { state, socket } = await open({ invites: [kim] });
  await within(panel()).findByText("Kim");
  state.invites = [];
  state.members = [
    samRow,
    noor,
    { id: "0198a000-0000-7000-8000-000000000013", name: "Kim", colour: "violet", owner: false },
  ];
  signal(socket, "invites.changed");
  signal(socket, "members.changed");
  await waitFor(() => expect(within(panel()).queryByText("Invited")).toBeNull());
  expect(within(panel()).getByText("Kim")).toBeVisible();
  expect(rows()).toHaveLength(3);
  expect(count("GET /api/v1/invites")).toBe(2);
});

test("a member who is not the owner never asks for invites, even when told they changed", async () => {
  const { socket } = await open({}, {}, notSam);
  signal(socket, "invites.changed");
  await act(async () => {});
  expect(count("GET /api/v1/invites")).toBe(0);
});

test("a member removed while signed in is dropped to sign-in by session.ended", async () => {
  let removed = false;
  const { socket } = await open({}, { "GET /api/v1/me": () => (removed ? notSignedIn() : json(200, notSam)) }, notSam);
  removed = true; // the browser is signed out of the household
  signal(socket, "session.ended");
  expect(await screen.findByRole("heading", { level: 1, name: "Welcome home" })).toBeVisible();
  expect(screen.queryByRole("region", { name: "Members" })).toBeNull();
});

test("the members' list that cannot be loaded offers to try again", async () => {
  server = mockSession(sam, {
    "GET /api/v1/members": () => refusal(500, "internal"),
    "GET /api/v1/invites": () => json(200, []),
  });
  renderApp("/house");
  const retry = await within(await screen.findByRole("region", { name: "Members" })).findByRole("button", {
    name: "Try again",
  });
  expect(retry).toBeVisible();
});

describe("review round 1", () => {
  test("a failed invites read says so with a Try again key, keeps the members and the draft, and recovers", async () => {
    let answers = 0;
    const { user, state } = await open({ invites: [kim] }, (state) => ({
      "GET /api/v1/invites": () => (++answers === 1 ? refusal(500, "internal") : json(200, state.invites)),
    }));
    expect(await within(panel()).findByText("The waiting invites could not be loaded.")).toBeVisible();
    expect(within(panel()).getByText("Noor")).toBeVisible();
    await user.type(nameField(), "Ki");
    await user.click(within(panel()).getByRole("button", { name: "Try again" }));
    expect(await within(panel()).findByText("kim@example.com")).toBeVisible();
    expect(within(panel()).queryByText("The waiting invites could not be loaded.")).toBeNull();
    expect(nameField()).toHaveValue("Ki");
    expect(state.invites).toHaveLength(1);
  });

  test("a failed invites read is not shown to a member who is not the owner (nothing was asked)", async () => {
    await open({}, {}, notSam);
    expect(within(panel()).queryByText("The waiting invites could not be loaded.")).toBeNull();
  });

  test("the retry of a failed members list keeps its key and focus while the read is on its way, then focus goes on", async () => {
    const wait = held(() => json(200, [samRow, noor]));
    let answers = 0;
    server = mockSession(sam, {
      "GET /api/v1/members": () => (++answers === 1 ? refusal(500, "internal") : wait.handler()),
      "GET /api/v1/invites": () => json(200, []),
    });
    renderApp("/house");
    const retry = await within(await screen.findByRole("region", { name: "Members" })).findByRole("button", {
      name: "Try again",
    });
    await userEvent.click(retry);
    await userEvent.click(retry);
    expect(count("GET /api/v1/members")).toBe(2);
    expect(retry).toBeInTheDocument();
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "true");
    wait.release();
    await within(panel()).findByText("Noor");
    expect(nameField()).toHaveFocus();
  });

  test("a reconnect reads the invites again even when the first read was still on its way", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(Math, "random").mockReturnValue(1);
    try {
      let asked = 0;
      const wait = held(() => json(200, []));
      const { state, socket } = await open({}, (state) => ({
        "GET /api/v1/invites": () => (++asked === 1 ? wait.handler() : json(200, state.invites)),
      }));
      act(() => socket.drop());
      state.invites = [kim]; // added on another device while this one was away
      await act(() => vi.advanceTimersByTimeAsync(1000));
      const back = FakeWebSocket.all[1]!;
      act(() => back.open());
      act(() => back.receive({ type: "hello", version: "dev" }));
      wait.release();
      expect(await within(panel()).findByText("kim@example.com")).toBeVisible();
      expect(count("GET /api/v1/invites")).toBe(2);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  test("a withdrawal that answers late does not take focus from the field the owner went on to", async () => {
    const wait = held(noContent);
    const { user, state } = await open({ invites: [kim] }, { [`DELETE /api/v1/invites/${kim.id}`]: wait.handler });
    await user.click(await within(panel()).findByRole("button", { name: "Withdraw the invite for Kim" }));
    await user.click(emailField());
    await user.keyboard("a@b");
    state.invites = [];
    wait.release();
    await waitFor(() => expect(within(panel()).queryByText("Kim")).toBeNull());
    expect(emailField()).toHaveFocus();
    expect(emailField()).toHaveValue("a@b");
  });

  test("adding a member that answers late does not take focus from where the owner went on to", async () => {
    const wait = held(() => json(201, robin));
    const { user } = await open({ invites: [kim] }, { "POST /api/v1/invites": wait.handler });
    await fill(user, "Robin", "robin@example.com");
    await user.click(addKey());
    const elsewhere = await within(panel()).findByRole("button", { name: "Send again to Kim" });
    elsewhere.focus();
    wait.release();
    await waitFor(() => expect(addKey()).not.toHaveAttribute("aria-disabled"));
    expect(elsewhere).toHaveFocus();
  });

  test("a member removed elsewhere while this window's removal is on its way closes the dialog when that answers", async () => {
    const wait = held(() => refusal(503, "unavailable"));
    const { user, state, socket } = await open({}, { [`DELETE /api/v1/members/${noor.id}`]: wait.handler });
    await user.click(within(panel()).getByRole("button", { name: "Remove Noor" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove member" }));
    state.members = [samRow];
    signal(socket, "members.changed");
    await waitFor(() => expect(within(panel()).queryByText("Noor")).toBeNull());
    expect(screen.getByRole("dialog")).toBeVisible();
    wait.release();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(nameField()).toHaveFocus();
  });

  test("the wait note goes away when another invite is sent again, or one is added", async () => {
    let tries = 0;
    const { user, state } = await open({ invites: [kim] }, (state) => ({
      [`POST /api/v1/invites/${kim.id}/resend`]: () =>
        ++tries === 1 ? refusal(429, "too_many_requests") : json(200, kim),
      "POST /api/v1/invites": () => {
        state.invites.push(robin);
        return json(201, robin);
      },
    }));
    const note = "Too many invites sent just now. Wait a little and try again.";
    await user.click(await within(panel()).findByRole("button", { name: "Send again to Kim" }));
    expect(await within(panel()).findByText(note)).toBeVisible();
    await user.click(within(panel()).getByRole("button", { name: "Send again to Kim" }));
    await waitFor(() => expect(within(panel()).queryByText(note)).toBeNull());
    tries = 0;
    await user.click(within(panel()).getByRole("button", { name: "Send again to Kim" }));
    expect(await within(panel()).findByText(note)).toBeVisible();
    await fill(user, "Robin", "robin@example.com");
    await user.click(addKey());
    await waitFor(() => expect(within(panel()).queryByText(note)).toBeNull());
    expect(state.invites).toHaveLength(2);
  });

  test("a waiting invite's mark sits at the top of its row", () => {
    const css = readFileSync(resolve(__dirname, "MembersPanel.module.css"), "utf8");
    expect(css).toMatch(/\.waiting \.mark\s*\{[^}]*align-self:\s*flex-start/);
  });
});

describe("review round 2", () => {
  test("with both lists failed, retrying one keeps focus on the page when it recovers while the other stays failed", async () => {
    const wait = held(() => json(200, [samRow, noor]));
    let answers = 0;
    server = mockSession(sam, {
      "GET /api/v1/members": () => (++answers === 1 ? refusal(500, "internal") : wait.handler()),
      "GET /api/v1/invites": () => refusal(500, "internal"),
    });
    renderApp("/house");
    await within(await screen.findByRole("region", { name: "Members" })).findByText(
      "The waiting invites could not be loaded.",
    );
    const members = within(panel()).getAllByRole("button", { name: "Try again" })[0]!;
    await userEvent.click(members);
    expect(members).toHaveFocus();
    wait.release();
    await within(panel()).findByText("Noor");
    expect(within(panel()).getByText("The waiting invites could not be loaded.")).toBeVisible();
    expect(document.body).not.toHaveFocus();
    expect(nameField()).toHaveFocus();
  });

  test("a wait note from an earlier Send again does not appear after a later add succeeded", async () => {
    const wait = held(() => refusal(429, "too_many_requests"));
    const { user } = await open({ invites: [kim] }, (state) => ({
      [`POST /api/v1/invites/${kim.id}/resend`]: wait.handler,
      "POST /api/v1/invites": async (request) => {
        const body = (await request.json()) as { name: string; email: string };
        const invite = { ...robin, id: "0198c000-0000-7000-8000-000000000023", name: body.name, email: body.email };
        state.invites.push(invite);
        return json(201, invite);
      },
    }));
    await user.click(await within(panel()).findByRole("button", { name: "Send again to Kim" }));
    await fill(user, "Lou", "lou@example.com");
    await user.click(addKey());
    expect(await within(panel()).findByText("lou@example.com")).toBeVisible();
    wait.release();
    await waitFor(() =>
      expect(within(panel()).getByRole("button", { name: "Send again to Kim" })).not.toHaveAttribute("aria-disabled"),
    );
    expect(within(panel()).queryByText(/Wait a little/)).toBeNull();
  });
});

test("who is the owner follows the members' live message without a reload", async () => {
  const { state, socket } = await open({ members: [samRow, noor] });
  expect(within(rows()[0]!).getByText("Owner")).toBeVisible();
  state.members = [
    { ...samRow, owner: false },
    { ...noor, owner: true },
  ];
  signal(socket, "members.changed");
  await waitFor(() => expect(within(rows()[1]!).getByText("Owner")).toBeVisible());
  expect(within(rows()[0]!).queryByText("Owner")).toBeNull();
});
