import { randomBytes, randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  expect,
  test as base,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { confirmationToken, waitForSignupMail } from "./mailpit";

export { expect };

/** The password every spec member has: long enough, and with spaces, as the product allows. */
export const password = "correct horse battery";
export const signupEndpoint = "/api/v1/household-confirmations";
export const confirmationEndpoint = `${signupEndpoint}/confirm`;

/** An address no other test uses, so the per-address limits (creation, wrong tries) never couple one test to another. */
const randomAddress = () => `10.${randomInt(0, 256)}.${randomInt(0, 256)}.${randomInt(1, 255)}`;
const asAddress = (address: string) => ({ "X-Forwarded-For": address });

/** An email that has never been used, so that runs can repeat against the same database. */
export const uniqueEmail = (label = "member") =>
  `${label}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}@example.com`;

/** A test with no one signed in. Each test comes from its own network address. */
export const test = base.extend({
  // eslint-disable-next-line no-empty-pattern
  extraHTTPHeaders: async ({}, provide) => {
    await provide(asAddress(randomAddress()));
  },
});

export type Member = { name: string; email: string; password: string; id: string };

type Creation = { name?: string; email?: string; timeZone?: string; language?: "en" | "fr" | "es" };

/**
 * Creates a household and its owner through the API and Mailpit. Confirmation puts the session cookie in the context.
 */
export async function createMember(request: APIRequestContext, options: Creation = {}): Promise<Member> {
  const name = options.name ?? "Sam";
  const email = options.email ?? uniqueEmail();
  const signup = await request.post(signupEndpoint, {
    data: { name, email, password, time_zone: options.timeZone ?? "Europe/Paris" },
    // The member's language is the request's language, as it is for the screen.
    headers: { "Accept-Language": options.language ?? "en" },
  });
  expect(signup.status()).toBe(202);
  const { link } = await waitForSignupMail(email);
  // The release preview proxies the same backend, whose public email origin is the main test server.
  const token = confirmationToken(link, `http://localhost:${process.env.E2E_PORT ?? 5199}`);
  const response = await request.post(confirmationEndpoint, { data: { token, password } });
  expect(response.status()).toBe(201);
  const me = (await response.json()) as { member: { id: string } };
  return { name, email, password, id: me.member.id };
}

/** A test that starts signed in, as the owner of a household of its own. */
export const signedIn = test.extend<{ member: Member }>({
  // auto: the member is made even when the test does not ask for it by name
  member: [
    async ({ context }, provide) => {
      await provide(await createMember(context.request));
    },
    { auto: true },
  ],
});

/** A second browser: its own cookies and storage, and its own network address. */
export async function newBrowserContext(
  browser: Browser,
  options: Parameters<Browser["newContext"]>[0] = {},
): Promise<BrowserContext> {
  return browser.newContext({
    locale: "en-US",
    ...options,
    extraHTTPHeaders: { ...asAddress(randomAddress()), ...options?.extraHTTPHeaders },
  });
}

type Catalogue = { [key: string]: Catalogue | string };
const catalogues = Object.fromEntries(
  (["en", "fr", "es"] as const).map((language) => [
    language,
    JSON.parse(readFileSync(new URL(`../src/locales/${language}.json`, import.meta.url), "utf8")) as Catalogue,
  ]),
);

/**
 * A text of the app, read from its catalogue file, so that a spec does not change when a translation does. A language
 * whose catalogue lacks the text shows the English one, as the app does.
 */
export function words(language: "en" | "fr" | "es", key: string): string {
  const find = (catalogue: Catalogue) =>
    key
      .split(".")
      .reduce<Catalogue | string | undefined>(
        (node, part) => (typeof node === "object" ? node[part] : undefined),
        catalogue,
      );
  const found = find(catalogues[language]) ?? find(catalogues.en);
  if (typeof found !== "string") throw new Error(`no text for ${key}`);
  return found;
}

/** The screens' own forms. The password field is matched exactly: the "Show password" key carries the word too. */
export const field = {
  name: (page: Page) => page.getByLabel("Your name"),
  email: (page: Page) => page.getByLabel("Email", { exact: true }),
  password: (page: Page) => page.getByLabel("Password", { exact: true }),
};

/** A note a form shows above its fields: the alert region of the screen. */
export const note = (page: Page) => page.getByRole("alert").filter({ hasText: /\S/ });

export const submitCreate = (page: Page) => page.getByRole("button", { name: "Create household" });
export const submitSignIn = (page: Page) => page.getByRole("button", { name: "Sign in", exact: true });

export const inboxHeading = (page: Page, language: "en" | "fr" = "en") =>
  page.getByRole("heading", { level: 1, name: words(language, "screens.confirmation.inboxTitle") });

export const submitConfirmation = (page: Page, language: "en" | "fr" = "en") =>
  page.getByRole("button", { name: words(language, "screens.confirmation.submit") });

export async function openConfirmation(page: Page, link: URL, language: "en" | "fr" = "en") {
  confirmationToken(link, new URL(page.url()).origin);
  try {
    await page.goto(link.href);
  } catch {
    throw new Error("The browser could not open the email confirmation link");
  }
  await expect(
    page.getByRole("heading", { level: 1, name: words(language, "screens.confirmation.title") }),
  ).toBeVisible();
}

/** Completes a signup made through the browser when a spec needs to check the resulting household. */
export async function finishSignup(page: Page, email: string, pass = password, language: "en" | "fr" = "en") {
  await expect(inboxHeading(page, language)).toBeVisible();
  const { link } = await waitForSignupMail(email);
  await openConfirmation(page, link, language);
  await page.getByLabel(words(language, "screens.signIn.password"), { exact: true }).fill(pass);
  await submitConfirmation(page, language).click();
  await expect(page).toHaveURL(/\/now$/);
}

/** Goes to a screen and waits for its heading, so that nothing is typed before the app has drawn. */
export async function open(page: Page, path: string, heading: string | RegExp) {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
}

export async function fillCreate(page: Page, values: { name?: string; email?: string; password?: string }) {
  await field.name(page).fill(values.name ?? "Sam");
  await field.email(page).fill(values.email ?? uniqueEmail());
  await field.password(page).fill(values.password ?? password);
}

export async function fillSignIn(page: Page, email: string, pass: string) {
  await field.email(page).fill(email);
  await field.password(page).fill(pass);
}

/** What the server says the signed-in member and household are: the one fact about who is in this browser. */
export async function whoAmI(page: Page) {
  const response = await page.request.get("/api/v1/me");
  return {
    status: response.status(),
    body: response.ok()
      ? ((await response.json()) as {
          household: { id: string; time_zone: string };
          member: { id: string; name: string; email: string; language: string; colour: string; owner: boolean };
        })
      : null,
  };
}

/**
 * Presses a language key by its label, as a finger or mouse does. Not `check()`: it looks at the radio at the very
 * moment after the click, and this one is controlled by the app's language, which changes a tick later; `check()` then
 * reports "did not change its state" now and then. Callers assert the result they care about (the page's `lang`).
 */
export const pressLanguage = (page: Page, name: string) =>
  page
    .locator("label")
    .filter({ has: page.getByRole("radio", { name }) })
    .click();

/**
 * A signed-in member's choice is also saved with the account, in a request the app sends in the background. A spec that
 * leaves the page straight away (a new address, a reload) must wait for it, or the page's unload cancels the request and
 * the account keeps the old language, which the next page then shows.
 */
export async function chooseLanguageAndSave(page: Page, name: string) {
  const saved = page.waitForResponse(
    (response) => response.url().endsWith("/api/v1/me") && response.request().method() === "PATCH",
  );
  await pressLanguage(page, name);
  const response = await saved;
  expect(response.status(), await response.text()).toBe(200);
}

/**
 * Chooses a language where a person who is not signed in can: the language line of the create-household screen, whose
 * Change key opens the keys. (The sign-in screen has none: it follows the browser's language.) The page must be on /create.
 */
export async function chooseLanguageOnCreate(page: Page, name: string) {
  const names = (["en", "fr", "es"] as const).map((language) => words(language, "screens.create.languageChangeName"));
  await page.getByRole("button", { name: new RegExp(`^(${names.join("|")})$`) }).click();
  await pressLanguage(page, name);
}
