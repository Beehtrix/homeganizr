import { pauseEmail, signInTitle, waitNote, wrongNote, houseTitle, signOutFromHouse } from "./devices";
import {
  createMember,
  expect,
  field,
  fillSignIn,
  newBrowserContext,
  note,
  open,
  password,
  submitSignIn,
  test,
  whoAmI,
  words,
} from "./support";

const pausedWayOut = words("en", "screens.signIn.pausedWayOut");
const wayOutLink = /<reset>(.*)<\/reset>/.exec(pausedWayOut)![1];
const waitWithWayOut = `${waitNote} ${pausedWayOut.replace(/<\/?reset>/g, "")}`;

test.describe("a remembered browser signs in while the email is paused for new ones", () => {
  test("the browser that signed in before gets in again; a new browser is still told to wait and offered the link", async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // A: the member's own browser, signed in by making the household.
    const member = await createMember(context.request);
    await open(page, "/house", houseTitle);

    // From elsewhere, wrong passwords for this email until a new browser is told to wait.
    await pauseEmail(baseURL!, member.email);

    const newOne = await newBrowserContext(browser);
    try {
      const elsewhere = await newOne.newPage();
      await open(elsewhere, "/signin", signInTitle);
      await fillSignIn(elsewhere, member.email, password);
      await submitSignIn(elsewhere).click();
      await expect(note(elsewhere)).toHaveText(waitWithWayOut);
      // the wait note still offers the way round it, by email
      await note(elsewhere).getByRole("link", { name: wayOutLink }).click();
      await expect(elsewhere).toHaveURL(/\/forgot-password$/);
      await expect(field.email(elsewhere)).toHaveValue(member.email);

      // A signs out and in again with the right password: it works.
      await signOutFromHouse(page);
      expect((await whoAmI(page)).status).toBe(401);
      await fillSignIn(page, member.email, password);
      await submitSignIn(page).click();
      await expect(page).toHaveURL(/\/now$/);
      expect((await whoAmI(page)).body?.member.email).toBe(member.email);

      // and the new browser is still told to wait, with the link by email still offered.
      await open(elsewhere, "/signin", signInTitle);
      await fillSignIn(elsewhere, member.email, password);
      await submitSignIn(elsewhere).click();
      await expect(note(elsewhere)).toHaveText(waitWithWayOut);
      await expect(note(elsewhere).getByRole("link", { name: wayOutLink })).toBeVisible();
      await expect(elsewhere).toHaveURL(/\/signin$/);
    } finally {
      await newOne.close();
    }
  });

  test("a wrong password on the remembered browser gets the ordinary note, and five in a row the ordinary wait note, with no count anywhere", async ({
    page,
    context,
  }) => {
    const member = await createMember(context.request);
    await signOutFromHouse(page);

    await fillSignIn(page, member.email, "not the password 1");
    await submitSignIn(page).click();
    await expect(note(page)).toHaveText(wrongNote);
    for (let attempt = 2; attempt <= 5; attempt++) {
      await fillSignIn(page, member.email, `not the password ${attempt}`);
      await submitSignIn(page).click();
      await expect(note(page)).toHaveText(wrongNote);
    }
    // nothing on the screen says how many were tried or how many are left
    await expect(page.locator("main")).not.toContainText(/\b\d+\s*(tries|try|attempts?|left|remaining)\b/i);

    await fillSignIn(page, member.email, "not the password 6");
    await submitSignIn(page).click();
    await expect(note(page)).toHaveText(waitWithWayOut);
    await expect(page.locator("main")).not.toContainText(/\b\d+\s*(minutes?|seconds?|tries|try|attempts?)\b/i);
    await expect(page).toHaveURL(/\/signin$/);
  });
});
