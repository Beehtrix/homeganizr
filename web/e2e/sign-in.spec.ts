import { openResetLink, waitForResetMail } from "./password-reset";
import {
  createMember,
  expect,
  field,
  fillSignIn,
  newBrowserContext,
  note,
  open,
  password,
  pressLanguage,
  signedIn,
  submitSignIn,
  test,
  uniqueEmail,
  whoAmI,
  words,
} from "./support";

const phone = { width: 375, height: 812 };
const computer = { width: 1280, height: 800 };
const signInTitle = words("en", "screens.signIn.welcome");
const wrongNote = "That email and password don't go together. Check them and try again.";
const waitNote = "Too many tries. Wait a little and try again.";

test.describe("signing in and out", () => {
  test.use({ viewport: phone });

  test("out from House on the phone, then in again", async ({ page, context }) => {
    const member = await createMember(context.request);
    await open(page, "/house", "House");
    await page.getByRole("main").getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();
    await expect(page).toHaveURL(/\/signin$/);
    expect((await whoAmI(page)).status).toBe(401);

    await fillSignIn(page, member.email, password);
    await submitSignIn(page).click();
    await expect(page.getByRole("heading", { level: 1, name: "Now" })).toBeVisible();
    expect((await whoAmI(page)).body!.member.email).toBe(member.email);
  });

  test("a wrong password and an unknown email get the same plain note, and the right password then works", async ({
    page,
    context,
  }) => {
    const member = await createMember(context.request);
    await context.clearCookies();
    await open(page, "/signin", signInTitle);

    await fillSignIn(page, member.email, "not the password");
    await submitSignIn(page).click();
    await expect(note(page)).toHaveText(wrongNote);
    await expect(field.email(page)).toBeFocused();

    await fillSignIn(page, uniqueEmail("nobody"), "not the password");
    await submitSignIn(page).click();
    await expect(note(page)).toHaveText(wrongNote);

    // the email's capitals and stray spaces do not matter
    await fillSignIn(page, `  ${member.email.toUpperCase()} `, password);
    await submitSignIn(page).click();
    await expect(page).toHaveURL(/\/now$/);
  });

  test("two quick presses on the key send one request", async ({ page, context }) => {
    const member = await createMember(context.request);
    await context.clearCookies();
    const sent: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/v1/session") && request.method() === "POST") sent.push(request.url());
    });
    await open(page, "/signin", signInTitle);
    await fillSignIn(page, member.email, password);
    await submitSignIn(page).dblclick();
    await expect(page).toHaveURL(/\/now$/);
    expect(sent).toHaveLength(1);
  });

  test("an empty form is asked for what is missing, without calling the server", async ({ page }) => {
    let calls = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/api/v1/session")) calls++;
    });
    await open(page, "/signin", signInTitle);
    await submitSignIn(page).click();
    await expect(note(page)).toHaveText(words("en", "screens.signIn.incomplete"));
    await expect(field.email(page)).toBeFocused();
    await field.email(page).fill("someone@example.com");
    await submitSignIn(page).click();
    await expect(field.password(page)).toBeFocused();
    expect(calls).toBe(0);
  });

  test("too many wrong tries: five in a row, then the plain wait note, even for the right password", async ({
    page,
    context,
  }) => {
    const member = await createMember(context.request);
    await context.clearCookies();
    await open(page, "/signin", signInTitle);
    for (let attempt = 1; attempt <= 5; attempt++) {
      await fillSignIn(page, member.email, `wrong try ${attempt}`);
      await submitSignIn(page).click();
      await expect(note(page)).toHaveText(wrongNote);
    }
    await fillSignIn(page, member.email, "wrong try 6");
    await submitSignIn(page).click();
    await expect(note(page)).toContainText(waitNote);
    // the pause holds for the right password too
    await fillSignIn(page, member.email, password);
    await submitSignIn(page).click();
    await expect(note(page)).toContainText(waitNote);
    await expect(page).toHaveURL(/\/signin$/);

    // someone else, from another address, is not held up
    const other = await newBrowserContext(page.context().browser()!);
    const elsewhere = await other.newPage();
    await open(elsewhere, "/signin", signInTitle);
    await fillSignIn(elsewhere, member.email, password);
    await submitSignIn(elsewhere).click();
    await expect(elsewhere).toHaveURL(/\/now$/);
    await other.close();
  });

  test("a paused sign-in offers a link by email that signs the member in without waiting", async ({
    page,
    context,
  }) => {
    // Six wrong tries, as the test before: they count against this test's own network address, which no other spec shares.
    const member = await createMember(context.request);
    await context.clearCookies();
    await open(page, "/signin", signInTitle);
    for (let attempt = 1; attempt <= 6; attempt++) {
      await fillSignIn(page, member.email, `wrong try ${attempt}`);
      await submitSignIn(page).click();
      await expect(note(page)).toContainText(attempt <= 5 ? wrongNote : waitNote);
    }
    await expect(note(page)).toHaveText(
      `${waitNote} ${words("en", "screens.signIn.pausedWayOut").replace(/<\/?reset>/g, "")}`,
    );
    // the pause holds for the right password too, so the link is the way out
    await fillSignIn(page, member.email, password);
    await submitSignIn(page).click();
    await expect(page).toHaveURL(/\/signin$/);
    await expect(note(page)).toContainText(waitNote);

    await note(page).getByRole("link", { name: "get a link by email to choose a new password" }).click();
    await expect(page).toHaveURL(/\/forgot-password$/);
    await expect(field.email(page)).toHaveValue(member.email);
    await page.getByRole("button", { name: words("en", "screens.forgot.submit"), exact: true }).click();
    await expect(page.getByRole("status")).toHaveText(words("en", "screens.forgot.sent"));

    const mail = await waitForResetMail(member.email);
    await openResetLink(page, mail.link);
    await page.getByLabel(words("en", "screens.reset.password"), { exact: true }).fill("a fresh passphrase");
    await page.getByRole("button", { name: words("en", "screens.reset.submit"), exact: true }).click();
    await expect(page).toHaveURL(/\/now$/);
    expect((await whoAmI(page)).body?.member.email).toBe(member.email);
  });

  test("the sign-in screen's keys are named for a password manager, and Show reveals the password", async ({
    page,
  }) => {
    await open(page, "/signin", signInTitle);
    await field.password(page).fill("secret words here");
    await page.getByRole("button", { name: "Show password" }).click();
    await expect(field.password(page)).toHaveAttribute("type", "text");
    await page.getByRole("button", { name: "Hide password" }).click();
    await expect(field.password(page)).toHaveAttribute("type", "password");
  });
});

const shortPhone = { width: 360, height: 640 };
const wrongNotes = {
  en: wrongNote,
  fr: "Cet e-mail et ce mot de passe ne vont pas ensemble. Vérifie-les et réessaie.",
  es: "Ese correo y esa contraseña no coinciden. Revísalos e inténtalo de nuevo.",
};

for (const [viewport, language] of [
  [shortPhone, "en"],
  [shortPhone, "fr"],
  [shortPhone, "es"],
  [phone, "en"],
  [{ width: 375, height: 667 }, "en"],
  [computer, "en"],
] as const) {
  test.describe(`the sign-in screen at ${viewport.width}x${viewport.height} (${language})`, () => {
    test.use({ viewport, locale: language, reducedMotion: "reduce" });
    const title = words(language, "screens.signIn.welcome");

    test("has no language keys: it follows the browser", async ({ page }) => {
      await open(page, "/signin", title);
      await expect(page.getByRole("radio")).toHaveCount(0);
      await expect(page.getByRole("group", { name: words(language, "language.legend") })).toHaveCount(0);
    });

    test("the whole Sign in key is on the first screen, with and without the wrong-password note", async ({
      page,
      context,
    }) => {
      const member = await createMember(context.request);
      await context.clearCookies();
      await open(page, "/signin", title);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const key = page.getByRole("button", { name: words(language, "screens.signIn.title"), exact: true });
      // where the key ends on the page, whatever the page has scrolled by
      const keyBottom = () => key.evaluate((element) => element.getBoundingClientRect().bottom + window.scrollY);
      expect(await keyBottom()).toBeLessThanOrEqual(viewport.height);
      await expect(key).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => window.scrollY)).toBe(0);

      await page.getByLabel(words(language, "screens.signIn.email"), { exact: true }).fill(member.email);
      await page.getByLabel(words(language, "screens.signIn.password"), { exact: true }).fill("not the password");
      await key.click();
      await expect(note(page)).toHaveText(wrongNotes[language]);
      await expect(key).toBeEnabled();
      await page.mouse.move(0, 0);
      expect(await keyBottom()).toBeLessThanOrEqual(viewport.height);
      await expect(key).toBeInViewport({ ratio: 1 });
      await expect(note(page)).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    });
  });
}

test.describe("being sent to sign-in, and back", () => {
  test.use({ viewport: phone });

  test("a deep link goes to sign-in and, once signed in, back to where the person was going", async ({
    page,
    context,
  }) => {
    const member = await createMember(context.request);
    await context.clearCookies();
    await page.goto("/tasks/new?from=link#top");
    await expect(page.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();
    await expect(page).toHaveURL(/\/signin$/);
    await fillSignIn(page, member.email, password);
    await submitSignIn(page).click();
    await expect(page.getByRole("heading", { level: 1, name: "New task" })).toBeVisible();
    await expect(page).toHaveURL(/\/tasks\/new\?from=link#top$/);
  });

  test("a link that points to another site is not followed", async ({ page, context, baseURL }) => {
    const member = await createMember(context.request);
    await context.clearCookies();
    // a path that begins with two slashes (written out in full: a bare one would be read as another host)
    await page.goto(`${baseURL}//example.org/elsewhere`);
    await fillSignIn(page, member.email, password);
    await submitSignIn(page).click();
    await expect(page).toHaveURL(/\/now$/);
  });

  test("after signing out on purpose, signing in again starts at Now", async ({ page, context }) => {
    const member = await createMember(context.request);
    await open(page, "/upcoming", "Upcoming");
    await page.goto("/house");
    await page.getByRole("main").getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();
    await fillSignIn(page, member.email, password);
    await submitSignIn(page).click();
    await expect(page).toHaveURL(/\/now$/);
  });

  test("the back key after signing out does not show the app", async ({ page, context }) => {
    await createMember(context.request);
    await open(page, "/upcoming", "Upcoming");
    await page.goto("/house");
    await page.getByRole("main").getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/signin$/);
    await expect(page.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();
    for (const title of ["Now", "Upcoming", "Tasks", "House"])
      await expect(page.getByRole("heading", { level: 1, name: title })).toHaveCount(0);
  });
});

signedIn.describe("while signed in", () => {
  signedIn.use({ viewport: phone });

  signedIn("the sign-in and create screens send a member on to the app", async ({ page }) => {
    await page.goto("/signin");
    await expect(page.getByRole("heading", { level: 1, name: "Now" })).toBeVisible();
    await expect(page).toHaveURL(/\/now$/);
    await page.goto("/create");
    await expect(page.getByRole("heading", { level: 1, name: "Now" })).toBeVisible();
    await expect(page).toHaveURL(/\/now$/);
  });

  signedIn("a reload keeps the member signed in", async ({ page, member }) => {
    await open(page, "/house", "House");
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: "House" })).toBeVisible();
    await expect(page.getByRole("main")).toContainText(`Signed in as ${member.name}`);
  });

  signedIn("when signing out does not work, the person is told and is still signed in", async ({ page }) => {
    await open(page, "/house", "House");
    await page.route("**/api/v1/session", (route) =>
      route.request().method() === "DELETE" ? route.abort() : route.continue(),
    );
    await page.getByRole("main").getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("main")).toContainText(words("en", "shell.signOutFailed"));
    await expect(page).toHaveURL(/\/house$/);
    expect((await whoAmI(page)).status).toBe(200);

    // and when it works again, it signs out
    await page.unroute("**/api/v1/session");
    await page.getByRole("main").getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();
  });

  signedIn(
    "a session ended on the server is noticed at the next request, and the person is taken to sign-in",
    async ({ page, context }) => {
      // Keep the handshake pending so this checks the HTTP fallback without a live session-ended notification.
      await page.routeWebSocket("**/api/v1/live", async () => {});
      await open(page, "/house", "House");
      // the session ends somewhere else (here: the same cookie, used to sign out through the API)
      const ended = await context.request.delete("/api/v1/session");
      expect(ended.status()).toBe(204);
      // the next thing the app asks the server is the language change
      await pressLanguage(page, "Français");
      await expect(page.getByRole("heading", { level: 1, name: words("fr", "screens.signIn.welcome") })).toBeVisible();
      await expect(page).toHaveURL(/\/signin$/);
    },
  );
});

test.describe("on the computer", () => {
  test.use({ viewport: computer });

  test("out from the left rail, then in again", async ({ page, context }) => {
    const member = await createMember(context.request);
    await open(page, "/now", "Now");
    const rail = page.getByRole("banner");
    await expect(rail).toContainText(member.name);
    await rail.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();
    await fillSignIn(page, member.email, password);
    await submitSignIn(page).click();
    await expect(page.getByRole("heading", { level: 1, name: "Now" })).toBeVisible();
  });

  test("two browsers signed in as the same member: signing out in one leaves the other signed in", async ({
    page,
    context,
    browser,
  }) => {
    const member = await createMember(context.request);
    const other = await newBrowserContext(browser, { viewport: computer });
    const second = await other.newPage();
    await open(second, "/signin", signInTitle);
    await fillSignIn(second, member.email, password);
    await submitSignIn(second).click();
    await expect(second.getByRole("heading", { level: 1, name: "Now" })).toBeVisible();

    await open(page, "/now", "Now");
    await page.getByRole("banner").getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();

    await second.reload();
    await expect(second.getByRole("heading", { level: 1, name: "Now" })).toBeVisible();
    expect((await whoAmI(second)).status).toBe(200);
    await other.close();
  });
});
