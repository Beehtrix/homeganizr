import { useLayoutEffect } from "react";
import { render } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from "react-router";
import { vi } from "vitest";
import { App } from "../App";
import type { components } from "../api/gen/schema";
import { zSchedule, zTaskInput } from "../api/gen/zod.gen";
import { createQueryClient } from "../lib/query-client";
import { openSettings } from "./agents";

export type Me = components["schemas"]["Me"];

export const sam: Me = {
  version: 1,
  member: {
    id: "0198a000-0000-7000-8000-000000000001",
    name: "Sam",
    email: "sam@example.com",
    colour: "yellow",
    language: "en",
    time_format: "h12",
    owner: true,
  },
  household: { id: "0198a000-0000-7000-8000-000000000002", time_zone: "Europe/Paris" },
};

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

export const notSignedIn = () => json(401, { code: "not_signed_in", message: "Sign in first." });

export const confirmationRequested = () => new Response(null, { status: 202 });

type Handler = (request: Request) => Response | Promise<Response>;

type Schemas = components["schemas"];

/**
 * The bodies the contract accepts, one entry per operation the app sends a body with. Each lists every property of the
 * contract's request schema, typed from it: a property added to, removed from or renamed in `api/openapi.yaml` is a type
 * error here (after `mise run generate`) until this table follows, and a request the app sends that does not match is a
 * violation, which fails the test. A value is "string", "strings" (a list of strings), or the list of the strings the contract allows.
 */
const bodyShapes = {
  "POST /api/v1/household-confirmations": {
    name: "string",
    email: "string",
    password: "string",
    time_zone: "string",
  } satisfies Record<keyof Schemas["HouseholdSignup"], "string">,
  "POST /api/v1/household-confirmations/confirm": {
    token: "string",
    password: "string",
  } satisfies Record<keyof Schemas["ConfirmHouseholdRequest"], "string">,
  "POST /api/v1/invite-acceptances": {
    token: "string",
    password: "string",
  } satisfies Record<keyof Schemas["AcceptInviteRequest"], "string">,
  "POST /api/v1/password-reset-requests": {
    email: "string",
  } satisfies Record<keyof Schemas["PasswordResetRequest"], "string">,
  "POST /api/v1/password-resets": {
    token: "string",
    password: "string",
  } satisfies Record<keyof Schemas["PasswordResetCompletion"], "string">,
  "POST /api/v1/invites": {
    name: "string",
    email: "string",
    password: "string",
  } satisfies Record<keyof Schemas["CreateInviteRequest"], "string">,
  "POST /api/v1/session": {
    email: "string",
    password: "string",
  } satisfies Record<keyof Schemas["SignInRequest"], "string">,
  "POST /api/v1/rooms": {
    name: "string",
  } satisfies Record<keyof Schemas["CreateRoomRequest"], "string">,
  "PATCH /api/v1/rooms/{roomId}": {
    name: "string",
  } satisfies Record<keyof Schemas["RenameRoomRequest"], "string">,
  "PUT /api/v1/room-order": {
    roomIds: "strings",
  } satisfies Record<keyof Schemas["ReorderRoomsRequest"], "strings">,
  "PATCH /api/v1/me": {
    language: ["en", "fr", "es"] satisfies Schemas["Language"][],
    time_format: ["h12", "h24"] satisfies Schemas["TimeFormat"][],
  } satisfies Record<keyof Schemas["UpdateMeRequest"], "string" | string[]>,
  "PATCH /api/v1/household": {
    time_zone: "string",
  } satisfies Record<keyof Schemas["UpdateHouseholdRequest"], "string">,
  // Properties these may leave out are listed in `optionalBodies`.
  "PATCH /api/v1/agent-settings": {
    enabled: "boolean",
    switch_off: "strings",
    switch_on: "strings",
  } satisfies Record<keyof Schemas["UpdateAgentSettingsRequest"], "boolean" | "strings">,
  "POST /api/v1/agent-tokens": {
    name: "string",
    password: "string",
    access: ["read", "read_write"] satisfies Schemas["AgentAccess"][],
    tools: "strings",
    lifetime_days: [30, 90, 365] satisfies NonNullable<Schemas["CreateAgentTokenRequest"]["lifetime_days"]>[],
  } satisfies Record<keyof Schemas["CreateAgentTokenRequest"], "string" | "strings" | readonly (string | number)[]>,
} as const;

/** Properties a body may leave out, by operation (the contract's optional ones). */
const optionalBodies: Record<string, readonly string[]> = {
  "PATCH /api/v1/me": ["language", "time_format"],
  "PATCH /api/v1/agent-settings": ["enabled", "switch_off", "switch_on"],
  "POST /api/v1/agent-tokens": ["tools", "lifetime_days"],
};

const taskInputProperties = ["title", "notes", "schedule", "miss_policy", "assignee_id", "room_id", "time_of_day"];

/** What is wrong with a request body against the contract, or null. */
function bodyProblem(key: string, body: unknown): string | null {
  if (key === "POST /api/v1/schedule/preview") {
    const parsed = zSchedule.safeParse(body);
    return parsed.success
      ? null
      : `${key}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`;
  }
  // A task's definition is nested, so it is held to the contract's own schema (generated with the types).
  if (key === "POST /api/v1/tasks" || /^PUT \/api\/v1\/tasks\/[^/]+$/.test(key)) {
    const parsed = zTaskInput.safeParse(body);
    if (!parsed.success)
      return `${key}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`;
    const extra = Object.keys(body as object).filter((name) => !taskInputProperties.includes(name));
    return extra.length ? `${key}: the contract has no property ${extra.map((name) => `"${name}"`).join(", ")}` : null;
  }
  // A path with an id in it is looked up by its template: "PATCH /api/v1/rooms/<id>" is "PATCH /api/v1/rooms/{roomId}".
  const shape = (
    bodyShapes as Record<string, Record<string, "string" | "strings" | "boolean" | readonly (string | number)[]>>
  )[key.replace(/\/rooms\/[^/]+$/, "/rooms/{roomId}")];
  if (!shape) return body === undefined ? null : `${key} is not an operation of the contract that takes a body`;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return `${key}: the body is not an object`;
  const sent = body as Record<string, unknown>;
  if (key === "PATCH /api/v1/me" && Object.keys(sent).length === 0)
    return `${key}: at least one preference is required`;
  if (key === "PATCH /api/v1/agent-settings" && Object.keys(sent).length === 0)
    return `${key}: at least one setting is required`;
  if (key === "POST /api/v1/agent-tokens" && Array.isArray(sent.tools) && sent.tools.length === 0)
    return `${key}: tools needs at least one tool, or none sent`;
  if (
    (key === "POST /api/v1/invites" || key === "POST /api/v1/agent-tokens") &&
    (typeof sent.password !== "string" || [...sent.password].length < 1 || [...sent.password].length > 256)
  )
    return `${key}: the password is asked for again, 1 to 256 characters`;
  for (const [name, type] of Object.entries(shape)) {
    const value = sent[name];
    if (value === undefined) {
      if (optionalBodies[key]?.includes(name)) continue;
      return `${key}: property "${name}" is required`;
    }
    if (type === "boolean") {
      if (typeof value !== "boolean") return `${key}: property "${name}" must be true or false`;
      continue;
    }
    if (type === "strings") {
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
        return `${key}: property "${name}" must be a list of strings`;
      continue;
    }
    if (typeof type !== "string" && type.some((allowed) => typeof allowed === "number")) {
      if (typeof value !== "number" || !type.includes(value))
        return `${key}: property "${name}" must be one of ${type.join(", ")}`;
      continue;
    }
    if (typeof value !== "string") return `${key}: property "${name}" must be a string`;
    if (type !== "string" && !(type as readonly (string | number)[]).includes(value))
      return `${key}: property "${name}" must be one of ${type.join(", ")}`;
  }
  const extra = Object.keys(sent).filter((name) => !(name in shape));
  return extra.length ? `${key}: the contract has no property ${extra.map((name) => `"${name}"`).join(", ")}` : null;
}

/**
 * Stands in for the server: `handlers` maps "METHOD /path" to an answer. `requests` lists what was asked, as
 * "METHOD /path", and `bodies` the JSON bodies sent.
 *
 * It holds the app to the contract: a request body that does not fit the contract's schema, or a request nobody
 * answers for (the contract has no such call, or the test did not expect it), is answered with an error and counted in
 * `violations`; `restore()` throws when there are any, so that the test fails. Aborting a request, as the query cache does
 * when it cancels a question, rejects it like a browser would.
 */
export function mockServer(handlers: Record<string, Handler>) {
  const requests: string[] = [];
  const bodies: Record<string, unknown[]> = {};
  const violations: string[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const request = input as Request;
    const key = `${request.method} ${new URL(request.url).pathname}`;
    requests.push(key);
    if (request.method !== "GET") {
      const text = await request.clone().text();
      const body: unknown = text ? JSON.parse(text) : undefined;
      (bodies[key] ??= []).push(body);
      const problem = bodyProblem(key, body);
      if (problem) {
        violations.push(problem);
        return json(400, { code: "invalid_request", message: problem } satisfies Schemas["Error"]);
      }
    }
    const handler = handlers[key];
    if (!handler) {
      violations.push(`${key} was not expected`);
      return json(404, { code: "not_found", message: "Not found." } satisfies Schemas["Error"]);
    }
    const answer = Promise.resolve(handler(request));
    return new Promise<Response>((resolve, reject) => {
      const abort = () => reject(new DOMException("The operation was aborted.", "AbortError"));
      if (request.signal.aborted) return abort();
      request.signal.addEventListener("abort", abort, { once: true });
      answer.then(resolve, reject);
    });
  });
  return {
    requests,
    bodies,
    violations,
    restore: () => {
      spy.mockRestore();
      if (violations.length) throw new Error(`the app broke the contract:\n${violations.join("\n")}`);
    },
  };
}

/** A server where `me` is signed in (or nobody is, with null) and household creation is open or not. */
export function mockSession(me: Me | null, extra: Record<string, Handler> = {}, creationOpen = true) {
  return mockServer({
    "GET /api/v1/me": () => (me ? json(200, me) : notSignedIn()),
    "GET /api/v1/household-creation": () => json(200, { open: creationOpen }),
    // Every House screen asks for the rooms and the members (and the owner for the waiting invites); a test about them
    // says what they are.
    "GET /api/v1/rooms": () => json(200, []),
    "GET /api/v1/members": () =>
      json(
        200,
        me ? [{ id: me.member.id, name: me.member.name, colour: me.member.colour, owner: me.member.owner }] : [],
      ),
    "GET /api/v1/invites": () => json(200, []),
    // Every House screen also asks for the household's limits on agents and the member's own tokens.
    "GET /api/v1/agent-settings": () => json(200, openSettings),
    "GET /api/v1/agent-tokens": () => json(200, []),
    // And for the member's own devices.
    "GET /api/v1/devices": () => json(200, []),
    // Signing in lands on Now: nothing is planned unless a test says what is.
    "GET /api/v1/now": () =>
      json(200, { today: "2026-12-02", due_today: [], still_open: [], any_time: [] } satisfies Schemas["Now"]),
    // Upcoming likewise: nothing is planned unless a test says what is.
    "GET /api/v1/upcoming": () =>
      json(200, {
        today: "2026-12-02",
        from: "2026-12-03",
        to: "2027-01-06",
        tasks: [],
        days: [],
      } satisfies Schemas["Upcoming"]),
    // All tasks likewise.
    "GET /api/v1/tasks": () =>
      json(200, { today: "2026-12-02", running: [], paused: [] } satisfies Schemas["TaskList"]),
    ...extra,
  });
}

/** `entry` is a path, or a path with the router state the app would have left (where the person was going). */
export function renderApp(entry: string | { pathname: string; state: unknown }) {
  const client = createQueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
  let navigate: NavigateFunction;
  function NavigationControl() {
    const navigateTo = useNavigate();
    useLayoutEffect(() => {
      navigate = navigateTo;
    }, [navigateTo]);
    return null;
  }
  let where = "";
  function LocationProbe() {
    const { pathname, search } = useLocation();
    where = pathname + search;
    return null;
  }
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <LocationProbe />
        <App />
        <NavigationControl />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { client, navigate: (to: string) => navigate(to), back: () => navigate(-1), location: () => where, ...view };
}
