import type { Page, WebSocketRoute } from "@playwright/test";
import {
  chooseLanguageAndSave,
  createMember,
  expect,
  fillSignIn,
  newBrowserContext,
  open,
  pressLanguage,
  submitSignIn,
  test,
  whoAmI,
  words,
  type Member,
} from "./support";

const phone = { width: 375, height: 812 };
const computer = { width: 1280, height: 800 };
const signInTitle = words("en", "screens.signIn.welcome");
const liveEndpoint = "**/api/v1/live";
const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name, exact: true });
const language = (page: Page, code: string) => expect(page.locator("html")).toHaveAttribute("lang", code);
const documentTime = (page: Page) => page.evaluate(() => performance.timeOrigin);

function observeFrames(page: Page) {
  const received: { type: string }[] = [];
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname !== "/api/v1/live") return;
    socket.on("framereceived", ({ payload }) => received.push(JSON.parse(payload.toString())));
  });
  return {
    types: () => received.map(({ type }) => type),
    waitFor: (type: string) => expect.poll(() => received.map((frame) => frame.type)).toContain(type),
  };
}

async function signIn(page: Page, member: Member) {
  await fillSignIn(page, member.email, member.password);
  await submitSignIn(page).click();
  await expect(page).toHaveURL(/\/now$/);
  await expect(heading(page, "Now")).toBeVisible();
}

for (const viewport of [phone, computer]) {
  test.describe(`live updates at ${viewport.width}px`, () => {
    test.use({ viewport });

    test("signing out sends another tab to sign-in; it returns to its route, the signing-out tab starts at Now", async ({
      page,
      context,
    }) => {
      const member = await createMember(context.request);
      const peer = await context.newPage();
      const live = observeFrames(peer);
      await open(page, "/house", "House");
      await open(peer, "/upcoming", "Upcoming");
      await live.waitFor("hello");
      const originalDocument = await documentTime(peer);
      const signOutArea = viewport.width === phone.width ? "main" : "banner";
      await page.getByRole(signOutArea).getByRole("button", { name: "Sign out", exact: true }).click();

      await live.waitFor("session.ended");
      await expect(heading(peer, signInTitle)).toBeVisible();
      expect(await documentTime(peer)).toBe(originalDocument);
      await fillSignIn(peer, member.email, member.password);
      await submitSignIn(peer).click();
      await expect.poll(() => live.types().filter((type) => type === "hello")).toHaveLength(2);
      expect((await whoAmI(peer)).body?.member.email).toBe(member.email);
      await expect(peer).toHaveURL(/\/upcoming$/);
      await expect(heading(peer, "Upcoming")).toBeVisible();

      // The window where "Sign out" was pressed starts afresh.
      await expect(heading(page, signInTitle)).toBeVisible();
      await fillSignIn(page, member.email, member.password);
      await submitSignIn(page).click();
      await expect(page).toHaveURL(/\/now$/);
      await expect(heading(page, "Now")).toBeVisible();
      await expect(peer).toHaveURL(/\/upcoming$/);
    });

    test("language follows both devices and sessions and frames stay within their audience", async ({
      page,
      context,
      browser,
      baseURL,
    }) => {
      const member = await createMember(context.request);
      const otherDevice = await newBrowserContext(browser, { viewport, baseURL });
      const otherHouse = await newBrowserContext(browser, { viewport, baseURL });
      try {
        const peer = await otherDevice.newPage();
        const outsider = await otherHouse.newPage();
        const peerFrames = observeFrames(peer);
        const outsiderFrames = observeFrames(outsider);
        await createMember(otherHouse.request, { name: "Another household" });
        await open(outsider, "/house", "House");
        await open(peer, "/signin", signInTitle);
        await signIn(peer, member);
        await peer.getByRole("link", { name: "House", exact: true }).click();
        await open(page, "/house", "House");
        await peerFrames.waitFor("hello");
        await outsiderFrames.waitFor("hello");
        const originalDocument = await documentTime(peer);

        await chooseLanguageAndSave(page, "Français");
        await expect(heading(peer, words("fr", "screens.house.title"))).toBeVisible();
        await peerFrames.waitFor("me.updated");
        await chooseLanguageAndSave(peer, "English");
        await language(page, "en");

        for (const choice of ["Français", "English", "Español"]) await pressLanguage(page, choice);
        await language(page, "es");
        await expect(heading(peer, words("es", "screens.house.title"))).toBeVisible();
        await chooseLanguageAndSave(peer, "English");
        await language(page, "en");
        const signOutArea = viewport.width === phone.width ? "main" : "banner";
        await page.getByRole(signOutArea).getByRole("button", { name: "Sign out", exact: true }).click();
        await expect(heading(page, signInTitle)).toBeVisible();

        await expect(heading(peer, "House")).toBeVisible();
        expect(await documentTime(peer)).toBe(originalDocument);
        expect((await whoAmI(peer)).status).toBe(200);
        // The other device's sign-in and sign-out also change this member's list of devices: that frame reaches the
        // member's own windows, whenever it arrives, and no other kind does.
        const seen = [...new Set(peerFrames.types())];
        expect(seen).toEqual(expect.arrayContaining(["hello", "me.updated"]));
        expect(seen.filter((type) => !["hello", "me.updated", "devices.changed"].includes(type))).toEqual([]);
        await language(outsider, "en");
        await expect(outsider.getByRole("main")).toContainText("Signed in as Another household");
        expect(outsiderFrames.types()).toEqual(["hello"]);
      } finally {
        await otherDevice.close();
        await otherHouse.close();
      }
    });
  });
}

test("a disconnected window catches up quietly when the real live connection returns", async ({
  page,
  context,
  browser,
  baseURL,
}) => {
  const member = await createMember(context.request);
  const other = await newBrowserContext(browser, { baseURL });
  try {
    const peer = await other.newPage();
    let connected: { client: WebSocketRoute; server: WebSocketRoute } | undefined;
    let reconnect: WebSocketRoute | undefined;
    let disconnected = false;
    let greetings = 0;
    const connect = (client: WebSocketRoute) => {
      const server = client.connectToServer();
      connected = { client, server };
      server.onMessage((frame) => {
        if (JSON.parse(frame.toString()).type === "hello") greetings++;
        client.send(frame);
      });
    };
    await peer.routeWebSocket(liveEndpoint, (client) => {
      // Hold the next handshake until the other device has saved its change.
      if (disconnected) reconnect = client;
      else connect(client);
    });
    await open(peer, "/signin", signInTitle);
    await signIn(peer, member);
    await peer.getByRole("link", { name: "House", exact: true }).click();
    await expect(heading(peer, "House")).toBeVisible();
    await expect.poll(() => greetings).toBe(1);
    await open(page, "/house", "House");
    const originalDocument = await documentTime(peer);
    const beforeDrop = await peer.locator("body").innerText();

    disconnected = true;
    await Promise.all([connected!.client.close(), connected!.server.close()]);
    await expect.poll(() => reconnect !== undefined).toBe(true);
    await expect(peer.locator("body")).toHaveText(beforeDrop, { useInnerText: true });
    await chooseLanguageAndSave(page, "Español");
    await language(peer, "en");

    disconnected = false;
    connect(reconnect!);
    await expect.poll(() => greetings).toBe(2);
    await expect(heading(peer, words("es", "screens.house.title"))).toBeVisible();
    expect(await documentTime(peer)).toBe(originalDocument);
    expect((await whoAmI(peer)).status).toBe(200);
  } finally {
    await other.close();
  }
});
