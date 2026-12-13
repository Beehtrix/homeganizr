/// <reference types="vitest/config" />
import { execSync } from "node:child_process";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const backend = process.env.HOMEGANIZR_BACKEND_URL ?? "http://localhost:8080";
// WEB_PORT is set per worktree (mise run worktree:env); 5173 in the main checkout.
const port = Number(process.env.WEB_PORT ?? 5173);
// Strict only when WEB_PORT is set (a worktree owns its port); the main checkout may fall back to the next free one.
const strictPort = process.env.WEB_PORT !== undefined;

/**
 * The version of a build, as the backend gets its own (mise run build: `git describe --tags --always --dirty`, "dev" when
 * there is no git). HOMEGANIZR_VERSION overrides it, for a build made outside a checkout. The dev server has none: "dev".
 */
function appVersion(): string {
  const given = process.env.HOMEGANIZR_VERSION?.trim();
  if (given) return given;
  try {
    return (
      execSync("git describe --tags --always --dirty", {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || "dev"
    );
  } catch {
    return "dev";
  }
}

export default defineConfig(({ command }) => ({
  define: { __APP_VERSION__: JSON.stringify(command === "build" ? appVersion() : "dev") },
  plugins: [react()],
  server: {
    port,
    strictPort,
    // ws: the live connection (/api/v1/live) is a WebSocket; the proxy upgrades it and passes the page's own Origin and Host on.
    // /mcp is the agent endpoint, shown on House as the address to give an agent, so it has to work through this server too.
    proxy: { "/api": { target: backend, ws: true }, "/mcp": { target: backend } },
  },
  test: {
    environment: "jsdom",
    globals: true,
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test-setup.ts"],
  },
}));
