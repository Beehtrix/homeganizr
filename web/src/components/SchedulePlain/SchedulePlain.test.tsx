import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { i18n, refetchOnLanguageChange, setLanguage } from "../../i18n";
import { SchedulePlain, SchedulePlainWaiting, type Schedule } from "./SchedulePlain";

const schedule: Schedule = {
  kind: "calendar",
  from: "2026-12-05",
  rule: { pattern: "weekdays", every: 1, weekdays: ["monday", "thursday"] },
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let stop: () => void;
let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch");
});
afterEach(() => {
  stop?.();
  fetchSpy.mockRestore();
});

function show(client = new QueryClient(), shown: Schedule = schedule, taskId?: string) {
  stop = refetchOnLanguageChange(client);
  render(
    <QueryClientProvider client={client}>
      <SchedulePlain schedule={shown} taskId={taskId} />
    </QueryClientProvider>,
  );
}

const sentRequest = (call: number) => fetchSpy.mock.calls[call][0] as Request;

test("shows the sentence, the note and the next dates, formatted", async () => {
  fetchSpy.mockResolvedValue(
    json(200, {
      sentence: "Monday and Thursday, every week.",
      note: "Fixed to the calendar.",
      nextDates: ["2026-12-07", "2026-12-10"],
    }),
  );
  show();
  expect(screen.getByText("Working out the schedule…")).toBeInTheDocument();
  expect(await screen.findByText("Monday and Thursday, every week.")).toBeInTheDocument();
  expect(screen.getByText("Fixed to the calendar.")).toBeInTheDocument();
  expect(screen.getByText("Monday 7 December 2026")).toBeInTheDocument();
  expect(screen.getByText("Thursday 10 December 2026")).toBeInTheDocument();
  const request = sentRequest(0);
  expect(request.method).toBe("POST");
  expect(new URL(request.url).pathname).toBe("/api/v1/schedule/preview");
  expect(request.headers.get("Accept-Language")).toBe("en");
  expect(await request.clone().json()).toEqual(schedule);
});

test("leaves out the note and the dates when there are none", async () => {
  fetchSpy.mockResolvedValue(json(200, { sentence: "Whenever.", nextDates: [] }));
  show(new QueryClient(), { kind: "oneOff", when: { mode: "noDate" } });
  expect(await screen.findByText("Whenever.")).toBeInTheDocument();
  expect(screen.queryByText("Next dates")).not.toBeInTheDocument();
});

test("shows the server's message when it refuses the schedule", async () => {
  fetchSpy.mockResolvedValue(
    json(422, { code: "invalid_schedule", message: "The end date is before the start date." }),
  );
  show();
  expect(await screen.findByText("The end date is before the start date.")).toBeInTheDocument();
});

test("shows a plain sentence of ours when the server cannot be reached", async () => {
  fetchSpy.mockRejectedValue(new TypeError("Failed to fetch"));
  show();
  expect(await screen.findByText(/could not be read out just now/)).toBeInTheDocument();
  expect(screen.queryByText(/Failed to fetch/)).not.toBeInTheDocument();
});

test("asks again in the new language when the language changes", async () => {
  fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
    const french = (input as Request).headers.get("Accept-Language") === "fr";
    return json(200, {
      sentence: french ? "Lundi et jeudi, chaque semaine." : "Monday and Thursday, every week.",
      nextDates: ["2026-12-07"],
    });
  });
  show();
  expect(await screen.findByText("Monday and Thursday, every week.")).toBeInTheDocument();
  expect(screen.getByText("Monday 7 December 2026")).toBeInTheDocument();

  await act(async () => {
    await setLanguage("fr");
  });
  await waitFor(() => expect(screen.getByText("Lundi et jeudi, chaque semaine.")).toBeInTheDocument());
  expect(screen.getByText("lundi 7 décembre 2026")).toBeInTheDocument();
  const languages = Array.from({ length: fetchSpy.mock.calls.length }, (_, index) =>
    sentRequest(index).headers.get("Accept-Language"),
  );
  expect(languages[0]).toBe("en");
  expect(languages.slice(1)).toContain("fr");
  expect(languages.slice(1).every((language) => language === "fr")).toBe(true);
  expect(i18n.language).toBe("fr");
});

test("a failed refetch takes the previous sentence, note and dates off the screen", async () => {
  fetchSpy.mockResolvedValueOnce(json(200, { sentence: "Whenever.", note: "A note.", nextDates: ["2026-12-07"] }));
  const client = new QueryClient();
  show(client);
  expect(await screen.findByText("Monday 7 December 2026")).toBeInTheDocument();

  fetchSpy.mockRejectedValue(new TypeError("Failed to fetch"));
  await act(async () => {
    await client.invalidateQueries();
  });
  expect(await screen.findByText(/could not be read out just now/)).toBeInTheDocument();
  expect(screen.queryByText("Whenever.")).not.toBeInTheDocument();
  expect(screen.queryByText("A note.")).not.toBeInTheDocument();
  expect(screen.queryByText("Monday 7 December 2026")).not.toBeInTheDocument();
  expect(screen.queryByText("Next dates")).not.toBeInTheDocument();
});

test("the language is part of the question: no old-language text stays, even when nothing ever goes stale", async () => {
  let resolveFrench: (r: Response) => void = () => {};
  fetchSpy.mockImplementation((input: RequestInfo | URL) => {
    if ((input as Request).headers.get("Accept-Language") === "fr")
      return new Promise<Response>((resolve) => (resolveFrench = resolve));
    return Promise.resolve(json(200, { sentence: "Every week.", nextDates: [] }));
  });
  // No refetchOnLanguageChange here, and nothing is ever stale: only the key can ask again.
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  render(
    <QueryClientProvider client={client}>
      <SchedulePlain schedule={schedule} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Every week.")).toBeInTheDocument();

  await act(async () => {
    await setLanguage("fr");
  });
  expect(screen.queryByText("Every week.")).not.toBeInTheDocument();
  await act(async () => resolveFrench(json(200, { sentence: "Chaque semaine.", nextDates: [] })));
  expect(await screen.findByText("Chaque semaine.")).toBeInTheDocument();
});

describe("a schedule that repeats after completion", () => {
  const repeating: Schedule = { kind: "afterCompletion", every: 1, unit: "months", firstDue: "2026-12-05" };
  const dates = (n: number) => ["2026-12-05", "2027-01-05", "2027-02-05"].slice(0, n);

  test("says under the dates what they assume", async () => {
    fetchSpy.mockResolvedValue(json(200, { sentence: "Every month after it is done.", nextDates: dates(3) }));
    show(new QueryClient(), repeating);
    expect(await screen.findByText("Every month after it is done.")).toBeInTheDocument();
    expect(
      screen.getByText("If each one is done on its day. Done early or late, the rest move with it."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Then it ends.")).not.toBeInTheDocument();
  });

  test("says it ends when an end date leaves fewer than three dates", async () => {
    fetchSpy.mockResolvedValue(json(200, { sentence: "Every month, until March.", nextDates: dates(2) }));
    show(new QueryClient(), { ...repeating, end: "2027-01-31" });
    expect(await screen.findByText("Then it ends.")).toBeInTheDocument();
    expect(screen.queryByText(/If each one is done/)).not.toBeInTheDocument();
  });

  test("a calendar schedule never says what a repeat after completion assumes", async () => {
    fetchSpy.mockResolvedValue(json(200, { sentence: "Every Monday.", nextDates: dates(3) }));
    show();
    expect(await screen.findByText("Every Monday.")).toBeInTheDocument();
    expect(screen.queryByText("Then it ends.")).not.toBeInTheDocument();
    expect(screen.queryByText(/If each one is done/)).not.toBeInTheDocument();
  });

  test("a calendar schedule with fewer than three dates left says it then ends", async () => {
    fetchSpy.mockResolvedValue(json(200, { sentence: "Every Monday, until March.", nextDates: dates(2) }));
    show();
    expect(await screen.findByText("Then it ends.")).toBeInTheDocument();
  });

  test("a calendar schedule with no date left says so", async () => {
    fetchSpy.mockResolvedValue(json(200, { sentence: "Every Monday.", nextDates: [] }));
    show();
    expect(await screen.findByText("No dates left before it ends.")).toBeInTheDocument();
    expect(screen.queryByText("Then it ends.")).not.toBeInTheDocument();
  });

  test("names the miss policy in the request, so that the dates take it into account", async () => {
    fetchSpy.mockResolvedValue(json(200, { sentence: "Every Monday.", nextDates: dates(3) }));
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SchedulePlain schedule={schedule} missPolicy="staysUntilHandled" />
      </QueryClientProvider>,
    );
    await screen.findByText("Every Monday.");
    expect(new URL(sentRequest(0).url).search).toBe("?missPolicy=staysUntilHandled");
  });

  test("says what is missing, and sends nothing, while it waits", () => {
    render(<SchedulePlainWaiting sentence="Pick at least one weekday." dates="Pick a weekday to see the dates." />);
    expect(screen.getByText("Pick at least one weekday.")).toBeInTheDocument();
    expect(screen.getByText("Pick a weekday to see the dates.")).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("names the task being edited in the request", async () => {
    fetchSpy.mockResolvedValue(json(200, { sentence: "Every month.", nextDates: dates(3) }));
    show(new QueryClient(), repeating, "0198d000-0000-7000-8000-000000000007");
    await screen.findByText("Every month.");
    expect(new URL(sentRequest(0).url).search).toBe("?taskId=0198d000-0000-7000-8000-000000000007");
  });
});

describe("the next dates carry a weekday tag, and today is marked in words", () => {
  const days = ["2026-12-07", "2026-12-10", "2026-12-12"];
  afterEach(async () => {
    await act(async () => {
      await setLanguage("en");
    });
  });
  const shown = (today?: string) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SchedulePlain schedule={schedule} today={today} />
      </QueryClientProvider>,
    );

  test.each([
    ["en", ["Mon", "Thu", "Sat"]],
    ["fr", ["lun", "jeu", "sam"]],
    ["es", ["lun", "jue", "sáb"]],
  ] as const)("in %s each date has its short weekday", async (language, tags) => {
    fetchSpy.mockResolvedValue(json(200, { sentence: "A sentence.", nextDates: days }));
    await act(async () => {
      await setLanguage(language);
    });
    shown();
    await screen.findByText("A sentence.");
    const items = screen.getAllByRole("listitem");
    expect(items.map((item) => item.querySelector("span")!.textContent)).toEqual(tags);
  });

  test("today is highlighted, marked in words and for assistive technology; other days are not", async () => {
    fetchSpy.mockResolvedValue(json(200, { sentence: "A sentence.", nextDates: days }));
    shown("2026-12-10");
    await screen.findByText("A sentence.");
    const items = screen.getAllByRole("listitem");
    expect(items.map((item) => item.getAttribute("aria-current"))).toEqual([null, "date", null]);
    expect(items[1]).toHaveTextContent("Today");
    expect(items[0]).not.toHaveTextContent("Today");
    expect(items[2]).not.toHaveTextContent("Today");
    expect(screen.getAllByText("Today")).toHaveLength(1);
  });

  test("no day is marked when none of the dates is today", async () => {
    fetchSpy.mockResolvedValue(json(200, { sentence: "A sentence.", nextDates: days }));
    shown("2026-12-02");
    await screen.findByText("A sentence.");
    expect(screen.queryByText("Today")).toBeNull();
    expect(document.querySelector("[aria-current]")).toBeNull();
  });
});
