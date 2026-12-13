import type { BrowserContext } from "@playwright/test";
import { addMemberWindow } from "./agents";
import {
  backdateDevice,
  devicesOf,
  devicesPanel,
  edgeOnWindows,
  firefoxOnMac,
  houseTitle,
  lastUsedPattern,
  notSignedInTag,
  openHouse,
  safariOnIos,
  signedInTag,
  signInOnNewBrowser,
  signInTitle,
  signOutFromHouse,
} from "./devices";
import { openResetLink, waitForResetMail } from "./password-reset";
import {
  createMember,
  expect,
  field,
  fillSignIn,
  newBrowserContext,
  open,
  password,
  submitSignIn,
  test,
  whoAmI,
  words,
} from "./support";
import { computer, observeLive, phone } from "./tasks";

const en = (key: string) => words("en", key);
const thisDevice = en("devices.thisDevice");

/** Words about tries, waits or pauses: nothing in the panel may use them, whatever happened to the member's email. */
const blame = /\b(tries|try|tried|wrong|wait|waiting|paused?|pause|attempts?|failed|locked)\b/i;

/** Browsers a test opens besides its own page's: closed at the end, whatever happened. */
const opened: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(opened.splice(0).map((context) => context.close()));
});
async function elsewhere(
  browser: Parameters<typeof signInOnNewBrowser>[0],
  email: string,
  options: Parameters<typeof signInOnNewBrowser>[3],
  pass = password,
) {
  const window = await signInOnNewBrowser(browser, email, pass, options);
  opened.push(window.context);
  return window;
}

test.describe("the Devices panel on House", () => {
  test.use({ viewport: computer });

  test("lists this device first, then the others by last use; sign-in state follows live; nothing speaks of tries", async ({
    page,
    context,
    browser,
  }) => {
    const member = await createMember(context.request);
    const live = observeLive(page);
    await openHouse(page, 1);
    await live.connected();
    const panel = devicesPanel(page);

    // one line, this device: signed in, last used some day, and no key to remove it
    const own = panel.lines.first();
    await expect(own).toContainText(thisDevice);
    await expect(own).toContainText(signedInTag);
    await expect(own).toContainText(lastUsedPattern);
    await expect(panel.removeKeys).toHaveCount(0);
    await expect(panel.root).toContainText(en("devices.ninety"));

    // another browser signs in: its line appears here without a reload
    const firefox = await elsewhere(browser, member.email, { userAgent: firefoxOnMac.userAgent });
    await expect(panel.lines).toHaveCount(2);
    await expect(panel.line(firefoxOnMac.name)).toContainText(signedInTag);

    // a third, later: the most recently used comes first after this device
    await elsewhere(browser, member.email, { userAgent: safariOnIos.userAgent });
    await expect(panel.lines).toHaveCount(3);
    await expect(panel.lines.nth(0)).toContainText(thisDevice);
    await expect(panel.lines.nth(1)).toContainText(safariOnIos.name);
    await expect(panel.lines.nth(2)).toContainText(firefoxOnMac.name);
    await expect(panel.removeKeys).toHaveCount(2);
    await expect(panel.lines.nth(0).getByRole("button")).toHaveCount(0);

    // a browser signs out: still in the list, no longer signed in; the others are unchanged
    await signOutFromHouse(firefox.page);
    await expect(panel.line(firefoxOnMac.name)).toContainText(notSignedInTag);
    await expect(panel.line(firefoxOnMac.name)).not.toContainText(signedInTag);
    await expect(panel.line(safariOnIos.name)).toContainText(signedInTag);
    await expect(panel.lines.nth(1)).toContainText(safariOnIos.name);
    expect((await devicesOf(context.request)).map(({ signed_in }) => signed_in)).toEqual([true, true, false]);

    // it can sign in again, and is the same line: not a fourth
    await open(firefox.page, "/signin", en("screens.signIn.welcome"));
    await fillSignIn(firefox.page, member.email, password);
    await submitSignIn(firefox.page).click();
    await expect(firefox.page).toHaveURL(/\/now$/);
    await expect(panel.line(firefoxOnMac.name)).toContainText(signedInTag);
    await expect(panel.lines).toHaveCount(3);

    // no blame: not on the screen, and not in what the server sends for it
    await expect(panel.root).not.toContainText(blame);
    expect(JSON.stringify(await devicesOf(context.request))).not.toMatch(blame);
    expect(Object.keys((await devicesOf(context.request))[0]).sort()).toEqual([
      "browser",
      "current",
      "id",
      "last_used_at",
      "signed_in",
      "system",
    ]);
  });

  test("removing a device asks once, names it, signs its open window out at once and updates the list", async ({
    page,
    context,
    browser,
  }) => {
    const member = await createMember(context.request);
    const live = observeLive(page);
    await openHouse(page, 1);
    await live.connected();
    const panel = devicesPanel(page);

    // two browsers that read the same ("Firefox on Mac"), one last used five days ago
    const older = await elsewhere(browser, member.email, { userAgent: firefoxOnMac.userAgent });
    const newer = await elsewhere(browser, member.email, { userAgent: firefoxOnMac.userAgent });
    await expect(panel.lines).toHaveCount(3);
    const [, , oldest] = await devicesOf(context.request);
    await backdateDevice(context.request, oldest.id, 5);
    await open(page, "/house", houseTitle); // read the list again
    await expect(panel.lines).toHaveCount(3);
    await live.connected();
    await expect(panel.lines.nth(2)).toContainText(firefoxOnMac.name);

    // the keys' spoken names tell the two apart, and the dialog names the device and its last day
    const names = await panel.removeKeys.evaluateAll((keys) => keys.map((key) => key.getAttribute("aria-label")));
    expect(names).toHaveLength(2);
    expect(names[0]).toMatch(/^Remove Firefox on Mac, last used /);
    expect(names[1]).toMatch(/^Remove Firefox on Mac, last used /);
    expect(names[0]).not.toBe(names[1]);
    const dayOf = (name: string | null) => name!.replace(/^.*last used /, "");
    const olderKey = panel.removeKeys.nth(1);
    await olderKey.focus();
    await page.keyboard.press("Enter");
    await expect(panel.dialog).toBeVisible();
    await expect(panel.dialog.getByRole("heading")).toHaveText(`Remove ${firefoxOnMac.name}?`);
    await expect(panel.dialog).toContainText(en("devices.removeText"));
    await expect(panel.dialog).toContainText(dayOf(names[1]));
    await expect(panel.dialog).not.toContainText(dayOf(names[0]));
    await expect(panel.dialog.getByRole("button", { name: en("devices.keepKey") })).toBeFocused();

    // Escape leaves everything as it was, and the keyboard is back on the key it came from
    await page.keyboard.press("Escape");
    await expect(panel.dialog).toBeHidden();
    await expect(olderKey).toBeFocused();
    await expect(panel.lines).toHaveCount(3);
    expect((await whoAmI(older.page)).status).toBe(200);

    // so does "Keep it"
    await olderKey.click();
    await panel.dialog.getByRole("button", { name: en("devices.keepKey") }).click();
    await expect(panel.dialog).toBeHidden();
    await expect(panel.lines).toHaveCount(3);

    // Remove device: the list loses that line, and the browser's open window is taken to sign-in
    await olderKey.click();
    await panel.dialog.getByRole("button", { name: en("devices.removeConfirmKey") }).click();
    await expect(panel.dialog).toBeHidden();
    await expect(panel.lines).toHaveCount(2);
    await expect(panel.root).not.toContainText(dayOf(names[1]));
    await expect(older.page.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();
    await expect(older.page).toHaveURL(/\/signin$/);
    expect((await whoAmI(older.page)).status).toBe(401);
    // the other one is untouched
    expect((await whoAmI(newer.page)).status).toBe(200);

    // signing in there again works as on a new device: it is back in the list
    await fillSignIn(older.page, member.email, password);
    await submitSignIn(older.page).click();
    await expect(older.page).toHaveURL(/\/now$/);
    await expect(panel.lines).toHaveCount(3);
  });

  test("a device that is not signed in can be removed too; a device removed in another window leaves this one's dialog", async ({
    page,
    context,
    browser,
  }) => {
    const member = await createMember(context.request);
    const live = observeLive(page);
    await openHouse(page, 1);
    await live.connected();
    const panel = devicesPanel(page);

    const gone = await elsewhere(browser, member.email, { userAgent: safariOnIos.userAgent });
    await signOutFromHouse(gone.page);
    await expect(panel.line(safariOnIos.name)).toContainText(notSignedInTag);
    await panel
      .line(safariOnIos.name)
      .getByRole("button", { name: /^Remove / })
      .click();
    await expect(panel.dialog).toBeVisible();

    // the same member, in another window of this browser, removes it first
    const other = await context.newPage();
    await open(other, "/house", houseTitle);
    const [, device] = await devicesOf(context.request);
    expect((await context.request.delete(`/api/v1/devices/${device.id}`)).status()).toBe(204);
    await expect(panel.dialog).toBeHidden();
    await expect(panel.lines).toHaveCount(1);
    await expect(other.getByRole("region", { name: en("devices.title") }).getByRole("listitem")).toHaveCount(1);
  });

  test("each member sees only their own devices, and no one can remove another household's", async ({
    page,
    context,
    browser,
  }) => {
    await createMember(context.request, { name: "Olive" });
    await openHouse(page, 1);
    const ben = await addMemberWindow(context, browser, computer);
    opened.push(ben.context);
    const bens = devicesPanel(ben.page);
    const bensLive = observeLive(ben.page);
    await open(ben.page, "/house", houseTitle);
    await expect(bens.lines).toHaveCount(1);
    await expect(bens.lines.first()).toContainText(thisDevice);
    await bensLive.connected(); // a push sent before the socket is greeted is lost

    // Ben's second browser: Ben's list grows, Olive's does not
    await elsewhere(browser, ben.member.email, { userAgent: firefoxOnMac.userAgent }, ben.member.password);
    await expect(bens.lines).toHaveCount(2);
    await expect(devicesPanel(page).lines).toHaveCount(1);
    await expect(devicesPanel(page).root).not.toContainText(firefoxOnMac.name);
    const olives = await devicesOf(context.request);
    const bensList = await devicesOf(ben.context.request);
    expect(olives).toHaveLength(1);
    expect(bensList).toHaveLength(2);
    expect(olives.map(({ id }) => id).filter((id) => bensList.some((device) => device.id === id))).toEqual([]);
    expect((await context.request.delete(`/api/v1/devices/${bensList[1].id}`)).status()).toBe(404);

    // a household of its own
    const strangers = await newBrowserContext(browser);
    opened.push(strangers);
    await createMember(strangers.request, { name: "Zed" });
    const zed = await strangers.newPage();
    await openHouse(zed, 1);
    const zeds = await devicesOf(strangers.request);
    expect(zeds).toHaveLength(1);
    expect((await context.request.delete(`/api/v1/devices/${zeds[0].id}`)).status()).toBe(404);
    await expect(devicesPanel(zed).lines).toHaveCount(1);
  });

  test("a window whose session ended while the browser signed in again as the same member stays and gets live changes again", async ({
    page,
    context,
    browser,
  }) => {
    const member = await createMember(context.request);
    const live = observeLive(page);
    await openHouse(page, 1);
    await live.connected();

    // Hold the window's check of the browser's sign-in, so it is made after the browser has signed in again.
    let held = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/v1/me", async (route) => {
      if (!held && route.request().method() === "GET") {
        held = true;
        await gate;
        await route.fulfill({ response: await context.request.get(route.request().url()) }); // with the cookie the browser holds by now
      } else await route.fallback();
    });

    // Another window of the same browser signs out and in again: the first session is over, the browser holds a new one.
    const other = await context.newPage();
    await open(other, "/house", houseTitle);
    expect((await context.request.delete("/api/v1/session")).status()).toBe(204);
    const again = await context.request.post("/api/v1/session", { data: { email: member.email, password } });
    expect(again.status()).toBe(200);
    await expect.poll(() => held, { message: "the window was told its session ended and asked again" }).toBe(true);
    release();

    // The window keeps its screen, and its connection is back: a change made elsewhere reaches it.
    await live.received("hello", 2);
    await expect(page.getByRole("heading", { level: 1, name: houseTitle })).toBeVisible();
    await expect(devicesPanel(page).lines).toHaveCount(1);
    await elsewhere(browser, member.email, { userAgent: firefoxOnMac.userAgent });
    await expect(devicesPanel(page).lines).toHaveCount(2);
    await expect(page.getByRole("heading", { level: 1, name: signInTitle })).toBeHidden();
  });

  test("choosing a new password from the emailed link leaves only the device that used it", async ({
    page,
    context,
    browser,
  }) => {
    const member = await createMember(context.request);
    const live = observeLive(page);
    await openHouse(page, 1);
    await live.connected();
    const firefox = await elsewhere(browser, member.email, { userAgent: firefoxOnMac.userAgent });
    await expect(devicesPanel(page).lines).toHaveCount(2);

    // a third browser asks for the link and uses it
    const third = await newBrowserContext(browser, { userAgent: edgeOnWindows.userAgent });
    opened.push(third);
    const link = await third.newPage();
    await open(link, "/forgot-password", en("screens.forgot.title"));
    await field.email(link).fill(member.email);
    await link.getByRole("button", { name: en("screens.forgot.submit"), exact: true }).click();
    await expect(link.getByRole("status")).toHaveText(en("screens.forgot.sent"));
    const mail = await waitForResetMail(member.email);
    await openResetLink(link, mail.link);
    await link.getByLabel(en("screens.reset.password"), { exact: true }).fill("a fresh passphrase");
    await link.getByRole("button", { name: en("screens.reset.submit"), exact: true }).click();
    await expect(link).toHaveURL(/\/now$/);

    // every other window is signed out, and the list holds that one device
    await expect(page.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();
    await expect(firefox.page.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();
    const linkLive = observeLive(link);
    await open(link, "/house", houseTitle);
    const panel = devicesPanel(link);
    await expect(panel.lines).toHaveCount(1);
    await expect(panel.lines.first()).toContainText(edgeOnWindows.name);
    await expect(panel.lines.first()).toContainText(thisDevice);
    expect(await devicesOf(link.request)).toHaveLength(1);
    await linkLive.connected(); // the browser below signs in only once this window is subscribed

    // the browser that was forgotten is a new device now, and is remembered afresh when it signs in
    await fillSignIn(page, member.email, "a fresh passphrase");
    await submitSignIn(page).click();
    await expect(page).toHaveURL(/\/(now|house)$/);
    await expect(panel.lines).toHaveCount(2);
  });
});

test.describe("the Devices panel on a phone", () => {
  test.use({ viewport: phone });

  test("lines, keys and the remove dialog fit at 375px and work by finger", async ({ page, context, browser }) => {
    const member = await createMember(context.request);
    const live = observeLive(page);
    await openHouse(page, 1);
    await live.connected();
    await elsewhere(browser, member.email, { userAgent: firefoxOnMac.userAgent, viewport: phone });
    const signedOut = await elsewhere(browser, member.email, { userAgent: safariOnIos.userAgent, viewport: phone });
    await signOutFromHouse(signedOut.page);
    const panel = devicesPanel(page);
    await expect(panel.lines).toHaveCount(3);
    await panel.root.scrollIntoViewIfNeeded();

    await expect(panel.lines.nth(0)).toContainText(thisDevice);
    await expect(panel.lines.nth(1)).toContainText(safariOnIos.name);
    await expect(panel.lines.nth(1)).toContainText(notSignedInTag);
    await expect(panel.lines.nth(2)).toContainText(firefoxOnMac.name);
    await expect(panel.root).toContainText(en("devices.ninety"));
    await expect(panel.root).not.toContainText(blame);

    // nothing runs off the side of the screen, and every key can be reached
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    for (const line of await panel.lines.all()) {
      const box = (await line.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(phone.width);
    }
    for (const key of await panel.removeKeys.all()) {
      const box = (await key.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(phone.width);
      expect(box.height).toBeGreaterThanOrEqual(24);
    }

    // the dialog fits the screen, and a press on Remove device takes the line away
    await panel
      .line(safariOnIos.name)
      .getByRole("button", { name: /^Remove / })
      .click();
    await expect(panel.dialog).toBeVisible();
    const frame = (await panel.dialog.boundingBox())!;
    expect(frame.x).toBeGreaterThanOrEqual(0);
    expect(frame.x + frame.width).toBeLessThanOrEqual(phone.width);
    await panel.dialog.getByRole("button", { name: en("devices.removeConfirmKey") }).click();
    await expect(panel.dialog).toBeHidden();
    await expect(panel.lines).toHaveCount(2);
    await expect(panel.line(safariOnIos.name)).toHaveCount(0);
  });
});
