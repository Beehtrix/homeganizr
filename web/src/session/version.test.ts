import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { vi } from "vitest";
import { json, sam, type Me } from "../test/server";
import { readPendingLanguage } from "./pendingLanguage";
import { applyMeUpdated, meQuery, saveLanguageMutation, sessionKeys, signInMutation } from "./queries";

/**
 * The server numbers each state of a member's record in commit order (`Me.version`). Two live messages can reach the
 * browser in the opposite order; the version, not the arrival, says which is newer.
 */

const at = (version: number, language: Me["member"]["language"]): Me => ({
  ...sam,
  version,
  member: { ...sam.member, language, time_format: language === "en" ? "h12" : "h24" },
});
const english = at(1, "en");
const spanish = at(2, "es");
const french = at(3, "fr");

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

/** A client that has read `me` once. `answers` serves what the server says to the requests after that. */
async function open(answers: Record<string, () => Promise<Response> | Response> = {}) {
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const request = input as Request;
    const key = `${request.method} ${new URL(request.url).pathname}`;
    const answer = answers[key];
    return answer ? answer() : json(200, english);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await client.fetchQuery(meQuery());
  fetch.mockClear();
  return { client, fetch };
}
const shown = (client: QueryClient) => client.getQueryData<Me | null>(sessionKeys.me);

test("an older me.updated that arrives after a newer one is dropped", async () => {
  const { client } = await open();
  applyMeUpdated(client, french);
  applyMeUpdated(client, spanish);
  expect(shown(client)).toEqual(french);
});

test("a newer me.updated replaces an older one, and one of the same version changes nothing", async () => {
  const { client, fetch } = await open();
  applyMeUpdated(client, spanish);
  expect(shown(client)).toEqual(spanish);
  const held = shown(client);
  applyMeUpdated(client, { ...spanish });
  expect(shown(client)).toBe(held); // the very same object: nothing was written
  expect(fetch).not.toHaveBeenCalled();
});

test("a read that answers with an older state than the one held is dropped", async () => {
  let answer: Me = english;
  const { client } = await open({ "GET /api/v1/me": () => json(200, answer) });
  applyMeUpdated(client, french);
  answer = spanish;
  await client.fetchQuery({ ...meQuery(), staleTime: 0 });
  expect(shown(client)).toEqual(french);
});

test("a save's answer that comes after a newer live message does not replace it, and still confirms the choice", async () => {
  let answer = () => {};
  let sent = () => {};
  const asked = new Promise<void>((resolve) => (sent = resolve));
  const { client } = await open({
    "PATCH /api/v1/me": () =>
      new Promise<Response>((respond) => {
        answer = () => respond(json(200, spanish));
        sent();
      }),
  });
  const save = new MutationObserver(client, saveLanguageMutation(client)).mutate("es");
  await asked;
  expect(readPendingLanguage()).toEqual({ member: sam.member.id, language: "es", after: 1 });
  applyMeUpdated(client, french); // another device changed it again, and its message came first
  expect(shown(client)?.member.language).toBe("es"); // this device's choice is still pending, and shown
  answer();
  await save;
  expect(shown(client)).toEqual(french);
  expect(readPendingLanguage()).toBeNull(); // the server did save Spanish: the choice is settled
});

test("a new session accepts a lower version", async () => {
  const { client } = await open({ "POST /api/v1/session": () => json(200, english) });
  applyMeUpdated(client, french);
  expect(shown(client)?.version).toBe(3);
  await new MutationObserver(client, signInMutation(client)).mutate({ email: "sam@example.com", password: "x" });
  expect(shown(client)).toEqual(english);
});

/** A client whose language saves are sent and then lost: `lose()` makes the one on its way fail with no answer. */
async function openLosingSaves(answers: Record<string, () => Promise<Response> | Response> = {}) {
  let lose = () => {};
  let sent = () => {};
  const asked = new Promise<void>((resolve) => (sent = resolve));
  const opened = await open({
    ...answers,
    "PATCH /api/v1/me": () =>
      new Promise<Response>((_, reject) => {
        lose = () => reject(new TypeError("Failed to fetch"));
        sent();
      }),
  });
  return { ...opened, lose: Object.assign(() => lose(), { sent: asked }) };
}

test("a late older live message that carries the pending language confirms it, and is not applied", async () => {
  const { client, lose } = await openLosingSaves();
  const save = new MutationObserver(client, saveLanguageMutation(client)).mutate("es").catch(() => undefined);
  await lose.sent;
  expect(readPendingLanguage()).toEqual({ member: sam.member.id, language: "es", after: 1 });
  applyMeUpdated(client, french); // another device chose French after this device's Spanish, and its message came first
  expect(shown(client)?.member.language).toBe("es"); // still pending
  lose();
  await save;
  expect(readPendingLanguage()).not.toBeNull(); // a lost answer confirms nothing
  applyMeUpdated(client, spanish); // the late message of this device's own save
  expect(readPendingLanguage()).toBeNull();
  expect(shown(client)).toEqual(french); // the account's state, not the dropped message
});

test("a late older read that carries the pending language confirms it too", async () => {
  let answer: Me = english;
  const { client, lose } = await openLosingSaves({ "GET /api/v1/me": () => json(200, answer) });
  const save = new MutationObserver(client, saveLanguageMutation(client)).mutate("es").catch(() => undefined);
  await lose.sent;
  applyMeUpdated(client, french);
  lose();
  await save;
  answer = spanish;
  await client.fetchQuery({ ...meQuery(), staleTime: 0 });
  expect(readPendingLanguage()).toBeNull();
  expect(shown(client)).toEqual(french);
});

test("an older snapshot with the pending language from before the choice does not confirm it", async () => {
  // The account held Spanish (version 2) before this device chose Spanish again; the held version at the choice is 3.
  const { client, lose } = await openLosingSaves();
  applyMeUpdated(client, french); // held: version 3
  const save = new MutationObserver(client, saveLanguageMutation(client)).mutate("es").catch(() => undefined);
  await lose.sent;
  expect(readPendingLanguage()).toEqual({ member: sam.member.id, language: "es", after: 3 });
  lose();
  await save;
  applyMeUpdated(client, spanish); // version 2: from before the choice
  expect(readPendingLanguage()).toEqual({ member: sam.member.id, language: "es", after: 3 });
  expect(shown(client)?.member.language).toBe("es"); // still the pending choice on top
  expect(shown(client)?.version).toBe(3);
});
