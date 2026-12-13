import {
  chooseLanguageAndSave,
  pressLanguage,
  createMember,
  uniqueEmail,
  expect,
  fillSignIn,
  newBrowserContext,
  open,
  password,
  submitSignIn,
  test,
  whoAmI,
  words,
} from "./support";

const signInTitle = words("en", "screens.signIn.welcome");

test.describe("the member's language", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test("chosen on House, it is saved with the account and follows the member into another browser after sign-in", async ({
    page,
    context,
    browser,
  }) => {
    const member = await createMember(context.request);
    await open(page, "/house", "House");
    await chooseLanguageAndSave(page, "Español");
    await expect(page.locator("html")).toHaveAttribute("lang", "es");
    await expect.poll(async () => (await whoAmI(page)).body!.member.language).toBe("es");

    // another browser, an English one: signing in brings the saved language with it
    const other = await newBrowserContext(browser, { viewport: { width: 375, height: 812 } });
    const second = await other.newPage();
    await open(second, "/signin", signInTitle);
    await expect(second.locator("html")).toHaveAttribute("lang", "en");
    await fillSignIn(second, member.email, password);
    await submitSignIn(second).click();
    await expect(second.locator("html")).toHaveAttribute("lang", "es");
    await expect(second.getByRole("heading", { level: 1, name: words("es", "screens.now.title") })).toBeVisible();

    // and it holds after a reload, from the account
    await second.reload();
    await expect(second.locator("html")).toHaveAttribute("lang", "es");
    await other.close();
  });

  test("before anyone is signed in the sign-in screen follows the browser's language, and the server's notes come in it", async ({
    browser,
  }) => {
    const spanish = await newBrowserContext(browser, { locale: "es-ES", viewport: { width: 375, height: 812 } });
    const page = await spanish.newPage();
    await open(page, "/signin", words("es", "screens.signIn.welcome"));
    await expect(page.locator("html")).toHaveAttribute("lang", "es");
    // the server's own notes come in that language too
    await page.getByLabel(words("es", "screens.signIn.email"), { exact: true }).fill(uniqueEmail("nobody"));
    await page.getByLabel(words("es", "screens.signIn.password"), { exact: true }).fill("nothing to see here");
    await page.getByRole("button", { name: words("es", "screens.signIn.title"), exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: /\S/ })).toContainText("no coinciden");
    await spanish.close();
  });
});

test.describe("the member's language, leaving at once", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  const savePath = (url: URL) => url.pathname === "/api/v1/me";

  // On this machine the save is answered in milliseconds, before any reload: a test that only reloads cannot tell a
  // kept choice from a saved one. So the save is made to go wrong on purpose, and only what the app does about it can hold the choice.

  test("chosen on House, the save lost on the way and the page reloaded, the choice holds and is sent again", async ({
    page,
    context,
  }) => {
    await createMember(context.request);
    await open(page, "/house", "House");
    // the first save never arrives, as when the page is left (or the network drops) while it is on its way
    let lost = 0;
    await page.route("**/api/v1/me", async (route) => {
      if (route.request().method() === "PATCH" && lost === 0) {
        lost++;
        await route.abort("failed");
      } else await route.continue();
    });
    await pressLanguage(page, "Español");
    await expect.poll(() => lost).toBe(1);
    expect((await whoAmI(page)).body!.member.language).toBe("en"); // the account was not told
    await page.reload();
    // the choice was kept on this device, shown at once, and sent again
    await expect(page.locator("html")).toHaveAttribute("lang", "es");
    await expect.poll(async () => (await whoAmI(page)).body!.member.language).toBe("es");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "es");
  });

  test("chosen on House and the page left while the save is still in flight, the save still arrives", async ({
    page,
    context,
  }) => {
    await createMember(context.request);
    await open(page, "/house", "House");
    // hold the save until the reload has begun
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    await page.route(savePath, async (route) => {
      if (route.request().method() !== "PATCH") return route.continue();
      held = true;
      await released;
      await route.continue().catch(() => {}); // refused if the browser has already cancelled the request
    });
    await pressLanguage(page, "Español");
    await expect.poll(() => held).toBe(true);
    // forget what was kept on the device: only the request itself can now bring the choice to the account
    await page.evaluate(() => window.localStorage.removeItem("homeganizr.pending-language"));
    const reloaded = page.reload();
    release();
    await reloaded;
    await expect.poll(async () => (await whoAmI(page)).body!.member.language).toBe("es");
  });
});
