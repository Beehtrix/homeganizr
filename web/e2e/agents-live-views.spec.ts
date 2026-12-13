import type { Page } from "@playwright/test";
import { addMemberWindow, callTool, makeToken } from "./agents";
import { expect } from "./support";
import { addDays, computer, createRoom, householdToday, now, observeLive, openNow, phone, signedIn } from "./tasks";

/**
 * What an agent does arrives, live, on the three task screens with their filters on: Now, Upcoming and All tasks follow
 * the member's Who and Room choices, so a task the filter hides stays hidden when the agent makes it.
 */

const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name, exact: true });
const pick = (page: Page, name: string) =>
  page
    .locator("label")
    .filter({ has: page.getByRole("radio", { name, exact: true }) })
    .click();
const seen = (page: Page, title: string) => page.getByRole("main").getByRole("link", { name: title, exact: true });

for (const viewport of [phone, computer]) {
  signedIn.describe(`an agent's changes reach the filtered screens at ${viewport.width}px`, () => {
    signedIn.use({ viewport });

    signedIn(
      "Now, Upcoming and All tasks follow it live and keep their filters",
      async ({ page, context, browser, request, member }) => {
        const ben = await addMemberWindow(context, browser, viewport);
        try {
          const kitchen = await createRoom(context.request, "Kitchen");
          const garage = await createRoom(context.request, "Garage");
          const token = await makeToken(context.request, { name: "Live views", access: "read_write" });
          const today = await householdToday(context.request);
          const tomorrow = addDays(today, 1);
          const make = async (title: string, extra: { assignee_id?: string; room_id?: string; when?: object } = {}) => {
            const { when, ...rest } = extra;
            const result = await callTool(request, token.secret, "create_task", {
              body: { title, schedule: { kind: "oneOff", when: when ?? { mode: "noDate" } }, ...rest },
            });
            expect(result.isError, title).toBe(false);
            return result.data.id as string;
          };

          // Now, with Nobody's: only a task with no one on it arrives
          const live = observeLive(page);
          await openNow(page);
          await live.connected();
          await pick(page, "Nobody's");
          await make("Agent mine", { assignee_id: member.id });
          await make("Agent bens", { assignee_id: ben.member.id });
          await make("Agent nobody");
          await expect(now.row(page, "Agent nobody")).toBeVisible();
          await expect(now.row(page, "Agent mine")).toHaveCount(0);
          await expect(now.row(page, "Agent bens")).toHaveCount(0);
          // Mine: the one made for the member is there, and the agent's later one arrives at once
          await pick(page, "Mine");
          await expect(now.row(page, "Agent mine")).toBeVisible();
          await expect(now.row(page, "Agent nobody")).toHaveCount(0);
          const later = await make("Agent mine again", { assignee_id: member.id });
          await expect(now.row(page, "Agent mine again")).toBeVisible();
          // completing it over MCP takes it off the open screen
          const lists = (await callTool(request, token.secret, "get_now")).data as {
            any_time: { title: string; occurrence_id: string }[];
          };
          const occurrence = lists.any_time.find((entry) => entry.title === "Agent mine again")!.occurrence_id;
          expect(
            (await callTool(request, token.secret, "complete_occurrence", { occurrenceId: occurrence })).isError,
          ).toBe(false);
          await expect(now.row(page, "Agent mine again")).toHaveCount(0);
          await expect(page).toHaveURL(/who=/);
          expect(later).toBeTruthy();

          // Upcoming, with Mine: a task for tomorrow made for the member arrives; Ben's does not
          const upcoming = await context.newPage();
          const upcomingLive = observeLive(upcoming);
          await upcoming.goto("/upcoming");
          await expect(heading(upcoming, "Upcoming")).toBeVisible();
          await upcomingLive.connected();
          await pick(upcoming, "Mine");
          await make("Agent tomorrow mine", { assignee_id: member.id, when: { mode: "scheduledDay", date: tomorrow } });
          await make("Agent tomorrow bens", {
            assignee_id: ben.member.id,
            when: { mode: "scheduledDay", date: tomorrow },
          });
          await expect(seen(upcoming, "Agent tomorrow mine")).toBeVisible();
          await expect(seen(upcoming, "Agent tomorrow bens")).toHaveCount(0);

          // All tasks, with the Kitchen room: a task for the kitchen arrives, one for the garage does not, and a delete takes it away
          const all = await context.newPage();
          const allLive = observeLive(all);
          await all.goto("/tasks");
          await expect(heading(all, "All tasks")).toBeVisible();
          await allLive.connected();
          await pick(all, "Kitchen");
          const kitchenTask = await make("Agent kitchen job", { room_id: kitchen.id });
          await make("Agent garage job", { room_id: garage.id });
          await expect(seen(all, "Agent kitchen job")).toBeVisible();
          await expect(seen(all, "Agent garage job")).toHaveCount(0);
          expect((await callTool(request, token.secret, "delete_task", { taskId: kitchenTask })).isError).toBe(false);
          await expect(seen(all, "Agent kitchen job")).toHaveCount(0);
          // nothing on these screens speaks of what was missed
          for (const view of [page, upcoming, all])
            await expect(view.getByRole("main")).not.toContainText(/missed|overdue|streak|score/i);
        } finally {
          await ben.context.close();
        }
      },
    );
  });
}
