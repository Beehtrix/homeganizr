import { randomInt } from "node:crypto";
import {
  request as playwrightRequest,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { expect, fillSignIn, newBrowserContext, open, submitSignIn, words } from "./support";
import { inScratchDatabase } from "./tasks";

/** Helpers for the specs about remembered devices: the Devices panel of House, other browsers, and pausing an email. */

export const houseTitle = words("en", "screens.house.title");
export const signInTitle = words("en", "screens.signIn.welcome");
export const wrongNote = "That email and password don't go together. Check them and try again.";
export const waitNote = "Too many tries. Wait a little and try again.";

/** What browsers say about themselves: the app reads a browser and a system out of it, in words. */
export const firefoxOnMac = {
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:128.0) Gecko/20100101 Firefox/128.0",
  name: "Firefox on Mac",
};
export const safariOnIos = {
  userAgent:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  name: "Safari on iOS",
};
export const edgeOnWindows = {
  userAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0",
  name: "Edge on Windows",
};

/** The House screen's "Devices" panel, its lines and its keys. */
export function devicesPanel(page: Page) {
  const root = page.getByRole("region", { name: words("en", "devices.title"), exact: true });
  const lines = root.getByRole("listitem");
  return {
    root,
    lines,
    /** The line that starts with this name, such as "Firefox on Mac" ("Chrome on Mac" is this browser's own, whatever the machine). */
    line: (name: string) => lines.filter({ hasText: name }),
    removeKeys: root.getByRole("button", { name: /^Remove /, exact: false }),
    thisDevice: lines.filter({ hasText: words("en", "devices.thisDevice") }),
    dialog: page.getByRole("dialog"),
  };
}

export const signedInTag = words("en", "devices.signedIn");
export const notSignedInTag = words("en", "devices.notSignedIn");
export const lastUsedPattern = /Last used\s+\d{1,2}\s+\p{L}+/u;

export type ApiDevice = {
  id: string;
  browser: string;
  system: string;
  current: boolean;
  signed_in: boolean;
  last_used_at: string;
};

export async function devicesOf(request: APIRequestContext): Promise<ApiDevice[]> {
  const response = await request.get("/api/v1/devices");
  expect(response.status()).toBe(200);
  return (await response.json()) as ApiDevice[];
}

/** Opens House as a signed-in browser and waits for its Devices panel to hold the lines it expects. */
export async function openHouse(page: Page, lines: number) {
  await open(page, "/house", houseTitle);
  await expect(devicesPanel(page).lines).toHaveCount(lines);
}

/** Opens the sign-in screen in a browser of its own (a new device), signs in and waits for Now. */
export async function signInOnNewBrowser(
  browser: Browser,
  email: string,
  pass: string,
  options: { userAgent?: string; viewport?: { width: number; height: number } } = {},
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await newBrowserContext(browser, options);
  const page = await context.newPage();
  await open(page, "/signin", signInTitle);
  await fillSignIn(page, email, pass);
  await submitSignIn(page).click();
  await expect(page).toHaveURL(/\/now$/);
  return { context, page };
}

/** "Sign out" at the foot of House. The browser stays remembered. */
export async function signOutFromHouse(page: Page) {
  await open(page, "/house", houseTitle);
  await page.getByRole("main").getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();
}

/**
 * Pauses an email for every browser that was never used with it: wrong passwords from many network addresses, each
 * address once, until the server answers with the wait. It goes through the API with no cookies, so none of these tries
 * comes from a browser the member has used.
 */
export async function pauseEmail(baseURL: string, email: string) {
  const anonymous = await playwrightRequest.newContext({ baseURL });
  try {
    let paused = false;
    for (let sent = 0; sent < 120 && !paused; sent += 10) {
      const answers = await Promise.all(
        Array.from({ length: 10 }, () =>
          anonymous.post("/api/v1/session", {
            data: { email, password: "not the password" },
            headers: { "X-Forwarded-For": `10.${randomInt(0, 256)}.${randomInt(0, 256)}.${randomInt(1, 255)}` },
          }),
        ),
      );
      for (const answer of answers) {
        expect([401, 429]).toContain(answer.status());
        if (answer.status() === 429) paused = true;
      }
    }
    expect(paused, "the email is paused for new browsers").toBe(true);
  } finally {
    await anonymous.dispose();
  }
}

/**
 * Makes a device look as if it was last used some days ago, in the run's scratch database, as time would. The change is
 * made inside the member's household, as the app makes it: a statement outside one may only change a device's try count.
 */
export async function backdateDevice(request: APIRequestContext, deviceId: string, days: number) {
  if (!/^[0-9a-f-]{36}$/.test(deviceId)) throw new Error("not a device id");
  if (!Number.isInteger(days) || days < 0 || days > 60) throw new Error("not a number of days");
  const me = await request.get("/api/v1/me");
  expect(me.status()).toBe(200);
  const household = ((await me.json()) as { household: { id: string } }).household.id;
  if (!/^[0-9a-f-]{36}$/.test(household)) throw new Error("not a household id");
  inScratchDatabase(
    (database) => `BEGIN;
SELECT set_config('app.household_id', '${household}', true);
DO $$
DECLARE changed integer;
BEGIN
  IF current_database() <> '${database}' THEN RAISE EXCEPTION 'wrong database %', current_database(); END IF;
  UPDATE devices SET last_used_at = now() - interval '${days} days'
    WHERE id = '${deviceId}' AND household_id = '${household}' AND removed_at IS NULL;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN RAISE EXCEPTION 'expected one device, changed %', changed; END IF;
END $$;
COMMIT;
`,
  );
}
