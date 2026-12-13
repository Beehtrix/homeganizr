import { setTimeout as sleep } from "node:timers/promises";
import { addMemberWindow, apiWithToken, callTool, expireToken, makeToken, newTaskArgs, rpc, toolNames } from "./agents";
import { createMember, expect, newBrowserContext, test } from "./support";
import {
  calmTimeZone,
  computer,
  createTask,
  createRoom,
  letDaysPass,
  now,
  observeLive,
  openNow,
  phone,
  signedIn,
  titles,
} from "./tasks";

/**
 * An agent speaks to /mcp with a token made during the run. The token lives in a variable and nowhere else: no file,
 * no snapshot, no attachment, no console line (see agents.ts). Every call goes through the `request` fixture, which has
 * no cookies, so what these specs prove is what the Bearer header alone does.
 */

const reading = [
  "get_now",
  "get_upcoming",
  "list_tasks",
  "get_task",
  "list_rooms",
  "list_members",
  "get_me",
  "preview_schedule",
];
const changing = [
  "create_task",
  "update_task",
  "pause_task",
  "resume_task",
  "delete_task",
  "complete_occurrence",
  "discard_occurrence",
  "undo_occurrence",
  "create_room",
  "rename_room",
  "reorder_rooms",
  "delete_room",
  "update_me",
];

/** Words the product never shows about occurrences. (`still_open` is the name of Now's own list, so it is not one.) */
const blame = /missed|discarded|expired|superseded/i;

test.describe("the agent endpoint and a member's token", () => {
  test("lists the member tools for a read-and-write token, and only health for nobody", async ({
    context,
    request,
  }) => {
    await createMember(context.request, { name: "Olive", timeZone: calmTimeZone() });
    const made = await makeToken(context.request, { access: "read_write" });

    const withToken = await toolNames(request, made.secret);
    expect(withToken).toEqual(expect.arrayContaining([...reading, ...changing, "get_health"]));
    expect(withToken).toHaveLength(reading.length + changing.length + 1);

    // No header: only the public health tool; a member tool answers not_signed_in
    expect(await toolNames(request, null)).toEqual(["get_health"]);
    const anonymous = await callTool(request, null, "get_now");
    expect(anonymous.isError).toBe(true);
    expect(anonymous.code).toBe("not_signed_in");

    // A browser session is not an agent: the cookie does nothing at /mcp
    const withCookie = await context.request.post("/mcp", {
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      data: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(((await withCookie.json()).result.tools as { name: string }[]).map((tool) => tool.name)).toEqual([
      "get_health",
    ]);
  });

  test("a read-only token reads, and every tool that changes something is absent and refused", async ({
    context,
    request,
  }) => {
    await createMember(context.request, { name: "Olive", timeZone: calmTimeZone() });
    const made = await makeToken(context.request, { access: "read" });
    const names = await toolNames(request, made.secret);
    for (const tool of reading) expect(names, tool).toContain(tool);
    for (const tool of changing) expect(names, tool).not.toContain(tool);
    expect((await callTool(request, made.secret, "get_now")).isError).toBe(false);
    const refused = await callTool(request, made.secret, "create_task", newTaskArgs("Should not exist"));
    expect(refused).toMatchObject({ isError: true, code: "tool_not_on_token" });
    const list = await callTool(request, made.secret, "list_tasks");
    expect(JSON.stringify(list.data)).not.toContain("Should not exist");
  });

  test("a token with chosen tools never has the others", async ({ context, request }) => {
    await createMember(context.request, { name: "Olive", timeZone: calmTimeZone() });
    const made = await makeToken(context.request, { access: "read_write", tools: ["get_now", "create_task"] });
    expect((await toolNames(request, made.secret)).sort()).toEqual(["create_task", "get_health", "get_now"]);
    expect(await callTool(request, made.secret, "list_rooms")).toMatchObject({
      isError: true,
      code: "tool_not_on_token",
    });
  });

  test("a token that is revoked, expired or made up is refused with one and the same answer", async ({
    context,
    request,
  }) => {
    await createMember(context.request, { name: "Olive", timeZone: calmTimeZone() });
    const live = await makeToken(context.request, { name: "Live one" });
    const revoked = await makeToken(context.request, { name: "Revoked one" });
    const expired = await makeToken(context.request, { name: "Expired one" });
    expect((await callTool(request, revoked.secret, "get_now")).isError).toBe(false);
    expect((await context.request.delete(`/api/v1/agent-tokens/${revoked.token.id}`)).status()).toBe(204);
    expireToken(expired.token.id);

    const garbage = await rpc(request, "hgz_not-a-real-token-at-all", "tools/list");
    const answers = [
      garbage,
      await rpc(request, revoked.secret, "tools/list"),
      await rpc(request, expired.secret, "tools/list"),
    ];
    for (const answer of answers) {
      expect(answer.status).toBe(401);
      expect(answer.headers["www-authenticate"]).toContain("invalid_token");
      expect(answer.body.code).toBe("invalid_token");
      // the same words in every case, so nothing says which it was
      expect(answer.body).toEqual(garbage.body);
    }
    // a tool call is refused the same way, not only the list
    expect((await rpc(request, revoked.secret, "tools/call", { name: "get_now", arguments: {} })).status).toBe(401);
    // the token that is still good works
    expect((await callTool(request, live.secret, "get_now")).isError).toBe(false);
  });

  test("a token is refused on the HTTP API", async ({ context, request }) => {
    await createMember(context.request, { name: "Olive", timeZone: calmTimeZone() });
    const made = await makeToken(context.request, { access: "read_write" });
    for (const path of ["/api/v1/me", "/api/v1/now", "/api/v1/agent-tokens", "/api/v1/agent-settings"]) {
      const answer = await apiWithToken(request, made.secret, "get", path);
      expect(answer.status, path).toBe(401);
      expect(answer.body.code, path).toBe("not_signed_in");
    }
    const write = await apiWithToken(request, made.secret, "post", "/api/v1/agent-tokens", {
      name: "x",
      access: "read",
      lifetime_days: 30,
    });
    expect(write.status).toBe(401);
  });

  test("wrong tokens are limited per network address: past the limit the answer asks to wait, and another address is unaffected", async ({
    request,
    context,
    playwright,
    baseURL,
  }) => {
    await createMember(context.request, { name: "Olive", timeZone: calmTimeZone() });
    const good = await makeToken(context.request, { access: "read_write" });
    const statuses: number[] = [];
    let limited = 0;
    let retryAfter: string | undefined;
    for (let attempt = 0; attempt < 30; attempt++) {
      const answer = await rpc(request, `hgz_wrong-${attempt}`, "tools/list");
      expect([401, 429]).toContain(answer.status);
      statuses.push(answer.status);
      if (answer.status === 429) {
        limited++;
        retryAfter = answer.headers["retry-after"];
        expect(answer.body.code).toBe("too_many_requests");
      }
    }
    expect(limited).toBeGreaterThan(0);
    // before the limit a wrong token is a plain 401; only a failed use past it is asked to wait
    expect(statuses.slice(0, 15).every((status) => status === 401)).toBe(true);
    expect(Number(retryAfter)).toBeGreaterThan(0);
    // a valid token is always accepted, from the very address that is over the limit
    expect((await rpc(request, "hgz_still-wrong", "tools/list")).status).toBe(429);
    expect((await callTool(request, good.secret, "get_now")).isError).toBe(false);
    expect(await toolNames(request, good.secret)).toContain("create_task");
    // somebody else, elsewhere, is not slowed down
    const elsewhere = await playwright.request.newContext({
      baseURL,
      extraHTTPHeaders: { "X-Forwarded-For": "10.99.88.77" },
    });
    try {
      expect((await rpc(elsewhere, "hgz_one-more-wrong", "tools/list")).status).toBe(401);
    } finally {
      await elsewhere.dispose();
    }
  });
});

test.describe("the owner's limits reach every token at once", () => {
  test("a tool switched off is absent and refused with tool_disabled; agent access off is agent_access_off; back on, the same token works again", async ({
    context,
    request,
  }) => {
    await createMember(context.request, { name: "Olive", timeZone: calmTimeZone() });
    const made = await makeToken(context.request, { access: "read_write" });
    // Changes to agent access count together per member (a burst of 5, then one every 6 seconds): wait when asked to.
    const settings = async (body: object) => {
      for (;;) {
        const response = await context.request.patch("/api/v1/agent-settings", { data: body });
        if (response.status() !== 429) return response;
        await sleep(Math.min(7_000, Number(response.headers()["retry-after"] ?? 6) * 1_000));
      }
    };

    expect((await callTool(request, made.secret, "list_rooms")).isError).toBe(false);
    expect((await settings({ switch_off: ["list_rooms", "delete_task"] })).status()).toBe(200);
    const names = await toolNames(request, made.secret);
    expect(names).not.toContain("list_rooms");
    expect(names).not.toContain("delete_task");
    expect(names).toContain("create_task");
    expect(await callTool(request, made.secret, "list_rooms")).toMatchObject({ isError: true, code: "tool_disabled" });
    expect(
      await callTool(request, made.secret, "delete_task", { taskId: "0198e000-0000-7000-8000-000000000009" }),
    ).toMatchObject({ isError: true, code: "tool_disabled" });
    expect((await callTool(request, made.secret, "get_now")).isError).toBe(false);

    // Agent access off: nothing of the household is on offer, whatever the tool, and the refusal says why
    expect((await settings({ enabled: false })).status()).toBe(200);
    expect(await toolNames(request, made.secret)).toEqual(["get_health"]);
    expect(await callTool(request, made.secret, "get_now")).toMatchObject({ isError: true, code: "agent_access_off" });
    expect(await callTool(request, made.secret, "create_task", newTaskArgs("While off"))).toMatchObject({
      isError: true,
      code: "agent_access_off",
    });
    // the token is not revoked: the member still sees it and can still make another
    const tokens = (await (await context.request.get("/api/v1/agent-tokens")).json()) as { state: string }[];
    expect(tokens.map((token) => token.state)).toEqual(["active"]);
    expect(await makeToken(context.request, { name: "Made while off", access: "read" })).toBeTruthy();

    // Back on: the same token has back exactly what it had, minus the tool still switched off
    expect((await settings({ enabled: true })).status()).toBe(200);
    expect(await toolNames(request, made.secret)).not.toContain("delete_task");
    expect((await callTool(request, made.secret, "get_now")).isError).toBe(false);
    expect((await callTool(request, made.secret, "create_task", newTaskArgs("After on"))).isError).toBe(false);
    expect((await settings({ switch_on: ["list_rooms", "delete_task"] })).status()).toBe(200);
    expect(await toolNames(request, made.secret)).toContain("delete_task");
    expect(await toolNames(request, made.secret)).toContain("list_rooms");
  });

  test("health stays callable with no token and while agent access is off; the settings answer carries a growing version", async ({
    context,
    request,
  }) => {
    await createMember(context.request, { name: "Olive", timeZone: calmTimeZone() });
    const made = await makeToken(context.request, { access: "read_write" });
    const first = await context.request.patch("/api/v1/agent-settings", { data: { enabled: false } });
    expect(first.status()).toBe(200);
    const off = (await first.json()) as { version: number; enabled: boolean; tools: { name: string }[] };
    expect(off.enabled).toBe(false);
    expect(off.tools.map((tool) => tool.name)).not.toContain("get_health");
    expect(off.tools).toHaveLength(21);
    expect((await callTool(request, null, "get_health")).isError).toBe(false);
    expect((await callTool(request, made.secret, "get_health")).isError).toBe(false);
    expect(await toolNames(request, made.secret)).toEqual(["get_health"]);
    const second = await context.request.patch("/api/v1/agent-settings", { data: { enabled: true } });
    expect(((await second.json()) as { version: number }).version).toBeGreaterThan(off.version);
    // the old whole-list body is refused
    const old = await context.request.patch("/api/v1/agent-settings", { data: { disabled_tools: ["get_now"] } });
    expect(old.status()).toBe(400);
  });
});

test.describe("a token of one household is no key to another", () => {
  test("A's token cannot read, change, complete or delete B's task, and B's task is untouched", async ({
    browser,
    context,
    request,
  }) => {
    await createMember(context.request, { name: "Alma", timeZone: calmTimeZone() });
    const tokenA = await makeToken(context.request, { access: "read_write" });
    const other = await newBrowserContext(browser);
    try {
      await createMember(other.request, { name: "Bruno", timeZone: calmTimeZone() });
      const task = await createTask(other.request, { title: "Bruno's secret job", when: { mode: "noDate" } });
      const lists = (await (await other.request.get("/api/v1/now")).json()) as {
        any_time: { occurrence_id: string }[];
      };
      const occurrenceId = lists.any_time[0].occurrence_id;

      const read = await callTool(request, tokenA.secret, "get_task", { taskId: task.id });
      expect(read.isError).toBe(true);
      expect(JSON.stringify(read.data)).not.toContain("Bruno");
      const everything = JSON.stringify([
        await callTool(request, tokenA.secret, "get_now"),
        await callTool(request, tokenA.secret, "list_tasks"),
        await callTool(request, tokenA.secret, "list_members"),
        await callTool(request, tokenA.secret, "get_upcoming"),
      ]);
      expect(everything).not.toContain("Bruno");
      for (const [name, args] of [
        ["delete_task", { taskId: task.id }],
        ["pause_task", { taskId: task.id }],
        ["complete_occurrence", { occurrenceId }],
        ["discard_occurrence", { occurrenceId }],
        [
          "update_task",
          { taskId: task.id, body: { title: "Hijacked", schedule: { kind: "oneOff", when: { mode: "noDate" } } } },
        ],
      ] as const) {
        const answer = await callTool(request, tokenA.secret, name, args);
        expect(answer.isError, name).toBe(true);
        expect(answer.code, name).not.toBe("tool_disabled");
      }
      // B's task is as it was: still on Now, still named, still open
      const after = (await (await other.request.get("/api/v1/now")).json()) as { any_time: { title: string }[] };
      expect(after.any_time.map((entry) => entry.title)).toEqual(["Bruno's secret job"]);
      // and A can still do its own business
      expect((await callTool(request, tokenA.secret, "create_task", newTaskArgs("Alma's own job"))).isError).toBe(
        false,
      );
      const roomB = await createRoom(other.request, "Bruno's room");
      expect(JSON.stringify(await callTool(request, tokenA.secret, "list_rooms"))).not.toContain(roomB.id);
    } finally {
      await other.close();
    }
  });
});

test.describe("what an agent receives follows the no-blame rule", () => {
  test("results hold nothing about missed, discarded, expired or superseded occurrences", async ({
    context,
    request,
  }) => {
    await createMember(context.request, { name: "Olive", timeZone: calmTimeZone() });
    const made = await makeToken(context.request, { access: "read_write" });
    // a task whose day went by, a task discarded, one completed, a repeating one discarded (its next date replaces it)
    const late = await createTask(context.request, { title: "Water the ferns" });
    await letDaysPass(context.request, late.id, 2);
    const discarded = await callTool(request, made.secret, "create_task", newTaskArgs("Sort the shelf"));
    expect(discarded.isError).toBe(false);
    const repeating = await callTool(request, made.secret, "create_task", {
      body: {
        title: "Wipe the hob",
        schedule: {
          kind: "afterCompletion",
          every: 1,
          unit: "days",
          firstDue: ((await (await context.request.get("/api/v1/now")).json()) as { today: string }).today,
        },
      },
    });
    expect(repeating.isError).toBe(false);

    let lists = (await callTool(request, made.secret, "get_now")).data as {
      any_time: { title: string; occurrence_id: string }[];
      due_today: { title: string; occurrence_id: string }[];
    };
    const shelf = lists.any_time.find((entry) => entry.title === "Sort the shelf")!;
    const hob = lists.due_today.find((entry) => entry.title === "Wipe the hob")!;
    expect(
      (await callTool(request, made.secret, "discard_occurrence", { occurrenceId: shelf.occurrence_id })).isError,
    ).toBe(false);
    expect(
      (await callTool(request, made.secret, "discard_occurrence", { occurrenceId: hob.occurrence_id })).isError,
    ).toBe(false);

    const results = [
      await callTool(request, made.secret, "get_now"),
      await callTool(request, made.secret, "get_upcoming"),
      await callTool(request, made.secret, "list_tasks"),
      await callTool(request, made.secret, "get_task", { taskId: late.id }),
    ];
    for (const result of results) {
      expect(result.isError).toBe(false);
      const text = JSON.stringify(result.data);
      expect(text.match(blame)?.[0] ?? null, "no blaming word in what the agent receives").toBeNull();
    }
    // what was handled is not listed at all: no row of the discarded task, and no count of it
    lists = (await callTool(request, made.secret, "get_now")).data;
    expect(lists.any_time.map((entry) => entry.title)).not.toContain("Sort the shelf");
    const tasks = JSON.stringify((await callTool(request, made.secret, "list_tasks")).data);
    expect(tasks).toContain("Water the ferns");
  });
});

for (const viewport of [phone, computer]) {
  signedIn.describe(`an agent works the household while a window is open at ${viewport.width}px`, () => {
    signedIn.use({ viewport });

    signedIn(
      "its task appears on Now live, is completed live and deleted live, as the member",
      async ({ page, context, browser, request, member }) => {
        const token = await makeToken(context.request, { name: "Live agent", access: "read_write" });
        const bens = await addMemberWindow(context, browser, viewport);
        try {
          const live = observeLive(page);
          await openNow(page);
          await live.connected();

          // The agent reads Now: empty.
          const first = await callTool(request, token.secret, "get_now");
          expect(first.isError).toBe(false);
          expect(first.data.any_time).toEqual([]);

          // It creates a task; the open window shows it without a reload.
          const created = await callTool(request, token.secret, "create_task", newTaskArgs("Agent made this"));
          expect(created.isError).toBe(false);
          const taskId = created.data.id as string;
          await expect(now.row(page, "Agent made this")).toBeVisible();
          await expect(titles(page, "Any time")).toHaveText(["Agent made this"]);
          await live.received("tasks.changed", 1);

          // The member's own view of that task is the agent's: the task is in the household like any other.
          expect(JSON.stringify(await (await context.request.get("/api/v1/tasks")).json())).toContain(
            "Agent made this",
          );

          // It completes the task: the row leaves the open window.
          const seen = (await callTool(request, token.secret, "get_now")).data as {
            any_time: { title: string; occurrence_id: string }[];
          };
          const occurrenceId = seen.any_time.find((entry) => entry.title === "Agent made this")!.occurrence_id;
          const done = await callTool(request, token.secret, "complete_occurrence", { occurrenceId });
          expect(done.isError).toBe(false);
          await expect(now.row(page, "Agent made this")).toHaveCount(0);
          // and it is no longer on Now for the agent either
          expect(JSON.stringify((await callTool(request, token.secret, "get_now")).data)).not.toContain(
            "Agent made this",
          );

          // Undoing from the agent's side brings it back to every window.
          const undone = await callTool(request, token.secret, "undo_occurrence", { occurrenceId });
          expect(undone.isError).toBe(false);
          await expect(now.row(page, "Agent made this")).toBeVisible();

          // Delete: gone from every list, and the delete cannot be undone from the app.
          const deleted = await callTool(request, token.secret, "delete_task", { taskId });
          expect(deleted.isError).toBe(false);
          await expect(now.row(page, "Agent made this")).toHaveCount(0);
          expect(JSON.stringify((await callTool(request, token.secret, "list_tasks")).data)).not.toContain(
            "Agent made this",
          );
          expect((await context.request.get(`/api/v1/tasks/${taskId}`)).status()).toBe(404);
          expect((await callTool(request, token.secret, "get_task", { taskId })).isError).toBe(true);

          // Attribution: what the agent does counts with its member, not with anybody else. The tasks write limit is per
          // member (a burst of 20): after the agent has used it, the member is asked to wait and the other member is not.
          const results: number[] = [];
          for (let index = 0; index < 24; index++)
            results.push(
              (
                await rpc(
                  request,
                  token.secret,
                  "tools/call",
                  { name: "create_task", arguments: newTaskArgs(`Burst ${index}`) },
                  index,
                )
              ).status,
            );
          const burst = await callTool(request, token.secret, "create_task", newTaskArgs("One more"));
          const ownTry = await context.request.post("/api/v1/tasks", {
            data: { title: "Mine, by hand", schedule: { kind: "oneOff", when: { mode: "noDate" } } },
          });
          const bensTry = await bens.page.request.post("/api/v1/tasks", {
            data: { title: "Ben, by hand", schedule: { kind: "oneOff", when: { mode: "noDate" } } },
          });
          expect(results.length).toBe(24);
          expect(burst.isError || burst.status === 429, "the agent has hit the member's limit").toBe(true);
          expect(ownTry.status(), "the member shares the limit with their agent").toBe(429);
          expect(bensTry.status(), "another member is not slowed by it").toBe(201);
          expect(member.id).toBeTruthy();
        } finally {
          await bens.context.close();
        }
      },
    );
  });
}
