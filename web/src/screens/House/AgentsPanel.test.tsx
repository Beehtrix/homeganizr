import { focusManager } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FakeWebSocket } from "../../test/fakeWebSocket";
import { catalogue, kitchen, openSettings, type AgentSettings, type AgentToken } from "../../test/agents";
import { agentKeys } from "../../agents/queries";
import { RetryKey } from "./AgentLimits";
import { endSession, sessionKeys } from "../../session/queries";
import { json, mockSession, renderApp, sam, type Me } from "../../test/server";
import { reportError } from "../../lib/report-error";

vi.mock("../../lib/report-error", async (original) => ({
  ...(await original<typeof import("../../lib/report-error")>()),
  reportError: vi.fn(),
}));
beforeEach(() => vi.mocked(reportError).mockClear());

const settingsPath = "GET /api/v1/agent-settings";
const patch = "PATCH /api/v1/agent-settings";
const tokensPath = "GET /api/v1/agent-tokens";
const create = "POST /api/v1/agent-tokens";
const revokePath = (token: AgentToken) => `DELETE /api/v1/agent-tokens/${token.id}`;
const noContent = () => new Response(null, { status: 204 });
const refusal = (status: number, code: string, message: string) => json(status, { code, message });

const notOwner: Me = {
  ...sam,
  member: { ...sam.member, id: "0198a000-0000-7000-8000-000000000011", name: "Noor", owner: false },
};
// Made at run time: no token-shaped value is ever written into the repository.
const secret = `hgz_${Array.from(crypto.getRandomValues(new Uint8Array(20)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;

let server: ReturnType<typeof mockSession>;
afterEach(() => {
  server.restore();
  localStorage.clear();
  sessionStorage.clear();
});

type Handlers = NonNullable<Parameters<typeof mockSession>[1]>;
type State = { settings: AgentSettings; tokens: AgentToken[] };

/** The House screen as `me` sees it, with the household's limits and the member's tokens on the server, its live socket open. */
async function open(initial: Partial<State> = {}, extra: Handlers | ((state: State) => Handlers) = {}, me: Me = sam) {
  const state: State = { settings: openSettings, tokens: [], ...initial };
  server = mockSession(me, {
    [settingsPath]: () => json(200, state.settings),
    [tokensPath]: () => json(200, state.tokens),
    [patch]: async (request) => {
      const body = (await request.json()) as { enabled?: boolean; switch_off?: string[]; switch_on?: string[] };
      const off = new Set(state.settings.disabled_tools);
      body.switch_off?.forEach((name) => off.add(name));
      body.switch_on?.forEach((name) => off.delete(name));
      state.settings = {
        ...state.settings,
        enabled: body.enabled ?? state.settings.enabled,
        disabled_tools: catalogue.map((tool) => tool.name).filter((name) => off.has(name)),
        version: state.settings.version + 1,
      };
      return json(200, state.settings);
    },
    ...(typeof extra === "function" ? extra(state) : extra),
  });
  const view = renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
  const socket = FakeWebSocket.all[0]!;
  act(() => socket.open());
  await within(limits()).findByText("What agents may do");
  await within(limits()).findAllByText(/^Agents (can|cannot) use the household/);
  return { state, socket, user: userEvent.setup(), ...view };
}
const panel = () => screen.getByRole("region", { name: "Agents" });
const limits = () => screen.getByRole("region", { name: "Household" });
const count = (key: string) => server.requests.filter((request) => request === key).length;
const master = () => within(limits()).getByRole("switch", { name: "Agents can use the household" });
const formSwitch = (name: string) => within(panel()).getByRole("switch", { name });
const toolSwitch = (name: string) => within(limits()).getByRole("switch", { name });
/** Index 0 is the limits' key (Household panel); index 1 is the new-token form's "Choose tools" (Agents panel). */
const disclosure = (index: number) =>
  index === 0
    ? within(limits()).getByRole("button", { name: /^Choose allowed tools$|^See tools$/ })
    : within(panel()).getByRole("button", { name: "Choose tools" });
const signal = (socket: FakeWebSocket, type: string) => act(() => socket.receive({ type }));
const pressTwice = (element: HTMLElement) =>
  act(() => {
    element.click();
    element.click();
  });
const nameField = () => within(panel()).getByLabelText("Name");
const password = "correct horse";
const passwordField = () => within(panel()).getByLabelText("Your password");
const createKey = () => within(panel()).getByRole("button", { name: "Create token" });
const accessKey = (name: string) => within(panel()).getByRole("radio", { name });
/** Answers only when told to, so that the first request is still pending at the second press. */
function held(answer: () => Response) {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { release: () => release(), handler: async () => (await wait, answer()) };
}

test("the Agents panel holds the tokens and the new-token form, and says where the limits are", async () => {
  await open();
  const headings = within(panel())
    .getAllByRole("heading", { level: 3 })
    .map((h) => h.textContent);
  expect(headings).toEqual(["Your tokens", "New token"]);
  expect(
    within(panel()).getByText("The household's limits on what agents may do are in the Household panel."),
  ).toBeVisible();
  expect(within(limits()).getByText("What agents may do")).toBeVisible();
  expect(within(panel()).getByText("You have no tokens yet. Make one below to give an agent access.")).toBeVisible();
});

describe("the household's limits", () => {
  test("the owner has a switch for agent access as a whole, and one per tool under the four groups, behind Choose tools", async () => {
    const { user } = await open();
    expect(master()).toBeChecked();
    expect(within(limits()).queryByRole("switch", { name: "Read Now" })).toBeNull();
    await user.click(disclosure(0));
    expect(disclosure(0)).toHaveAttribute("aria-expanded", "true");
    expect(
      Array.from(limits().querySelectorAll("legend"))
        .map((legend) => legend.textContent)
        .slice(0, 4),
    ).toEqual(["Reading", "Tasks", "Rooms", "You"]);
    expect(toolSwitch("Complete a task")).toBeChecked();
    expect(toolSwitch("Read Now")).toBeChecked();
    expect(within(limits()).queryByText("get_now")).toBeNull();
    expect(within(limits()).queryByText("complete_occurrence")).toBeNull();
  });

  test("a member who is not the owner reads the same facts in plain words, with no switch to press", async () => {
    const { user } = await open(
      { settings: { ...openSettings, disabled_tools: ["delete_task", "delete_room"] } },
      {},
      notOwner,
    );
    expect(within(limits()).getByText(/^Agents can use the household\./)).toBeVisible();
    expect(
      within(limits()).getByText(/Switched off: .*Delete a task.*Only the owner of the household changes this\./),
    ).toBeVisible();
    expect(within(limits()).queryAllByRole("switch")).toHaveLength(0);
    await user.click(disclosure(0));
    expect(within(limits()).getByRole("button", { name: "See tools" })).toHaveAttribute("aria-expanded", "true");
    const row = within(limits()).getByText("Delete a task", { selector: "span[class*=toolName]" }).closest("li")!;
    expect(within(row).getByText("Switched off")).toBeVisible();
    expect(within(within(limits()).getByText("Read Now").closest("li")!).getByText("Allowed")).toBeVisible();
    expect(within(limits()).queryAllByRole("switch")).toHaveLength(0);
    await act(async () => {});
    expect(count(patch)).toBe(0);
  });

  test("switching agent access off saves at once, says so, shows the plain line and keeps the tool switches as stored", async () => {
    const { user, state } = await open({ settings: { ...openSettings, disabled_tools: ["delete_task"] } });
    await user.click(master());
    expect(await within(limits()).findByText(/Agents cannot use the household right now/)).toBeVisible();
    expect(server.bodies[patch]).toEqual([{ enabled: false }]);
    expect(state.settings.enabled).toBe(false);
    expect(await screen.findByText("Agent access switched off.")).toBeInTheDocument();
    await user.click(disclosure(0));
    expect(toolSwitch("Delete a task")).not.toBeChecked();
    expect(toolSwitch("Read Now")).toBeChecked();
    await user.click(master());
    await waitFor(() => expect(within(limits()).queryByText(/cannot use the household right now/)).toBeNull());
  });

  test("switching a tool off or on sends only that tool, as a delta, and the others stay as they are", async () => {
    const { user } = await open({ settings: { ...openSettings, disabled_tools: ["update_task"] } });
    await user.click(disclosure(0));
    await user.click(toolSwitch("Delete a task"));
    await waitFor(() => expect(server.bodies[patch]).toEqual([{ switch_off: ["delete_task"] }]));
    expect(await screen.findByText("Delete a task switched off.")).toBeInTheDocument();
    await waitFor(() => expect(toolSwitch("Delete a task")).not.toBeChecked());
    await user.click(toolSwitch("Delete a task"));
    await waitFor(() => expect(server.bodies[patch]?.at(-1)).toEqual({ switch_on: ["delete_task"] }));
  });

  test("a refused save puts the switch back and shows the server's note in the note style", async () => {
    const { user } = await open(
      {},
      { [patch]: () => refusal(403, "not_household_owner", "Only the household's owner can change this.") },
    );
    await user.click(master());
    expect(await within(limits()).findByText("Only the household's owner can change this.")).toBeVisible();
    expect(master()).toBeChecked();
    await user.click(disclosure(0));
    await user.click(toolSwitch("Read Now"));
    await waitFor(() => expect(count(patch)).toBe(2));
    expect(toolSwitch("Read Now")).toBeChecked();
  });

  test("a failure with no words of the server's shows our plain note", async () => {
    const { user } = await open({}, { [patch]: () => json(500, { nope: true }) });
    await user.click(master());
    expect(await within(limits()).findByText("That could not be saved. Try again in a moment.")).toBeVisible();
    expect(master()).toBeChecked();
  });

  test("pressing a switch twice quickly sends one request; that switch is busy and another one is not", async () => {
    const wait = held(() => json(200, { ...openSettings, enabled: false, version: 2 }));
    const { user } = await open({}, { [patch]: wait.handler });
    pressTwice(master());
    await waitFor(() => expect(count(patch)).toBe(1));
    expect(master()).toHaveAttribute("aria-disabled", "true");
    await user.click(disclosure(0));
    expect(toolSwitch("Read Now")).not.toHaveAttribute("aria-disabled");
    act(() => wait.release());
    await waitFor(() => expect(master()).not.toBeChecked());
    expect(master()).not.toHaveAttribute("aria-disabled");
    expect(count(patch)).toBe(1);
  });

  test("a tool switch pressed twice quickly sends one request, with only its own tool", async () => {
    const wait = held(() => json(200, { ...openSettings, disabled_tools: ["delete_task"], version: 2 }));
    const { user } = await open({}, { [patch]: wait.handler });
    await user.click(disclosure(0));
    pressTwice(toolSwitch("Delete a task"));
    await waitFor(() => expect(count(patch)).toBe(1));
    expect(toolSwitch("Delete a task")).toHaveAttribute("aria-disabled", "true");
    expect(toolSwitch("Delete a task")).not.toBeChecked(); // what was asked, while it is on its way
    act(() => wait.release());
    await waitFor(() => expect(toolSwitch("Delete a task")).not.toHaveAttribute("aria-disabled"));
    expect(server.bodies[patch]).toEqual([{ switch_off: ["delete_task"] }]);
  });

  test("two different tools switched at once send two requests, each with its own tool only", async () => {
    const wait = held(() => json(200, { ...openSettings, version: 2 }));
    const { user } = await open({}, { [patch]: wait.handler });
    await user.click(disclosure(0));
    await user.click(toolSwitch("Delete a task"));
    await user.click(toolSwitch("Remove a room"));
    await waitFor(() => expect(count(patch)).toBe(2));
    expect(server.bodies[patch]).toEqual([{ switch_off: ["delete_task"] }, { switch_off: ["delete_room"] }]);
    act(() => wait.release());
  });

  test("a late answer to a save never replaces a newer snapshot: the version decides", async () => {
    const wait = held(() => json(200, { ...openSettings, enabled: false, version: 2 }));
    const { user, state, socket, client } = await open({}, { [patch]: wait.handler });
    await user.click(master());
    await waitFor(() => expect(count(patch)).toBe(1));
    // Another window switched a tool off after that save; this window reads it through the live message first.
    state.settings = { ...openSettings, enabled: false, disabled_tools: ["delete_task"], version: 3 };
    signal(socket, "agent_settings.changed");
    await waitFor(() => expect(client.getQueryData<AgentSettings>(agentKeys.settings)?.version).toBe(3));
    act(() => wait.release());
    await waitFor(() => expect(master()).not.toHaveAttribute("aria-disabled"));
    expect(client.getQueryData<AgentSettings>(agentKeys.settings)?.version).toBe(3);
    await user.click(disclosure(0));
    expect(toolSwitch("Delete a task")).not.toBeChecked();
  });

  test("an older read never replaces a newer snapshot either", async () => {
    const { state, socket, client } = await open({ settings: { ...openSettings, version: 5 } });
    state.settings = { ...openSettings, enabled: false, version: 4 };
    signal(socket, "agent_settings.changed");
    await waitFor(() => expect(count(settingsPath)).toBe(2));
    await act(async () => {});
    expect(client.getQueryData<AgentSettings>(agentKeys.settings)?.version).toBe(5);
    expect(master()).toBeChecked();
  });

  test("an answer that lands after the session ended writes nothing and asks for no read", async () => {
    const wait = held(() => json(200, { ...openSettings, enabled: false, version: 9 }));
    const { user, client } = await open({}, { [patch]: wait.handler });
    await user.click(master());
    await waitFor(() => expect(count(patch)).toBe(1));
    act(() => endSession(client));
    expect(client.getQueryData(agentKeys.settings)).toBeUndefined();
    const reads = count(settingsPath);
    wait.release();
    await act(async () => {});
    expect(client.getQueryData(agentKeys.settings)).toBeUndefined();
    expect(count(settingsPath)).toBe(reads);
  });

  test("while agent access is off the tool switches keep their state and stay operable, but read as not in effect", async () => {
    const { user } = await open({ settings: { ...openSettings, enabled: false, disabled_tools: ["delete_task"] } });
    await user.click(disclosure(0));
    expect(toolSwitch("Read Now").closest("li")!.className).toMatch(/notInEffect/);
    expect(toolSwitch("Read Now")).toBeChecked();
    expect(toolSwitch("Delete a task")).not.toBeChecked();
    await user.click(toolSwitch("Read Now"));
    await waitFor(() => expect(server.bodies[patch]).toEqual([{ switch_off: ["get_now"] }]));
    await user.click(master());
    await waitFor(() => expect(toolSwitch("Read Now").closest("li")!.className).not.toMatch(/notInEffect/));
  });

  test("a limit that cannot be read: Try again pressed twice reads once, and focus is not lost when it works", async () => {
    let fail = true;
    server = mockSession(sam, {
      [settingsPath]: () => (fail ? json(500, { code: "internal", message: "x" }) : json(200, openSettings)),
      [tokensPath]: () => json(200, []),
    });
    renderApp("/house");
    const retry = await within(await screen.findByRole("region", { name: "Household" })).findByRole("button", {
      name: "Try again",
    });
    fail = false;
    retry.focus();
    pressTwice(retry);
    await within(limits()).findByRole("switch", { name: "Agents can use the household" });
    expect(count(settingsPath)).toBe(2);
    expect(document.body).not.toHaveFocus();
    expect(limits().contains(document.activeElement)).toBe(true);
  });

  test("a limit that cannot be read says so and offers Try again", async () => {
    let fail = true;
    server = mockSession(sam, {
      [settingsPath]: () => (fail ? json(500, { code: "internal", message: "x" }) : json(200, openSettings)),
      [tokensPath]: () => json(200, []),
    });
    const user = userEvent.setup();
    renderApp("/house");
    expect(
      await within(await screen.findByRole("region", { name: "Household" })).findByText(
        "The household's limits could not be loaded.",
      ),
    ).toBeVisible();
    fail = false;
    await user.click(within(limits()).getByRole("button", { name: "Try again" }));
    expect(await within(limits()).findByRole("switch", { name: "Agents can use the household" })).toBeVisible();
  });
});

describe("the member's tokens", () => {
  const revoked: AgentToken = {
    ...kitchen,
    id: "0198e000-0000-7000-8000-000000000002",
    name: "Old script",
    state: "revoked",
    revoked_at: "2026-11-20T08:00:00Z",
    expires_at: "2027-02-01T08:00:00Z",
    last_used_at: undefined,
  };
  const expired: AgentToken = {
    ...kitchen,
    id: "0198e000-0000-7000-8000-000000000003",
    name: "Spring test",
    state: "expired",
    expires_at: "2026-11-25T08:00:00Z",
    access: "read",
    tools: ["get_now", "get_task"],
  };
  const rowOf = (name: string) => within(panel()).getByText(name, { selector: "span[class*=name]" }).closest("li")!;

  test("each row shows its name, access, how many tools, Good until, Last used, and an active token has Revoke", async () => {
    await open({
      tokens: [
        { ...kitchen, last_used_at: undefined },
        { ...expired, last_used_at: "2026-11-02T10:00:00Z" },
      ],
    });
    const row = rowOf("Kitchen assistant");
    expect(within(row).getByText(/^Read and write · 21 tools$/)).toBeVisible();
    expect(within(row).getByText(/^Good until .*1 Mar/)).toBeVisible();
    expect(within(row).getByText("Not used yet")).toBeVisible();
    expect(within(row).getByRole("button", { name: "Revoke Kitchen assistant" })).toHaveTextContent("Revoke");
    expect(within(rowOf("Spring test")).getByText(/^Last used .*2 Nov/)).toBeVisible();
  });

  test("a revoked or expired token shows a plain tag and no key, with no blame in its words", async () => {
    await open({ tokens: [kitchen, revoked, expired] });
    expect(within(rowOf("Old script")).getByText("Revoked", { selector: "span[class*=tag]" })).toBeVisible();
    expect(within(rowOf("Old script")).queryByRole("button")).toBeNull();
    expect(within(rowOf("Spring test")).getByText("Expired")).toBeVisible();
    expect(within(rowOf("Spring test")).getByText(/^Ran out on .*25 Nov/)).toBeVisible();
    expect(within(rowOf("Spring test")).getByText(/^Read-only · 2 tools$/)).toBeVisible();
    expect(within(rowOf("Spring test")).queryByRole("button")).toBeNull();
    expect(within(panel()).getAllByRole("button", { name: /^Revoke / })).toHaveLength(1);
  });

  test("Revoke asks first with a dialog that names the token; Keep sends nothing", async () => {
    const { user } = await open({ tokens: [kitchen] });
    const key = within(panel()).getByRole("button", { name: "Revoke Kitchen assistant" });
    await user.click(key);
    const dialog = await screen.findByRole("dialog", { name: "Revoke Kitchen assistant?" });
    expect(within(dialog).getByText(/stops working at once and cannot be brought back/)).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Keep token" })).toHaveFocus();
    await user.click(within(dialog).getByRole("button", { name: "Keep token" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(key).toHaveFocus();
    expect(server.requests.filter((request) => request.startsWith("DELETE"))).toEqual([]);
  });

  test("confirming revokes once even when pressed twice, says it, and the row turns into a tag; focus goes to the next key", async () => {
    const second: AgentToken = { ...kitchen, id: "0198e000-0000-7000-8000-000000000004", name: "Study agent" };
    const wait = held(noContent);
    const { user, state } = await open({ tokens: [kitchen, second] }, (current) => ({
      [revokePath(kitchen)]: async () => {
        const answer = await wait.handler();
        current.tokens = current.tokens.map((token) =>
          token.id === kitchen.id ? { ...token, state: "revoked", revoked_at: "2026-12-08T08:00:00Z" } : token,
        );
        return answer;
      },
    }));
    await user.click(within(panel()).getByRole("button", { name: "Revoke Kitchen assistant" }));
    const dialog = await screen.findByRole("dialog");
    pressTwice(within(dialog).getByRole("button", { name: "Revoke token" }));
    await waitFor(() => expect(count(revokePath(kitchen))).toBe(1));
    expect(screen.getByRole("dialog")).toBeVisible(); // stays open while the request is on its way
    act(() => wait.release());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(within(rowOf("Kitchen assistant")).queryByRole("button")).toBeNull());
    expect(within(rowOf("Kitchen assistant")).getByText("Revoked", { selector: "span[class*=tag]" })).toBeVisible();
    expect(await screen.findByText("Kitchen assistant revoked.")).toBeInTheDocument();
    await waitFor(() =>
      expect(within(rowOf("Study agent")).getByRole("button", { name: "Revoke Study agent" })).toHaveFocus(),
    );
    expect(count(revokePath(kitchen))).toBe(1);
    expect(state.tokens[0]!.state).toBe("revoked");
  });

  test("a refusal shows the server's note in the dialog and keeps it open", async () => {
    const { user } = await open(
      { tokens: [kitchen] },
      { [revokePath(kitchen)]: () => json(500, { code: "internal", message: "Something broke." }) },
    );
    await user.click(within(panel()).getByRole("button", { name: "Revoke Kitchen assistant" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Revoke token" }));
    expect(await within(dialog).findByText("Something broke.")).toBeVisible();
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  test("a token already gone when revoked counts as revoked", async () => {
    const { user } = await open(
      { tokens: [kitchen] },
      { [revokePath(kitchen)]: () => refusal(404, "agent_token_not_found", "No such token.") },
    );
    await user.click(within(panel()).getByRole("button", { name: "Revoke Kitchen assistant" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke token" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText("No such token.")).toBeNull();
  });
});

describe("a new token", () => {
  const made: AgentToken = {
    ...kitchen,
    id: "0198e000-0000-7000-8000-000000000009",
    name: "Pantry agent",
    last_used_at: undefined,
  };
  const created = () => json(201, { token: made, secret });

  test("the form offers a name, two access keys with Read-only chosen, three lifetimes with 90 chosen, and every reading tool chosen", async () => {
    const { user } = await open();
    expect(nameField()).toHaveValue("");
    expect(accessKey("Read-only")).toBeChecked();
    expect(accessKey("Read and write")).not.toBeChecked();
    expect(within(panel()).getByRole("radio", { name: "90 days" })).toBeChecked();
    expect(within(panel()).getByRole("radio", { name: "30 days" })).not.toBeChecked();
    expect(within(panel()).getByRole("radio", { name: "1 year" })).not.toBeChecked();
    expect(within(panel()).getByText("8 tools chosen")).toBeVisible();
    await user.click(disclosure(1));
    expect(formSwitch("Read Now")).toBeChecked();
    expect(formSwitch("Complete a task")).toBeDisabled();
  });

  test("Read-only locks every tool that changes something, and Read and write chooses them all again", async () => {
    const { user } = await open();
    await user.click(disclosure(1));
    expect(within(panel()).getByText("8 tools chosen")).toBeVisible();
    const locked = formSwitch("Complete a task");
    expect(locked).not.toBeChecked();
    expect(locked).toBeDisabled();
    expect(locked).toHaveAccessibleDescription("Needs read and write");
    expect(formSwitch("Read Now")).toBeChecked();
    expect(formSwitch("Read Now")).toBeEnabled();
    await user.click(accessKey("Read and write"));
    expect(formSwitch("Complete a task")).toBeChecked();
    expect(formSwitch("Complete a task")).toBeEnabled();
    expect(within(panel()).getByText("21 tools chosen")).toBeVisible();
    await user.click(accessKey("Read-only"));
    expect(formSwitch("Complete a task")).toBeDisabled();
  });

  test("a tool the household switched off is unavailable and cannot be chosen", async () => {
    const { user } = await open({ settings: { ...openSettings, disabled_tools: ["delete_task"] } });
    await user.click(disclosure(1));
    await user.click(accessKey("Read and write"));
    const locked = formSwitch("Delete a task");
    expect(locked).toBeDisabled();
    expect(locked).not.toBeChecked();
    expect(locked).toHaveAccessibleDescription("Switched off by the owner");
    expect(within(panel()).getByText("20 tools chosen")).toBeVisible();
  });

  test("create sends the chosen tools, lifetime and access, then shows the secret once and the address, and moves focus to it", async () => {
    const { user, state } = await open({}, (current) => ({
      [create]: () => {
        current.tokens = [made];
        return created();
      },
    }));
    await user.type(nameField(), "  Pantry agent ");
    await user.type(passwordField(), password);
    await user.click(within(panel()).getByRole("radio", { name: "30 days" }));
    await user.click(disclosure(1));
    await user.click(formSwitch("Read Now"));
    await user.click(createKey());
    const block = await within(panel()).findByRole("group", { name: "Your new token" });
    const sent = (server.bodies[create]![0] ?? {}) as {
      password: string;
      name: string;
      access: string;
      lifetime_days: number;
      tools: string[];
    };
    expect(sent).toMatchObject({ name: "Pantry agent", password, access: "read", lifetime_days: 30 });
    expect(sent.tools).toEqual([
      "get_me",
      "get_task",
      "get_upcoming",
      "list_members",
      "list_rooms",
      "list_tasks",
      "preview_schedule",
    ]);
    expect(block).toHaveFocus();
    expect(within(block).getByLabelText("Token")).toHaveValue(secret);
    expect(within(block).getByLabelText("Token")).toHaveAttribute("readonly");
    expect(within(block).getByLabelText("Address for the agent")).toHaveValue(`${window.location.origin}/mcp`);
    expect(within(block).getByText(/It will not be shown again/)).toBeVisible();
    expect(within(block).getByRole("button", { name: "Copy" })).toBeVisible();
    // The form is gone while the secret is shown, so a second token cannot replace it unseen.
    expect(within(panel()).queryByRole("button", { name: "Create token" })).toBeNull();
    expect(state.tokens).toHaveLength(1);
    await waitFor(() =>
      expect(within(panel()).getByText("Pantry agent", { selector: "span[class*=name]" })).toBeVisible(),
    );
  });

  test("Done clears the secret from the screen, and from the page's memory: not in the address, storage or the query cache", async () => {
    const { user, client } = await open({}, { [create]: created });
    await user.type(nameField(), "Pantry agent");
    await user.type(passwordField(), password);
    await user.click(createKey());
    await within(panel()).findByLabelText("Token");
    expect(window.location.href).not.toContain(secret);
    expect(JSON.stringify({ ...localStorage })).not.toContain(secret);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(secret);
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((query) => query.state.data),
      ),
    ).not.toContain(secret);
    expect(
      JSON.stringify(
        client
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state),
      ),
    ).not.toContain(secret);
    await user.click(within(panel()).getByRole("button", { name: "Done" }));
    expect(document.body.textContent).not.toContain(secret);
    expect(within(panel()).queryByLabelText("Token")).toBeNull();
    expect(nameField()).toHaveFocus();
    expect(nameField()).toHaveValue("");
    expect(accessKey("Read-only")).toBeChecked();
  });

  test("leaving the screen drops the secret: coming back shows the empty form", async () => {
    const { user, navigate } = await open({}, { [create]: created });
    await user.type(nameField(), "Pantry agent");
    await user.type(passwordField(), password);
    await user.click(createKey());
    await within(panel()).findByLabelText("Token");
    await act(async () => navigate("/now"));
    await screen.findByRole("heading", { level: 1, name: "Now" });
    await act(async () => navigate("/house"));
    await within(await screen.findByRole("region", { name: "Agents" })).findByLabelText("Name");
    expect(document.body.textContent).not.toContain(secret);
  });

  test("Copy puts the token on the clipboard and says Copied", async () => {
    const { user } = await open({}, { [create]: created });
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    await user.type(nameField(), "Pantry agent");
    await user.type(passwordField(), password);
    await user.click(createKey());
    await user.click(await within(panel()).findByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith(secret);
    expect(await within(panel()).findByText("Copied")).toBeVisible();
  });

  test("when copying is refused the token is selected and the note says to copy it by hand", async () => {
    const { user } = await open({}, { [create]: created });
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("no"));
    await user.type(nameField(), "Pantry agent");
    await user.type(passwordField(), password);
    await user.click(createKey());
    await user.click(await within(panel()).findByRole("button", { name: "Copy" }));
    expect(await within(panel()).findByText(/Select the token and copy it yourself/)).toBeVisible();
  });

  test("pressing Create twice (key, or Enter then the key) sends one request", async () => {
    const wait = held(created);
    const { user } = await open({}, { [create]: wait.handler });
    await user.type(nameField(), "Pantry agent");
    await user.type(passwordField(), password);
    pressTwice(createKey());
    await waitFor(() => expect(count(create)).toBe(1));
    expect(createKey()).toHaveAttribute("aria-disabled", "true");
    await user.type(nameField(), "{Enter}");
    await user.click(createKey());
    expect(count(create)).toBe(1);
    act(() => wait.release());
    await within(panel()).findByLabelText("Token");
    expect(count(create)).toBe(1);
  });

  test("a name left empty is asked for at the field, with nothing sent", async () => {
    const { user } = await open();
    await user.click(createKey());
    expect(await within(panel()).findByText("Give the token a name.")).toBeVisible();
    expect(nameField()).toHaveFocus();
    expect(count(create)).toBe(0);
  });

  test("with no tool chosen nothing is sent and the note asks for one", async () => {
    const { user } = await open();
    await user.type(nameField(), "Nothing");
    await user.click(disclosure(1));
    for (const name of [
      "Read your profile",
      "Read Now",
      "Read one task",
      "Read Upcoming",
      "Read the members",
      "Read the rooms",
      "Read all tasks",
      "Preview a schedule",
    ]) {
      await user.click(formSwitch(name));
    }
    await user.click(createKey());
    expect(await within(panel()).findByText("Choose at least one tool.")).toBeVisible();
    expect(count(create)).toBe(0);
  });

  test("too_many_tokens shows the server's plain note and keeps the form, with what was typed", async () => {
    const { user } = await open(
      {},
      { [create]: () => refusal(409, "too_many_tokens", "You already have 10 tokens that work. Revoke one first.") },
    );
    await user.type(nameField(), "Eleventh");
    await user.type(passwordField(), password);
    await user.click(createKey());
    expect(await within(panel()).findByText("You already have 10 tokens that work. Revoke one first.")).toBeVisible();
    expect(nameField()).toHaveValue("Eleventh");
    expect(createKey()).toBeVisible();
    expect(createKey()).not.toHaveAttribute("aria-disabled");
  });

  test("an invalid name is shown at the name field", async () => {
    const { user } = await open(
      {},
      { [create]: () => refusal(422, "invalid_name", "A name needs 1 to 60 characters.") },
    );
    await user.type(nameField(), "x");
    await user.type(passwordField(), password);
    await user.click(createKey());
    expect(await within(panel()).findByText("A name needs 1 to 60 characters.")).toBeVisible();
    expect(nameField()).toHaveAttribute("aria-invalid", "true");
  });

  test("creating is possible while agent access is off", async () => {
    const { user } = await open({ settings: { ...openSettings, enabled: false } }, { [create]: created });
    await user.type(nameField(), "Pantry agent");
    await user.type(passwordField(), password);
    await user.click(createKey());
    expect(await within(panel()).findByLabelText("Token")).toBeVisible();
  });

  describe("the password, asked again", () => {
    const wrong = () => refusal(422, "wrong_password", "That password isn't right. Check it and try again.");
    const note = "That password isn't right. Check it and try again.";

    test("the form has a required password field, last before the key, with the line under it", async () => {
      await open();
      const field = passwordField();
      expect(field).toHaveAttribute("type", "password");
      expect(field).toHaveAttribute("autocomplete", "current-password");
      expect(field).toHaveAccessibleDescription("Asked again because this opens a new way into your household.");
      expect(
        nameField().compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING &&
          field.compareDocumentPosition(createKey()) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    test("left empty it is asked for at the field, with nothing sent; too long it is refused the way the other screens do", async () => {
      const { user } = await open();
      await user.type(nameField(), "Pantry agent");
      await user.click(createKey());
      expect(await within(panel()).findByText("Type your password to go on.")).toBeVisible();
      expect(passwordField()).toHaveFocus();
      expect(passwordField()).toBeInvalid();
      await user.type(passwordField(), "x".repeat(257));
      await user.click(createKey());
      expect(await within(panel()).findByText("That password is too long. Use at most 256 characters.")).toBeVisible();
      expect(count(create)).toBe(0);
    });

    test("a wrong password shows the plain note at the field, empties it, focuses it, keeps the rest and creates nothing", async () => {
      const { user, state, socket } = await open({}, { [create]: wrong });
      await user.type(nameField(), "Pantry agent");
      await user.click(accessKey("Read and write"));
      await user.type(passwordField(), "not it");
      await user.click(createKey());
      expect(await within(panel()).findByText(note)).toBeVisible();
      expect(passwordField()).toHaveValue("");
      expect(passwordField()).toHaveFocus();
      expect(passwordField()).toHaveAccessibleDescription(expect.stringContaining(note));
      expect(nameField()).toHaveValue("Pantry agent");
      expect(accessKey("Read and write")).toBeChecked();
      expect(within(panel()).queryByLabelText("Token")).toBeNull();
      expect(state.tokens).toEqual([]);
      // Still signed in: the screen stays, the live connection stays, and nobody was sent to sign-in.
      expect(screen.getByRole("heading", { level: 1, name: "House" })).toBeVisible();
      expect(socket.closedByApp).toBe(false);
      await user.type(passwordField(), "p"); // typing takes the note away
      expect(within(panel()).queryByText(note)).toBeNull();
    });

    test("a wait answer shows the usual wait note at the field, no count, and the form stays", async () => {
      const wait = "Too many tries. Wait a little and try again.";
      const { user } = await open({}, { [create]: () => refusal(429, "too_many_attempts", wait) });
      await user.type(nameField(), "Pantry agent");
      await user.type(passwordField(), password);
      await user.click(createKey());
      expect(await within(panel()).findByText(wait)).toBeVisible();
      expect(passwordField()).toHaveFocus();
      expect(passwordField()).toHaveValue("");
      expect(nameField()).toHaveValue("Pantry agent");
      expect(within(panel()).queryByRole("link")).toBeNull(); // no way to a forgotten password: the member is signed in
      expect(panel().textContent).not.toMatch(/\d+ tries|attempt/i);
      expect(screen.getByRole("heading", { level: 1, name: "House" })).toBeVisible();
    });

    test("an unexpected failure is reported once, without the password, the body or the token; a refusal is not reported", async () => {
      let answers = 0;
      const { user } = await open(
        {},
        { [create]: () => (++answers === 1 ? refusal(500, "internal", "boom") : wrong()) },
      );
      await user.type(nameField(), "Pantry agent");
      await user.type(passwordField(), password);
      await user.click(createKey());
      await waitFor(() => expect(reportError).toHaveBeenCalledTimes(1));
      const [error, context] = vi.mocked(reportError).mock.calls[0]!;
      expect(context).toBe("agent token");
      const shown = JSON.stringify([error, context, String(error)]);
      expect(shown).not.toContain(password);
      expect(shown).not.toContain("Pantry agent");
      await user.type(passwordField(), password);
      await user.click(createKey());
      await within(panel()).findByText(note);
      expect(reportError).toHaveBeenCalledTimes(1);
    });

    test("the right password after a wrong one creates the token", async () => {
      let answers = 0;
      const { user } = await open({}, { [create]: () => (++answers === 1 ? wrong() : created()) });
      await user.type(nameField(), "Pantry agent");
      await user.type(passwordField(), "not it");
      await user.click(createKey());
      await within(panel()).findByText(note);
      await user.type(passwordField(), password);
      await user.click(createKey());
      expect(await within(panel()).findByLabelText("Token")).toBeVisible();
      expect(server.bodies[create]!.map((body) => (body as { password: string }).password)).toEqual([
        "not it",
        password,
      ]);
    });

    test("after success the password is gone: not beside the secret, and not in the form that comes back", async () => {
      const { user, client } = await open({}, { [create]: created });
      await user.type(nameField(), "Pantry agent");
      await user.type(passwordField(), password);
      await user.click(createKey());
      const block = await within(panel()).findByRole("group", { name: "Your new token" });
      expect(panel().querySelector("input[type=password]")).toBeNull();
      expect(block.textContent).not.toContain(password);
      await user.click(within(panel()).getByRole("button", { name: "Done" }));
      expect(passwordField()).toHaveValue("");
      expect(nameField()).toHaveValue("");
      // Never in a cache, the address or storage.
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
      expect(window.location.href).not.toContain(password);
      expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(password);
    });

    test("pressing Create twice with a password sends one request, and a second try after a wrong one sends one more", async () => {
      const wait = held(wrong);
      const { user } = await open({}, { [create]: wait.handler });
      await user.type(nameField(), "Pantry agent");
      await user.type(passwordField(), password);
      pressTwice(createKey());
      await user.keyboard("{Enter}{Enter}");
      expect(count(create)).toBe(1);
      expect(passwordField()).toHaveAttribute("readonly");
      act(() => wait.release());
      await within(panel()).findByText(note);
      expect(count(create)).toBe(1);
    });
  });
});

describe("live", () => {
  test("a token made or revoked in another window appears or changes, and what is typed in the form stays", async () => {
    const { user, state, socket } = await open();
    await user.type(nameField(), "Half written");
    await user.click(accessKey("Read and write"));
    state.tokens = [kitchen];
    signal(socket, "agent_tokens.changed");
    expect(await within(panel()).findByText("Kitchen assistant")).toBeVisible();
    expect(nameField()).toHaveValue("Half written");
    expect(accessKey("Read and write")).toBeChecked();
    state.tokens = [{ ...kitchen, state: "revoked", revoked_at: "2026-12-08T09:00:00Z" }];
    signal(socket, "agent_tokens.changed");
    await waitFor(() => expect(within(panel()).queryByRole("button", { name: "Revoke Kitchen assistant" })).toBeNull());
    expect(within(panel()).getByText("Revoked", { selector: "span[class*=tag]" })).toBeVisible();
    expect(nameField()).toHaveValue("Half written");
  });

  test("the owner's switch changes appear on a member's open House, tool list and typed form kept", async () => {
    const { user, state, socket } = await open({}, {}, notOwner);
    await user.click(disclosure(0));
    await user.type(nameField(), "Mine");
    expect(
      within(
        within(limits()).getByText("Delete a task", { selector: "span[class*=toolName]" }).closest("li")!,
      ).getByText("Allowed"),
    ).toBeVisible();
    state.settings = { ...openSettings, enabled: false, disabled_tools: ["delete_task"] };
    signal(socket, "agent_settings.changed");
    expect(await within(limits()).findByText(/Agents cannot use the household right now/)).toBeVisible();
    expect(
      within(
        within(limits()).getByText("Delete a task", { selector: "span[class*=toolName]" }).closest("li")!,
      ).getByText("Switched off"),
    ).toBeVisible();
    expect(nameField()).toHaveValue("Mine");
    expect(within(limits()).getByRole("button", { name: "See tools" })).toHaveAttribute("aria-expanded", "true");
  });

  test("an owner's own window follows a change made in another window", async () => {
    const { state, socket } = await open();
    state.settings = { ...openSettings, enabled: false };
    signal(socket, "agent_settings.changed");
    await waitFor(() => expect(master()).not.toBeChecked());
  });

  test("a token that ran out while the window was away shows as Expired when the window comes back to the front", async () => {
    const { state } = await open({ tokens: [kitchen] });
    expect(within(panel()).getByRole("button", { name: "Revoke Kitchen assistant" })).toBeVisible();
    state.tokens = [{ ...kitchen, state: "expired" }];
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await waitFor(() => expect(within(panel()).queryByRole("button", { name: "Revoke Kitchen assistant" })).toBeNull());
    expect(within(panel()).getByText("Expired")).toBeVisible();
    act(() => focusManager.setFocused(undefined));
  });

  test("a tool the household switched off while the form is open becomes unavailable, and one that comes back is chosen again", async () => {
    const { user, state, socket } = await open();
    await user.click(disclosure(1));
    await user.click(accessKey("Read and write"));
    expect(formSwitch("Delete a task")).toBeEnabled();
    state.settings = { ...openSettings, disabled_tools: ["delete_task"] };
    signal(socket, "agent_settings.changed");
    await waitFor(() => expect(formSwitch("Delete a task")).toBeDisabled());
    state.settings = openSettings;
    signal(socket, "agent_settings.changed");
    await waitFor(() => expect(formSwitch("Delete a task")).toBeChecked());
  });
});

test("a tool the app has no plain name for is shown by its technical name instead of failing", async () => {
  const odd: AgentSettings = {
    ...openSettings,
    tools: [...catalogue, { name: "brand_new_tool", group: "tasks", changes: true }],
  };
  const { user } = await open({ settings: odd });
  await user.click(disclosure(0));
  expect(toolSwitch("brand_new_tool")).toBeChecked();
});

describe("review fixes", () => {
  const made: AgentToken = {
    ...kitchen,
    id: "0198e000-0000-7000-8000-000000000009",
    name: "Pantry agent",
    last_used_at: undefined,
  };
  const created = () => json(201, { token: made, secret });
  const otherMember: Me = {
    ...sam,
    member: { ...sam.member, id: "0198a000-0000-7000-8000-000000000012", name: "Lee", owner: false },
  };

  test("a shown secret does not survive a change of the signed-in member", async () => {
    const { user, client } = await open({}, { [create]: created });
    await user.type(nameField(), "Pantry agent");
    await user.type(passwordField(), password);
    await user.click(createKey());
    await within(panel()).findByLabelText("Token");
    act(() => client.setQueryData(sessionKeys.me, otherMember));
    await waitFor(() => expect(within(panel()).queryByLabelText("Token")).toBeNull());
    expect(document.body.textContent).not.toContain(secret);
  });

  test("a create still on its way when the member changes delivers its secret to nobody", async () => {
    const wait = held(created);
    const { user, client } = await open({}, { [create]: wait.handler });
    await user.type(nameField(), "Pantry agent");
    await user.type(passwordField(), password);
    await user.click(createKey());
    await waitFor(() => expect(count(create)).toBe(1));
    act(() => client.setQueryData(sessionKeys.me, otherMember));
    wait.release();
    await act(async () => {});
    expect(document.body.textContent).not.toContain(secret);
    expect(within(panel()).queryByLabelText("Token")).toBeNull();
  });

  test("a create still on its way when the screen is left delivers its secret to nobody", async () => {
    const wait = held(created);
    const { user, client, navigate } = await open({}, { [create]: wait.handler });
    await user.type(nameField(), "Pantry agent");
    await user.type(passwordField(), password);
    await user.click(createKey());
    await waitFor(() => expect(count(create)).toBe(1));
    await act(async () => navigate("/now"));
    wait.release();
    await act(async () => {});
    await act(async () => navigate("/house"));
    await within(await screen.findByRole("region", { name: "Agents" })).findByLabelText("Name");
    expect(document.body.textContent).not.toContain(secret);
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((query) => query.state.data),
      ),
    ).not.toContain(secret);
  });

  test("the tool switches of the form are frozen while the create request is on its way", async () => {
    const wait = held(created);
    const { user } = await open({}, { [create]: wait.handler });
    await user.type(nameField(), "Pantry agent");
    await user.type(passwordField(), password);
    await user.click(disclosure(1));
    await user.click(createKey());
    await waitFor(() => expect(count(create)).toBe(1));
    expect(formSwitch("Read Now")).toHaveAttribute("aria-disabled", "true");
    await user.click(formSwitch("Read Now"));
    expect(formSwitch("Read Now")).toBeChecked();
    expect(within(panel()).getByText("8 tools chosen")).toBeVisible();
    wait.release();
    await within(panel()).findByLabelText("Token");
    expect((server.bodies[create]![0] as { tools: string[] }).tools).toContain("get_now");
  });

  test("too_many_new_tokens shows the server's plain note like too_many_tokens, and keeps the form", async () => {
    const { user } = await open(
      {},
      { [create]: () => refusal(409, "too_many_new_tokens", "You made several tokens just now. Wait a little.") },
    );
    await user.type(nameField(), "Again");
    await user.type(passwordField(), password);
    await user.click(createKey());
    expect(await within(panel()).findByText("You made several tokens just now. Wait a little.")).toBeVisible();
    expect(nameField()).toHaveValue("Again");
  });

  test("the list keeps the server's order: active first, then the ended ones", async () => {
    const ended: AgentToken = {
      ...kitchen,
      id: "0198e000-0000-7000-8000-000000000005",
      name: "Ended one",
      state: "revoked",
      revoked_at: "2026-12-01T08:00:00Z",
    };
    const newer: AgentToken = { ...kitchen, id: "0198e000-0000-7000-8000-000000000006", name: "Newer active" };
    await open({ tokens: [newer, kitchen, ended] });
    expect(
      within(panel())
        .getAllByRole("listitem")
        .map((row) => row.querySelector("span[class*=name]")?.textContent)
        .filter(Boolean),
    ).toEqual(["Newer active", "Kitchen assistant", "Ended one"]);
  });

  test("focus is not lost when another window revokes the token whose dialog is open", async () => {
    const { user, state, socket } = await open({ tokens: [kitchen] });
    await user.click(within(panel()).getByRole("button", { name: "Revoke Kitchen assistant" }));
    await screen.findByRole("dialog");
    state.tokens = [{ ...kitchen, state: "revoked", revoked_at: "2026-12-08T09:00:00Z" }];
    signal(socket, "agent_tokens.changed");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(within(panel()).queryByRole("button", { name: "Revoke Kitchen assistant" })).toBeNull());
    expect(document.body).not.toHaveFocus();
    expect(panel().contains(document.activeElement)).toBe(true);
  });

  test("tokens that cannot be read: Try again pressed twice reads once, and focus is not lost when it works", async () => {
    let fail = true;
    server = mockSession(sam, {
      [tokensPath]: () => (fail ? json(500, { code: "internal", message: "x" }) : json(200, [kitchen])),
      [settingsPath]: () => json(200, openSettings),
    });
    renderApp("/house");
    const retry = await within(await screen.findByRole("region", { name: "Agents" })).findByRole("button", {
      name: "Try again",
    });
    fail = false;
    retry.focus();
    pressTwice(retry);
    await within(panel()).findByText("Kitchen assistant");
    expect(count(tokensPath)).toBe(2);
    expect(document.body).not.toHaveFocus();
    expect(panel().contains(document.activeElement)).toBe(true);
  });
});

describe("review round 2", () => {
  const made: AgentToken = {
    ...kitchen,
    id: "0198e000-0000-7000-8000-000000000009",
    name: "Pantry agent",
    last_used_at: undefined,
  };
  const second: AgentToken = { ...kitchen, id: "0198e000-0000-7000-8000-000000000004", name: "Study agent" };

  test("a Revoke key with the keyboard on it, dialog closed, keeps focus in the panel when the token is revoked elsewhere", async () => {
    const { state, socket } = await open({ tokens: [kitchen, second] });
    within(panel()).getByRole("button", { name: "Revoke Kitchen assistant" }).focus();
    state.tokens = [{ ...kitchen, state: "revoked", revoked_at: "2026-12-08T09:00:00Z" }, second];
    signal(socket, "agent_tokens.changed");
    await waitFor(() => expect(within(panel()).queryByRole("button", { name: "Revoke Kitchen assistant" })).toBeNull());
    await waitFor(() => expect(within(panel()).getByRole("button", { name: "Revoke Study agent" })).toHaveFocus());
  });

  test("with no neighbour left, focus goes to the tokens section", async () => {
    const { state, socket } = await open({ tokens: [kitchen] });
    within(panel()).getByRole("button", { name: "Revoke Kitchen assistant" }).focus();
    state.tokens = [{ ...kitchen, state: "revoked", revoked_at: "2026-12-08T09:00:00Z" }];
    signal(socket, "agent_tokens.changed");
    await waitFor(() => expect(within(panel()).queryByRole("button", { name: "Revoke Kitchen assistant" })).toBeNull());
    expect(document.body).not.toHaveFocus();
    expect(panel().contains(document.activeElement)).toBe(true);
  });

  test("tabbing away from a Revoke key is respected: nothing pulls focus back when the token is revoked elsewhere", async () => {
    const { user, state, socket } = await open({ tokens: [kitchen] });
    within(panel()).getByRole("button", { name: "Revoke Kitchen assistant" }).focus();
    await user.click(nameField());
    state.tokens = [{ ...kitchen, state: "revoked", revoked_at: "2026-12-08T09:00:00Z" }];
    signal(socket, "agent_tokens.changed");
    await waitFor(() => expect(within(panel()).queryByRole("button", { name: "Revoke Kitchen assistant" })).toBeNull());
    expect(nameField()).toHaveFocus();
  });

  describe("Try again keeps its key while the retry is on its way", () => {
    test("limits: held retry keeps the key, busy and focused; failing again leaves it there; success moves focus into the subsection; two presses read once", async () => {
      let mode: "fail" | "hold" | "ok" = "fail";
      const wait = held(() => json(500, { code: "internal", message: "x" }));
      server = mockSession(sam, {
        [settingsPath]: () =>
          mode === "ok"
            ? json(200, openSettings)
            : mode === "hold"
              ? wait.handler()
              : json(500, { code: "internal", message: "x" }),
        [tokensPath]: () => json(200, []),
      });
      renderApp("/house");
      const retry = await within(await screen.findByRole("region", { name: "Household" })).findByRole("button", {
        name: "Try again",
      });
      retry.focus();
      mode = "hold";
      pressTwice(retry);
      await waitFor(() => expect(count(settingsPath)).toBe(2));
      expect(within(limits()).getByRole("button", { name: "Try again" })).toBe(retry); // the same key, still in the page
      expect(retry).toHaveAttribute("aria-disabled", "true");
      expect(retry).toHaveFocus();
      act(() => wait.release()); // fails again
      await waitFor(() => expect(retry).not.toHaveAttribute("aria-disabled"));
      expect(within(limits()).getByRole("button", { name: "Try again" })).toBe(retry);
      expect(retry).toHaveFocus();
      mode = "ok";
      pressTwice(retry);
      await within(limits()).findByRole("switch", { name: "Agents can use the household" });
      expect(count(settingsPath)).toBe(3);
      expect(document.body).not.toHaveFocus();
      expect(limits().contains(document.activeElement)).toBe(true);
    });

    test("tokens: the same", async () => {
      let mode: "fail" | "hold" | "ok" = "fail";
      const wait = held(() => json(500, { code: "internal", message: "x" }));
      server = mockSession(sam, {
        [tokensPath]: () =>
          mode === "ok"
            ? json(200, [kitchen])
            : mode === "hold"
              ? wait.handler()
              : json(500, { code: "internal", message: "x" }),
        [settingsPath]: () => json(200, openSettings),
      });
      renderApp("/house");
      const retry = await within(await screen.findByRole("region", { name: "Agents" })).findByRole("button", {
        name: "Try again",
      });
      retry.focus();
      mode = "hold";
      pressTwice(retry);
      await waitFor(() => expect(count(tokensPath)).toBe(2));
      expect(within(panel()).getByRole("button", { name: "Try again" })).toBe(retry);
      expect(retry).toHaveAttribute("aria-disabled", "true");
      expect(retry).toHaveFocus();
      act(() => wait.release());
      await waitFor(() => expect(retry).not.toHaveAttribute("aria-disabled"));
      expect(retry).toHaveFocus();
      mode = "ok";
      pressTwice(retry);
      await within(panel()).findByText("Kitchen assistant");
      expect(count(tokensPath)).toBe(3);
      expect(panel().contains(document.activeElement)).toBe(true);
    });

    test("the key calls its retry once for two presses, whatever the query library would deduplicate", async () => {
      const wait = held(() => json(200, {}));
      const retry = vi.fn(() => wait.handler());
      render(<RetryKey retry={retry} label="Try again" />);
      const key = screen.getByRole("button", { name: "Try again" });
      pressTwice(key);
      expect(retry).toHaveBeenCalledTimes(1);
      expect(key).toHaveAttribute("aria-disabled", "true");
      act(() => wait.release());
      await waitFor(() => expect(key).not.toHaveAttribute("aria-disabled"));
      pressTwice(key);
      expect(retry).toHaveBeenCalledTimes(2);
    });
  });

  describe("the session ends and another household signs in while a request is held", () => {
    const householdB: Me = {
      version: 1,
      member: { ...sam.member, id: "0198a000-0000-7000-8000-0000000000b1", name: "Bea", email: "bea@example.com" },
      household: { id: "0198a000-0000-7000-8000-0000000000b2", time_zone: "Europe/Paris" },
    };
    const settingsB: AgentSettings = { ...openSettings, enabled: true, disabled_tools: ["delete_task"], version: 3 };
    const tokenB: AgentToken = { ...kitchen, id: "0198e000-0000-7000-8000-0000000000b3", name: "Bea's agent" };

    /** House as A, then sign out and sign in as B (reads for B answered), with `held` requests still out. */
    async function switchHouseholds(extra: Handlers) {
      let current: Me | null = sam;
      server = mockSession(sam, {
        "GET /api/v1/me": () =>
          current ? json(200, current) : json(401, { code: "not_signed_in", message: "Sign in first." }),
        [settingsPath]: () => json(200, current === sam ? openSettings : settingsB),
        [tokensPath]: () => json(200, current === sam ? [] : [tokenB]),
        "DELETE /api/v1/session": () => {
          current = null;
          return new Response(null, { status: 204 });
        },
        "POST /api/v1/session": () => {
          current = householdB;
          return json(200, householdB);
        },
        ...extra,
      });
      const view = renderApp("/house");
      const user = userEvent.setup();
      await screen.findByRole("heading", { level: 1, name: "House" });
      await within(limits()).findAllByText(/^Agents (can|cannot) use the household/);
      const signOutAndIn = async () => {
        await user.click(screen.getAllByRole("button", { name: "Sign out" })[0]!);
        await screen.findByRole("heading", { level: 1, name: "Welcome home" });
        await user.type(screen.getByLabelText("Email"), "bea@example.com");
        await user.type(screen.getByLabelText("Password"), "correct horse");
        await user.click(screen.getByRole("button", { name: "Sign in" }));
        await screen.findByRole("heading", { level: 1, name: "Now" });
        await user.click(screen.getAllByRole("link", { name: "House" })[0]!);
        await within(await screen.findByRole("region", { name: "Agents" })).findByText("Bea's agent");
      };
      return { ...view, user, signOutAndIn };
    }

    test("a settings answer from household A leaves household B's snapshot and read count untouched", async () => {
      const wait = held(() => json(200, { ...openSettings, enabled: false, version: 9 }));
      const { user, client, signOutAndIn } = await switchHouseholds({ [patch]: wait.handler });
      await user.click(master());
      await waitFor(() => expect(count(patch)).toBe(1));
      await signOutAndIn();
      await user.click(disclosure(0));
      expect(master()).toBeChecked();
      expect(toolSwitch("Delete a task")).not.toBeChecked();
      const reads = count(settingsPath);
      wait.release();
      await act(async () => {});
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(client.getQueryData<AgentSettings>(agentKeys.settings)).toEqual(settingsB);
      expect(count(settingsPath)).toBe(reads);
      expect(master()).toBeChecked();
      expect(toolSwitch("Delete a task")).not.toBeChecked();
    });

    test("a token being created for A is shown to nobody once B has signed in, and B's list is not read again", async () => {
      const wait = held(() => json(201, { token: made, secret }));
      const { user, signOutAndIn } = await switchHouseholds({ [create]: wait.handler });
      await user.type(nameField(), "Pantry agent");
      await user.type(passwordField(), password);
      await user.click(createKey());
      await waitFor(() => expect(count(create)).toBe(1));
      await signOutAndIn();
      const reads = count(tokensPath);
      wait.release();
      await act(async () => {});
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(document.body.textContent).not.toContain(secret);
      expect(within(panel()).queryByLabelText("Token")).toBeNull();
      expect(nameField()).toHaveValue("");
      expect(count(tokensPath)).toBe(reads);
    });
  });
});
