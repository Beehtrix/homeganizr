import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { APIRequestContext, Page } from "@playwright/test";
import { confirmationToken } from "./mailpit";
import {
  confirmationEndpoint,
  expect,
  field,
  fillSignIn,
  note,
  password,
  signupEndpoint,
  submitSignIn,
  words,
  type Member,
} from "./support";

/** Helpers for the specs about members and invites: the invite mail, and the Members panel as a person uses it. */

type Recipient = { Address: string };
type Summary = { ID: string; To: Recipient[]; Subject: string };
type Detail = { ID: string; From: Recipient; To: Recipient[]; Subject: string; Text: string; HTML: string };

export type InviteMail = { id: string; from: string; subject: string; text: string; html: string; link: URL | null };

const mailpit = () => `http://localhost:${process.env.MAILPIT_WEB_PORT ?? 8025}`;

async function summariesTo(recipient: string): Promise<Summary[]> {
  const search = new URL("/api/v1/search", mailpit());
  search.searchParams.set("query", `to:${recipient}`);
  const result = await fetch(search, { signal: AbortSignal.timeout(2_000) });
  if (!result.ok) throw new Error(`Mailpit search failed (${result.status})`);
  const { messages } = (await result.json()) as { messages: Summary[] };
  return messages.filter((message) => message.To.some(({ Address }) => Address === recipient));
}

/** The ids of every message the address has now, so that a spec can tell the mail a step sends from earlier ones. */
export async function mailIds(recipient: string): Promise<string[]> {
  return (await summariesTo(recipient)).map(({ ID }) => ID);
}

/** The first message to the address that is not in `seen`, with its one link (if it has one). Waits up to 10 seconds. */
export async function waitForInviteMail(recipient: string, seen: string[] = []): Promise<InviteMail> {
  const deadline = Date.now() + 10_000;
  do {
    const summary = (await summariesTo(recipient)).find(({ ID }) => !seen.includes(ID));
    if (summary) {
      const response = await fetch(new URL(`/api/v1/message/${encodeURIComponent(summary.ID)}`, mailpit()), {
        signal: AbortSignal.timeout(2_000),
      });
      if (!response.ok) throw new Error(`Mailpit message read failed (${response.status})`);
      const detail = (await response.json()) as Detail;
      const links = [...detail.HTML.matchAll(/<a\s[^>]*href="([^"]+)"/gi)].map((match) => match[1]);
      expect(links.length, "an invite mail carries at most one link").toBeLessThanOrEqual(1);
      if (links[0]) expect(detail.Text, "the same link in the text part").toContain(links[0]);
      return {
        id: summary.ID,
        from: detail.From.Address,
        subject: detail.Subject,
        text: detail.Text,
        html: detail.HTML,
        link: links[0] ? new URL(links[0]) : null,
      };
    }
    await sleep(200);
  } while (Date.now() < deadline);
  throw new Error(`No new mail for ${recipient} arrived in Mailpit`);
}

/** That no new message reaches the address for a moment. Mail is sent in the background, so the wait is short but real. */
export async function expectNoNewMail(recipient: string, seen: string[], milliseconds = 1_500) {
  await sleep(milliseconds);
  expect((await mailIds(recipient)).filter((id) => !seen.includes(id))).toEqual([]);
}

/** What a person reads in an HTML mail: no markup, no styles, the entities decoded. */
export function visibleText(html: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
      if (code[0] === "#")
        return String.fromCodePoint(
          code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10),
        );
      return entities[code.toLowerCase()] ?? whole;
    })
    .replace(/\s+/g, " ")
    .trim();
}

/** The parts of a mail a person reads, the link itself left out (its token is random and may spell anything). */
export function readable(mail: InviteMail): { subject: string; text: string; html: string } {
  const withoutLink = (part: string) =>
    (mail.link ? part.split(mail.link.href).join(" ") : part).replace(/\s+/g, " ").trim();
  return { subject: mail.subject, text: withoutLink(mail.text), html: withoutLink(visibleText(mail.html)) };
}

/** The subject the server's catalogue gives the invite mail in a language. */
export function inviteSubject(language: "en" | "fr" | "es"): string {
  const toml = readFileSync(new URL(`../../backend/internal/i18n/locales/${language}.toml`, import.meta.url), "utf8");
  const found = /\["mail\.invite\.subject"\]\n(?:description = .*\n)?other = "((?:[^"\\]|\\.)*)"/.exec(toml);
  if (!found) throw new Error(`no invite subject for ${language}`);
  return JSON.parse(`"${found[1]}"`) as string;
}

export type ApiInvite = { id: string; name: string; email: string; expires_at: string };
export type ApiMember = { id: string; name: string; colour: string };

/**
 * Invites a person, as the signed-in owner of the context. The owner's own password is asked again (every spec member has
 * `password`). Wrong tries and sends together are counted on the device: when the device is made to wait (two requests at
 * once from one browser), it waits as long as it is told and tries again.
 */
export async function invite(
  request: APIRequestContext,
  name: string,
  email: string,
  headers: Record<string, string> = {},
  ownerPassword: string = password,
) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await request.post("/api/v1/invites", { data: { name, email, password: ownerPassword }, headers });
    if (response.status() === 429 && ((await response.json()) as { code?: string }).code === "too_many_attempts") {
      await sleep(Math.min(3_000, Number(response.headers()["retry-after"] ?? 1) * 1_000));
      continue;
    }
    expect(response.status(), await response.text()).toBe(201);
    return (await response.json()) as ApiInvite;
  }
  throw new Error("the device kept being asked to wait");
}

export async function waitingInvites(request: APIRequestContext) {
  const response = await request.get("/api/v1/invites");
  expect(response.status()).toBe(200);
  return (await response.json()) as ApiInvite[];
}

export async function householdMembers(request: APIRequestContext) {
  const response = await request.get("/api/v1/members");
  expect(response.status()).toBe(200);
  return (await response.json()) as ApiMember[];
}

/** The Members panel of the House screen, as a person sees it. */
export const panel = (page: Page, language: "en" | "fr" | "es" = "en") =>
  page.getByRole("region", { name: words(language, "members.title"), exact: true });
/** Every row of the list: the members, then the waiting invites. */
export const rows = (page: Page, language: "en" | "fr" | "es" = "en") => panel(page, language).getByRole("listitem");
export const rowOf = (page: Page, name: string) => rows(page).filter({ has: page.getByText(name, { exact: true }) });
export const addName = (page: Page) => panel(page).getByLabel(words("en", "members.nameLabel"), { exact: true });
export const addEmail = (page: Page) => panel(page).getByLabel(words("en", "members.emailLabel"), { exact: true });
export const addPassword = (page: Page, language: "en" | "fr" | "es" = "en") =>
  panel(page, language).getByLabel(words(language, "passwordAgain.label"), { exact: true });
export const addKey = (page: Page) =>
  panel(page).getByRole("button", { name: words("en", "members.addKey"), exact: true });
export const removeKey = (page: Page, name: string) =>
  panel(page).getByRole("button", { name: `Remove ${name}`, exact: true });
export const resendKey = (page: Page, name: string) =>
  panel(page).getByRole("button", { name: `Send again to ${name}`, exact: true });
export const withdrawKey = (page: Page, name: string) =>
  panel(page).getByRole("button", { name: `Withdraw the invite for ${name}`, exact: true });
export const removeDialog = (page: Page) => page.getByRole("dialog");
/** The notes under the fields and under the list (status regions of the panel). */
export const panelNote = (page: Page, text: string | RegExp) =>
  panel(page).getByRole("status").filter({ hasText: text });

export async function addMember(page: Page, name: string, email: string) {
  await addName(page).fill(name);
  await addEmail(page).fill(email);
  await addPassword(page).fill(password);
  await addKey(page).click();
}

/** Opens an invite link in a page: the join screen asks for a password and nothing else. */
export async function openJoin(page: Page, link: URL) {
  await page.goto(link.href);
  await expect(page.getByRole("heading", { level: 1, name: words("en", "screens.join.title") })).toBeVisible();
}

export const unusableHeading = (page: Page) =>
  page.getByRole("heading", { level: 1, name: words("en", "screens.join.unusableTitle") });

/**
 * The one plain screen every link that cannot be used gets: its heading and text, the way out to sign-in, and no
 * password field. (There is no expired-link case in the browser: the app has no test clock, so expiry is covered by
 * the backend tests.)
 */
export async function expectUnusableScreen(page: Page) {
  await expect(unusableHeading(page)).toBeVisible();
  await expect(page.getByText(words("en", "screens.join.unusableIntro"), { exact: true })).toBeVisible();
  const way = page.getByRole("link", { name: words("en", "screens.join.signIn"), exact: true });
  await expect(way).toBeVisible();
  await expect(way).toHaveAttribute("href", "/signin");
  await expect(field.password(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: words("en", "screens.join.submit"), exact: true })).toHaveCount(0);
}

/**
 * Presses Join with a password on the screen an invite link opened. Opening a link only draws the screen; the server
 * answers when the person presses Join, so that is where a link that cannot be used is found out.
 */
export async function pressJoin(page: Page, pass = password) {
  await field.password(page).fill(pass);
  await page.getByRole("button", { name: words("en", "screens.join.submit"), exact: true }).click();
}

/** Opens a link that cannot be used, presses Join, and checks the one plain screen shows. */
export async function expectUnusable(page: Page, link: URL) {
  await openJoin(page, link);
  await pressJoin(page);
  await expectUnusableScreen(page);
  expect((await page.request.get("/api/v1/me")).status()).toBe(401);
}

export async function join(page: Page, link: URL, pass = password) {
  await openJoin(page, link);
  await pressJoin(page, pass);
  await expect(page).toHaveURL(/\/now$/);
  await expect(page.getByRole("heading", { level: 1, name: "Now", exact: true })).toBeVisible();
}

/** The member a joined person is, as the server says. */
export async function signInAs(page: Page, member: Pick<Member, "email" | "password">) {
  await fillSignIn(page, member.email, member.password);
  await submitSignIn(page).click();
}

export { note };

/**
 * Makes a household for an address that was already sent an invite mail. `createMember` takes the first mail the address
 * has, which here is the invite; this one leaves the mails in `seen` alone.
 */
export async function createMemberAfterMail(
  request: APIRequestContext,
  email: string,
  seen: string[],
  name = "Sam",
): Promise<Member> {
  const signup = await request.post(signupEndpoint, { data: { name, email, password, time_zone: "Europe/Paris" } });
  expect(signup.status()).toBe(202);
  const mail = await waitForInviteMail(email, seen);
  const link = mail.link;
  if (!link) throw new Error("The signup email needs a link");
  const token = confirmationToken(link, `http://localhost:${process.env.E2E_PORT ?? 5199}`);
  const response = await request.post(confirmationEndpoint, { data: { token, password } });
  expect(response.status()).toBe(201);
  const me = (await response.json()) as { member: { id: string } };
  return { name, email, password, id: me.member.id };
}
