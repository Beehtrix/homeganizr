import { QueryClient } from "@tanstack/react-query";
import { agentKeys } from "../agents/queries";
import { deviceKeys } from "../devices/queries";
import { memberKey } from "../lib/queryKeys";
import { sam, type Me } from "../test/server";
import { memberKeys } from "../members/queries";
import { roomKeys } from "../rooms/queries";
import { sessionKeys } from "../session/queries";
import { taskKeys } from "../tasks/queries";
import { applyMessage, type WSMessage } from "./applyMessage";
import { setServerVersion } from "./version";

vi.mock("./version", () => ({ setServerVersion: vi.fn() }));

const french: Me = { ...sam, member: { ...sam.member, language: "fr" } };
afterEach(() => vi.clearAllMocks());

function setup() {
  const client = new QueryClient();
  client.setQueryData(sessionKeys.me, sam);
  client.setQueryData(memberKey("any", "tasks"), ["private"]);
  return { client, connection: { stop: vi.fn(), reconnect: vi.fn() } };
}

test("hello records the server's version and touches nothing else", () => {
  const { client, connection } = setup();
  applyMessage(client, { type: "hello", version: "v1.2.3" }, connection);
  expect(setServerVersion).toHaveBeenCalledWith("v1.2.3");
  expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
  expect(connection.stop).not.toHaveBeenCalled();
});

test("me.updated replaces the me entry, and again with the same message changes nothing", () => {
  const { client, connection } = setup();
  const message: WSMessage = { type: "me.updated", me: french };
  const entry = () => client.getQueryCache().find({ queryKey: sessionKeys.me })!;
  expect(entry().state.data).toEqual(sam);
  applyMessage(client, message, connection);
  expect(entry().state.data).toEqual(french); // the first delivery did the work
  const { dataUpdateCount, dataUpdatedAt } = entry().state;
  applyMessage(client, message, connection);
  expect(entry().state.data).toEqual(french);
  expect(entry().state).toMatchObject({ dataUpdateCount, dataUpdatedAt }); // the second wrote nothing
  expect(connection.stop).not.toHaveBeenCalled();
  expect(client.getQueryData(memberKey("any", "tasks"))).toEqual(["private"]);
});

test("session.ended asks the server who is signed in, and when nobody is, stops the connection, drops member data and sets me to null", async () => {
  const { client, connection } = setup();
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
    async () =>
      new Response(JSON.stringify({ code: "not_signed_in", message: "Sign in." }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
  );
  applyMessage(client, { type: "session.ended" }, connection);
  await vi.waitFor(() => expect(client.getQueryData(sessionKeys.me)).toBeNull());
  expect(connection.stop).toHaveBeenCalledTimes(1);
  expect(connection.reconnect).not.toHaveBeenCalled();
  expect(client.getQueryData(memberKey("any", "tasks"))).toBeUndefined();
  fetch.mockRestore();
});

test("a type this build does not handle throws instead of being dropped silently", () => {
  const { client, connection } = setup();
  expect(() => applyMessage(client, { type: "unknown" } as unknown as WSMessage, connection)).toThrow(
    "unhandled live message",
  );
});

test("rooms.changed carries no list: it marks the rooms entry out of date and writes nothing, again and again", () => {
  const { client, connection } = setup();
  const kitchen = { id: "0198b000-0000-7000-8000-000000000001", name: "Kitchen" };
  client.setQueryData(roomKeys.list, [kitchen]);
  const message = { type: "rooms.changed" } as unknown as WSMessage;
  applyMessage(client, message, connection);
  applyMessage(client, message, connection);
  expect(client.getQueryData(roomKeys.list)).toEqual([kitchen]);
  expect(client.getQueryState(roomKeys.list)?.isInvalidated).toBe(true);
  expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
});

test("tasks.changed carries nothing: it marks Now and the open tasks out of date and writes nothing, again and again", () => {
  const { client, connection } = setup();
  const now = { today: "2026-12-02", due_today: [], still_open: [], any_time: [] };
  const task = { id: "0198d000-0000-7000-8000-000000000001", title: "Sweep" };
  client.setQueryData(taskKeys.now, now);
  client.setQueryData(taskKeys.one(task.id), task);
  const message = { type: "tasks.changed" } as WSMessage;
  applyMessage(client, message, connection);
  applyMessage(client, message, connection);
  expect(client.getQueryData(taskKeys.now)).toEqual(now);
  expect(client.getQueryData(taskKeys.one(task.id))).toEqual(task);
  expect(client.getQueryState(taskKeys.now)?.isInvalidated).toBe(true);
  expect(client.getQueryState(taskKeys.one(task.id))?.isInvalidated).toBe(true);
  expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
});

test("rooms.changed marks Now out of date too, since a renamed or removed room shows on its tasks", () => {
  const { client, connection } = setup();
  client.setQueryData(taskKeys.now, { today: "2026-12-02", due_today: [], still_open: [], any_time: [] });
  applyMessage(client, { type: "rooms.changed" } as WSMessage, connection);
  expect(client.getQueryState(taskKeys.now)?.isInvalidated).toBe(true);
});

test("members.changed carries nothing: it marks the members entry out of date and writes nothing, again and again", () => {
  const { client, connection } = setup();
  const members = [{ id: "0198a000-0000-7000-8000-000000000001", name: "Sam", colour: "yellow" }];
  client.setQueryData(memberKeys.list, members);
  client.setQueryData(memberKeys.invites, []);
  const message = { type: "members.changed" } as WSMessage;
  applyMessage(client, message, connection);
  applyMessage(client, message, connection);
  expect(client.getQueryData(memberKeys.list)).toEqual(members);
  expect(client.getQueryState(memberKeys.list)?.isInvalidated).toBe(true);
  expect(client.getQueryState(memberKeys.invites)?.isInvalidated).toBe(false);
});

test("invites.changed carries nothing: it marks the invites entry out of date and leaves the members alone", () => {
  const { client, connection } = setup();
  const invites = [
    {
      id: "0198c000-0000-7000-8000-000000000021",
      name: "Kim",
      email: "kim@example.com",
      expires_at: "2099-01-10T12:00:00Z",
    },
  ];
  client.setQueryData(memberKeys.list, []);
  client.setQueryData(memberKeys.invites, invites);
  const message = { type: "invites.changed" } as WSMessage;
  applyMessage(client, message, connection);
  applyMessage(client, message, connection);
  expect(client.getQueryData(memberKeys.invites)).toEqual(invites);
  expect(client.getQueryState(memberKeys.invites)?.isInvalidated).toBe(true);
  expect(client.getQueryState(memberKeys.list)?.isInvalidated).toBe(false);
});

test("invites.changed with no invites entry (a member who is not the owner) starts no request", () => {
  const { client, connection } = setup();
  const fetch = vi.spyOn(globalThis, "fetch");
  applyMessage(client, { type: "invites.changed" } as WSMessage, connection);
  expect(fetch).not.toHaveBeenCalled();
  expect(client.getQueryCache().find({ queryKey: memberKeys.invites })).toBeUndefined();
  fetch.mockRestore();
});

test("agent_settings.changed marks the household's limits out of date and leaves the tokens alone, again and again", () => {
  const { client, connection } = setup();
  const settings = { enabled: true, disabled_tools: [], tools: [] };
  client.setQueryData(agentKeys.settings, settings);
  client.setQueryData(agentKeys.tokens, []);
  const message = { type: "agent_settings.changed" } as WSMessage;
  applyMessage(client, message, connection);
  applyMessage(client, message, connection);
  expect(client.getQueryData(agentKeys.settings)).toEqual(settings);
  expect(client.getQueryState(agentKeys.settings)?.isInvalidated).toBe(true);
  expect(client.getQueryState(agentKeys.tokens)?.isInvalidated).toBe(false);
});

test("agent_tokens.changed marks the member's tokens out of date and leaves the limits alone, again and again", () => {
  const { client, connection } = setup();
  const settings = { enabled: true, disabled_tools: [], tools: [] };
  client.setQueryData(agentKeys.settings, settings);
  client.setQueryData(agentKeys.tokens, []);
  const message = { type: "agent_tokens.changed" } as WSMessage;
  applyMessage(client, message, connection);
  applyMessage(client, message, connection);
  expect(client.getQueryData(agentKeys.tokens)).toEqual([]);
  expect(client.getQueryState(agentKeys.tokens)?.isInvalidated).toBe(true);
  expect(client.getQueryState(agentKeys.settings)?.isInvalidated).toBe(false);
});

test("devices.changed marks the member's devices out of date and leaves the tokens alone, again and again", () => {
  const { client, connection } = setup();
  client.setQueryData(deviceKeys.list, []);
  client.setQueryData(agentKeys.tokens, []);
  const message = { type: "devices.changed" } as WSMessage;
  applyMessage(client, message, connection);
  applyMessage(client, message, connection);
  expect(client.getQueryData(deviceKeys.list)).toEqual([]);
  expect(client.getQueryState(deviceKeys.list)?.isInvalidated).toBe(true);
  expect(client.getQueryState(agentKeys.tokens)?.isInvalidated).toBe(false);
  expect(connection.stop).not.toHaveBeenCalled();
});

test("household.changed carries nothing: it marks `me`, which holds the household, out of date and writes nothing, again and again", () => {
  const { client, connection } = setup();
  const message = { type: "household.changed" } as WSMessage;
  applyMessage(client, message, connection);
  applyMessage(client, message, connection);
  expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
  expect(client.getQueryState(sessionKeys.me)?.isInvalidated).toBe(true);
  expect(connection.stop).not.toHaveBeenCalled();
});

test("the tasks.changed that follows household.changed marks Now, Upcoming and All tasks out of date", () => {
  const { client, connection } = setup();
  client.setQueryData(taskKeys.now, { today: "2026-12-02", due_today: [], still_open: [], any_time: [] });
  applyMessage(client, { type: "household.changed" } as WSMessage, connection);
  applyMessage(client, { type: "tasks.changed" } as WSMessage, connection);
  expect(client.getQueryState(taskKeys.now)?.isInvalidated).toBe(true);
});
