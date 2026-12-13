import { setTimeout as sleep } from "node:timers/promises";
import { type Page, type Request } from "@playwright/test";
import { waitForSignupMail } from "./mailpit";
import {
  confirmationEndpoint,
  createMember,
  expect,
  field,
  fillCreate,
  fillSignIn,
  inboxHeading,
  note,
  open,
  openConfirmation,
  password,
  signedIn,
  signupEndpoint,
  submitConfirmation,
  submitCreate,
  submitSignIn,
  test,
  uniqueEmail,
  whoAmI,
  words,
} from "./support";

const createTitle = words("en", "screens.create.title");
const signInTitle = words("en", "screens.signIn.welcome");
const newLink = words("en", "screens.confirmation.newLink");
// The server uses a one-minute per-recipient cooldown. Measure from after the first delivery.
const waitForCooldown = () => sleep(61_000);

function nextPost(page: Page, path: string) {
  return page.waitForResponse(
    (response) => new URL(response.url()).pathname === path && response.request().method() === "POST",
  );
}

async function requestSignup(page: Page, email: string) {
  await fillCreate(page, { email });
  const pending = nextPost(page, signupEndpoint);
  await submitCreate(page).click();
  const response = await pending;
  expect(response.status()).toBe(202);
  expect(await response.headerValues("set-cookie")).toEqual([]);
  expect((await response.body()).length).toBe(0);
  await expect(inboxHeading(page)).toBeVisible();
  await expect(page.getByText(words("en", "screens.confirmation.inboxIntro"))).toBeVisible();
}

async function submitPassword(page: Page) {
  await field.password(page).fill(password);
  const pending = nextPost(page, confirmationEndpoint);
  await submitConfirmation(page).click();
  return pending;
}

test("a signup stays signed out until the email and password are confirmed, and the used link cannot sign in again", async ({
  page,
}) => {
  const email = uniqueEmail("confirm");
  let confirmationPosts = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === confirmationEndpoint && request.method() === "POST") confirmationPosts++;
  });

  await open(page, "/create", createTitle);
  await requestSignup(page, email);
  expect((await whoAmI(page)).status).toBe(401);
  const signIn = await page.request.post("/api/v1/session", { data: { email, password } });
  expect(signIn.status()).toBe(401);
  await page.goto("/house");
  await expect(page).toHaveURL(/\/signin$/);
  await expect(page.getByRole("heading", { name: signInTitle })).toBeVisible();

  const { link } = await waitForSignupMail(email);
  await openConfirmation(page, link);
  // Assert the scrubbed URL without passing the original fragment to the assertion reporter.
  await expect.poll(() => page.url() === new URL("/confirm", link).href).toBe(true);
  expect((await field.password(page).inputValue()).length).toBe(0);
  await field.password(page).fill(password);
  expect((await whoAmI(page)).status).toBe(401);
  expect(confirmationPosts).toBe(0);

  await field.password(page).fill("the wrong test password");
  const confirmationURL = new URL(confirmationEndpoint, page.url()).href;
  let backendResponded = false;
  let releaseResponse: () => void = () => {};
  const responseReleased = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  // Let the backend process the request, but keep the form pending throughout the double-click.
  await page.route(confirmationURL, async (route) => {
    const response = await route.fetch();
    backendResponded = true;
    await responseReleased;
    await route.fulfill({ response });
  });
  const wrong = nextPost(page, confirmationEndpoint);
  try {
    await submitConfirmation(page).dblclick();
    await expect.poll(() => backendResponded).toBe(true);
    expect(confirmationPosts).toBe(1);
  } finally {
    releaseResponse();
  }
  expect((await wrong).status()).toBe(422);
  await page.unroute(confirmationURL);
  await expect(note(page)).toHaveText("Enter the password you chose when you requested this link.");
  await expect(field.password(page)).toBeFocused();
  expect(confirmationPosts).toBe(1);
  expect((await whoAmI(page)).status).toBe(401);

  const accepted = await submitPassword(page);
  expect(accepted.status()).toBe(201);
  await expect(page).toHaveURL(/\/now$/);
  await expect(page.getByRole("heading", { level: 1, name: words("en", "screens.now.title") })).toBeVisible();
  expect((await whoAmI(page)).body?.member).toMatchObject({ email, owner: true });
  expect(confirmationPosts).toBe(2);

  await open(page, "/house", "House");
  await page.getByRole("main").getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("heading", { name: signInTitle })).toBeVisible();
  await openConfirmation(page, link);
  const replay = await submitPassword(page);
  expect(replay.status()).toBe(410);
  expect((await whoAmI(page)).status).toBe(401);
  await expect(page.getByRole("heading", { name: words("en", "screens.confirmation.unusableTitle") })).toBeVisible();
  await page.getByRole("link", { name: newLink }).click();
  await expect(page.getByRole("heading", { name: createTitle })).toBeVisible();
  expect((await field.password(page).inputValue()).length).toBe(0);
  const recoveryEmail = uniqueEmail("recovery");
  await requestSignup(page, recoveryEmail);
  const recovery = await waitForSignupMail(recoveryEmail);
  await openConfirmation(page, recovery.link);
});

signedIn(
  "opening a confirmation link while signed in offers to open the current account",
  async ({ page, request, member }) => {
    const email = uniqueEmail("signed-in-confirmation");
    // Request the email from a separate cookie jar and deliver it only to Mailpit.
    const signup = await request.post(signupEndpoint, {
      data: { name: "Sam", email, password, time_zone: "UTC" },
    });
    expect(signup.status()).toBe(202);
    const { link } = await waitForSignupMail(email);
    await open(page, "/now", words("en", "screens.now.title"));
    const activeSession = await whoAmI(page);
    expect(activeSession.body?.member).toMatchObject({ id: member.id, email: member.email });

    let confirmationPosts = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === confirmationEndpoint && request.method() === "POST") confirmationPosts++;
    });

    await openConfirmation(page, link);
    await expect.poll(() => page.url() === new URL("/confirm", link).href).toBe(true);
    await expect(page.getByText(words("en", "screens.confirmation.alreadySignedIn"), { exact: true })).toBeVisible();
    await expect(field.password(page)).toHaveCount(0);
    expect(await whoAmI(page)).toEqual(activeSession);
    expect(confirmationPosts).toBe(0);

    await page.getByRole("link", { name: words("en", "screens.confirmation.openAccount"), exact: true }).click();
    await expect(page).toHaveURL(/\/now$/);
    expect(await whoAmI(page)).toEqual(activeSession);
    expect(confirmationPosts).toBe(0);

    // Back restores the scrubbed entry using only the token retained in this app instance.
    await page.goBack();
    await expect.poll(() => page.url() === new URL("/confirm", link).href).toBe(true);
    await expect(
      page.getByRole("link", { name: words("en", "screens.confirmation.openAccount"), exact: true }),
    ).toBeVisible();
    await page.goForward();

    await page.getByRole("link", { name: words("en", "shell.nav.house"), exact: true }).click();
    await page
      .getByRole("main")
      .getByRole("button", { name: words("en", "shell.signOut"), exact: true })
      .click();
    await expect(page.getByRole("heading", { name: signInTitle })).toBeVisible();
    await openConfirmation(page, link);
    expect((await submitPassword(page)).status()).toBe(201);
    await expect(page).toHaveURL(/\/now$/);
    expect((await whoAmI(page)).body?.member).toMatchObject({ email, owner: true });
    expect(confirmationPosts).toBe(1);
  },
);

test("signing in from another tab preserves both the active session and the confirmation link", async ({
  page,
  context,
  request,
}) => {
  // The API fixture creates the account with its own cookie jar. The browser starts signed out.
  const existing = await createMember(request, { email: uniqueEmail("active-member") });
  const email = uniqueEmail("pending-confirmation");
  await open(page, "/create", createTitle);
  await requestSignup(page, email);
  const { link } = await waitForSignupMail(email);
  await openConfirmation(page, link);

  const otherTab = await context.newPage();
  await open(otherTab, "/signin", signInTitle);
  await fillSignIn(otherTab, existing.email, existing.password);
  await submitSignIn(otherTab).click();
  await expect(otherTab).toHaveURL(/\/now$/);
  const activeSession = await whoAmI(otherTab);
  expect(activeSession.status).toBe(200);
  expect(activeSession.body?.member).toMatchObject({ id: existing.id, email: existing.email });

  const conflict = await submitPassword(page);
  expect(conflict.status()).toBe(409);
  expect(await conflict.json()).toMatchObject({ code: "confirmation_already_signed_in" });
  await expect(
    page.getByText("You're already signed in. Sign out and reopen the same link to confirm your email.", {
      exact: true,
    }),
  ).toBeVisible();
  expect(await whoAmI(page)).toEqual(activeSession);

  const meURL = new URL("/api/v1/me", page.url()).href;
  const isSessionRead = (request: Request) => request.url() === meURL && request.method() === "GET";
  let sessionReads = 0;
  const countSessionRead = (request: Request) => {
    if (isSessionRead(request)) sessionReads++;
  };
  let backendResponded = false;
  let releaseResponse: () => void = () => {};
  const responseReleased = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  // Keep the confirmation screen open for both clicks, even if the backend answers immediately.
  await page.route(meURL, async (route) => {
    if (!isSessionRead(route.request())) return route.continue();
    const response = await route.fetch();
    backendResponded = true;
    await responseReleased;
    await route.fulfill({ response });
  });
  page.on("request", countSessionRead);
  const account = page.waitForResponse((response) => isSessionRead(response.request()));
  try {
    await page.getByRole("button", { name: words("en", "screens.confirmation.openAccount"), exact: true }).dblclick();
    await expect.poll(() => backendResponded).toBe(true);
    expect(sessionReads).toBe(1);
  } finally {
    releaseResponse();
  }
  const accountResponse = await account;
  expect(accountResponse.status()).toBe(200);
  expect(await accountResponse.json()).toEqual(activeSession.body);
  await expect(page).toHaveURL(/\/now$/);
  await expect(page.getByRole("heading", { level: 1, name: words("en", "screens.now.title") })).toBeVisible();
  expect(sessionReads).toBe(1);
  page.off("request", countSessionRead);
  await page.unroute(meURL);

  await page.getByRole("link", { name: words("en", "shell.nav.house"), exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: words("en", "screens.house.title") })).toBeVisible();
  await page
    .getByRole("main")
    .getByRole("button", { name: words("en", "shell.signOut"), exact: true })
    .click();
  await expect(page.getByRole("heading", { name: signInTitle })).toBeVisible();
  expect((await whoAmI(page)).status).toBe(401);

  await openConfirmation(page, link);
  expect((await submitPassword(page)).status()).toBe(201);
  await expect(page).toHaveURL(/\/now$/);
  const confirmed = await whoAmI(page);
  expect(confirmed.status).toBe(200);
  expect(confirmed.body?.member).toMatchObject({ email, owner: true });
  expect(confirmed.body?.household.id).not.toBe(activeSession.body?.household.id);
});

test("resending from the inbox asks for the password again and sends a usable new link after cooldown", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const email = uniqueEmail("resend");
  await open(page, "/create", createTitle);
  await requestSignup(page, email);
  const first = await waitForSignupMail(email);

  await page.getByRole("button", { name: newLink }).click();
  await expect(page.getByRole("heading", { name: createTitle })).toBeVisible();
  expect((await field.password(page).inputValue()).length).toBe(0);
  await waitForCooldown();
  await requestSignup(page, email);
  expect((await whoAmI(page)).status).toBe(401);
  const { link } = await waitForSignupMail(email, first.id);
  expect(link.href === first.link.href).toBe(false);
  await openConfirmation(page, link);
  expect((await submitPassword(page)).status()).toBe(201);
  await expect(page).toHaveURL(/\/now$/);
});

test("an existing address gets the same inbox response and an email that opens sign-in", async ({ page }) => {
  test.setTimeout(90_000);
  const email = uniqueEmail("existing");
  await open(page, "/create", createTitle);
  await requestSignup(page, email);
  const first = await waitForSignupMail(email);
  await openConfirmation(page, first.link);
  expect((await submitPassword(page)).status()).toBe(201);
  await expect(page).toHaveURL(/\/now$/);
  await page.context().clearCookies();
  await open(page, "/create", createTitle);

  await waitForCooldown();
  await requestSignup(page, email.toUpperCase());
  const { link } = await waitForSignupMail(email, first.id);
  expect(link.href === new URL("/signin", page.url()).href).toBe(true);
  await open(page, link.href, signInTitle);
  expect((await whoAmI(page)).status).toBe(401);
});

test("the old direct signup endpoint is gone", async ({ request }) => {
  const response = await request.post("/api/v1/households", {
    data: { name: "Sam", email: uniqueEmail("legacy"), password, time_zone: "UTC" },
  });
  expect(response.status()).toBe(404);
});
