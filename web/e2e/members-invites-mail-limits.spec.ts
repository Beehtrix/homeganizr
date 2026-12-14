import type { Page, Route } from "@playwright/test";
import { createMember, expect, newBrowserContext, test, uniqueEmail, words } from "./support";
import {
  addEmail,
  addName,
  addMember,
  addPassword,
  invite,
  panel,
  panelNote,
  resendKey,
  rowOf,
  waitingInvites,
} from "./invites";

/**
 * The two notes about the invite mail limits (a day for the household, an hour for the whole deployment). The limits
 * cannot be reached in real time: the household limits of the server of this run stay at their defaults, and its
 * deployment limit is raised for the run, so the server's refusal is played by answering the two requests in the
 * browser. What the real server does with its limits is covered by its own tests.
 */

const phone = { width: 375, height: 812 };
const computer = { width: 1280, height: 800 };
const day = words("en", "members.noteDayLimit");
const paused = words("en", "members.noteMailPaused");
const wait = words("en", "members.noteWait");

const refuse = (code: string) => (route: Route) =>
  route.fulfill({
    status: 429,
    contentType: "application/json",
    headers: { "Retry-After": "3600" },
    body: JSON.stringify({ code, message: "" }),
  });

/** Answers 429 with the code to the next requests that add an invite, and to those that send one again. */
async function refuseInvites(page: Page, code: string) {
  await page.route("**/api/v1/invites", (route) =>
    route.request().method() === "POST" ? refuse(code)(route) : route.fallback(),
  );
  await page.route("**/api/v1/invites/*/resend", refuse(code));
}

async function clearRefusals(page: Page) {
  await page.unroute("**/api/v1/invites");
  await page.unroute("**/api/v1/invites/*/resend");
}

const noteText = async (page: Page) =>
  (await panel(page).getByRole("status").allTextContents()).join(" ").replace(/\s+/g, " ").trim();

for (const viewport of [phone, computer]) {
  test.describe(`invite mail limits at ${viewport.width}px`, () => {
    test.use({ viewport });

    for (const [name, code, text] of [
      ["the household's day", "invite_daily_limit", day],
      ["the deployment's hour", "invite_mail_paused", paused],
    ] as const) {
      test(`${name}: the note shows at the form and under the list, and nothing changes`, async ({
        page,
        context,
        browser,
      }) => {
        await createMember(context.request, { name: "Olive" });
        const elsewhere = await newBrowserContext(browser);
        const stranger = await createMember(elsewhere.request, { name: "Stranger" });
        const kept = uniqueEmail("kept");
        await invite(context.request, "Kept", kept);
        await page.goto("/house");
        await expect(rowOf(page, "Kept")).toContainText("Invited");
        const [before] = await waitingInvites(context.request);
        await refuseInvites(page, code);

        // At the form: the note, no new row, the name and the email keep what was typed.
        const email = uniqueEmail("new");
        await addMember(page, "Newcomer", email);
        await expect(panelNote(page, text)).toBeVisible();
        expect(await noteText(page)).toBe(text);
        await expect(rowOf(page, "Newcomer")).toHaveCount(0);
        await expect(addName(page)).toHaveValue("Newcomer");
        await expect(addEmail(page)).toHaveValue(email);
        expect((await waitingInvites(context.request)).map(({ id }) => id)).toEqual([before.id]);

        // The same note for an address that already has an account: it says nothing about the address.
        await addEmail(page).fill(stranger.email);
        await addPassword(page).fill("correct horse battery");
        await panel(page)
          .getByRole("button", { name: words("en", "members.addKey"), exact: true })
          .click();
        await expect(panelNote(page, text)).toBeVisible();
        expect(await noteText(page)).toBe(text);

        // Under the list, after Send again: the same words, the invite as it was. The note at the form stays, so the
        // words show twice: once under the list (first in the panel) and once at the email field.
        await resendKey(page, "Kept").click();
        await expect(panelNote(page, text)).toHaveCount(2);
        expect(await noteText(page)).toBe(`${text} ${text}`);
        await expect(rowOf(page, "Kept")).toContainText("Invited");
        expect(await waitingInvites(context.request)).toEqual([before]);

        // The words carry no number, no name and no remaining time.
        expect(text).not.toMatch(/\d/);
        expect(text).not.toContain("Kept");
        expect(text).not.toContain("Olive");

        // The layout: the panel and the page fit the screen, and the note lies inside the panel.
        expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(
          0,
        );
        const box = (await panel(page).boundingBox())!;
        const noteBox = (await panelNote(page, text).first().boundingBox())!;
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
        expect(noteBox.x).toBeGreaterThanOrEqual(box.x);
        expect(noteBox.x + noteBox.width).toBeLessThanOrEqual(box.x + box.width + 1);

        // The note under the list goes with the next press: with the refusals removed, Send again is the real server's
        // answer (the invite was sent a moment ago, so it is the wait note of a mailbox written to within a minute or
        // the success note; either way not the limit note under the list).
        await clearRefusals(page);
        await resendKey(page, "Kept").click();
        await expect(panelNote(page, text)).toHaveCount(1);
        await elsewhere.close();
      });
    }

    test("a code the app does not know shows the plain wait note", async ({ page, context }) => {
      await createMember(context.request, { name: "Olive" });
      await invite(context.request, "Kept", uniqueEmail("kept"));
      await page.goto("/house");
      await expect(rowOf(page, "Kept")).toContainText("Invited");
      await refuseInvites(page, "a_limit_from_the_future");

      await addMember(page, "Newcomer", uniqueEmail("new"));
      await expect(panelNote(page, wait)).toBeVisible();
      await expect(rowOf(page, "Newcomer")).toHaveCount(0);

      await resendKey(page, "Kept").click();
      await expect(panelNote(page, wait)).toHaveCount(2);
      expect(await noteText(page)).toBe(`${wait} ${wait}`);
    });
  });
}

for (const language of ["fr", "es"] as const) {
  test(`the notes are in ${language}, at the form and under the list`, async ({ page, context }) => {
    await page.setViewportSize(phone);
    await createMember(context.request, { name: "Olive", language });
    await invite(context.request, "Kept", uniqueEmail("kept"));
    await page.goto("/house");
    await expect(panel(page, language).getByRole("listitem").filter({ hasText: "Kept" })).toBeVisible();
    for (const [code, key] of [
      ["invite_daily_limit", "members.noteDayLimit"],
      ["invite_mail_paused", "members.noteMailPaused"],
    ] as const) {
      await refuseInvites(page, code);
      const text = words(language, key);
      expect(text).not.toBe(words("en", key));
      await panel(page, language).getByLabel(words(language, "members.nameLabel"), { exact: true }).fill("Newcomer");
      await panel(page, language)
        .getByLabel(words(language, "members.emailLabel"), { exact: true })
        .fill(uniqueEmail("new"));
      await addPassword(page, language).fill("correct horse battery");
      await panel(page, language)
        .getByRole("button", { name: words(language, "members.addKey"), exact: true })
        .click();
      // Each note in its own place: the form's note stays when the one under the list appears.
      const atForm = panel(page, language).locator("form").getByRole("status").filter({ hasText: text });
      const underList = panel(page, language)
        .locator('[role="status"]:not(form [role="status"])')
        .filter({ hasText: text });
      await expect(atForm).toBeVisible();
      await expect(underList).toHaveCount(0);
      await panel(page, language)
        .getByRole("button", { name: new RegExp(words(language, "members.resendKey")) })
        .first()
        .click();
      await expect(underList).toBeVisible();
      await expect(atForm).toBeVisible();
      await clearRefusals(page);
    }
  });
}
