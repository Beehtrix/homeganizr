import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "@playwright/test";
import { agentsPanel, callTool, makeToken } from "./agents";
import {
  expectNoTokenKept,
  mailCount,
  openResetLink,
  resetLinksOf,
  resetLinkStored,
  waitForResetMail,
} from "./password-reset";
import {
  createMember,
  expect,
  field,
  newBrowserContext,
  note,
  open,
  password,
  test,
  uniqueEmail,
  whoAmI,
  words,
} from "./support";
import { computer, phone } from "./tasks";

const en = (key: string) => words("en", key);
const newPassword = "a fresh passphrase";
const requestsPath = "/api/v1/password-reset-requests";
const resetsPath = "/api/v1/password-resets";

const forgotLink = (page: Page) => page.getByRole("link", { name: en("screens.signIn.forgot"), exact: true });
const sendKey = (page: Page) => page.getByRole("button", { name: en("screens.forgot.submit"), exact: true });
const newPasswordField = (page: Page) => page.getByLabel(en("screens.reset.password"), { exact: true });
const saveKey = (page: Page) => page.getByRole("button", { name: en("screens.reset.submit"), exact: true });

const postsTo = (page: Page, path: string) => {
  const seen = { count: 0 };
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === path) seen.count++;
  });
  return seen;
};

/** Asks for a link through the screens, starting at sign-in with the email typed there. Returns once the answer is shown. */
async function askFromSignIn(page: Page, email: string) {
  await open(page, "/signin", en("screens.signIn.welcome"));
  await field.email(page).fill(email);
  await forgotLink(page).click();
  await expect(page).toHaveURL(/\/forgot-password$/);
  await expect(page.getByRole("heading", { level: 1, name: en("screens.forgot.title") })).toBeFocused();
  await expect(field.email(page)).toHaveValue(email);
  await sendKey(page).click();
  await expect(page.getByRole("status")).toHaveText(en("screens.forgot.sent"));
}

/** A password change as the person makes it: the link from the email, the field, the key. */
async function chooseNewPassword(page: Page, newOne = newPassword) {
  await newPasswordField(page).fill(newOne);
  await saveKey(page).click();
}

for (const viewport of [phone, computer]) {
  test.describe(`forgotten password at ${viewport.width}px`, () => {
    test.use({ viewport });

    test("a member asks from sign-in, opens the link, chooses a new password; the old one stops, other devices are signed out, agent tokens stay", async ({
      context,
      browser,
      baseURL,
    }) => {
      const member = await createMember(context.request);
      // the same member signed in elsewhere: this window must be sent to sign-in, and its agent token must survive
      const elsewhere = await context.newPage();
      await open(elsewhere, "/now", en("screens.now.title"));
      const token = await makeToken(context.request, { name: "Kitchen assistant", access: "read" });

      const device = await newBrowserContext(browser, { viewport });
      try {
        const mine = await device.newPage();
        const outside: string[] = [];
        mine.on("request", (request) => {
          const { protocol, origin } = new URL(request.url());
          if (protocol.startsWith("http") && origin !== new URL(baseURL!).origin) outside.push(request.url());
        });
        const asks = postsTo(mine, requestsPath);

        await test.step("the sign-in screen offers the way, and carries the typed email over", async () => {
          await askFromSignIn(mine, member.email);
          expect(asks.count).toBe(1);
          // the typed email is kept in memory: it is not in the address
          expect(mine.url()).not.toContain(encodeURIComponent(member.email));
          expect(mine.url()).not.toContain("@");
          // "Send it again" is the raised key and comes first; "Back to sign in" is a plain link in the paragraph under it
          const again = mine.getByRole("button", { name: en("screens.forgot.again"), exact: true });
          const back = mine.getByRole("link", { name: en("screens.forgot.backToSignIn"), exact: true });
          await expect(again).toBeVisible();
          await expect(back).toBeVisible();
          await expect(mine.getByRole("button", { name: en("screens.forgot.backToSignIn"), exact: true })).toHaveCount(
            0,
          );
          const [againBox, backBox] = [await again.boundingBox(), await back.boundingBox()];
          expect(againBox!.y, "Send it again comes before Back to sign in").toBeLessThan(backBox!.y);
          await expect(back.locator("xpath=parent::p")).toBeVisible();
        });

        const mail = await waitForResetMail(member.email);
        await test.step("the email states the hour and holds the one link", async () => {
          expect(mail.text).toContain("1 hour");
          expect(mail.text).toContain(mail.link.href);
        });

        await test.step("the link opens the new-password screen with the fragment gone from the address bar", async () => {
          await openResetLink(mine, mail.link);
          await expect.poll(() => mine.url() === new URL("/reset-password", mail.link).href).toBe(true);
          await expectNoTokenKept(mine, mail.token);
          await expect(mine.getByText(en("screens.create.passwordHint"))).toBeVisible();
          expect(outside, "nothing on the screen asks another origin").toEqual([]);
        });

        await test.step("a password that is too short gets the note on the field, and nothing is sent", async () => {
          const saves = postsTo(mine, resetsPath);
          await newPasswordField(mine).fill("short");
          await saveKey(mine).click();
          await expect(note(mine)).toContainText(en("screens.create.passwordShort"));
          await expect(newPasswordField(mine)).toBeFocused();
          await expect(newPasswordField(mine)).toHaveAttribute("aria-invalid", "true");
          expect(saves.count).toBe(0);
        });

        await test.step("saving (even pressed twice) signs this device in and opens Now", async () => {
          const saves = postsTo(mine, resetsPath);
          await newPasswordField(mine).fill(newPassword);
          await saveKey(mine).dblclick();
          await expect(mine).toHaveURL(/\/now$/);
          await expect(mine.getByRole("heading", { level: 1, name: en("screens.now.title") })).toBeVisible();
          expect(saves.count).toBe(1);
          expect((await whoAmI(mine)).body?.member.email).toBe(member.email);
          await expectNoTokenKept(mine, mail.token);
        });

        await test.step("the old password no longer works and the new one does", async () => {
          const third = await newBrowserContext(browser);
          const old = await third.request.post("/api/v1/session", { data: { email: member.email, password } });
          expect(old.status()).toBe(401);
          const fresh = await third.request.post("/api/v1/session", {
            data: { email: member.email, password: newPassword },
          });
          expect(fresh.status()).toBe(200);
          await third.close();
        });

        await test.step("the member's other window is sent to sign-in", async () => {
          await expect(elsewhere).toHaveURL(/\/signin$/, { timeout: 20_000 });
          expect((await context.request.get("/api/v1/me")).status()).toBe(401);
        });

        await test.step("the agent token is still listed as active", async () => {
          const listed = (await (await mine.request.get("/api/v1/agent-tokens")).json()) as {
            id: string;
            state: string;
          }[];
          expect(listed.find((one) => one.id === token.token.id)?.state).toBe("active");
          await open(mine, "/house", en("screens.house.title"));
          await expect(agentsPanel(mine).row("Kitchen assistant")).toBeVisible();
          // and it still works for an agent
          const agent = await newBrowserContext(browser);
          const called = await callTool(agent.request, token.secret, "get_me");
          expect(called.status).toBe(200);
          expect(called.isError).toBe(false);
          await agent.close();
        });

        await test.step("the same link used again says it can't be used any more, with a way to ask again", async () => {
          const stranger = await newBrowserContext(browser, { viewport });
          const again = await stranger.newPage();
          await openResetLink(again, mail.link);
          await chooseNewPassword(again, "yet another passphrase");
          await expect(again.getByRole("heading", { level: 1, name: en("screens.reset.unusableTitle") })).toBeVisible();
          await expect(again.getByText(en("screens.reset.unusableIntro"), { exact: true })).toBeVisible();
          await expect(
            again.getByText("A link works once, and for 1 hour. Ask for a new one and it will be on its way.", {
              exact: true,
            }),
          ).toBeVisible();
          await expect(again.getByRole("link", { name: en("screens.reset.newLink"), exact: true })).toBeVisible();
          // it signed nobody in, and did not change the password
          expect((await whoAmI(again)).status).toBe(401);
          const stillNew = await stranger.request.post("/api/v1/session", {
            data: { email: member.email, password: newPassword },
          });
          expect(stillNew.status()).toBe(200);
          await stranger.close();
        });

        expect(outside, "no request left for another origin during the whole flow").toEqual([]);
      } finally {
        await device.close();
      }
    });
  });
}

test.describe("by keyboard", () => {
  test.use({ viewport: computer });

  test("the whole way, from sign-in to Now, without the mouse", async ({ context, browser }) => {
    const member = await createMember(context.request);
    const device = await newBrowserContext(browser, { viewport: computer });
    const page = await device.newPage();
    await open(page, "/signin", en("screens.signIn.welcome"));
    await forgotLink(page).focus();
    await expect(forgotLink(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: en("screens.forgot.title") })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(field.email(page)).toBeFocused();
    await page.keyboard.type(member.email);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("status")).toHaveText(en("screens.forgot.sent"));
    await expect(page.getByRole("heading", { level: 1, name: en("screens.forgot.sentTitle") })).toBeFocused();

    const mail = await waitForResetMail(member.email);
    await openResetLink(page, mail.link);
    await expect(page.getByRole("heading", { level: 1, name: en("screens.reset.title") })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(newPasswordField(page)).toBeFocused();
    await page.keyboard.type(newPassword);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/now$/);
    await device.close();
  });
});

test.describe("what the answer gives away", () => {
  test.use({ viewport: phone });

  test("an unknown address gets the same answer as a member's, takes no mail, and a badly written one is refused first", async ({
    context,
    browser,
  }) => {
    const member = await createMember(context.request);
    const ghost = uniqueEmail("nobody");
    const device = await newBrowserContext(browser, { viewport: phone });
    const mine = await device.newPage();

    // the unknown address first, then the member's: the mail worker takes them in order
    await open(mine, "/forgot-password", en("screens.forgot.title"));
    const asks = postsTo(mine, requestsPath);
    await field.email(mine).fill(ghost);
    await sendKey(mine).dblclick();
    await expect(mine.getByRole("status")).toHaveText(en("screens.forgot.sent"));
    expect(asks.count, "a double press asks once").toBe(1);
    const unknownAnswer = await mine.locator("main").innerText();

    await mine.getByRole("button", { name: en("screens.forgot.again"), exact: true }).click();
    await expect(field.email(mine)).toHaveValue(ghost);
    await field.email(mine).fill(member.email);
    await sendKey(mine).click();
    await expect(mine.getByRole("status")).toHaveText(en("screens.forgot.sent"));
    expect(await mine.locator("main").innerText()).toBe(unknownAnswer);

    await waitForResetMail(member.email);
    expect(await mailCount(ghost), "nothing is sent to an address with no account").toBe(0);

    // the same answer at the interface
    const other = await newBrowserContext(browser);
    const asked = await Promise.all(
      [ghost, member.email].map((email) => other.request.post(requestsPath, { data: { email } })),
    );
    expect(asked.map((response) => response.status())).toEqual([202, 202]);
    expect(await Promise.all(asked.map(async (response) => (await response.body()).length))).toEqual([0, 0]);
    const badly = await other.request.post(requestsPath, { data: { email: "not an email" } });
    expect(badly.status()).toBe(422);
    await other.close();

    // a badly written address is refused on the form, with the form kept
    await mine.getByRole("button", { name: en("screens.forgot.again"), exact: true }).click();
    await field.email(mine).fill("not an email");
    await sendKey(mine).click();
    await expect(note(mine)).toBeVisible();
    await expect(field.email(mine)).toHaveValue("not an email");
    await expect(mine.getByRole("status")).toHaveCount(0);
    await device.close();
  });

  test("a sixth ask from one network address is answered with the plain wait note", async ({ page }) => {
    // the five allowed use the unknown addresses below, so no mail goes anywhere
    for (let i = 0; i < 5; i++) {
      const response = await page.request.post(requestsPath, { data: { email: uniqueEmail("nobody") } });
      expect(response.status()).toBe(202);
    }
    await open(page, "/forgot-password", en("screens.forgot.title"));
    await field.email(page).fill(uniqueEmail("nobody"));
    await sendKey(page).click();
    await expect(note(page)).toContainText("Too many tries. Wait a little and try again.");
    await expect(page.getByRole("status")).toHaveCount(0);
  });
});

test.describe("a reset page with no link", () => {
  test.use({ viewport: phone });

  test("says so, with the one sentence about the link and a way to ask for a new one", async ({ page }) => {
    await page.goto("/reset-password");
    const heading = page.getByRole("heading", { level: 1, name: en("screens.reset.unusableTitle") });
    await expect(heading).toBeVisible();
    const intro = page.getByText(en("screens.reset.unusableIntro"), { exact: true });
    await expect(intro).toBeVisible();
    const ask = page.getByRole("link", { name: en("screens.reset.newLink"), exact: true });
    // the sentence sits between the heading and the key
    const [h, i, k] = [await heading.boundingBox(), await intro.boundingBox(), await ask.boundingBox()];
    expect(h!.y).toBeLessThan(i!.y);
    expect(i!.y).toBeLessThan(k!.y);
    await ask.click();
    await expect(page).toHaveURL(/\/forgot-password$/);
  });
});

test.describe("in French and Spanish", () => {
  test("the mail is in the member's saved language, whatever the browser asking uses, and the screens follow the browser", async ({
    context,
    browser,
  }) => {
    const french = await createMember(context.request, { language: "fr" });
    const spanishContext = await newBrowserContext(browser);
    const spanish = await createMember(spanishContext.request, { language: "es" });

    const device = await newBrowserContext(browser, { locale: "fr-FR", viewport: phone });
    const mine = await device.newPage();
    await open(mine, "/signin", words("fr", "screens.signIn.welcome"));
    await mine.getByLabel(words("fr", "screens.signIn.email"), { exact: true }).fill(french.email);
    await mine.getByRole("link", { name: words("fr", "screens.signIn.forgot"), exact: true }).click();
    await expect(mine.getByRole("heading", { level: 1, name: words("fr", "screens.forgot.title") })).toBeVisible();
    await mine.getByRole("button", { name: words("fr", "screens.forgot.submit"), exact: true }).click();
    await expect(mine.getByRole("status")).toHaveText(words("fr", "screens.forgot.sent"));

    const mail = await waitForResetMail(french.email);
    expect(mail.text).toContain("1 heure");
    expect(mail.subject).toContain("Homeganizr");
    await openResetLink(mine, mail.link, "fr");
    await mine.getByLabel(words("fr", "screens.reset.password"), { exact: true }).fill("court");
    await mine.getByRole("button", { name: words("fr", "screens.reset.submit"), exact: true }).click();
    await expect(note(mine)).toContainText(words("fr", "screens.create.passwordShort"));
    await device.close();

    // a Spanish member asking from an English browser still gets the mail in Spanish
    const english = await newBrowserContext(browser);
    expect((await english.request.post(requestsPath, { data: { email: spanish.email } })).status()).toBe(202);
    const spanishMail = await waitForResetMail(spanish.email);
    expect(spanishMail.text).toContain("1 hora");
    expect(spanishMail.text).not.toContain("1 hour");
    await english.close();
    await spanishContext.close();
  });
});

test.describe("a browser that is already signed in", () => {
  test.use({ viewport: phone });

  test("is taken to Now instead of the form; a link opened there offers the account and changes nothing, and stays usable after signing out", async ({
    page,
    context,
    browser,
  }) => {
    const member = await createMember(context.request);
    await open(page, "/forgot-password", en("screens.now.title"));
    await expect(page).toHaveURL(/\/now$/);

    const device = await newBrowserContext(browser);
    expect((await device.request.post(requestsPath, { data: { email: member.email } })).status()).toBe(202);
    await device.close();
    const mail = await waitForResetMail(member.email);

    await page.goto(mail.link.href);
    await expect(page.getByRole("heading", { level: 1, name: en("screens.reset.title") })).toBeVisible();
    await expect(page.getByText(en("screens.reset.alreadySignedIn"))).toBeVisible();
    await expect(newPasswordField(page)).toHaveCount(0);
    await page.getByRole("link", { name: en("screens.reset.openAccount"), exact: true }).click();
    await expect(page).toHaveURL(/\/now$/);
    // nothing changed: still signed in, the old password still works, the link was not spent
    expect((await whoAmI(page)).status).toBe(200);
    const check = await newBrowserContext(browser);
    expect((await check.request.post("/api/v1/session", { data: { email: member.email, password } })).status()).toBe(
      200,
    );
    await check.close();
    expect(resetLinksOf(member.id)).toBe(1);

    // signed out, the same link works
    expect((await page.request.delete("/api/v1/session")).status()).toBe(204);
    await openResetLink(page, mail.link);
    await chooseNewPassword(page);
    await expect(page).toHaveURL(/\/now$/);
    expect((await whoAmI(page)).body?.member.email).toBe(member.email);
  });
});

test.describe("asking twice", () => {
  // The server sends one such mail a minute to an address, and a spec must not depend on that clock from the outside:
  // the second ask waits it out here, once. Everything else is checked in specs that ask once.
  test.setTimeout(150_000);

  test("the first link stops working once the second mail has arrived", async ({ context, browser }) => {
    const member = await createMember(context.request);
    const device = await newBrowserContext(browser, { viewport: phone });
    const mine = await device.newPage();
    await askFromSignIn(mine, member.email);
    const first = await waitForResetMail(member.email);

    // a second ask inside the minute sends nothing, and the screen answers as always
    await mine.getByRole("button", { name: en("screens.forgot.again"), exact: true }).click();
    await sendKey(mine).click();
    await expect(mine.getByRole("status")).toHaveText(en("screens.forgot.sent"));
    expect(await mailCount(member.email), "one mail a minute").toBe(2); // the confirmation and the first reset link
    expect(resetLinksOf(member.id)).toBe(1);
    expect(resetLinkStored(first.token), "the one stored link is the first").toBe(true);

    await sleep(61_000);
    await mine.getByRole("button", { name: en("screens.forgot.again"), exact: true }).click();
    await sendKey(mine).click();
    await expect(mine.getByRole("status")).toHaveText(en("screens.forgot.sent"));
    const second = await waitForResetMail(member.email, [first.id]);
    expect(second.token).not.toBe(first.token);
    // the new link is stored before its mail is sent and the earlier one is deleted only after the mail server accepted it:
    // wait on the first link's own row going, then the stored set must be exactly the second link
    await expect.poll(() => resetLinkStored(first.token), { message: "the first link is retired" }).toBe(false);
    expect(resetLinkStored(second.token), "the second link stays").toBe(true);
    expect(resetLinksOf(member.id)).toBe(1);

    const stranger = await newBrowserContext(browser, { viewport: phone });
    const old = await stranger.newPage();
    await openResetLink(old, first.link);
    await chooseNewPassword(old, "from the first link");
    await expect(old.getByRole("heading", { level: 1, name: en("screens.reset.unusableTitle") })).toBeVisible();
    expect((await whoAmI(old)).status).toBe(401);
    // the second link was not touched by the failed attempt on the first
    expect(resetLinkStored(second.token)).toBe(true);

    await openResetLink(mine, second.link);
    await chooseNewPassword(mine);
    await expect(mine).toHaveURL(/\/now$/);
    expect(resetLinkStored(second.token), "a used link is gone").toBe(false);
    expect(resetLinksOf(member.id)).toBe(0);
    // the confirmation, the first link and the second link: no stray mail arrived after the second ask
    expect(await mailCount(member.email), "no mail beyond the two asks").toBe(3);
    await stranger.close();
    await device.close();
  });
});
