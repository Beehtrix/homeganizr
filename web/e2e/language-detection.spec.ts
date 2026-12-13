import { type Page } from "@playwright/test";
import { chooseLanguageOnCreate, expect, newBrowserContext, test, words } from "./support";

// Before anyone is signed in the browser's language is used, so these specs visit the sign-in screen. Headings are read
// from the catalogue files, so they do not change when a translation does.
const signInTitle = (language: "en" | "fr" | "es") => words(language, "screens.signIn.welcome");

const lang = (page: Page) => page.locator("html");

test.describe("first visit, read from the browser", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test.describe("a French Canadian browser", () => {
    test.use({ locale: "fr-CA" });
    test("the screen, its heading and the tab title are French, and there are no language keys", async ({ page }) => {
      await page.goto("/signin");
      await expect(lang(page)).toHaveAttribute("lang", "fr");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(signInTitle("fr"));
      await expect(page).toHaveTitle(new RegExp(`^${signInTitle("fr")} · Homeganizr$`));
      await expect(page.getByRole("radio")).toHaveCount(0);
    });
  });

  test.describe("a Mexican Spanish browser", () => {
    test.use({ locale: "es-MX" });
    test("the screen, its heading and the tab title are Spanish", async ({ page }) => {
      await page.goto("/signin");
      await expect(lang(page)).toHaveAttribute("lang", "es");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(signInTitle("es"));
      await expect(page).toHaveTitle(new RegExp(`^${signInTitle("es")} · Homeganizr$`));
    });
  });

  test.describe("a German browser", () => {
    test.use({ locale: "de-DE" });
    test("is shown English everywhere", async ({ page }) => {
      await page.goto("/signin");
      await expect(lang(page)).toHaveAttribute("lang", "en");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(signInTitle("en"));
    });
  });

  test.describe("a browser whose first language is not offered but whose second is", () => {
    test.use({ locale: "pt-BR" });
    test("uses the second language", async ({ page }) => {
      await page.addInitScript(() =>
        Object.defineProperty(navigator, "languages", { get: () => ["pt-BR", "es-AR", "en"] }),
      );
      await page.goto("/signin");
      await expect(lang(page)).toHaveAttribute("lang", "es");
    });
  });
});

test.describe("the choice, once made", () => {
  test.use({ viewport: { width: 375, height: 812 }, locale: "en-US" });

  test("made on the create-household screen, it is kept after a reload and in a new tab, sign-in included", async ({
    page,
    context,
  }) => {
    await page.goto("/create");
    await chooseLanguageOnCreate(page, "Français");
    await expect(lang(page)).toHaveAttribute("lang", "fr");

    await page.reload();
    await expect(lang(page)).toHaveAttribute("lang", "fr");

    const other = await context.newPage();
    await other.goto("/signin");
    await expect(lang(other)).toHaveAttribute("lang", "fr");
    await expect(other.getByRole("heading", { level: 1 })).toHaveText(signInTitle("fr"));
  });

  test("beats the browser's language on the next visit", async ({ browser }) => {
    const context = await newBrowserContext(browser, { locale: "fr-FR", viewport: { width: 375, height: 812 } });
    const page = await context.newPage();
    await page.goto("/create");
    await expect(lang(page)).toHaveAttribute("lang", "fr");
    await chooseLanguageOnCreate(page, "English");
    await page.goto("/signin");
    await expect(lang(page)).toHaveAttribute("lang", "en");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(signInTitle("en"));
    await context.close();
  });
});

test.describe("storage the browser refuses", () => {
  test.use({ viewport: { width: 375, height: 812 }, locale: "fr-FR" });

  test("the app still opens in the browser's language and the create screen's language line still switches it", async ({
    page,
  }) => {
    const failures: string[] = [];
    page.on("pageerror", (error) => failures.push(error.message));
    await page.addInitScript(() => {
      const refuse = () => {
        throw new DOMException("blocked", "SecurityError");
      };
      Object.defineProperty(window, "localStorage", { get: refuse });
      Object.defineProperty(window, "sessionStorage", { get: refuse });
    });
    await page.goto("/signin");
    await expect(lang(page)).toHaveAttribute("lang", "fr");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(signInTitle("fr"));

    // on to the create screen without a reload (the storage is refused, so a reload would forget everything), and choose there
    await page.getByRole("link", { name: words("fr", "screens.signIn.startLink") }).click();
    await expect(page.getByRole("heading", { level: 1, name: words("fr", "screens.create.title") })).toBeVisible();
    await chooseLanguageOnCreate(page, "Español");
    await expect(lang(page)).toHaveAttribute("lang", "es");
    await expect(page.getByRole("heading", { level: 1, name: words("es", "screens.create.title") })).toBeVisible();
    expect(failures).toEqual([]);
  });
});
