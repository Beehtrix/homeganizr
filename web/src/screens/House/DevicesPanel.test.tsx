import { focusManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FakeWebSocket } from "../../test/fakeWebSocket";
import type { Device } from "../../devices/queries";
import { json, mockSession, renderApp, sam } from "../../test/server";

const listPath = "GET /api/v1/devices";
const removePath = (device: Device) => `DELETE /api/v1/devices/${device.id}`;
const noContent = () => new Response(null, { status: 204 });
const refusal = (status: number, code: string, message: string) => json(status, { code, message });

const here: Device = {
  id: "0198f000-0000-7000-8000-000000000001",
  browser: "chrome",
  system: "windows",
  current: true,
  signed_in: true,
  last_used_at: "2020-03-06T09:00:00Z",
};
const firefox: Device = {
  id: "0198f000-0000-7000-8000-000000000002",
  browser: "firefox",
  system: "mac",
  current: false,
  signed_in: true,
  last_used_at: "2020-03-05T09:00:00Z",
};
const phone: Device = {
  id: "0198f000-0000-7000-8000-000000000003",
  browser: "safari",
  system: "ios",
  current: false,
  signed_in: false,
  last_used_at: "2020-02-01T09:00:00Z",
};

let server: ReturnType<typeof mockSession>;
afterEach(() => {
  server.restore();
  localStorage.clear();
  sessionStorage.clear();
});

type Handlers = NonNullable<Parameters<typeof mockSession>[1]>;
type State = { devices: Device[] };

/** The House screen with the member's devices on the server and its live socket open. */
async function open(initial: Device[] = [here, firefox], extra: Handlers | ((state: State) => Handlers) = {}) {
  const state: State = { devices: initial };
  server = mockSession(sam, {
    [listPath]: () => json(200, state.devices),
    ...(typeof extra === "function" ? extra(state) : extra),
  });
  renderApp("/house");
  await screen.findByRole("heading", { level: 1, name: "House" });
  await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
  const socket = FakeWebSocket.all[0]!;
  act(() => socket.open());
  await within(panel()).findByText("A device you don't use for 90 days leaves this list on its own.");
  return { state, socket, user: userEvent.setup() };
}
const panel = () => screen.getByRole("region", { name: "Devices" });
const count = (key: string) => server.requests.filter((request) => request === key).length;
const rowOf = (name: string) => within(panel()).getByText(name, { selector: "span[class*=name]" }).closest("li")!;
const removeKey = (name: string) => within(panel()).getByRole("button", { name: `Remove ${name}` });
const pressTwice = (element: HTMLElement) =>
  act(() => {
    element.click();
    element.click();
  });
function held(answer: () => Response) {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { release: () => release(), handler: async () => (await wait, answer()) };
}

test("the Devices panel is the last one on House, after Agents", async () => {
  await open();
  expect(screen.getAllByRole("region")).toHaveLength(7);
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

test("each line says the browser and system in words, whether it is signed in, and the day it was last used", async () => {
  await open([here, firefox, phone]);
  const current = rowOf("Chrome on Windows");
  expect(within(current).getByText("This device")).toBeVisible();
  expect(within(current).getByText("Signed in")).toBeVisible();
  expect(within(current).getByText("Last used 6 March 2020")).toBeVisible();
  const other = rowOf("Firefox on Mac");
  expect(within(other).queryByText("This device")).toBeNull();
  expect(within(other).getByText("Signed in")).toBeVisible();
  expect(within(other).getByText("Last used 5 March 2020")).toBeVisible();
  const signedOut = rowOf("Safari on iOS");
  expect(within(signedOut).getByText("Not signed in")).toBeVisible();
  expect(within(signedOut).getByText("Last used 1 February 2020")).toBeVisible();
});

test("a day in the current year has no year", async () => {
  const today = new Date();
  await open([{ ...here, last_used_at: today.toISOString() }]);
  expect(within(panel()).getByText(/^Last used \d{1,2} [A-Z][a-z]+$/)).toBeVisible();
});

test("when only one half is known the line says that half, and when neither is it says A browser", async () => {
  await open([
    here,
    { ...firefox, system: "other" },
    { ...phone, browser: "other", system: "android" },
    { ...phone, id: "0198f000-0000-7000-8000-000000000004", browser: "other", system: "other" },
  ]);
  expect(within(panel()).getByText("Firefox", { selector: "span[class*=name]" })).toBeVisible();
  expect(within(panel()).getByText("A browser on Android", { selector: "span[class*=name]" })).toBeVisible();
  expect(within(panel()).getByText("A browser", { selector: "span[class*=name]" })).toBeVisible();
});

test("the list is shown in the order the server sends: this device first, then the others", async () => {
  await open([here, firefox, phone]);
  const names = within(panel())
    .getAllByRole("listitem")
    .map((item) => item.querySelector("span[class*=name]")?.textContent);
  expect(names).toEqual(["Chrome on Windows", "Firefox on Mac", "Safari on iOS"]);
});

test("every line but this device's has a Remove key, and this device has none", async () => {
  await open([here, firefox, phone]);
  expect(within(rowOf("Chrome on Windows")).queryByRole("button")).toBeNull();
  expect(within(panel()).getAllByRole("button", { name: /^Remove / })).toHaveLength(2);
  expect(removeKey("Firefox on Mac")).toHaveTextContent("Remove");
  expect(removeKey("Safari on iOS")).toHaveTextContent("Remove");
});

test("nothing in the panel speaks of tries, waits, pauses or counts", async () => {
  await open([here, firefox, phone]);
  expect(panel().textContent).not.toMatch(/wrong|tr(y|ies)|wait|paus|attempt|\d+ (device|time)s?\b|locked|blocked/i);
});

test("Remove asks first, naming the device, with the exact text and keys; Keep it sends nothing", async () => {
  const { user } = await open();
  await user.click(removeKey("Firefox on Mac"));
  const dialog = await screen.findByRole("dialog", { name: "Remove Firefox on Mac?" });
  expect(
    within(dialog).getByText(
      "It is signed out now and no longer remembered. Signing in there again works as on a new device.",
    ),
  ).toBeVisible();
  expect(within(dialog).getByRole("button", { name: "Keep it" })).toHaveFocus();
  expect(within(dialog).getByRole("button", { name: "Remove device" })).toBeVisible();
  await user.click(within(dialog).getByRole("button", { name: "Keep it" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(server.requests.filter((request) => request.startsWith("DELETE"))).toEqual([]);
  expect(removeKey("Firefox on Mac")).toHaveFocus();
});

test("Escape closes the dialog and sends nothing", async () => {
  const { user } = await open();
  await user.click(removeKey("Firefox on Mac"));
  await screen.findByRole("dialog");
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(count(removePath(firefox))).toBe(0);
});

test("confirming removes once even when pressed twice, says it, and the line leaves; focus goes to the next key", async () => {
  const wait = held(noContent);
  const { user, state } = await open([here, firefox, phone], (current) => ({
    [removePath(firefox)]: async () => {
      const answer = await wait.handler();
      current.devices = current.devices.filter((device) => device.id !== firefox.id);
      return answer;
    },
  }));
  await user.click(removeKey("Firefox on Mac"));
  const dialog = await screen.findByRole("dialog");
  pressTwice(within(dialog).getByRole("button", { name: "Remove device" }));
  await waitFor(() => expect(count(removePath(firefox))).toBe(1));
  expect(screen.getByRole("dialog")).toBeVisible(); // stays open while the request is on its way
  act(() => wait.release());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(within(panel()).queryByText("Firefox on Mac")).toBeNull());
  expect(await screen.findByText("Firefox on Mac removed.")).toBeInTheDocument();
  await waitFor(() => expect(removeKey("Safari on iOS")).toHaveFocus());
  expect(count(removePath(firefox))).toBe(1);
  expect(state.devices.map((device) => device.id)).toEqual([here.id, phone.id]);
});

test("Enter pressed twice on the confirm key still sends one request", async () => {
  const wait = held(noContent);
  const { user } = await open([here, firefox], { [removePath(firefox)]: wait.handler });
  await user.click(removeKey("Firefox on Mac"));
  const dialog = await screen.findByRole("dialog");
  within(dialog).getByRole("button", { name: "Remove device" }).focus();
  await user.keyboard("{Enter}{Enter}");
  await waitFor(() => expect(count(removePath(firefox))).toBe(1));
  act(() => wait.release());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(count(removePath(firefox))).toBe(1);
});

test("the last remaining Remove key leaves focus on the panel, not on the page", async () => {
  const { user } = await open([here, firefox], (state) => ({
    [removePath(firefox)]: () => {
      state.devices = [here];
      return noContent();
    },
  }));
  await user.click(removeKey("Firefox on Mac"));
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove device" }));
  await waitFor(() => expect(within(panel()).queryByText("Firefox on Mac")).toBeNull());
  await waitFor(() => expect(panel().contains(document.activeElement)).toBe(true));
});

test("a device already gone when removed is just gone: no error, the list is read again", async () => {
  const { user } = await open([here, firefox], (state) => ({
    [removePath(firefox)]: () => {
      state.devices = [here];
      return refusal(404, "device_not_found", "That device is not in your list.");
    },
  }));
  await user.click(removeKey("Firefox on Mac"));
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove device" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(within(panel()).queryByText("Firefox on Mac")).toBeNull());
  expect(screen.queryByText("That device is not in your list.")).toBeNull();
  expect(count(listPath)).toBeGreaterThan(1);
});

test("a wait answer shows the server's plain note in the dialog and keeps it open, and the key works again", async () => {
  let answers = 0;
  const { user } = await open([here, firefox], {
    [removePath(firefox)]: () => {
      answers += 1;
      return answers === 1
        ? refusal(429, "too_many_requests", "Too many changes just now. Wait a little.")
        : noContent();
    },
  });
  await user.click(removeKey("Firefox on Mac"));
  const dialog = await screen.findByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: "Remove device" }));
  expect(await within(dialog).findByText("Too many changes just now. Wait a little.")).toBeVisible();
  expect(screen.getByRole("dialog")).toBeVisible();
  await user.click(within(dialog).getByRole("button", { name: "Remove device" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(count(removePath(firefox))).toBe(2);
});

test("another refusal shows the server's note in the dialog, or a plain one when it has none", async () => {
  const { user } = await open([here, firefox], { [removePath(firefox)]: () => new Response(null, { status: 500 }) });
  await user.click(removeKey("Firefox on Mac"));
  const dialog = await screen.findByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: "Remove device" }));
  expect(await within(dialog).findByText("That did not work. Try again in a moment.")).toBeVisible();
});

test("the server saying it is this device closes the dialog, reads the list again and says why under it", async () => {
  const { user } = await open([here, firefox], {
    [removePath(firefox)]: () => refusal(409, "current_device", "That is this device. Sign out to leave it."),
  });
  await user.click(removeKey("Firefox on Mac"));
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove device" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(await within(panel()).findByText("That is this device. Sign out to leave it.")).toBeVisible();
});

test("a device removed in another window while its dialog is open closes the dialog", async () => {
  const { user, state, socket } = await open([here, firefox, phone]);
  await user.click(removeKey("Firefox on Mac"));
  await screen.findByRole("dialog");
  state.devices = [here, phone];
  act(() => socket.receive({ type: "devices.changed" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(within(panel()).queryByText("Firefox on Mac")).toBeNull();
});

test("a list that cannot be read says so and offers Try again", async () => {
  let fail = true;
  server = mockSession(sam, {
    [listPath]: () => (fail ? json(500, { code: "internal", message: "x" }) : json(200, [here, firefox])),
  });
  const user = userEvent.setup();
  renderApp("/house");
  expect(
    await within(await screen.findByRole("region", { name: "Devices" })).findByText(
      "Your devices could not be loaded.",
    ),
  ).toBeVisible();
  fail = false;
  await user.click(within(panel()).getByRole("button", { name: "Try again" }));
  expect(await within(panel()).findByText("Firefox on Mac")).toBeVisible();
});

describe("live", () => {
  test("a sign-in or a removal in another window changes the list", async () => {
    const { state, socket } = await open([here]);
    expect(within(panel()).queryByText("Firefox on Mac")).toBeNull();
    state.devices = [here, firefox];
    act(() => socket.receive({ type: "devices.changed" }));
    expect(await within(panel()).findByText("Firefox on Mac")).toBeVisible();
    state.devices = [here];
    act(() => socket.receive({ type: "devices.changed" }));
    await waitFor(() => expect(within(panel()).queryByText("Firefox on Mac")).toBeNull());
  });

  test("the list is read again when the window comes back to the front", async () => {
    const { state } = await open([here]);
    state.devices = [here, { ...firefox, last_used_at: "2020-03-07T09:00:00Z" }];
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    expect(await within(panel()).findByText("Firefox on Mac")).toBeVisible();
    act(() => focusManager.setFocused(undefined));
  });
});
