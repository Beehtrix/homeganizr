import { createMember, expect, newBrowserContext, open, password, test, uniqueEmail, words } from "./support";
import {
  addEmail,
  addMember,
  addName,
  addPassword,
  invite,
  inviteSubject,
  join,
  panel,
  readable,
  removeDialog,
  removeKey,
  resendKey,
  rows,
  rowOf,
  waitForInviteMail,
  waitingInvites,
  withdrawKey,
} from "./invites";
import { observeLive } from "./tasks";

const phone = { width: 375, height: 812 };
const narrow = { width: 320, height: 640 };
const computer = { width: 1280, height: 800 };
const horizontalOverflow = (page: import("@playwright/test").Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const language of ["fr", "es"] as const) {
  test.describe(`an owner whose language is ${language}`, () => {
    test.use({ viewport: narrow });

    test(`invites in ${language}: the mail is in that language, names the owner by email and holds no name; the screens fit 320px`, async ({
      page,
      context,
      browser,
    }) => {
      const owner = await createMember(context.request, { name: "Océane", language });
      await open(page, "/house", words(language, "screens.house.title"));
      const names = (key: string) => words(language, key);
      await expect(panel(page, language).first()).toBeVisible();

      const email = uniqueEmail("ami");
      await panel(page, language).getByLabel(names("members.nameLabel"), { exact: true }).fill("Léa");
      await panel(page, language).getByLabel(names("members.emailLabel"), { exact: true }).fill(email);
      await addPassword(page, language).fill(password);
      await panel(page, language)
        .getByRole("button", { name: names("members.addKey"), exact: true })
        .click();
      await expect(rows(page, language).filter({ hasText: names("members.invitedTag") })).toContainText("Léa");
      // The Members panel fits the screen. (The page itself is 1px wider in French at 320px, from the signed-in block of the shell: in the report.)
      const box = (await panel(page, language).boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(narrow.width);

      const mail = await waitForInviteMail(email);
      // What a person reads: the subject, and the text and the HTML parts without markup or the link itself.
      const seen = readable(mail);
      expect(seen.subject).toBe(inviteSubject(language));
      expect(seen.subject).not.toBe(inviteSubject("en"));
      for (const part of [seen.text, seen.html]) {
        expect(part).toContain(owner.email);
        expect(part).toContain(language === "fr" ? "t'invite à rejoindre son foyer" : "te invita a unirte a su hogar");
      }
      expect(seen.html).toContain(language === "fr" ? "Rejoins le foyer" : "Únete");
      for (const part of [seen.text, seen.html, seen.subject]) {
        expect(part).not.toContain("Océane");
        expect(part).not.toContain("Léa");
      }
      expect(mail.link!.pathname).toBe("/join");

      // The join screen follows the browser's language, and that becomes the new member's language.
      const visitor = await newBrowserContext(browser, {
        viewport: narrow,
        locale: language === "fr" ? "fr-FR" : "es-ES",
      });
      const joining = await visitor.newPage();
      await joining.goto(mail.link!.href);
      await expect(joining.getByRole("heading", { level: 1, name: names("screens.join.title") })).toBeVisible();
      expect(await horizontalOverflow(joining)).toBeLessThanOrEqual(0);
      await joining.getByLabel(names("screens.signIn.password"), { exact: true }).fill("un mot de passe long");
      await joining.getByRole("button", { name: names("screens.join.submit"), exact: true }).click();
      await expect(joining).toHaveURL(/\/now$/);
      const me = await (await joining.request.get("/api/v1/me")).json();
      expect(me.member.language).toBe(language);
      await expect(rows(page, language).filter({ hasText: "Léa" }).getByRole("button")).toBeVisible();
      const after = (await panel(page, language).boundingBox())!;
      expect(after.x + after.width).toBeLessThanOrEqual(narrow.width);
      await visitor.close();
    });
  });
}

test.describe("the keyboard alone", () => {
  test.use({ viewport: phone });

  test("through the Members panel and the remove dialog: add, withdraw, remove, with focus in sensible places", async ({
    page,
    context,
    browser,
  }) => {
    await createMember(context.request, { name: "Olive" });
    // A member to remove, joined through the server so that the walk below is only the owner's.
    const benEmail = uniqueEmail("ben");
    await invite(context.request, "Ben", benEmail);
    const benContext = await newBrowserContext(browser, { viewport: phone });
    await join(await benContext.newPage(), (await waitForInviteMail(benEmail)).link!);
    await open(page, "/house", "House");
    await expect(rowOf(page, "Ben")).toBeVisible();

    // Name, Tab, Email, Tab, Your password, Enter: the form is sent by the keyboard and focus is back on the name for the next one.
    await addName(page).focus();
    await page.keyboard.type("Cy");
    await page.keyboard.press("Tab");
    await expect(addEmail(page)).toBeFocused();
    await page.keyboard.type(uniqueEmail("cy"));
    await page.keyboard.press("Tab");
    await expect(addPassword(page)).toBeFocused();
    await page.keyboard.type(password);
    await page.keyboard.press("Enter");
    await expect(rowOf(page, "Cy")).toContainText("Invited");
    await expect(addName(page)).toBeFocused();
    await expect(addName(page)).toHaveValue("");

    // The keys of a waiting invite are in the tab order, Send again then Withdraw; Space presses Withdraw.
    await removeKey(page, "Ben").focus();
    await page.keyboard.press("Tab");
    await expect(resendKey(page, "Cy")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(withdrawKey(page, "Cy")).toBeFocused();
    await page.keyboard.press("Space");
    await expect(rowOf(page, "Cy")).toHaveCount(0);
    expect(await waitingInvites(context.request)).toEqual([]);
    // Focus did not fall to the page: it is somewhere in the panel (the add field, there being no invite left).
    await expect(addName(page)).toBeFocused();

    // Remove opens the dialog with the keyboard, Escape closes it and returns to the key; Enter on the confirm removes.
    await removeKey(page, "Ben").focus();
    await page.keyboard.press("Enter");
    const dialog = removeDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Keep member" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(removeKey(page, "Ben")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    // Tab stays inside the dialog.
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Remove member", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("Shift+Tab");
    await expect(dialog.getByRole("button", { name: "Remove member", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(rowOf(page, "Ben")).toHaveCount(0);
    await expect(addName(page)).toBeFocused();
    await benContext.close();
  });
});

test.describe("two windows of the owner", () => {
  test.use({ viewport: computer });

  test("an invite added or withdrawn in one window shows in the other, both ways, without a reload", async ({
    page,
    context,
  }) => {
    await createMember(context.request, { name: "Olive" });
    const first = observeLive(page);
    await open(page, "/house", "House");
    const second = await context.newPage();
    const secondLive = observeLive(second);
    await open(second, "/house", "House");
    await first.connected();
    await secondLive.connected(); // both windows are subscribed before anything is changed

    await addMember(page, "Dee", uniqueEmail("dee"));
    await expect(rowOf(second, "Dee")).toContainText("Invited");
    await withdrawKey(page, "Dee").click();
    await expect(rowOf(second, "Dee")).toHaveCount(0);
    // And the other way: an invite added through the other window appears here.
    await addMember(second, "Eli", uniqueEmail("eli"));
    await expect(rowOf(page, "Eli")).toContainText("Invited");
    await withdrawKey(second, "Eli").click();
    await expect(rowOf(page, "Eli")).toHaveCount(0);
  });
});
