import type { Page } from "@playwright/test";
import { expect, signedIn as test, whoAmI } from "./support";

type Held = { text: string; version: number; language: string };

/**
 * The page's live socket, held by the test: every message of the server reaches the page at once, except `me.updated`,
 * which waits in a queue until the test sends it.
 */
async function holdMeUpdates(page: Page) {
  const held: Held[] = [];
  let toPage: (text: string) => void = () => {};
  await page.routeWebSocket("**/api/v1/live", (client) => {
    const server = client.connectToServer();
    toPage = (text) => client.send(text);
    server.onMessage((frame) => {
      const text = frame.toString();
      const message = JSON.parse(text) as { type: string; me: { version: number; member: { language: string } } };
      if (message.type !== "me.updated") return client.send(text);
      held.push({ text, version: message.me.version, language: message.me.member.language });
    });
  });
  return { held, send: (message: Held) => toPage(message.text), sendRaw: (text: string) => toPage(text) };
}

/**
 * Sends a message and proves the page has dealt with it: a later message in the same socket, whose effect can be seen.
 * `tasks.changed` makes the Now screen read its list again. The page is idle first, so that a read the earlier message
 * caused (a new language makes the page read its data again) cannot be taken for the read this one causes; the read
 * waited for is one that starts after the messages are sent.
 */
async function sendAndSettle(
  page: Page,
  live: { send: (message: Held) => void; sendRaw: (text: string) => void },
  message: Held,
) {
  await page.waitForLoadState("networkidle");
  const read = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/v1/now");
  live.send(message);
  live.sendRaw(JSON.stringify({ type: "tasks.changed" }));
  await read;
}

const language = (page: Page, code: string) => expect(page.locator("html")).toHaveAttribute("lang", code);

/** Two saves of the member's language from another device: the page holds back what the server says about them. */
async function twoChanges(page: Page, request: Page["request"]) {
  const live = await holdMeUpdates(page);
  await page.goto("/now");
  await expect(page.getByRole("heading", { level: 1, name: "Now" })).toBeVisible();
  await language(page, "en");
  for (const code of ["fr", "es"]) {
    const saved = await request.patch("/api/v1/me", { data: { language: code } });
    expect(saved.status()).toBe(200);
  }
  await expect.poll(() => live.held.length).toBe(2);
  const [older, newer] = live.held;
  expect(newer.version).toBeGreaterThan(older.version);
  expect([older.language, newer.language]).toEqual(["fr", "es"]);
  return { live, older, newer };
}

test.describe("live messages in order", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test("an older me.updated that arrives after a newer one does not replace it", async ({ page, context }) => {
    const { live, older, newer } = await twoChanges(page, context.request);

    live.send(newer);
    await language(page, "es");
    await sendAndSettle(page, live, older);
    await language(page, "es");
    // A later read says the same: the account holds the newer state.
    expect((await whoAmI(page)).body?.member.language).toBe("es");
  });
});
