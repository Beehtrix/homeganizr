// Captures the app at 375px and 1280px into web/screenshots/ (git-ignored), or SCREENSHOT_DIR.
// Run `mise run screenshots` to start the local services and capture signup and confirmation
// against a scratch database, or `npm run screenshots` with SCREENSHOT_URL, SCREENSHOT_EMAIL,
// and SCREENSHOT_PASSWORD to capture the public and member routes on a running app with an existing test account.
import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createScratch } from "./scratch.mjs";
import { confirmationToken, waitForSignupMail } from "../e2e/mailpit.ts";
import en from "../src/locales/en.json" with { type: "json" };

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port: found } = server.address();
      server.close(() => resolve(found));
    });
  });

const port = process.env.SCREENSHOT_PORT ?? "5198";
const external = Boolean(process.env.SCREENSHOT_URL);
const base = new URL(process.env.SCREENSHOT_URL || `http://localhost:${port}`).origin;
const { SCREENSHOT_EMAIL: email, SCREENSHOT_PASSWORD: password } = process.env;
if (external && (!email || !password)) {
  throw new Error(
    "Set both SCREENSHOT_EMAIL and SCREENSHOT_PASSWORD for the existing test account when using SCREENSHOT_URL",
  );
}
const widths = [375, 1280];
// Before anyone is signed in, and behind sign-in.
const publicRoutes = { signin: "/signin", create: "/create" };
const memberRoutes = {
  components: "/components",
  now: "/now",
  upcoming: "/upcoming",
  tasks: "/tasks",
  house: "/house",
  editor: "/tasks/new", // skipped in the loop: shot below as editor-new and editor-edit
};
const out = process.env.SCREENSHOT_DIR ?? fileURLToPath(new URL("../screenshots/", import.meta.url));
mkdirSync(out, { recursive: true });

const servers = [];
let scratch;
if (!external) {
  scratch = await createScratch("homeganizr_screenshots");
  const backendPort = await freePort();
  // The backend: plain-HTTP cookie, and the loopback Vite proxy trusted so that each page can come from its own network address.
  servers.push(
    spawn("go", ["run", "./cmd/homeganizr", "serve"], {
      cwd: new URL("../../backend/", import.meta.url).pathname,
      stdio: "ignore",
      detached: true,
      env: {
        ...process.env,
        ...scratch.env,
        HOMEGANIZR_PUBLIC_WEB_ORIGIN: `http://localhost:${port}`,
        HOMEGANIZR_SMTP_ADDR: `localhost:${process.env.MAILPIT_SMTP_PORT ?? 1025}`,
        HOMEGANIZR_SMTP_MODE: "mailpit",
        HOMEGANIZR_SMTP_FROM: "homeganizr@example.test",
        HOMEGANIZR_SMTP_USERNAME: "",
        HOMEGANIZR_SMTP_PASSWORD: "",
        HOMEGANIZR_ADDR: `127.0.0.1:${backendPort}`,
        HOMEGANIZR_METRICS_ADDR: "127.0.0.1:0",
        HOMEGANIZR_SESSION_COOKIE_SECURE: "false",
        HOMEGANIZR_HTTP_TRUSTED_PROXIES: "127.0.0.1/32,::1/128",
        HOMEGANIZR_LOG_LEVEL: "warn",
      },
    }),
  );
  servers.push(
    spawn("npx", ["vite", "--port", port, "--strictPort", "--bypass-lock"], {
      stdio: "ignore",
      detached: true,
      env: { ...process.env, HOMEGANIZR_BACKEND_URL: `http://127.0.0.1:${backendPort}` },
    }),
  );
  for (let i = 0; i < 240; i++) {
    try {
      await fetch(base);
      if ((await fetch(`http://127.0.0.1:${backendPort}/api/v1/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    await sleep(500);
  }
}

const browser = await chromium.launch();
try {
  for (const width of widths) {
    const height = width === 375 ? 812 : 800;
    const context = await browser.newContext({ locale: "en-US", viewport: { width, height } });
    if (!external) {
      const address = `10.${randomInt(0, 256)}.${randomInt(0, 256)}.${randomInt(1, 255)}`;
      await context.setExtraHTTPHeaders({ "X-Forwarded-For": address });
    }
    const page = await context.newPage();
    const { create, signIn, confirmation } = en.screens;
    const heading = (name) => page.getByRole("heading", { name, level: 1, exact: true });
    const shoot = async (name, path) => {
      if (path) await page.goto(base + path);
      await page.evaluate(() => document.fonts.ready);
      await sleep(300);
      await page.screenshot({ path: join(out, `${name}-${width}.png`), fullPage: true });
      await page.screenshot({ path: join(out, `${name}-${width}-viewport.png`) });
      console.log(`${name}-${width}`);
    };
    if (!external) {
      await page.goto(base + "/confirm");
      await heading(confirmation.unusableTitle).waitFor();
      await shoot("confirm-unusable");
    }
    for (const [name, path] of Object.entries(publicRoutes)) await shoot(name, path);

    if (external) {
      // Share the response cookie with the browser context. Keep request details out of errors.
      const session = await context.request
        .post(base + "/api/v1/session", {
          data: { email, password },
          maxRedirects: 0,
        })
        .catch(() => {
          throw new Error("could not reach the sign-in endpoint for screenshots");
        });
      if (session.status() !== 200)
        throw new Error(`could not sign in to the screenshots account (${session.status()})`);
    } else {
      const email = `screenshots-${randomBytes(6).toString("hex")}@example.test`;
      const password = "correct horse battery";
      const passwordField = page.getByLabel(signIn.password, { exact: true });

      await page.getByLabel(create.name, { exact: true }).fill("Sam");
      await page.getByLabel(signIn.email, { exact: true }).fill(email);
      await passwordField.fill(password);
      await page.getByRole("button", { name: create.submit, exact: true }).click();
      await heading(confirmation.inboxTitle).waitFor();
      await shoot("create-inbox");

      const { link } = await waitForSignupMail(email);
      confirmationToken(link, base);
      await page.goto(link.href).catch(() => {
        throw new Error("could not open the screenshots confirmation link");
      });
      await heading(confirmation.title).waitFor();
      await shoot("confirm");
      await passwordField.fill(password);
      await page.getByRole("button", { name: confirmation.submit, exact: true }).click();
      await page.waitForURL(base + "/now");
    }
    // Something to look at: rooms and one-off tasks of each kind, made through the API of the signed-in member.
    // (A task "still open" needs a day in the past, which the API refuses, so that section is not shown here.)
    const api = context.request;
    const post = async (path, data) => {
      const answer = await api.post(base + path, { data });
      if (!answer.ok()) throw new Error(`could not prepare the screenshots data (${path}, ${answer.status()})`);
      return answer.json();
    };
    const { member } = await (await api.get(base + "/api/v1/me")).json();
    const { today } = await (await api.get(base + "/api/v1/now")).json();
    const inDays = (days) => {
      const day = new Date(`${today}T00:00:00Z`);
      day.setUTCDate(day.getUTCDate() + days);
      return day.toISOString().slice(0, 10);
    };
    const kitchen = await post("/api/v1/rooms", { name: "Kitchen" });
    const garage = await post("/api/v1/rooms", { name: "Garage" });
    const oneOff = (title, when, more = {}) =>
      post("/api/v1/tasks", { title, schedule: { kind: "oneOff", when }, ...more });
    const recycling = await oneOff(
      "Take the recycling out",
      { mode: "scheduledDay", date: today },
      { assignee_id: member.id, room_id: kitchen.id, notes: "Blue bin, before 7." },
    );
    await oneOff("Test the smoke detectors", { mode: "scheduledDay", date: today });
    await oneOff("Book the boiler service", { mode: "deadline", date: inDays(9) }, { assignee_id: member.id });
    await oneOff("Water the plants", { mode: "noDate" }, { room_id: garage.id });
    for (const [name, path] of Object.entries(memberRoutes)) {
      if (name === "editor") continue;
      await shoot(name, path);
    }
    // Now, with one row inside its undo window
    await page.goto(base + "/now");
    await page
      .getByRole("checkbox", { name: en.taskCard.doneLabel.replace("{{title}}", "Test the smoke detectors") })
      .check({ force: true });
    await shoot("now-undo");
    await shoot("editor-new", "/tasks/new");
    await shoot("editor-edit", `/tasks/${recycling.id}`);
    await context.close();
  }
} finally {
  await browser.close();
  // each server leads its own process group, so that the program `go run` and `npx` started goes down with it
  for (const server of servers) {
    try {
      process.kill(-server.pid);
    } catch {
      /* already gone */
    }
  }
  // the backend may take a moment to let go of its connections; the drop forces them closed
  scratch?.drop();
}
