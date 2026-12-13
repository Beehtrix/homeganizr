import { vi } from "vitest";
import { openSiblings, type SiblingMessage } from "./siblings";

/** The line between tabs where the browser has no BroadcastChannel: `storage` events, which only other windows receive. */
const key = "homeganizr.session-others";
const heard = () => {
  const messages: SiblingMessage[] = [];
  const line = openSiblings((message) => messages.push(message));
  return { messages, line };
};
const storage = (newValue: string | null, storageKey = key) =>
  window.dispatchEvent(new StorageEvent("storage", { key: storageKey, newValue }));

beforeEach(() => {
  vi.stubGlobal("BroadcastChannel", undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a message another window wrote is heard", () => {
  const { messages, line } = heard();
  storage(JSON.stringify({ kind: "started", id: "tab-2", at: 1, n: 0.5 }));
  storage(JSON.stringify({ kind: "settled", id: "tab-2", at: 2, n: 0.7 }));
  expect(messages).toEqual([
    { kind: "started", id: "tab-2" },
    { kind: "settled", id: "tab-2" },
  ]);
  line.close();
});

test.each([
  ["a removal (the new value is null)", null],
  ["something that is not JSON", "{nope"],
  ["JSON that is not a message", JSON.stringify([1, 2])],
  ["an unknown kind", JSON.stringify({ kind: "hello", id: "tab-2" })],
  ["an empty id", JSON.stringify({ kind: "started", id: "" })],
  ["an id that is too long", JSON.stringify({ kind: "started", id: "x".repeat(65) })],
  ["an id that is not text", JSON.stringify({ kind: "started", id: 7 })],
])("%s is not heard", (_name, value) => {
  const { messages, line } = heard();
  storage(value);
  expect(messages).toEqual([]);
  line.close();
});

test("another key of the origin is not heard", () => {
  const { messages, line } = heard();
  storage(JSON.stringify({ kind: "started", id: "tab-2" }), "homeganizr.something-else");
  expect(messages).toEqual([]);
  line.close();
});

test("nothing is heard after the line is closed", () => {
  const { messages, line } = heard();
  line.close();
  storage(JSON.stringify({ kind: "started", id: "tab-2" }));
  expect(messages).toEqual([]);
});

test("a message is written with a new value each time, and removed at once so that nothing stays", () => {
  const set = vi.spyOn(Storage.prototype, "setItem");
  const remove = vi.spyOn(Storage.prototype, "removeItem");
  const { line } = heard();
  line.post({ kind: "started", id: "tab-1" });
  line.post({ kind: "started", id: "tab-1" });
  expect(set).toHaveBeenCalledTimes(2);
  expect(set.mock.calls[0]![0]).toBe(key);
  expect(set.mock.calls[0]![1]).not.toBe(set.mock.calls[1]![1]); // two equal messages in a row are both heard
  expect(JSON.parse(set.mock.calls[0]![1] as string)).toMatchObject({ kind: "started", id: "tab-1" });
  expect(remove).toHaveBeenCalledTimes(2);
  expect(remove).toHaveBeenCalledWith(key);
  expect(window.localStorage.getItem(key)).toBeNull();
  line.close();
});

test("storage that refuses is not an error: the other tabs just do not wait", () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("quota");
  });
  const { line } = heard();
  expect(() => line.post({ kind: "settled", id: "tab-1" })).not.toThrow();
  line.close();
});
