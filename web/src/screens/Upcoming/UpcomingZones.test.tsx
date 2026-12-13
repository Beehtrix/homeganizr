import { screen, within } from "@testing-library/react";
import { json, mockSession, renderApp, sam } from "../../test/server";
import { emptyNow, projection, upcoming, upcomingEntry } from "../../test/tasks";

/**
 * The server's days are calendar days, the same wherever the device is. Samoa (Pacific/Apia, far east) skipped 30
 * December 2011: a device there has no local midnight on that day. Pago Pago and Etc/GMT+12 are far west.
 */
let server: ReturnType<typeof mockSession>;
const zoneBefore = process.env.TZ;
afterEach(() => {
  server.restore();
  process.env.TZ = zoneBefore;
});

const samoaWindow = upcoming(
  [
    { date: "2011-12-30", entries: [upcomingEntry(1, "Sweep the porch")] },
    { date: "2011-12-31", entries: [projection(2, "Water the plants")] },
  ],
  "2011-12-29",
  "2011-12-30",
  "2012-02-02",
);

describe.each(["Pacific/Apia", "Pacific/Kiritimati", "Pacific/Pago_Pago", "Etc/GMT+12"])(
  "on a device in %s",
  (zone) => {
    beforeEach(() => {
      process.env.TZ = zone;
    });

    test("Upcoming names each day as the server wrote it, in headings, the eyebrow and the calendar", async () => {
      server = mockSession(sam, { "GET /api/v1/upcoming": () => json(200, samoaWindow) });
      renderApp("/upcoming");
      expect(await screen.findByText("From Friday 30 December 2011")).toBeVisible();
      expect(screen.getByRole("heading", { level: 2, name: "Tomorrow Friday 30 December" })).toBeVisible();
      expect(screen.getByRole("heading", { level: 2, name: "Saturday 31 December · this week" })).toBeVisible();
      const calendar = screen.getByRole("navigation", { name: "Calendar" });
      expect(within(calendar).getByRole("button", { name: "Friday 30 December 2011" })).toBeVisible();
      expect(within(calendar).getByRole("link", { name: "Today, Thursday 29 December: open Now" })).toBeVisible();
      // the tile and the grid: the weekday and the number of the day
      expect(
        screen.getByRole("region", { name: "Tomorrow Friday 30 December" }).querySelector("[aria-hidden]"),
      ).toHaveTextContent("Fri30");
    });

    test("Now's date is the server's day too", async () => {
      server = mockSession(sam, { "GET /api/v1/now": () => json(200, emptyNow("2011-12-30")) });
      renderApp("/now");
      expect(await screen.findByText("Friday 30 December 2011")).toBeVisible();
    });
  },
);
