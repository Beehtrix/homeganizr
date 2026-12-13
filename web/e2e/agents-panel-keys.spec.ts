import type { Page } from "@playwright/test";
import { agentsPanel, holdRequests, makeToken, press, scrubTokens } from "./agents";
import { createMember, expect, open, test, words } from "./support";
import { computer, phone, settled, writes } from "./tasks";

/**
 * The Agents panel's controls under pressure: one press one request, how a switch looks while its save is held, focus
 * when things change under the keyboard, and keys that wrap on a narrow screen.
 */

test.afterEach(async ({ page }) => {
  await scrubTokens(page);
});

/** What a switch looks like to the eye: its cursor, and the colour of its words. */
const look = (control: ReturnType<ReturnType<typeof agentsPanel>["tool"]>) =>
  control.evaluate((input) => {
    const label = input.closest("label")!;
    const words = [...label.querySelectorAll("span")].pop()!;
    return {
      cursor: getComputedStyle(input).cursor,
      colour: getComputedStyle(words).color,
      aria: input.getAttribute("aria-disabled"),
    };
  });

/** A read that can be made to fail, to be held, or to go through: for "Try again". */
async function flaky(page: Page, pattern: string) {
  const state = { mode: "fail" as "fail" | "hold" | "pass", hits: 0, hitsWhileHeld: 0 };
  let release: () => void = () => undefined;
  let caught: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const first = new Promise<void>((resolve) => (caught = resolve));
  await page.route(pattern, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    state.hits++;
    if (state.mode === "fail")
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ code: "internal_error", message: "" }),
      });
    if (state.mode === "hold") {
      state.hitsWhileHeld++;
      caught();
      await gate;
    }
    return route.continue();
  });
  return { state, caught: first, release: () => release() };
}

for (const viewport of [phone, computer]) {
  test.describe(`agent controls at ${viewport.width}px`, () => {
    test.use({ viewport });

    test("a double click on the master switch sends one request, and the switch looks busy while it is held", async ({
      page,
      context,
    }) => {
      await createMember(context.request, { name: "Olive" });
      await open(page, "/house", "House");
      const panel = agentsPanel(page);
      const before = await look(panel.master);
      expect(before.aria).toBeNull();
      const sent = writes(page);
      const hold = await holdRequests(page, "**/api/v1/agent-settings", "PATCH");
      await panel.master.locator("xpath=ancestor::label").dblclick();
      await hold.caught;
      expect(await settled(page)).toBe(200);
      expect(hold.held()).toBe(1);
      // busy: aria-disabled, a not-allowed cursor and dimmed words, still focusable, and still showing the state asked for
      const busy = await look(panel.master);
      expect(busy.aria).toBe("true");
      expect(busy.cursor).toBe("not-allowed");
      expect(busy.colour).not.toBe(before.colour);
      await panel.master.focus();
      await expect(panel.master).toBeFocused();
      hold.release();
      await expect(panel.master).not.toBeChecked();
      await expect.poll(() => look(panel.master)).toEqual({ ...before, aria: null });
      expect(sent.calls).toEqual(["PATCH /api/v1/agent-settings"]);
    });

    test("a tool switch looks busy while its save is held, and tool switches are dimmed, but operable, while agent access is off", async ({
      page,
      context,
    }) => {
      await createMember(context.request, { name: "Olive" });
      await open(page, "/house", "House");
      const panel = agentsPanel(page);
      await panel.chooseLimits.click();
      const normal = await look(panel.tool("get_now"));
      const hold = await holdRequests(page, "**/api/v1/agent-settings", "PATCH");
      await press(panel.tool("get_now"));
      await hold.caught;
      const busy = await look(panel.tool("get_now"));
      expect(busy).toMatchObject({ aria: "true", cursor: "not-allowed" });
      expect(busy.colour).not.toBe(normal.colour);
      // another switch is not held by it
      expect((await look(panel.tool("list_rooms"))).aria).toBeNull();
      hold.release();
      await expect(panel.tool("get_now")).not.toBeChecked();
      await page.unroute("**/api/v1/agent-settings");

      // agent access off: the words of every tool switch read as not in effect, and the switch still takes a press
      await press(panel.master);
      await expect(panel.offLine).toBeVisible();
      await expect.poll(async () => (await look(panel.tool("list_rooms"))).colour).not.toBe(normal.colour);
      const dimmed = await look(panel.tool("list_rooms"));
      expect(dimmed).toMatchObject({ aria: null });
      expect(dimmed.cursor).not.toBe("not-allowed");
      await expect(panel.tool("list_rooms")).toBeEnabled();
      await press(panel.tool("list_rooms"));
      await expect(panel.tool("list_rooms")).not.toBeChecked();
      // on again: they read normally
      await press(panel.master);
      await expect(panel.offLine).toHaveCount(0);
      await expect.poll(async () => (await look(panel.tool("list_rooms"))).colour).toBe(normal.colour);
    });

    test("Try again on the limits and Try again on the tokens each read once on a double click, and stay focused when the read fails again", async ({
      page,
      context,
    }) => {
      test.setTimeout(120_000); // a failed read is tried again by the app a few times, with waits, before it gives up
      await createMember(context.request, { name: "Olive" });
      await makeToken(context.request, { name: "Listed", access: "read" });

      for (const part of [
        {
          area: (p: ReturnType<typeof agentsPanel>) => p.limits,
          pattern: "**/api/v1/agent-settings",
          failed: words("en", "agents.limits.loadFailed"),
          arrives: (p: ReturnType<typeof agentsPanel>) => p.master,
        },
        {
          area: (p: ReturnType<typeof agentsPanel>) => p.root,
          pattern: "**/api/v1/agent-tokens",
          failed: words("en", "agents.tokens.loadFailed"),
          arrives: (p: ReturnType<typeof agentsPanel>) => p.row("Listed"),
        },
      ]) {
        const read = await flaky(page, part.pattern);
        await open(page, "/house", "House");
        const panel = agentsPanel(page);
        await expect(part.area(panel).getByText(part.failed, { exact: true })).toBeVisible({ timeout: 30_000 });
        const again = part.area(panel).getByRole("button", { name: "Try again", exact: true });
        await expect(again).toHaveCount(1);

        // fails again: the key is still there, and the keyboard is still on it
        await again.focus();
        const hitsBefore = read.state.hits;
        await page.keyboard.press("Enter");
        await expect.poll(() => read.state.hits).toBeGreaterThan(hitsBefore);
        await expect(again).toHaveAttribute("aria-disabled", "true"); // busy while the read is on its way
        await expect(again).not.toHaveAttribute("aria-disabled", "true", { timeout: 30_000 });
        await expect(part.area(panel).getByText(part.failed, { exact: true })).toBeVisible();
        await expect(again).toBeFocused();

        // a double click, with the read held: one read, and the key says it is busy
        read.state.mode = "hold";
        const heldBefore = read.state.hitsWhileHeld;
        await again.dblclick();
        await read.caught;
        expect(await settled(page)).toBe(200);
        expect(read.state.hitsWhileHeld - heldBefore).toBe(1);
        await expect(again).toHaveAttribute("aria-disabled", "true");
        read.release();
        await expect(part.arrives(panel)).toBeVisible();
        await page.unroute(part.pattern);
      }
    });
  });
}

test("a focused Revoke key whose token is revoked from another window leaves the keyboard on the page, not nowhere", async ({
  page,
  context,
}) => {
  await createMember(context.request, { name: "Olive" });
  const first = await makeToken(context.request, { name: "Focus one", access: "read" });
  await makeToken(context.request, { name: "Focus two", access: "read" });
  await open(page, "/house", "House");
  const panel = agentsPanel(page);
  const key = panel.root.getByRole("button", { name: "Revoke Focus one", exact: true });
  await key.focus();
  await expect(key).toBeFocused();
  // the same member, in another window, revokes it
  expect((await context.request.delete(`/api/v1/agent-tokens/${first.token.id}`)).status()).toBe(204);
  await expect(panel.row("Focus one")).toContainText(words("en", "agents.tokens.revoked"));
  const where = await page.evaluate(() => {
    const active = document.activeElement;
    return {
      body: active === document.body || active === null,
      inPanel: !!active?.closest("section"),
      tag: active?.tagName ?? "",
    };
  });
  expect(where.body, "focus did not fall to the page").toBe(false);
  expect(where.inPanel, "focus stays in the panel").toBe(true);
});

for (const language of ["fr", "es"] as const) {
  test(`the owner's "Choose allowed tools" key wraps in ${language} at 320px, inside the panel`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await createMember(context.request, { name: "Olive", language });
    await open(page, "/house", words(language, "screens.house.title"));
    const panel = agentsPanel(page, language);
    const measured = await panel.chooseLimits.evaluate((button) => {
      const box = button.getBoundingClientRect();
      const section = button.closest("section")!.getBoundingClientRect();
      const style = getComputedStyle(button);
      const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
      // the text's own lines, by the rectangles of its characters' range
      const range = document.createRange();
      range.selectNodeContents(button);
      const tops = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top)));
      return {
        right: box.right,
        panelRight: section.right,
        scroll: button.scrollWidth,
        client: button.clientWidth,
        height: box.height,
        line,
        lines: tops.size,
        white: style.whiteSpace,
      };
    });
    expect(measured.right, "inside the panel").toBeLessThanOrEqual(measured.panelRight + 0.5);
    expect(measured.scroll, "no text cut off").toBeLessThanOrEqual(measured.client + 1);
    expect(measured.white, "the key may wrap").not.toBe("nowrap");
    expect(measured.lines, "it takes more than one line at this width").toBeGreaterThan(1);
    expect(measured.height, "and grows to hold them").toBeGreaterThan(measured.line * 1.5);
  });
}
