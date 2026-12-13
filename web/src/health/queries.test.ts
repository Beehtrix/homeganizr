import { QueryClient } from "@tanstack/react-query";
import { healthKeys, healthQuery } from "./queries";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => vi.restoreAllMocks());

test("the key is public and carries the language", () => {
  expect(healthKeys.one("fr")).toEqual(["public", "fr", "health"]);
  expect(healthQuery("es").queryKey).toEqual(["public", "es", "health"]);
});

test("each language is its own entry", async () => {
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => json(200, { status: "ok", version: "1" }));
  const client = new QueryClient();
  await client.fetchQuery(healthQuery("en"));
  await client.fetchQuery(healthQuery("fr"));
  expect(fetchSpy).toHaveBeenCalledTimes(2);
  expect(client.getQueryData(healthKeys.one("fr"))).toEqual({ status: "ok", version: "1" });
});

test("a refusal from the server keeps its own message", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(json(503, { code: "down", message: "Database is starting." }));
  await expect(new QueryClient().fetchQuery({ ...healthQuery("en"), retry: false })).rejects.toMatchObject({
    message: "Database is starting.",
    status: 503,
  });
});
