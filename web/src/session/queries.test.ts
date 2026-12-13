import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { memberKey, publicKey, refetchFollowingQueries } from "../lib/queryKeys";
import { sam, type Me } from "../test/server";
import { readPendingLanguage, writePendingLanguage } from "./pendingLanguage";
import { applyMeUpdated, endSession, householdCreationQuery, meQuery, sessionKeys } from "./queries";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const french: Me = { ...sam, member: { ...sam.member, language: "fr" } };

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

test("the keys state who each entry belongs to and that none of them follows the language", () => {
  expect(sessionKeys.me).toEqual(["session", "any", "me"]);
  expect(sessionKeys.signedOut).toEqual(["session", "any", "signed-out"]);
  expect(sessionKeys.householdCreation).toEqual(["public", "any", "household-creation"]);
  expect(meQuery().queryKey).toBe(sessionKeys.me);
  expect(householdCreationQuery().queryKey).toBe(sessionKeys.householdCreation);
});

test("me is null on a 401 and the member otherwise", async () => {
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(json(401, { code: "not_signed_in", message: "Sign in first." }));
  const client = new QueryClient();
  await expect(client.fetchQuery(meQuery())).resolves.toBeNull();
  fetchSpy.mockResolvedValueOnce(json(200, sam));
  await expect(client.fetchQuery({ ...meQuery(), staleTime: 0 })).resolves.toEqual(sam);
});

test("endSession drops member data, keeps public data, and leaves me as null", () => {
  const client = new QueryClient();
  client.setQueryData(sessionKeys.me, sam);
  client.setQueryData(memberKey("any", "tasks"), ["private"]);
  client.setQueryData(sessionKeys.householdCreation, { open: true });
  writePendingLanguage({ member: sam.member.id, language: "fr" });
  endSession(client);
  expect(client.getQueryData(sessionKeys.me)).toBeNull();
  expect(client.getQueryData(memberKey("any", "tasks"))).toBeUndefined();
  expect(client.getQueryData(sessionKeys.householdCreation)).toEqual({ open: true });
  expect(readPendingLanguage()).toBeNull();
});

test("a language change does not refetch me or the household-creation answer", async () => {
  const client = new QueryClient();
  const calls = { me: 0, creation: 0, text: 0 };
  const subscriptions = [
    new QueryObserver(client, { ...meQuery(), queryFn: async () => (++calls.me, sam) }).subscribe(() => {}),
    new QueryObserver(client, {
      ...householdCreationQuery(),
      queryFn: async () => (++calls.creation, { open: true }),
    }).subscribe(() => {}),
    new QueryObserver(client, {
      queryKey: publicKey("follows", "text"),
      queryFn: async () => ++calls.text,
      staleTime: Infinity,
    }).subscribe(() => {}),
  ];
  await vi.waitFor(() =>
    expect(
      client
        .getQueryCache()
        .getAll()
        .every((query) => query.state.data !== undefined),
    ).toBe(true),
  );
  await refetchFollowingQueries(client);
  expect(calls).toEqual({ me: 1, creation: 1, text: 2 });
  subscriptions.forEach((unsubscribe) => unsubscribe());
});

describe("applyMeUpdated", () => {
  test("replaces the entry for the signed-in member", () => {
    const client = new QueryClient();
    client.setQueryData(sessionKeys.me, sam);
    applyMeUpdated(client, french);
    expect(client.getQueryData(sessionKeys.me)).toEqual(french);
  });

  test("ignores a message when nobody, or somebody else, is signed in", () => {
    const client = new QueryClient();
    applyMeUpdated(client, french);
    expect(client.getQueryData(sessionKeys.me)).toBeUndefined();
    client.setQueryData(sessionKeys.me, sam);
    applyMeUpdated(client, { ...french, member: { ...french.member, id: "someone-else" } });
    expect(client.getQueryData(sessionKeys.me)).toEqual(sam);
  });

  test("a pending choice of this device wins over a different language, and is forgotten once confirmed", () => {
    const client = new QueryClient();
    client.setQueryData(sessionKeys.me, sam);
    writePendingLanguage({ member: sam.member.id, language: "es" });
    applyMeUpdated(client, french);
    expect(client.getQueryData<Me>(sessionKeys.me)?.member.language).toBe("es");
    applyMeUpdated(client, { ...french, member: { ...french.member, language: "es" } });
    expect(readPendingLanguage()).toBeNull();
  });
});
