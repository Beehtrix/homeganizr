import type { BrowserContext, Page } from "@playwright/test";
import { addMemberWindow } from "./agents";
import {
  devicesOf,
  devicesPanel,
  firefoxOnMac,
  houseTitle,
  openHouse,
  pauseEmail,
  safariOnIos,
  signInOnNewBrowser,
  signInTitle,
  waitNote,
} from "./devices";
import { addEmail, addKey, addName, addPassword, panel as membersPanel } from "./invites";
import {
  createMember,
  expect,
  fillSignIn,
  newBrowserContext,
  note,
  open,
  password,
  submitSignIn,
  test,
  uniqueEmail,
  whoAmI,
  words,
} from "./support";
import { computer, observeLive, phone } from "./tasks";

const en = (key: string) => words("en", key);
const keyName = en("devices.signOutOthersKey");
const resultLine = en("devices.signedOutOthers");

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

/** The key under the list, the dialog it opens, and the keys in the dialog. */
function everywhereElse(page: Page) {
  const panel = devicesPanel(page);
  return {
    panel,
    key: panel.root.getByRole("button", { name: keyName, exact: true }),
    dialog: panel.dialog,
    confirm: panel.dialog.getByRole("button", { name: keyName, exact: true }),
    keep: panel.dialog.getByRole("button", { name: en("devices.signOutOthersKeep"), exact: true }),
    result: panel.root.locator("p").filter({ hasText: resultLine }),
  };
}

const signedOutHeading = (page: Page) => page.getByRole("heading", { level: 1, name: signInTitle });

for (const viewport of [computer, phone]) {
  test.describe(`signing out everywhere else at ${viewport.width}px`, () => {
    test.use({ viewport });

    test("the other browser goes to sign-in at once, this one stays, the sibling tab keeps working, and the forgotten browser signs in again as a new line", async ({
      page,
      context,
      browser,
    }) => {
      const member = await createMember(context.request);
      const live = observeLive(page);
      await openHouse(page, 1);
      await live.connected();

      // another browser, and a second tab of this one: both signed in as the same member
      const firefox = await elsewhere(browser, member.email, { userAgent: firefoxOnMac.userAgent, viewport });
      const firefoxLive = observeLive(firefox.page);
      await open(firefox.page, "/house", houseTitle);
      await firefoxLive.connected();
      const sibling = await context.newPage();
      const siblingLive = observeLive(sibling);
      await open(sibling, "/house", houseTitle);
      await siblingLive.connected();
      const own = everywhereElse(page);
      await expect(own.panel.lines).toHaveCount(2);
      await expect(own.result).toHaveCount(0);
      await own.key.scrollIntoViewIfNeeded();

      // the dialog says what it will do, and "Keep them" has the focus
      await own.key.click();
      await expect(own.dialog).toBeVisible();
      await expect(own.dialog.getByRole("heading")).toHaveText(en("devices.signOutOthersTitle"));
      await expect(own.dialog).toContainText(en("devices.signOutOthersText"));
      await expect(own.keep).toBeFocused();
      await expect(own.dialog.getByRole("textbox")).toHaveCount(0); // no password is asked for
      const frame = (await own.dialog.boundingBox())!;
      const confirmBox = (await own.confirm.boundingBox())!;
      expect(frame.x).toBeGreaterThanOrEqual(0);
      expect(frame.x + frame.width).toBeLessThanOrEqual(viewport.width);
      expect(confirmBox.x).toBeGreaterThanOrEqual(frame.x);
      expect(confirmBox.x + confirmBox.width).toBeLessThanOrEqual(frame.x + frame.width);

      // Escape and "Keep them" change nothing, and the keyboard is back on the key
      await page.keyboard.press("Escape");
      await expect(own.dialog).toBeHidden();
      await expect(own.key).toBeFocused();
      await own.key.click();
      await own.keep.click();
      await expect(own.dialog).toBeHidden();
      await expect(own.panel.lines).toHaveCount(2);
      await expect(own.result).toHaveCount(0);
      expect((await whoAmI(firefox.page)).status).toBe(200);
      await expect(signedOutHeading(firefox.page)).toBeHidden();

      // confirm: the other browser's open window goes to sign-in without a reload
      await own.key.click();
      await own.confirm.click();
      await expect(own.dialog).toBeHidden();
      await expect(signedOutHeading(firefox.page)).toBeVisible();
      await expect(firefox.page).toHaveURL(/\/signin$/);
      expect((await whoAmI(firefox.page)).status).toBe(401);

      // this browser stays on House, lists itself only, and says so once
      await expect(page).toHaveURL(/\/house$/);
      await expect(own.panel.lines).toHaveCount(1);
      await expect(own.panel.lines.first()).toContainText(en("devices.thisDevice"));
      await expect(own.result).toBeVisible();
      await expect(own.key).toBeFocused();
      expect(await devicesOf(context.request)).toHaveLength(1);

      // the sibling tab is still signed in, keeps its screen, and works: live changes, navigation, a reload
      await expect(sibling.getByRole("heading", { level: 1, name: houseTitle })).toBeVisible();
      await expect(signedOutHeading(sibling)).toBeHidden();
      expect((await whoAmI(sibling)).status).toBe(200);
      await siblingLive.received("hello", 2);
      await expect(devicesPanel(sibling).lines).toHaveCount(1);
      await sibling.goto("/upcoming");
      await expect(sibling).toHaveURL(/\/upcoming$/);
      await expect(sibling.getByRole("heading", { level: 1, name: "Upcoming", exact: true })).toBeVisible();
      await sibling.reload();
      await expect(sibling).toHaveURL(/\/upcoming$/);
      await expect(sibling.getByRole("heading", { level: 1, name: "Upcoming", exact: true })).toBeVisible();
      // and this tab itself too
      await page.reload();
      await expect(page.getByRole("heading", { level: 1, name: houseTitle })).toBeVisible();
      await expect(own.panel.lines).toHaveCount(1);

      // the forgotten browser signs in again with the right password and is a new line in the list
      await fillSignIn(firefox.page, member.email, password);
      await submitSignIn(firefox.page).click();
      await expect(firefox.page).toHaveURL(/\/house$/); // back where the window was
      await expect(own.panel.lines).toHaveCount(2);
      await expect(own.panel.line(firefoxOnMac.name)).toContainText(en("devices.signedIn"));
      // the line that said "Signed out everywhere else." goes when another device appears
      await expect(own.result).toHaveCount(0);
    });
  });
}

test.describe("signing out everywhere else, by keyboard", () => {
  test.use({ viewport: computer });

  test("the key, the dialog and what follows are all reachable and keep the focus somewhere sensible", async ({
    page,
    context,
    browser,
  }) => {
    const member = await createMember(context.request);
    const live = observeLive(page);
    await openHouse(page, 1);
    await live.connected();
    const firefox = await elsewhere(browser, member.email, { userAgent: firefoxOnMac.userAgent });
    const firefoxLive = observeLive(firefox.page);
    await open(firefox.page, "/house", houseTitle);
    await firefoxLive.connected();
    const own = everywhereElse(page);
    await expect(own.panel.lines).toHaveCount(2);

    // Tab to the key from the device's own Remove key above it
    await own.panel.line(firefoxOnMac.name).getByRole("button").focus();
    await page.keyboard.press("Tab");
    await expect(own.key).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(own.dialog).toBeVisible();
    await expect(own.keep).toBeFocused();
    // the keyboard stays inside the dialog
    await page.keyboard.press("Tab");
    await expect(own.confirm).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(own.keep).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(own.confirm).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(own.dialog).toBeHidden();
    await expect(own.key).toBeFocused();
    await expect(own.panel.lines).toHaveCount(2);

    // and the whole thing again, to the end
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await expect(own.confirm).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(own.dialog).toBeHidden();
    await expect(own.panel.lines).toHaveCount(1);
    await expect(own.result).toBeVisible();
    await expect(own.key).toBeFocused();
    await expect(signedOutHeading(firefox.page)).toBeVisible();
    // the key is a real button with a visible focus ring, not an unstyled outline
    const outline = await own.key.evaluate((element) => {
      const style = getComputedStyle(element);
      return { width: style.outlineWidth, style: style.outlineStyle, shadow: style.boxShadow };
    });
    expect(outline.style !== "none" || outline.shadow !== "none").toBe(true);

    // nothing in the panel speaks of tries, waits or anything that counts
    await expect(own.panel.root).not.toContainText(
      /\b(tries|try|tried|wrong|wait|waiting|paused?|pause|attempts?|failed|locked|\d+ (device|time)s?)\b/i,
    );
  });
});

test.describe("signing out everywhere else, when this device is the only line", () => {
  test.use({ viewport: computer });

  test("the key is there, pressing it works and keeps the member signed in", async ({ page, context }) => {
    await createMember(context.request);
    const live = observeLive(page);
    await openHouse(page, 1);
    await live.connected();
    const own = everywhereElse(page);
    await expect(own.key).toBeVisible();
    await own.key.click();
    await own.confirm.dblclick(); // a double press is one request
    await expect(own.dialog).toBeHidden();
    await expect(own.result).toBeVisible();
    await expect(own.panel.lines).toHaveCount(1);
    await expect(page).toHaveURL(/\/house$/);
    expect((await whoAmI(page)).status).toBe(200);
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: houseTitle })).toBeVisible();
    await expect(own.panel.lines).toHaveCount(1);
    expect((await whoAmI(page)).status).toBe(200);
    // the line is told once: a reload brings the panel back plain
    await expect(own.result).toHaveCount(0);
  });
});

test.describe("signing out everywhere else, for one member only", () => {
  test.use({ viewport: computer });

  test("another member of the household and another household stay signed in and see nothing of it", async ({
    page,
    context,
    browser,
  }) => {
    const olive = await createMember(context.request, { name: "Olive" });
    const live = observeLive(page);
    await openHouse(page, 1);
    await live.connected();
    const ben = await addMemberWindow(context, browser, computer);
    opened.push(ben.context);
    const bensLive = observeLive(ben.page);
    await open(ben.page, "/house", houseTitle);
    await bensLive.connected();
    const bensFirefox = await elsewhere(
      browser,
      ben.member.email,
      { userAgent: firefoxOnMac.userAgent },
      ben.member.password,
    );
    await expect(devicesPanel(ben.page).lines).toHaveCount(2);

    const strangers = await newBrowserContext(browser);
    opened.push(strangers);
    await createMember(strangers.request, { name: "Zed" });
    const zed = await strangers.newPage();
    await openHouse(zed, 1);

    // Olive signs in elsewhere, then signs out everywhere else
    await elsewhere(browser, olive.email, { userAgent: safariOnIos.userAgent });
    const own = everywhereElse(page);
    await expect(own.panel.lines).toHaveCount(2);
    await own.key.click();
    await own.confirm.click();
    await expect(own.panel.lines).toHaveCount(1);

    // Ben's windows, devices and list are as they were; so are the other household's
    expect((await whoAmI(ben.page)).status).toBe(200);
    expect((await whoAmI(bensFirefox.page)).status).toBe(200);
    await expect(devicesPanel(ben.page).lines).toHaveCount(2);
    await expect(devicesPanel(ben.page).root).not.toContainText(safariOnIos.name);
    await expect(signedOutHeading(ben.page)).toBeHidden();
    await expect(signedOutHeading(bensFirefox.page)).toBeHidden();
    expect(await devicesOf(ben.context.request)).toHaveLength(2);
    expect((await whoAmI(zed)).status).toBe(200);
    await expect(devicesPanel(zed).lines).toHaveCount(1);
    await expect(signedOutHeading(zed)).toBeHidden();
  });
});

test.describe("a forgotten browser is a new device", () => {
  test.use({ viewport: computer });

  test("with the email paused for new browsers, the forgotten one is told to wait, and this one still signs in", async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    const member = await createMember(context.request);
    const live = observeLive(page);
    await openHouse(page, 1);
    await live.connected();
    const firefox = await elsewhere(browser, member.email, { userAgent: firefoxOnMac.userAgent });
    const firefoxLive = observeLive(firefox.page);
    await open(firefox.page, "/house", houseTitle);
    await firefoxLive.connected();
    const own = everywhereElse(page);
    await expect(own.panel.lines).toHaveCount(2);
    await own.key.click();
    await own.confirm.click();
    await expect(signedOutHeading(firefox.page)).toBeVisible();
    await expect(own.panel.lines).toHaveCount(1);

    await pauseEmail(baseURL!, member.email);

    // forgotten: it meets the wait like any new browser, though it was remembered a moment ago
    await fillSignIn(firefox.page, member.email, password);
    await submitSignIn(firefox.page).click();
    await expect(note(firefox.page)).toContainText(waitNote);
    await expect(firefox.page).toHaveURL(/\/signin$/);

    // this one was kept: it signs out and in again with the email paused
    await page.getByRole("main").getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(signedOutHeading(page)).toBeVisible();
    await fillSignIn(page, member.email, password);
    await submitSignIn(page).click();
    await expect(page).toHaveURL(/\/now$/);
  });
});

test.describe("the wait for wrong passwords", () => {
  test.use({ viewport: computer });

  test("five wrong passwords in the invite form make it wait; signing out everywhere else does not lift the wait", async ({
    page,
    context,
    browser,
  }) => {
    const member = await createMember(context.request);
    const live = observeLive(page);
    await openHouse(page, 1);
    await live.connected();
    const firefox = await elsewhere(browser, member.email, { userAgent: firefoxOnMac.userAgent });
    const firefoxLive = observeLive(firefox.page);
    await open(firefox.page, "/house", houseTitle);
    await firefoxLive.connected();

    const members = membersPanel(page);
    const said = (text: string) => members.getByRole("status").filter({ hasText: text });
    await members.scrollIntoViewIfNeeded();
    await addName(page).fill("Kid");
    await addEmail(page).fill(uniqueEmail("kid"));
    for (let attempt = 1; attempt <= 5; attempt++) {
      await addPassword(page).fill(`not the password ${attempt}`);
      await addKey(page).click();
      await expect(said(en("passwordAgain.wrong"))).toBeVisible();
      await expect(addPassword(page)).toBeFocused();
      await expect(addPassword(page)).toHaveValue("");
    }
    await addPassword(page).fill("not the password 6");
    await addKey(page).click();
    await expect(said(waitNote)).toBeVisible();
    // the wait note says nothing of how many tries or how long
    await expect(members).not.toContainText(/\b\d+\s*(minutes?|seconds?|tries|try|attempts?|left|remaining)\b/i);
    expect((await whoAmI(page)).status).toBe(200);
    await expect(addName(page)).toHaveValue("Kid");

    // signing out everywhere else, then the right password: still the wait
    const own = everywhereElse(page);
    await own.key.scrollIntoViewIfNeeded();
    await own.key.click();
    await own.confirm.click();
    await expect(signedOutHeading(firefox.page)).toBeVisible();
    await expect(own.result).toBeVisible();
    await addPassword(page).fill(password);
    await addKey(page).click();
    await expect(said(waitNote)).toBeVisible();
    await expect(said(en("passwordAgain.wrong"))).toHaveCount(0);
    expect((await whoAmI(page)).status).toBe(200);
    await expect(page.getByRole("heading", { level: 1, name: signInTitle })).toBeHidden();
  });
});

test.describe("a window whose session ended", () => {
  test.use({ viewport: computer });

  test("goes to sign-in, and comes back to where it was after signing in again", async ({ page, context, browser }) => {
    const member = await createMember(context.request);
    const live = observeLive(page);
    await openHouse(page, 1);
    await live.connected();
    const firefox = await elsewhere(browser, member.email, { userAgent: firefoxOnMac.userAgent });
    const firefoxLive = observeLive(firefox.page);
    await open(firefox.page, "/upcoming", "Upcoming");
    await firefoxLive.connected();
    const own = everywhereElse(page);
    await expect(own.panel.lines).toHaveCount(2);
    await own.key.click();
    await own.confirm.click();

    await expect(signedOutHeading(firefox.page)).toBeVisible();
    await expect(firefox.page).toHaveURL(/\/signin$/);
    await fillSignIn(firefox.page, member.email, password);
    await submitSignIn(firefox.page).click();
    await expect(firefox.page).toHaveURL(/\/upcoming$/);
    await expect(firefox.page.getByRole("heading", { level: 1, name: "Upcoming", exact: true })).toBeVisible();

    // and a window ended by removing its device from the other browser comes back the same way
    await expect(own.panel.lines).toHaveCount(2);
    const [, other] = await devicesOf(context.request);
    expect((await context.request.delete(`/api/v1/devices/${other.id}`)).status()).toBe(204);
    await expect(signedOutHeading(firefox.page)).toBeVisible();
    await fillSignIn(firefox.page, member.email, password);
    await submitSignIn(firefox.page).click();
    await expect(firefox.page).toHaveURL(/\/upcoming$/);
  });
});

test.describe("the confirmation keys in French at phone width", () => {
  for (const width of [320, 360, 375]) {
    test(`both keys lie inside the dialog and the screen at ${width}px`, async ({ page, context, browser }) => {
      await page.setViewportSize({ width, height: 800 });
      const member = await createMember(context.request, { language: "fr" });
      await elsewhere(browser, member.email, { userAgent: firefoxOnMac.userAgent });
      await open(page, "/house", words("fr", "screens.house.title"));
      const fr = (key: string) => words("fr", key);
      const panel = page.getByRole("region", { name: fr("devices.title"), exact: true });
      await expect(panel.getByRole("listitem")).toHaveCount(2);
      await panel.getByRole("button", { name: fr("devices.signOutOthersKey"), exact: true }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      const frame = (await dialog.boundingBox())!;
      expect(frame.x, "the dialog is on the screen").toBeGreaterThanOrEqual(0);
      expect(frame.x + frame.width).toBeLessThanOrEqual(width);
      for (const name of [fr("devices.signOutOthersKeep"), fr("devices.signOutOthersKey")]) {
        const key = dialog.getByRole("button", { name, exact: true });
        const box = (await key.boundingBox())!;
        expect(box.x, `${name}: not past the left of the dialog`).toBeGreaterThanOrEqual(frame.x);
        expect(box.x + box.width, `${name}: not past the right of the dialog`).toBeLessThanOrEqual(
          frame.x + frame.width,
        );
        expect(box.x, `${name}: on the screen`).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        const clipped = await key.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
        expect(clipped, `${name}: no text cut off`).toBe(false);
      }
    });
  }
});
