import { QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  invalidateEntries,
  memberKey,
  publicKey,
  refetchFollowingQueries,
  removeMemberQueries,
  sessionKey,
} from "./queryKeys";

test("the builders put who it belongs to and the language dependence first, then the name and parameters", () => {
  expect(publicKey("fr", "health")).toEqual(["public", "fr", "health"]);
  expect(memberKey("en", "schedule-preview", { kind: "calendar" })).toEqual([
    "member",
    "en",
    "schedule-preview",
    { kind: "calendar" },
  ]);
  expect(memberKey("follows", "tasks", "open")).toEqual(["member", "follows", "tasks", "open"]);
  expect(sessionKey("me")).toEqual(["session", "any", "me"]);
});

function seeded() {
  const client = new QueryClient();
  client.setQueryData(memberKey("any", "tasks"), ["t"]);
  client.setQueryData(memberKey("fr", "schedule-preview", {}), "p");
  client.setQueryData(publicKey("any", "household-creation"), { open: true });
  client.setQueryData(publicKey("fr", "health"), "ok");
  client.setQueryData(sessionKey("me"), { member: "sam" });
  client.setQueryData(sessionKey("signed-out"), true);
  return client;
}

test("removeMemberQueries drops member entries of any language and keeps public and session ones", () => {
  const client = seeded();
  removeMemberQueries(client);
  expect(client.getQueryData(memberKey("any", "tasks"))).toBeUndefined();
  expect(client.getQueryData(memberKey("fr", "schedule-preview", {}))).toBeUndefined();
  expect(client.getQueryData(publicKey("any", "household-creation"))).toEqual({ open: true });
  expect(client.getQueryData(publicKey("fr", "health"))).toBe("ok");
  expect(client.getQueryData(sessionKey("me"))).toEqual({ member: "sam" });
  expect(client.getQueryData(sessionKey("signed-out"))).toBe(true);
});

test("a language change refetches the entries that follow the language, and only those", async () => {
  const client = new QueryClient();
  const keys = {
    follows: memberKey("follows", "list"),
    any: memberKey("any", "list"),
    keyed: publicKey("fr", "health"),
    me: sessionKey("me"),
  };
  const calls: Record<string, number> = {};
  const watchers = Object.entries(keys).map(([name, queryKey]) => {
    const queryFn = async () => (calls[name] = (calls[name] ?? 0) + 1);
    return new QueryObserver(client, { queryKey, queryFn, staleTime: Infinity }).subscribe(() => {});
  });
  await vi.waitFor(() => Object.values(keys).forEach((key) => expect(client.getQueryData(key)).toBeDefined()));
  await refetchFollowingQueries(client);
  expect(calls).toEqual({ follows: 2, any: 1, keyed: 1, me: 1 });
  watchers.forEach((unsubscribe) => unsubscribe());
});

test("a read cancelled by invalidateEntries on an entry nobody watches is left idle, so the entry expires", async () => {
  const client = new QueryClient();
  const queryKey = memberKey("any", "schedule-preview", { draft: 1 });
  const watcher = new QueryObserver(client, { queryKey, queryFn: () => new Promise<string>(() => {}), gcTime: 1000 });
  const unsubscribe = watcher.subscribe(() => {});
  await vi.waitFor(() => expect(client.getQueryState(queryKey)?.fetchStatus).toBe("fetching"));
  unsubscribe();
  await invalidateEntries(client, { queryKey });
  expect(client.getQueryState(queryKey)?.fetchStatus).toBe("idle");
  await vi.waitFor(() => expect(client.getQueryState(queryKey)).toBeUndefined(), { timeout: 3000 });
});
