import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { applyTasksChanged } from "../tasks/queries";
import { removeMemberQueries } from "../lib/queryKeys";
import { scheduleKeys, schedulePreviewQuery, type Schedule } from "./queries";

const schedule: Schedule = {
  kind: "calendar",
  from: "2026-12-05",
  rule: { pattern: "weekdays", every: 1, weekdays: ["monday"] },
};
const preview = { sentence: "Every Monday.", note: null, nextDates: ["2026-12-07"] };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => vi.restoreAllMocks());

test("the key belongs to the member, carries the language and the schedule", () => {
  expect(scheduleKeys.preview("fr", schedule)).toEqual(["member", "fr", "schedule-preview", schedule, {}]);
  expect(schedulePreviewQuery("fr", schedule).queryKey).toEqual(scheduleKeys.preview("fr", schedule));
});

test("it posts the schedule and is dropped at sign-out", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(json(200, preview));
  const client = new QueryClient();
  await expect(client.fetchQuery(schedulePreviewQuery("en", schedule))).resolves.toEqual({
    ...preview,
    kind: "calendar",
  });
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  removeMemberQueries(client);
  expect(client.getQueryData(scheduleKeys.preview("en", schedule))).toBeUndefined();
});

test("the server's message is kept when it refuses", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(json(400, { code: "bad", message: "Pick a day." }));
  await expect(new QueryClient().fetchQuery(schedulePreviewQuery("en", schedule))).rejects.toMatchObject({
    message: "Pick a day.",
  });
});

test("a task being edited is named in the question and in its key, so its dates are not those of a new task", async () => {
  const taskId = "0198d000-0000-7000-8000-000000000007";
  expect(scheduleKeys.preview("en", schedule, taskId)).not.toEqual(scheduleKeys.preview("en", schedule));
  expect(schedulePreviewQuery("en", schedule, taskId).queryKey).toEqual(scheduleKeys.preview("en", schedule, taskId));
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => json(200, preview));
  const client = new QueryClient();
  await client.fetchQuery(schedulePreviewQuery("en", schedule, taskId));
  await client.fetchQuery(schedulePreviewQuery("en", schedule));
  const asked = fetchSpy.mock.calls.map((call) => new URL((call[0] as Request).url).search);
  expect(asked).toEqual([`?taskId=${taskId}`, ""]);
});

test("tasks.changed while a preview is on its way reads only the preview on screen again, never the drafts left behind", async () => {
  const taskId = "0198d000-0000-7000-8000-000000000007";
  const draft = (n: number): Schedule => ({
    kind: "calendar",
    from: "2026-12-05",
    rule: { pattern: "interval", every: n, unit: "days" },
  });
  const client = new QueryClient();
  const asked: string[] = [];
  let readsOfOpen = 0;
  let releaseFirst: () => void = () => undefined;
  const firstOfOpen = new Promise<void>((resolve) => (releaseFirst = resolve));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const request = input as Request;
    const every = ((await request.clone().json()) as { rule: { every: number } }).rule.every;
    asked.push(`every ${every}`);
    // The first read of the open draft is the one on its way when the event comes, and it predates the change.
    if (every === 30 && ++readsOfOpen === 1) {
      await firstOfOpen;
      return json(200, { ...preview, sentence: "Old answer." });
    }
    return json(200, { ...preview, sentence: every === 30 ? "New answer." : `Draft ${every}.` });
  });
  // Twenty-five drafts typed on the way, each read once and left behind, and a second one that is still on its way.
  for (let n = 1; n <= 25; n++) await client.fetchQuery(schedulePreviewQuery("en", draft(n), taskId));
  void client.prefetchQuery(schedulePreviewQuery("en", draft(26), taskId));
  const observer = new QueryObserver(client, schedulePreviewQuery("en", draft(30), taskId));
  const unsubscribe = observer.subscribe(() => undefined);
  await vi.waitFor(() => expect(asked).toContain("every 30"));
  asked.length = 0;
  applyTasksChanged(client);
  releaseFirst();
  await vi.waitFor(() => expect(observer.getCurrentResult().data?.sentence).toBe("New answer."));
  expect(asked).toEqual(["every 30"]);
  // The drafts left behind are only marked out of date: shown again, they would be read once more.
  expect(client.getQueryState(scheduleKeys.preview("en", draft(1), taskId))?.isInvalidated).toBe(true);
  unsubscribe();
});

test("the policy is named in the question and in its key, so that the dates are the ones that policy gives", async () => {
  expect(scheduleKeys.preview("en", schedule, undefined, "autoDiscard")).not.toEqual(
    scheduleKeys.preview("en", schedule),
  );
  expect(scheduleKeys.preview("en", schedule, undefined, "autoDiscard")).not.toEqual(
    scheduleKeys.preview("en", schedule, undefined, "staysUntilHandled"),
  );
  const taskId = "0198d000-0000-7000-8000-000000000007";
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => json(200, preview));
  const client = new QueryClient();
  await client.fetchQuery(schedulePreviewQuery("en", schedule, undefined, "autoDiscard"));
  await client.fetchQuery(schedulePreviewQuery("en", schedule, taskId, "staysUntilHandled"));
  const asked = fetchSpy.mock.calls.map((call) => new URL((call[0] as Request).url).search);
  expect(asked).toEqual(["?missPolicy=autoDiscard", `?taskId=${taskId}&missPolicy=staysUntilHandled`]);
});

test("tasks.changed marks out of date the previews of a task being edited, whatever their policy, and leaves a new task's alone", async () => {
  const taskId = "0198d000-0000-7000-8000-000000000007";
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => json(200, preview));
  const client = new QueryClient();
  await client.fetchQuery(schedulePreviewQuery("en", schedule, taskId, "autoDiscard"));
  await client.fetchQuery(schedulePreviewQuery("en", schedule, undefined, "autoDiscard"));
  applyTasksChanged(client);
  expect(client.getQueryState(scheduleKeys.preview("en", schedule, taskId, "autoDiscard"))?.isInvalidated).toBe(true);
  expect(client.getQueryState(scheduleKeys.preview("en", schedule, undefined, "autoDiscard"))?.isInvalidated).toBe(
    false,
  );
});
