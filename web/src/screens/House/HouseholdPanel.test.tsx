import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FakeWebSocket } from "../../test/fakeWebSocket";
import { openSettings } from "../../test/agents";
import { json, mockSession, renderApp, sam, type Me } from "../../test/server";

const patch = "PATCH /api/v1/household";
const refusal = (status: number, code: string, message: string) => json(status, { code, message });
const notOwner: Me = {
  ...sam,
  member: { ...sam.member, id: "0198a000-0000-7000-8000-000000000011", name: "Noor", owner: false },
};

let server: ReturnType<typeof mockSession>;
afterEach(() => server.restore());

type Handlers = NonNullable<Parameters<typeof mockSession>[1]>;

/** House as `me` sees it. The household's zone lives in `state`, which `me` and the save answer read. */
async function open(me: Me = sam, extra: Handlers = {}) {
  const state = { zone: "Europe/Paris" };
  const current = () => ({ ...me, household: { ...me.household, time_zone: state.zone } });
  server = mockSession(me, {
    "GET /api/v1/me": () => json(200, current()),
    "GET /api/v1/agent-settings": () => json(200, openSettings),
    [patch]: async (request) => {
      const { time_zone } = (await request.json()) as { time_zone: string };
      state.zone = time_zone;
      return json(200, { id: me.household.id, time_zone });
    },
    ...extra,
  });
  const view = renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
  const socket = FakeWebSocket.all[0]!;
  act(() => socket.open());
  await within(panel()).findByText(/^Time zone:/);
  return { state, socket, user: userEvent.setup(), ...view };
}
const panel = () => screen.getByRole("region", { name: "Household" });
const changeKey = () => within(panel()).getByRole("button", { name: "Change time zone", expanded: false });
const count = (key: string) => server.requests.filter((request) => request === key).length;
const select = () => within(panel()).getByLabelText("Time zone") as HTMLSelectElement;

test("everyone reads the time zone as one line naming the city", async () => {
  await open(notOwner);
  expect(within(panel()).getByText(/^Time zone:/)).toHaveTextContent("Time zone: Paris");
});

test("a member who is not the owner has no control for the time zone: no key, no picker, nothing dimmed", async () => {
  await open(notOwner);
  expect(within(panel()).queryByRole("button", { name: /time zone/i })).toBeNull();
  expect(within(panel()).queryByRole("combobox")).toBeNull();
  expect(within(panel()).queryAllByRole("switch")).toHaveLength(0);
  expect(within(panel()).getByText(/Only the owner of the household changes this\./)).toBeVisible();
  expect(panel().querySelector("[aria-disabled], [disabled]")).toBeNull();
});

test("the owner changes the zone: Change opens the picker, Save asks once in a dialog, confirming saves and shows the new city", async () => {
  const { user } = await open();
  await user.click(changeKey());
  expect(select()).toHaveFocus();
  expect(select().value).toBe("Europe/Paris");
  await user.selectOptions(select(), "Asia/Tokyo");
  await user.click(within(panel()).getByRole("button", { name: "Save" }));
  expect(count(patch)).toBe(0);
  const dialog = await screen.findByRole("dialog", { name: "Change the time zone to Tokyo?" });
  expect(dialog).toHaveTextContent(
    "Dates and times stay as they are written. From now on the day begins and ends on Tokyo time.",
  );
  expect(within(dialog).getByRole("button", { name: "Keep Paris" })).toHaveFocus();
  await user.click(within(dialog).getByRole("button", { name: "Change time zone" }));
  await waitFor(() => expect(within(panel()).getByText(/^Time zone:/)).toHaveTextContent("Time zone: Tokyo"));
  expect(server.bodies[patch]).toEqual([{ time_zone: "Asia/Tokyo" }]);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(within(panel()).queryByLabelText("Time zone")).toBeNull();
  await waitFor(() => expect(changeKey()).toHaveFocus());
});

test("Keep sends nothing, leaves the picker open with what was chosen, and Escape does the same", async () => {
  const { user } = await open();
  await user.click(changeKey());
  await user.selectOptions(select(), "Asia/Tokyo");
  await user.click(within(panel()).getByRole("button", { name: "Save" }));
  await user.click(await screen.findByRole("button", { name: "Keep Paris" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(select().value).toBe("Asia/Tokyo");
  await user.click(within(panel()).getByRole("button", { name: "Save" }));
  await screen.findByRole("dialog");
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(count(patch)).toBe(0);
});

test("choosing the zone the household already has closes the picker and asks nothing", async () => {
  const { user } = await open();
  await user.click(changeKey());
  await user.click(within(panel()).getByRole("button", { name: "Save" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(within(panel()).queryByLabelText("Time zone")).toBeNull();
  expect(count(patch)).toBe(0);
  await waitFor(() => expect(changeKey()).toHaveFocus());
});

test("Escape in the picker closes it, sends nothing and puts the keyboard back on Change", async () => {
  const { user } = await open();
  await user.click(changeKey());
  await user.selectOptions(select(), "Asia/Tokyo");
  expect(select()).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(within(panel()).queryByLabelText("Time zone")).toBeNull();
  await waitFor(() => expect(changeKey()).toHaveFocus());
  expect(count(patch)).toBe(0);
  expect(within(panel()).getByText(/^Time zone:/)).toHaveTextContent("Time zone: Paris");
});

test("Cancel closes the picker without a request", async () => {
  const { user } = await open();
  await user.click(changeKey());
  await user.selectOptions(select(), "Asia/Tokyo");
  await user.click(within(panel()).getByRole("button", { name: "Cancel" }));
  expect(within(panel()).queryByLabelText("Time zone")).toBeNull();
  expect(count(patch)).toBe(0);
  expect(within(panel()).getByText(/^Time zone:/)).toHaveTextContent("Time zone: Paris");
});

test.each([
  [
    "a refused zone",
    () => refusal(422, "invalid_time_zone", "That time zone is not known."),
    "That time zone is not known.",
  ],
  [
    "a refused request limit",
    () => refusal(429, "too_many_requests", "Too many changes just now. Wait a little."),
    "Too many changes just now. Wait a little.",
  ],
  [
    "a refusal for a member who is not the owner",
    () => refusal(403, "not_household_owner", "Only the household's owner can change this."),
    "Only the household's owner can change this.",
  ],
  [
    "a server error",
    () => json(500, { code: "internal", message: "x" }),
    "That could not be saved. Try again in a moment.",
  ],
  [
    "no answer at all",
    () => Promise.reject(new TypeError("network")) as unknown as Response,
    "That could not be saved. Try again in a moment.",
  ],
])(
  "%s shows its note in the panel, closes the dialog and keeps the picker with the choice",
  async (_name, answer, note) => {
    const { user } = await open(sam, { [patch]: answer });
    await user.click(changeKey());
    await user.selectOptions(select(), "Asia/Tokyo");
    await user.click(within(panel()).getByRole("button", { name: "Save" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Change time zone" }));
    expect(await within(panel()).findByText(note)).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(select().value).toBe("Asia/Tokyo");
    expect(within(panel()).getByText(/^Time zone:/)).toHaveTextContent("Time zone: Paris");
  },
);

test("one press, one request: a double press and Enter then a click on Change time zone send one", async () => {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => (release = resolve));
  const { user } = await open(sam, {
    [patch]: async () => {
      await wait;
      return json(200, { id: sam.household.id, time_zone: "Asia/Tokyo" });
    },
  });
  await user.click(changeKey());
  await user.selectOptions(select(), "Asia/Tokyo");
  await user.click(within(panel()).getByRole("button", { name: "Save" }));
  const confirm = within(await screen.findByRole("dialog")).getByRole("button", { name: "Change time zone" });
  act(() => {
    confirm.click();
    confirm.click();
  });
  confirm.focus();
  await user.keyboard("{Enter}");
  await user.click(confirm);
  await waitFor(() => expect(count(patch)).toBe(1));
  act(() => release());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(count(patch)).toBe(1);
});

test("the owner's picker offers the full names and the line shows the city", async () => {
  const { user } = await open(sam, {
    "GET /api/v1/me": () =>
      json(200, { ...sam, household: { ...sam.household, time_zone: "America/Argentina/Buenos_Aires" } }),
  });
  expect(within(panel()).getByText(/^Time zone:/)).toHaveTextContent("Time zone: Buenos Aires");
  await user.click(changeKey());
  expect(select().value).toBe("America/Argentina/Buenos_Aires");
});

test("a change made in another window shows the new zone without a reload, and the lists are read again", async () => {
  const { state, socket } = await open(notOwner);
  state.zone = "Asia/Tokyo";
  const reads = () => count("GET /api/v1/me");
  const before = reads();
  act(() => socket.receive({ type: "household.changed" }));
  await waitFor(() => expect(within(panel()).getByText(/^Time zone:/)).toHaveTextContent("Time zone: Tokyo"));
  expect(reads()).toBeGreaterThan(before);
});

test("the owner's switches and the member's words live in this panel, and the Agents panel only points here", async () => {
  await open();
  expect(within(panel()).getByRole("switch", { name: "Agents can use the household" })).toBeChecked();
  const agents = screen.getByRole("region", { name: "Agents" });
  expect(within(agents).queryByRole("switch", { name: "Agents can use the household" })).toBeNull();
  expect(
    within(agents).getByText("The household's limits on what agents may do are in the Household panel."),
  ).toBeVisible();
});

test("when agent access is off, the Agents panel still says plainly that agents cannot use the household right now", async () => {
  await open(notOwner, { "GET /api/v1/agent-settings": () => json(200, { ...openSettings, enabled: false }) });
  const agents = screen.getByRole("region", { name: "Agents" });
  expect(await within(agents).findByText(/^Agents cannot use the household right now\./)).toBeVisible();
});
