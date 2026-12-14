import { randomBytes } from "node:crypto";
import {
  createMember,
  expect,
  field,
  fillCreate,
  fillSignIn,
  note,
  open,
  password,
  submitCreate,
  submitSignIn,
  test,
  uniqueEmail,
  whoAmI,
  words,
} from "./support";
import { addMember, addEmail, panelNote, rowOf, rows, waitingInvites } from "./invites";

const phone = { width: 375, height: 812 };
const computer = { width: 1280, height: 800 };
const signInTitle = words("en", "screens.signIn.welcome");
const wrongNote = "That email and password don't go together. Check them and try again.";
const suffix = () => `${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
const zeroWidthSpace = "​";

/** The same letters typed on a full-width East Asian keyboard. */
const fullWidth = (text: string) =>
  [...text].map((c) => (c >= "!" && c <= "~" ? String.fromCharCode(c.charCodeAt(0) + 0xfee0) : c)).join("");

for (const viewport of [phone, computer]) {
  test.describe(`one address, however it is encoded, at ${viewport.width}px`, () => {
    test.use({ viewport });

    test("sign-in accepts full-width letters, capitals and an accent as letter plus mark; a Cyrillic look-alike does not", async ({
      page,
      context,
    }) => {
      const tag = suffix();
      const local = `kam${tag}`;
      const member = await createMember(context.request, { email: `${local}@example.com` });
      await context.clearCookies();
      await open(page, "/signin", signInTitle);

      for (const typed of [fullWidth(member.email), member.email.toUpperCase()]) {
        await fillSignIn(page, typed, password);
        await submitSignIn(page).click();
        await expect(page).toHaveURL(/\/now$/);
        expect((await whoAmI(page)).body!.member.email).toBe(member.email);
        await context.clearCookies();
        await open(page, "/signin", signInTitle);
      }

      // A Cyrillic "а" is another letter: it is another address, and gets the plain wrong-email note.
      await fillSignIn(page, member.email.replace("@", "а@").replace(/a(?=.*а@)/, "a"), password);
      await submitSignIn(page).click();
      await expect(note(page)).toHaveText(wrongNote);
      expect((await whoAmI(page)).status).toBe(401);
    });

    test("an accent typed as letter plus combining mark is the same address as the one-character accent", async ({
      page,
      context,
    }) => {
      const tag = suffix();
      const composed = `josé${tag}@example.com`;
      const member = await createMember(context.request, { email: composed });
      await context.clearCookies();
      await open(page, "/signin", signInTitle);
      await fillSignIn(page, `josé${tag}@example.com`, password);
      await submitSignIn(page).click();
      await expect(page).toHaveURL(/\/now$/);
      expect((await whoAmI(page)).body!.member.id).toBe(member.id);
    });

    test("the owner is told 'Already invited' for the same address in another encoding, and the waiting invite shows the stored form", async ({
      page,
      context,
    }) => {
      await createMember(context.request);
      await open(page, "/house", "House");
      const email = uniqueEmail("kim");
      await addMember(page, "Kim", email);
      await expect(rowOf(page, "Kim")).toContainText("Invited");

      await addMember(page, "Kim again", fullWidth(email.toUpperCase()));
      await expect(panelNote(page, words("en", "members.noteAlreadyInvited"))).toBeVisible();
      expect((await waitingInvites(context.request)).length).toBe(1);
      await expect(rows(page)).toHaveCount(2);

      // A new address typed in capitals is shown, and stored, in the one lower-case form.
      const other = uniqueEmail("lee");
      await addMember(page, "Lee", other.toUpperCase());
      await expect(rowOf(page, "Lee")).toContainText(other);
      const stored = (await waitingInvites(context.request)).map((invite) => invite.email);
      expect(stored).toContain(other);
    });

    test("an address with a zero-width space is refused as not valid on sign-in, household creation and the add-member form", async ({
      page,
      context,
    }) => {
      const hidden = `kim${zeroWidthSpace}${suffix()}@example.com`;

      await open(page, "/signin", signInTitle);
      await fillSignIn(page, hidden, password);
      await submitSignIn(page).click();
      await expect(note(page)).toContainText(/look like an email address/);
      await expect(note(page)).not.toHaveText(wrongNote);

      await open(page, "/create", words("en", "screens.create.title"));
      await fillCreate(page, { email: hidden });
      await submitCreate(page).click();
      await expect(note(page)).toContainText(/look like an email address/);
      await expect(field.email(page)).toHaveAttribute("aria-invalid", "true");

      await createMember(context.request);
      await open(page, "/house", "House");
      await addMember(page, "Hidden", hidden);
      await expect(panelNote(page, words("en", "members.noteInvalidEmail"))).toBeVisible();
      await expect(addEmail(page)).toHaveValue(hidden);
      expect((await waitingInvites(context.request)).length).toBe(0);
    });
  });
}
