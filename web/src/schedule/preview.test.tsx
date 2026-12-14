import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { json, mockSession, renderApp, sam } from "../test/server";
import { FakeWebSocket } from "../test/fakeWebSocket";
import { alex, emptyNow, kitchen, samMember, task } from "../test/tasks";
import { SchedulePlain } from "../components/SchedulePlain/SchedulePlain";
import { useSchedulePreview, type Schedule } from "./queries";

const every = (n: number): Schedule => ({
  kind: "calendar",
  from: "2026-12-05",
  rule: { pattern: "interval", every: n, unit: "days" },
});
const body = (request: Request) => request.clone().json() as Promise<{ rule: { every: number } }>;

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch");
});
afterEach(() => fetchSpy.mockRestore());

/** The server's answer to every draft is held until the test lets it go. */
function held() {
  const waiting = new Map<number, (sentence: string) => void>();
  const asked: number[] = [];
  fetchSpy.mockImplementation(
    async (input: RequestInfo | URL) =>
      new Promise<Response>((resolve) => {
        void body(input as Request).then(({ rule }) => {
          asked.push(rule.every);
          waiting.set(rule.every, (sentence) => resolve(json(200, { sentence, nextDates: ["2026-12-07"] })));
        });
      }),
  );
  return { asked, answer: (n: number, sentence: string) => act(async () => waiting.get(n)!(sentence)) };
}

function view(initial: number) {
  const client = new QueryClient();
  const page = (n: number) => (
    <QueryClientProvider client={client}>
      <SchedulePlain schedule={every(n)} />
    </QueryClientProvider>
  );
  const result = render(page(initial));
  return { change: (n: number) => result.rerender(page(n)) };
}

test("the first preview is asked for at once, without waiting", async () => {
  const server = held();
  view(1);
  await waitFor(() => expect(server.asked).toEqual([1]));
});

test("the first preview after the rule becomes complete is asked for at once, not after the wait", async () => {
  const server = held();
  const client = new QueryClient();
  function Probe({ schedule }: { schedule: Schedule | null }) {
    useSchedulePreview(schedule);
    return null;
  }
  const page = (schedule: Schedule | null) => (
    <QueryClientProvider client={client}>
      <Probe schedule={schedule} />
    </QueryClientProvider>
  );
  const result = render(page(null));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(server.asked).toEqual([]);
  result.rerender(page(every(1)));
  // Well before the 300 ms of typing.
  await waitFor(() => expect(server.asked).toEqual([1]), { timeout: 150 });
});

test("a refusal stays on screen until the next answer arrives, instead of the loading text", async () => {
  let refuse = true;
  fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
    const { rule } = await body(input as Request);
    if (refuse) return json(422, { code: "invalid_schedule", message: "Not that one.", field: "rule" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    return json(200, { sentence: `Every ${rule.every} days.`, nextDates: [] });
  });
  const { change } = view(1);
  await screen.findByText("Not that one.");
  refuse = false;
  change(2);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 100)));
  expect(screen.getByText("Not that one.")).toBeVisible();
  expect(screen.queryByText("Working out the schedule…")).toBeNull();
  expect(await screen.findByText("Every 2 days.")).toBeVisible();
  expect(screen.queryByText("Not that one.")).toBeNull();
});

/** Shows what the hook hands over: the refusal's text, else the sentence, else a loading word. */
function probed() {
  const client = new QueryClient();
  function Probe({ schedule }: { schedule: Schedule | null }) {
    const preview = useSchedulePreview(schedule);
    const error = preview.error as { message?: string } | null;
    return (
      <p>{error ? `refused: ${error.message}` : preview.data ? `sentence: ${preview.data.sentence}` : "nothing"}</p>
    );
  }
  const page = (schedule: Schedule | null) => (
    <QueryClientProvider client={client}>
      <Probe schedule={schedule} />
    </QueryClientProvider>
  );
  const result = render(page(null));
  return { show: (schedule: Schedule | null) => result.rerender(page(schedule)) };
}

test("a refusal that follows a valid answer stays instead of the older dates until the next answer arrives", async () => {
  const release: { current: (() => void) | null } = { current: null };
  fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
    const { rule } = await body(input as Request);
    if (rule.every === 99) return json(422, { code: "invalid_schedule", message: "Not that one.", field: "rule" });
    if (rule.every === 3) await new Promise<void>((resolve) => (release.current = resolve));
    return json(200, { sentence: `Every ${rule.every} days.`, nextDates: [] });
  });
  const { show } = probed();
  show(every(1));
  await screen.findByText("sentence: Every 1 days.");
  show(every(99));
  await screen.findByText("refused: Not that one.");
  show(every(3));
  await waitFor(() => expect(release.current).not.toBeNull());
  expect(screen.getByText("refused: Not that one.")).toBeVisible();
  expect(screen.queryByText("sentence: Every 1 days.")).toBeNull();
  await act(async () => release.current!());
  expect(await screen.findByText("sentence: Every 3 days.")).toBeVisible();
  expect(screen.queryByText("refused: Not that one.")).toBeNull();
});

test("a remembered refusal goes when the rule turns incomplete", async () => {
  fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
    const { rule } = await body(input as Request);
    if (rule.every === 99) return json(422, { code: "invalid_schedule", message: "Not that one.", field: "rule" });
    return json(200, { sentence: `Every ${rule.every} days.`, nextDates: [] });
  });
  const { show } = probed();
  show(every(99));
  await screen.findByText("refused: Not that one.");
  show(null);
  expect(await screen.findByText("nothing")).toBeVisible();
  expect(screen.queryByText("refused: Not that one.")).toBeNull();
});

test("typing is waited out: a burst of changes sends one request, for the last one", async () => {
  const server = held();
  const { change } = view(1);
  await waitFor(() => expect(server.asked).toEqual([1]));
  await server.answer(1, "Every 1 day.");
  await screen.findByText("Every 1 day.");
  change(2);
  change(3);
  change(4);
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(server.asked).toEqual([1]);
  await waitFor(() => expect(server.asked).toEqual([1, 4]));
});

test("the previous preview stays on screen until the new answer arrives", async () => {
  const server = held();
  const { change } = view(1);
  await waitFor(() => expect(server.asked).toEqual([1]));
  await server.answer(1, "Every 1 day.");
  await screen.findByText("Every 1 day.");
  change(2);
  // During the wait, and while the new question is on its way, the old answer stays; the loading text never replaces it.
  expect(screen.getByText("Every 1 day.")).toBeVisible();
  await waitFor(() => expect(server.asked).toEqual([1, 2]));
  expect(screen.getByText("Every 1 day.")).toBeVisible();
  expect(screen.queryByText("Working out the schedule…")).toBeNull();
  await server.answer(2, "Every 2 days.");
  expect(await screen.findByText("Every 2 days.")).toBeVisible();
  expect(screen.queryByText("Every 1 day.")).toBeNull();
});

test("an older answer that arrives after a newer one never replaces it", async () => {
  const server = held();
  const { change } = view(1);
  await waitFor(() => expect(server.asked).toEqual([1]));
  await server.answer(1, "Every 1 day.");
  await screen.findByText("Every 1 day.");
  change(2);
  await waitFor(() => expect(server.asked).toEqual([1, 2]));
  change(3);
  await waitFor(() => expect(server.asked).toEqual([1, 2, 3]));
  // The answer to 3 comes first; the late answer to 2 must not take its place.
  await server.answer(3, "Every 3 days.");
  expect(await screen.findByText("Every 3 days.")).toBeVisible();
  await server.answer(2, "Every 2 days.");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(screen.getByText("Every 3 days.")).toBeVisible();
  expect(screen.queryByText("Every 2 days.")).toBeNull();
});

test("an answer to a draft left behind is not shown while a newer one is waiting", async () => {
  const server = held();
  const { change } = view(1);
  await waitFor(() => expect(server.asked).toEqual([1]));
  await server.answer(1, "Every 1 day.");
  await screen.findByText("Every 1 day.");
  change(2);
  await waitFor(() => expect(server.asked).toEqual([1, 2]));
  change(3);
  await waitFor(() => expect(server.asked).toEqual([1, 2, 3]));
  await server.answer(2, "Every 2 days.");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(screen.queryByText("Every 2 days.")).toBeNull();
  expect(screen.getByText("Every 1 day.")).toBeVisible();
  await server.answer(3, "Every 3 days.");
  expect(await screen.findByText("Every 3 days.")).toBeVisible();
});

describe("the time of day follows the member's clock format", () => {
  test("a changed clock format asks for the sentence again and shows the new one", async () => {
    fetchSpy.mockRestore();
    let current: "h12" | "h24" = "h12";
    const timed = task(1, "Put out the bins", {
      time_of_day: "20:00",
      schedule: { kind: "oneOff", when: { mode: "scheduledDay", date: "2026-12-02" } },
    });
    const server = mockSession(sam, {
      "GET /api/v1/now": () => json(200, emptyNow("2026-12-02")),
      "GET /api/v1/members": () => json(200, [samMember, alex]),
      "GET /api/v1/rooms": () => json(200, [kitchen]),
      [`GET /api/v1/tasks/${timed.id}`]: () => json(200, { ...timed, done_before: [] }),
      "POST /api/v1/schedule/preview": () =>
        json(200, {
          sentence:
            current === "h24"
              ? "Once, on Wednesday 2 December 2026, at 20:00."
              : "Once, on Wednesday 2 December 2026, at 8:00 PM.",
          nextDates: [],
        }),
    });
    renderApp(`/tasks/${timed.id}`);
    expect(await screen.findByText("Once, on Wednesday 2 December 2026, at 8:00 PM.")).toBeVisible();
    current = "h24";
    const socket = FakeWebSocket.all[0]!;
    act(() => socket.open());
    act(() =>
      socket.receive({
        type: "me.updated",
        me: { ...sam, version: 2, member: { ...sam.member, time_format: "h24", chosen_time_format: "h24" } },
      }),
    );
    expect(await screen.findByText("Once, on Wednesday 2 December 2026, at 20:00.")).toBeVisible();
    expect(screen.queryByText(/8:00 PM/)).toBeNull();
    server.restore();
  });
});
