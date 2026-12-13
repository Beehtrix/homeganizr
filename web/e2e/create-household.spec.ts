import { type Page } from "@playwright/test";
import { waitForSignupMail } from "./mailpit";
import {
  createMember,
  expect,
  field,
  fillCreate,
  finishSignup,
  inboxHeading,
  newBrowserContext,
  note,
  open,
  openConfirmation,
  password,
  pressLanguage,
  signupEndpoint,
  submitCreate,
  submitSignIn,
  test,
  uniqueEmail,
  whoAmI,
  words,
} from "./support";

const phone = { width: 375, height: 812 };
const computer = { width: 1280, height: 800 };
const createTitle = words("en", "screens.create.title");
const signInTitle = words("en", "screens.signIn.welcome");
const zoneButton = (page: import("@playwright/test").Page) =>
  page.getByRole("button", { name: /^(Change|Done with) time zone$/ });
const languageButton = (page: import("@playwright/test").Page) =>
  page.getByRole("button", { name: /^(Change|Done with) language$/ });

// The server's own note (the screen shows what the server says, in the member's language) for a name with nothing to read.
const blankNameNote = "Your name needs at least one visible character.";
const longNameNote = "Your name can't be longer than 80 characters.";
const emailShapeNote = "That doesn't look like an email address.";

test.describe("creating a household", () => {
  test.use({ viewport: phone });

  test("from the sign-in screen: the first person becomes the owner and lands in the app with a colour marker", async ({
    page,
  }) => {
    await open(page, "/signin", signInTitle);
    await page.getByRole("link", { name: "Start a new household" }).click();
    await expect(page.getByRole("heading", { level: 1, name: createTitle })).toBeVisible();
    // Creating is not joining: the screen says so before the form.
    await expect(page.getByText(words("en", "screens.create.joinText"))).toBeVisible();

    const email = uniqueEmail();
    await fillCreate(page, { name: "Sam", email });
    await submitCreate(page).click();
    await finishSignup(page, email);
    await expect(page.getByRole("heading", { level: 1, name: "Now" })).toBeVisible();

    const { status, body } = await whoAmI(page);
    expect(status).toBe(200);
    expect(body!.member.name).toBe("Sam");
    expect(body!.member.owner).toBe(true);
    expect(body!.member.colour).not.toBe("");
    // the marker in the top bar wears that colour and the member's initial
    await expect(page.locator("[data-colour]").first()).toHaveAttribute("data-colour", body!.member.colour);
    await expect(page.locator("[data-colour]").first()).toHaveText("S");
  });

  test("the whole form down to its button fits one phone screen, and the screen says what the password rule is", async ({
    page,
  }) => {
    await open(page, "/create", createTitle);
    await expect(page.getByText(words("en", "screens.create.passwordHint"))).toBeVisible();
    const button = await submitCreate(page).boundingBox();
    expect(button!.y + button!.height).toBeLessThanOrEqual(phone.height);
  });

  test("the notes: no name, only spaces, a malformed email, a short password", async ({ page }) => {
    await open(page, "/create", createTitle);

    await submitCreate(page).click();
    await expect(note(page)).toHaveText(words("en", "screens.create.nameMissing"));
    await expect(field.name(page)).toBeFocused();
    await expect(field.name(page)).toHaveAttribute("aria-invalid", "true");

    await fillCreate(page, { name: "   " });
    await submitCreate(page).click();
    await expect(note(page)).toHaveText(words("en", "screens.create.nameMissing"));

    await fillCreate(page, { email: "not-an-email" });
    await submitCreate(page).click();
    await expect(note(page)).toHaveText(words("en", "screens.create.emailInvalid"));
    await expect(field.email(page)).toBeFocused();

    await fillCreate(page, { password: "123456789" });
    await submitCreate(page).click();
    await expect(note(page)).toHaveText(words("en", "screens.create.passwordShort"));
    await expect(field.password(page)).toBeFocused();

    // characters are counted, not bytes: nine emoji are nine characters
    await fillCreate(page, { password: "😀".repeat(9) });
    await submitCreate(page).click();
    await expect(note(page)).toHaveText(words("en", "screens.create.passwordShort"));
    await expect(page).toHaveURL(/\/create$/);
  });

  /** Sends a form whose one field is over its length; the server's own note lands at that field and nothing is created. */
  async function expectServerNoteAtField(
    page: Page,
    which: "name" | "email",
    values: { name?: string; email?: string },
    expected: string,
  ) {
    const created: number[] = [];
    page.on("response", (response) => {
      if (response.url().endsWith(signupEndpoint) && response.request().method() === "POST")
        created.push(response.status());
    });
    await open(page, "/create", createTitle);
    await fillCreate(page, values);
    await submitCreate(page).click();
    const input = field[which](page);
    await expect(note(page)).toHaveText(expected);
    await expect(note(page)).not.toHaveText(words("en", "screens.create.unavailable"));
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(input).toHaveAccessibleDescription(expected);
    await expect(page).toHaveURL(/\/create$/);
    await expect(inboxHeading(page)).toHaveCount(0);
    expect(created).toEqual([422]); // sent as typed, refused by the server, nothing created
  }

  test("a name of 81 characters is sent as typed and the server's note lands at the name field", async ({ page }) => {
    await expectServerNoteAtField(page, "name", { name: "n".repeat(81) }, longNameNote);
  });

  test("an email of 255 characters is sent as typed and the server's note lands at the email field", async ({
    page,
  }) => {
    await expectServerNoteAtField(page, "email", { email: `${"a".repeat(243)}@example.com` }, emailShapeNote);
  });

  test("the existing account can still sign in after requesting signup with an uppercase address", async ({
    page,
    browser,
  }) => {
    const email = uniqueEmail("taken");
    const first = await newBrowserContext(browser);
    await createMember(first.request, { name: "First", email, timeZone: "UTC" });
    await first.close();

    await open(page, "/create", createTitle);
    // whatever the capitals
    await fillCreate(page, { email: email.toUpperCase() });
    await submitCreate(page).click();
    await expect(inboxHeading(page)).toBeVisible();
    await open(page, "/signin", signInTitle);
    await field.email(page).fill(email);
    await field.password(page).fill(password);
    await submitSignIn(page).click();
    await expect(page).toHaveURL(/\/now$/);
    expect((await whoAmI(page)).body?.member.name).toBe("First");
  });

  test("a name made only of invisible characters is refused with the blank-name note", async ({ page }) => {
    await open(page, "/create", createTitle);
    // The screen words a name with no visible character (whitespace, zero-width and format characters) as it words an
    // empty one. The fillers it cannot tell from letters (hangul filler, braille blank) reach the server, which says its own note.
    const cases: [string, string][] = [
      ["\u00A0\u00A0", words("en", "screens.create.nameMissing")],
      ["\u200B\u200B", words("en", "screens.create.nameMissing")],
      ["\u200D", words("en", "screens.create.nameMissing")],
      ["\u2060\uFEFF", words("en", "screens.create.nameMissing")],
      ["\u3164", blankNameNote],
      ["\u2800", blankNameNote],
    ];
    for (const [invisible, expected] of cases) {
      await fillCreate(page, { name: invisible });
      await submitCreate(page).click();
      await expect(note(page), JSON.stringify(invisible)).toHaveText(expected);
      await expect(field.name(page)).toBeFocused();
      await expect(page).toHaveURL(/\/create$/);
    }
    // the server refuses it too, with its own refusal, if the screen is bypassed
    const response = await page.request.post(signupEndpoint, {
      data: { name: "\u200B\u200B", email: uniqueEmail(), password, time_zone: "UTC" },
    });
    expect(response.status()).toBe(422);
  });

  test("a password of ten characters made of spaces and accents is enough, and signs in again", async ({ page }) => {
    const email = uniqueEmail("accents");
    const odd = "é é é é é "; // ten characters
    expect([...odd]).toHaveLength(10);
    await open(page, "/create", createTitle);
    await fillCreate(page, { name: "Zoë 🦄 Ñandú", email, password: odd });
    await submitCreate(page).click();
    await finishSignup(page, email, odd);
    expect((await whoAmI(page)).body!.member.name).toBe("Zoë 🦄 Ñandú");

    await page.context().clearCookies();
    await open(page, "/signin", signInTitle);
    await field.email(page).fill(email);
    await field.password(page).fill(odd);
    await submitSignIn(page).click();
    await expect(page).toHaveURL(/\/now$/);
  });

  /** Presses the key twice in quick succession; returns every request the screen sent to create, and what came back. */
  async function pressCreateTwice(page: Page) {
    const email = uniqueEmail();
    let sent = 0;
    const answered: number[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith(signupEndpoint) && request.method() === "POST") sent++;
    });
    page.on("response", (response) => {
      if (response.url().endsWith(signupEndpoint) && response.request().method() === "POST")
        answered.push(response.status());
    });
    await open(page, "/create", createTitle);
    await fillCreate(page, { email });
    await submitCreate(page).dblclick();
    await expect(inboxHeading(page)).toBeVisible();
    return { email, sent, answered };
  }

  test("two quick presses on the key create one household and land on Now", async ({ page }) => {
    const { email, answered } = await pressCreateTwice(page);
    expect(answered).toEqual([202]);
    await finishSignup(page, email);
  });

  test("two quick presses on the key send one request", async ({ page }) => {
    const { sent } = await pressCreateTwice(page);
    expect(sent).toBe(1);
  });

  test("the fields are labelled for a password manager", async ({ page }) => {
    await open(page, "/create", createTitle);
    await expect(field.name(page)).toHaveAttribute("autocomplete", "name");
    await expect(field.email(page)).toHaveAttribute("autocomplete", "username");
    await expect(field.password(page)).toHaveAttribute("autocomplete", "new-password");
    await open(page, "/signin", signInTitle);
    await expect(field.email(page)).toHaveAttribute("autocomplete", "username");
    await expect(field.password(page)).toHaveAttribute("autocomplete", "current-password");
  });

  test("Show reveals the password and Hide hides it again", async ({ page }) => {
    await open(page, "/create", createTitle);
    await field.password(page).fill(password);
    await expect(field.password(page)).toHaveAttribute("type", "password");
    await page.getByRole("button", { name: "Show password" }).click();
    await expect(field.password(page)).toHaveAttribute("type", "text");
    await expect(field.password(page)).toHaveValue(password);
    await page.getByRole("button", { name: "Hide password" }).click();
    await expect(field.password(page)).toHaveAttribute("type", "password");
  });
});

test.describe("the time zone and the language of a new household", () => {
  test.use({ viewport: phone });

  test("the zone line names the city; Change moves focus into the picker, Done puts it back, and the chosen zone is the household's", async ({
    page,
  }) => {
    await open(page, "/create", createTitle);
    const line = page.locator("p", { hasText: "Your days follow" });
    await expect(line).toContainText("Your days follow");
    // a city only, never a full zone name
    await expect(line).not.toContainText("/");

    await zoneButton(page).click();
    await expect(page.getByLabel("Time zone", { exact: true })).toBeFocused();
    await expect(zoneButton(page)).toHaveAttribute("aria-expanded", "true");
    await expect(zoneButton(page)).toHaveText("Done");
    await page.getByLabel("Time zone", { exact: true }).selectOption("Pacific/Auckland");
    await expect(line).toContainText("Auckland");
    await zoneButton(page).click();
    await expect(zoneButton(page)).toBeFocused();
    await expect(page.getByLabel("Time zone", { exact: true })).toHaveCount(0);

    const email = uniqueEmail();
    await fillCreate(page, { email });
    await submitCreate(page).click();
    await finishSignup(page, email);
    expect((await whoAmI(page)).body!.household.time_zone).toBe("Pacific/Auckland");
  });

  test.describe("a browser in Buenos Aires", () => {
    test.use({ timezoneId: "America/Argentina/Buenos_Aires" });
    test("starts from the browser's own zone", async ({ page }) => {
      await open(page, "/create", createTitle);
      await expect(page.locator("p", { hasText: "Your days follow" })).toContainText("Buenos Aires");
      const email = uniqueEmail();
      await fillCreate(page, { email });
      await submitCreate(page).click();
      await finishSignup(page, email);
      expect((await whoAmI(page)).body!.household.time_zone).toMatch(/Buenos_Aires$/);
    });
  });

  test("the language line starts from the device, Change shows the keys, and the choice is the member's language", async ({
    page,
  }) => {
    await open(page, "/create", createTitle);
    await expect(page.locator("p", { hasText: "Language:" })).toContainText("English");
    await languageButton(page).click();
    await pressLanguage(page, "Français");
    await expect(page.locator("html")).toHaveAttribute("lang", "fr");
    await expect(page.getByRole("heading", { level: 1, name: words("fr", "screens.create.title") })).toBeVisible();
    await expect(page.locator("p", { hasText: "Langue" })).toContainText("Français");

    const email = uniqueEmail();
    await page.getByLabel("Ton nom").fill("Léa");
    await page.getByLabel("E-mail", { exact: true }).fill(email);
    await page.getByLabel("Mot de passe", { exact: true }).fill(password);
    await page.getByRole("button", { name: words("fr", "screens.create.submit") }).click();
    await finishSignup(page, email, password, "fr");
    expect((await whoAmI(page)).body!.member.language).toBe("fr");
    await expect(page.getByRole("heading", { level: 1, name: words("fr", "screens.now.title") })).toBeVisible();
  });
});

test.describe("by keyboard alone", () => {
  test.use({ viewport: phone });

  test("create a household, sign out and sign in again, without the mouse", async ({ page }) => {
    const email = uniqueEmail("keyboard");
    await open(page, "/create", createTitle);
    await field.name(page).focus();
    await page.keyboard.type("Kay Board");
    await page.keyboard.press("Tab");
    await page.keyboard.type(email);
    await page.keyboard.press("Tab");
    await page.keyboard.type(password);

    // Tab order from the password: the Show key, the zone key, the language key, then the submit key.
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Show password" })).toBeFocused();
    await page.keyboard.press("Space");
    await expect(field.password(page)).toHaveAttribute("type", "text");
    await page.keyboard.press("Tab");
    await expect(zoneButton(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Time zone", { exact: true })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(zoneButton(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Time zone", { exact: true })).toHaveCount(0);
    await expect(zoneButton(page)).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(languageButton(page)).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(submitCreate(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(inboxHeading(page)).toBeVisible();
    const { link } = await waitForSignupMail(email);
    await openConfirmation(page, link);
    await page.keyboard.press("Tab");
    await expect(field.password(page)).toBeFocused();
    await page.keyboard.type(password);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/now$/);

    // out through House, with the keyboard
    await page.goto("/house");
    await expect(page.getByRole("heading", { level: 1, name: "House" })).toBeVisible();
    const signOut = page.getByRole("main").getByRole("button", { name: "Sign out", exact: true });
    await signOut.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();

    await field.email(page).focus();
    await page.keyboard.type(email);
    await page.keyboard.press("Tab");
    await page.keyboard.type(password);
    await page.keyboard.press("Enter");
    // signing out was the person's choice, so signing in goes to the start, not back to House
    await expect(page).toHaveURL(/\/now$/);
  });
});

test.describe("on the computer", () => {
  test.use({ viewport: computer });

  test("the screens are laid out for the wide window, with no sideways scroll", async ({ page }) => {
    for (const path of ["/signin", "/create"]) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    }
  });
});
