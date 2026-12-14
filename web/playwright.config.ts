import { createServer } from "node:net";
import { defineConfig, devices } from "@playwright/test";

// E2E_PORT is set per worktree (mise run worktree:env); 5199 in the main checkout.
const port = Number(process.env.E2E_PORT ?? 5199);

/** A port nobody is listening on right now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port: found } = server.address() as { port: number };
      server.close(() => resolve(found));
    });
  });
}

// The specs run against the real backend, which this file starts itself on ports found free now, so that they never
// touch the one `mise run dev` is using. The workers inherit these variables from the runner that loads this file first.
process.env.E2E_BACKEND_PORT ??= String(await freePort());
process.env.E2E_CLOSED_BACKEND_PORT ??= String(await freePort());
process.env.E2E_RELEASE_WEB_PORT ??= String(await freePort());
const backendPort = process.env.E2E_BACKEND_PORT;
const closedPort = process.env.E2E_CLOSED_BACKEND_PORT;
const releasePort = process.env.E2E_RELEASE_WEB_PORT;
// The backend scripts/e2e.mjs builds before every run (one binary: the specs only look at the version of the first server).
const backendBinary = "../bin/homeganizr-e2e";

// The backend as the specs need it, on top of the database and ports mise already provides (see the e2e task in mise.toml):
// - plain-HTTP cookie, as in development;
// - the Vite proxy (loopback) is a trusted proxy, so a spec can say which network address it comes from with
//   X-Forwarded-For. Every test uses its own address, which keeps the per-address limits (creation, wrong tries) from
//   coupling tests to each other or to earlier runs. The limits themselves stay what the product says.
// The database and cache are a scratch pair that scripts/e2e.mjs creates, migrates and drops around the run; the backends
// below read them from the environment it passes on, and connect as the restricted application role.
const backendEnv = {
  HOMEGANIZR_SESSION_COOKIE_SECURE: "false",
  HOMEGANIZR_HTTP_TRUSTED_PROXIES: "127.0.0.1/32,::1/128",
  HOMEGANIZR_LOG_LEVEL: "warn",
  HOMEGANIZR_PUBLIC_WEB_ORIGIN: `http://localhost:${port}`,
  HOMEGANIZR_SMTP_ADDR: `localhost:${process.env.MAILPIT_SMTP_PORT ?? 1025}`,
  HOMEGANIZR_SMTP_MODE: "mailpit",
  HOMEGANIZR_SMTP_FROM: "homeganizr@example.test",
  HOMEGANIZR_SMTP_USERNAME: "",
  HOMEGANIZR_SMTP_PASSWORD: "",
  // The specs share one server, so the invite mail limit for the whole deployment must not make an unrelated spec fail.
  // The limits for one household stay at their defaults.
  HOMEGANIZR_INVITES_DEPLOYMENT_MAIL_LIMIT: "100000",
};

// Browsers live in node_modules (PLAYWRIGHT_BROWSERS_PATH=0, set by the npm scripts), never in a global location.
export default defineConfig({
  testDir: "./e2e",
  outputDir: "./test-results",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // In CI one retry, so that a timing flake does not cost a whole re-run. A spec that passed only on its retry stays
  // visible: the merged report names it (the workflow puts it in the job summary) and its trace is kept. Locally: no retries.
  retries: process.env.CI ? 1 : 0,
  // In CI each shard writes a blob report (blob-report/); the e2e workflow merges the shards' blobs into one HTML and JSON
  // report. Locally only the list.
  reporter: process.env.CI ? [["list"], ["blob"]] : [["list"]],
  use: {
    trace: process.env.CI ? "on-first-retry" : "off",
    baseURL: `http://localhost:${port}`,
    ...devices["Desktop Chrome"],
    // The browser language is pinned, so the specs read English whatever the machine is set to.
    locale: "en-US",
  },
  webServer: [
    {
      command: `${backendBinary} serve`,
      url: `http://localhost:${backendPort}/api/v1/health`,
      env: {
        ...backendEnv,
        HOMEGANIZR_ADDR: `127.0.0.1:${backendPort}`,
        HOMEGANIZR_METRICS_ADDR: "127.0.0.1:0",
        HOMEGANIZR_HOUSEHOLDS_CREATION_OPEN: "true",
      },
      reuseExistingServer: false,
      timeout: 180_000,
    },
    {
      // A second server with household creation closed by the operator, for the specs that check what a person sees then.
      command: `${backendBinary} serve`,
      url: `http://localhost:${closedPort}/api/v1/health`,
      env: {
        ...backendEnv,
        HOMEGANIZR_ADDR: `127.0.0.1:${closedPort}`,
        HOMEGANIZR_METRICS_ADDR: "127.0.0.1:0",
        HOMEGANIZR_HOUSEHOLDS_CREATION_OPEN: "false",
      },
      reuseExistingServer: false,
      timeout: 180_000,
    },
    {
      // --bypass-lock: a `mise run dev` of the same checkout may be running; this server has its own port and backend.
      command: `npm run dev -- --port ${port} --strictPort --bypass-lock`,
      url: `http://localhost:${port}/signin`,
      env: { HOMEGANIZR_BACKEND_URL: `http://127.0.0.1:${backendPort}` },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: "exec node e2e/serve-release.mjs",
      url: `http://localhost:${releasePort}/signin`,
      env: {
        HOMEGANIZR_BACKEND_URL: `http://127.0.0.1:${backendPort}`,
        HOMEGANIZR_VERSION: "v1.0.0",
      },
      gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
