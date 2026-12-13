import { agentsPanel, scrubTokens } from "./agents";
import { houseTitle } from "./devices";
import {
  addEmail,
  addKey,
  addName,
  addPassword,
  expectNoNewMail,
  householdMembers,
  mailIds,
  panel as membersPanel,
  resendKey,
  rowOf,
  waitForInviteMail,
  waitingInvites,
} from "./invites";
import { createMember, expect, open, password, test, uniqueEmail, whoAmI, words } from "./support";
import { computer, phone } from "./tasks";

const en = (key: string) => words("en", key);
const wrong = en("passwordAgain.wrong");
const needed = en("passwordAgain.needed");
const line = en("passwordAgain.line");

test.afterEach(async ({ context }) => {
  await scrubTokens(...context.pages());
});

for (const viewport of [computer, phone]) {
  test.describe(`the password asked again at ${viewport.width}px`, () => {
    test.use({ viewport });

    test("a new token: empty, wrong and right password", async ({ page, context }) => {
      await createMember(context.request);
      await open(page, "/house", houseTitle);
      const agents = agentsPanel(page);
      const said = (text: string) => agents.root.getByRole("status").filter({ hasText: text });
      await agents.root.scrollIntoViewIfNeeded();

      // the field is the last before the key, with its one line
      await expect(agents.passwordField).toBeVisible();
      await expect(agents.passwordField).toHaveAttribute("type", "password");
      await expect(agents.root.getByText(line, { exact: true })).toBeVisible();
      const [field, key] = await Promise.all([agents.passwordField.boundingBox(), agents.createKey.boundingBox()]);
      expect(field!.y).toBeLessThan(key!.y);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(0);

      // left empty: its note at the field, nothing made
      await agents.nameField.fill("Fridge helper");
      await agents.createKey.click();
      await expect(said(needed)).toBeVisible();
      await expect(agents.passwordField).toHaveAttribute("aria-invalid", "true");
      await expect(agents.tokenField).toHaveCount(0);
      await expect(agents.root.locator("li[data-row^='token:']")).toHaveCount(0);

      // wrong: the note at the field, the field emptied and focused, the name kept, still signed in
      await agents.passwordField.fill("not the password");
      await agents.createKey.click();
      await expect(said(wrong)).toBeVisible();
      await expect(said(needed)).toHaveCount(0);
      await expect(agents.passwordField).toBeFocused();
      await expect(agents.passwordField).toHaveValue("");
      await expect(agents.nameField).toHaveValue("Fridge helper");
      await expect(agents.tokenField).toHaveCount(0);
      await expect(agents.root.locator("li[data-row^='token:']")).toHaveCount(0);
      expect((await whoAmI(page)).status).toBe(200);
      await expect(page.getByRole("heading", { level: 1, name: houseTitle })).toBeVisible();

      // right: the token is shown once, and the password field is gone
      await agents.passwordField.fill(password);
      await agents.createKey.click();
      await expect(agents.tokenField).toBeVisible();
      await expect(agents.passwordField).toHaveCount(0);
      await expect(agents.root.locator("input[type=password]")).toHaveCount(0);
      await agents.doneKey.click();
      await expect(agents.row("Fridge helper")).toBeVisible();
      // the form is back, with nothing left in the password field and the name cleared
      await expect(agents.passwordField).toHaveValue("");
      await expect(agents.nameField).toHaveValue("");
    });

    test("adding a member: empty, wrong and right password; the mail comes only with the right one; Send again asks for none", async ({
      page,
      context,
    }) => {
      await createMember(context.request, { name: "Olive" });
      await open(page, "/house", houseTitle);
      const members = membersPanel(page);
      const said = (text: string) => members.getByRole("status").filter({ hasText: text });
      const email = uniqueEmail("kid");
      await members.scrollIntoViewIfNeeded();
      await expect(addPassword(page)).toHaveAttribute("type", "password");
      await expect(members.getByText(line, { exact: true })).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(0);

      // empty: its note, nothing sent
      await addName(page).fill("Kid");
      await addEmail(page).fill(email);
      await addKey(page).click();
      await expect(said(needed)).toBeVisible();
      await expect(addPassword(page)).toHaveAttribute("aria-invalid", "true");
      expect(await waitingInvites(context.request)).toHaveLength(0);

      // wrong: the note, the field emptied and focused, the other fields kept, nothing made, no mail
      await addPassword(page).fill("not the password");
      await addKey(page).click();
      await expect(said(wrong)).toBeVisible();
      await expect(addPassword(page)).toBeFocused();
      await expect(addPassword(page)).toHaveValue("");
      await expect(addName(page)).toHaveValue("Kid");
      await expect(addEmail(page)).toHaveValue(email);
      expect(await waitingInvites(context.request)).toHaveLength(0);
      expect((await whoAmI(page)).status).toBe(200);
      await expectNoNewMail(email, []);

      // right: invited, the form empty, the mail arrives
      await addPassword(page).fill(password);
      await addKey(page).click();
      const mail = await waitForInviteMail(email);
      expect(mail.link).not.toBeNull();
      await expect(rowOf(page, "Kid")).toContainText("Invited");
      await expect(addName(page)).toHaveValue("");
      await expect(addEmail(page)).toHaveValue("");
      await expect(addPassword(page)).toHaveValue("");
      expect((await householdMembers(context.request)).map(({ name }) => name)).toEqual(["Olive"]);
      expect(await waitingInvites(context.request)).toHaveLength(1);

      // "Send again" and "Withdraw" ask for no password: sending again is held by the once-a-minute rule, not by a password
      const seen = await mailIds(email);
      await resendKey(page, "Kid").click();
      await expect(addPassword(page)).toHaveValue("");
      await expect(members.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(said(wrong)).toHaveCount(0);
      await expect(said(needed)).toHaveCount(0);
      expect(seen.length).toBe(1);
    });
  });
}
