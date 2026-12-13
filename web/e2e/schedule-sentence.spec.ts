import { type Page } from "@playwright/test";
import { chooseLanguageAndSave, expect, signedIn as test } from "./support";

// The preview endpoint is answered at the network level, so these specs test the app's use of the answer; the rest of the
// specs run against a real backend.
// The answer depends on the Accept-Language the app sends, as the real server's does.
const words = {
  en: {
    sentence: "Monday and Thursday, every week.",
    note: "Fixed to the calendar.",
    problem: "The end date is before the start date.",
  },
  fr: {
    sentence: "Lundi et jeudi, chaque semaine.",
    note: "Fixé au calendrier.",
    problem: "La date de fin est avant la date de début.",
  },
  es: {
    sentence: "Lunes y jueves, cada semana.",
    note: "Fijado al calendario.",
    problem: "La fecha de fin es anterior a la de inicio.",
  },
} as const;

async function mockPreview(page: Page) {
  await page.route("**/api/v1/schedule/preview", async (route) => {
    const request = route.request();
    const language = (request.headers()["accept-language"] ?? "en") as keyof typeof words;
    const text = words[language] ?? words.en;
    const body = request.postDataJSON() as { kind: string; end?: string };
    if (body.kind === "calendar" && body.end) {
      await route.fulfill({ status: 422, json: { code: "invalid_schedule", message: text.problem } });
      return;
    }
    await route.fulfill({
      json: { sentence: text.sentence, note: text.note, nextDates: ["2026-12-07", "2026-12-10"] },
    });
  });
}

test("schedule sentences, notes, errors and dates follow the chosen language", async ({ page }) => {
  await mockPreview(page);
  await page.goto("/components#schedule");
  const section = page.locator("#schedule");

  await expect(section.getByText(words.en.sentence).first()).toBeVisible();
  await expect(section.getByText(words.en.problem)).toBeVisible();
  await expect(section.getByText("Monday 7 December 2026").first()).toBeVisible();

  // The language is chosen on the House screen and kept on the device.
  await page.goto("/house");
  await chooseLanguageAndSave(page, "Français");
  await page.goto("/components#schedule");
  await expect(section.getByText(words.fr.sentence).first()).toBeVisible();
  await expect(section.getByText(words.fr.problem)).toBeVisible();
  await expect(section.getByText("lundi 7 décembre 2026").first()).toBeVisible();
});

test("changing the language inside the app, then coming back, shows the new language without a reload", async ({
  page,
}) => {
  await mockPreview(page);
  await page.goto("/components#schedule");
  await expect(page.locator("#schedule").getByText(words.en.sentence).first()).toBeVisible();

  // Client-side navigation only: the page is never reloaded, so what changes is the app's own cache.
  await page.getByRole("navigation", { name: "Screens" }).getByRole("link", { name: "House" }).click();
  await chooseLanguageAndSave(page, "Español");
  await page.goBack();
  const section = page.locator("#schedule");
  await expect(section.getByText(words.es.sentence).first()).toBeVisible();
  await expect(section.getByText(words.es.problem)).toBeVisible();
  await expect(section.getByText("lunes 7 de diciembre de 2026").first()).toBeVisible();
});

test("a plain sentence of ours shows when the server cannot be reached", async ({ page }) => {
  await page.route("**/api/v1/schedule/preview", (route) => route.abort());
  await page.goto("/components#schedule");
  await expect(
    page
      .locator("#schedule")
      .getByText(/could not be read out just now/)
      .first(),
  ).toBeVisible();
});
