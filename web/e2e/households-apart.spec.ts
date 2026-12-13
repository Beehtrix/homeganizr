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
  whoAmI,
  words,
} from "./support";

const signInTitle = words("en", "screens.signIn.welcome");

test.describe("two households", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("a second household, made in another browser, sees nothing of the first", async ({ page, context, browser }) => {
    const ann = await createMember(context.request, { name: "Ann" });
    await open(page, "/house", "House");

    const otherContext = await newBrowserContext(browser, { viewport: { width: 1280, height: 800 } });
    const other = await otherContext.newPage();
    const ben = await createMember(otherContext.request, { name: "Ben" });
    await open(other, "/house", "House");

    const a = await whoAmI(page);
    const b = await whoAmI(other);
    expect(a.body!.household.id).not.toBe(b.body!.household.id);
    expect(a.body!.member.id).not.toBe(b.body!.member.id);
    expect(a.body!.member.email).toBe(ann.email);
    expect(b.body!.member.email).toBe(ben.email);
    // each browser's screens carry its own person only
    await expect(page.getByRole("main")).toContainText("Signed in as Ann");
    await expect(page.getByRole("main")).not.toContainText("Ben");
    await expect(other.getByRole("main")).toContainText("Signed in as Ben");
    await expect(other.getByRole("main")).not.toContainText("Ann");

    // the second household's person cannot sign in as the first, and the first email stays the first's
    await other.context().clearCookies();
    await open(other, "/signin", signInTitle);
    await fillSignIn(other, ann.email, "ben's own password");
    await submitSignIn(other).click();
    await expect(note(other)).toContainText("don't go together");

    // signing out of the second leaves the first
    await fillSignIn(other, ben.email, password);
    await submitSignIn(other).click();
    await expect(other.getByRole("heading", { level: 1, name: "Now" })).toBeVisible();
    await other.getByRole("banner").getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(other.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();
    expect((await whoAmI(page)).body!.member.email).toBe(ann.email);
    await otherContext.close();
  });

  test("signing in as someone else in the same browser leaves nothing of the first person on screen", async ({
    page,
    context,
  }) => {
    const ann = await createMember(context.request, { name: "Ann" });
    await open(page, "/house", "House");
    await page.getByRole("banner").getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();

    const second = await createMember(page.request, { name: "Ben" });
    expect(second.email).not.toBe(ann.email);
    await open(page, "/house", "House");
    await expect(page.getByRole("main")).toContainText("Signed in as Ben");
    await expect(page.locator("body")).not.toContainText("Ann");
  });
});
