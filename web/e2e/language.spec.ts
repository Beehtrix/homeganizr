import { type Page } from "@playwright/test";
import { chooseLanguageAndSave, chooseLanguageOnCreate, expect, pressLanguage, signedIn, test, words } from "./support";

// The text of the House heading, read from the catalogue files so these specs do not change when translations do.
const houseTitle = (language: "en" | "fr" | "es") => words(language, "screens.house.title");

const lang = (page: Page) => page.locator("html");

signedIn.describe("language, chosen by the member", () => {
  signedIn.use({ viewport: { width: 375, height: 812 } });

  signedIn(
    "switching to French and Spanish changes the page at once, and the choice survives a reload",
    async ({ page }) => {
      await page.goto("/house");
      await expect(lang(page)).toHaveAttribute("lang", "en");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(houseTitle("en"));

      await chooseLanguageAndSave(page, "Français");
      await expect(lang(page)).toHaveAttribute("lang", "fr");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(houseTitle("fr"));
      await expect(page).toHaveTitle(new RegExp(`^${houseTitle("fr")} · Homeganizr$`));

      await page.reload();
      await expect(lang(page)).toHaveAttribute("lang", "fr");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(houseTitle("fr"));
      await expect(page.getByRole("radio", { name: "Français" })).toBeChecked();

      await chooseLanguageAndSave(page, "Español");
      await expect(lang(page)).toHaveAttribute("lang", "es");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(houseTitle("es"));
      await page.reload();
      await expect(lang(page)).toHaveAttribute("lang", "es");
      await expect(page.getByRole("radio", { name: "Español" })).toBeChecked();
    },
  );

  signedIn("each language is named in its own language", async ({ page }) => {
    await page.goto("/house");
    for (const [code, name] of [
      ["en", "English"],
      ["fr", "Français"],
      ["es", "Español"],
    ]) {
      await expect(page.locator(`label [lang="${code}"]`)).toHaveText(name);
    }
  });

  test("the sign-in screen has no language keys: it follows the browser", async ({ page }) => {
    await page.goto("/signin");
    await expect(page.getByRole("heading", { level: 1, name: words("en", "screens.signIn.welcome") })).toBeVisible();
    await expect(page.getByRole("radio")).toHaveCount(0);
  });

  test("before sign-in, the create-household screen's language line chooses the language", async ({ page }) => {
    await page.goto("/create");
    await chooseLanguageOnCreate(page, "Español");
    await expect(lang(page)).toHaveAttribute("lang", "es");
  });

  signedIn("the control is reachable and usable with the keyboard", async ({ page }) => {
    await page.goto("/house");
    await page.getByRole("radio", { name: "English" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(lang(page)).toHaveAttribute("lang", "fr");
    await expect(page.getByRole("radio", { name: "Français" })).toBeFocused();
  });
});

test.describe("language, from the browser before any choice", () => {
  test.describe("a French browser", () => {
    test.use({ locale: "fr-CA" });
    test("starts in French", async ({ page }) => {
      await page.goto("/signin");
      await expect(lang(page)).toHaveAttribute("lang", "fr");
    });
  });
  test.describe("a Spanish browser", () => {
    test.use({ locale: "es-MX" });
    test("starts in Spanish", async ({ page }) => {
      await page.goto("/signin");
      await expect(lang(page)).toHaveAttribute("lang", "es");
    });
  });
  test.describe("a browser in a language the app does not offer", () => {
    test.use({ locale: "de-DE" });
    test("starts in English", async ({ page }) => {
      await page.goto("/signin");
      await expect(lang(page)).toHaveAttribute("lang", "en");
    });
  });
});

signedIn.describe("language, chosen in another tab", () => {
  signedIn.use({ viewport: { width: 375, height: 812 } });

  signedIn("an open tab follows the language chosen in a second tab, with no reload", async ({ context }) => {
    const first = await context.newPage();
    const second = await context.newPage();
    await first.goto("/house");
    await second.goto("/house");
    await expect(lang(first)).toHaveAttribute("lang", "en");

    await pressLanguage(second, "Français");
    await expect(lang(first)).toHaveAttribute("lang", "fr");
    await expect(first.getByRole("heading", { level: 1 })).toHaveText(houseTitle("fr"));
    await expect(first).toHaveTitle(new RegExp(`^${houseTitle("fr")} · Homeganizr$`));
    await expect(first.getByRole("radio", { name: "Français" })).toBeChecked();

    await pressLanguage(second, "Español");
    await expect(lang(first)).toHaveAttribute("lang", "es");
    await expect(first.getByRole("heading", { level: 1 })).toHaveText(houseTitle("es"));
  });
});
