import type { Page } from "@playwright/test";
import { expect, signedIn, submitSignIn, test } from "./support";

const tasksPage = "/tasks?q=bins#results";
const syntheticError = "Synthetic component render error";

async function crashOnFirstLoad(page: Page) {
  // Keep index.html, main.tsx and the real boundary. Replace just the child module for one document.
  await page.route(
    "**/src/App.tsx",
    (route) =>
      route.fulfill({
        contentType: "text/javascript",
        body: `export function App() { throw new Error(${JSON.stringify(syntheticError)}); }`,
      }),
    { times: 1 },
  );
  await page.goto(tasksPage);
  const heading = page.getByRole("heading", { level: 1, name: "Sorry, the app ran into a problem" });
  await expect(heading).toBeFocused();
  await expect(page.getByText(syntheticError)).toHaveCount(0);
  await expect(page).toHaveURL(/\/tasks\?q=bins#results$/);
}

signedIn("Reload retries the full document at the same address", async ({ page }) => {
  await crashOnFirstLoad(page);

  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Reload" })).toBeFocused();
  const documentRequest = page.waitForRequest((request) => request.isNavigationRequest());
  await page.keyboard.press("Enter");
  expect(new URL((await documentRequest).url()).pathname).toBe("/tasks");
  await expect(page).toHaveURL(/\/tasks\?q=bins#results$/);
  await expect(page.getByRole("heading", { level: 1, name: "All tasks" })).toBeVisible();
});

test("two immediate Reload activations request one navigation", async ({ page }) => {
  await crashOnFirstLoad(page);

  const attempts = await page.getByRole("button", { name: "Reload" }).evaluate((button: HTMLButtonElement) => {
    // Chromium supports the Navigation API, which the pinned TypeScript DOM types lack.
    if (!("navigation" in window) || !(window.navigation instanceof EventTarget)) {
      throw new Error("Chromium Navigation API is unavailable");
    }
    const { navigation } = window;
    let reloads = 0;
    const recordReload = (event: Event) => {
      if (!("navigationType" in event) || event.navigationType !== "reload") return;
      // Cancel before commit so both activations reach the same mounted button.
      event.preventDefault();
      reloads += 1;
    };

    navigation.addEventListener("navigate", recordReload);
    try {
      button.click();
      button.click();
    } finally {
      navigation.removeEventListener("navigate", recordReload);
    }
    return reloads;
  });

  expect(attempts).toBe(1);
});

signedIn("Back to Now opens the usual Now route in a new document", async ({ page }) => {
  await crashOnFirstLoad(page);

  const documentRequest = page.waitForRequest((request) => request.isNavigationRequest());
  await page.getByRole("link", { name: "Back to Now" }).click();
  expect(new URL((await documentRequest).url()).pathname).toBe("/now");
  await expect(page).toHaveURL(/\/now$/);
  await expect(page.getByRole("heading", { level: 1, name: "Now" })).toBeVisible();
});

test("Back to Now follows the normal sign-in requirement", async ({ page }) => {
  await crashOnFirstLoad(page);

  await page.getByRole("link", { name: "Back to Now" }).click();
  await expect(page).toHaveURL(/\/signin$/);
  await expect(submitSignIn(page)).toBeVisible();
});
