import { setTimeout as sleep } from "node:timers/promises";
import type { Locator } from "@playwright/test";
import {
  addMemberWindow,
  agentsPanel,
  callTool,
  expireToken,
  holdRequests,
  makeToken,
  press,
  rpc,
  scrubTokens,
  toolNames,
} from "./agents";
import { createMember, expect, open, password, test, words } from "./support";
import { calmTimeZone } from "./tasks";
import { computer, observeLive, phone, settled, writes } from "./tasks";

/**
 * Words that would blame: nothing on this screen speaks of what was missed or left over, nor counts it. ("discarded" is
 * left out on purpose: it is in the plain name of the tool "Undo a completed or discarded task".)
 */
// A failing test leaves a snapshot of the page in test-results/ (error-context.md), which would hold the token that is
// shown once. It is hidden from the page before that snapshot is taken.
test.afterEach(async ({ page }) => {
  await scrubTokens(page);
});

const forbidden = /\b(missed|superseded|overdue|streak)\b/i;

for (const viewport of [phone, computer]) {
  test.describe(`agent access on House at ${viewport.width}px`, () => {
    test.use({ viewport });

    test("the owner switches agent access and single tools; another member's open House follows live and only reads", async ({
      page,
      context,
      browser,
    }) => {
      await createMember(context.request, { name: "Olive" });
      const ben = await addMemberWindow(context, browser, viewport);
      try {
        const bens = observeLive(ben.page);
        await open(ben.page, "/house", "House");
        await bens.connected();
        await open(page, "/house", "House");
        const mine = agentsPanel(page);
        const his = agentsPanel(ben.page);

        // A new household starts with agent access on and every tool allowed. The owner has switches; the member has none.
        await expect(mine.master).toBeChecked();
        await expect(his.master).toHaveCount(0);
        await expect(his.limits.getByRole("switch")).toHaveCount(0);
        await expect(his.onLine).toBeVisible();
        await expect(his.limits).toContainText(words("en", "agents.limits.allAllowed"));
        await expect(his.limits).toContainText(words("en", "agents.limits.ownerOnly"));

        // Off: the owner's screen says so, and the other window follows without a reload.
        await press(mine.master);
        await expect(mine.master).not.toBeChecked();
        await expect(mine.offLine).toBeVisible();
        await expect(his.offLine).toBeVisible();
        await expect(his.onLine).toHaveCount(0);
        // Making a token is still possible while it is off, and the screen says so plainly.
        await expect(his.createKey).toBeVisible();
        await press(mine.master);
        await expect(mine.master).toBeChecked();
        await expect(his.onLine).toBeVisible();
        await expect(his.offLine).toHaveCount(0);

        // One tool off: the owner's list, the member's read-only list and the member's form all follow.
        await mine.chooseLimits.click();
        await expect(mine.tool("delete_task")).toBeChecked();
        await press(mine.tool("delete_task"));
        await expect(mine.tool("delete_task")).not.toBeChecked();
        await expect(his.limits).toContainText(
          words("en", "agents.limits.someOff").replace("{{tools}}", words("en", "agents.tools.delete_task")),
        );
        await his.seeLimits.click();
        const row = his.limits.locator("li").filter({ hasText: words("en", "agents.tools.delete_task") });
        await expect(row.first()).toContainText(words("en", "agents.limits.offTag"));
        await expect(his.limits.getByRole("switch")).toHaveCount(0);
        // The tool the household switched off cannot be chosen when making a token.
        await press(his.access("readWrite"));
        await his.toolsKey.click();
        const locked = his.tool("delete_task");
        await expect(locked).toBeDisabled();
        await expect(his.root).toContainText(words("en", "agents.form.switchedOff"));
        await expect(his.tool("complete_occurrence")).toBeEnabled();

        // The member's own request to change the limits is refused by the server, whatever the screen shows.
        const refused = await ben.page.request.patch("/api/v1/agent-settings", { data: { enabled: false } });
        expect(refused.status()).toBe(403);
        expect((await refused.json()).code).toBe("not_household_owner");

        // Back on: the same facts return.
        await press(mine.tool("delete_task"));
        await expect(mine.tool("delete_task")).toBeChecked();
        await expect(his.limits).toContainText(words("en", "agents.limits.allAllowed"));
        await expect(his.tool("delete_task")).toBeEnabled();
        // nothing here talks about what was missed or left undone
        await expect(page.getByRole("main")).not.toContainText(forbidden);
      } finally {
        await ben.context.close();
      }
    });

    test("a member makes a token, sees it once, lists it, revokes it; nobody else sees it", async ({
      page,
      context,
      browser,
      request,
    }) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await createMember(context.request, { name: "Olive" });
      const ben = await addMemberWindow(context, browser, viewport);
      try {
        await ben.context.grantPermissions(["clipboard-read", "clipboard-write"]);
        const other = await ben.context.newPage(); // the same member's second window
        const otherLive = observeLive(other);
        await open(other, "/house", "House");
        await otherLive.connected();
        await open(ben.page, "/house", "House");
        await open(page, "/house", "House");
        const bens = agentsPanel(ben.page);

        await expect(bens.root).toContainText(words("en", "agents.tokens.empty"));
        // The form starts on read-only and 90 days; the key needs a name.
        await expect(bens.access("read")).toBeChecked();
        await expect(bens.days("days90")).toBeChecked();
        await bens.createKey.click();
        await expect(
          bens.root.getByRole("status").filter({ hasText: words("en", "agents.form.noteNeedsName") }),
        ).toBeVisible();
        await expect(bens.nameField).toBeFocused();

        // Read-only: the tools that change something cannot be chosen.
        await bens.toolsKey.click();
        await expect(bens.tool("create_task")).toBeDisabled();
        await expect(bens.root.getByText(words("en", "agents.form.needsWrite")).first()).toBeVisible();
        await expect(bens.tool("get_now")).toBeEnabled();
        await press(bens.tool("list_rooms")); // leaves one reading tool out
        await expect(bens.root).toContainText(words("en", "agents.form.toolsChosen_other").replace("{{count}}", "7"));
        await bens.nameField.fill("Kitchen assistant");
        await bens.passwordField.fill(ben.member.password);
        await press(bens.days("days30"));

        await bens.createKey.click();
        // Shown once, with the address and a Copy key; the form is replaced by it.
        await expect(bens.tokenField).toBeVisible();
        await expect(bens.createKey).toHaveCount(0);
        const secret = await bens.tokenField.inputValue();
        expect(secret.length).toBeGreaterThan(20);
        await expect(bens.addressField).toHaveValue(`${new URL(ben.page.url()).origin}/mcp`);
        await expect(bens.root).toContainText(words("en", "agents.once.text"));
        await bens.copyKey.click();
        await expect(bens.root.getByText(words("en", "agents.once.copied"), { exact: true })).toBeVisible();
        // compared as a yes or no: a failed comparison must not print the token
        expect(
          (await ben.page.evaluate(() => navigator.clipboard.readText())) === secret,
          "Copy puts the token on the clipboard",
        ).toBe(true);
        // The other window of the same member lists it, but is never given the secret.
        const there = agentsPanel(other);
        await expect(there.row("Kitchen assistant")).toBeVisible();
        await expect(there.tokenField).toHaveCount(0);

        // Done clears it from the screen, for good.
        await bens.doneKey.click();
        await expect(bens.tokenField).toHaveCount(0);
        await expect(bens.addressField).toHaveCount(0);
        await expect(bens.nameField).toBeFocused();
        await ben.page.reload();
        await expect(bens.row("Kitchen assistant")).toBeVisible();
        const values = await ben.page
          .locator("input")
          .evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value));
        expect(values.includes(secret), "the token is not on the screen any more").toBe(false);

        // The list row: name, access, tools, how long it is good for, and that it was not used yet... then used.
        const row = bens.row("Kitchen assistant");
        await expect(row).toContainText(words("en", "agents.tokens.read"));
        await expect(row).toContainText("7 tools");
        await expect(row).toContainText(/Good until /);
        await expect(row).toContainText(words("en", "agents.tokens.notUsed"));

        // The agent can use it: reading tools only (health too), the one left out missing, and nothing that changes. Then the list says it was used.
        const names = await toolNames(request, secret);
        expect(names).toContain("get_now");
        expect(names).not.toContain("list_rooms");
        expect(names).not.toContain("create_task");

        await ben.page.reload();
        await expect(row).toContainText(/Last used /);

        // Another member of the household sees none of it, and cannot reach it by id.
        const olive = agentsPanel(page);
        await expect(olive.root).toContainText(words("en", "agents.tokens.empty"));
        await expect(olive.root.locator("li[data-row^='token:']")).toHaveCount(0);
        const ownTokens = (await (await context.request.get("/api/v1/agent-tokens")).json()) as { id: string }[];
        expect(ownTokens).toEqual([]);
        const bensTokens = (await (await ben.page.request.get("/api/v1/agent-tokens")).json()) as { id: string }[];
        expect((await context.request.delete(`/api/v1/agent-tokens/${bensTokens[0].id}`)).status()).toBe(404);

        // Revoking asks first, naming the token; Keep leaves it, Revoke stops it at once.
        await bens.root.getByRole("button", { name: "Revoke Kitchen assistant", exact: true }).click();
        const dialog = ben.page.getByRole("dialog");
        await expect(dialog).toContainText("Revoke Kitchen assistant?");
        await dialog.getByRole("button", { name: words("en", "agents.tokens.keepKey"), exact: true }).click();
        await expect(dialog).toHaveCount(0);
        expect((await toolNames(request, secret)).length).toBeGreaterThan(1);
        await bens.root.getByRole("button", { name: "Revoke Kitchen assistant", exact: true }).click();
        await dialog.getByRole("button", { name: words("en", "agents.tokens.revokeConfirmKey"), exact: true }).click();
        await expect(dialog).toHaveCount(0);
        await expect(row).toContainText(words("en", "agents.tokens.revoked"));
        await expect(row.getByRole("button")).toHaveCount(0);
        await expect(there.row("Kitchen assistant")).toContainText(words("en", "agents.tokens.revoked"));
        const gone = await rpc(request, secret, "tools/list");
        expect(gone.status).toBe(401);
        await expect(ben.page.getByRole("main")).not.toContainText(forbidden);
      } finally {
        await scrubTokens(...ben.context.pages());
        await ben.context.close();
      }
    });
  });
}

test.describe("agent tokens: the cap", () => {
  test.use({ viewport: computer });
  test("the eleventh active token is refused plainly, and a revoked one makes room", async ({ page, context }) => {
    test.setTimeout(150_000);
    await createMember(context.request, { name: "Olive" });
    for (let index = 0; index < 10; index++)
      await makeToken(context.request, { name: `Agent ${"ABCDEFGHIJ"[index]}`, access: "read" });
    await sleep(13_000); // the write limit (10 a minute, a burst of 5) has been used up making them
    await open(page, "/house", "House");
    const panel = agentsPanel(page);
    await expect(panel.root.locator("li[data-row^='token:']")).toHaveCount(10);
    await panel.nameField.fill("One too many");
    await panel.passwordField.fill(password);
    await panel.createKey.click();
    const note = panel.root.getByRole("status").filter({ hasText: /\S/ });
    await expect(note).toContainText("10 access tokens");
    await expect(panel.tokenField).toHaveCount(0);
    await expect(panel.root.locator("li[data-row^='token:']")).toHaveCount(10);
    // nothing blames: the line says what to do
    await expect(note).toContainText(/Revoke one/);
    await expect(note).not.toContainText(forbidden);

    // revoke one: the eleventh is accepted
    await panel.root.getByRole("button", { name: "Revoke Agent A", exact: true }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: words("en", "agents.tokens.revokeConfirmKey"), exact: true })
      .click();
    await expect(panel.row("Agent A")).toContainText(words("en", "agents.tokens.revoked"));
    await sleep(13_000);
    await panel.createKey.click();
    await expect(panel.tokenField).toBeVisible();
    await panel.doneKey.click();
    await expect(panel.row("One too many")).toBeVisible();
  });

  test("a token that has run out stays listed with a plain tag and no key, and does not count", async ({
    page,
    context,
  }) => {
    await createMember(context.request, { name: "Olive" });
    const old = await makeToken(context.request, { name: "Old helper", access: "read" });
    expireToken(old.token.id);
    await open(page, "/house", "House");
    const row = agentsPanel(page).row("Old helper");
    await expect(row).toContainText(words("en", "agents.tokens.expired"));
    await expect(row).toContainText(/Ran out on /);
    await expect(row.getByRole("button")).toHaveCount(0);
    await expect(page.getByRole("main")).not.toContainText(forbidden);
  });
});

/** Every part of the panel sits inside the screen, and nothing in it is cut off by its own box. */
async function expectNothingClips(root: Locator, label: string) {
  const problems = await root.evaluate((panel) => {
    const out: string[] = [];
    const wide = innerWidth;
    if (document.documentElement.scrollWidth > wide)
      out.push(`page scrolls sideways (${document.documentElement.scrollWidth} > ${wide})`);
    for (const node of [panel, ...panel.querySelectorAll<HTMLElement>("*")] as HTMLElement[]) {
      const box = node.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      const own = (node.textContent ?? "").trim().slice(0, 30);
      if (box.right > wide + 0.5 || box.left < -0.5)
        out.push(`outside the screen: <${node.tagName.toLowerCase()}> "${own}"`);
      const style = getComputedStyle(node);
      const hides = style.overflowX === "hidden" || style.overflowX === "clip" || style.overflow === "hidden";
      // a one-pixel box is a visually hidden control (the input of a switch), not text
      if (hides && node.tagName !== "INPUT" && node.clientWidth > 2 && node.scrollWidth > node.clientWidth + 1)
        out.push(`clipped: <${node.tagName.toLowerCase()}> "${own}" (${node.scrollWidth} > ${node.clientWidth})`);
      if (
        node.clientWidth > 2 &&
        node.scrollHeight > node.clientHeight + 1 &&
        (style.overflowY === "hidden" || style.overflowY === "clip")
      )
        out.push(`clipped tall: <${node.tagName.toLowerCase()}> "${own}"`);
    }
    return out;
  });
  expect(problems, label).toEqual([]);
}

for (const language of ["fr", "es"] as const) {
  test.describe(`the Agents panel in ${language} at 320px and 375px`, () => {
    for (const width of [320, 375]) {
      test(`nothing clips at ${width}px`, async ({ page, context }) => {
        await page.setViewportSize({ width, height: 800 });
        await createMember(context.request, { name: "Olive", language });
        const long = "Assistant de la cuisine et du salon de la maison de campagne";
        await makeToken(context.request, { name: long.slice(0, 60), access: "read_write" });
        await makeToken(context.request, { name: "Ancien", access: "read" }).then((made) => expireToken(made.token.id));
        const revoked = await makeToken(context.request, { name: "Retiré", access: "read" });
        expect((await context.request.delete(`/api/v1/agent-tokens/${revoked.token.id}`)).status()).toBe(204);
        await open(page, "/house", words(language, "screens.house.title"));
        const panel = agentsPanel(page, language);
        await expect(panel.root).toBeVisible();
        await panel.chooseLimits.click();
        await expect(panel.tool("delete_task")).toBeVisible();
        await panel.toolsKey.click();
        await press(panel.access("readWrite"));
        await expectNothingClips(panel.limits, `${language} ${width}px, limits open`);
        await expectNothingClips(panel.root, `${language} ${width}px, form open`);
        // a token's secret is shown once; the block holds the long address and token
        await panel.nameField.fill("Cuisine");
        await panel.passwordField.fill(password);
        await panel.createKey.click();
        await expect(panel.tokenField).toBeVisible();
        await expectNothingClips(panel.root, `${language} ${width}px, token shown once`);
        await panel.doneKey.click();
        await expectNothingClips(panel.root, `${language} ${width}px, list`);
      });
    }
  });
}

test("a token cannot be read twice, and a member of another household never sees these tokens", async ({
  context,
  browser,
  request,
}) => {
  await createMember(context.request, { name: "Olive" });
  const mine = await makeToken(context.request, { name: "Private one" });
  const listed = (await (await context.request.get("/api/v1/agent-tokens")).json()) as Record<string, unknown>[];
  expect(listed).toHaveLength(1);
  expect(JSON.stringify(listed).includes(mine.secret), "the list never holds the token").toBe(false);
  expect(Object.keys(listed[0])).not.toContain("secret");

  const other = await browser.newContext({ locale: "en-US", extraHTTPHeaders: { "X-Forwarded-For": "10.77.1.2" } });
  try {
    await createMember(other.request, { name: "Zed" });
    expect(await (await other.request.get("/api/v1/agent-tokens")).json()).toEqual([]);
    expect((await other.request.delete(`/api/v1/agent-tokens/${mine.token.id}`)).status()).toBe(404);
    // still working for its own member
    expect(await callTool(request, mine.secret, "get_now")).toMatchObject({ isError: false });
  } finally {
    await other.close();
  }
});

const settingsWrite = "PATCH /api/v1/agent-settings";

for (const viewport of [phone, computer]) {
  test.describe(`agent access: more than one window and more than one press at ${viewport.width}px`, () => {
    test.use({ viewport });

    test("two windows of the owner switching different tools off do not undo each other", async ({ page, context }) => {
      await createMember(context.request, { name: "Olive" });
      const second = await context.newPage();
      await open(page, "/house", "House");
      await open(second, "/house", "House");
      const one = agentsPanel(page);
      const two = agentsPanel(second);
      await one.chooseLimits.click();
      await two.chooseLimits.click();
      // Both presses start from the same snapshot: the first request is held on its way until the second has been sent.
      const hold = await holdRequests(page, "**/api/v1/agent-settings", "PATCH");
      await press(one.tool("create_task"));
      await hold.caught;
      const secondSent = second.waitForRequest(
        (request) => request.method() === "PATCH" && request.url().endsWith("/api/v1/agent-settings"),
      );
      await press(two.tool("pause_task"));
      await secondSent;
      hold.release();
      for (const panel of [one, two]) {
        await expect(panel.tool("create_task")).not.toBeChecked();
        await expect(panel.tool("pause_task")).not.toBeChecked();
        await expect(panel.tool("get_now")).toBeChecked();
      }
      await expect
        .poll(async () =>
          (
            (await (await context.request.get("/api/v1/agent-settings")).json()) as { disabled_tools: string[] }
          ).disabled_tools
            .slice()
            .sort(),
        )
        .toEqual(["create_task", "pause_task"]);
      // and switching one back on leaves the other off, in both windows
      await press(two.tool("create_task"));
      for (const panel of [one, two]) {
        await expect(panel.tool("create_task")).toBeChecked();
        await expect(panel.tool("pause_task")).not.toBeChecked();
      }
    });

    test("with agent access off the tool switches are dimmed but still work", async ({ page, context }) => {
      await createMember(context.request, { name: "Olive" });
      await open(page, "/house", "House");
      const panel = agentsPanel(page);
      await press(panel.master);
      await expect(panel.offLine).toBeVisible();
      await panel.chooseLimits.click();
      await expect(panel.tool("get_now")).toBeEnabled();
      await press(panel.tool("get_now"));
      await expect(panel.tool("get_now")).not.toBeChecked();
      await expect
        .poll(
          async () =>
            (await (await context.request.get("/api/v1/agent-settings")).json()) as {
              enabled: boolean;
              disabled_tools: string[];
            },
        )
        .toMatchObject({ enabled: false, disabled_tools: ["get_now"] });
    });

    test("a double click on a tool switch, on Create token and on the revoke confirmation each sends one request", async ({
      page,
      context,
    }) => {
      await createMember(context.request, { name: "Olive" });
      await makeToken(context.request, { name: "Double", access: "read" });
      await open(page, "/house", "House");
      const panel = agentsPanel(page);
      const sent = writes(page);

      // a tool switch
      await panel.chooseLimits.click();
      const toolHold = await holdRequests(page, "**/api/v1/agent-settings", "PATCH");
      const label = panel.tool("list_rooms").locator("xpath=ancestor::label");
      await label.dblclick();
      await toolHold.caught;
      expect(await settled(page)).toBe(200);
      expect(toolHold.held()).toBe(1);
      toolHold.release();
      await expect(panel.tool("list_rooms")).not.toBeChecked();
      expect(sent.calls).toEqual([settingsWrite]);
      await page.unroute("**/api/v1/agent-settings");
      sent.clear();

      // Create token
      await panel.nameField.fill("Twice");
      await panel.passwordField.fill(password);
      const createHold = await holdRequests(page, "**/api/v1/agent-tokens", "POST");
      await panel.createKey.dblclick();
      await createHold.caught;
      expect(createHold.held()).toBe(1);
      createHold.release();
      await expect(panel.tokenField).toBeVisible();
      expect(sent.calls).toEqual(["POST /api/v1/agent-tokens"]);
      await panel.doneKey.click();
      await page.unroute("**/api/v1/agent-tokens");
      sent.clear();
      expect(((await (await context.request.get("/api/v1/agent-tokens")).json()) as unknown[]).length).toBe(2);

      // Revoke, confirmed with a double click
      await panel.root.getByRole("button", { name: "Revoke Double", exact: true }).click();
      const revokeHold = await holdRequests(page, "**/api/v1/agent-tokens/*", "DELETE");
      await page
        .getByRole("dialog")
        .getByRole("button", { name: words("en", "agents.tokens.revokeConfirmKey"), exact: true })
        .dblclick();
      await revokeHold.caught;
      expect(revokeHold.held()).toBe(1);
      revokeHold.release();
      await expect(panel.row("Double")).toContainText(words("en", "agents.tokens.revoked"));
      expect(sent.calls).toEqual(["DELETE /api/v1/agent-tokens/:id"]);
    });

    test("one year is a lifetime to choose, and active tokens are listed before ended ones", async ({
      page,
      context,
    }) => {
      await createMember(context.request, { name: "Olive" });
      const ended = await makeToken(context.request, { name: "Ended one", access: "read" });
      expect((await context.request.delete(`/api/v1/agent-tokens/${ended.token.id}`)).status()).toBe(204);
      await open(page, "/house", "House");
      const panel = agentsPanel(page);
      await panel.nameField.fill("Yearly");
      await panel.passwordField.fill(password);
      await press(panel.days("year1"));
      await expect(panel.days("year1")).toBeChecked();
      await panel.createKey.click();
      await expect(panel.tokenField).toBeVisible();
      await panel.doneKey.click();
      const listed = (await (await context.request.get("/api/v1/agent-tokens")).json()) as {
        name: string;
        state: string;
        created_at: string;
        expires_at: string;
      }[];
      expect(listed.map((token) => token.name)).toEqual(["Yearly", "Ended one"]);
      const yearly = listed[0];
      const days = Math.round((Date.parse(yearly.expires_at) - Date.parse(yearly.created_at)) / 86_400_000);
      expect(days).toBe(365);
      const names = await panel.root.locator("li[data-row^='token:']").allInnerTexts();
      expect(names[0]).toContain("Yearly");
      expect(names[1]).toContain("Ended one");
    });
  });
}

test("a member who is removed loses their token: it is refused at once", async ({ context, browser, request }) => {
  await createMember(context.request, { name: "Olive", timeZone: calmTimeZone() });
  const ben = await addMemberWindow(context, browser, computer);
  try {
    const token = await makeToken(ben.page.request, {
      name: "Ben's agent",
      access: "read_write",
      password: ben.member.password,
    });
    expect((await callTool(request, token.secret, "get_now")).isError).toBe(false);
    const gone = await context.request.delete(`/api/v1/members/${ben.member.id}`);
    expect(gone.status()).toBe(204);
    const answer = await rpc(request, token.secret, "tools/list");
    expect(answer.status).toBe(401);
    expect(answer.body.code).toBe("invalid_token");
  } finally {
    await ben.context.close();
  }
});

for (const language of ["fr", "es"] as const) {
  test.describe(`the revoke dialog and a member's view in ${language} at narrow widths`, () => {
    for (const width of [320, 375]) {
      test(`nothing clips at ${width}px`, async ({ page, context, browser }) => {
        await page.setViewportSize({ width, height: 800 });
        await createMember(context.request, { name: "Olive", language });
        await makeToken(context.request, {
          name: "Assistant de la cuisine et du salon de la maison de campagne".slice(0, 60),
          access: "read_write",
        });
        await open(page, "/house", words(language, "screens.house.title"));
        const panel = agentsPanel(page, language);
        await panel.root.getByRole("button", { name: /^(Révoquer|Revocar) / }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();
        await expectNothingClips(dialog, `${language} ${width}px, revoke dialog`);
        await dialog.getByRole("button", { name: words(language, "agents.tokens.keepKey"), exact: true }).click();

        // a member who is not the owner sees the limits as plain words, with the owner's switches off
        await press(panel.master);
        await panel.chooseLimits.click();
        await press(panel.tool("delete_task"));
        const ben = await addMemberWindow(context, browser, { width, height: 800 });
        try {
          const saved = await ben.page.request.patch("/api/v1/me", { data: { language } });
          expect(saved.status()).toBe(200);
          await open(ben.page, "/house", words(language, "screens.house.title"));
          const his = agentsPanel(ben.page, language);
          await expect(his.limits.getByRole("switch")).toHaveCount(0);
          await his.seeLimits.click();
          await expect(his.limits).toContainText(words(language, "agents.limits.offTag"));
          await expectNothingClips(his.limits, `${language} ${width}px, member's limits`);
          await expectNothingClips(his.root, `${language} ${width}px, member's view`);
          // and the form for the member, tools open
          await press(his.access("readWrite"));
          await his.toolsKey.click();
          await expectNothingClips(his.root, `${language} ${width}px, member's form with tools`);
        } finally {
          await ben.context.close();
        }
      });
    }
  });
}
