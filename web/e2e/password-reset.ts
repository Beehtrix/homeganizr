import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "@playwright/test";
import { expect, words } from "./support";
import { inScratchDatabase } from "./tasks";

type Recipient = { Address: string };
type Summary = { ID: string; To: Recipient[] };
type Message = { To: Recipient[]; Subject: string; Text: string; HTML: string };

const mailpit = () => `http://localhost:${process.env.MAILPIT_WEB_PORT ?? 8025}`;

/** Every message Mailpit holds for exactly this recipient. The inbox is shared with other tests and work in this checkout. */
async function messagesFor(recipient: string): Promise<Summary[]> {
  const search = new URL("/api/v1/search", mailpit());
  search.searchParams.set("query", `to:${recipient}`);
  const result = await fetch(search, { signal: AbortSignal.timeout(2_000) });
  if (!result.ok) throw new Error(`Mailpit search failed (${result.status})`);
  const { messages } = (await result.json()) as { messages: Summary[] };
  return messages.filter((message) => message.To.some(({ Address }) => Address === recipient));
}

/** How many messages (of any kind) have reached this address. */
export async function mailCount(recipient: string): Promise<number> {
  return (await messagesFor(recipient)).length;
}

export type ResetMail = { id: string; subject: string; text: string; html: string; link: URL; token: string };

/**
 * Waits for a password-reset email to this address that is not one of `known` (ids already seen), and checks what every
 * such email must hold: one link, the same in the text and the HTML, on the app's public origin, at /reset-password,
 * with the token only in the fragment.
 */
export async function waitForResetMail(recipient: string, known: string[] = []): Promise<ResetMail> {
  const origin = `http://localhost:${process.env.E2E_PORT ?? 5199}`;
  const deadline = Date.now() + 15_000;
  do {
    // the inbox also holds the confirmation mail the member signed up with: only a message whose link is the reset page counts
    for (const summary of (await messagesFor(recipient)).filter((message) => !known.includes(message.ID))) {
      const detail = await fetch(new URL(`/api/v1/message/${encodeURIComponent(summary.ID)}`, mailpit()), {
        signal: AbortSignal.timeout(2_000),
      });
      if (!detail.ok) throw new Error(`Mailpit message read failed (${detail.status})`);
      const message = (await detail.json()) as Message;
      const hrefs = [...message.HTML.matchAll(/<a\s[^>]*href="([^"]+)"/gi)].map((match) => match[1]);
      if (!hrefs.some((href) => href.includes("/reset-password"))) continue;
      if (hrefs.length !== 1) throw new Error(`The reset email needs exactly one link, found ${hrefs.length}`);
      if (!message.Text.includes(hrefs[0])) throw new Error("The reset email needs the same link in text and HTML");
      const link = new URL(hrefs[0]);
      const token = /^#token=([A-Za-z0-9_-]{43})$/.exec(link.hash)?.[1];
      if (
        link.origin !== origin ||
        link.pathname !== "/reset-password" ||
        link.search ||
        link.username ||
        link.password ||
        !token
      ) {
        throw new Error(
          "The reset email needs a link to /reset-password on the app's public origin, with the token in the fragment",
        );
      }
      return { id: summary.ID, subject: message.Subject, text: message.Text, html: message.HTML, link, token };
    }
    await sleep(200);
  } while (Date.now() < deadline);
  throw new Error("No new password reset email arrived in Mailpit");
}

/** How many reset links the database holds for a member: the one fact a spec cannot read through the app. */
export function resetLinksOf(memberId: string): number {
  if (!/^[0-9a-f-]{36}$/.test(memberId)) throw new Error("not a member id");
  const out = inScratchDatabase(() => `SELECT count(*) FROM password_resets WHERE member_id = '${memberId}';`);
  return Number(/\d+/.exec(out)?.[0]);
}

/** Whether the database still holds the link with this token: it stores only the token's SHA-256, so the row is found by that. */
export function resetLinkStored(token: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("not a reset token");
  const hash = createHash("sha256").update(Buffer.from(token, "base64url")).digest("hex");
  const out = inScratchDatabase(
    () => `SELECT count(*) FROM password_resets WHERE token_hash = decode('${hash}', 'hex');`,
  );
  return Number(/\d+/.exec(out)?.[0]) === 1;
}

/** The page's address and history as a person could copy them: nothing of the link's token in them. */
export async function expectNoTokenKept(page: Page, token: string) {
  expect(
    await page
      .evaluate(() => ({
        href: location.href,
        state: JSON.stringify(history.state),
        local: JSON.stringify({ ...localStorage }),
        session: JSON.stringify({ ...sessionStorage }),
        referrer: document.referrer,
      }))
      .then((seen) => Object.values(seen).some((value) => value.includes(token))),
  ).toBe(false);
  expect(JSON.stringify(await page.context().cookies()).includes(token)).toBe(false);
}

/** Opens the link as the email's button does and waits for the new-password screen. */
export async function openResetLink(page: Page, link: URL, language: "en" | "fr" | "es" = "en") {
  await page.goto(link.href);
  await expect(page.getByRole("heading", { level: 1, name: words(language, "screens.reset.title") })).toBeVisible();
}
