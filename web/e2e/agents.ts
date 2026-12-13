import { setTimeout as sleep } from "node:timers/promises";
import type { APIRequestContext, Browser, BrowserContext, Locator, Page, Route } from "@playwright/test";
import { invite, join, waitForInviteMail } from "./invites";
import { inScratchDatabase } from "./tasks";
import { expect, newBrowserContext, password, uniqueEmail, words, type Member } from "./support";

/**
 * Helpers for the specs about agent access: the agent endpoint spoken to as a plain JSON-RPC client, the House
 * "Agents" panel as a person uses it, and the few things only the scratch database can arrange.
 *
 * A token is a secret. These helpers keep it in memory only: it is never written to a file, a log, an attachment name
 * or an assertion message, and a failed request is re-thrown without the call log that Playwright would attach (which
 * lists the request headers, the Authorization header with them).
 */

export type Tokens = {
  secret: string;
  token: { id: string; name: string; access: "read" | "read_write"; tools: string[]; state: string };
};

/** The one place a person writes the lifetime the product offers. */
export type Lifetime = 30 | 90 | 365;

/** Makes a token through the API, as the signed-in member of the context. Retries when the per-member write limit says wait. */
export async function makeToken(
  request: APIRequestContext,
  options: {
    name?: string;
    access?: "read" | "read_write";
    lifetime?: Lifetime;
    tools?: string[];
    /** The member's own password, asked again: every spec member has `password` from `./support`. */
    password?: string;
  } = {},
): Promise<Tokens> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await request.post("/api/v1/agent-tokens", {
      data: {
        password: options.password ?? password,
        name: options.name ?? "Kitchen assistant",
        access: options.access ?? "read_write",
        lifetime_days: options.lifetime ?? 90,
        ...(options.tools ? { tools: options.tools } : {}),
      },
    });
    if (response.status() === 429) {
      await sleep(Math.min(7_000, Number(response.headers()["retry-after"] ?? 6) * 1_000));
      continue;
    }
    expect(response.status(), "a token is made").toBe(201);
    return (await response.json()) as Tokens;
  }
  throw new Error("the token limit per member kept asking to wait");
}

/**
 * Hides a token shown on a screen. A failing test keeps a snapshot of its page (test-results/.../error-context.md), and
 * the token's text field is in it; call this where a failure can happen with a token on a page.
 */
export async function scrubTokens(...pages: Page[]) {
  for (const page of pages) {
    await page
      .evaluate(() => {
        for (const input of document.querySelectorAll("input"))
          if (input.value.startsWith("hgz_")) input.value = "[token hidden]";
      })
      .catch(() => undefined);
  }
}

/** What a JSON-RPC answer holds: read by its keys in the specs, which assert what they read. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export type Answer = { status: number; headers: Record<string, string>; body: Json };

/** One JSON-RPC message to /mcp. `secret` null sends no Authorization header. */
export async function rpc(
  request: APIRequestContext,
  secret: string | null,
  method: string,
  params?: object,
  id = 1,
): Promise<Answer> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (secret !== null) headers.Authorization = `Bearer ${secret}`;
  try {
    const response = await request.post("/mcp", {
      headers,
      data: { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) },
    });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: response.status(), headers: response.headers(), body };
  } catch {
    // Never `error.message`: Playwright's call log in it holds the request headers.
    throw new Error(`the request to /mcp ${method} failed`);
  }
}

/** A request to the HTTP API with the token as its only credential (it must be refused). Failures are re-thrown without the call log. */
export async function apiWithToken(
  request: APIRequestContext,
  secret: string,
  method: "get" | "post",
  path: string,
  data?: object,
): Promise<{ status: number; body: Json }> {
  try {
    const response = await request[method](path, {
      headers: { Authorization: `Bearer ${secret}` },
      ...(data ? { data } : {}),
    });
    return { status: response.status(), body: await response.json().catch(() => null) };
  } catch {
    throw new Error(`the request to ${path} failed`);
  }
}

/** The tools the endpoint lists for this token (or for nobody). */
export async function toolNames(request: APIRequestContext, secret: string | null): Promise<string[]> {
  const answer = await rpc(request, secret, "tools/list");
  expect(answer.status, "tools/list answers").toBe(200);
  return (answer.body.result.tools as { name: string }[]).map((tool) => tool.name);
}

/** What a tool call came back with: the result's structured content, and whether it is a refusal (a tool result with isError). */
export type Called = { status: number; isError: boolean; data: Json; code?: string; protocolError?: Json };

export async function callTool(
  request: APIRequestContext,
  secret: string | null,
  name: string,
  args: object = {},
): Promise<Called> {
  const answer = await rpc(request, secret, "tools/call", { name, arguments: args });
  const result = answer.body?.result;
  if (!result)
    return {
      status: answer.status,
      isError: true,
      data: answer.body,
      code: answer.body?.code,
      protocolError: answer.body?.error,
    };
  const text: unknown = result.content?.[0]?.text;
  let data = result.structuredContent ?? null;
  if (data === null && typeof text === "string") {
    try {
      data = JSON.parse(text);
    } catch {
      data = text; // a result with no body says "No content."
    }
  }
  return {
    status: answer.status,
    isError: result.isError === true,
    data,
    code: result.isError ? data?.code : undefined,
  };
}

export const noDate = { schedule: { kind: "oneOff", when: { mode: "noDate" } } };

/** The tool arguments for a task with no date. */
export const newTaskArgs = (title: string) => ({ body: { title, ...noDate } });

/** Makes the token's life already over, in the scratch database: the one honest way to get an expired token. */
export function expireToken(tokenId: string) {
  if (!/^[0-9a-f-]{36}$/.test(tokenId)) throw new Error("not a token id");
  inScratchDatabase(
    (database) => `BEGIN;
DO $$
DECLARE changed integer;
BEGIN
  IF current_database() <> '${database}' THEN RAISE EXCEPTION 'wrong database %', current_database(); END IF;
  UPDATE agent_tokens SET created_at = now() - interval '3 days', expires_at = now() - interval '1 day' WHERE id = '${tokenId}';
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN RAISE EXCEPTION 'expected one token, changed %', changed; END IF;
END $$;
COMMIT;
`,
  );
}

/** Invites a second member of the owner's household and has them join in a browser context of their own. */
export async function addMemberWindow(
  owner: BrowserContext,
  browser: Browser,
  viewport: { width: number; height: number },
  name = "Ben",
) {
  const email = uniqueEmail(name.toLowerCase());
  await invite(owner.request, name, email);
  const mail = await waitForInviteMail(email);
  const context = await newBrowserContext(browser, { viewport });
  const page = await context.newPage();
  await join(page, mail.link!, "ben has a long password");
  const me = (await (await page.request.get("/api/v1/me")).json()) as { member: { id: string } };
  const member: Member = { name, email, password: "ben has a long password", id: me.member.id };
  return { context, page, member };
}

/** A switch or a key of a group is a hidden input inside its label: a finger or mouse presses the label. */
export const press = (control: Locator) => control.locator("xpath=ancestor::label").click();

type Language = "en" | "fr" | "es";

/**
 * The House screen's "Agents" panel and, in `limits`, the "Household" panel that holds the household's limits on agents
 * (the switches for the owner, the words for everyone else). `language` names the catalogue the labels come from.
 */
export function agentsPanel(page: Page, language: Language = "en") {
  const root = page.getByRole("region", { name: words(language, "agents.title"), exact: true });
  const limits = page.getByRole("region", { name: words(language, "household.title"), exact: true });
  const w = (key: string, values: Record<string, string> = {}) =>
    Object.entries(values).reduce((text, [k, v]) => text.split(`{{${k}}}`).join(v), words(language, key));
  return {
    root,
    limits,
    w,
    master: limits.getByRole("switch", { name: words(language, "agents.limits.masterSwitch"), exact: true }),
    offLine: limits.getByText(words(language, "agents.limits.offLine"), { exact: true }),
    onLine: limits.getByText(words(language, "agents.limits.onLine"), { exact: true }),
    chooseLimits: limits.getByRole("button", { name: words(language, "agents.limits.chooseTools"), exact: true }),
    seeLimits: limits.getByRole("button", { name: words(language, "agents.limits.seeTools"), exact: true }),
    tool: (key: string) => page.getByRole("switch", { name: words(language, `agents.tools.${key}`), exact: true }),
    row: (name: string) => root.locator("li[data-row^='token:']").filter({ hasText: name }),
    nameField: root.getByRole("textbox", { name: words(language, "agents.form.nameLabel"), exact: true }),
    passwordField: root.getByLabel(words(language, "passwordAgain.label"), { exact: true }),
    createKey: root.getByRole("button", { name: words(language, "agents.form.createKey"), exact: true }),
    toolsKey: root.getByRole("button", { name: words(language, "agents.form.chooseTools"), exact: true }),
    tokenField: root.getByRole("textbox", { name: words(language, "agents.once.tokenLabel"), exact: true }),
    addressField: root.getByRole("textbox", { name: words(language, "agents.once.addressLabel"), exact: true }),
    copyKey: root.getByRole("button", { name: words(language, "agents.once.copyKey"), exact: true }),
    doneKey: root.getByRole("button", { name: words(language, "agents.once.doneKey"), exact: true }),
    access: (key: "read" | "readWrite") =>
      root.getByRole("radio", { name: words(language, `agents.tokens.${key}`), exact: true }),
    days: (key: "days30" | "days90" | "year1") =>
      root.getByRole("radio", { name: words(language, `agents.form.${key}`), exact: true }),
  };
}

export const houseHeading = (language: Language = "en") => words(language, "screens.house.title");

/** Holds the answer to every request matching `pattern` and `method` until `release()`, and says when the first has been caught. */
export async function holdRequests(page: Page, pattern: string, method: string) {
  let release: () => void = () => undefined;
  const open = new Promise<void>((resolve) => (release = resolve));
  let caught: () => void = () => undefined;
  const first = new Promise<void>((resolve) => (caught = resolve));
  const held: Route[] = [];
  await page.route(pattern, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    held.push(route);
    caught();
    await open;
    await route.continue();
  });
  return { caught: first, release: () => release(), held: () => held.length };
}
