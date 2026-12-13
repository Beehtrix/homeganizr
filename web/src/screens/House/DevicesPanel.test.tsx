import { focusManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { vi } from "vitest";
import { FakeBroadcastChannel } from "../../test/fakeBroadcastChannel";
import { FakeWebSocket } from "../../test/fakeWebSocket";
import { sessionCheckTimeout, sessionHoldTimeout } from "../../session/queries";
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeBroadcastChannel.reset();
  server.restore();
  localStorage.clear();
  sessionStorage.clear();
});

type Handlers = NonNullable<Parameters<typeof mockSession>[1]>;
type State = { devices: Device[] };

/** The House screen with the member's devices on the server and its live socket open. */
async function open(
  initial: Device[] = [here, firefox],
  extra: Handlers | ((state: State) => Handlers) = {},
  me: typeof sam = sam,
) {
  const state: State = { devices: initial };
  server = mockSession(me, {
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
const rowOf = (name: string) => within(panel()).getByText(name).closest("li")!;
/** The Remove key of a device: its words, then the day it was last used, which tells two lines with the same words apart. */
const removeKey = (name: string, lastUsed?: string) =>
  within(panel()).getByRole("button", {
    name: lastUsed ? `Remove ${name}, last used ${lastUsed}` : (text) => text.startsWith(`Remove ${name}, last used `),
  });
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

test("the day is the one on the household's calendar, not on UTC's", async () => {
  // 23:30 UTC on the 6th is already the 7th in Paris, and still the 6th in Los Angeles.
  const late = { ...firefox, last_used_at: "2020-03-06T23:30:00Z" };
  await open([here, late]);
  expect(within(rowOf("Firefox on Mac")).getByText("Last used 7 March 2020")).toBeVisible();
  expect(removeKey("Firefox on Mac", "7 March 2020")).toBeVisible();
});

test("the day follows the household's time zone when it is behind UTC", async () => {
  const losAngeles = { ...sam, household: { ...sam.household, time_zone: "America/Los_Angeles" } };
  const early = { ...firefox, last_used_at: "2020-03-07T03:00:00Z" };
  await open([here, early], {}, losAngeles);
  expect(within(rowOf("Firefox on Mac")).getByText("Last used 6 March 2020")).toBeVisible();
});

test("the label, the day and the month stay together on one line in every language", async () => {
  const nbsp = "\u00a0";
  await open([here, firefox]);
  expect(within(rowOf("Firefox on Mac")).getByText("Last used 5 March 2020").textContent).toBe(
    `Last used${nbsp}5${nbsp}March${nbsp}2020`,
  );
});

test.each([
  ["fr", "Dernière utilisation\u00a0:\u00a05\u00a0mars\u00a02020"],
  ["es", "Último uso:\u00a05\u00a0de\u00a0marzo\u00a0de\u00a02020"],
])("the label, the day and the month stay together in %s", async (language, text) => {
  const speaker = { ...sam, member: { ...sam.member, language: language as "fr" | "es" } };
  server = mockSession(speaker, { [listPath]: () => json(200, [here, firefox]) });
  renderApp("/house");
  const line = await screen.findByText(text.replace(/\u00a0/g, " "), { selector: "span" });
  expect(line.textContent).toBe(text);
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
  expect(within(panel()).getByText("Firefox")).toBeVisible();
  expect(within(panel()).getByText("A browser on Android")).toBeVisible();
  expect(within(panel()).getByText("A browser")).toBeVisible();
});

test("the list is shown in the order the server sends: this device first, then the others", async () => {
  await open([here, firefox, phone]);
  const known = ["Chrome on Windows", "Firefox on Mac", "Safari on iOS"];
  const names = within(panel())
    .getAllByRole("listitem")
    .map((item) => known.find((name) => within(item).queryByText(name)));
  expect(names).toEqual(["Chrome on Windows", "Firefox on Mac", "Safari on iOS"]);
});

test("every line but this device's has a Remove key, and this device has none", async () => {
  await open([here, firefox, phone]);
  expect(within(rowOf("Chrome on Windows")).queryByRole("button")).toBeNull();
  expect(within(panel()).getAllByRole("button", { name: /^Remove / })).toHaveLength(2);
  // What shows is "Remove"; the day it was last used is in the name a screen reader gives.
  expect(removeKey("Firefox on Mac", "5 March 2020")).toHaveTextContent(/^Remove$/);
  expect(removeKey("Safari on iOS", "1 February 2020")).toHaveTextContent(/^Remove$/);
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

test("two lines with the same words are told apart by the day, on the key and in the dialog", async () => {
  const older = { ...firefox, id: "0198f000-0000-7000-8000-000000000005", last_used_at: "2020-01-10T09:00:00Z" };
  const { user } = await open([here, firefox, older]);
  const keys = within(panel()).getAllByRole("button", { name: /^Remove Firefox on Mac/ });
  expect(keys.map((key) => key.getAttribute("aria-label"))).toEqual([
    "Remove Firefox on Mac, last used 5 March 2020",
    "Remove Firefox on Mac, last used 10 January 2020",
  ]);
  await user.click(removeKey("Firefox on Mac", "10 January 2020"));
  const dialog = await screen.findByRole("dialog", { name: "Remove Firefox on Mac?" });
  expect(within(dialog).getByText("Last used 10 January 2020.")).toBeVisible();
  expect(within(dialog).queryByText(/5 March/)).toBeNull();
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

describe("sign out everywhere else", () => {
  const othersPath = "POST /api/v1/devices/sign-out-others";
  const key = () => within(panel()).getByRole("button", { name: "Sign out everywhere else" });
  const confirmKey = (dialog: HTMLElement) => within(dialog).getByRole("button", { name: "Sign out everywhere else" });
  const meChecks = () => server.requests.filter((request) => request === "GET /api/v1/me").length;
  const heading = () => screen.queryByRole("heading", { level: 1, name: "House" });

  test("the key is always under the list, even when this device is the only line", async () => {
    await open([here]);
    expect(key()).toBeVisible();
    expect(within(panel()).getByText("A device you don't use for 90 days leaves this list on its own.")).toBeVisible();
    expect(within(panel()).queryByText("Signed out everywhere else.")).toBeNull();
  });

  test("the key is there while the list is still loading, and works", async () => {
    const wait = held(() => json(200, [here, firefox]));
    server = mockSession(sam, { [listPath]: wait.handler, [othersPath]: noContent });
    renderApp("/house");
    await screen.findByRole("heading", { level: 1, name: "House" });
    await within(panel()).findByText("Loading your devices…");
    expect(key()).toBeVisible();
    const user = userEvent.setup();
    await user.click(key());
    await user.click(confirmKey(await screen.findByRole("dialog")));
    await waitFor(() => expect(count(othersPath)).toBe(1));
    act(() => wait.release());
  });

  test("the key is there when the list could not be read, beside the retry key, and works", async () => {
    server = mockSession(sam, {
      [listPath]: () => new Response(null, { status: 500 }),
      [othersPath]: noContent,
    });
    renderApp("/house");
    await screen.findByRole("heading", { level: 1, name: "House" });
    await within(panel()).findByRole("button", { name: "Try again" });
    expect(key()).toBeVisible();
    const user = userEvent.setup();
    await user.click(key());
    await user.click(confirmKey(await screen.findByRole("dialog")));
    await waitFor(() => expect(count(othersPath)).toBe(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  test("the success line goes when another device signs in and joins the list", async () => {
    const { user, state, socket } = await open([here, firefox], (current) => ({
      [othersPath]: () => {
        current.devices = [here];
        return noContent();
      },
    }));
    await user.click(key());
    await user.click(confirmKey(await screen.findByRole("dialog")));
    expect(await within(panel()).findByText("Signed out everywhere else.")).toBeVisible();
    await waitFor(() => expect(within(panel()).queryByText("Firefox on Mac")).toBeNull());
    expect(within(panel()).getByText("Signed out everywhere else.")).toBeVisible(); // nothing else is signed in: still true
    state.devices = [here, phone];
    act(() => socket.receive({ type: "devices.changed" }));
    expect(await within(panel()).findByText("Safari on iOS")).toBeVisible();
    expect(within(panel()).queryByText("Signed out everywhere else.")).toBeNull();
  });

  test("it asks first, with the exact words; Keep them sends nothing and focus returns to the key", async () => {
    const { user } = await open();
    await user.click(key());
    const dialog = await screen.findByRole("dialog", { name: "Sign out everywhere else?" });
    expect(
      within(dialog).getByText(
        "Every other device is signed out now and no longer remembered. Signing in there again works as on a new device. This device stays signed in.",
      ),
    ).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Keep them" })).toHaveFocus();
    expect(confirmKey(dialog)).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "Keep them" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(count(othersPath)).toBe(0);
    expect(key()).toHaveFocus();
  });

  test("Escape closes the dialog and sends nothing", async () => {
    const { user } = await open();
    await user.click(key());
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(count(othersPath)).toBe(0);
    expect(key()).toHaveFocus();
  });

  test("confirming sends one request when pressed twice, stays open and busy meanwhile, then reads the list again and says so", async () => {
    const wait = held(noContent);
    const { user, state } = await open([here, firefox, phone], (current) => ({
      [othersPath]: async () => {
        const answer = await wait.handler();
        current.devices = [here];
        return answer;
      },
    }));
    const lists = count(listPath);
    await user.click(key());
    const dialog = await screen.findByRole("dialog");
    pressTwice(confirmKey(dialog));
    await waitFor(() => expect(count(othersPath)).toBe(1));
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(confirmKey(dialog)).toHaveAttribute("aria-disabled", "true");
    expect(within(dialog).getByRole("button", { name: "Keep them" })).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeVisible(); // no way out while it is on its way
    act(() => wait.release());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(within(panel()).queryByText("Firefox on Mac")).toBeNull());
    expect(count(listPath)).toBeGreaterThan(lists);
    expect(count(othersPath)).toBe(1);
    expect(within(panel()).getAllByRole("listitem")).toHaveLength(1);
    expect(await within(panel()).findByText("Signed out everywhere else.")).toBeVisible();
    // Said to a screen reader the way the other confirmations are, in the panel's polite region.
    await waitFor(() =>
      expect(
        within(panel())
          .getAllByRole("status")
          .map((region) => region.textContent),
      ).toContain("Signed out everywhere else."),
    );
    expect(key()).toHaveFocus();
    expect(state.devices).toEqual([here]);
  });

  test("Enter pressed twice on the confirm key still sends one request", async () => {
    const wait = held(noContent);
    const { user } = await open([here, firefox], { [othersPath]: wait.handler });
    await user.click(key());
    const dialog = await screen.findByRole("dialog");
    confirmKey(dialog).focus();
    await user.keyboard("{Enter}{Enter}");
    await waitFor(() => expect(count(othersPath)).toBe(1));
    act(() => wait.release());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(count(othersPath)).toBe(1);
  });

  test("a wait answer shows the server's plain note in the dialog, keeps it open, and the key works again", async () => {
    let answers = 0;
    const { user } = await open([here, firefox], {
      [othersPath]: () => {
        answers += 1;
        return answers === 1
          ? refusal(429, "too_many_requests", "Too many changes just now. Wait a little.")
          : noContent();
      },
    });
    await user.click(key());
    const dialog = await screen.findByRole("dialog");
    await user.click(confirmKey(dialog));
    expect(await within(dialog).findByText("Too many changes just now. Wait a little.")).toBeVisible();
    expect(within(panel()).queryByText("Signed out everywhere else.")).toBeNull();
    await user.click(confirmKey(dialog));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(count(othersPath)).toBe(2);
  });

  test("another failure shows the plain note and says nothing was done", async () => {
    const { user } = await open([here, firefox], { [othersPath]: () => new Response(null, { status: 500 }) });
    await user.click(key());
    const dialog = await screen.findByRole("dialog");
    await user.click(confirmKey(dialog));
    expect(await within(dialog).findByText("That did not work. Try again in a moment.")).toBeVisible();
    expect(within(panel()).queryByText("Signed out everywhere else.")).toBeNull();
    expect(panel().textContent).not.toMatch(/\d+ (device|time)s?\b|tries|attempt/i);
  });

  test("the note goes when the key is pressed again", async () => {
    const { user } = await open([here, firefox], { [othersPath]: noContent });
    await user.click(key());
    await user.click(confirmKey(await screen.findByRole("dialog")));
    expect(await within(panel()).findByText("Signed out everywhere else.")).toBeVisible();
    await user.click(key());
    expect(within(panel()).queryByText("Signed out everywhere else.")).toBeNull();
  });

  describe("the window and the browser stay signed in", () => {
    /**
     * The browser's cookie and the server's sessions: the old session is good until the server commits the operation (when
     * it receives the request), and the new cookie is stored only when the browser has the answer.
     */
    type Browser = { cookie: "old" | "new"; oldEnded: boolean };
    const signedIn = (browser: Browser) =>
      browser.cookie === "new" || !browser.oldEnded ? json(200, sam) : refusal(401, "not_signed_in", "Sign in.");
    const operation = (browser: Browser, answer: { release: () => void }) => async () => {
      browser.oldEnded = true;
      await new Promise<void>((resolve) => (answer.release = resolve));
      browser.cookie = "new";
      return noContent();
    };
    function pressing(browser: Browser, answer: { release: () => void }) {
      return open([here, firefox], {
        "GET /api/v1/me": () => signedIn(browser),
        [othersPath]: operation(browser, answer),
      });
    }

    test("session.ended before the answer: no check until it is answered, then the same member, reconnected", async () => {
      const browser: Browser = { cookie: "old", oldEnded: false };
      const answer = { release: () => undefined };
      const { user, socket } = await pressing(browser, answer);
      const checks = meChecks();
      await user.click(key());
      await user.click(confirmKey(await screen.findByRole("dialog")));
      await waitFor(() => expect(count(othersPath)).toBe(1));
      act(() => socket.receive({ type: "session.ended" })); // beats the answer, and the browser still holds the old cookie
      act(() => socket.receive({ type: "devices.changed" }));
      await act(async () => {});
      expect(meChecks()).toBe(checks); // not asked: the old cookie would say signed out
      expect(heading()).toBeInTheDocument();
      act(() => answer.release());
      await waitFor(() => expect(FakeWebSocket.all).toHaveLength(2)); // asked, same member, reconnected
      expect(meChecks()).toBe(checks + 1);
      expect(heading()).toBeInTheDocument();
      expect(await within(panel()).findByText("Signed out everywhere else.")).toBeVisible();
    });

    test("session.ended after the answer: asked at once, same member, reconnected", async () => {
      const browser: Browser = { cookie: "old", oldEnded: false };
      const answer = { release: () => undefined };
      const { user, socket } = await pressing(browser, answer);
      await user.click(key());
      await user.click(confirmKey(await screen.findByRole("dialog")));
      await waitFor(() => expect(count(othersPath)).toBe(1));
      act(() => answer.release());
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      act(() => socket.receive({ type: "session.ended" }));
      await waitFor(() => expect(FakeWebSocket.all).toHaveLength(2));
      expect(heading()).toBeInTheDocument();
    });

    test("a request refused with the old cookie while the answer is on its way does not send the window to sign-in", async () => {
      const browser: Browser = { cookie: "old", oldEnded: false };
      const answer = { release: () => undefined };
      let refuse = false;
      const { user } = await open([here, firefox], {
        "GET /api/v1/me": () => signedIn(browser),
        [listPath]: () =>
          refuse && browser.cookie === "old" ? refusal(401, "not_signed_in", "Sign in.") : json(200, [here]),
        [othersPath]: operation(browser, answer),
      });
      await user.click(key());
      await user.click(confirmKey(await screen.findByRole("dialog")));
      await waitFor(() => expect(count(othersPath)).toBe(1));
      refuse = true;
      act(() => focusManager.setFocused(false));
      act(() => focusManager.setFocused(true)); // a read made now is sent with the old cookie, and refused
      await waitFor(() => expect(count(listPath)).toBeGreaterThan(1));
      await act(async () => {});
      expect(heading()).toBeInTheDocument();
      act(() => answer.release());
      await waitFor(() => expect(meChecks()).toBeGreaterThan(1));
      await act(async () => {});
      expect(heading()).toBeInTheDocument();
      act(() => focusManager.setFocused(undefined));
    });

    test("this window's own request that never answers holds the check no longer than 10 seconds, and is then given up", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const browser: Browser = { cookie: "old", oldEnded: false };
      const { user, socket } = await open([here, firefox], {
        "GET /api/v1/me": () => signedIn(browser),
        [othersPath]: () => new Promise<Response>(() => undefined), // the server never answers
      });
      const checks = meChecks();
      await user.click(key());
      const dialog = await screen.findByRole("dialog");
      await user.click(confirmKey(dialog));
      await waitFor(() => expect(count(othersPath)).toBe(1));
      act(() => socket.receive({ type: "session.ended" }));
      await act(() => vi.advanceTimersByTimeAsync(sessionHoldTimeout - 1000));
      expect(meChecks()).toBe(checks); // still waiting
      expect(heading()).toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(1500));
      await waitFor(() => expect(meChecks()).toBeGreaterThan(checks)); // asked after 10 seconds, whatever
      // The request itself is given up: the dialog says so and the key can be pressed again.
      expect(await within(dialog).findByText("That did not work. Try again in a moment.")).toBeVisible();
      expect(confirmKey(dialog)).not.toHaveAttribute("aria-disabled");
    });

    test("a refusal that is not about this key still ends the session at once", async () => {
      const { socket } = await open([here, firefox]);
      server.restore();
      server = mockSession(sam, { "GET /api/v1/me": () => refusal(401, "not_signed_in", "Sign in.") });
      act(() => socket.receive({ type: "session.ended" }));
      expect(await screen.findByRole("heading", { level: 1, name: "Welcome home" })).toBeInTheDocument();
    });
  });

  describe("another tab of the same browser", () => {
    const line = "homeganizr-session-others";
    async function openWithSibling() {
      vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
      const opened = await open([here, firefox], {
        "GET /api/v1/me": () => json(200, sam),
        [othersPath]: noContent,
      });
      const sibling = new FakeBroadcastChannel(line); // the other tab
      return { ...opened, sibling };
    }
    const flush = () => act(async () => {});

    test("the pressing tab says it started and settled, with the same id, and nothing else", async () => {
      const { user } = await openWithSibling();
      await user.click(key());
      await user.click(confirmKey(await screen.findByRole("dialog")));
      await waitFor(() => expect(FakeBroadcastChannel.sent).toHaveLength(2));
      const [started, settled] = FakeBroadcastChannel.sent.map((sent) => sent.data as { kind: string; id: string });
      expect(started).toMatchObject({ kind: "started" });
      expect(settled).toEqual({ kind: "settled", id: started!.id });
    });

    test("a sibling's request on its way holds the check until it has settled", async () => {
      const { socket, sibling } = await openWithSibling();
      const checks = meChecks();
      sibling.postMessage({ kind: "started", id: "tab-2" });
      await flush();
      act(() => socket.receive({ type: "session.ended" }));
      await flush();
      expect(meChecks()).toBe(checks);
      expect(heading()).toBeInTheDocument();
      sibling.postMessage({ kind: "settled", id: "tab-2" });
      await waitFor(() => expect(FakeWebSocket.all).toHaveLength(2));
      expect(meChecks()).toBe(checks + 1);
      expect(heading()).toBeInTheDocument();
    });

    test("a sibling that never settles holds the check no longer than 10 seconds", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const { socket, sibling } = await openWithSibling();
      const checks = meChecks();
      sibling.postMessage({ kind: "started", id: "tab-2" });
      await flush();
      act(() => socket.receive({ type: "session.ended" }));
      await act(() => vi.advanceTimersByTimeAsync(sessionHoldTimeout - 500));
      expect(meChecks()).toBe(checks);
      await act(() => vi.advanceTimersByTimeAsync(1000));
      await waitFor(() => expect(meChecks()).toBeGreaterThan(checks));
      expect(sessionCheckTimeout).toBe(10_000);
    });

    test("what a sibling says never signs anyone out and never skips the check: the server decides", async () => {
      server?.restore();
      vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
      let signedIn = true;
      server = mockSession(sam, {
        "GET /api/v1/me": () => (signedIn ? json(200, sam) : refusal(401, "not_signed_in", "Sign in.")),
        [listPath]: () => json(200, [here]),
      });
      renderApp("/house");
      await screen.findByRole("heading", { level: 1, name: "House" });
      await waitFor(() => expect(FakeWebSocket.all).toHaveLength(1));
      act(() => FakeWebSocket.all[0]!.open());
      const sibling = new FakeBroadcastChannel(line);
      const checks = meChecks();
      sibling.postMessage({ kind: "started", id: "tab-2" });
      sibling.postMessage({ kind: "settled", id: "tab-2" });
      sibling.postMessage({ kind: "signed-out", id: "tab-2" }); // nothing the window knows
      sibling.postMessage("sign me out");
      sibling.postMessage({ kind: "started", id: "x".repeat(100) });
      await flush();
      expect(heading()).toBeInTheDocument();
      expect(meChecks()).toBe(checks); // a message alone asks nothing and changes nothing
      // The server says the browser is signed out: a settled sibling does not stop that.
      signedIn = false;
      act(() => FakeWebSocket.all[0]!.receive({ type: "session.ended" }));
      expect(await screen.findByRole("heading", { level: 1, name: "Welcome home" })).toBeInTheDocument();
    });

    test("without a BroadcastChannel a sibling is heard through storage events: it holds the check until it settles", async () => {
      vi.stubGlobal("BroadcastChannel", undefined);
      const { socket } = await open([here, firefox], {
        "GET /api/v1/me": () => json(200, sam),
        [othersPath]: noContent,
      });
      const checks = meChecks();
      const said = (kind: string) =>
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: "homeganizr.session-others",
            newValue: JSON.stringify({ kind, id: "tab-2", at: Date.now(), n: Math.random() }),
          }),
        );
      said("started");
      await flush();
      act(() => socket.receive({ type: "session.ended" }));
      await flush();
      expect(meChecks()).toBe(checks); // held
      expect(heading()).toBeInTheDocument();
      said("settled");
      await waitFor(() => expect(FakeWebSocket.all).toHaveLength(2));
      expect(meChecks()).toBe(checks + 1);
      expect(heading()).toBeInTheDocument();
    });

    test("without a BroadcastChannel the pressing tab writes its messages to storage and takes them away at once", async () => {
      vi.stubGlobal("BroadcastChannel", undefined);
      const written: unknown[] = [];
      const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation((name, value) => {
        if (name === "homeganizr.session-others") written.push(JSON.parse(value));
      });
      const remove = vi.spyOn(Storage.prototype, "removeItem");
      const { user } = await open([here, firefox], { [othersPath]: noContent });
      await user.click(key());
      await user.click(confirmKey(await screen.findByRole("dialog")));
      await waitFor(() => expect(written).toHaveLength(2));
      const [started, settled] = written as { kind: string; id: string }[];
      expect(started).toMatchObject({ kind: "started" });
      expect(settled).toMatchObject({ kind: "settled", id: started!.id });
      expect(remove).toHaveBeenCalledWith("homeganizr.session-others");
      set.mockRestore();
      remove.mockRestore();
    });

    test("without a BroadcastChannel the key still works, and a window with nothing on its way goes to sign-in at once", async () => {
      vi.stubGlobal("BroadcastChannel", undefined);
      const { user, socket } = await open([here, firefox], { [othersPath]: noContent });
      await user.click(key());
      await user.click(confirmKey(await screen.findByRole("dialog")));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      server.restore();
      server = mockSession(sam, { "GET /api/v1/me": () => refusal(401, "not_signed_in", "Sign in.") });
      act(() => socket.receive({ type: "session.ended" }));
      expect(await screen.findByRole("heading", { level: 1, name: "Welcome home" })).toBeInTheDocument();
    });
  });
});
