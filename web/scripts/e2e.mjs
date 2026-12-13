// Runs the Playwright specs against a scratch database and cache (scripts/scratch.mjs): created and migrated first,
// dropped at the end, whatever the result. Arguments go on to `playwright test`.
import { spawn, spawnSync } from "node:child_process";
import { createScratch } from "./scratch.mjs";

// The backend is built once, here, and playwright.config.ts starts the binary for both servers. Built at the start of
// every run (Go's build cache makes that quick), so the binary is never older than the source. bin/ is git-ignored.
// The version is what the live-version spec expects from the first server; the second one is only read for household creation.
const build = spawnSync(
  "go",
  ["build", "-ldflags", "-X main.version=v1.1.0", "-o", "../bin/homeganizr-e2e", "./cmd/homeganizr"],
  { cwd: new URL("../../backend/", import.meta.url).pathname, stdio: "inherit" },
);
if (build.status !== 0) {
  console.error("e2e: building the backend failed");
  process.exit(build.status ?? 1);
}

const scratch = await createScratch("homeganizr_e2e");
let child;
const stop = (signal) => () => child?.kill(signal);
process.on("SIGINT", stop("SIGINT"));
process.on("SIGTERM", stop("SIGTERM"));

const code = await new Promise((resolve) => {
  child = spawn("npx", ["playwright", "test", ...process.argv.slice(2)], {
    cwd: new URL("../", import.meta.url).pathname,
    stdio: "inherit",
    env: { ...process.env, ...scratch.env, PLAYWRIGHT_BROWSERS_PATH: "0" },
  });
  child.once("error", () => resolve(1));
  child.once("exit", (status, signal) => resolve(status ?? (signal ? 1 : 0)));
});
scratch.drop();
process.exit(code);
