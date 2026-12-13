import type { Page } from "@playwright/test";
import { addMemberWindow, agentsPanel, houseHeading, press } from "./agents";
import { panel, removeKey, rowOf } from "./invites";
import { computer, createTask, householdToday, longDay, now, observeLive, phone } from "./tasks";
import { createMember, expect, open, test, whoAmI, words } from "./support";

type Language = "en" | "fr" | "es";

/** The Household panel's zone line, its "Change" key, the picker and the dialog, as a person meets them. */
function household(page: Page, language: Language = "en") {
  const root = page.getByRole("region", { name: words(language, "household.title"), exact: true });
  const w = (key: string, zone: string) => words(language, key).split("{{zone}}").join(zone);
  return {
    root,
    zoneLine: root.locator("p").filter({ hasText: /\S/ }).first(),
    change: root.getByRole("button", { name: words(language, "screens.create.zoneChangeName"), exact: true }),
    picker: root.getByLabel(words(language, "screens.create.zoneLabel"), { exact: true }),
    save: root.getByRole("button", { name: words(language, "household.saveKey"), exact: true }),
    cancel: root.getByRole("button", { name: words(language, "household.cancelKey"), exact: true }),
    dialog: page.getByRole("dialog"),
    keep: (city: string) => page.getByRole("button", { name: w("household.keepKey", city), exact: true }),
    confirm: page
      .getByRole("dialog")
      .getByRole("button", { name: words(language, "household.confirmKey"), exact: true }),
    confirmTitle: (city: string) => page.getByRole("heading", { name: w("household.confirmTitle", city), exact: true }),
    w,
  };
}

const zoneOf = async (page: Page) => (await whoAmI(page)).body!.household.time_zone;
const noSideways = (page: Page, width: number) =>
  page.evaluate(() => document.documentElement.scrollWidth).then((scroll) => expect(scroll).toBeLessThanOrEqual(width));

for (const viewport of [phone, computer]) {
  test.describe(`owner and member on House at ${viewport.width}px`, () => {
    test.use({ viewport });

    test("the Owner tag, the zone line, the owner's change flow and the member's view, live in a second window", async ({
      page,
      context,
      browser,
    }) => {
      await createMember(context.request, { name: "Olive", timeZone: "Europe/Paris" });
      const ben = await addMemberWindow(context, browser, viewport);
      try {
        await open(page, "/house", "House");
        const bens = observeLive(ben.page);
        await open(ben.page, "/house", "House");
        await bens.connected();
        // A marker that a reload would wipe: the member's window must follow without one.
        await ben.page.evaluate(() => ((window as unknown as { kept: boolean }).kept = true));

        // Members: the tag is on the owner's row for both; the owner's own row says You and then Owner.
        await expect(rowOf(page, "Olive")).toContainText("You");
        await expect(rowOf(page, "Olive")).toContainText("Owner");
        expect((await rowOf(page, "Olive").textContent())!.replace(/\s+/g, " ")).toMatch(/You\s*Owner/);
        await expect(rowOf(ben.page, "Olive")).toContainText("Owner");
        await expect(rowOf(ben.page, "Olive")).not.toContainText("You");
        await expect(rowOf(ben.page, "Ben")).toContainText("You");
        await expect(rowOf(ben.page, "Ben")).not.toContainText("Owner");
        // The member has no keys, no invite form.
        await expect(removeKey(ben.page, "Olive")).toHaveCount(0);
        await expect(panel(ben.page).getByRole("button")).toHaveCount(0);
        await expect(panel(ben.page).getByRole("textbox")).toHaveCount(0);

        // Household: both read the zone; only the owner has the key, and the member has nothing dimmed or dead.
        const mine = household(page);
        const his = household(ben.page);
        await expect(mine.root).toContainText("Time zone: Paris");
        await expect(his.root).toContainText("Time zone: Paris");
        await expect(mine.change).toBeVisible();
        await expect(his.change).toHaveCount(0);
        await expect(his.root.locator("[aria-disabled='true'], :disabled")).toHaveCount(0);
        await expect(his.root.getByRole("switch")).toHaveCount(0);
        await expect(agentsPanel(ben.page).onLine).toBeVisible();
        await expect(agentsPanel(ben.page).master).toHaveCount(0);

        // The owner's picker: Cancel and Escape close it and put the keyboard back on Change.
        await mine.change.click();
        await expect(mine.picker).toBeFocused();
        await expect(mine.change).toHaveAttribute("aria-expanded", "true");
        await mine.cancel.click();
        await expect(mine.picker).toHaveCount(0);
        await expect(mine.change).toBeFocused();
        await mine.change.click();
        await mine.picker.focus();
        await page.keyboard.press("Escape");
        await expect(mine.picker).toHaveCount(0);
        await expect(mine.change).toBeFocused();
        expect(await zoneOf(page)).toBe("Europe/Paris");

        // The zone the household already has: Save closes the picker and asks nothing.
        await mine.change.click();
        await mine.save.click();
        await expect(mine.picker).toHaveCount(0);
        await expect(mine.dialog).toHaveCount(0);
        expect(await zoneOf(page)).toBe("Europe/Paris");

        // Another zone: a dialog in the spec's words; Keep leaves Paris.
        await mine.change.click();
        await mine.picker.selectOption("Asia/Tokyo");
        await mine.save.click();
        await expect(mine.dialog).toBeVisible();
        await expect(mine.confirmTitle("Tokyo")).toBeVisible();
        await expect(mine.dialog).toContainText(mine.w("household.confirmText", "Tokyo"));
        await mine.keep("Paris").click();
        await expect(mine.dialog).toHaveCount(0);
        expect(await zoneOf(page)).toBe("Europe/Paris");
        await expect(mine.root).toContainText("Time zone: Paris");
        await expect(his.root).toContainText("Time zone: Paris");

        // Change time zone saves; the member's window shows it without a reload.
        await mine.save.click();
        await expect(mine.confirmTitle("Tokyo")).toBeVisible();
        await mine.confirm.click();
        await expect(mine.dialog).toHaveCount(0);
        await expect(mine.root).toContainText("Time zone: Tokyo");
        await expect(his.root).toContainText("Time zone: Tokyo");
        await expect(his.change).toHaveCount(0);
        expect(await zoneOf(ben.page)).toBe("Asia/Tokyo");
        expect(await ben.page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(true);

        // The agent switch reaches the member's window as well.
        await press(agentsPanel(page).master);
        await expect(agentsPanel(ben.page).offLine).toBeVisible();
        await expect(agentsPanel(ben.page).onLine).toHaveCount(0);

        await noSideways(page, viewport.width);
        await noSideways(ben.page, viewport.width);
      } finally {
        await ben.context.close();
      }
    });

    test("the server refuses a member who sends the change themselves, and the zone stays", async ({
      context,
      browser,
      page,
    }) => {
      await createMember(context.request, { name: "Olive", timeZone: "Europe/Paris" });
      const ben = await addMemberWindow(context, browser, viewport);
      try {
        const response = await ben.page.request.patch("/api/v1/household", { data: { time_zone: "Asia/Tokyo" } });
        expect(response.status()).toBe(403);
        expect(((await response.json()) as { code: string }).code).toBe("not_household_owner");
        expect(await zoneOf(ben.page)).toBe("Europe/Paris");
        await open(page, "/house", "House");
        await expect(household(page).root).toContainText("Time zone: Paris");
      } finally {
        await ben.context.close();
      }
    });

    test("the Agents panel keeps tokens only, and points to Household", async ({ page, context }) => {
      await createMember(context.request, { name: "Olive" });
      await open(page, "/house", "House");
      const { root, limits, master } = agentsPanel(page);
      await expect(root.getByRole("switch")).toHaveCount(0);
      await expect(root).toContainText(words("en", "agents.limitsIn"));
      await expect(root).toContainText(words("en", "agents.form.title"));
      await expect(limits.getByRole("switch").first()).toBeVisible();
      await press(master);
      await expect(agentsPanel(page).offLine).toBeVisible();
      await expect(root.getByText(words("en", "agents.limits.offLine"), { exact: true })).toHaveCount(1);
    });
  });
}

// A zone that is a whole day ahead of another, always: Kiritimati is 25 hours ahead of Pago Pago.
test.describe("a zone already on the next day, with a member's Now open", () => {
  test.use({ viewport: computer });
  const forbidden = /\b(missed|superseded|overdue|streak|expired)\b/i;

  test("moves the day, drops the auto-discard task, keeps the other; going back brings nothing back", async ({
    context,
    browser,
  }) => {
    // The day must not turn over in Pago Pago while the test runs.
    const hour = Number(
      new Intl.DateTimeFormat("en-GB", { timeZone: "Pacific/Pago_Pago", hour: "2-digit", hourCycle: "h23" }).format(
        new Date(),
      ),
    );
    test.skip(hour >= 23 || hour < 1, "the day in Pago Pago turns over about now");
    await createMember(context.request, { name: "Olive", timeZone: "Pacific/Pago_Pago" });
    const ben = await addMemberWindow(context, browser, computer);
    try {
      const today = await householdToday(context.request);
      const gone = await context.request.post("/api/v1/tasks", {
        data: {
          title: "Wipe the shelves",
          schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: today } },
          miss_policy: "autoDiscard",
        },
      });
      expect(gone.status(), await gone.text()).toBe(201);
      await createTask(context.request, { title: "Fix the gate" });

      const live = observeLive(ben.page);
      await open(ben.page, "/now", "Now");
      await live.connected();
      await expect(now.title(ben.page, "Wipe the shelves")).toBeVisible();
      await expect(now.title(ben.page, "Fix the gate")).toBeVisible();
      await expect(ben.page.getByText(longDay(today))).toBeVisible();

      const moved = await context.request.patch("/api/v1/household", { data: { time_zone: "Pacific/Kiritimati" } });
      expect(moved.status()).toBe(200);
      const later = await householdToday(context.request);
      expect(later > today).toBe(true);

      await expect(ben.page.getByText(longDay(later))).toBeVisible();
      await expect(now.title(ben.page, "Wipe the shelves")).toHaveCount(0);
      await expect(now.title(ben.page, "Fix the gate")).toBeVisible();
      expect((await ben.page.locator("body").innerText()).match(forbidden) ?? []).toEqual([]);

      // Back to the earlier day: the day shown goes back, nothing that left the list returns.
      const back = await context.request.patch("/api/v1/household", { data: { time_zone: "Pacific/Pago_Pago" } });
      expect(back.status()).toBe(200);
      await expect(ben.page.getByText(longDay(today))).toBeVisible();
      await expect(now.title(ben.page, "Wipe the shelves")).toHaveCount(0);
      await expect(now.title(ben.page, "Fix the gate")).toBeVisible();
    } finally {
      await ben.context.close();
    }
  });
});

for (const language of ["fr", "es"] as const) {
  test.describe(`the Household panel in ${language} at 375px`, () => {
    test.use({ viewport: phone });

    test("nothing overflows in the member rows, the panel or the dialog", async ({ page, context, browser }) => {
      await createMember(context.request, { name: "Olive", language, timeZone: "Europe/Paris" });
      const ben = await addMemberWindow(context, browser, phone, "Benedetta-Maria");
      try {
        const saved = await ben.page.request.patch("/api/v1/me", { data: { language } });
        expect(saved.status(), await saved.text()).toBe(200);
        for (const view of [page, ben.page]) {
          await open(view, "/house", houseHeading(language));
          const rows = view.getByRole("region", { name: words(language, "members.title"), exact: true });
          await expect(rows).toContainText(words(language, "members.ownerTag"));
        }
        const mine = household(page, language);
        const his = household(ben.page, language);
        await expect(mine.root).toBeVisible();
        await expect(his.root).toBeVisible();
        await expect(his.change).toHaveCount(0);
        await expect(his.root).toContainText(words(language, "agents.limits.ownerOnly"));
        await agentsPanel(ben.page, language).seeLimits.click();

        await mine.change.click();
        await mine.picker.selectOption("Asia/Tokyo");
        await mine.save.click();
        await expect(mine.dialog).toBeVisible();
        await expect(mine.confirmTitle("Tokyo")).toBeVisible();
        for (const view of [page, ben.page]) await noSideways(view, phone.width);
        const box = await mine.dialog.locator("xpath=.//*[contains(@class,'dialog')] | .").first().boundingBox();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(phone.width);
        for (const button of await mine.dialog.getByRole("button").all()) {
          const at = await button.boundingBox();
          expect(at!.x + at!.width).toBeLessThanOrEqual(phone.width);
        }
        await mine.keep("Paris").click();
      } finally {
        await ben.context.close();
      }
    });
  });
}
